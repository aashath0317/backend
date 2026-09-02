// backend/controllers/userController.js
const pool = require('../db');
const axios = require('axios');
const ccxt = require('ccxt');
const sharp = require('sharp');
const path = require('path');
const fs = require('fs');
const speakeasy = require('speakeasy');
const QRCode = require('qrcode');
const { encrypt, decrypt } = require('../utils/encryption');
const { getPublicExchange, getAuthenticatedExchange, invalidateUserExchange } = require('../utils/exchangeCache');
const { createUserNotification } = require('./notificationController');
const { logAudit, getRequestMeta } = require('../utils/auditLogger');

// --- GLOBAL VARIABLES ---
const TRADING_ENGINE_URL = process.env.TRADING_ENGINE_URL || 'http://localhost:8000';
const BOT_SECRET = process.env.BOT_SECRET || 'my_super_secure_bot_secret_123';

// ============================================================
// 1. USER & PROFILE
// ============================================================

const getMe = async (req, res) => {
    try {
        // Query profile_complete column (will be added by migration)
        const userQuery = await pool.query('SELECT id, email, full_name, country, phone_number, role, is_verified, profile_complete, language, timezone, avatar_url, preferences, is_two_factor_enabled FROM users WHERE id = $1', [req.user.id]);
        if (userQuery.rows.length === 0) return res.status(404).json({ message: 'User not found' });

        const user = userQuery.rows[0];
        const botQuery = await pool.query("SELECT * FROM bots WHERE user_id = $1 AND bot_type != 'SKIPPED'", [req.user.id]);

        // Check for keys
        const liveExQuery = await pool.query("SELECT 1 FROM user_exchanges WHERE user_id = $1 AND exchange_name NOT LIKE '%_paper' LIMIT 1", [req.user.id]);
        const paperExQuery = await pool.query("SELECT 1 FROM user_exchanges WHERE user_id = $1 AND exchange_name LIKE '%_paper' LIMIT 1", [req.user.id]);

        // Check session verification status
        let sessionVerified = true;
        if (req.user.sessionId) {
            const sessionRes = await pool.query('SELECT is_verified FROM user_sessions WHERE id = $1', [req.user.sessionId]);
            if (sessionRes.rows.length > 0) {
                sessionVerified = sessionRes.rows[0].is_verified;
            }
        }

        res.json({
            user: user,
            // Logic: If profile_complete column exists and is true, then true.
            // If it null/false, checks full_name fallback (for safety if migration failed, but we want to enforce the flag)
            // UPDATED: Use strict flag if available, otherwise fallback (or just use flag?)
            // Let's rely on the flag. If it's NULL (pre-migration for some reason), fallback to name.
            profileComplete: user.profile_complete === true || (user.profile_complete === undefined && !!user.full_name),
            botCreated: botQuery.rows.length > 0,
            hasExchange: (liveExQuery.rows.length > 0 || paperExQuery.rows.length > 0),
            hasLiveExchange: liveExQuery.rows.length > 0,
            hasPaperExchange: paperExQuery.rows.length > 0,
            is_verified: user.is_verified && sessionVerified, // Combined email and device verification
            language: user.language,
            timezone: user.timezone,
            avatar_url: user.avatar_url,
            preferences: user.preferences
        });
    } catch (err) { console.error(err.message); res.status(500).send('Server Error'); }
};

const updateProfile = async (req, res) => {
    const { full_name, country, phone, profileComplete } = req.body;
    try {
        // Build dynamic query
        let query = "UPDATE users SET ";
        const values = [];
        let idx = 1;

        if (full_name !== undefined) { query += `full_name = $${idx++}, `; values.push(full_name); }
        if (country !== undefined) { query += `country = $${idx++}, `; values.push(country); }
        if (phone !== undefined) { query += `phone_number = $${idx++}, `; values.push(phone); }

        // Handle profileComplete flag explicitly
        if (profileComplete !== undefined) {
            query += `profile_complete = $${idx++}, `;
            values.push(profileComplete);
        }

        // New Fields
        if (req.body.language !== undefined) { query += `language = $${idx++}, `; values.push(req.body.language); }
        if (req.body.timezone !== undefined) { query += `timezone = $${idx++}, `; values.push(req.body.timezone); }
        if (req.body.avatar_url !== undefined) { query += `avatar_url = $${idx++}, `; values.push(req.body.avatar_url); }
        if (req.body.preferences !== undefined) {
            query += `preferences = $${idx++}, `;
            values.push(req.body.preferences);
        }

        // Remove trailing comma
        query = query.slice(0, -2);

        query += ` WHERE id = $${idx} RETURNING *`;
        values.push(req.user.id);

        const updatedUser = await pool.query(query, values);
        res.json(updatedUser.rows[0]);
    } catch (err) { console.error(err.message); res.status(500).send('Server Error'); }
};

const uploadAvatar = async (req, res) => {
    let filePath = null;
    try {
        if (!req.file) return res.status(400).json({ message: 'No file uploaded' });

        filePath = req.file.path;
        const targetFilename = `${path.parse(req.file.filename).name}.webp`;
        const targetPath = path.join(path.dirname(filePath), targetFilename);

        // Process image with sharp: resize to 600x600 (cover) and convert to webp
        await sharp(filePath)
            .resize(600, 600, {
                fit: 'cover',
                position: 'center'
            })
            .webp({ quality: 80 })
            .toFile(targetPath);

        // Construct URL
        const avatarUrl = `${process.env.BACKEND_URL || 'http://localhost:5000'}/uploads/${targetFilename}`;

        // Update DB
        await pool.query('UPDATE users SET avatar_url = $1 WHERE id = $2', [avatarUrl, req.user.id]);

        res.json({ avatar_url: avatarUrl, message: 'Avatar updated successfully' });
    } catch (err) {
        console.error("Avatar Upload Error:", err.message);
        res.status(500).json({ message: 'Error processing image: ' + err.message });
    } finally {
        // Cleanup: original uploaded file
        if (filePath && fs.existsSync(filePath)) {
            try {
                fs.unlinkSync(filePath);
            } catch (unlinkErr) {
                console.error("Error deleting temp file:", unlinkErr.message);
            }
        }
    }
};

const getActiveSessions = async (req, res) => {
    try {
        const result = await pool.query(
            'SELECT id, ip_address, user_agent, device_type, browser, os, location, last_active, created_at FROM user_sessions WHERE user_id = $1 AND is_active = TRUE ORDER BY last_active DESC',
            [req.user.id]
        );
        res.json(result.rows);
    } catch (err) {
        console.error("Fetch Sessions Error:", err.message);
        res.status(500).send('Server Error');
    }
};

const revokeSession = async (req, res) => {
    const { id } = req.params;
    try {
        await pool.query(
            'UPDATE user_sessions SET is_active = FALSE WHERE id = $1 AND user_id = $2',
            [id, req.user.id]
        );
        res.json({ message: 'Session revoked successfully' });
    } catch (err) {
        console.error("Revoke Session Error:", err.message);
        res.status(500).send('Server Error');
    }
};

const runMigrationFix = async (req, res) => {
    try {
        console.log("Running Migration Fix...");
        // Check if column exists
        const check = await pool.query("SELECT column_name FROM information_schema.columns WHERE table_name='users' AND column_name='profile_complete'");

        if (check.rows.length === 0) {
            await pool.query("ALTER TABLE users ADD COLUMN profile_complete BOOLEAN DEFAULT FALSE");
            // Migrate existing users: If they have name/phone, mark them complete (Keep legacy behavior for old users)
            // But we can be specific: Only if they have ALL fields?
            // Let's stick to name for legacy compat, BUT the current user reporting the bug will be marked TRUE.
            // There is no easy way to distinguish.
            // UNLESS we check if they have created_at < NOW() - 1 hour? To strictly target old users?
            // The bug reporter might be new.

            // Let's just migrate all with full_name. The user can just 'Reset' or we can manually fix them if they complain again (or give them a 'Reset' button).
            await pool.query("UPDATE users SET profile_complete = TRUE WHERE full_name IS NOT NULL AND full_name != ''");

            res.send("Migration Ran: Added profile_complete column and migrated data.");
        } else {
            res.send("Migration Skipped: Column already exists.");
        }
    } catch (e) {
        console.error("Migration Error:", e);
        res.status(500).send("Migration Failed: " + e.message);
    }
};

// 2. EXCHANGE MANAGEMENT
// ============================================================

const getSupportedExchanges = (req, res) => {
    res.json([
        { id: 'binance', name: 'Binance', required_fields: ['api_key', 'api_secret'] },
        { id: 'okx', name: 'OKX', required_fields: ['api_key', 'api_secret', 'passphrase'] },
        { id: 'kucoin', name: 'KuCoin', required_fields: ['api_key', 'api_secret', 'passphrase'] },
    ]);
};

const addExchange = async (req, res) => {
    const { exchange_name, api_key, api_secret, passphrase } = req.body;
    console.log(`[DEBUG addExchange] exchange_name="${exchange_name}", api_key starts with="${api_key?.substring(0, 6)}..."`);
    try {
        const exchangeId = exchange_name.replace('_paper', '').toLowerCase();

        if (ccxt[exchangeId]) {
            const config = {
                apiKey: api_key,
                secret: api_secret,
                password: passphrase,
                enableRateLimit: true
            };

            const ex = new ccxt[exchangeId](config);

            // Test connection immediately
            if (exchange_name.includes('_paper')) {
                if (exchangeId === 'bybit') {
                    // Manual Bybit Demo Trading Support
                    if (typeof ex.enableDemoTrading === 'function') {
                        ex.enableDemoTrading(true);
                    } else {
                        // Fallback in case CCXT version is old
                        ex.setSandboxMode(true);
                        ex.urls.api = {
                            spot: 'https://api-demo.bybit.com',
                            futures: 'https://api-demo.bybit.com',
                            v2: 'https://api-demo.bybit.com',
                            public: 'https://api-demo.bybit.com',
                            private: 'https://api-demo.bybit.com'
                        };
                    }
                } else if (exchangeId === 'binance') {
                    // Manual Binance Demo Trading Support (Dual Market)
                    const spotEx = new ccxt.pro.binance({ ...config, options: { defaultType: 'spot' } });
                    const futureEx = new ccxt.pro.binance({ ...config, options: { defaultType: 'future' } });

                    if (typeof spotEx.enableDemoTrading === 'function') {
                        spotEx.enableDemoTrading(true);
                        futureEx.enableDemoTrading(true);
                    } else {
                        spotEx.setSandboxMode(true);
                        futureEx.setSandboxMode(true);
                    }

                    try {
                        console.log(`[DEBUG binance_paper] Validating both Spot and Futures markets...`);
                        await Promise.all([spotEx.fetchBalance(), futureEx.fetchBalance()]);
                        console.log(`[DEBUG binance_paper] Dual-Market Validation Successful.`);
                    } catch (authErr) {
                        console.error(`Exchange Auth Error (${exchangeId} Paper Dual-Market):`, authErr.message);
                        return res.status(400).json({ message: `Authentication failed on Binance Testnet: ${authErr.message}` });
                    } finally {
                        await spotEx.close();
                        await futureEx.close();
                    }

                    // Skip the regular validation below since we just did it
                    return proceedWithSave();

                } else if (ex.has['sandbox']) {
                    ex.setSandboxMode(true);
                } else if (exchangeId === 'okx') {
                    // Manual OKX Sandbox
                    ex.options['sandboxMode'] = true;
                    ex.headers = ex.headers || {};
                    ex.headers['x-simulated-trading'] = '1';
                } else {
                    return res.status(400).json({ message: 'This exchange does not support Paper Trading (Sandbox).' });
                }
            }

            // Validate keys by fetching balance (for all except the special binance dual-market check above)
            try {
                await ex.fetchBalance();
            } catch (authErr) {
                console.error(`Exchange Auth Error (${exchangeId}):`, authErr.message);
                return res.status(400).json({ message: `Authentication failed: ${authErr.message}` });
            }

            // Helper to proceed with database save
            async function proceedWithSave() {
                const encryptedKey = encrypt(api_key);
                const encryptedSecret = encrypt(api_secret);
                const encryptedPassphrase = passphrase ? encrypt(passphrase) : null;

                // Check if already exists
                const existing = await pool.query(
                    'SELECT * FROM user_exchanges WHERE user_id = $1 AND exchange_name = $2',
                    [req.user.id, exchange_name]
                );

                if (existing.rows.length > 0) {
                    await pool.query(
                        'UPDATE user_exchanges SET api_key = $1, api_secret = $2, passphrase = $3 WHERE user_id = $4 AND exchange_name = $5',
                        [encryptedKey, encryptedSecret, encryptedPassphrase, req.user.id, exchange_name]
                    );
                    invalidateUserExchange(exchange_name, req.user.id);
                    return res.json({ message: 'Exchange updated successfully' });
                }

                const newExchange = await pool.query(
                    'INSERT INTO user_exchanges (user_id, exchange_name, api_key, api_secret, passphrase, connection_type) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
                    [req.user.id, exchange_name, encryptedKey, encryptedSecret, encryptedPassphrase, 'manual']
                );

                res.json({ message: 'Exchange added successfully', exchange: newExchange.rows[0] });

                // Audit log: exchange added
                const addMeta = getRequestMeta(req);
                logAudit({ userId: req.user.id, action: 'ADD_EXCHANGE', entity: 'exchange', entityId: newExchange.rows[0].exchange_id, details: { exchange_name }, ipAddress: addMeta.ipAddress, userAgent: addMeta.userAgent });
            }

            return proceedWithSave();

        } else {
            return res.status(400).json({ message: 'Invalid exchange' });
        }

        const encryptedKey = encrypt(api_key);
        const encryptedSecret = encrypt(api_secret);
        const encryptedPassphrase = passphrase ? encrypt(passphrase) : null;

        // Check if already exists
        const existing = await pool.query(
            'SELECT * FROM user_exchanges WHERE user_id = $1 AND exchange_name = $2',
            [req.user.id, exchange_name]
        );

        if (existing.rows.length > 0) {
            await pool.query(
                'UPDATE user_exchanges SET api_key = $1, api_secret = $2, passphrase = $3 WHERE user_id = $4 AND exchange_name = $5',
                [encryptedKey, encryptedSecret, encryptedPassphrase, req.user.id, exchange_name]
            );
            invalidateUserExchange(exchange_name, req.user.id);
            return res.json({ message: 'Exchange updated successfully' });
        }

        const newExchange = await pool.query(
            'INSERT INTO user_exchanges (user_id, exchange_name, api_key, api_secret, passphrase, connection_type) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
            [req.user.id, exchange_name, encryptedKey, encryptedSecret, encryptedPassphrase, 'manual']
        );

        res.json(newExchange.rows[0]);
    } catch (err) { console.error(err.message); res.status(500).send('Server Error'); }
};

