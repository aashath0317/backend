const pool = require('../db');

const alterSessionsTable = async () => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        console.log("Altering user_sessions table...");

        await client.query(`
            ALTER TABLE user_sessions
            ADD COLUMN IF NOT EXISTS is_verified BOOLEAN DEFAULT FALSE,
            ADD COLUMN IF NOT EXISTS verification_code VARCHAR(100),
            ADD COLUMN IF NOT EXISTS verification_expires_at TIMESTAMP;
        `);

        await client.query('COMMIT');
        console.log("user_sessions table altered successfully!");
    } catch (e) {
        await client.query('ROLLBACK');
        console.error("Failed to alter user_sessions table:", e);
    } finally {
        client.release();
        await pool.end();
    }
};

alterSessionsTable();
