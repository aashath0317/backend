const pool = require('./db');

const run = async () => {
    try {
        console.log("Adding exchange_name column to portfolio_snapshots tables if they do not exist...");

        // Add exchange_name to live table
        await pool.query(`
            ALTER TABLE portfolio_snapshots_live 
            ADD COLUMN IF NOT EXISTS exchange_name VARCHAR(100) DEFAULT 'UNKNOWN'
        `);
        console.log("Added exchange_name to portfolio_snapshots_live.");

        // Add exchange_name to paper table
        await pool.query(`
            ALTER TABLE portfolio_snapshots_paper 
            ADD COLUMN IF NOT EXISTS exchange_name VARCHAR(100) DEFAULT 'UNKNOWN'
        `);
        console.log("Added exchange_name to portfolio_snapshots_paper.");

        console.log("Schema migration successful.");
    } catch (err) {
        console.error("Migration Error:", err);
    } finally {
        pool.end();
    }
};

run();