const deleteExchange = async (req, res) => {
    const { name } = req.params;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        // 1. Get Exchange ID
        const exQuery = await client.query("SELECT exchange_id FROM user_exchanges WHERE user_id = $1 AND exchange_name = $2", [req.user.id, name]);
        if (exQuery.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'Exchange not found' });
        }
        const exchangeId = exQuery.rows[0].exchange_id;

        // 2. Find Associated Bots
        const botsQuery = await client.query("SELECT bot_id FROM bots WHERE user_id = $1 AND exchange_connection_id = $2", [req.user.id, exchangeId]);

        // 3. Stop & Delete Bots
        for (const bot of botsQuery.rows) {
            try {
                // Stop in Engine (fail-safe)
                await axios.delete(`${TRADING_ENGINE_URL}/bot/${bot.bot_id}`);
            } catch (e) {
                console.error(`Failed to stop bot ${bot.bot_id} on engine:`, e.message);
            }
            // Delete from DB
            await client.query("DELETE FROM bots WHERE bot_id = $1", [bot.bot_id]);
        }

        // 4. Delete Exchange
        await client.query("DELETE FROM user_exchanges WHERE exchange_id = $1", [exchangeId]);
        invalidateUserExchange(name, req.user.id);

        await client.query('COMMIT');

        // Audit log: exchange deleted
        const delMeta = getRequestMeta(req);
        logAudit({ userId: req.user.id, action: 'DELETE_EXCHANGE', entity: 'exchange', entityId: exchangeId, details: { exchange_name: name, bots_deleted: botsQuery.rows.length }, ipAddress: delMeta.ipAddress, userAgent: delMeta.userAgent });

        res.json({ message: 'Exchange disconnected and associated bots removed.' });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error(err.message);
        res.status(500).send('Server Error');
    } finally {
        client.release();
    }
};

const authExchange = (req, res) => { res.status(501).json({ message: "OAuth not implemented" }); };
const authExchangeCallback = async (req, res) => { res.redirect(`${process.env.FRONTEND_URL}/dashboard`); };

const getUserExchanges = async (req, res) => {
    try {
        const result = await pool.query('SELECT exchange_name, created_at, connection_type FROM user_exchanges WHERE user_id = $1', [req.user.id]);
        res.json(result.rows);
    } catch (err) { console.error(err.message); res.status(500).send('Server Error'); }
};

// ============================================================
// 3. BOT MANAGEMENT
// ============================================================

