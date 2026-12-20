const express = require('express');
const { db, getActiveUsers, validateTecoSession } = require('../db');
const deezer = require('../clients/deezer');

const router = express.Router();

const DAYS_BY_PERIOD = { '24h': 1, '7day': 7, '1month': 30, '3month': 90, '6month': 180, '12month': 365 };
const VALID_GRANULARITIES = new Set(['auto', 'day', 'week', 'month']);
const SQL_BUCKET = {
    day: 's.date_str',
    week: "DATE_FORMAT(DATE_SUB(FROM_UNIXTIME(s.uts), INTERVAL WEEKDAY(FROM_UNIXTIME(s.uts)) DAY), '%Y-%m-%d')",
    month: 'LEFT(s.date_str, 7)'
};

const dashboardCache = createTtlCache(60_000, 100);
const top5Cache = createTtlCache(5 * 60_000, 10);
const lastTrackCache = createTtlCache(15_000, 200);
const weeklyTopCache = createTtlCache(60 * 60_000, 200);
const previewCache = createTtlCache(15 * 60_000, 500);

// ==================== Rotas ====================

router.get('/data', async (req, res) => {
    try {
        const data = await getDashboardData(req.query);
        res.json(data);
    } catch (err) {
        console.error('[API /data]', err);
        res.status(500).json({ error: 'Erro ao carregar dados do painel.' });
    }
});

router.get('/top5', requireAuth, async (_req, res) => {
    try {
        const data = await getTop5();
        res.json(data);
    } catch (err) {
        console.error('[API /top5]', err);
        res.status(500).json({ error: 'Erro ao carregar Top 5.' });
    }
});

router.get('/widget/:user', requireAuth, async (req, res) => {
    try {
        const data = await getWidgetData(req.params.user);
        res.json(data);
    } catch (err) {
        console.error('[API /widget]', err);
        res.status(500).json({ error: 'Erro ao carregar widget.' });
    }
});

// ==================== Autenticação ====================

async function requireAuth(req, res, next) {
    try {
        const expected = process.env.WIDGET_TOKEN;
        const provided = req.query.token || req.headers.authorization;
        if (expected && provided && (provided === expected || provided === `Bearer ${expected}`)) {
            return next();
        }

        const session = await validateTecoSession(req.cookies?.session);
        if (session.error) {
            return res.status(session.status).json({ error: session.error });
        }
        req.user = session.user;
        next();
    } catch (err) {
        console.error('[Auth]', err);
        res.status(500).json({ error: 'Erro interno na autenticação.' });
    }
}

// ==================== Orquestração ====================

async function getDashboardData({ user, period, from, to, granularity }) {
    const requestedUsers = parseUsers(user);
    const isGroup = requestedUsers.length === 1 && requestedUsers[0] === 'group';
    const { startUts, endUts, rangeKey } = resolveTimeRange({ period, from, to });
    const safeGranularity = VALID_GRANULARITIES.has(granularity) ? granularity : 'auto';

    const cacheKey = `dash:${requestedUsers.slice().sort().join(',')}:${rangeKey}:${safeGranularity}`;
    return dashboardCache.getOrSet(cacheKey, async () => {
        const activeUsers = await getActiveUsers();
        const users = isGroup ? activeUsers : requestedUsers.filter(u => activeUsers.includes(u));
        if (!users.length) return emptyDashboard(activeUsers, safeGranularity);

        const filter = { users, startUts, endUts };
        const [summary, topArtists, topAlbums, topTracks, hourlyActivity, countryActivity, genres] = await Promise.all([
            querySummary(filter),
            queryTopArtists(filter, 20),
            queryTopAlbums(filter, 20),
            queryTopTracks(filter, 20).then(attachPreviews),
            queryHourlyActivity(filter),
            queryCountryActivity(filter),
            queryGenresAndTimeline(filter, safeGranularity)
        ]);

        return {
            topArtists,
            topAlbums,
            topTracks,
            topTags: genres.topTags,
            totalScrobbles: summary.totalScrobbles,
            totalArtists: summary.totalArtists,
            totalTracks: summary.totalTracks,
            totalMinutes: summary.totalMinutes,
            hourlyActivity,
            countryActivity,
            genreTimeline: genres.timeline,
            activeUsers
        };
    });
}

