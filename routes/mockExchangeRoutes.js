const express = require('express');
const router = express.Router();
const { WebSocketServer } = require('ws');

// In-Memory Storage for Simulation
let exchangeState = {
    price: 50000.00,
    balances: {
        'USDT': { free: 10000000.0, locked: 0.0, total: 10000000.0 },
        'BTC': { free: 100.0, locked: 0.0, total: 100.0 },
        'ETH': { free: 1000.0, locked: 0.0, total: 1000.0 },
        'MOCK': { free: 1000000.0, locked: 0.0, total: 1000000.0 }
    },
    orders: [], // { id, symbol, side, type, quantity, price, status, filled... }
    orders: [], // { id, symbol, side, type, quantity, price, status, filled... }
    openOrders: [],
    isAutoMode: false // [NEW] Auto-Movement State
};

// --- Auto-Movement Loop ---
let autoInterval = null;
let orderIdCounter = 0;
const generateUniqueId = () => {
    const now = Date.now();
    orderIdCounter = (orderIdCounter + 1) % 1000;
    return `${now}${orderIdCounter.toString().padStart(3, '0')}`;
};

const startAutoMovement = () => {
    if (autoInterval) clearInterval(autoInterval);
    exchangeState.isAutoMode = true;
    console.log("[MockExchange] Auto-Movement STARTED");

    autoInterval = setInterval(() => {
        if (!exchangeState.isAutoMode) {
            clearInterval(autoInterval);
            return;
        }

        // Random Walk: +/- 0.1% volatility
        const change = (Math.random() - 0.5) * (exchangeState.price * 0.002);
        exchangeState.price += change;

        // Ensure price checks
        if (exchangeState.price < 0.01) exchangeState.price = 0.01;

        // Trigger Log
        // console.log(`[MockExchange] Tick: ${exchangeState.price.toFixed(2)}`);

        // Match & Broadcast
        matchOrders();
        broadcastUpdate('price', exchangeState.price);

    }, 2000); // Update every 2 seconds
};

const stopAutoMovement = () => {
    if (autoInterval) clearInterval(autoInterval);
    exchangeState.isAutoMode = false;
    console.log("[MockExchange] Auto-Movement STOPPED");
};

// ... existing code ...

// In handler around line 138-140 and 253.
// I will apply edits one by one or carefully.

// Let's modify the helper first.


// --- WebSocket Broadcast Helper (to be injected) ---
let broadcastFn = null;
router.setBroadcastFn = (fn) => { broadcastFn = fn; };

const broadcastUpdate = (type, data) => {
    if (broadcastFn) broadcastFn({ type, [type]: data });
};

// --- Control Endpoints (Frontend) ---

// Set Price
router.post('/control/price', (req, res) => {
    const { price } = req.body;
    if (!price || isNaN(price)) return res.status(400).json({ error: "Invalid price" });

    exchangeState.price = parseFloat(price);
    console.log(`[MockExchange] Price updated to ${exchangeState.price}`);

    // Check Trigger Orders (Simple Matching Engine)
    matchOrders();

    // Broadcast Price Update
    broadcastUpdate('price', exchangeState.price);

    res.json({ message: "Price updated", price: exchangeState.price });
});

// Reset State
router.post('/control/reset', (req, res) => {
    exchangeState = {
        price: 50000.00,
        balances: {
            'USDT': { free: 100000.0, locked: 0.0, total: 100000.0 },
            'BTC': { free: 1.0, locked: 0.0, total: 1.0 },
            'ETH': { free: 10.0, locked: 0.0, total: 10.0 }
        },
        orders: [],
        openOrders: []
    };
    broadcastUpdate('orders', []);
    stopAutoMovement(); // Stop auto on reset
    res.json({ message: "Exchange state reset" });
});

// Auto Control
router.post('/control/toggle', (req, res) => {
    const { enabled } = req.body;
    if (enabled) {
        startAutoMovement();
    } else {
        stopAutoMovement();
    }
    res.json({ message: `Auto-Movement ${enabled ? 'STARTED' : 'STOPPED'}`, isAutoMode: exchangeState.isAutoMode });
});

// --- Mock Binance API Endpoints (Bot) ---

// 0. Simple Compatibility Routes for MockExchangeService.py
router.get('/balance', (req, res) => {
    res.json(exchangeState.balances);
});