const createBot = async (req, res) => {
    const { bot_name, quote_currency, bot_type, plan, billing_cycle, description, config, icon, status, mode = 'live' } = req.body;

    try {
        if (plan) {
            await pool.query('INSERT INTO subscriptions (user_id, plan_type, billing_cycle) VALUES ($1, $2, $3)', [req.user.id, plan, billing_cycle]);
        }

        // Find correct keys — use the specific exchange requested in config, not just the first one
        const configObj_early = typeof config === 'object' ? config : JSON.parse(config || '{}');
        const requestedExchange = (configObj_early.exchange || '').toLowerCase().replace(/_paper/i, '');

        let exchangeQuery = 'SELECT * FROM user_exchanges WHERE user_id = $1 ';
        exchangeQuery += mode === 'paper' ? "AND exchange_name LIKE '%_paper' " : "AND exchange_name NOT LIKE '%_paper' ";

        const exchangeParams = [req.user.id];
        if (requestedExchange && requestedExchange !== 'mock') {
            exchangeQuery += `AND exchange_name ILIKE $2 `;
            exchangeParams.push(`%${requestedExchange}%`);
        }
        exchangeQuery += 'ORDER BY created_at DESC LIMIT 1';

        console.log(`[createBot] Looking for exchange key: ${requestedExchange}, mode: ${mode}`);
        const exchangeRes = await pool.query(exchangeQuery, exchangeParams);

        // Strict check: Must have keys for EITHER mode now
        if (exchangeRes.rows.length === 0) {
            return res.status(400).json({ message: `No ${mode} exchange connected for '${requestedExchange}'. Please connect keys first.` });
        }

        const exchangeData = exchangeRes.rows[0];
        const exchangeId = exchangeData.exchange_id;
        console.log(`[createBot] Using exchange key: ${exchangeData.exchange_name}`);

        console.log("createBot Payload:", JSON.stringify(req.body, null, 2)); // DEBUG LOG
        let configObj = typeof config === 'object' ? config : JSON.parse(config || '{}');
        console.log("Parsed Config:", JSON.stringify(configObj, null, 2)); // DEBUG LOG

        configObj.mode = mode;
        configObj.total_profit = 0;
        configObj.trade_count = 0;

        // Extract Strategy early to check for investment there
        const strat = configObj.strategy || {};

        // ? CORRECT LOCATION: Inside the function calls
        // Fallback Sequence: config.investment -> req.body.investment -> strategy.investment
        const investmentAmount = parseFloat(configObj.investment || req.body.investment || strat.investment || 0);
        console.log("Resolved Investment Amount:", investmentAmount); // DEBUG LOG

        const configStr = JSON.stringify(configObj);

        const newBot = await pool.query(
            `INSERT INTO bots (user_id, exchange_connection_id, bot_name, quote_currency, bot_type, status, description, config, icon_url) 
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
            [req.user.id, exchangeId, bot_name || 'Grid Bot', quote_currency || 'USDT', bot_type, 'starting', description, configStr, icon]
        );

        // Start Engine
        try {
            const apiKey = decrypt(exchangeData.api_key);
            const apiSecret = decrypt(exchangeData.api_secret);
            const passphrase = exchangeData.passphrase ? decrypt(exchangeData.passphrase) : null;

            // Override for MOCK exchange
            const isMock = configObj.exchange && configObj.exchange.toUpperCase() === 'MOCK';
            const realExchangeName = isMock ? 'mock' : exchangeData.exchange_name.replace('_paper', '').toLowerCase();

            // Map Backend Logic to GridBot Pydantic Schema
            const isTestnet = mode === 'paper';

            // Extract Grid Params
            let strategy = configObj.strategy || {};
            // If strategy came as a string inside configObj
            if (typeof strategy === 'string') {
                try { strategy = JSON.parse(strategy); } catch (e) { }
            }

            await axios.post(`${TRADING_ENGINE_URL}/start`, {
                bot_id: newBot.rows[0].bot_id,
                user_id: req.user.id,
                exchange: realExchangeName,
                pair: configObj.pair || `${quote_currency}/USDT`,
                api_key: apiKey,
                api_secret: apiSecret,
                passphrase: passphrase,
                mode: isTestnet ? 'paper' : 'live',
                investment: investmentAmount,
                strategy: {
                    upper_price: parseFloat(strategy.upper_limit || strategy.upper_price || 0),
                    lower_price: parseFloat(strategy.lower_limit || strategy.lower_price || 0),
                    grids: parseInt(strategy.grid_count || strategy.grids || 10),
                    spacing: (strategy.grid_type || "ARITHMETIC").toLowerCase() === 'geometric' ? 'geometric' : 'arithmetic',
                    // Infinity Grid Fields
                    order_size_type: strategy.order_size_type || 'quote',
                    amount_per_grid: parseFloat(strategy.amount_per_grid || 0),
                    grid_gap: parseFloat(strategy.grid_gap || 0),
                    grid_gap: parseFloat(strategy.grid_gap || 0),
                    trailing_up: !!strategy.trailing_up,
                    trailing_down: !!strategy.trailing_down,
                    profit_mode: strategy.profit_mode || 'USDT_ONLY',
                    fiat_profit_style: strategy.fiat_profit_style || 'SPLIT',
                    profit_split_ratio: parseFloat(strategy.profit_split_ratio || 0.5),
                    profit_currency_type: strategy.profit_currency_type || 'quote',
                    initial_base_balance_allocation: parseFloat(strategy.initial_base_balance_allocation || 0),
                    initial_quote_balance_allocation: parseFloat(strategy.initial_quote_balance_allocation || 0)
                },
                risk_management: configObj.risk_management || null
            });
            console.log(`🚀 Engine Started Bot ${newBot.rows[0].bot_id} in ${mode} mode`);

            // Send success notification
            await createUserNotification(
                req.user.id,
                "Bot Deployed Successfully",
                `Your ${bot_name || 'Grid Bot'} has been deployed and the trading engine started.`,
                "success"
            );

        } catch (engineError) {
            console.error(`❌ Engine Start Failed Details:`, engineError.response ? engineError.response.data : engineError.message);
            console.error(`❌ Engine Start Stack:`, engineError.stack); // ADDED FOR DEBUGGING
            await pool.query("UPDATE bots SET status = 'error' WHERE bot_id = $1", [newBot.rows[0].bot_id]);

            // Send error notification
            await createUserNotification(
                req.user.id,
                "Bot Engine Failed",
                `The bot was saved, but the trading engine failed to start for ${bot_name || 'Grid Bot'}.`,
                "error"
            );

            return res.json({ ...newBot.rows[0], warning: "Bot saved but engine failed to start." });
        }

        // Audit log: bot created
        const createMeta = getRequestMeta(req);
        logAudit({ userId: req.user.id, action: 'CREATE_BOT', entity: 'bot', entityId: newBot.rows[0].bot_id, details: { bot_name, bot_type, pair, mode }, ipAddress: createMeta.ipAddress, userAgent: createMeta.userAgent });

        res.json(newBot.rows[0]);
    } catch (err) { console.error(err.message); res.status(500).send('Server Error'); }
};

const toggleBot = async (req, res) => {
    const { id } = req.params;
    try {
        const botRes = await pool.query('SELECT * FROM bots WHERE bot_id = $1 AND user_id = $2', [id, req.user.id]);
        if (botRes.rows.length === 0) return res.status(404).json({ message: "Bot not found" });

        const bot = botRes.rows[0];
        // Fix: Check for all active states (active, running, RUNNING)
        const isActive = ['active', 'running', 'RUNNING'].includes(bot.status);
        const newStatus = isActive ? 'paused' : 'active';
        let config = typeof bot.config === 'string' ? JSON.parse(bot.config) : bot.config;

        await pool.query("UPDATE bots SET status = $1 WHERE bot_id = $2", [newStatus, id]);

        if (newStatus === 'paused') {
            try {
                // === SAVE CURRENT VALUE BEFORE LIQUIDATING ===
                // Fetch current holdings from trading engine BEFORE stopping
                let currentValue = 0;
                try {
                    const statsRes = await axios.get(`${TRADING_ENGINE_URL}/bot/${id}/stats`);
                    if (statsRes.data && statsRes.data.holdings) {
                        const holdings = statsRes.data.holdings;

                        // Get current market price for accurate valuation
                        let currentPrice = 0;
                        const exRes = await pool.query('SELECT * FROM user_exchanges WHERE exchange_id = $1', [bot.exchange_connection_id]);
                        if (exRes.rows.length > 0) {
                            const exData = exRes.rows[0];
                            const exchangeId = exData.exchange_name.replace('_paper', '').toLowerCase();
                            const apiKey = decrypt(exData.api_key);
                            const apiSecret = decrypt(exData.api_secret);
                            const password = exData.passphrase ? decrypt(exData.passphrase) : undefined;

                            if (ccxt[exchangeId]) {
                                const exchange = getAuthenticatedExchange({
                                    exchangeId,
                                    userId: req.user.id,
                                    apiKey,
                                    apiSecret,
                                    password,
                                    sandbox: config.mode === 'paper' || exData.exchange_name.includes('_paper')
                                });

                                try {
                                    const ticker = await exchange.fetchTicker(config.pair);
                                    currentPrice = ticker.last || 0;
                                } catch (e) {
                                    console.error("Failed to fetch ticker for current value:", e.message);
                                }
                            }
                        }

                        // Calculate current value: (base * price) + quote + reserve
                        const baseValue = (holdings.base || 0) * currentPrice;
                        const quoteValue = holdings.quote || 0;
                        const reserveValue = holdings.reserve || 0;
                        currentValue = baseValue + quoteValue + reserveValue;

                        console.log(`[toggleBot] Bot ${id} Current Value: $${currentValue.toFixed(2)} (Base: ${holdings.base} @ $${currentPrice}, Quote: ${quoteValue}, Reserve: ${reserveValue})`);
                    }
                } catch (e) {
                    console.error("Failed to fetch holdings for current value:", e.message);
                }

                // Save current value to bot config in database
                if (currentValue > 0) {
                    config.current_value = currentValue;
                    await pool.query("UPDATE bots SET config = $1 WHERE bot_id = $2", [JSON.stringify(config), id]);
                    console.log(`[toggleBot] Bot ${id} Current Value saved: $${currentValue.toFixed(2)}`);
                }

                // Now stop the bot with liquidation
                await axios.post(`${TRADING_ENGINE_URL}/stop/${id}?liquidate=true`, {});
            } catch (e) {
                console.error("Engine Stop Error:", e.message);
            }
        } else {
            // Resume
            const exRes = await pool.query('SELECT * FROM user_exchanges WHERE exchange_id = $1', [bot.exchange_connection_id]);
            if (exRes.rows.length > 0) {
                const exData = exRes.rows[0];
                const apiKey = decrypt(exData.api_key);
                const apiSecret = decrypt(exData.api_secret);
                const passphrase = exData.passphrase ? decrypt(exData.passphrase) : null;

                // Override for MOCK exchange
                const isMock = config.exchange && config.exchange.toUpperCase() === 'MOCK';
                const realExName = isMock ? 'mock' : exData.exchange_name.replace('_paper', '').toLowerCase();

                try {
                    const isTestnet = config.mode === 'paper' || exData.exchange_name.includes('_paper');
                    const strategy = config.strategy || {};

                    // Use saved current_value (from last stop) instead of original investment
                    // This prevents pulling extra funds from wallet on restart
                    const effectiveInvestment = parseFloat(config.current_value || strategy.investment || 0);
                    console.log(`[toggleBot] Bot ${id} Restart - Using Investment: $${effectiveInvestment.toFixed(2)} (current_value: ${config.current_value}, original: ${strategy.investment})`);

                    await axios.post(`${TRADING_ENGINE_URL}/start`, {
                        bot_id: parseInt(id),
                        user_id: req.user.id,
                        exchange: realExName,
                        pair: config.pair,
                        api_key: apiKey,
                        api_secret: apiSecret,
                        passphrase: passphrase,
                        mode: isTestnet ? 'paper' : 'live',
                        investment: effectiveInvestment,
                        strategy: {
                            upper_price: parseFloat(strategy.upper_limit || strategy.upper_price || 0),
                            lower_price: parseFloat(strategy.lower_limit || strategy.lower_price || 0),
                            grids: parseInt(strategy.grid_count || strategy.grids || 10),
                            spacing: (strategy.grid_type || "ARITHMETIC").toLowerCase() === 'geometric' ? 'geometric' : 'arithmetic',
                            // Infinity Grid Fields
                            order_size_type: strategy.order_size_type || 'quote',
                            amount_per_grid: parseFloat(strategy.amount_per_grid || 0),
                            grid_gap: parseFloat(strategy.grid_gap || 0),
                            trailing_up: !!strategy.trailing_up,
                            trailing_down: !!strategy.trailing_down,
                            profit_mode: strategy.profit_mode || 'USDT_ONLY',
                            fiat_profit_style: strategy.fiat_profit_style || 'SPLIT',
                            profit_split_ratio: parseFloat(strategy.profit_split_ratio || 0.5),
                            profit_currency_type: strategy.profit_currency_type || 'quote'
                        },
                        risk_management: config.risk_management || null
                    });
                } catch (e) { console.error("Engine Resume Error:", e.message); }
            }
        }

        // Send notification
        await createUserNotification(
            req.user.id,
            newStatus === 'active' ? "Bot Resumed" : "Bot Paused",
            `Your bot '${bot.bot_name}' has been successfully ${newStatus === 'active' ? 'resumed' : 'paused'}.`,
            "info"
        );

        res.json({ message: `Bot ${newStatus}`, status: newStatus });
    } catch (err) { console.error(err.message); res.status(500).send('Server Error'); }
};

const updateBot = async (req, res) => {
    const { id } = req.params;
    const { bot_name, bot_type, status, description, config, icon, added_investment } = req.body;
    try {
        // 1. Fetch current bot to get secrets and current state
        const currentBotRes = await pool.query('SELECT * FROM bots WHERE bot_id = $1 AND user_id = $2', [id, req.user.id]);
        if (currentBotRes.rows.length === 0) return res.status(404).json({ message: 'Bot not found' });
        const currentBot = currentBotRes.rows[0];

        // 2. Prepare updated config
        let oldConfig = typeof currentBot.config === 'string' ? JSON.parse(currentBot.config || '{}') : currentBot.config;
        let incomingConfig = typeof config === 'object' ? config : JSON.parse(config || '{}');

        // MERGE: Keep old stats (total_profit, trade_count) while overwriting settings
        let newConfig = {
            ...oldConfig,
            ...incomingConfig,
            strategy: {
                ...(oldConfig.strategy || {}),
                ...(incomingConfig.strategy || {})
            },
            risk_management: {
                ...(oldConfig.risk_management || {}),
                ...(incomingConfig.risk_management || {})
            }
        };

        // Handle Added Investment
        if (added_investment && !isNaN(added_investment)) {
            const oldInv = parseFloat(newConfig.strategy.investment || 0);
            newConfig.strategy.investment = oldInv + parseFloat(added_investment);
        }

        const configStr = JSON.stringify(newConfig);

        const updatedBot = await pool.query(
            `UPDATE bots SET bot_name = $1, bot_type = $2, status = $3, description = $4, config = $5, icon_url = $6 WHERE bot_id = $7 AND user_id = $8 RETURNING *`,
            [bot_name, bot_type, status, description, configStr, icon, id, req.user.id]
        );

        // 4. If Active, Restart Engine
        const effectiveStatus = status || currentBot.status;

        if (effectiveStatus === 'active' || effectiveStatus === 'running') {
            // Stop old instance - liquidate if adding investment to clear existing positions
            const liquidateOnStop = added_investment && !isNaN(added_investment) && parseFloat(added_investment) > 0;
            try {
                await axios.post(`${TRADING_ENGINE_URL}/stop/${id}?liquidate=${liquidateOnStop}`, {});
            } catch (e) {
                console.log("Stop failed (maybe not running): " + e.message);
            }

            // Get Secrets for Start
            const exRes = await pool.query('SELECT * FROM user_exchanges WHERE exchange_id = $1', [currentBot.exchange_connection_id]);
            if (exRes.rows.length > 0) {
                const exData = exRes.rows[0];
                const apiKey = decrypt(exData.api_key);
                const apiSecret = decrypt(exData.api_secret);
                const passphrase = exData.passphrase ? decrypt(exData.passphrase) : null;

                // Override for MOCK exchange
                const isMock = newConfig.exchange && newConfig.exchange.toUpperCase() === 'MOCK';
                const realExName = isMock ? 'mock' : exData.exchange_name.replace('_paper', '').toLowerCase();

                const isTestnet = newConfig.mode === 'paper';
                const strategy = newConfig.strategy || {};

                await axios.post(`${TRADING_ENGINE_URL}/start`, {
                    bot_id: parseInt(id),
                    user_id: req.user.id,
                    exchange: realExName,
                    pair: newConfig.pair,
                    api_key: apiKey,
                    api_secret: apiSecret,
                    passphrase: passphrase,
                    mode: isTestnet ? 'paper' : 'live',
                    investment: parseFloat(strategy.investment || 0),
                    strategy: {
                        upper_price: parseFloat(strategy.upper_limit || strategy.upper_price || 0),
                        lower_price: parseFloat(strategy.lower_limit || strategy.lower_price || 0),
                        grids: parseInt(strategy.grid_count || strategy.grids || 10),
                        spacing: (strategy.grid_type || "ARITHMETIC").toLowerCase() === 'geometric' ? 'geometric' : 'arithmetic',
                        // Infinity Grid Fields
                        order_size_type: strategy.order_size_type || 'quote',
                        amount_per_grid: parseFloat(strategy.amount_per_grid || 0),
                        grid_gap: parseFloat(strategy.grid_gap || 0),
                        trailing_up: !!strategy.trailing_up,
                        trailing_down: !!strategy.trailing_down,
                        profit_mode: strategy.profit_mode || 'USDT_ONLY',
                        fiat_profit_style: strategy.fiat_profit_style || 'SPLIT',
                        profit_split_ratio: parseFloat(strategy.profit_split_ratio || 0.5),
                        profit_currency_type: strategy.profit_currency_type || 'quote'
                    },
                    risk_management: newConfig.risk_management || null
                });
            }
        }

        // Send Notification
        await createUserNotification(
            req.user.id,
            "Bot Updated",
            `Settings for your bot '${updatedBot.rows[0].bot_name}' have been saved.`,
            "info"
        );

        res.json(updatedBot.rows[0]);
    } catch (err) { console.error(err.message); res.status(500).send('Server Error'); }
};

const deleteBot = async (req, res) => {
    try {
        const { id } = req.params;

        // 1. Fetch Keys to support Offline Liquidation
        let credsPayload = null;
        try {
            const botQuery = await pool.query('SELECT * FROM bots WHERE bot_id = $1 AND user_id = $2', [id, req.user.id]);
            if (botQuery.rows.length > 0) {
                const bot = botQuery.rows[0];
                const config = typeof bot.config === 'string' ? JSON.parse(bot.config || '{}') : bot.config;
                const strategy = config.strategy || {};

                // Get Exchange Keys
                // Get Exchange Keys - FIXED Column Name
                const exRes = await pool.query('SELECT * FROM user_exchanges WHERE exchange_id = $1', [bot.exchange_connection_id]);
                if (exRes.rows.length > 0) {
                    const exData = exRes.rows[0];
                    credsPayload = {
                        api_key: decrypt(exData.api_key),
                        api_secret: decrypt(exData.api_secret),
                        passphrase: exData.passphrase ? decrypt(exData.passphrase) : null,
                        exchange: exData.exchange_name.replace('_paper', '').toLowerCase(),
                        pair: config.pair,
                        mode: config.mode || 'live'
                    };
                }
            }
        } catch (e) {
            console.error("Failed to fetch credentials for liquidation:", e.message);
        }

        try {
            const deleteConfig = {
                params: { liquidate: true },
                data: credsPayload || {}
            };

            await axios.delete(`${TRADING_ENGINE_URL}/bot/${id}`, deleteConfig);
        } catch (e) {
            console.error("Engine Delete/Stop Error:", e.response ? e.response.data : e.message);
        }

        const result = await pool.query('DELETE FROM bots WHERE bot_id = $1 AND user_id = $2 RETURNING *', [id, req.user.id]);
        if (result.rows.length === 0) return res.status(404).json({ message: 'Bot not found' });

        await createUserNotification(
            req.user.id,
            "Bot Deleted",
            `Your bot '${result.rows[0].bot_name}' has been permanently deleted.`,
            "warning"
        );

        // Audit log: bot deleted
        const delBotMeta = getRequestMeta(req);
        logAudit({ userId: req.user.id, action: 'DELETE_BOT', entity: 'bot', entityId: id, details: { bot_name: result.rows[0].bot_name }, ipAddress: delBotMeta.ipAddress, userAgent: delBotMeta.userAgent });

        res.json({ message: 'Bot removed' });
    } catch (err) { console.error(err.message); res.status(500).send('Server Error'); }
};

// ============================================================
// 4. PORTFOLIO & DASHBOARD (STRICT API FETCH)
// ============================================================

const getUserBots = async (req, res) => {
    const { mode = 'live', exchange = 'ALL' } = req.query;
    try {
        const botsQuery = await pool.query(`
            SELECT b.*, ue.exchange_name 
            FROM bots b
            LEFT JOIN user_exchanges ue ON b.exchange_connection_id = ue.exchange_id
            WHERE b.user_id = $1 AND b.status != 'archived' AND b.bot_type != 'SKIPPED'
            ORDER BY b.created_at DESC
        `, [req.user.id]);

        const filteredBots = botsQuery.rows.filter(bot => {
            const cfg = typeof bot.config === 'string' ? JSON.parse(bot.config || '{}') : bot.config;
            let matchExchange = true;
            if (exchange !== 'ALL') {
                const exName = bot.exchange_name ? bot.exchange_name.toUpperCase().replace('_PAPER', '') : 'UNKNOWN';
                matchExchange = exName === exchange.toUpperCase();
            }
            return (cfg.mode || 'live') === mode && matchExchange;
        });

        // Enhance with Sparkline Data
        const enrichedBots = await Promise.all(filteredBots.map(async (bot) => {
            let config = typeof bot.config === 'string' ? JSON.parse(bot.config || '{}') : bot.config;

            // Fetch sparkline data & Holdings via Python API (SQLite)
            // 2. Fetch Holdings (from Python Trading Engine / SQLite)
            let holdings = { base: 0, quote: 0, free_base: 0, free_quote: 0, locked_base: 0, locked_quote: 0, reserve: 0 };
            let open_orders = { buy: 0, sell: 0, total: 0 };
            let sparkline = [];
            let recent_trades = [];

            // Call Python Trading Engine API
            try {
                const statsRes = await axios.get(`${TRADING_ENGINE_URL}/bot/${bot.bot_id}/stats`);
                if (statsRes.data) {
                    // Holdings from API
                    if (statsRes.data.holdings) {
                        holdings = statsRes.data.holdings;
                        if (holdings.reserve === undefined) holdings.reserve = 0;
                    }
                    // Open Orders from API
                    if (statsRes.data.open_orders) {
                        open_orders = statsRes.data.open_orders;
                    }
                    // Recent Trades from API
                    if (statsRes.data.recent_trades) {
                        recent_trades = statsRes.data.recent_trades;
                    }
                }
            } catch (e) {
                // console.error(`Error fetching stats for bot ${bot.bot_id} from Engine:`, e.message);
            }

            // 3. [FIX] Always fetch Sparkline from DB for consistency
            try {
                const sparkRes = await pool.query(
                    `SELECT total_profit, total_profit_coin FROM bot_snapshots 
                         WHERE bot_id = $1 
                         ORDER BY recorded_at DESC 
                         LIMIT 168`,
                    [bot.bot_id]
                );
                // Store as [oldest, ..., newest]
                const profitMode = config.strategy?.profit_mode || config.profit_mode || config.profitMode || 'USDT_ONLY';
                if (profitMode === 'COIN_ONLY') {
                    sparkline = sparkRes.rows.map(r => parseFloat(r.total_profit_coin || 0)).reverse();
                } else {
                    sparkline = sparkRes.rows.map(r => parseFloat(r.total_profit || 0)).reverse();
                }
            } catch (e) {
                console.error(`Error fetching sparkline for bot ${bot.bot_id}:`, e.message);
                sparkline = [];
            }

            return {
                ...bot,
                invested_capital: parseFloat(config.strategy?.investment || 0).toFixed(2),
                total_profit: config.total_profit || (0).toFixed(2),
                total_profit_coin: config.total_profit_coin || 0,
                coin_symbol: config.coin_symbol || bot.quote_currency || '',
                is_running: bot.status === 'running' || bot.status === 'active',
                sparkline: sparkline,
                holdings: holdings,
                open_orders: open_orders,
                recent_trades: recent_trades
            };
        }));

        res.json(enrichedBots);
    } catch (err) { console.error(err.message); res.status(500).send('Server Error'); }
};

const getDashboard = async (req, res) => {
    const { mode = 'live', timeframe = '1d', exchange = 'ALL' } = req.query; // Default to 1d
    try {
        // 1. Fetch User's Bots
        const botsQuery = await pool.query(`
            SELECT b.*, ue.exchange_name 
            FROM bots b
            LEFT JOIN user_exchanges ue ON b.exchange_connection_id = ue.exchange_id
            WHERE b.user_id = $1 AND b.bot_type != 'SKIPPED'
            ORDER BY b.created_at DESC
        `, [req.user.id]);

        const filteredBots = botsQuery.rows.filter(bot => {
            const cfg = typeof bot.config === 'string' ? JSON.parse(bot.config || '{}') : bot.config;
            let matchExchange = true;
            if (exchange !== 'ALL') {
                const exName = bot.exchange_name ? bot.exchange_name.toUpperCase().replace('_PAPER', '') : 'UNKNOWN';
                matchExchange = exName === exchange.toUpperCase();
            }
            return (cfg.mode || 'live') === mode && matchExchange;
        });


        // 2. Calculate Dashboard Stats
        // A. Total Bot Profit (All time)
        // B. Today's Profit (Rolling 24h or Since Midnight)
        // C. Assets Value

        let totalBotProfit = 0;
        let activeInvestment = 0;
        let todayProfit = 0;

        // Use Promise.all to fetch stats in parallel
        await Promise.all(filteredBots.map(async (bot) => {
            let config = typeof bot.config === 'string' ? JSON.parse(bot.config) : bot.config;
            const currentCmlProfit = parseFloat(config.total_profit || 0);

            totalBotProfit += currentCmlProfit;
            activeInvestment += parseFloat(config.strategy?.investment || 0);

            // Fetch snapshot ~{timeframe} ago to calc change
            const tfParam = (req.query.timeframe || '24h').toLowerCase();
            let intervalStr = '24 hours';
            if (tfParam === '7d') intervalStr = '7 days';
            else if (tfParam === '30d') intervalStr = '30 days';
            else if (tfParam === 'all') intervalStr = '100 years'; // Effectively all time

            try {
                let initialProfit = 0;
                if (tfParam !== 'all') {
                    const olderSnapshot = await pool.query(
                        `SELECT total_profit FROM bot_snapshots 
                         WHERE bot_id = $1 AND recorded_at <= NOW() - INTERVAL '${intervalStr}'
                         ORDER BY recorded_at DESC LIMIT 1`,
                        [bot.bot_id]
                    );
                    if (olderSnapshot.rows.length > 0) {
                        initialProfit = parseFloat(olderSnapshot.rows[0].total_profit);
                    }
                }

                todayProfit += (currentCmlProfit - initialProfit);

                // Fetch Sparkline
                const sparkRes = await pool.query(
                    `SELECT total_profit, total_profit_coin FROM bot_snapshots 
                     WHERE bot_id = $1 
                     ORDER BY recorded_at DESC 
                     LIMIT 168`,
                    [bot.bot_id]
                );
                const profitMode = config.strategy?.profit_mode || config.profit_mode || config.profitMode || 'USDT_ONLY';
                if (profitMode === 'COIN_ONLY') {
                    bot.sparkline = sparkRes.rows.map(r => parseFloat(r.total_profit_coin || 0)).reverse();
                } else {
                    bot.sparkline = sparkRes.rows.map(r => parseFloat(r.total_profit || 0)).reverse();
                }
                bot.total_profit_coin = config.total_profit_coin || 0;
                bot.coin_symbol = config.coin_symbol || bot.quote_currency || '';
                bot.total_profit = config.total_profit || (0).toFixed(2);
                bot.invested_capital = parseFloat(config.strategy?.investment || 0).toFixed(2);
                bot.is_running = bot.status === 'running' || bot.status === 'active';
            } catch (e) {
                bot.sparkline = [];
            }
        }));

        // 3. FETCH CHART DATA (Grid Profit History)
        const tfParam = (req.query.timeframe || '24h').toLowerCase();
        let chartIntervalStr = '24 hours';
        if (tfParam === '7d') chartIntervalStr = '7 days';
        else if (tfParam === '30d') chartIntervalStr = '30 days';
        else if (tfParam === 'all') chartIntervalStr = '100 years';

        const chartData = [];
        const botIds = filteredBots.map(b => b.bot_id);

        if (botIds.length > 0) {
            const profitHistoryQuery = await pool.query(`
                SELECT 
                    snapshot_time,
                    SUM(total_profit) as value
                FROM (
                    SELECT DISTINCT ON (bot_id, date_trunc('hour', recorded_at))
                        bot_id,
                        date_trunc('hour', recorded_at) as snapshot_time,
                        total_profit
                    FROM bot_snapshots
                    WHERE bot_id = ANY($1::int[])
                      AND recorded_at > NOW() - INTERVAL '${chartIntervalStr}'
                    ORDER BY bot_id, snapshot_time, recorded_at DESC
                ) latest_per_hour
                GROUP BY snapshot_time
                ORDER BY snapshot_time ASC
            `, [botIds]);

            const rawData = profitHistoryQuery.rows;

            // Calculate initial total profit across all bots to normalize the chart
            let initialTotalProfit = 0;
            if (tfParam !== 'all') {
                const initialProfitQuery = await pool.query(`
                    SELECT SUM(initial_value) as total_initial
                    FROM (
                        SELECT DISTINCT ON (bot_id) total_profit as initial_value
                        FROM bot_snapshots
                        WHERE bot_id = ANY($1::int[])
                          AND recorded_at <= NOW() - INTERVAL '${chartIntervalStr}'
                        ORDER BY bot_id, recorded_at DESC
                    ) sub
                `, [botIds]);
                initialTotalProfit = parseFloat(initialProfitQuery.rows[0]?.total_initial || 0);
            }

            // Generate normalized chart data (relative profit)
            if (rawData.length > 0) {
                // Ensure the chart starts from 0 at the beginning of the timeframe
                let msAgo = 24 * 3600 * 1000;
                if (tfParam === '7d') msAgo = 7 * 24 * 3600 * 1000;
                else if (tfParam === '30d') msAgo = 30 * 24 * 3600 * 1000;
                else if (tfParam === 'all') msAgo = 365 * 24 * 3600 * 1000;

                const startD = new Date(Date.now() - msAgo);
                chartData.push({
                    timestamp: startD.getTime(),
                    date: tfParam === '24h' ? startD.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }) : startD.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
                    value: 0
                });

                for (let i = 0; i < rawData.length; i++) {
                    const dateObj = new Date(rawData[i].snapshot_time);
                    const label = (tfParam === '24h')
                        ? dateObj.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })
                        : dateObj.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

                    let relativeValue = parseFloat(rawData[i].value) - initialTotalProfit;
                    if (relativeValue < 0 && tfParam !== 'all') relativeValue = 0;

                    chartData.push({
                        timestamp: dateObj.getTime(),
                        date: label,
                        value: relativeValue
                    });
                }
            } else {
                // If no data, still push a flat 0 line
                let msAgo = tfParam === '24h' ? 24 * 3600 * 1000 : 7 * 24 * 3600 * 1000;
                const startD = new Date(Date.now() - msAgo);
                chartData.push({ timestamp: startD.getTime(), date: startD.toLocaleDateString(), value: 0 });
                chartData.push({ timestamp: Date.now(), date: new Date().toLocaleDateString(), value: 0 });
            }
        } else {
            // No bots match criteria
            let msAgo = tfParam === '24h' ? 24 * 3600 * 1000 : 7 * 24 * 3600 * 1000;
            const startD = new Date(Date.now() - msAgo);
            chartData.push({ timestamp: startD.getTime(), date: startD.toLocaleDateString(), value: 0 });
            chartData.push({ timestamp: Date.now(), date: new Date().toLocaleDateString(), value: 0 });
        }

        // Downsample chart data to prevent massive arrays (max ~200 points)
        let finalChartData = chartData;
        if (chartData.length > 200) {
            const step = Math.ceil(chartData.length / 168); // Downsample back to roughly 168 points for ALL/30D
            finalChartData = chartData.filter((_, index) => index % step === 0 || index === chartData.length - 1);
        }

        // 4. Calculate Portfolio Stats (Assets Value & 30d PnL)
        // This comes from portfolio_snapshots (Equity) for history, and Live CCXT for current
        let portfolioHistoryQuery;

        // Build History Query based on exchange parameter
        let histModeTable = mode === 'live' ? 'portfolio_snapshots_live' : 'portfolio_snapshots_paper';

        if (exchange === 'ALL') {
            // Aggregate totals across all exchanges grouped by recorded_at timestamp
            // NOTE: We group by DATE_TRUNC('hour', recorded_at) to bucket them properly if snapped at slightly different ms
            portfolioHistoryQuery = await pool.query(`
                SELECT SUM(total_value) as total_value, DATE_TRUNC('hour', recorded_at) as recorded_at
                FROM ${histModeTable}
                WHERE user_id = $1
                GROUP BY DATE_TRUNC('hour', recorded_at)
                ORDER BY recorded_at ASC
            `, [req.user.id]);
        } else {
            // Fetch history for specific exchange
            portfolioHistoryQuery = await pool.query(`
                SELECT total_value, recorded_at 
                FROM ${histModeTable}
                WHERE user_id = $1 AND exchange_name ILIKE $2
                ORDER BY recorded_at ASC
            `, [req.user.id, `%${exchange}%`]);
        }

        const portfolioHistory = portfolioHistoryQuery.rows;

        // Default to Snapshot or Investment
        let currentEquity = portfolioHistory.length > 0
            ? parseFloat(portfolioHistory[portfolioHistory.length - 1].total_value)
            : activeInvestment; // Fallback to investment

        // FETCH LIVE BALANCES (Available vs Locked)
        let balances = { available: 0, locked: 0 };

        try {
            // Get Keys
            let keyQuery = 'SELECT * FROM user_exchanges WHERE user_id = $1 ';
            keyQuery += mode === 'paper' ? "AND exchange_name LIKE '%_paper' " : "AND exchange_name NOT LIKE '%_paper' ";
            const queryParams = [req.user.id];

            if (exchange !== 'ALL') {
                keyQuery += `AND exchange_name ILIKE $2 `;
                queryParams.push(`%${exchange}%`);
            }

            keyQuery += 'ORDER BY created_at DESC';
            console.log(`[getDashboard] mode: ${mode}, exchange param: ${exchange}`);
            console.log(`[getDashboard] keyQuery: ${keyQuery}, params:`, queryParams);

            const keysRes = await pool.query(keyQuery, queryParams);

            if (keysRes.rows.length > 0) {
                let aggregateLiveTotal = 0;
                let aggregateLiveAvailable = 0;
                let aggregateLiveLocked = 0;

                await Promise.all(keysRes.rows.map(async (exData) => {
                    try {
                        console.log(`[getDashboard] Aggregating balance for exchange key: ${exData.exchange_name}`);
                        const exchangeId = exData.exchange_name.replace('_paper', '').toLowerCase();
                        const apiKey = decrypt(exData.api_key);
                        const apiSecret = decrypt(exData.api_secret);
                        const password = exData.passphrase ? decrypt(exData.passphrase) : undefined;

                        if (ccxt[exchangeId]) {
                            const exchangeInstance = getAuthenticatedExchange({
                                exchangeId,
                                userId: req.user.id,
                                apiKey,
                                apiSecret,
                                password,
                                sandbox: mode === 'paper'
                            });

                            let balanceData = {};
                            try {
                                balanceData = await exchangeInstance.fetchBalance();
                            } catch (e) {
                                console.error(`[getDashboard] CCXT Balance Error for ${exchangeId} (${mode}):`, e.message);
                                if (e.message.toLowerCase().includes('auth') || e.message.toLowerCase().includes('invalid') || e.message.toLowerCase().includes('sign')) {
                                    await createUserNotification(
                                        req.user.id,
                                        "API Key Error",
                                        `Your connection to ${exData.exchange_name} failed due to authentication. Your API key might be expired or invalid. Please reconnect it in your Settings.`,
                                        "error"
                                    );
                                }
                                throw e; // Skip to next exchange
                            }

                            const totalBal = balanceData.total || {};
                            const freeBal = balanceData.free || {};

                            // Fetch Tickers for conversion
                            const assets = Object.keys(totalBal).filter(k => totalBal[k] > 0);
                            const symbolsToFetch = assets
                                .filter(a => !['USDT', 'USDC', 'BUSD', 'DAI'].includes(a.toUpperCase()))
                                .map(a => `${a}/USDT`);

                            let tickers = {};
                            if (symbolsToFetch.length > 0) {
                                try { tickers = await exchangeInstance.fetchTickers(symbolsToFetch); } catch (e) { }
                            }

                            let apiLiveTotal = 0;
                            let apiLiveAvailable = 0;
                            let apiLiveLocked = 0;

                            for (const asset of assets) {
                                const amount = totalBal[asset];
                                const free = freeBal[asset] || 0;
                                const locked = amount - free;

                                let price = 0;
                                if (['USDT', 'USDC', 'DAI', 'BUSD'].includes(asset.toUpperCase())) {
                                    price = 1.0;
                                } else {
                                    const pair = `${asset}/USDT`;
                                    if (tickers[pair]) price = tickers[pair].last;
                                }

                                if (price > 0) {
                                    apiLiveTotal += amount * price;
                                    apiLiveAvailable += free * price;
                                    apiLiveLocked += locked * price;
                                }
                            }

                            aggregateLiveTotal += apiLiveTotal;
                            aggregateLiveAvailable += apiLiveAvailable;
                            aggregateLiveLocked += apiLiveLocked;
                        }
                    } catch (keyErr) {
                        console.error(`[getDashboard] Failed aggregating key ${exData.exchange_name}:`, keyErr.message);
                    }
                }));

                if (aggregateLiveTotal > 0) {
                    currentEquity = aggregateLiveTotal;
                    balances.available = aggregateLiveAvailable;
                    balances.locked = aggregateLiveLocked;
                }
            }
        } catch (e) {
            console.error(`Dashboard Live Balance Error (${mode}):`, e.message);
        }

        // PnL (30d)
        let profit30d = 0;
        let profitPercent = 0;
        // Find record ~30 days ago
        const thirtyDaysAgo = new Date();
        thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

        const oldRecord = portfolioHistory.find(p => new Date(p.recorded_at) >= thirtyDaysAgo);
        if (oldRecord) {
            const startValue = parseFloat(oldRecord.total_value);
            profit30d = currentEquity - startValue;
            if (startValue > 0) profitPercent = ((profit30d / startValue) * 100).toFixed(2);
        } else if (portfolioHistory.length > 0) {
            // If < 30 days history, use oldest
            const startValue = parseFloat(portfolioHistory[0].total_value);
            profit30d = currentEquity - startValue;
            if (startValue > 0) profitPercent = ((profit30d / startValue) * 100).toFixed(2);
        }

        // --- FINAL RESPONSE ---
        const intervalProfit = tfParam === 'all' ? totalBotProfit : todayProfit;
        res.json({
            stats: [
                {
                    title: tfParam === 'all' ? "Total Bot Profit" : `${tfParam.toUpperCase()} Profit`,
                    value: intervalProfit < 0 ? `-$${Math.abs(intervalProfit).toFixed(2)}` : `$${intervalProfit.toFixed(2)}`,
                    percentage: activeInvestment > 0 ? `${intervalProfit >= 0 ? '+' : ''}${((intervalProfit / activeInvestment) * 100).toFixed(2)}%` : "0.00%",
                    isPositive: intervalProfit >= 0
                },
                {
                    title: "30 Days PnL",
                    value: `$${profit30d.toFixed(2)}`,
                    percentage: `${profitPercent}%`,
                    isPositive: profit30d >= 0
                },
                {
                    title: "Assets Value",
                    value: `$${currentEquity.toLocaleString(undefined, { minimumFractionDigits: 2 })}`,
                    percentage: `${filteredBots.length} Bots`,
                    isPositive: true
                },
            ],
            bots: filteredBots,
            chartData: finalChartData,
            balances: balances
        });

    } catch (err) {
        console.error(err.message);
        res.status(500).send('Server Error');
    }
};

// [FIXED] getPortfolio now FORCES API connection for Paper mode
const getPortfolio = async (req, res) => {
    const { mode = 'live', exchange: exchangeQuery = 'ALL', timeframe = '24h' } = req.query;

    try {
        // 1. Get Keys
        let query = 'SELECT * FROM user_exchanges WHERE user_id = $1 ';
        query += mode === 'paper' ? "AND exchange_name LIKE '%_paper' " : "AND exchange_name NOT LIKE '%_paper' ";
        const queryParams = [req.user.id];

        if (exchangeQuery !== 'ALL') {
            query += `AND exchange_name ILIKE $2 `;
            queryParams.push(`%${exchangeQuery}%`);
        }

        query += 'ORDER BY created_at DESC';
        console.log(`[getPortfolio] mode: ${mode}, exchange param: ${exchangeQuery}`);
        console.log(`[getPortfolio] query: ${query}, params:`, queryParams);

        const keysQuery = await pool.query(query, queryParams);

        // Helper: retrieve history based on the selection logic
        const fetchHistoryData = async () => {
            let histModeTable = mode === 'live' ? 'portfolio_snapshots_live' : 'portfolio_snapshots_paper';
            let historyData = [];
            let currentTotal = 0;
            try {
                // Calculate time bounds based on timeframe
                const tfParam = timeframe.toLowerCase();
                let chartIntervalStr = '24 hours';
                let groupBy = "DATE_TRUNC('hour', recorded_at)"; // default for 24h

                if (tfParam === '7d') {
                    chartIntervalStr = '7 days';
                    groupBy = "DATE_TRUNC('hour', recorded_at)"; // High resolution for smooth 7D charts
                } else if (tfParam === '30d') {
                    chartIntervalStr = '30 days';
                    groupBy = "DATE_TRUNC('day', recorded_at)";
                } else if (tfParam === 'all') {
                    chartIntervalStr = '10 years';
                    groupBy = "DATE_TRUNC('week', recorded_at)";
                }

                let historyQuery;
                if (exchangeQuery === 'ALL') {
                    // Average the intra-period snapshots per exchange FIRST, then sum them together.
                    historyQuery = await pool.query(`
                        SELECT SUM(avg_val) as total_value, time_bucket as recorded_at
                        FROM (
                            SELECT exchange_name, ${groupBy} as time_bucket, AVG(total_value) as avg_val
                            FROM ${histModeTable}
                            WHERE user_id = $1 AND recorded_at > NOW() - INTERVAL '${chartIntervalStr}'
                            GROUP BY exchange_name, ${groupBy}
                        ) sub
                        GROUP BY time_bucket
                        ORDER BY time_bucket DESC 
                    `, [req.user.id]);
                } else {
                    // Average the intra-period snapshots for a specific exchange to prevent inflation
                    historyQuery = await pool.query(`
                        SELECT AVG(total_value) as total_value, ${groupBy} as recorded_at 
                        FROM ${histModeTable}
                        WHERE user_id = $1 AND exchange_name ILIKE $2
                        AND recorded_at > NOW() - INTERVAL '${chartIntervalStr}'
                        GROUP BY ${groupBy}
                        ORDER BY recorded_at DESC 
                    `, [req.user.id, `%${exchangeQuery}%`]);
                }

                if (historyQuery.rows.length > 0) {
                    historyData = historyQuery.rows.map(r => ({
                        value: parseFloat(r.total_value),
                        name: r.recorded_at,
                        timestamp: new Date(r.recorded_at).getTime()
                    })).reverse();
                    currentTotal = parseFloat(historyQuery.rows[0].total_value);
                } else {
                    // Populate initial flatline array if no history exists for the timeframe yet
                    let msAgo = 24 * 3600 * 1000;
                    if (tfParam === '7d') msAgo = 7 * 24 * 3600 * 1000;
                    else if (tfParam === '30d') msAgo = 30 * 24 * 3600 * 1000;

                    const startD = new Date(Date.now() - msAgo);
                    historyData.push({ timestamp: startD.getTime(), name: startD.toISOString(), value: 0 });
                }
            } catch (e) { console.error("Portfolio History Error:", e); }
            return { historyData, currentTotal };
        };

        // FORCE ERROR IF NO KEYS (No simulated data allowed for live assets, but return history)
        if (keysQuery.rows.length === 0) {
            console.log(`[getPortfolio] WARNING: No exchange found for exchange parameter '${exchangeQuery}', mode: ${mode}`);
            const { historyData, currentTotal } = await fetchHistoryData();

            return res.json({
                totalValue: currentTotal,
                changePercent: 0,
                assets: [],
                history: historyData,
                error: `No ${mode} API connected. Please connect keys.`
            });
        }

        let allAssetsList = [];
        let allTickersMap = {};

        await Promise.all(keysQuery.rows.map(async (exchangeData) => {
            console.log(`[getPortfolio] Aggregating assets for exchange_name: ${exchangeData.exchange_name}`);
            const exchangeId = exchangeData.exchange_name.replace('_paper', '').toLowerCase();

            let exchange;

            // [MOCK ADAPTER]
            if (exchangeId === 'mock') {
                exchange = {
                    has: { sandbox: true },
                    fetchBalance: async () => {
                        try {
                            const port = process.env.PORT || 5000;
                            const res = await axios.get(`http://localhost:${port}/mock/balance`);
                            const mockBals = res.data;
                            const result = { total: {}, free: {}, used: {}, info: mockBals };

                            // Parse Mock Format: { USDT: { free: 100, locked: 0, total: 100 }, ... }
                            Object.keys(mockBals).forEach(sym => {
                                if (mockBals[sym]) {
                                    result.total[sym] = parseFloat(mockBals[sym].total || 0);
                                    result.free[sym] = parseFloat(mockBals[sym].free || 0);
                                    result.used[sym] = parseFloat(mockBals[sym].locked || 0);
                                    result[sym] = {
                                        free: result.free[sym],
                                        used: result.used[sym],
                                        total: result.total[sym]
                                    };
                                }
                            });
                            return result;
                        } catch (e) {
                            throw new Error("Mock Server Offline");
                        }
                    },
                    fetchTickers: async (symbols) => {
                        try {
                            const port = process.env.PORT || 5000;
                            const res = await axios.get(`http://localhost:${port}/mock/price`);
                            const price = parseFloat(res.data.price);
                            const tickers = {};
                            if (Array.isArray(symbols)) {
                                symbols.forEach(s => {
                                    tickers[s] = { last: price, percentage: 0 };
                                });
                            }
                            return tickers;
                        } catch (e) { return {}; }
                    },
                    fetchOHLCV: async () => [] // Return empty for now
                };
            } else {
                // REAL CCXT LOGIC
                let apiKey, apiSecret, password;
                try {
                    apiKey = decrypt(exchangeData.api_key);
                    apiSecret = decrypt(exchangeData.api_secret);
                    password = exchangeData.passphrase ? decrypt(exchangeData.passphrase) : undefined;
                } catch (e) {
                    return res.status(500).json({ message: "Key Decryption Error" });
                }

                if (!ccxt[exchangeId]) return res.status(400).json({ message: 'Exchange not supported' });

                // Use cached exchange instance
                exchange = getAuthenticatedExchange({
                    exchangeId,
                    userId: req.user.id,
                    apiKey,
                    apiSecret,
                    password,
                    sandbox: mode === 'paper'
                });

                // Check if exchange supports sandbox (for error message)
                if (mode === 'paper' && !exchange.has['sandbox'] && exchangeId !== 'okx') {
                    return res.json({ totalValue: 0, assets: [], error: "This exchange does not support Testnet via API." });
                }
            }

            // 2. Fetch Real Balance
            let balanceData = {};
            try {
                balanceData = await exchange.fetchBalance();
            } catch (e) {
                console.error(`CCXT Balance Error (${mode}):`, e.message);

                // If it's an authentication error (Invalid API key, expired, etc.)
                if (e.message.toLowerCase().includes('auth') || e.message.toLowerCase().includes('invalid') || e.message.toLowerCase().includes('sign')) {
                    await createUserNotification(
                        req.user.id,
                        "API Key Error",
                        `Your connection to ${exchangeData.exchange_name} failed due to authentication. Your API key might be expired or invalid. Please reconnect it in your Settings.`,
                        "error"
                    );
                }

                return res.json({ totalValue: 0, assets: [], error: "Failed to fetch balance from exchange. Check API keys." });
            }

            // 2a. Fetch Real-Time Allocations from Trading Engine
            // This includes Locked Orders + Internal Bot Reserves
            let reservedBalances = {};
            try {
                const engineUrl = process.env.TRADING_ENGINE_URL || "http://127.0.0.1:8000";
                console.log(`[Portfolio] Fetching Allocations... URL: ${engineUrl} Mode: ${mode}`);

                const allocRes = await axios.get(`${engineUrl}/allocations`, { params: { mode } });
                reservedBalances = allocRes.data || {};
                console.log(`[Portfolio] Engine Allocations Received:`, reservedBalances);
            } catch (e) {
                console.error("[Portfolio] Failed to fetch engine allocations:", e.message);
                if (e.response) {
                    console.error("   Status:", e.response.status);
                    console.error("   Data:", e.response.data);
                }
            }

            const assetsList = [];
            const balances = balanceData.total || {};
            const freeBalances = balanceData.free || {};

            Object.entries(balances).forEach(([symbol, amount]) => {
                if (amount > 0) {
                    // Safer 'free' extraction from Exchange
                    let exchangeFree = amount;
                    if (balanceData[symbol]) {
                        if (balanceData[symbol].free !== undefined) exchangeFree = balanceData[symbol].free;
                        else if (balanceData[symbol].used !== undefined) exchangeFree = amount - balanceData[symbol].used;
                    } else if (freeBalances[symbol] !== undefined) {
                        exchangeFree = freeBalances[symbol];
                    }

                    // Apply Reservation Logic
                    // STRATEGY SPLIT:
                    // 1. PAPER TRADING: 
                    //    - If using simple simulator (no exchange), deduct Total.
                    //    - If using Exchange Sandbox (OKX), treat as LIVE (Balance updates on exchange).
                    // 2. LIVE TRADING: Exchange Balance reflects Locked orders. Deduct Idle.

                    const alloc = reservedBalances[symbol] || { total: 0, idle: 0 };
                    const totalReserved = alloc.total || 0;

                    // DETECT GHOST ALLOCATIONS / DESYNC
                    // If the Engine thinks we have MORE money reserved than exists in the account, 
                    // it's a desync. We should ignore the allocation to prevent blocking the user.
                    const isDesync = totalReserved > amount * 1.5; // Tolerance buffer

                    // Select deduction amount
                    let deductionAmount = 0;

                    if (isDesync) {
                        console.warn(`[Portfolio] Desync detected for ${symbol}. Engine: ${totalReserved}, Exch: ${amount}. Ignoring allocation.`);
                        deductionAmount = 0;
                    } else {
                        // Real exchanges (Bybit, OKX, Binance) already reflect accurate free balance.
                        // The exchange 'free' field already excludes locked order funds.
                        // Only mock/simulated exchanges need engine allocation deduction.
                        const isMock = exchangeData.exchange_name.toLowerCase().includes('mock');
                        deductionAmount = isMock ? (alloc.total || 0) : 0;
                    }

                    // For real exchanges, just trust the exchange's free balance directly.
                    let effectiveFree = exchangeFree - deductionAmount;
                    if (effectiveFree < 0) effectiveFree = 0;

                    if (totalReserved > 0) {
                        console.log(`[Portfolio] ${symbol} Logic (${mode}): ExFree=${exchangeFree} - Deduct=${deductionAmount} = ${effectiveFree}. (TotalRes=${totalReserved}, Desync=${isDesync})`);
                    }

                    assetsList.push({
                        symbol,
                        balance: amount,             // Total
                        free: effectiveFree,         // Adjusted Available
                        reserved: totalReserved,     // sending for debug if needed
                        exchangeInstance: exchange   // Attach CCXT instance so fetchOHLCV works isolated for each key
                    });
                }
            });

            // 3. Fetch Prices
            try {
                const symbolsToFetch = assetsList
                    .filter(a => !['USDT', 'USDC', 'BUSD', 'DAI'].includes(a.symbol.toUpperCase()))
                    .map(a => `${a.symbol}/USDT`);

                if (symbolsToFetch.length > 0) {
                    const tickers = await exchange.fetchTickers(symbolsToFetch);
                    Object.assign(allTickersMap, tickers);
                }
            } catch (e) { console.error("Ticker Error:", e.message); }

            allAssetsList.push(...assetsList);

        })); // End of Promise.all mapping keys

        // Sum identical symbols together from allAssetsList (e.g., USDT matches from multiple exchanges)
        let mergedAssetsMap = {};
        allAssetsList.forEach(asset => {
            if (!mergedAssetsMap[asset.symbol]) {
                mergedAssetsMap[asset.symbol] = { ...asset };
            } else {
                mergedAssetsMap[asset.symbol].balance += asset.balance;
                mergedAssetsMap[asset.symbol].free += asset.free;
                mergedAssetsMap[asset.symbol].reserved += asset.reserved;
            }
        });

        const finalMergedAssetList = Object.values(mergedAssetsMap);

        let totalValue = 0;
        let totalPreviousValue = 0;

        const enrichedAssets = finalMergedAssetList.map(asset => {
            let price = 0;
            let change24h = 0;
            const sym = asset.symbol.toUpperCase();

            if (['USDT', 'USDC', 'DAI', 'BUSD'].includes(sym)) {
                price = 1.0;
            } else {
                const pair = `${asset.symbol}/USDT`;
                if (allTickersMap[pair]) {
                    price = allTickersMap[pair].last;
                    change24h = allTickersMap[pair].percentage;
                }
            }

            const val = asset.balance * price;
            totalValue += val;

            if (change24h !== undefined) {
                const prevPrice = price / (1 + (change24h / 100));
                totalPreviousValue += (asset.balance * prevPrice);
            } else {
                totalPreviousValue += val;
            }

            return {
                symbol: asset.symbol,
                balance: asset.balance,
                free: asset.free, // Pass the effective free balance
                price,
                value: val,
                change: change24h ? parseFloat(change24h.toFixed(2)) : 0
            };
        });

        const changePercent = totalPreviousValue > 0 ? ((totalValue - totalPreviousValue) / totalPreviousValue) * 100 : 0;

        // 4. Fetch Sparkline History (OHLCV) for Assets
        // Limit to top 20 assets to prevent rate limits/timeouts
        const topAssets = enrichedAssets.sort((a, b) => b.value - a.value).slice(0, 20);
        const otherAssets = enrichedAssets.sort((a, b) => b.value - a.value).slice(20);

        await Promise.all(topAssets.map(async (asset) => {
            try {
                // Skip stablecoins if you want, but user might want to see stable chart (usually flat)
                const symbol = asset.symbol.toUpperCase();
                let pair = `${symbol}/USDT`;

                // Handle stablecoins or weird pairs?
                if (['USDT', 'USDC', 'BUSD', 'DAI'].includes(symbol)) {
                    // Stables history is just flat 1.0 (optimize)
                    asset.history = Array(24).fill(1.0);
                    return;
                }

                // Fetch last 24 1h candles
                // Limit 24
                const ohlcv = await asset.exchangeInstance.fetchOHLCV(pair, '1h', undefined, 24);
                // Map to close price (index 4)
                asset.history = ohlcv.map(c => c[4]);
            } catch (e) {
                // If pair doesn't exist or error, empty history
                asset.history = [];
                // console.log(`Failed to fetch history for ${asset.symbol}: ${e.message}`);
            } finally {
                delete asset.exchangeInstance; // prevent sending whole object to client UI
            }
        }));

        // Fill others with empty
        otherAssets.forEach(a => a.history = []);

        const finalAssets = [...topAssets, ...otherAssets].sort((a, b) => b.value - a.value);

        // 4. Get History (Real Only)
        let historyData = [];
        try {
            const histResults = await fetchHistoryData();
            historyData = histResults.historyData;
        } catch (e) {
            console.error("History DB Error:", e);
        }

        if (totalValue > 0) {
            historyData.push({
                value: totalValue,
                name: new Date().toISOString(),
                timestamp: Date.now()
            });
        }

        if (historyData.length < 2) {
            const histResults = await fetchHistoryData(); // Refetch fallback time handling
            historyData = histResults.historyData;
            historyData.push({
                value: totalValue,
                name: new Date().toISOString(),
                timestamp: Date.now()
            });

            if (historyData.length < 2) {
                historyData = [
                    { value: totalValue, name: new Date(Date.now() - 3600000).toISOString(), timestamp: Date.now() - 3600000 },
                    { value: totalValue, name: new Date().toISOString(), timestamp: Date.now() }
                ];
            }
        }

        res.json({
            totalValue,
            changePercent: parseFloat(changePercent.toFixed(2)),
            assets: finalAssets,
            history: historyData,
            isSimulated: false, // Explicitly tell frontend this is REAL data
            mode: mode
        });

    } catch (err) {
        console.error("Portfolio Error:", err);
        res.status(500).send('Server Error');
    }
};
const getDailyStats = async (req, res) => {
    const { mode = 'live', exchange = 'ALL' } = req.query;
    try {
        const botsQuery = await pool.query(`
            SELECT b.bot_id, b.config, b.created_at, ue.exchange_name
            FROM bots b
            LEFT JOIN user_exchanges ue ON b.exchange_connection_id = ue.exchange_id
            WHERE b.user_id = $1 AND b.bot_type != 'SKIPPED'
        `, [req.user.id]);

        const filteredBots = botsQuery.rows.filter(bot => {
            const cfg = typeof bot.config === 'string' ? JSON.parse(bot.config || '{}') : bot.config;
            let matchExchange = true;
            if (exchange !== 'ALL') {
                const exName = bot.exchange_name ? bot.exchange_name.toUpperCase().replace('_PAPER', '') : 'UNKNOWN';
                matchExchange = exName === exchange.toUpperCase();
            }
            return (cfg.mode || 'live') === mode && matchExchange;
        });

        let totalBotProfit = 0;
        let todayProfit = 0;
        let activeInvestment = 0;

        await Promise.all(filteredBots.map(async (bot) => {
            let config = typeof bot.config === 'string' ? JSON.parse(bot.config) : bot.config;
            const currentCmlProfit = parseFloat(config.total_profit || 0);
            totalBotProfit += currentCmlProfit;
            activeInvestment += parseFloat(config.strategy?.investment || 0);

            try {
                // Fetch snapshot ~24h ago
                const snapshotRes = await pool.query(
                    `SELECT total_profit FROM bot_snapshots 
                     WHERE bot_id = $1 
                       AND recorded_at >= NOW() - INTERVAL '24 hours'
                     ORDER BY recorded_at ASC 
                     LIMIT 1`,
                    [bot.bot_id]
                );

                let profit24hAgo = 0;
                if (snapshotRes.rows.length > 0) {
                    profit24hAgo = parseFloat(snapshotRes.rows[0].total_profit);
                } else {
                    const botCreation = new Date(bot.created_at);
                    if (botCreation >= new Date(Date.now() - 24 * 60 * 60 * 1000)) {
                        profit24hAgo = 0;
                    } else {
                        // Attempt to find older
                        const olderSnapshot = await pool.query(
                            `SELECT total_profit FROM bot_snapshots 
                              WHERE bot_id = $1 AND recorded_at < NOW() - INTERVAL '24 hours'
                              ORDER BY recorded_at DESC LIMIT 1`,
                            [bot.bot_id]
                        );
                        if (olderSnapshot.rows.length > 0) {
                            profit24hAgo = parseFloat(olderSnapshot.rows[0].total_profit);
                        }
                    }
                }
                todayProfit += (currentCmlProfit - profit24hAgo);
            } catch (e) { }
        }));

        res.json({
            todayProfit: todayProfit,
            todayProfitFormatted: `$${todayProfit.toFixed(2)}`,
            todayYield: activeInvestment > 0 ? ((todayProfit / activeInvestment) * 100).toFixed(2) : "0.00",
            activeInvestment: activeInvestment,
            totalBotProfit: totalBotProfit
        });

    } catch (err) {
        console.error(err.message);
        res.status(500).send('Server Error');
    }
};

