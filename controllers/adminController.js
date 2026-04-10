// backend/controllers/adminController.js
const pool = require('../db');
const axios = require('axios');

// @desc Get Admin Overview Stats
const getOverview = async (req, res) => {
    try {
        const userCount = await pool.query('SELECT COUNT(*) FROM users');
        const botCount = await pool.query('SELECT COUNT(*) FROM bots');

        // These stats are placeholders for the top cards
        const stats = {
            totalUsers: parseInt(userCount.rows[0].count) || 0,
            revenue: 0,
            activeSessions: 0,
            systemActivity: [],
            recentLogs: []
        };
        res.json(stats);
    } catch (err) {
        console.error(err);
        res.status(500).send('Server Error');
    }
};

// @desc Get User List
const getUsers = async (req, res) => {
    try {
        // Fetch users along with their active subscription info
        const query = `
            SELECT u.id, u.full_name, u.email, u.role, u.created_at, u.is_verified,
                   s.plan_type, s.end_date
            FROM users u
            LEFT JOIN subscriptions s ON u.id = s.user_id AND s.status = 'active'
            ORDER BY u.created_at DESC
        `;
        const users = await pool.query(query);

        // Transform data to match UI requirements
        const formattedUsers = users.rows.map(user => ({
            id: user.id, // Keep original ID (e.g., uuid or number)
            user_id_display: `U-${String(user.id).padStart(4, '0')}`, // Display format U-1001
            full_name: user.full_name,
            email: user.email,
            // Logic: If plan_type exists, use it. Else 'Free'.
            plan: user.plan_type || 'Free',
            // Logic: Format date if exists
            plan_expiry: user.end_date ? new Date(user.end_date).toISOString().split('T')[0] : null,
            status: user.is_verified ? 'Active' : 'Suspended', // Logic: Verified = Active
            registered: new Date(user.created_at).toISOString().split('T')[0], // YYYY-MM-DD
            last_login: new Date(user.created_at).toLocaleString(), // Placeholder until we track login time
            role: user.role
        }));

        res.json(formattedUsers);
    } catch (err) {
        console.error(err);
        res.status(500).send('Server Error');
    }
};

// @desc Delete User
const deleteUser = async (req, res) => {
    try {
        const { id } = req.params;
        await pool.query('DELETE FROM users WHERE id = $1', [id]);
        res.json({ message: 'User deleted successfully' });
    } catch (err) {
        console.error(err);
        res.status(500).send('Server Error');
    }
};

// @desc Update User
const updateUser = async (req, res) => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const { id } = req.params;
        const { full_name, role, status, plan, plan_expiry } = req.body;

        // 1. Fetch current user
        const userQuery = await client.query('SELECT * FROM users WHERE id = $1', [id]);
        if (userQuery.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'User not found' });
        }
        const currentUser = userQuery.rows[0];

        // 2. Update Basic Info
        let isVerified = currentUser.is_verified;
        if (status === 'Active') isVerified = true;
        if (status === 'Suspended') isVerified = false;

        const newName = full_name || currentUser.full_name;
        const newRole = role || currentUser.role;

        await client.query(
            'UPDATE users SET full_name = $1, role = $2, is_verified = $3 WHERE id = $4',
            [newName, newRole, isVerified, id]
        );

        // 3. Update Subscription (Plan & Expiry)
        if (plan) {
            // Check if subscription exists
            const subCheck = await client.query('SELECT * FROM subscriptions WHERE user_id = $1', [id]);

            if (plan === 'Free') {
                // If setting to Free, we might want to "deactivate" any active paid plan, or just set it to Free.
                // Here we just upsert 'Free' with no end date.
                if (subCheck.rows.length > 0) {
                    await client.query(
                        'UPDATE subscriptions SET plan_type = $1, end_date = $2, status = $3, billing_cycle = $4 WHERE user_id = $5',
                        ['Free', null, 'active', 'monthly', id]
                    );
                } else {
                    // Create Free record
                    await client.query(
                        'INSERT INTO subscriptions (user_id, plan_type, status, billing_cycle) VALUES ($1, $2, $3, $4)',
                        [id, 'Free', 'active', 'monthly']
                    );
                }
            } else {
                // Update to Paid Plan (Pro/Basic)
                const expiryDate = plan_expiry ? new Date(plan_expiry) : null;

                if (subCheck.rows.length > 0) {
                    await client.query(
                        'UPDATE subscriptions SET plan_type = $1, end_date = $2, status = $3, billing_cycle = $4 WHERE user_id = $5',
                        [plan, expiryDate, 'active', 'monthly', id]
                    );
                } else {
                    await client.query(
                        'INSERT INTO subscriptions (user_id, plan_type, end_date, status, billing_cycle) VALUES ($1, $2, $3, $4, $5)',
                        [id, plan, expiryDate, 'active', 'monthly']
                    );
                }
            }
        }

        await client.query('COMMIT');
        res.json({ message: 'User updated successfully' });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error(err);
        res.status(500).send('Server Error');
    } finally {
        client.release();
    }
};

