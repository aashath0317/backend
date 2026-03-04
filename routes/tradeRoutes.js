const express = require('express');
const router = express.Router();
const { protectVerified } = require('../middleware/authMiddleware');
const {
    getTradeBalance,
    placeOrder,
    getOpenOrders,
    cancelOrder,
    getTradeHistory,
    getPositions
} = require('../controllers/tradeController');

// All manual trading routes should require an authenticated and verified user
router.use(protectVerified);

// Balance
router.get('/balance', getTradeBalance);

// Order Management
router.post('/order', placeOrder);
router.get('/orders/open', getOpenOrders);
router.delete('/order/:id', cancelOrder);

// History
router.get('/history', getTradeHistory);

// Positions
router.get('/positions', getPositions);

module.exports = router;
