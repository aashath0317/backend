const router = require('express').Router();
const multer = require('multer');
const path = require('path');

// Configure Multer
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, 'public/uploads');
    },
    filename: (req, file, cb) => {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        cb(null, 'user-' + req.user.id + '-' + uniqueSuffix + path.extname(file.originalname));
    }
});
const upload = multer({
    storage: storage,
    limits: { fileSize: 5 * 1024 * 1024 }, // 5MB limit
    fileFilter: (req, file, cb) => {
        if (!file.mimetype.startsWith('image/')) {
            return cb(new Error('Only image files are allowed!'), false);
        }
        cb(null, true);
    }
});

// Import all controllers
const {
    getMe,
    updateProfile,
    addExchange,
    createBot,
    createVisualBot,    // <--- NEW: Save Visual Bot (.fyd payload)
    updateBot,          // "Configure" button
    deleteBot,          // "Delete" button
    toggleBot,          // <--- NEW: Pause/Resume Bot
    getAvailableBots,   // "Create New Bot" modal
    getUserExchanges,   // <--- NEW: Get all connected exchanges
    deleteExchange,     // <--- NEW: Delete exchange
    authExchange,
    authExchangeCallback,
    getDashboard,
    getPortfolio,
    getUserBots,
    getMarketData,
    getMarketLimits,
    getMarketTickers,
    getMarketCandles,
    getBacktests,
    saveBacktest,
    runBacktest,        // Sends request TO Python Engine
    fastBacktest,       // Proxy for Fast Backtest
    executeTradeSignal, // Legacy signal handler
    recordBotTrade,      // <--- NEW: Receives trades FROM Python Engine
    getSupportedExchanges,
    getTopGainers, // <--- Imported
    updateBotStatus, // <--- NEW: Status Sync
    getDailyStats,
    getMarketCoins,
    uploadAvatar, // <--- NEW
    getActiveSessions, // <--- NEW
    revokeSession, // <--- NEW
    generate2FA,
    enable2FA,
    disable2FA,
    getBotDetails,
    getAuditLogs
} = require('../controllers/userController');

const {
    getNotifications,
    markNotificationAsRead,
    markAllNotificationsAsRead,
    deleteNotification
} = require('../controllers/notificationController');

const { protect, protectVerified } = require('../middleware/authMiddleware');
const { changePassword } = require('../controllers/authController');

// --- User Profile Routes ---
router.get('/me', protect, getMe);
router.put('/profile', protectVerified, updateProfile);
router.post('/change-password', protectVerified, changePassword);
router.post('/profile/avatar', protectVerified, upload.single('avatar'), uploadAvatar);
router.get('/sessions', protect, getActiveSessions); // <--- NEW
router.delete('/sessions/:id', protect, revokeSession); // <--- NEW

// --- Audit Logs ---
router.get('/audit-logs', protectVerified, getAuditLogs);

// --- Notifications ---
router.get('/notifications', protect, getNotifications);
router.put('/notifications/mark-all-read', protect, markAllNotificationsAsRead);
router.put('/notifications/:id/read', protect, markNotificationAsRead);
router.delete('/notifications/:id', protect, deleteNotification);

// --- 2FA Management Routes ---
router.get('/2fa/generate', protectVerified, generate2FA);
router.post('/2fa/enable', protectVerified, enable2FA);
router.post('/2fa/disable', protectVerified, disable2FA);

// --- Exchange Management ---
router.post('/exchange', protectVerified, addExchange);
router.delete('/exchange/:name', protectVerified, deleteExchange); // <--- NEW: Disconnect
router.get('/exchanges', protectVerified, getUserExchanges); // <--- NEW Route
router.get('/exchange/supported', getSupportedExchanges);
router.get('/exchange/auth/:exchange', authExchange);
router.get('/exchange/callback/:exchange', authExchangeCallback);

// --- Bot Management ---
router.get('/bots', protectVerified, getUserBots);              // Get User's Active Bots
router.get('/bot/:id', protectVerified, getBotDetails);         // <--- NEW: Get Single Bot Details
router.get('/available-bots', protectVerified, getAvailableBots); // POST /api/user/bot
router.post('/bot', protect, createBot);

// POST /api/user/bot/visual
router.post('/bot/visual', protect, createVisualBot);

// PUT /api/user/bot/:id
router.put('/bot/:id', protect, updateBot);             // Update/Configure Bot
router.put('/bot/:id/toggle', protectVerified, toggleBot);      // <--- NEW: Toggle Route
router.delete('/bot/:id', protectVerified, deleteBot);          // Delete Bot

// --- Dashboard & Portfolio ---
router.get('/dashboard', protectVerified, getDashboard);
router.get('/daily-stats', protectVerified, getDailyStats); // Mobile specific route
router.get('/portfolio', protectVerified, getPortfolio);

// --- Feedback ---
const { submitFeedback, getUserFeedback, getFeedbackReplies, addFeedbackReply } = require('../controllers/feedbackController');
router.get('/feedback', protectVerified, getUserFeedback);
router.post('/feedback', protectVerified, submitFeedback);
router.get('/feedback/:id/replies', protectVerified, getFeedbackReplies);
router.post('/feedback/:id/replies', protectVerified, upload.single('attachment'), addFeedbackReply);

// --- Terminal / Live Market Data (Public) ---
router.get('/market-data', getMarketData);
router.get('/market-limits', getMarketLimits);
router.get('/market-tickers', getMarketTickers);
router.get('/market-candles', getMarketCandles);
router.get('/market-coins', getMarketCoins); // <--- NEW Paginated Market Route
router.get('/market-top-gainers', getTopGainers); // <--- NEW Public Route

// --- Backtesting Routes ---
router.get('/backtests', protectVerified, getBacktests);
router.post('/backtest/save', protectVerified, saveBacktest);
router.post('/backtest/run', protectVerified, runBacktest); // Calls Python Backtester
router.post('/fast-backtest', protectVerified, fastBacktest); // Fast Backtesting endpoint

// --- Python Engine Integration (Webhooks) ---
// These routes are NOT protected by 'protect' (JWT) because they are called by the Python script.
// Security is handled inside the controller using BOT_SECRET.

router.post('/bot-signal', executeTradeSignal); // Legacy/Signal Bot
router.post('/bot-trade', recordBotTrade);      // <--- NEW: Engine Sync Route
router.post('/bot-status', updateBotStatus);    // <--- NEW: Status Sync Route

module.exports = router;