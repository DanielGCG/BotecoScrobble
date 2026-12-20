const axios = require('axios');

const MIN_INTERVAL_MS = 1050; // Global <= 1 req/s
const MAX_RETRIES = 3;

const token = (process.env.LISTENBRAINZ_USER_TOKEN || '').trim();
const http = axios.create({
    baseURL: 'https://api.listenbrainz.org/1',
    timeout: 30_000,
    headers: {
        Accept: 'application/json',
        'User-Agent': 'BotecoScrobble/1.0 (https://boteco.net.br)',
        ...(token ? { Authorization: `Token ${token}` } : {})
    }
});

let queueTail = Promise.resolve();
let nextSlotAt = 0;

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function schedule(fn) {
    const task = queueTail.then(async () => {
        const waitMs = nextSlotAt - Date.now();
        if (waitMs > 0) await sleep(waitMs);
        nextSlotAt = Date.now() + MIN_INTERVAL_MS;
        return fn();
    });
    queueTail = task.catch(() => {});
    return task;
}

function updateRateWindow(headers = {}) {
    const remaining = Number(headers['x-ratelimit-remaining']);
    const resetIn = Number(headers['x-ratelimit-reset-in']);
    if (Number.isFinite(remaining) && remaining <= 1 && Number.isFinite(resetIn) && resetIn > 0) {
        nextSlotAt = Math.max(nextSlotAt, Date.now() + (resetIn + 1) * 1000);
    }
}

async function request(path, params = {}, { allowNotFound = false } = {}) {
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        try {
            const response = await schedule(() => http.get(path, { params }));
            updateRateWindow(response.headers);
            return response;
        } catch (err) {
            const status = err.response?.status;
            updateRateWindow(err.response?.headers);

            if (allowNotFound && status === 404) return null;

            const retryable = status === 429 || (status >= 500 && status < 600) || !status;
            if (!retryable || attempt === MAX_RETRIES) throw err;

            const resetIn = Number(err.response?.headers?.['x-ratelimit-reset-in']);
            const backoffMs = status === 429 && Number.isFinite(resetIn) && resetIn > 0
                ? (resetIn + 1) * 1000
                : attempt * 2000;
            nextSlotAt = Math.max(nextSlotAt, Date.now() + backoffMs);
            await sleep(backoffMs);
        }
    }
}

async function validateUser(username) {
    const response = await request(
        `/user/${encodeURIComponent(username)}/listen-count`,
        {},
        { allowNotFound: true }
    );
    const data = response?.data;
    if (!data?.payload) return { valid: false, count: 0 };
    return { valid: true, count: Number(data.payload.count) || 0 };
}

async function getListens(username, { count = 200, minTs, maxTs } = {}) {
    const params = { count };
    if (minTs !== undefined && minTs !== null) params.min_ts = minTs;
    if (maxTs !== undefined && maxTs !== null) params.max_ts = maxTs;

    const response = await request(`/user/${encodeURIComponent(username)}/listens`, params);
    if (response.status === 204) {
        return { listens: [], oldestListenTs: null, latestListenTs: null };
    }

    const data = response.data;
    const payload = data?.payload;
    if (!payload || !Array.isArray(payload.listens)) {
        const preview = (typeof data === 'string' ? data : JSON.stringify(data || '')).slice(0, 120);
        throw new Error(`Resposta inesperada do ListenBrainz para ${username} (HTTP ${response.status}): ${preview}`);
    }

    return {
        listens: payload.listens,
        oldestListenTs: Number.isFinite(payload.oldest_listen_ts) ? payload.oldest_listen_ts : null,
        latestListenTs: Number.isFinite(payload.latest_listen_ts) ? payload.latest_listen_ts : null
    };
}

async function getArtistAreas(mbids) {
    const unique = Array.from(new Set((mbids || []).filter(Boolean))).slice(0, 25);
    const result = new Map();
    if (!unique.length) return result;

    const { data } = await request('/metadata/artist/', {
        artist_mbids: unique.join(',')
    });

    if (Array.isArray(data)) {
        for (const item of data) {
            const mbid = item?.artist_mbid || item?.mbid;
            const area = String(item?.area || '').trim().slice(0, 128);
            if (mbid && area) result.set(mbid, area);
        }
    }

    return result;
}

module.exports = {
    validateUser,
    getListens,
    getArtistAreas
};