// ============================================================
// 5. UTILS & HELPERS
// ============================================================

const getMarketData = async (req, res) => {
    const { exchange: exchangeId, symbol } = req.query;
    if (!exchangeId || !symbol) return res.status(400).json({ message: 'Missing parameters' });

    // MOCK SUPPORT
    if (exchangeId.toLowerCase() === 'mock') {
        try {
            // Fetch from local mock server
            const response = await axios.get(`http://localhost:${process.env.PORT || 5000}/mock/price`);
            const price = parseFloat(response.data.price || 100);

            // Construct dummy orderbook
            return res.json({
                symbol,
                price: price, // Some UIs might use this direct property
                bids: [[price * 0.999, 1.5], [price * 0.998, 2.0], [price * 0.99, 5.0]],
                asks: [[price * 1.001, 1.5], [price * 1.002, 2.0], [price * 1.01, 5.0]],
                timestamp: Date.now()
            });
        } catch (err) {
            console.error("Mock Market Data Error:", err.message);
            // Fallback if mock server unreachable
            return res.json({ symbol, bids: [[100, 1]], asks: [[100, 1]], price: 100, timestamp: Date.now() });
        }
    }

    try {
        // Use cached public exchange instance
        const exchange = getPublicExchange(exchangeId);
        const orderBook = await exchange.fetchOrderBook(symbol, 10);
        res.json({ symbol, bids: orderBook.bids, asks: orderBook.asks, timestamp: Date.now() });
    } catch (err) { res.status(500).json({ message: 'Failed to fetch market data' }); }
};