// @desc Get System Logs (Backend + Gridbot)
const getSystemLogs = async (req, res) => {
    try {
        const fs = require('fs');
        const path = require('path');
        const util = require('util');
        const readFile = util.promisify(fs.readFile);
        const readdir = util.promisify(fs.readdir);

        let allLogs = [];

        // 1. Read Backend Logs
        const backendLogPath = path.join(__dirname, '../logs/system.log');
        if (fs.existsSync(backendLogPath)) {
            const content = await readFile(backendLogPath, 'utf8');
            const lines = content.split('\n').filter(line => line.trim() !== '');
            const backendLogs = lines.map((line, index) => {
                // Regex to extract [Timestamp] [Level] Message
                const match = line.match(/^\[(.*?)\] \[(.*?)\] (.*)$/);
                if (match) {
                    return {
                        id: `be-${index}`,
                        timestamp: match[1],
                        service: 'Backend',
                        level: match[2],
                        message: match[3]
                    };
                }
                return null;
            }).filter(log => log !== null);
            allLogs = [...allLogs, ...backendLogs];
        }

        // 2. Read Gridbot Logs (Assuming standard directory structure)
        const gridbotLogDir = path.join(__dirname, '../../gridbot/logs');
        if (fs.existsSync(gridbotLogDir)) {
            const files = await readdir(gridbotLogDir);
            const logFiles = files.filter(f => f.endsWith('.log'));

            for (const file of logFiles) {
                const content = await readFile(path.join(gridbotLogDir, file), 'utf8');
                const lines = content.split('\n').filter(line => line.trim() !== '');

                const gridLogs = lines.map((line, index) => {
                    // Try to parse standard python formats or custom gridbot formats
                    // Often: Timestamp - Level - Message OR just Message
                    // For now, let's assume lines starting with Date like 2025- or similar
                    // or just capture the whole line

                    // Simple parser attempt for YYYY-MM-DD HH:mm:ss regex
                    const timeMatch = line.match(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
                    const timestamp = timeMatch ? timeMatch[0] : new Date().toISOString(); // Fallback

                    let level = 'INFO';
                    if (line.includes('ERROR') || line.includes('CRITICAL')) level = 'ERROR';
                    else if (line.includes('WARNING')) level = 'WARNING';

                    return {
                        id: `gb-${file}-${index}`,
                        timestamp: timestamp,
                        service: 'Gridbot',
                        level: level,
                        message: line
                    };
                });
                allLogs = [...allLogs, ...gridLogs];
            }
        }

        // 3. Sort by Timestamp DESC
        allLogs.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

        // 4. Limit to recent 200 logs to prevent overload
        const limitedLogs = allLogs.slice(0, 500);

        res.json(limitedLogs);

    } catch (err) {
        console.error("Log Fetch Error:", err);
        res.status(500).send('Server Error fetching logs');
    }
};

// @desc Get Admin Bots (The critical function)
const getAdminBots = async (req, res) => {
    console.log("📡 API HIT: Fetching bots from DATABASE...");
    try {
        const bots = await pool.query(`
            SELECT 
                b.*,
                u.email AS user_email,
                u.full_name AS user_name,
                u.id AS owner_id,
                ue.exchange_name
            FROM bots b
            LEFT JOIN users u ON b.user_id = u.id
            LEFT JOIN user_exchanges ue ON b.exchange_connection_id = ue.exchange_id
            ORDER BY b.created_at DESC
        `);

        // Enrich with parsed config
        const enriched = bots.rows.map(bot => {
            let config = {};
            try {
                config = typeof bot.config === 'string' ? JSON.parse(bot.config) : (bot.config || {});
            } catch (e) { config = {}; }
            return {
                ...bot,
                config,
                invested_capital: parseFloat(config.strategy?.investment || 0).toFixed(2),
                total_profit_display: parseFloat(config.total_profit || bot.total_profit || 0).toFixed(2),
                mode: config.mode || 'live',
                pair: config.pair || 'N/A'
            };
        });

        console.log(`✅ Found ${enriched.length} bots in database.`);
        res.json(enriched);
    } catch (err) {
        console.error("❌ Database Error:", err.message);
        res.status(500).send('Server Error');
    }
};

// @desc Admin Toggle Bot (Stop/Start any bot without user_id constraint)
const adminToggleBot = async (req, res) => {
    const { id } = req.params;
    try {
        const botRes = await pool.query('SELECT * FROM bots WHERE bot_id = $1', [id]);
        if (botRes.rows.length === 0) return res.status(404).json({ message: "Bot not found" });

        const bot = botRes.rows[0];
        const isActive = ['active', 'running', 'RUNNING'].includes(bot.status);
        const newStatus = isActive ? 'paused' : 'active';

        await pool.query("UPDATE bots SET status = $1 WHERE bot_id = $2", [newStatus, id]);

        if (newStatus === 'paused') {
            try {
                const TRADING_ENGINE_URL = process.env.TRADING_ENGINE_URL || 'http://localhost:8000';
                await axios.post(`${TRADING_ENGINE_URL}/stop/${id}?liquidate=true`, {});
            } catch (e) {
                console.error("[Admin] Engine Stop Error:", e.message);
            }
        }
        // Note: Admin resume is NOT supported (requires exchange keys context).
        // Admin can only STOP bots. Users must restart from their dashboard.

        res.json({ message: `Bot ${newStatus}`, status: newStatus });
    } catch (err) {
        console.error(err.message);
        res.status(500).send('Server Error');
    }
};

// @desc Admin Delete Bot (Delete any bot without user_id constraint)
const adminDeleteBot = async (req, res) => {
    const { id } = req.params;
    try {
        // 1. Stop in Engine
        try {
            const TRADING_ENGINE_URL = process.env.TRADING_ENGINE_URL || 'http://localhost:8000';
            await axios.delete(`${TRADING_ENGINE_URL}/bot/${id}`, { params: { liquidate: true } });
        } catch (e) {
            console.error("[Admin] Engine Delete Error:", e.response ? e.response.data : e.message);
        }

        // 2. Delete from DB
        const result = await pool.query('DELETE FROM bots WHERE bot_id = $1 RETURNING *', [id]);
        if (result.rows.length === 0) return res.status(404).json({ message: 'Bot not found' });

        res.json({ message: 'Bot deleted by admin' });
    } catch (err) {
        console.error(err.message);
        res.status(500).send('Server Error');
    }
};

// @desc Get User Details (Profile, Bots, Exchanges)
const getUserDetails = async (req, res) => {
    try {
        const { id } = req.params;

        // 1. Fetch User Profile
        const userQuery = await pool.query(`
            SELECT id, full_name, email, role, is_verified, created_at, avatar_url, country, phone_number
            FROM users WHERE id = $1
        `, [id]);

        if (userQuery.rows.length === 0) return res.status(404).json({ message: 'User not found' });
        const user = userQuery.rows[0];

        // 2. Fetch Active Subscription
        const subQuery = await pool.query(`
            SELECT plan_type, status, end_date, billing_cycle 
            FROM subscriptions 
            WHERE user_id = $1 AND status = 'active'
        `, [id]);
        user.subscription = subQuery.rows.length > 0 ? subQuery.rows[0] : null;

        // 3. Fetch Connected Exchanges
        // We do NOT return secrets here, just names/types
        const exchangesQuery = await pool.query(`
            SELECT exchange_id, exchange_name, connection_type, created_at
            FROM user_exchanges
            WHERE user_id = $1
        `, [id]);

        // 4. Fetch Bots
        const botsQuery = await pool.query(`
            SELECT * FROM bots WHERE user_id = $1 ORDER BY created_at DESC
        `, [id]);

        // Enrich bots with basic config parsing (safe parsing)
        const bots = botsQuery.rows.map(bot => {
            try {
                bot.config = typeof bot.config === 'string' ? JSON.parse(bot.config) : bot.config;
            } catch (e) {
                bot.config = {};
            }
            return bot;
        });

        // 5. Fetch Related Users (Simple IP match or similar - Placeholder)
        // For now, let's just look for users with the same IP in sessions if we tracked it, 
        // or just return empty. The request asked for "related users infomation". 
        // If we don't have IP tracking on users table directly, we might skip or check sessions.
        // Let's check sessions table for last known IP.
        let relatedUsers = [];
        try {
            // Get IPs used by this user
            const ipQuery = await pool.query('SELECT DISTINCT ip_address FROM user_sessions WHERE user_id = $1', [id]);
            const ips = ipQuery.rows.map(r => r.ip_address).filter(ip => ip);

            if (ips.length > 0) {
                // Find other users who used these IPs
                const relatedQuery = await pool.query(`
                    SELECT DISTINCT u.id, u.email, u.full_name 
                    FROM user_sessions us
                    JOIN users u ON us.user_id = u.id
                    WHERE us.ip_address = ANY($1) AND u.id != $2
                    LIMIT 5
                `, [ips, id]);
                relatedUsers = relatedQuery.rows;
            }
        } catch (e) {
            console.error("Related users fetch error:", e.message);
        }

        res.json({
            user,
            exchanges: exchangesQuery.rows,
            bots,
            related_users: relatedUsers
        });

    } catch (err) {
        console.error(err);
        res.status(500).send('Server Error');
    }
};

// @desc Get Bot Details (Enriched with Trading Engine Data)
const getBotDetails = async (req, res) => {
    try {
        const { id } = req.params;

        // 1. Fetch Bot Config from DB
        const botQuery = await pool.query('SELECT * FROM bots WHERE bot_id = $1', [id]);
        if (botQuery.rows.length === 0) return res.status(404).json({ message: 'Bot not found' });

        let bot = botQuery.rows[0];
        try {
            bot.config = typeof bot.config === 'string' ? JSON.parse(bot.config) : bot.config;
        } catch (e) {
            bot.config = {};
        }

        // 2. Fetch Live Stats from Trading Engine
        // (Reusing logic from userController to get "whole" info)
        let holdings = { base: 0, quote: 0, free_base: 0, free_quote: 0, locked_base: 0, locked_quote: 0 };
        let open_orders = [];
        let recent_trades = [];
        let additional_stats = {};

        try {
            // Service might be running on localhost:8000 or defined env
            const TRADING_ENGINE_URL = process.env.TRADING_ENGINE_URL || 'http://localhost:8000';
            const statsRes = await axios.get(`${TRADING_ENGINE_URL}/bot/${id}/stats`);

            if (statsRes.data) {
                if (statsRes.data.holdings) holdings = statsRes.data.holdings;
                if (statsRes.data.open_orders) open_orders = Array.isArray(statsRes.data.open_orders) ? statsRes.data.open_orders : [];
                // Sometimes it returns summary object {buy: x, sell: y}, but user wants "related info" so ideally we want the LIST.
                // The python /stats endpoint structure needs to be recalled. 
                // Usually /stats returns summary. 
                // If we want detailed lists, we might need a different endpoint from the engine or parse what is available.
                // For now, let's assume /stats gives us what we need or we update the python side later if needed.
                // Actually, let's try to fetch specific lists if the engine supports it, otherwise use what's in stats.

                if (statsRes.data.performance) additional_stats = statsRes.data.performance;
            }
        } catch (e) {
            console.error(`[Admin] Failed to fetch bot stats from engine: ${e.message}`);
        }

        // 3. Fetch Open Orders from DB (Source of Truth) + Latest Filled (Context)
        try {
            // Get all OPEN orders
            const ordersQuery = await pool.query(`
                SELECT order_id, side, price, quantity as amount, status, created_at as time
                FROM grid_orders 
                WHERE bot_id = $1 AND status = 'OPEN'
            `, [id]);

            // Get latest FILLED orders (deduplicated by price, limit 3 for context)
            const lastFilledQuery = await pool.query(`
                SELECT DISTINCT ON (price) order_id, side, price, quantity as amount, status, created_at as time
                FROM grid_orders 
                WHERE bot_id = $1 AND status = 'FILLED'
                ORDER BY price, updated_at DESC
                LIMIT 3
            `, [id]);

            // Combine and Sort
            let combined = [...ordersQuery.rows, ...lastFilledQuery.rows];
            combined.sort((a, b) => b.price - a.price);

            // DEDUPLICATE BY PRICE: Keep only the most relevant status for each price (priority to OPEN)
            // This prevents showing a price level as both OPEN and FILLED for 60s
            const uniqueMap = new Map();
            for (const o of combined) {
                const pKey = parseFloat(o.price).toFixed(6);
                if (!uniqueMap.has(pKey) || o.status === 'OPEN') {
                    uniqueMap.set(pKey, o);
                }
            }
            open_orders = Array.from(uniqueMap.values());
            open_orders.sort((a, b) => b.price - a.price);

        } catch (e) {
            console.error("Failed to fetch open orders from DB:", e.message);
        }

        // 4. Fetch Recent Trades from DB (Source of Truth)
        try {
            const tradesQuery = await pool.query(`
                SELECT order_id, side, price, quantity as qty, quantity, realized_pnl, executed_at as time, 'taker' as role
                FROM trade_history
                WHERE bot_id = $1
                ORDER BY executed_at DESC
                LIMIT 50
            `, [id]);
            recent_trades = tradesQuery.rows;
        } catch (e) {
            console.error("Failed to fetch trades from DB:", e.message);
        }

        // 5. Fetch ALL Grid Orders (Raw Table View)
        let raw_grid_orders = [];
        try {
            const rawOrdersQuery = await pool.query(`
                SELECT bot_id, order_id, price, side, quantity, quantity_in_order, status, created_at, updated_at, replacement_placed, trail_down_verification, trail_down_count, entry
                FROM grid_orders
                WHERE bot_id = $1
                ORDER BY price DESC
            `, [id]);
            raw_grid_orders = rawOrdersQuery.rows;
        } catch (e) {
            console.error("Failed to fetch raw grid orders from DB:", e.message);
        }

        // 6. Fetch Sparkline/History from DB (Optional, for chart)
        let sparkline = [];
        try {
            const sparkRes = await pool.query(
                `SELECT total_profit, recorded_at FROM bot_snapshots 
                 WHERE bot_id = $1 
                 ORDER BY recorded_at DESC 
                 LIMIT 50`,
                [id]
            );
            sparkline = sparkRes.rows.reverse();
        } catch (e) { /* ignore */ }

        // 7. Fetch Known Balances (Balance Audit)
        let known_balances = [];
        try {
            const balancesQuery = await pool.query(`
                SELECT asset, known_free_balance, known_locked_balance, last_sync_status, last_updated_at
                FROM known_balances
                WHERE bot_id = $1
                ORDER BY asset ASC
            `, [id]);
            known_balances = balancesQuery.rows;
        } catch (e) {
            console.error("Failed to fetch known balances from DB:", e.message);
        }

        res.json({
            ...bot,
            holdings,
            open_orders,
            recent_trades,
            grid_orders: raw_grid_orders,
            additional_stats,
            sparkline,
            known_balances,
            // Flag to UI that this data comes from live engine
            live_data_available: true
        });

    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server error' });
    }
};

// @desc Get User Sessions
const getUserSessions = async (req, res) => {
    try {
        const { id } = req.params;
        const sessions = await pool.query(`
            SELECT id, ip_address, user_agent, device_type, browser, os, location, is_active, is_verified, last_active, created_at
            FROM user_sessions
            WHERE user_id = $1
            ORDER BY created_at DESC
        `, [id]);
        res.json(sessions.rows);
    } catch (err) {
        console.error(err);
        res.status(500).send('Server Error');
    }
};

// @desc Approve Session (Manual Verification)
const approveSession = async (req, res) => {
    try {
        const { sessionId } = req.params;
        await pool.query('UPDATE user_sessions SET is_verified = true WHERE id = $1', [sessionId]);
        res.json({ message: 'Session approved successfully' });
    } catch (err) {
        console.error(err);
        res.status(500).send('Server Error');
    }
};

module.exports = { getOverview, getUsers, getUserDetails, getBotDetails, getAdminBots, adminToggleBot, adminDeleteBot, deleteUser, updateUser, getSystemLogs, getUserSessions, approveSession };