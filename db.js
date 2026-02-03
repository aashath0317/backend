const { Pool } = require('pg');
require('dotenv').config();

const pool = new Pool({
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    host: process.env.DB_HOST,
    port: process.env.DB_PORT,
    database: process.env.DB_NAME,
    // Connection pool configuration
    max: 20,                          // Maximum number of connections in the pool
    idleTimeoutMillis: 30000,         // Close idle connections after 30 seconds
    connectionTimeoutMillis: 5000,    // Timeout for new connection attempts (increased)
    // Keep-alive settings to detect broken connections
    keepAlive: true,
    keepAliveInitialDelayMillis: 10000,
});

// Handle pool errors gracefully (prevents crash on connection loss)
pool.on('error', (err, client) => {
    console.error(`[${new Date().toISOString()}] [DB Pool Error] Unexpected error on idle client:`, err.message);
    // Don't crash - pg-pool will handle removing the bad client
});

pool.on('connect', (client) => {
    console.log(`[${new Date().toISOString()}] [DB Pool] New client connected`);
});

pool.on('remove', (client) => {
    console.log(`[${new Date().toISOString()}] [DB Pool] Client removed from pool`);
});

/**
 * Test database connection with retry logic.
 * @param {number} retries - Number of retry attempts
 * @param {number} delay - Initial delay between retries in ms
 * @returns {Promise<boolean>} - True if connection successful
 */
async function testConnection(retries = 5, delay = 2000) {
    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            const client = await pool.connect();
            await client.query('SELECT 1');
            client.release();
            console.log(`[${new Date().toISOString()}] [DB] ✅ Connection verified on attempt ${attempt}`);
            return true;
        } catch (err) {
            console.error(`[${new Date().toISOString()}] [DB] Connection attempt ${attempt}/${retries} failed: ${err.message}`);
            if (attempt < retries) {
                const waitTime = delay * attempt; // Linear backoff
                console.log(`[${new Date().toISOString()}] [DB] Retrying in ${waitTime}ms...`);
                await new Promise(resolve => setTimeout(resolve, waitTime));
            }
        }
    }
    console.error(`[${new Date().toISOString()}] [DB] ❌ All ${retries} connection attempts failed`);
    return false;
}

/**
 * Execute a query with automatic retry on connection errors.
 * @param {string} text - SQL query text
 * @param {Array} params - Query parameters
 * @param {number} retries - Number of retry attempts
 * @returns {Promise<Object>} - Query result
 */
async function queryWithRetry(text, params = [], retries = 3) {
    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            return await pool.query(text, params);
        } catch (err) {
            const isConnectionError = err.code === 'ECONNREFUSED' ||
                err.code === 'ECONNRESET' ||
                err.code === '57P01' || // admin shutdown
                err.code === '57P02' || // crash shutdown
                err.code === '08006' || // connection failure
                err.message.includes('Connection terminated');

            if (isConnectionError && attempt < retries) {
                console.error(`[${new Date().toISOString()}] [DB] Query failed (attempt ${attempt}/${retries}): ${err.message}`);
                await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
                continue;
            }
            throw err;
        }
    }
}

module.exports = pool;
module.exports.testConnection = testConnection;
module.exports.queryWithRetry = queryWithRetry;