const getMarketLimits = async (req, res) => {
    const { exchange: exchangeId, symbol } = req.query;
    if (!exchangeId || !symbol) return res.status(400).json({ message: 'Missing exchange or symbol parameter' });

    // MOCK SUPPORT
    if (exchangeId.toLowerCase() === 'mock') {
        return res.json({
            symbol,
            minAmount: 0.001,
            minCost: 1,
            minNotional: 1,
            amountPrecision: 6,
            pricePrecision: 2
        });
    }

    try {
        const exchange = getPublicExchange(exchangeId);
        await exchange.loadMarkets();

        const market = exchange.markets[symbol];
        if (!market) {
            return res.status(404).json({ message: `Market ${symbol} not found on ${exchangeId}` });
        }

        const limits = market.limits || {};
        const precision = market.precision || {};

        const minAmount = limits.amount?.min || 0;
        const minCost = limits.cost?.min || 0;
        // Use minCost as the notional minimum; fallback to a safe default of 6.06 USDT
        const minNotional = minCost > 0 ? minCost : 6.06;

        res.json({
            symbol,
            minAmount,
            minCost,
            minNotional,
            amountPrecision: precision.amount ?? 8,
            pricePrecision: precision.price ?? 8
        });
    } catch (err) {
        console.error(`Market limits fetch error for ${symbol} on ${exchangeId}:`, err.message);
        res.status(500).json({ message: 'Failed to fetch market limits' });
    }
};