router.get('/price', (req, res) => {
    res.json({ price: exchangeState.price });
});

router.post('/order', (req, res) => {
    // Reuse logic from /api/v3/order but adapted for simple JSON body
    // Just forward to the logic or re-implement simple wrapper
    // For simplicity, let's call the logic directly or redirect internally (hard in express)
    // So we just copy the handler logic or abstract it. 
    // Let's implement a clean handler here.

    const { symbol, side, type, quantity, price } = req.body;

    if (!quantity || isNaN(parseFloat(quantity))) {
        return res.status(400).json({ error: "Invalid quantity" });
    }
    if (price && isNaN(parseFloat(price))) {
        return res.status(400).json({ error: "Invalid price" });
    }

    const newOrder = {
        id: generateUniqueId(),
        symbol: symbol || "SOL/USDT",
        price: parseFloat(price || exchangeState.price).toString(),
        amount: parseFloat(quantity).toString(),
        origQty: parseFloat(quantity).toString(), // [FIX] Required for fillOrder
        side: side.toUpperCase(),
        type: type.toUpperCase(),
        status: "NEW", // Instant fill check next
        filled: "0",
        remaining: parseFloat(quantity).toString(),
        timestamp: Date.now()
    };

    // Simple execution using the shared matching engine
    // Normalize optional fields
    if (newOrder.type === 'MARKET') {
        fillOrder(newOrder);
    } else if (newOrder.type === 'LIMIT') {
        const p = parseFloat(newOrder.price);
        if ((newOrder.side === 'BUY' && exchangeState.price <= p) ||
            (newOrder.side === 'SELL' && exchangeState.price >= p)) {
            fillOrder(newOrder);
        } else {
            exchangeState.openOrders.push(newOrder);
            exchangeState.orders.push(newOrder);
            console.log(`[MockExchange] Simple Limit Order OPEN: ${newOrder.side} ${newOrder.amount} @ ${newOrder.price}`);
            broadcastUpdate('orders', exchangeState.openOrders);
            // Return early since fillOrder isn't called to populate fills directly yet (though fillOrder handles fills, open doesn't)
            return res.json(newOrder);
        }
    }

    exchangeState.orders.push(newOrder);
    res.json(newOrder);
});


router.get('/orders', (req, res) => {
    res.json(exchangeState.openOrders);
});

router.get('/order/:id', (req, res) => {
    const { id } = req.params;
    // Check open orders first
    let order = exchangeState.openOrders.find(o => o.id === id);
    if (!order) {
        // Check history
        order = exchangeState.orders.find(o => o.id === id);
    }

    if (order) {
        res.json(order);
    } else {
        res.status(404).json({ error: "Order not found" });
    }
});

router.delete('/order/:id', (req, res) => {
    const { id } = req.params;
    const index = exchangeState.openOrders.findIndex(o => o.id === id || o.orderId == id);
    if (index !== -1) {
        const o = exchangeState.openOrders[index];
        o.status = 'CANCELED';
        exchangeState.openOrders.splice(index, 1);
        broadcastUpdate('orders', exchangeState.openOrders);
        console.log(`[MockExchange] Order ${id} canceled`);
        return res.json(o);
    }
    res.status(404).json({ error: "Order not found" });
});

// 1. Ticker Price
router.get('/api/v3/ticker/price', (req, res) => {
    // console.log("[MockExchange] Bot requested price");
    const { symbol } = req.query; // e.g. BTCUSDT (ignored, global price for now)
    res.json({
        symbol: symbol || "BTCUSDT",
        price: exchangeState.price.toString()
    });
});

// 2. Account Information (Balances)
router.get('/api/v3/account', (req, res) => {
    // Return balances in Binance format
    const balances = Object.keys(exchangeState.balances).map(asset => ({
        asset,
        free: exchangeState.balances[asset].free.toString(),
        locked: exchangeState.balances[asset].locked.toString()
    }));

    // console.log("[MockExchange] Bot requested account info");

    res.json({
        makerCommission: 10,
        takerCommission: 10,
        buyerCommission: 0,
        sellerCommission: 0,
        canTrade: true,
        canWithdraw: true,
        canDeposit: true,
        updateTime: Date.now(),
        accountType: "SPOT",
        balances,
        permissions: ["SPOT"]
    });
});

