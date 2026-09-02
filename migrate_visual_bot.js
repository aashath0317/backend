const pool = require('./db');

async function migrate() {
    try {
        console.log("Adding visual_payload column to bots table...");
        await pool.query('ALTER TABLE bots ADD COLUMN IF NOT EXISTS visual_payload JSONB');
        console.log("Migration successful!");
        process.exit(0);
    } catch (err) {
        console.error("Migration failed:", err);
        process.exit(1);
    }
}

migrate();