const getMarketTickers = async (req, res) => {
    const { exchange: exchangeId, symbols } = req.query;
    if (!exchangeId || !symbols) return res.status(400).json({ message: 'Missing parameters' });
    try {
        // Use cached public exchange instance
        const exchange = getPublicExchange(exchangeId);

        // loadMarkets is cached internally by CCXT after first call
        await exchange.loadMarkets();

        const symbolArray = symbols.split(',').map(s => s.trim().toUpperCase());
        const tickers = await exchange.fetchTickers(symbolArray);

        const result = [];
        symbolArray.forEach(sym => {
            const data = tickers[sym];
            if (data) {
                result.push({
                    symbol: sym,
                    lastPrice: data.last,
                    percentage: data.percentage
                });
            }
        });

        res.json(result);
    } catch (err) {
        console.error("Ticker fetch error:", err.message);
        res.status(500).json({ message: 'Failed to fetch tickers' });
    }
};

// (Removed old getMarketCandles)

const recordBotTrade = async (req, res) => {
    const { bot_id, side, price, amount, profit, profit_currency } = req.body;
    try {
        const botRes = await pool.query("SELECT config FROM bots WHERE bot_id = $1", [bot_id]);
        if (botRes.rows.length > 0) {
            let config = typeof botRes.rows[0].config === 'string' ? JSON.parse(botRes.rows[0].config) : botRes.rows[0].config;

            // Determine if profit is Fiat (USDT/USDC/DAI/BUSD) or Coin
            const isFiat = !profit_currency || ['USDT', 'USDC', 'DAI', 'BUSD', 'USD'].includes(profit_currency.toUpperCase());

            if (profit !== undefined && profit !== null) {
                if (isFiat) {
                    let currentProfit = parseFloat(config.total_profit || 0);
                    currentProfit += parseFloat(profit);
                    config.total_profit = currentProfit.toFixed(4);
                } else {
                    let currentCoinProfit = parseFloat(config.total_profit_coin || 0);
                    currentCoinProfit += parseFloat(profit);
                    config.total_profit_coin = currentCoinProfit.toFixed(6);
                    config.coin_symbol = profit_currency.toUpperCase();
                }
            } else if (side === 'sell') {
                let currentProfit = parseFloat(config.total_profit || 0);
                const tradeValue = price * amount;
                currentProfit += tradeValue * 0.005; // Default estimation
                config.total_profit = currentProfit.toFixed(4);
            }

            config.trade_count = (config.trade_count || 0) + 1;
            await pool.query("UPDATE bots SET config = $1 WHERE bot_id = $2", [JSON.stringify(config), bot_id]);
            console.log(`? Trade Recorded: ${side} @ ${price} | Profit: ${profit} ${profit_currency || ''}`);
        }
        res.json({ success: true });
    } catch (err) { console.error("Record Error:", err.message); res.status(500).json({ message: "Failed" }); }
};