async function getTop5() {
    return top5Cache.getOrSet('top5', async () => {
        const nowMs = Date.now();
        const users = await getActiveUsers();
        if (!users.length) {
            return {
                daily: { tracks: [], artists: [], albums: [] },
                weekly: { tracks: [], artists: [], albums: [] },
                updatedAt: nowMs
            };
        }

        const nowSec = Math.floor(nowMs / 1000);
        const daily = { users, startUts: nowSec - 86_400, endUts: nowSec };
        const weekly = { users, startUts: nowSec - 7 * 86_400, endUts: nowSec };

        const [dailyTracks, weeklyTracks, dailyArtists, weeklyArtists, dailyAlbums, weeklyAlbums] = await Promise.all([
            queryTopTracks(daily, 5).then(attachPreviews),
            queryTopTracks(weekly, 5).then(attachPreviews),
            queryTopArtists(daily, 5),
            queryTopArtists(weekly, 5),
            queryTopAlbums(daily, 5),
            queryTopAlbums(weekly, 5)
        ]);

        return {
            daily: { tracks: dailyTracks, artists: dailyArtists, albums: dailyAlbums },
            weekly: { tracks: weeklyTracks, artists: weeklyArtists, albums: weeklyAlbums },
            updatedAt: nowMs
        };
    });
}

async function getWidgetData(username) {
    const [lastTrack, weeklyTop] = await Promise.all([
        lastTrackCache.getOrSet(username, async () => {
            const track = await queryLastTrack(username);
            if (!track) return null;
            return { ...track, preview: await getTrackPreview(track.artist, track.name) };
        }),
        weeklyTopCache.getOrSet(username, async () => {
            const nowSec = Math.floor(Date.now() / 1000);
            const [top] = await queryTopTracks({ users: [username], startUts: nowSec - 7 * 86_400, endUts: nowSec }, 1);
            return top ? { name: top.track, artist: top.artist, playcount: top.playcount, image: top.image } : null;
        })
    ]);

    const weeklyTopTrack = weeklyTop
        ? { ...weeklyTop, preview: await getTrackPreview(weeklyTop.artist, weeklyTop.name) }
        : null;

    return { user: username, lastTrack, weeklyTopTrack };
}

// ==================== Consultas MariaDB ====================

async function querySummary({ users, startUts, endUts }) {
    const [rows] = await db.query(`
        SELECT COUNT(*) AS totalScrobbles,
               COUNT(DISTINCT t.artistId) AS totalArtists,
               COUNT(DISTINCT s.trackId) AS totalTracks,
               COALESCE(SUM(t.duration_ms), 0) AS totalMs
        FROM sb_scrobbles s
        INNER JOIN sb_tracks t ON t.id = s.trackId
        WHERE s.user IN (?) AND s.uts BETWEEN ? AND ?
    `, [users, startUts, endUts]);

    const r = rows[0] || {};
    return {
        totalScrobbles: Number(r.totalScrobbles) || 0,
        totalArtists: Number(r.totalArtists) || 0,
        totalTracks: Number(r.totalTracks) || 0,
        totalMinutes: Math.round((Number(r.totalMs) || 0) / 60_000)
    };
}

async function queryTopArtists({ users, startUts, endUts }, limit) {
    const [rows] = await db.query(`
        SELECT a.name AS artist, a.area, a.image_url AS image, COUNT(*) AS playcount
        FROM sb_scrobbles s
        INNER JOIN sb_tracks t ON t.id = s.trackId
        INNER JOIN sb_artists a ON a.id = t.artistId
        WHERE s.user IN (?) AND s.uts BETWEEN ? AND ?
        GROUP BY a.id, a.name, a.area, a.image_url
        ORDER BY playcount DESC
        LIMIT ?
    `, [users, startUts, endUts, limit]);

    return rows.map(r => ({
        artist: r.artist,
        area: r.area || null,
        image: r.image || null,
        playcount: Number(r.playcount)
    }));
}

