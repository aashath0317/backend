const { Pool } = require('pg');
require('dotenv').config({ path: '../.env' });

const pool = new Pool({
    user: process.env.DB_USER || 'fydblock_user',
    password: process.env.DB_PASSWORD || 'Akeel0317@',
    host: process.env.DB_HOST || 'localhost',
    port: process.env.DB_PORT || 5432,
    database: process.env.DB_NAME || 'fydblock_db'
});

const migrate = async () => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        console.log("Creating audit_logs table...");

        await client.query(`
            CREATE TABLE IF NOT EXISTS audit_logs (
                id SERIAL PRIMARY KEY,
                user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
                action VARCHAR(100) NOT NULL,
                entity VARCHAR(100) NOT NULL,
                entity_id VARCHAR(100),
                details JSONB,
                ip_address VARCHAR(45),
                user_agent TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // Index for fast lookups by user and by action
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_audit_logs_user_id ON audit_logs(user_id);
        `);
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs(action);
        `);
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at);
        `);

        await client.query('COMMIT');
        console.log("✅ audit_logs table created successfully!");
    } catch (e) {
        await client.query('ROLLBACK');
        console.error("❌ Migration failed:", e);
    } finally {
        client.release();
        await pool.end();
    }
};

migrate();