const resumeActiveBots = async () => {
    console.log("?? System Startup: Checking for active bots to resume...");
    try {
        const activeBotsQuery = await pool.query("SELECT * FROM bots WHERE status = 'active'");
        for (const bot of activeBotsQuery.rows) {
            const exRes = await pool.query('SELECT * FROM user_exchanges WHERE exchange_id = $1', [bot.exchange_connection_id]);
            if (exRes.rows.length === 0) continue;

            const exData = exRes.rows[0];
            const apiKey = decrypt(exData.api_key);
            const apiSecret = decrypt(exData.api_secret);
            const passphrase = exData.passphrase ? decrypt(exData.passphrase) : null;
            const realExName = exData.exchange_name.replace('_paper', '').toLowerCase();
            let config = typeof bot.config === 'string' ? JSON.parse(bot.config) : bot.config;

            try {
                const mode = config.mode || (exData.exchange_name.includes('_paper') ? 'paper' : 'live');
                const isTestnet = mode === 'paper';
                const strategy = config.strategy || {};

                await axios.post(`${TRADING_ENGINE_URL}/start`, {
                    bot_id: bot.bot_id,
                    user_id: bot.user_id,
                    exchange: realExName,
                    pair: config.pair,
                    api_key: apiKey,
                    api_secret: apiSecret,
                    passphrase: passphrase,
                    mode: isTestnet ? 'paper' : 'live',
                    investment: parseFloat(strategy.investment || 0),
                    strategy: {
                        upper_price: parseFloat(strategy.upper_limit || strategy.upper_price || 0),
                        lower_price: parseFloat(strategy.lower_limit || strategy.lower_price || 0),
                        grids: parseInt(strategy.grid_count || strategy.grids || 10),
                        spacing: (strategy.grid_type || "ARITHMETIC").toLowerCase() === 'geometric' ? 'geometric' : 'arithmetic'
                    }
                });
                console.log(`? Resumed Bot ${bot.bot_id}`);
            } catch (e) { console.error(`? Resume Failed Bot ${bot.bot_id}`); }
        }
    } catch (err) { console.error("Auto-Resume Error:", err.message); }
};

const getAvailableBots = async (req, res) => {
    try {
        const bots = [
            {
                bot_id: 'sys-grid-1',
                bot_name: 'Grid Bot',
                bot_type: 'GRID',
                description: 'Automated GRID trading strategy.',
                icon_url: ''
            },
            {
                bot_id: 'sys-dca-1',
                bot_name: 'DCA Bot',
                bot_type: 'DCA',
                description: 'Automated DCA trading strategy for long-term accumulation.',
                icon_url: ''
            }
        ];

        res.json(bots);
    } catch (e) {
        res.status(500).send('Error');
    }
};
const executeTradeSignal = async (req, res) => { res.status(200).json({ message: "Legacy endpoint" }); };

const runBacktest = async (req, res) => {
    try {
        console.log("?? Sending Backtest Request to Engine:", req.body);

        // 1. Call the Python Trading Engine
        // Ensure your Python engine has a POST /backtest route running on port 8000
        const engineResponse = await axios.post(`${TRADING_ENGINE_URL}/backtest`, req.body);

        // 2. Get Data from Engine
        const { chartData, stats, history } = engineResponse.data;

        // 3. Send Success Response to Frontend
        res.json({
            status: 'success',
            chartData: chartData || [],
            stats: stats || {},
            history: history || []
        });

        // 4. (Optional) Save Backtest to DB if needed
        // await pool.query('INSERT INTO backtests ...');

    } catch (err) {
        console.error("? Backtest Failed:", err.message);

        // Handle Engine Offline or Errors
        const errorMessage = err.response?.data?.message || "Trading Engine Offline or Error";
        res.json({
            status: 'error',
            message: errorMessage
        });
    }
};

const fastBacktest = async (req, res) => {
    try {
        console.log("🚀 Sending Fast Backtest Request to Engine");
        const engineUrl = process.env.TRADING_ENGINE_URL || 'http://localhost:8000';

        // Use stream mode so we pipe the Python StreamingResponse directly through
        const engineResponse = await axios.post(`${engineUrl}/fast-backtest`, req.body, {
            responseType: 'stream',
            timeout: 300000 // 5 minute timeout for long backtests
        });

        // Set streaming headers to prevent buffering at every layer
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no'); // Disable nginx buffering
        res.flushHeaders();

        // Pipe the Python engine stream directly to the client
        engineResponse.data.pipe(res);

        // Handle stream errors
        engineResponse.data.on('error', (err) => {
            console.error("❌ Fast Backtest stream error:", err.message);
            if (!res.headersSent) {
                res.status(500).json({ status: 'error', message: err.message });
            }
        });

    } catch (err) {
        console.error("❌ Fast Backtest Failed:", err.message);
        const errorMessage = err.response?.data?.detail || err.response?.data?.message || err.message;
        if (!res.headersSent) {
            res.status(500).json({ status: 'error', message: errorMessage });
        }
    }
};
// --- Proxy to Python Engine for Candles ---
const getMarketCandles = async (req, res) => {
    try {
        let { symbol, exchange, timeframe, limit, interval, from: fromParam } = req.query;
        // console.log("Fetching candles via Proxy:", req.query);

        // MOCK SUPPORT
        // Intercept if exchange is 'mock' OR if symbol is 'MOCK/USDT' (safety net for frontend glitches)
        if ((exchange && exchange.toLowerCase().includes('mock')) || (symbol && symbol.includes('MOCK'))) {
            try {
                // Fetch simulated price from Mock Server
                const response = await axios.get(`http://localhost:${process.env.PORT || 5000}/mock/price`);
                const currentPrice = parseFloat(response.data.price || 50000);

                // Generate synthetic candles
                // We generate 'limit' number of candles ending at 'now'
                // To ensure the chart connects to the current price, we "backcast" the random walk.
                const candles = [];
                const limitNum = parseInt(limit || 100);
                const intervalMs = (interval === '1h' || interval === '60') ? 3600000 :
                    (interval === '1d' || interval === '1D') ? 86400000 : 60000;

                // 1. Generate random changes
                const changes = [];
                for (let i = 0; i < limitNum; i++) {
                    // 0.2% volatility per step
                    changes.push((Math.random() - 0.5) * (currentPrice * 0.002));
                }

                // 2. Calculate the cumulative drift
                const totalDrift = changes.reduce((acc, val) => acc + val, 0);

                // 3. Determine Start Price so that (Start + Drift) = CurrentPrice
                // So Start = Current - Drift
                let price = currentPrice - totalDrift;

                let time = Date.now() - (limitNum * intervalMs);

                // If 'from' param is provided, align time to that (optional, usually for pagination)
                if (fromParam) time = parseInt(fromParam) * 1000;

                for (let i = 0; i < limitNum; i++) {
                    const change = changes[i];
                    const open = price;
                    const close = price + change;

                    // High/Low based on open/close
                    const volatility = currentPrice * 0.001;
                    const high = Math.max(open, close) + Math.random() * volatility;
                    const low = Math.min(open, close) - Math.random() * volatility;

                    candles.push({
                        time: time / 1000,
                        open, high, low, close,
                        volume: Math.random() * 100 + 10 // Fake volume
                    });

                    price = close;
                    time += intervalMs;
                }

                // Force the VERY last candle to match current price exactly (floating point corrections)
                if (candles.length > 0) {
                    candles[candles.length - 1].close = currentPrice;
                }

                return res.json(candles);

            } catch (err) {
                console.error("Mock Candle Error:", err.message);
                return res.json([]);
            }
        }

        // Map 'interval' to 'timeframe' if timeframe is missing (Frontend sends 'interval')
        if (!timeframe && interval) {
            timeframe = interval;
        }

        // Convert 'from' (seconds) to 'since' (ms) for CCXT
        let since = undefined;
        if (fromParam) {
            since = parseInt(fromParam) * 1000;
        }

        const response = await axios.get(`${TRADING_ENGINE_URL}/market/candles`, {
            params: { symbol, exchange, timeframe, limit, since }
        });

        res.json(response.data);
    } catch (error) {
        console.error("Error proxying candles:", error.message);
        res.status(500).json({ message: "Failed to fetch candles" });
    }
};

