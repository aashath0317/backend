const pool = require('../db');

async function createFeedbacksTable() {
    try {
        console.log('Creating feedbacks table...');
        await pool.query(`
            CREATE TABLE IF NOT EXISTS feedbacks (
                id SERIAL PRIMARY KEY,
                user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
                type VARCHAR(50) NOT NULL,
                rating INTEGER DEFAULT 0,
                title VARCHAR(255) NOT NULL,
                description TEXT NOT NULL,
                status VARCHAR(50) DEFAULT 'Under Review',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);
        console.log('✅ feedbacks table created successfully.');
    } catch (err) {
        console.error('❌ Error creating feedbacks table:', err);
    } finally {
        pool.end();
    }
}

createFeedbacksTable();
