const { db, getActiveUsers, cleanupOrphanedUsers } = require('../db');
const listenbrainz = require('../clients/listenbrainz');

const DISCOVERY_INTERVAL_MS = 30_000;
const FORWARD_SYNC_INTERVAL_SEC = 90;
const REVALIDATE_INVALID_HOURS = 1;
const BATCH_SIZE = 500;
const WAIT_BUSY_MS = 500;
const WAIT_IDLE_MS = 15_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let running = false;
let discoveryTimer = null;
let loopPromise = null;
let wakeSleep = null;
let rrCursor = 0;

function start() {
    if (running) return;
    running = true;

    discoverUsers().catch(err => console.error('[Collector] Erro na descoberta inicial:', err.message));
    discoveryTimer = setInterval(() => {
        discoverUsers().catch(err => console.error('[Collector] Erro na descoberta:', err.message));
    }, DISCOVERY_INTERVAL_MS);

    loopPromise = runLoop();
    console.log('[Collector] Iniciado (descoberta Teco 30s + coleta ListenBrainz retomável).');
}

async function stop() {
    running = false;
    if (discoveryTimer) {
        clearInterval(discoveryTimer);
        discoveryTimer = null;
    }
    if (wakeSleep) {
        wakeSleep();
        wakeSleep = null;
    }
    if (loopPromise) {
        await loopPromise;
        loopPromise = null;
    }
    console.log('[Collector] Parado com segurança.');
}

function interruptibleSleep(ms) {
    return new Promise(resolve => {
        const timer = setTimeout(() => {
            wakeSleep = null;
            resolve();
        }, ms);
        wakeSleep = () => {
            clearTimeout(timer);
            resolve();
        };
    });
}

async function discoverUsers() {
    const users = await getActiveUsers(true);
    if (!users.length) return;

    await cleanupOrphanedUsers(users);
    const [result] = await db.query(
        'INSERT IGNORE INTO sb_sync_state (user) VALUES ?',
        [users.map(u => [u])]
    );
    if (result.affectedRows > 0) {
        console.log(`[Collector] ${result.affectedRows} novo(s) usuário(s) descoberto(s) no Teco.`);
    }
}

async function runLoop() {
    while (running) {
        let didWork = false;
        try {
            didWork = await runStep();
        } catch (err) {
            console.error('[Collector] Erro no ciclo:', err.message);
            await interruptibleSleep(5000);
            continue;
        }

        if (!running) break;
        await interruptibleSleep(didWork ? WAIT_BUSY_MS : WAIT_IDLE_MS);
    }
}

async function runStep() {
    const [states] = await db.query('SELECT * FROM sb_sync_state ORDER BY user ASC');
    if (!states.length) return false;

    const nowMs = Date.now();

    // 1. Validar usuários novos ou inválidos há mais de 1h
    const toValidate = states.find(s =>
        s.is_valid === null ||
        (s.is_valid === 0 && (!s.validated_at || nowMs - new Date(s.validated_at).getTime() >= REVALIDATE_INVALID_HOURS * 3600_000))
    );
    if (toValidate) {
        await validateUserState(toValidate.user);
        return true;
    }

    const validStates = states.filter(s => s.is_valid === 1);
    if (!validStates.length) return false;

    // 2. Coleta inicial ou incremental (novos listens)
    const forwardCandidates = validStates
        .filter(s =>
            s.newest_uts === null ||
            !s.last_synced_at ||
            nowMs - new Date(s.last_synced_at).getTime() >= FORWARD_SYNC_INTERVAL_SEC * 1000
        )
        .sort((a, b) => {
            if (a.newest_uts === null && b.newest_uts !== null) return -1;
            if (b.newest_uts === null && a.newest_uts !== null) return 1;
            const timeA = a.last_synced_at ? new Date(a.last_synced_at).getTime() : 0;
            const timeB = b.last_synced_at ? new Date(b.last_synced_at).getTime() : 0;
            return timeA - timeB;
        });

    if (forwardCandidates.length > 0) {
        return await syncForward(forwardCandidates[0]);
    }

    // 3. Backfill histórico em round-robin (1 lote de 200 por usuário)
    const backfillCandidates = validStates.filter(s => !s.historical_done && s.oldest_uts !== null);
    if (backfillCandidates.length > 0) {
        const target = backfillCandidates[rrCursor % backfillCandidates.length];
        rrCursor = (rrCursor + 1) % backfillCandidates.length;
        await syncBackfill(target);
        return true;
    }

    return false;
}

async function validateUserState(username) {
    try {
        const { valid, count } = await listenbrainz.validateUser(username);
        await db.query(`
            UPDATE sb_sync_state
            SET is_valid = ?,
                remote_listen_count = ?,
                historical_done = CASE WHEN ? = 1 AND ? = 0 THEN 1 ELSE historical_done END,
                validated_at = NOW(),
                last_error = NULL
            WHERE user = ?
        `, [valid ? 1 : 0, count, valid ? 1 : 0, count, username]);

        console.log(valid
            ? `[Collector] Usuário válido no ListenBrainz: ${username} (${count} listens).`
            : `[Collector] Usuário não encontrado no ListenBrainz: ${username}.`
        );
    } catch (err) {
        await saveError(username, err);
    }
}

