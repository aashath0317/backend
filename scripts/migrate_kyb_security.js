const { Pool } = require('pg');
require('dotenv').config({ path: '../.env' }); // Load env for pool configuration if needed

// Ensure the same config as mig.js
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
        console.log("Starting KYB Security Migration...");

        // 1. Pending old migrations
        console.log("Applying pending migrations (Lockout, 2FA, Device Verification)...");
        await client.query(`
            ALTER TABLE users 
            ADD COLUMN IF NOT EXISTS failed_login_attempts INTEGER DEFAULT 0,
            ADD COLUMN IF NOT EXISTS lockout_until TIMESTAMP,
            ADD COLUMN IF NOT EXISTS two_factor_secret TEXT,
            ADD COLUMN IF NOT EXISTS is_two_factor_enabled BOOLEAN DEFAULT FALSE;
        `);

        await client.query(`
            ALTER TABLE user_sessions
            ADD COLUMN IF NOT EXISTS is_verified BOOLEAN DEFAULT FALSE,
            ADD COLUMN IF NOT EXISTS verification_code VARCHAR(100),
            ADD COLUMN IF NOT EXISTS verification_expires_at TIMESTAMP;
        `);

        // 2. New KYB Security Columns
        console.log("Adding new KYB security columns...");
        await client.query(`
            ALTER TABLE users 
            ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMP,
            ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMP,
            ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE;
        `);

        // 3. New Password History Table
        console.log("Creating password_history table...");
        await client.query(`
            CREATE TABLE IF NOT EXISTS password_history (
                id SERIAL PRIMARY KEY,
                user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
                password_hash VARCHAR(255) NOT NULL,
                changed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // 4. Backfill existing users
        console.log("Backfilling existing users...");
        await client.query(`
            UPDATE users 
            SET password_changed_at = CURRENT_TIMESTAMP, 
                last_login_at = CURRENT_TIMESTAMP 
            WHERE password_changed_at IS NULL OR last_login_at IS NULL;
        `);

        await client.query('COMMIT');
        console.log("✅ Migration completed successfully!");
    } catch (e) {
        await client.query('ROLLBACK');
        console.error("❌ Migration failed:", e);
    } finally {
        client.release();
        await pool.end();
    }
};

migrate();
