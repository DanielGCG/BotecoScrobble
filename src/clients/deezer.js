const axios = require('axios');

const EMPTY_ARTIST_HASH = 'd41d8cd98f00b204e9800998ecf8427e';
const MAX_ALBUM_GENRE_CACHE = 500;
const MIN_INTERVAL_MS = 150; // ~6.6 req/s (limite Deezer: 50 req / 5s)

const http = axios.create({
    baseURL: 'https://api.deezer.com',
    timeout: 10_000,
    headers: { Accept: 'application/json' }
});

const albumGenreCache = new Map();
let slotGate = Promise.resolve();
let nextSlotAt = 0;

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const cleanTerm = (str) => String(str || '').replace(/["']/g, ' ').replace(/\s+/g, ' ').trim();

// Controla apenas o intervalo entre disparos; latências HTTP correm em paralelo
function acquireSlot() {
    const slot = slotGate.then(async () => {
        const waitMs = nextSlotAt - Date.now();
        if (waitMs > 0) await sleep(waitMs);
        nextSlotAt = Date.now() + MIN_INTERVAL_MS;
    });
    slotGate = slot.catch(() => {});
    return slot;
}

async function getJson(path, params) {
    for (let attempt = 1; attempt <= 2; attempt++) {
        try {
            await acquireSlot();
            const { data } = await http.get(path, { params });
            // Código 4 = Quota limit exceeded temporário do Deezer
            if (data?.error?.code === 4 && attempt === 1) {
                await sleep(1500);
                continue;
            }
            return data?.error ? null : data;
        } catch {
            if (attempt === 1) await sleep(800);
            else return null;
        }
    }
    return null;
}

async function search(type, strictQuery, looseQuery, limit = 5) {
    const queries = [strictQuery, looseQuery].filter(Boolean);
    for (const q of queries) {
        const data = await getJson(`/search/${type}`, { q, limit });
        if (Array.isArray(data?.data) && data.data.length > 0) {
            return data.data;
        }
    }
    return [];
}

function isValidArtistImage(url) {
    return typeof url === 'string' && url.length > 0 && !url.includes(EMPTY_ARTIST_HASH);
}

async function getArtistImage(artistName) {
    const clean = cleanTerm(artistName);
    if (!clean) return null;

    const results = await search('artist', `artist:"${clean}"`, clean, 5);
    const lower = clean.toLowerCase();
    const match = results.find(a => String(a.name || '').toLowerCase() === lower) || results[0];
    const url = match?.picture_medium || match?.picture || null;
    return isValidArtistImage(url) ? url : null;
}

async function getAlbumGenre(albumId) {
    if (!albumId) return null;
    if (albumGenreCache.has(albumId)) return albumGenreCache.get(albumId);

    const data = await getJson(`/album/${albumId}`);
    const genre = String(data?.genres?.data?.[0]?.name || '').trim().slice(0, 64) || null;

    if (albumGenreCache.size >= MAX_ALBUM_GENRE_CACHE) {
        albumGenreCache.delete(albumGenreCache.keys().next().value);
    }
    albumGenreCache.set(albumId, genre);
    return genre;
}

async function getAlbumInfo(artistName, albumTitle) {
    const artist = cleanTerm(artistName);
    const album = cleanTerm(albumTitle);
    if (!artist || !album) return { coverUrl: null, genre: null };

    const results = await search(
        'album',
        `artist:"${artist}" album:"${album}"`,
        `${artist} ${album}`,
        3
    );
    const match = results[0];
    if (!match) return { coverUrl: null, genre: null };

    const coverUrl = match.cover_medium || match.cover || null;
    const genre = await getAlbumGenre(match.id);
    return { coverUrl, genre };
}

async function getTrackInfo(artistName, trackTitle) {
    const artist = cleanTerm(artistName);
    const track = cleanTerm(trackTitle);
    if (!artist || !track) {
        return { coverUrl: null, previewUrl: null, albumId: null, durationMs: null };
    }

    const results = await search(
        'track',
        `artist:"${artist}" track:"${track}"`,
        `${artist} ${track}`,
        3
    );
    const match = results[0];
    if (!match) {
        return { coverUrl: null, previewUrl: null, albumId: null, durationMs: null };
    }

    return {
        coverUrl: match.album?.cover_medium || match.album?.cover || null,
        previewUrl: match.preview || null,
        albumId: match.album?.id || null,
        durationMs: Number.isFinite(match.duration) && match.duration > 0 ? match.duration * 1000 : null
    };
}

module.exports = {
    getArtistImage,
    getAlbumGenre,
    getAlbumInfo,
    getTrackInfo
};