async function queryTopAlbums({ users, startUts, endUts }, limit) {
    const [rows] = await db.query(`
        SELECT al.title AS album, a.name AS artist, al.cover_url AS image, COUNT(*) AS playcount
        FROM sb_scrobbles s
        INNER JOIN sb_tracks t ON t.id = s.trackId
        INNER JOIN sb_albums al ON al.id = t.albumId
        INNER JOIN sb_artists a ON a.id = al.artistId
        WHERE s.user IN (?) AND s.uts BETWEEN ? AND ?
        GROUP BY al.id, al.title, a.name, al.cover_url
        ORDER BY playcount DESC
        LIMIT ?
    `, [users, startUts, endUts, limit]);

    return rows.map(r => ({
        album: r.album,
        artist: r.artist,
        image: r.image || null,
        playcount: Number(r.playcount)
    }));
}

async function queryTopTracks({ users, startUts, endUts }, limit) {
    const [rows] = await db.query(`
        SELECT t.artist, t.track, t.album,
               COALESCE(t.image_url, al.cover_url) AS image,
               COUNT(*) AS playcount
        FROM sb_scrobbles s
        INNER JOIN sb_tracks t ON t.id = s.trackId
        LEFT JOIN sb_albums al ON al.id = t.albumId
        WHERE s.user IN (?) AND s.uts BETWEEN ? AND ?
        GROUP BY t.id, t.artist, t.track, t.album, t.image_url, al.cover_url
        ORDER BY playcount DESC
        LIMIT ?
    `, [users, startUts, endUts, limit]);

    return rows.map(r => ({
        artist: r.artist,
        track: r.track,
        album: r.album || null,
        image: r.image || null,
        playcount: Number(r.playcount)
    }));
}

async function queryHourlyActivity({ users, startUts, endUts }) {
    const [rows] = await db.query(`
        SELECT HOUR(FROM_UNIXTIME(s.uts)) AS hour, COUNT(*) AS playcount
        FROM sb_scrobbles s
        WHERE s.user IN (?) AND s.uts BETWEEN ? AND ?
        GROUP BY hour
    `, [users, startUts, endUts]);

    const hours = new Array(24).fill(0);
    for (const r of rows) {
        const h = Number(r.hour);
        if (h >= 0 && h < 24) hours[h] = Number(r.playcount);
    }
    return hours;
}

async function queryCountryActivity({ users, startUts, endUts }) {
    const [rows] = await db.query(`
        SELECT a.area AS country, COUNT(*) AS playcount
        FROM sb_scrobbles s
        INNER JOIN sb_tracks t ON t.id = s.trackId
        INNER JOIN sb_artists a ON a.id = t.artistId
        WHERE s.user IN (?) AND s.uts BETWEEN ? AND ?
          AND a.area IS NOT NULL AND a.area <> ''
        GROUP BY a.area
        ORDER BY playcount DESC
    `, [users, startUts, endUts]);

    return rows.map(r => ({ country: r.country, playcount: Number(r.playcount) }));
}

