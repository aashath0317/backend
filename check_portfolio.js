const { Pool } = require('pg');
require('dotenv').config();

const pool = new Pool({
    user: process.env.DB_USER,
    host: process.env.DB_HOST,
    database: process.env.DB_NAME,
    password: process.env.DB_PASSWORD,
    port: process.env.DB_PORT,
});

async function checkSchema() {
    try {
        const res1 = await pool.query("SELECT * FROM information_schema.columns WHERE table_name = 'portfolio_snapshots'");
        console.log("portfolio_snapshots schema:", res1.rows.map(r => `${r.column_name} (${r.data_type})`));

        const res2 = await pool.query("SELECT * FROM portfolio_snapshots LIMIT 1");
        console.log("portfolio_snapshots sample:", res2.rows);

        const res3 = await pool.query("SELECT * FROM information_schema.columns WHERE table_name = 'portfolio_snapshots_paper'");
        console.log("portfolio_snapshots_paper schema:", res3.rows.map(r => `${r.column_name} (${r.data_type})`));

        const res4 = await pool.query("SELECT * FROM portfolio_snapshots_paper LIMIT 1");
        console.log("portfolio_snapshots_paper sample:", res4.rows);
    } catch (err) {
        console.error(err);
    } finally {
        pool.end();
    }
}

checkSchema();
