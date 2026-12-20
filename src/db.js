const mysql = require('mysql2/promise');

const db = mysql.createPool({
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASS,
    database: process.env.DB_NAME || 'botecoscrobble',
    charset: 'utf8mb4',
    waitForConnections: true,
    connectionLimit: 10
});

const tecoDb = mysql.createPool({
    host: process.env.DB_HOST_TECO || process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT_TECO || 3306),
    user: process.env.DB_USER_TECO || process.env.DB_USER,
    password: process.env.DB_PASS_TECO || process.env.DB_PASS,
    database: process.env.DB_NAME_TECO || 'teco',
    charset: 'utf8mb4',
    waitForConnections: true,
    connectionLimit: 5
});

let cachedUsers = null;
let cachedUsersExpiresAt = 0;

async function pingDbs() {
    await db.query('SELECT 1');
    await tecoDb.query('SELECT 1');
}

async function closeDbs() {
    await Promise.allSettled([db.end(), tecoDb.end()]);
}

async function getActiveUsers(forceRefresh = false) {
    if (!forceRefresh && cachedUsers && Date.now() < cachedUsersExpiresAt) {
        return cachedUsers;
    }

    const [rows] = await tecoDb.query(`
        SELECT DISTINCT TRIM(listenbrainzusername) AS username
        FROM \`user\`
        WHERE listenbrainzusername IS NOT NULL
          AND TRIM(listenbrainzusername) <> ''
        ORDER BY username ASC
    `);

    cachedUsers = rows.map(r => r.username).filter(Boolean);
    cachedUsersExpiresAt = Date.now() + 60_000;
    return cachedUsers;
}

async function validateTecoSession(cookie) {
    if (!cookie) {
        return { status: 401, error: 'Acesso negado: Sessão não encontrada.' };
    }

    const [rows] = await tecoDb.query(`
        SELECT u.id, u.username, u.roleId
        FROM \`session\` s
        INNER JOIN \`user\` u ON u.id = s.userId
        WHERE s.cookie = ? AND s.expiresat > NOW()
        LIMIT 1
    `, [cookie]);

    const user = rows[0];
    if (!user) {
        return { status: 401, error: 'Acesso negado: Sessão inválida ou expirada.' };
    }
    if (user.roleId > 20) {
        return { status: 403, error: 'Acesso negado: Cargo insuficiente.' };
    }

    return { user };
}

async function cleanupOrphanedUsers(validUsers) {
    if (!validUsers || validUsers.length === 0) return;

    const [scrobbleResult] = await db.query(
        'DELETE FROM sb_scrobbles WHERE user NOT IN (?)',
        [validUsers]
    );
    await db.query(
        'DELETE FROM sb_sync_state WHERE user NOT IN (?)',
        [validUsers]
    );

    if (scrobbleResult.affectedRows > 0) {
        console.log(`[DB] Limpos ${scrobbleResult.affectedRows} scrobbles órfãos.`);
    }
}

module.exports = {
    db,
    tecoDb,
    pingDbs,
    closeDbs,
    getActiveUsers,
    validateTecoSession,
    cleanupOrphanedUsers
};
