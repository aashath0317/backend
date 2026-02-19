const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const pool = require('../db');

async function createWaitlistTable() {
    try {
        const query = `
            CREATE TABLE IF NOT EXISTS waitlist (
                id SERIAL PRIMARY KEY,
                email VARCHAR(255) UNIQUE NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `;
        await pool.query(query);
        console.log("✅ 'waitlist' table created successfully.");
    } catch (error) {
        console.error("❌ Error creating table:", error);
    } finally {
        pool.end();
    }
}

createWaitlistTable();