async function syncForward(state) {
    const username = state.user;
    try {
        const isInitial = state.newest_uts === null;
        const { listens, oldestListenTs } = await listenbrainz.getListens(username, {
            count: BATCH_SIZE,
            minTs: isInitial ? undefined : Number(state.newest_uts)
        });

        let minTs = null;
        let maxTs = null;
        if (listens.length > 0) {
            await ingestListens(username, listens);
            for (const item of listens) {
                const ts = Number(item.listened_at);
                if (!Number.isFinite(ts)) continue;
                if (minTs === null || ts < minTs) minTs = ts;
                if (maxTs === null || ts > maxTs) maxTs = ts;
            }
        }

        const accountOldest = oldestListenTs ?? (state.account_oldest_uts !== null ? Number(state.account_oldest_uts) : null);

        if (isInitial) {
            const done = listens.length === 0 || (accountOldest !== null && minTs !== null && minTs <= accountOldest);
            await db.query(`
                UPDATE sb_sync_state
                SET newest_uts = ?,
                    oldest_uts = ?,
                    account_oldest_uts = ?,
                    historical_done = ?,
                    last_synced_at = NOW(),
                    last_error = NULL
                WHERE user = ?
            `, [maxTs, minTs, accountOldest, done ? 1 : 0, username]);

            if (listens.length > 0) {
                console.log(`[Collector] ${username}: +${listens.length} listens iniciais (oldest=${minTs}, done=${done}).`);
            }
        } else {
            const nextNewest = maxTs !== null ? Math.max(Number(state.newest_uts), maxTs) : Number(state.newest_uts);
            const caughtUp = listens.length < BATCH_SIZE;
            await db.query(`
                UPDATE sb_sync_state
                SET newest_uts = ?,
                    account_oldest_uts = COALESCE(account_oldest_uts, ?),
                    last_synced_at = IF(?, NOW(), last_synced_at),
                    last_error = NULL
                WHERE user = ?
            `, [nextNewest, accountOldest, caughtUp ? 1 : 0, username]);

            if (listens.length > 0) {
                console.log(`[Collector] ${username}: +${listens.length} novos listens.`);
            }
        }
        return true;
    } catch (err) {
        await saveError(username, err);
        return false;
    }
}

async function syncBackfill(state) {
    const username = state.user;
    const currentOldest = Number(state.oldest_uts);

    try {
        const { listens, oldestListenTs } = await listenbrainz.getListens(username, {
            count: BATCH_SIZE,
            maxTs: currentOldest
        });

        let minTs = null;
        if (listens.length > 0) {
            await ingestListens(username, listens);
            for (const item of listens) {
                const ts = Number(item.listened_at);
                if (Number.isFinite(ts) && (minTs === null || ts < minTs)) minTs = ts;
            }
        }

        const accountOldest = oldestListenTs ?? (state.account_oldest_uts !== null ? Number(state.account_oldest_uts) : null);
        const nextOldest = minTs !== null ? Math.min(currentOldest, minTs) : currentOldest;
        const reachedEnd = listens.length === 0
            || nextOldest >= currentOldest
            || (accountOldest !== null && nextOldest <= accountOldest);

        await db.query(`
            UPDATE sb_sync_state
            SET oldest_uts = ?,
                account_oldest_uts = COALESCE(?, account_oldest_uts),
                historical_done = ?,
                last_error = NULL
            WHERE user = ?
        `, [nextOldest, accountOldest, reachedEnd ? 1 : 0, username]);

        if (reachedEnd) {
            console.log(`[Collector] ${username}: histórico completo sincronizado!`);
        } else {
            console.log(`[Collector] ${username}: +${listens.length} listens históricos (oldest=${nextOldest}).`);
        }
    } catch (err) {
        await saveError(username, err);
    }
}