// 3. New Order
router.post('/api/v3/order', (req, res) => {
    const { symbol, side, type, quantity, price, newClientOrderId } = req.body; // or req.query depending on sending method

    // ccxt sends as x-www-form-urlencoded often, express.json() handles body if json, check if query need support?
    // ccxt usually sends POST body.

    const qty = parseFloat(quantity || req.query.quantity);
    const orderPrice = parseFloat(price || req.query.price || exchangeState.price);
    const orderSide = (side || req.query.side).toUpperCase();
    const orderType = (type || req.query.type).toUpperCase();
    const clOrdId = newClientOrderId || req.query.newClientOrderId;



    if (isNaN(qty) || qty <= 0) {
        return res.status(400).json({ code: -1100, msg: "Illegal characters found in parameter 'quantity'." });
    }
    if (isNaN(orderPrice) || orderPrice < 0) {
        return res.status(400).json({ code: -1100, msg: "Illegal characters found in parameter 'price'." });
    }

    console.log(`[MockExchange] New Order: ${orderSide} ${qty} @ ${orderPrice} (${orderType})`);

    const orderId = generateUniqueId();
    const newOrder = {
        symbol: symbol || req.query.symbol || "BTCUSDT",
        orderId: parseInt(orderId),
        orderListId: -1,
        clientOrderId: clOrdId || `mock_${orderId}`,
        transactTime: Date.now(),
        price: orderPrice.toString(),
        origQty: qty.toString(),
        executedQty: "0.00000000",
        cummulativeQuoteQty: "0.00000000",
        status: "NEW", // Will be FILLED immediately if MARKET
        timeInForce: "GTC",
        type: orderType,
        side: orderSide,
        fills: []
    };

    // Simple execution logic
    if (orderType === 'MARKET') {
        fillOrder(newOrder);
    } else if (orderType === 'LIMIT') {
        // Check match immediately
        if (orderSide === 'BUY' && exchangeState.price <= orderPrice) {
            fillOrder(newOrder);
        } else if (orderSide === 'SELL' && exchangeState.price >= orderPrice) {
            fillOrder(newOrder);
        } else {
            // Add to Open Orders
            exchangeState.openOrders.push(newOrder);
            exchangeState.orders.push(newOrder);
            // Lock funds (Simplification: not strictly implementing infinite balance)
        }
    }

    broadcastUpdate('orders', exchangeState.openOrders);
    res.json(newOrder);
});

// 4. Query Open Orders
router.get('/api/v3/openOrders', (req, res) => {
    res.json(exchangeState.openOrders);
});

// 5. Cancel Order
router.delete('/api/v3/order', (req, res) => {
    const { symbol, orderId, origClientOrderId } = req.query; // DELETE usually query params in ccxt

    // console.log(`[MockExchange] Cancel request: ${orderId || origClientOrderId}`);

    const index = exchangeState.openOrders.findIndex(o =>
        (orderId && o.orderId.toString() === orderId.toString()) ||
        (origClientOrderId && o.clientOrderId === origClientOrderId)
    );

    if (index !== -1) {
        const order = exchangeState.openOrders[index];
        order.status = 'CANCELED';
        exchangeState.openOrders.splice(index, 1);

        console.log(`[MockExchange] Order ${order.orderId} canceled.`);
        broadcastUpdate('orders', exchangeState.openOrders);
        res.json(order);
    } else {

        // Check if it was filled/canceled already
        const doneOrder = exchangeState.orders.find(o =>
            (orderId && o.orderId.toString() === orderId.toString()) ||
            (origClientOrderId && o.clientOrderId === origClientOrderId)
        );

        if (doneOrder) {
            res.json(doneOrder); // Return current state even if not open
        } else {
            // [Modified] Return Success (200) for missing orders to silence bot "Unknown order" errors during cleanup
            res.json({ orderId, status: 'CANCELED', msg: "Order not found, assumed canceled." });
            // res.status(400).json({ code: -2011, msg: "Unknown order sent." });
        }
    }
});