// --- Backtesting System ---
const getBacktests = async (req, res) => { res.json([]); };
const saveBacktest = async (req, res) => { res.json({ message: "Saved" }); };

const getTopGainers = async (req, res) => {
    try {
        // Use cached public Binance instance
        const exchange = getPublicExchange('binance');

        const tickers = await exchange.fetchTickers();

        // Filter valid USDT pairs and sort by percentage change
        const gainers = Object.values(tickers)
            .filter(t => t.symbol && t.symbol.endsWith('/USDT') && t.percentage !== undefined)
            .sort((a, b) => b.percentage - a.percentage)
            .slice(0, 5)
            .map(t => ({
                pair: t.symbol,
                price: t.last,
                change: t.percentage
            }));

        res.json(gainers);
    } catch (err) {
        console.error("[TopGainers] ERROR:", err.message);
        res.status(500).json({ message: "Failed to fetch top gainers" });
    }
};

// --- Market Coins (Paginated) ---
const getMarketCoins = async (req, res) => {
    let { page = 1, limit = 20, sort = 'rank', search = '' } = req.query;
    page = parseInt(page);
    limit = parseInt(limit);

    try {
        // Use cached public Binance instance
        const exchange = getPublicExchange('binance');
        await exchange.loadMarkets();
        const tickers = await exchange.fetchTickers();

        // Convert to array
        let items = Object.values(tickers).filter(t => t.symbol.endsWith('/USDT'));

        // Search Filter
        if (search) {
            const q = search.toUpperCase();
            items = items.filter(t => t.symbol.includes(q));
        }

        // Sorting Logic
        if (sort === 'volume_desc') { // Top Traded
            items.sort((a, b) => (b.quoteVolume || 0) - (a.quoteVolume || 0));
        } else if (sort === 'change_desc') { // 24H Gainers
            items.sort((a, b) => (b.percentage || 0) - (a.percentage || 0));
        } else if (sort === 'change_asc') { // 24H Losers
            items.sort((a, b) => (a.percentage || 0) - (b.percentage || 0));
        } else {
            // Default: Sort by volume as a proxy for 'rank/popularity' 
            items.sort((a, b) => (b.quoteVolume || 0) - (a.quoteVolume || 0));
        }

        // Pagination
        const startIndex = (page - 1) * limit;
        const endIndex = page * limit;
        const paginatedItems = items.slice(startIndex, endIndex);

        // Fetch Sparklines for the visible page
        const results = await Promise.all(paginatedItems.map(async (t) => {
            let sparkline = [];
            try {
                // Optimization: Only fetch last 24h
                const ohlcv = await exchange.fetchOHLCV(t.symbol, '1h', undefined, 24);
                sparkline = ohlcv.map(x => x[4]); // Close price
            } catch (e) { }

            return {
                symbol: t.symbol.replace('/USDT', ''), // Clean name
                pair: t.symbol,
                price: t.last,
                change: t.percentage,
                volume: t.quoteVolume,
                sparkline: sparkline
            };
        }));

        res.json({
            data: results,
            page,
            totalPages: Math.ceil(items.length / limit),
            hasMore: endIndex < items.length
        });

    } catch (err) {
        console.error("Market Coins Error:", err.message);
        res.status(500).json({ message: "Failed to fetch market data" });
    }
};

// --- Bot Status Sync (Python -> Node) ---
const updateBotStatus = async (req, res) => {
    const { bot_id, status } = req.body;
    // console.log(`?? Received Status Update: Bot ${bot_id} -> ${status}`);
    try {
        if (!bot_id || !status) return res.status(400).json({ message: "Missing bot_id or status" });

        await pool.query("UPDATE bots SET status = $1 WHERE bot_id = $2", [status, bot_id]);
        res.json({ success: true });
    } catch (e) {
        console.error("Status Sync Error:", e.message);
        res.status(500).json({ message: "Sync Failed" });
    }
};

// ============================================================
// Two-Factor Authentication (2FA) Management
// ============================================================

const generate2FA = async (req, res) => {
    try {
        const userRes = await pool.query('SELECT email FROM users WHERE id = $1', [req.user.id]);
        if (userRes.rows.length === 0) return res.status(404).json({ message: 'User not found' });

        const email = userRes.rows[0].email;

        // Generate a secret
        const secret = speakeasy.generateSecret({
            name: `Fydblock (${email})`
        });

        // Generate QR code data URI
        QRCode.toDataURL(secret.otpauth_url, async (err, data_url) => {
            if (err) {
                console.error("QR Generation Error:", err);
                return res.status(500).json({ message: 'Error generating QR Code' });
            }

            // Save the secret temporarily or update DB (we'll save to DB, but keep enabled false until verified)
            await pool.query('UPDATE users SET two_factor_secret = $1 WHERE id = $2', [secret.base32, req.user.id]);

            res.json({
                secret: secret.base32,
                qr_code: data_url
            });
        });

    } catch (err) {
        console.error("Generate 2FA Error:", err.message);
        res.status(500).json({ message: 'Server Error generating 2FA' });
    }
};

const enable2FA = async (req, res) => {
    const { token } = req.body;
    try {
        const userRes = await pool.query('SELECT two_factor_secret FROM users WHERE id = $1', [req.user.id]);
        if (userRes.rows.length === 0) return res.status(404).json({ message: 'User not found' });

        const secret = userRes.rows[0].two_factor_secret;
        if (!secret) return res.status(400).json({ message: '2FA secret not found. Generate it first.' });

        // Verify the token
        const verified = speakeasy.totp.verify({
            secret: secret,
            encoding: 'base32',
            token: token
        });

        if (verified) {
            await pool.query('UPDATE users SET is_two_factor_enabled = TRUE WHERE id = $1', [req.user.id]);

            // Audit log: 2FA enabled
            const enableMeta = getRequestMeta(req);
            logAudit({ userId: req.user.id, action: 'ENABLE_2FA', entity: 'user', entityId: req.user.id, ipAddress: enableMeta.ipAddress, userAgent: enableMeta.userAgent });

            return res.json({ success: true, message: 'Two-Factor Authentication enabled successfully.' });
        } else {
            return res.status(400).json({ success: false, message: 'Invalid 2FA token.' });
        }

    } catch (err) {
        console.error("Enable 2FA Error:", err.message);
        res.status(500).json({ message: 'Server Error enabling 2FA' });
    }
};

const disable2FA = async (req, res) => {
    const { token } = req.body;
    try {
        const userRes = await pool.query('SELECT two_factor_secret, is_two_factor_enabled FROM users WHERE id = $1', [req.user.id]);
        if (userRes.rows.length === 0) return res.status(404).json({ message: 'User not found' });

        const { two_factor_secret, is_two_factor_enabled } = userRes.rows[0];

        if (!is_two_factor_enabled) {
            return res.status(400).json({ message: '2FA is not enabled on this account.' });
        }

        // Verify token one last time to authorize disabling
        const verified = speakeasy.totp.verify({
            secret: two_factor_secret,
            encoding: 'base32',
            token: token
        });

        if (verified) {
            await pool.query('UPDATE users SET is_two_factor_enabled = FALSE, two_factor_secret = NULL WHERE id = $1', [req.user.id]);

            // Audit log: 2FA disabled
            const disableMeta = getRequestMeta(req);
            logAudit({ userId: req.user.id, action: 'DISABLE_2FA', entity: 'user', entityId: req.user.id, ipAddress: disableMeta.ipAddress, userAgent: disableMeta.userAgent });

            return res.json({ success: true, message: 'Two-Factor Authentication disabled successfully.' });
        } else {
            return res.status(400).json({ success: false, message: 'Invalid 2FA token. Cannot disable.' });
        }

    } catch (err) {
        console.error("Disable 2FA Error:", err.message);
        res.status(500).json({ message: 'Server Error disabling 2FA' });
    }
};

// ============================================================
// NEW: Get Single Bot Details
// ============================================================
const getBotDetails = async (req, res) => {
    const botId = req.params.id;
    const tradesLimit = req.query.trades_limit || 50;

    try {
        const botQuery = await pool.query(`
            SELECT b.*, ue.exchange_name 
            FROM bots b
            LEFT JOIN user_exchanges ue ON b.exchange_connection_id = ue.exchange_id
            WHERE b.bot_id = $1 AND b.user_id = $2 AND b.status != 'archived'
        `, [botId, req.user.id]);

        if (botQuery.rows.length === 0) {
            return res.status(404).json({ message: 'Bot not found' });
        }

        const bot = botQuery.rows[0];
        let config = typeof bot.config === 'string' ? JSON.parse(bot.config || '{}') : bot.config;

        let holdings = { base: 0, quote: 0, free_base: 0, free_quote: 0, locked_base: 0, locked_quote: 0, reserve: 0 };
        let open_orders = { buy: 0, sell: 0, total: 0 };
        let recent_trades = [];
        let sparkline = [];

        try {
            const statsRes = await axios.get(`${TRADING_ENGINE_URL}/bot/${botId}/stats`, {
                params: { trades_limit: tradesLimit }
            });
            if (statsRes.data) {
                if (statsRes.data.holdings) holdings = statsRes.data.holdings;
                if (statsRes.data.open_orders) open_orders = statsRes.data.open_orders;
                if (statsRes.data.recent_trades) recent_trades = statsRes.data.recent_trades;
            }
        } catch (e) {
            console.error(`Error fetching stats for bot ${botId} from Engine:`, e.message);
        }

        try {
            const sparkRes = await pool.query(
                `SELECT total_profit, total_profit_coin FROM bot_snapshots 
                 WHERE bot_id = $1 
                 ORDER BY recorded_at DESC 
                 LIMIT 168`,
                [botId]
            );
            const profitMode = config.strategy?.profit_mode || config.profit_mode || config.profitMode || 'USDT_ONLY';
            if (profitMode === 'COIN_ONLY') {
                sparkline = sparkRes.rows.map(r => parseFloat(r.total_profit_coin || 0)).reverse();
            } else {
                sparkline = sparkRes.rows.map(r => parseFloat(r.total_profit || 0)).reverse();
            }
        } catch (e) {
            console.error(`Error fetching sparkline for bot ${botId}:`, e.message);
        }

        const enrichedBot = {
            ...bot,
            invested_capital: parseFloat(config.strategy?.investment || 0).toFixed(2),
            total_profit: config.total_profit || (0).toFixed(2),
            total_profit_coin: config.total_profit_coin || 0,
            coin_symbol: config.coin_symbol || bot.quote_currency || '',
            is_running: bot.status === 'running' || bot.status === 'active',
            sparkline,
            holdings,
            open_orders,
            recent_trades
        };

        res.json(enrichedBot);
    } catch (err) {
        console.error(err.message);
        res.status(500).send('Server Error');
    }
};

const createVisualBot = async (req, res) => {
    try {
        const { name, ...payload } = req.body;
        
        // Save the visual payload directly into the config JSONB column
        // We set bot_type to 'visual' so the backend knows how to run it
        const newBot = await pool.query(
            `INSERT INTO bots (user_id, bot_name, bot_type, config, status, quote_currency) 
             VALUES ($1, $2, $3, $4, $5, 'USDT') RETURNING *`,
            [req.user.id, name || 'Visual Strategy', 'visual', JSON.stringify({ visual_payload: payload }), 'ready']
        );

        res.json(newBot.rows[0]);
    } catch (err) {
        console.error("createVisualBot error:", err.message);
        res.status(500).send('Server Error while saving visual bot');
    }
};

// ============================================================
// 6. AUDIT LOGS API
// ============================================================

const getAuditLogs = async (req, res) => {
    try {
        const { limit = 50, offset = 0 } = req.query;
        const result = await pool.query(
            'SELECT * FROM audit_logs WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2 OFFSET $3',
            [req.user.id, limit, offset]
        );
        res.json(result.rows);
    } catch (err) {
        console.error("Get Audit Logs Error:", err.message);
        res.status(500).json({ message: 'Server Error fetching audit logs' });
    }
};

module.exports = {
    getMe,
    updateProfile,
    addExchange,
    createBot,
    createVisualBot,
    toggleBot,
    updateBot,
    deleteBot,
    getAvailableBots,
    authExchange,
    authExchangeCallback,
    getDashboard,
    getPortfolio,
    getUserBots,
    getMarketData,
    getMarketLimits,
    getMarketTickers,
    getMarketCandles,
    executeTradeSignal,
    recordBotTrade,
    runBacktest,
    fastBacktest,
    getBacktests,
    saveBacktest,
    getSupportedExchanges,
    getUserExchanges,
    deleteExchange,
    getTopGainers,
    updateBotStatus,
    getDailyStats,
    getMarketCoins,
    uploadAvatar,
    getActiveSessions,
    revokeSession,
    generate2FA,
    enable2FA,
    disable2FA,
    getBotDetails,
    getAuditLogs
};