async function queryGenresAndTimeline(filter, requestedGranularity) {
    const granularity = requestedGranularity === 'auto'
        ? await resolveAutoGranularity(filter)
        : requestedGranularity;

    const bucketSql = SQL_BUCKET[granularity] || SQL_BUCKET.day;
    const [rows] = await db.query(`
        SELECT ${bucketSql} AS bucket,
               COALESCE(t.genre, a.genre, 'Sem gênero') AS genre,
               COUNT(*) AS playcount
        FROM sb_scrobbles s
        INNER JOIN sb_tracks t ON t.id = s.trackId
        INNER JOIN sb_artists a ON a.id = t.artistId
        WHERE s.user IN (?) AND s.uts BETWEEN ? AND ?
        GROUP BY bucket, genre
        ORDER BY bucket ASC
    `, [filter.users, filter.startUts, filter.endUts]);

    if (!rows.length) {
        return { topTags: [], timeline: { granularity, buckets: [], series: [], totals: [] } };
    }

    const totalsByGenre = new Map();
    for (const r of rows) {
        totalsByGenre.set(r.genre, (totalsByGenre.get(r.genre) || 0) + Number(r.playcount));
    }

    const sorted = Array.from(totalsByGenre.entries()).sort((a, b) => b[1] - a[1]);
    const featured = sorted.slice(0, 10).map(g => g[0]);
    const featuredSet = new Set(featured);

    const byBucket = new Map();
    let hasOther = false;
    for (const r of rows) {
        const key = featuredSet.has(r.genre) ? r.genre : 'Outros';
        if (key === 'Outros') hasOther = true;
        if (!byBucket.has(r.bucket)) byBucket.set(r.bucket, new Map());
        const m = byBucket.get(r.bucket);
        m.set(key, (m.get(key) || 0) + Number(r.playcount));
    }

    const buckets = fillContinuousBuckets(Array.from(byBucket.keys()).sort(), granularity);
    const names = hasOther ? featured.concat('Outros') : featured;
    const series = names.map(genre => ({
        genre,
        data: buckets.map(b => byBucket.get(b)?.get(genre) || 0)
    }));
    const totals = buckets.map((_, i) => series.reduce((acc, s) => acc + s.data[i], 0));

    return {
        topTags: sorted.slice(0, 30),
        timeline: { granularity, buckets, series, totals }
    };
}

async function resolveAutoGranularity({ users, startUts, endUts }) {
    let start = startUts;
    let end = endUts;
    if (start === 0) {
        const [rows] = await db.query(
            'SELECT MIN(uts) AS minUts, MAX(uts) AS maxUts FROM sb_scrobbles WHERE user IN (?) AND uts <= ?',
            [users, endUts]
        );
        if (rows[0]?.minUts) {
            start = Number(rows[0].minUts);
            end = Number(rows[0].maxUts);
        }
    }
    const days = Math.max(0, (end - start) / 86_400);
    if (days <= 45) return 'day';
    if (days <= 180) return 'week';
    return 'month';
}

async function queryLastTrack(username) {
    const [rows] = await db.query(`
        SELECT t.track AS name, t.artist, COALESCE(t.album, '') AS album,
               COALESCE(t.image_url, al.cover_url) AS image, s.uts AS listenedAt
        FROM sb_scrobbles s
        INNER JOIN sb_tracks t ON t.id = s.trackId
        LEFT JOIN sb_albums al ON al.id = t.albumId
        WHERE s.user = ?
        ORDER BY s.uts DESC
        LIMIT 1
    `, [username]);

    const r = rows[0];
    if (!r) return null;
    return {
        name: r.name,
        artist: r.artist,
        album: r.album,
        image: r.image || null,
        listenedAt: Number(r.listenedAt)
    };
}

// ==================== Preview em tempo real (somente Top Músicas e Widget) ====================

async function getTrackPreview(artist, track) {
    const key = `${String(artist || '').toLowerCase()}::${String(track || '').toLowerCase()}`;
    return previewCache.getOrSet(key, async () => {
        const { previewUrl } = await deezer.getTrackInfo(artist, track);
        return previewUrl || null;
    });
}

function attachPreviews(tracks) {
    return Promise.all(
        tracks.map(async item => ({ ...item, preview: await getTrackPreview(item.artist, item.track) }))
    );
}

// ==================== Helpers ====================

