const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');
const cron = require('node-cron');
const pool = require('./db');
const { testConnection } = require('./db');
const ccxt = require('ccxt');
const { decrypt } = require('./utils/encryption');
const { getAuthenticatedExchange, clearAllCaches } = require('./utils/exchangeCache');

// Load env vars
// Load env vars
dotenv.config();

// --- GLOBAL ERROR HANDLERS ---
process.on('uncaughtException', (err) => {
    console.error('❌ UNCAUGHT EXCEPTION:', err);
    // Log to file if possible, then exit
    if (logFile) logFile.write(`[${new Date().toISOString()}] [CRITICAL] Uncaught Exception: ${err.message}\n${err.stack}\n`);
    process.exit(1);
});

process.on('unhandledRejection', (reason, promise) => {
    console.error('❌ UNHANDLED REJECTION:', reason);
    if (logFile) logFile.write(`[${new Date().toISOString()}] [CRITICAL] Unhandled Rejection: ${reason}\n`);
});

// --- CUSTOM LOGGING START ---
const fs = require('fs');
const path = require('path');
const util = require('util');

const logDir = path.join(__dirname, 'logs');
if (!fs.existsSync(logDir)) {
    fs.mkdirSync(logDir);
}

const logFile = fs.createWriteStream(path.join(logDir, 'system.log'), { flags: 'a' });
const logStdout = process.stdout;
const logStderr = process.stderr;

console.log = function () {
    const timestamp = new Date().toISOString();
    logFile.write(`[${timestamp}] [INFO] ` + util.format.apply(null, arguments) + '\n');
    logStdout.write(`[${timestamp}] [INFO] ` + util.format.apply(null, arguments) + '\n');
};

console.error = function () {
    const timestamp = new Date().toISOString();
    logFile.write(`[${timestamp}] [ERROR] ` + util.format.apply(null, arguments) + '\n');
    logStderr.write(`[${timestamp}] [ERROR] ` + util.format.apply(null, arguments) + '\n');
};
// --- CUSTOM LOGGING END ---

// Routes Imports
const authRoutes = require('./routes/authRoutes');
const userRoutes = require('./routes/userRoutes');
const adminRoutes = require('./routes/adminRoutes');
const blogRoutes = require('./routes/blogRoutes');
const partnerRoutes = require('./routes/partnerRoutes');
const tradeRoutes = require('./routes/tradeRoutes'); // [NEW] Trade
// [NEW] Mock Exchange Route
const mockExchangeRoutes = require('./routes/mockExchangeRoutes');
const backtestExchangeRoutes = require('./routes/backtestExchangeRoutes');
const historicalDataRoutes = require('./routes/historicalDataRoutes');
const waitlistRoutes = require('./routes/waitlistRoutes'); // [NEW] Waitlist
const sendEmail = require('./utils/sendEmail');
const {
    getWelcomeEmailHtml,
    getNewLoginEmailHtml,
    getApiConnectionLostEmailHtml,
    getTargetReachedEmailHtml,
    getPaymentConfirmedEmailHtml,
    getPaymentFailedEmailHtml
} = require('./utils/emailTemplates');

const app = express();

// --- MIDDLEWARE ---
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use('/uploads', express.static(path.join(__dirname, 'public/uploads')));

