require('dotenv').config();

const path = require('path');
const express = require('express');
const cors = require('cors');
const cookieParser = require('cookie-parser');

const { pingDbs, closeDbs } = require('./src/db');
const apiRoutes = require('./src/api/routes');
const collector = require('./src/workers/collector');
const enricher = require('./src/workers/enricher');

const PORT = Number(process.env.PORT || 3000);
const app = express();

app.use(cors({ origin: true, credentials: true }));
app.use(express.json());
app.use(cookieParser());
app.use(express.static(path.join(__dirname, 'public')));

app.use('/api', apiRoutes);
app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'BotecoScrobble' }));

let server = null;
let shuttingDown = false;

async function start() {
    await pingDbs();
    console.log('[DB] Conectado aos bancos BotecoScrobble e Teco.');

    server = app.listen(PORT, () => {
        console.log(`[Server] BotecoScrobble rodando na porta ${PORT}.`);
    });

    collector.start();
    enricher.start();
}

async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Server] Encerrando (${signal})...`);

    if (server) {
        await new Promise(resolve => server.close(resolve));
    }
    await Promise.allSettled([collector.stop(), enricher.stop()]);
    await closeDbs();
    process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

start().catch(err => {
    console.error('[Server] Falha fatal na inicialização:', err);
    process.exit(1);
});
