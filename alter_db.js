const pool = require('./db');
async function run() {
    try {
        await pool.query('ALTER TABLE users ADD COLUMN two_factor_secret TEXT');
        await pool.query('ALTER TABLE users ADD COLUMN is_two_factor_enabled BOOLEAN DEFAULT FALSE');
        console.log("DB altered successfully");
    } catch (e) {
        console.log("Error altering DB:", e.message);
    }
    process.exit();
}
run();
