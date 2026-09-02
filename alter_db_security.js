require('dotenv').config();
const pool = require('./db');

async function run() {
    try {
        await pool.query('ALTER TABLE users ADD COLUMN failed_login_attempts INTEGER DEFAULT 0');
        await pool.query('ALTER TABLE users ADD COLUMN lockout_until TIMESTAMP');
        console.log("Security columns added to users table successfully.");
    } catch (e) {
        console.log("Error altering DB:", e.message);
    }
    process.exit();
}
run();