function createTtlCache(ttlMs, maxEntries) {
    const store = new Map();
    const inFlight = new Map();

    const get = (key) => {
        const entry = store.get(key);
        if (!entry) return undefined;
        if (Date.now() > entry.expiresAt) {
            store.delete(key);
            return undefined;
        }
        return entry.value;
    };

    const set = (key, value) => {
        if (store.size >= maxEntries && !store.has(key)) {
            store.delete(store.keys().next().value);
        }
        store.set(key, { value, expiresAt: Date.now() + ttlMs });
    };

    // Single-flight: evita cache stampede quando várias requisições chegam juntas para a mesma chave
    const getOrSet = (key, loader) => {
        const cached = get(key);
        if (cached !== undefined) return Promise.resolve(cached);
        if (inFlight.has(key)) return inFlight.get(key);

        const promise = Promise.resolve()
            .then(loader)
            .then(value => {
                if (value !== undefined) set(key, value);
                return value;
            })
            .finally(() => inFlight.delete(key));

        inFlight.set(key, promise);
        return promise;
    };

    return { get, set, getOrSet };
}

function emptyDashboard(activeUsers, granularity) {
    return {
        topArtists: [],
        topAlbums: [],
        topTracks: [],
        topTags: [],
        totalScrobbles: 0,
        totalArtists: 0,
        totalTracks: 0,
        totalMinutes: 0,
        hourlyActivity: new Array(24).fill(0),
        countryActivity: [],
        genreTimeline: { granularity: granularity === 'auto' ? 'day' : granularity, buckets: [], series: [], totals: [] },
        activeUsers
    };
}

function parseUsers(param) {
    if (!param) return ['group'];
    const list = Array.isArray(param) ? param : String(param).split(',');
    const cleaned = list.map(u => String(u).trim()).filter(Boolean);
    return cleaned.length ? cleaned : ['group'];
}

function parseDateParam(value, endOfDay = false) {
    if (value === undefined || value === null || value === '') return null;
    const text = String(value).trim();
    if (/^\d+$/.test(text)) return parseInt(text, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
        const ms = new Date(`${text}${endOfDay ? 'T23:59:59' : 'T00:00:00'}`).getTime();
        return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
    }
    return null;
}

function resolveTimeRange({ period, from, to }) {
    const nowSec = Math.floor(Date.now() / 1000);
    if (from || to) {
        let startUts = parseDateParam(from, false) ?? 0;
        let endUts = parseDateParam(to, true) ?? nowSec;
        if (startUts > endUts) [startUts, endUts] = [endUts, startUts];
        return { startUts, endUts, rangeKey: `custom:${startUts}:${endUts}` };
    }
    const key = period || '7day';
    const startUts = key === 'overall' ? 0 : nowSec - (DAYS_BY_PERIOD[key] || 7) * 86_400;
    return { startUts, endUts: nowSec, rangeKey: key };
}

function fillContinuousBuckets(existing, granularity) {
    if (existing.length <= 1) return existing;
    const first = existing[0];
    const last = existing[existing.length - 1];
    const filled = [];
    const LIMIT = 150;
    const pad2 = (n) => String(n).padStart(2, '0');

    if (granularity === 'month') {
        let [y, m] = first.split('-').map(Number);
        const [endY, endM] = last.split('-').map(Number);
        while ((y < endY || (y === endY && m <= endM)) && filled.length < LIMIT) {
            filled.push(`${y}-${pad2(m)}`);
            if (++m > 12) { m = 1; y += 1; }
        }
        return filled.length < LIMIT ? filled : existing;
    }

    if (granularity === 'day' || granularity === 'week') {
        const step = granularity === 'week' ? 7 : 1;
        const cur = new Date(`${first}T00:00:00`);
        const end = new Date(`${last}T00:00:00`);
        while (cur <= end && filled.length < LIMIT) {
            filled.push(`${cur.getFullYear()}-${pad2(cur.getMonth() + 1)}-${pad2(cur.getDate())}`);
            cur.setDate(cur.getDate() + step);
        }
        return filled.length < LIMIT ? filled : existing;
    }

    return existing;
}

module.exports = router;