// --- Matching Engine Helper ---
function fillOrder(order) {
    order.status = 'FILLED';
    order.executedQty = order.origQty;
    const fillPrice = exchangeState.price; // execute at current mp
    order.cummulativeQuoteQty = (parseFloat(order.origQty) * fillPrice).toString();

    // Calculate Fees & Balances
    const cost = parseFloat(order.cummulativeQuoteQty);
    const qty = parseFloat(order.executedQty);

    if (isNaN(cost) || isNaN(qty)) {
        console.error(`[MockExchange] Error: NaN detected in fillOrder. Cost: ${cost}, Qty: ${qty}`);
        return;
    }

    const feeRate = 0.001; // 0.1% Fee
    let fee = 0;
    let feeAsset = 'BNB'; // Default fallback

    if (order.side === 'BUY') {
        // Fee deducted from Received Asset (SOL/MOCK)
        fee = qty * feeRate;
        feeAsset = 'MOCK'; // Should match the Base Asset, simplifying to SOL/MOCK.
        // Or strictly: order.symbol.split('/')[0] or similar. Assuming MOCK or SOL.

        const netQty = qty - fee;

        // Deduct USDT (Cost), Add MOCK (Net)
        if (exchangeState.balances['USDT']) {
            exchangeState.balances['USDT'].free -= cost;
            exchangeState.balances['USDT'].total -= cost;
        }
        if (!exchangeState.balances['MOCK']) exchangeState.balances['MOCK'] = { free: 0, locked: 0, total: 0 };
        exchangeState.balances['MOCK'].free += netQty;
        exchangeState.balances['MOCK'].total += netQty;

        console.log(`[MockExchange] Balances Updated: -${cost} USDT, +${netQty} MOCK (Fee: ${fee} ${feeAsset})`);

    } else if (order.side === 'SELL') {
        // Fee deducted from Received Asset (USDT)
        fee = cost * feeRate;
        feeAsset = 'USDT';

        const netCost = cost - fee;

        // Deduct MOCK (Qty), Add USDT (Net)
        if (exchangeState.balances['MOCK']) {
            exchangeState.balances['MOCK'].free -= qty;
            exchangeState.balances['MOCK'].total -= qty;
        }
        if (!exchangeState.balances['USDT']) exchangeState.balances['USDT'] = { free: 0, locked: 0, total: 0 };
        exchangeState.balances['USDT'].free += netCost;
        exchangeState.balances['USDT'].total += netCost;

        console.log(`[MockExchange] Balances Updated: -${qty} MOCK, +${netCost} USDT (Fee: ${fee} ${feeAsset})`);
    }

    // Correct Fills with Actual Fee
    order.fills = [{
        price: fillPrice.toString(),
        qty: order.origQty,
        commission: fee.toFixed(8),
        commissionAsset: feeAsset
    }];

    console.log(`[MockExchange] Order ${order.side} FILLED @ ${fillPrice}`);

    // Add to history
    // exchangeState.orders.push(order); // Don't allow dupe push if it was already in open
    if (!exchangeState.orders.find(o => o.orderId === order.orderId)) {
        exchangeState.orders.push(order);
    }

    // [FIX] Broadcast the execution report (filled order) immediately
    // The bot listens to 'executionReport' or 'orders' update.
    // If we just send the list of OPEN orders, the bot only knows it's gone.
    // We should send a specific event for the filled order if possible, 
    // OR ensure the bot polls history. 
    // BUT the best way for "Instant" reaction is to push the filled order state via WS.
    broadcastUpdate('executionReport', order);
}

function matchOrders() {
    // Check all open limits
    const currentPrice = exchangeState.price;
    let Matched = false;

    // We process a copy to allow splice
    [...exchangeState.openOrders].forEach(order => {
        if (order.type !== 'LIMIT') return;

        let shouldFill = false;
        if (order.side === 'BUY' && currentPrice <= parseFloat(order.price)) {
            shouldFill = true;
        } else if (order.side === 'SELL' && currentPrice >= parseFloat(order.price)) {
            shouldFill = true;
        }

        if (shouldFill) {
            fillOrder(order);
            // Remove from open
            const idx = exchangeState.openOrders.indexOf(order);
            if (idx > -1) exchangeState.openOrders.splice(idx, 1);
            Matched = true;
        }
    });

    if (Matched) {
        broadcastUpdate('orders', exchangeState.openOrders);
    }
}

module.exports = router;