async function ingestListens(username, listens) {
    const parsed = [];
    for (const item of listens) {
        const uts = Number(item?.listened_at);
        const meta = item?.track_metadata;
        if (!Number.isFinite(uts) || !meta) continue;

        const artist = String(meta.artist_name || '').trim().slice(0, 255);
        const track = String(meta.track_name || '').trim().slice(0, 255);
        if (!artist || !track) continue;

        const album = String(meta.release_name || '').trim().slice(0, 255) || null;
        const rawMbid = meta.mbid_mapping?.artist_mbids?.[0] || meta.additional_info?.artist_mbids?.[0] || null;
        const artistMbid = typeof rawMbid === 'string' && UUID_RE.test(rawMbid) ? rawMbid.toLowerCase() : null;
        const rawDuration = meta.additional_info?.duration_ms
            ?? (meta.additional_info?.duration ? Number(meta.additional_info.duration) * 1000 : null);
        const durationMs = Number.isFinite(Number(rawDuration)) && Number(rawDuration) > 0 && Number(rawDuration) < 3_600_000
            ? Math.round(Number(rawDuration))
            : null;

        parsed.push({
            uts,
            artist,
            track,
            album,
            artistMbid,
            durationMs,
            dateStr: formatLocalDate(uts),
            artistKey: normalizeKey(artist, 191),
            albumKey: album ? normalizeKey(album, 191) : null,
            trackKey: `${normalizeKey(artist, 100)}::${normalizeKey(track, 100)}`
        });
    }
    if (!parsed.length) return;

    // 1. Artistas
    const artistMap = new Map();
    for (const p of parsed) {
        const prev = artistMap.get(p.artistKey);
        if (!prev) artistMap.set(p.artistKey, { name: p.artist, mbid: p.artistMbid });
        else if (!prev.mbid && p.artistMbid) prev.mbid = p.artistMbid;
    }

    const artistRows = Array.from(artistMap.values()).map(a => [a.name, a.mbid]);
    await db.query(`
        INSERT INTO sb_artists (name, mbid) VALUES ?
        ON DUPLICATE KEY UPDATE mbid = COALESCE(mbid, VALUES(mbid))
    `, [artistRows]);

    const artistPrefixes = Array.from(new Set(Array.from(artistMap.values()).map(a => a.name.slice(0, 191))));
    const [dbArtists] = await db.query(
        'SELECT id, name FROM sb_artists WHERE LEFT(name, 191) IN (?)',
        [artistPrefixes]
    );
    const artistIdByKey = new Map(dbArtists.map(a => [normalizeKey(a.name, 191), a.id]));
    const artistIds = Array.from(new Set(dbArtists.map(a => a.id)));
    if (!artistIds.length) return;

    // 2. Álbuns
    const albumMap = new Map();
    for (const p of parsed) {
        const artistId = artistIdByKey.get(p.artistKey);
        if (!artistId || !p.album) continue;
        const key = `${artistId}::${p.albumKey}`;
        if (!albumMap.has(key)) albumMap.set(key, [artistId, p.album]);
    }

    const albumIdByKey = new Map();
    if (albumMap.size > 0) {
        await db.query('INSERT IGNORE INTO sb_albums (artistId, title) VALUES ?', [Array.from(albumMap.values())]);
        const [dbAlbums] = await db.query(
            'SELECT id, artistId, title FROM sb_albums WHERE artistId IN (?)',
            [artistIds]
        );
        for (const al of dbAlbums) {
            albumIdByKey.set(`${al.artistId}::${normalizeKey(al.title, 191)}`, al.id);
        }
    }

    // 3. Faixas
    const trackMap = new Map();
    for (const p of parsed) {
        const artistId = artistIdByKey.get(p.artistKey);
        if (!artistId) continue;
        const albumId = p.albumKey ? (albumIdByKey.get(`${artistId}::${p.albumKey}`) || null) : null;
        const prev = trackMap.get(p.trackKey);
        if (!prev) {
            trackMap.set(p.trackKey, [artistId, albumId, p.artist, p.track, p.album, p.durationMs]);
        } else {
            if (!prev[1] && albumId) prev[1] = albumId;
            if (!prev[4] && p.album) prev[4] = p.album;
            if (!prev[5] && p.durationMs) prev[5] = p.durationMs;
        }
    }
    if (!trackMap.size) return;

    await db.query(`
        INSERT INTO sb_tracks (artistId, albumId, artist, track, album, duration_ms) VALUES ?
        ON DUPLICATE KEY UPDATE
            albumId = COALESCE(albumId, VALUES(albumId)),
            album = COALESCE(album, VALUES(album)),
            duration_ms = COALESCE(duration_ms, VALUES(duration_ms))
    `, [Array.from(trackMap.values())]);

    const [dbTracks] = await db.query(
        'SELECT id, artist, track FROM sb_tracks WHERE artistId IN (?)',
        [artistIds]
    );
    const trackIdByKey = new Map(
        dbTracks.map(t => [`${normalizeKey(t.artist, 100)}::${normalizeKey(t.track, 100)}`, t.id])
    );

    // 4. Scrobbles
    const scrobbleRows = [];
    for (const p of parsed) {
        const trackId = trackIdByKey.get(p.trackKey);
        if (trackId) scrobbleRows.push([p.uts, username, trackId, p.dateStr]);
    }
    if (scrobbleRows.length > 0) {
        await db.query('INSERT IGNORE INTO sb_scrobbles (uts, user, trackId, date_str) VALUES ?', [scrobbleRows]);
    }
}

async function saveError(username, err) {
    const msg = String(err?.message || err).slice(0, 255);
    console.error(`[Collector] Erro (${username}): ${msg}`);
    await db.query('UPDATE sb_sync_state SET last_error = ? WHERE user = ?', [msg, username]).catch(() => {});
}

function normalizeKey(value, maxLen = 191) {
    return String(value || '')
        .trim()
        .slice(0, maxLen)
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/\s+/g, ' ');
}

function formatLocalDate(uts) {
    const d = new Date(uts * 1000);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}

module.exports = { start, stop };
