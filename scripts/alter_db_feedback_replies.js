const pool = require('../db');

async function createFeedbackRepliesTable() {
    try {
        console.log('Creating feedback_replies table...');
        await pool.query(`
            CREATE TABLE IF NOT EXISTS feedback_replies (
                id SERIAL PRIMARY KEY,
                feedback_id INTEGER REFERENCES feedbacks(id) ON DELETE CASCADE,
                sender_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
                message TEXT NOT NULL,
                attachment_url VARCHAR(255),
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);
        console.log('✅ feedback_replies table created successfully.');
    } catch (err) {
        console.error('❌ Error creating feedback_replies table:', err);
    } finally {
        pool.end();
    }
}

createFeedbackRepliesTable();
