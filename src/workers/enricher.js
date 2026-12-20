const { db } = require('../db');
const deezer = require('../clients/deezer');
const listenbrainz = require('../clients/listenbrainz');

const WAIT_BUSY_MS = 300;
const WAIT_IDLE_MS = 30_000;

let running = false;
let loopPromise = null;
let wakeSleep = null;

function start() {
    if (running) return;
    running = true;
    loopPromise = runLoop();
    console.log('[Enricher] Iniciado (capas/fotos/gêneros via Deezer + país via ListenBrainz).');
}

async function stop() {
    running = false;
    if (wakeSleep) {
        wakeSleep();
        wakeSleep = null;
    }
    if (loopPromise) {
        await loopPromise;
        loopPromise = null;
    }
    console.log('[Enricher] Parado com segurança.');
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

async function runLoop() {
    while (running) {
        const areas = await safeStep('país de artistas', enrichArtistAreas);
        const albums = await safeStep('álbuns', enrichAlbums);
        // Processa faixas depois que os álbuns terminam, aproveitando capa e gênero já propagados
        const tracks = albums === 0 ? await safeStep('faixas', enrichTracks) : 0;
        const images = await safeStep('fotos de artistas', enrichArtistImages);

        const processed = areas + albums + tracks + images;
        if (!running) break;
        await interruptibleSleep(processed > 0 ? WAIT_BUSY_MS : WAIT_IDLE_MS);
    }
}

async function safeStep(label, fn) {
    if (!running) return 0;
    try {
        return await fn();
    } catch (err) {
        console.error(`[Enricher] Erro em ${label}:`, err.message);
        return 0;
    }
}

// 1. Fotos de artistas (Deezer 250px, com fallback para capa já salva de álbum/faixa)
async function enrichArtistImages() {
    const [artists] = await db.query(
        'SELECT id, name FROM sb_artists WHERE image_synced_at IS NULL LIMIT 10'
    );
    if (!artists.length) return 0;

    await Promise.all(artists.map(async (artist) => {
        if (!running) return;
        let imageUrl = await deezer.getArtistImage(artist.name);

        if (!imageUrl) {
            const [fallback] = await db.query(`
                SELECT COALESCE(t.image_url, al.cover_url) AS url
                FROM sb_tracks t
                LEFT JOIN sb_albums al ON al.id = t.albumId
                WHERE t.artistId = ?
                  AND COALESCE(t.image_url, al.cover_url) IS NOT NULL
                LIMIT 1
            `, [artist.id]);
            imageUrl = fallback[0]?.url || null;
        }

        await db.query(
            'UPDATE sb_artists SET image_url = COALESCE(?, image_url), image_synced_at = NOW() WHERE id = ?',
            [imageUrl, artist.id]
        );
    }));

    return artists.length;
}

// 2. País/origem do artista (ListenBrainz em lote de até 25 MBIDs)
async function enrichArtistAreas() {
    const [artists] = await db.query(
        'SELECT id, mbid FROM sb_artists WHERE area_synced_at IS NULL AND mbid IS NOT NULL LIMIT 25'
    );
    if (!artists.length) return 0;

    const areaByMbid = await listenbrainz.getArtistAreas(artists.map(a => a.mbid));

    await Promise.all(artists.map(artist => db.query(
        'UPDATE sb_artists SET area = COALESCE(?, area), area_synced_at = NOW() WHERE id = ?',
        [areaByMbid.get(artist.mbid) || null, artist.id]
    )));

    return artists.length;
}

// 3. Álbuns (Deezer: capa 250px + gênero original, propagados para faixas e artista)
async function enrichAlbums() {
    const [albums] = await db.query(`
        SELECT al.id, al.artistId, al.title, a.name AS artist
        FROM sb_albums al
        INNER JOIN sb_artists a ON a.id = al.artistId
        WHERE al.enriched_at IS NULL
        LIMIT 10
    `);
    if (!albums.length) return 0;

    await Promise.all(albums.map(async (album) => {
        if (!running) return;
        const { coverUrl, genre } = await deezer.getAlbumInfo(album.artist, album.title);

        await db.query(
            'UPDATE sb_albums SET cover_url = COALESCE(?, cover_url), enriched_at = NOW() WHERE id = ?',
            [coverUrl, album.id]
        );

        if (coverUrl || genre) {
            await db.query(
                'UPDATE sb_tracks SET image_url = COALESCE(image_url, ?), genre = COALESCE(genre, ?) WHERE albumId = ?',
                [coverUrl, genre, album.id]
            );
        }
        if (genre) {
            await db.query(
                'UPDATE sb_artists SET genre = COALESCE(genre, ?) WHERE id = ?',
                [genre, album.artistId]
            );
        }
    }));

    return albums.length;
}

// 4. Faixas (Deezer: capa 250px, gênero original e duração — pula API se já estiver completo)
async function enrichTracks() {
    const [tracks] = await db.query(`
        SELECT t.id, t.artistId, t.albumId, t.artist, t.track,
               t.image_url, t.genre, t.duration_ms, a.genre AS artistGenre
        FROM sb_tracks t
        INNER JOIN sb_artists a ON a.id = t.artistId
        WHERE t.enriched_at IS NULL
        LIMIT 10
    `);
    if (!tracks.length) return 0;

    await Promise.all(tracks.map(async (track) => {
        if (!running) return;

        const needsCover = !track.image_url;
        const needsGenre = !track.genre && !track.artistGenre;
        const needsDuration = !track.duration_ms;

        if (!needsCover && !needsGenre && !needsDuration) {
            await db.query('UPDATE sb_tracks SET enriched_at = NOW() WHERE id = ?', [track.id]);
            return;
        }

        const info = await deezer.getTrackInfo(track.artist, track.track);
        const genre = needsGenre && info.albumId ? await deezer.getAlbumGenre(info.albumId) : null;

        await db.query(`
            UPDATE sb_tracks
            SET image_url = COALESCE(image_url, ?),
                genre = COALESCE(genre, ?),
                duration_ms = COALESCE(duration_ms, ?),
                enriched_at = NOW()
            WHERE id = ?
        `, [info.coverUrl, genre, info.durationMs, track.id]);

        if (genre) {
            await db.query(
                'UPDATE sb_artists SET genre = COALESCE(genre, ?) WHERE id = ?',
                [genre, track.artistId]
            );
        }
        if (info.coverUrl && track.albumId) {
            await db.query(
                'UPDATE sb_albums SET cover_url = COALESCE(cover_url, ?) WHERE id = ?',
                [info.coverUrl, track.albumId]
            );
        }
    }));

    return tracks.length;
}

module.exports = { start, stop };