// --- ROUTES ---
app.use('/api/auth', authRoutes);
app.use('/api/user', userRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/blogs', blogRoutes);
app.use('/api/partner', partnerRoutes);
app.use('/api/trade', tradeRoutes);

// [NEW] Mount Mock Exchange (Simulated Binance API)
app.use('/mock', mockExchangeRoutes);
app.use('/backtest', backtestExchangeRoutes);
app.use('/api/historical', historicalDataRoutes);
app.use('/api/waitlist', waitlistRoutes); // [NEW]

// --- TEST EMAIL ROUTES (DEV ONLY) ---
app.post('/api/test-email', async (req, res) => {
    const { type, email } = req.body;
    let html = '';
    let subject = 'Fydblock Test Email';

    try {
        switch (type) {
            case 'welcome':
                html = getWelcomeEmailHtml('Admin');
                subject = 'Welcome to Fydblock';
                break;
            case 'login':
                html = getNewLoginEmailHtml('Admin', 'Chrome on Windows', 'New York, USA', 'Jan 09, 2026 - 05:30 PM', '192.168.1.1');
                subject = 'New Login Detected';
                break;
            case 'api_lost':
                html = getApiConnectionLostEmailHtml('Admin', 'Binance');
                subject = 'API Connection Lost';
                break;
            case 'target':
                html = getTargetReachedEmailHtml('Admin', 'BTC-Scalper-01', '4.5', 'BTC/USDT');
                subject = 'Target Reached';
                break;
            case 'payment_confirmed':
                html = getPaymentConfirmedEmailHtml('Admin', 'Pro Trader Monthly', 'Jan 09, 2026', '$290.00 USD');
                subject = 'Payment Confirmed';
                break;
            case 'payment_failed':
                html = getPaymentFailedEmailHtml('Admin');
                subject = 'Payment Failed';
                break;
            default:
                return res.status(400).send('Invalid type');
        }

        await sendEmail({ email, subject, message: html });
        res.json({ message: `Sent ${type} email to ${email}` });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

// Health Check
app.get('/', (req, res) => {
    res.send('FydBlock API is running...');
});

// --- AUTOMATIC SNAPSHOT TASK (Cron Job) ---
// Runs every 30 minutes
// --- AUTOMATIC SNAPSHOT TASK (Cron Job) ---
// Runs every 30 minutes
// --- AUTOMATIC SNAPSHOT TASK (Cron Job) ---
// Runs every hour
cron.schedule('0 * * * *', async () => {
    const memory = process.memoryUsage();
    console.log(`[${new Date().toISOString()}] 📸 Memory Usage - RSS: ${(memory.rss / 1024 / 1024).toFixed(2)}MB, Heap: ${(memory.heapUsed / 1024 / 1024).toFixed(2)}MB`);
    console.log(`[${new Date().toISOString()}] 📸 Taking portfolio & profit snapshots...`);

    try {
        // 1. Get all users who have connected exchanges
        const usersWithKeys = await pool.query(
            `SELECT DISTINCT ON (user_id, exchange_name) 
                user_id, exchange_name, api_key, api_secret, passphrase 
             FROM user_exchanges 
             WHERE connection_type = 'manual' 
             ORDER BY user_id, exchange_name, created_at DESC`
        );

        for (const record of usersWithKeys.rows) {
            try {
                // Determine mode
                const mode = record.exchange_name.includes('_paper') ? 'paper' : 'live';

                // --- A. SAVE BOT PROFIT SNAPSHOTS ---
                const botsQuery = await pool.query(
                    `SELECT bot_id, config FROM bots WHERE user_id = $1 AND bot_type != 'SKIPPED'`,
                    [record.user_id]
                );

                // Save Per-Bot Profit
                for (const b of botsQuery.rows) {
                    const cfg = typeof b.config === 'string' ? JSON.parse(b.config || '{}') : b.config;
                    if ((cfg.mode || 'live') === mode) {
                        const profit = parseFloat(cfg.total_profit || 0);
                        const profitCoin = parseFloat(cfg.total_profit_coin || 0);
                        // Save to bot_snapshots table
                        await pool.query(
                            `INSERT INTO bot_snapshots (bot_id, total_profit, total_profit_coin, recorded_at) VALUES ($1, $2, $3, NOW())`,
                            [b.bot_id, profit, profitCoin]
                        );
                    }
                }

                // --- B. SAVE PORTFOLIO EQUITY SNAPSHOTS (CCXT) ---
                const apiKey = decrypt(record.api_key);
                const apiSecret = decrypt(record.api_secret);
                const passphrase = record.passphrase ? decrypt(record.passphrase) : undefined;
                const exchangeId = record.exchange_name.replace('_paper', '').toLowerCase();

                let totalEquity = 0;

                if (ccxt[exchangeId]) {
                    // Use cached exchange instance
                    const exchange = getAuthenticatedExchange({
                        exchangeId,
                        userId: record.user_id,
                        apiKey,
                        apiSecret,
                        password: passphrase,
                        sandbox: record.exchange_name.includes('_paper')
                    });

                    const balance = await exchange.fetchBalance();
                    if (balance.total) {
                        const assets = Object.keys(balance.total).filter(sym => balance.total[sym] > 0);
                        if (assets.length > 0) {
                            const symbolsToFetch = assets
                                .filter(sym => sym !== 'USDT' && sym !== 'USDC')
                                .map(sym => `${sym}/USDT`);

                            let tickers = {};
                            if (symbolsToFetch.length > 0) {
                                try { tickers = await exchange.fetchTickers(symbolsToFetch); } catch (e) { }
                            }

                            assets.forEach(sym => {
                                const qty = balance.total[sym];
                                if (sym === 'USDT' || sym === 'USDC' || sym === 'DAI') totalEquity += qty;
                                else if (tickers[`${sym}/USDT`]) totalEquity += qty * tickers[`${sym}/USDT`].last;
                            });
                        }
                    }
                }

                if (totalEquity > 0) {
                    const tableName = mode === 'live' ? 'portfolio_snapshots_live' : 'portfolio_snapshots_paper';
                    await pool.query(
                        `INSERT INTO ${tableName} (user_id, total_value, recorded_at, exchange_name) VALUES ($1, $2, NOW(), $3)`,
                        [record.user_id, totalEquity, record.exchange_name]
                    );

                    console.log(`✅ [${mode.toUpperCase()}] Snapshot saved for User ${record.user_id}. Equity: $${totalEquity.toFixed(2)}`);
                }

            } catch (userErr) {
                console.error(`❌ Failed snapshot for User ${record.user_id}: ${userErr.message}`);
            }
        }
    } catch (err) {
        console.error('❌ Snapshot Cron Error:', err.message);
    }
});

// --- DATABASE CLEANUP TASK (Cron Job) ---
// Runs once a day at midnight to remove snapshots older than 6 months (bot) or 7 days (portfolio)
cron.schedule('0 0 * * *', async () => {
    console.log(`[${new Date().toISOString()}] 🧹 Running daily snapshot cleanup...`);
    try {
        const res1 = await pool.query(`DELETE FROM bot_snapshots WHERE recorded_at < NOW() - INTERVAL '6 months'`);
        const res2 = await pool.query(`DELETE FROM portfolio_snapshots_live WHERE recorded_at < NOW() - INTERVAL '7 days'`);
        const res3 = await pool.query(`DELETE FROM portfolio_snapshots_paper WHERE recorded_at < NOW() - INTERVAL '7 days'`);
        console.log(`✅ Cleanup complete. Deleted ${res1.rowCount} bot (older than 6mo), ${res2.rowCount} live port, ${res3.rowCount} paper port (older than 7d).`);
    } catch (err) {
        console.error('❌ Cleanup Cron Error:', err.message);
    }
});
// --- START SERVER WITH HEALTH CHECK ---
const PORT = process.env.PORT || 5000;
const { WebSocketServer } = require('ws'); // [NEW]

let server;

const startServer = async () => {
    // Verify database connection before starting
    console.log('🔍 Verifying database connection...');
    const dbReady = await testConnection(5, 2000);

    if (!dbReady) {
        console.error('❌ CRITICAL: Could not connect to database after 5 retries.');
        console.error('   Server will NOT start. Please check PostgreSQL is running.');
        process.exit(1);
    }

    console.log('✅ Database connection verified.');

    server = app.listen(PORT, () => {
        console.log(`🚀 Server running on port ${PORT}`);
        console.log(`⏰ Cron jobs scheduled.`);
    });

    // [NEW] WebSocket Server for Mock Exchange
    const wss = new WebSocketServer({ noServer: true });

    wss.on('connection', (ws) => {
        console.log('[MockWS] Client connected');

        // Initial Message
        ws.send(JSON.stringify({ type: 'welcome', message: 'Connected to Mock Exchange Stream' }));

        // [NEW] Send Initial Snapshots via Router Logic
        if (mockExchangeRoutes.handleConnection) {
            mockExchangeRoutes.handleConnection(ws);
        }

        ws.on('close', () => console.log('[MockWS] Client disconnected'));
    });

    // Inject Broadcast Function into Router
    mockExchangeRoutes.setBroadcastFn((data) => {
        wss.clients.forEach(client => {
            if (client.readyState === 1) { // OPEN
                client.send(JSON.stringify(data));
            }
        });
    });

    // [NEW] WebSocket Server for Backtest Engine
    const wssBacktest = new WebSocketServer({ noServer: true });

    wssBacktest.on('connection', (ws) => {
        console.log('[BacktestWS] Client connected');
        ws.send(JSON.stringify({ type: 'welcome', message: 'Connected to Backtest Engine Stream' }));

        if (backtestExchangeRoutes.handleConnection) {
            backtestExchangeRoutes.handleConnection(ws);
        }

        ws.on('close', () => console.log('[BacktestWS] Client disconnected'));
    });

    backtestExchangeRoutes.setBroadcastFn((data) => {
        wssBacktest.clients.forEach(client => {
            if (client.readyState === 1) {
                client.send(JSON.stringify(data));
            }
        });
    });

    // Manually handle WebSocket upgrades
    server.on('upgrade', (request, socket, head) => {
        const pathname = request.url.split('?')[0];

        if (pathname === '/ws/mock') {
            wss.handleUpgrade(request, socket, head, (ws) => {
                wss.emit('connection', ws, request);
            });
        } else if (pathname === '/ws/backtest') {
            wssBacktest.handleUpgrade(request, socket, head, (ws) => {
                wssBacktest.emit('connection', ws, request);
            });
        } else {
            console.error(`[WS Upgrade] Rejected connection to: ${pathname}`);
            socket.destroy();
        }
    });

    // Setup graceful shutdown handlers after server is created
    process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
    process.on('SIGINT', () => gracefulShutdown('SIGINT'));
};

startServer().catch(err => {
    console.error('❌ Failed to start server:', err.message);
    process.exit(1);
});

// --- GRACEFUL SHUTDOWN ---
const gracefulShutdown = (signal) => {
    console.log(`\n${signal} received. Shutting down gracefully...`);

    // Clear exchange caches to free memory
    clearAllCaches();

    // Close log file
    if (logFile) logFile.end();

    // Close the server
    server.close(() => {
        console.log('HTTP server closed.');

        // Close database pool
        pool.end(() => {
            console.log('Database pool closed.');
            process.exit(0);
        });
    });

    // Force close after 10 seconds
    setTimeout(() => {
        console.error('Forced shutdown after timeout.');
        process.exit(1);
    }, 10000);
};
