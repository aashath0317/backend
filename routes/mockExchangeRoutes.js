const express = require('express');
const router = express.Router();
const { WebSocketServer } = require('ws');

// In-Memory Storage for Simulation
// In-Memory Storage for Simulation
let exchangeState = {
    price: 100.00,
    balances: {
        'USDT': { free: 100000.0, locked: 0.0, total: 100000.0 },
        'BTC': { free: 100.0, locked: 0.0, total: 100.0 },
        'ETH': { free: 1000.0, locked: 0.0, total: 1000.0 },
        'MOCK': { free: 10000.0, locked: 0.0, total: 10000.0 }
    },
    orders: [], // { id, symbol, side, type, quantity, price, status, filled... }
    trades: [], // [NEW] Track recent trades
    openOrders: [],
    isAutoMode: false, // [NEW] Auto-Movement State
    autoConfig: {
        mode: 'random', // 'random' or 'range'
        lower: 95.0,
        upper: 105.0,
        interval: 2000,
        volatility: 0.002, // [NEW] 0.2% jump size
        step: 0.1,
        direction: 1 // 1 for up, -1 for down (range mode)
    }
};

// --- Auto-Movement Loop ---
let autoInterval = null;
let orderIdCounter = 0;
const generateUniqueId = () => {
    const now = Date.now();
    orderIdCounter = (orderIdCounter + 1) % 1000;
    return `${now}${orderIdCounter.toString().padStart(3, '0')}`;
};

const startAutoMovement = (config = {}) => {
    if (autoInterval) clearInterval(autoInterval);

    // Merge new config if provided
    if (config.mode) exchangeState.autoConfig.mode = config.mode;
    if (config.lower !== undefined) exchangeState.autoConfig.lower = parseFloat(config.lower);
    if (config.upper !== undefined) exchangeState.autoConfig.upper = parseFloat(config.upper);
    if (config.interval !== undefined) exchangeState.autoConfig.interval = Math.max(50, parseInt(config.interval));
    if (config.volatility !== undefined) exchangeState.autoConfig.volatility = parseFloat(config.volatility);

    exchangeState.isAutoMode = true;
    console.log(`[MockExchange] Auto-Movement STARTED (Mode: ${exchangeState.autoConfig.mode}, Interval: ${exchangeState.autoConfig.interval}ms)`);

    const runTick = () => {
        if (!exchangeState.isAutoMode) {
            if (autoInterval) clearInterval(autoInterval);
            return;
        }

        if (exchangeState.autoConfig.mode === 'range') {
            // Range Movement (Oscillation)
            const { lower, upper, direction } = exchangeState.autoConfig;

            // Calculate a smoother step based on range and number of steps desired?
            // Or just a fixed small step. Let's use a percentage of price for consistency.
            const range = upper - lower;
            // Aim for ~100 steps across the range for smoothness?
            const step = range / 100;

            exchangeState.price += step * direction;

            // Bounce check
            if (exchangeState.price >= upper) {
                exchangeState.price = upper;
                exchangeState.autoConfig.direction = -1;
            } else if (exchangeState.price <= lower) {
                exchangeState.price = lower;
                exchangeState.autoConfig.direction = 1;
            }
        } else if (exchangeState.autoConfig.mode === 'range-random') {
            // Random Walk within specific bounds
            const { lower, upper, volatility } = exchangeState.autoConfig;
            const change = (Math.random() - 0.5) * (exchangeState.price * volatility);
            let nextPrice = exchangeState.price + change;

            // Clamp
            if (nextPrice > upper) nextPrice = upper;
            if (nextPrice < lower) nextPrice = lower;

            exchangeState.price = nextPrice;
        } else {
            // Random Walk: Standard Volatility
            const volatility = exchangeState.autoConfig.volatility || 0.002;
            const change = (Math.random() - 0.5) * (exchangeState.price * volatility);
            exchangeState.price += change;
        }

        // Ensure price checks
        if (exchangeState.price < 0.01) exchangeState.price = 0.01;

        // Match & Broadcast
        matchOrders();
        broadcastUpdate('price', exchangeState.price);

        // Schedule next tick if interval changed or for the first time
        // Using setTimeout for variable intervals and better control
        autoInterval = setTimeout(runTick, exchangeState.autoConfig.interval);
    };

    autoInterval = setTimeout(runTick, exchangeState.autoConfig.interval);
};

const stopAutoMovement = () => {
    if (autoInterval) {
        clearTimeout(autoInterval);
        clearInterval(autoInterval); // Just in case
    }
    autoInterval = null;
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
        price: 100.00,
        balances: {
            'USDT': { free: 100000.0, locked: 0.0, total: 100000.0 },
            'BTC': { free: 100.0, locked: 0.0, total: 100.0 },
            'ETH': { free: 1000.0, locked: 0.0, total: 1000.0 },
            'MOCK': { free: 10000.0, locked: 0.0, total: 10000.0 }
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
    const { enabled, mode, lower, upper, interval, volatility } = req.body;
    if (enabled) {
        startAutoMovement({ mode, lower, upper, interval, volatility });
    } else {
        stopAutoMovement();
    }
    res.json({
        message: `Auto-Movement ${enabled ? 'STARTED' : 'STOPPED'}`,
        isAutoMode: exchangeState.isAutoMode,
        autoConfig: exchangeState.autoConfig
    });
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

    console.log('MOCK /order req.body:', req.body);
    const { symbol, side, type, quantity, price } = req.body;

    if (!quantity || isNaN(parseFloat(quantity))) {
        return res.status(400).json({ error: "Invalid quantity" });
    }
    
    // Safety check for python string 'None'
    const isPriceProvided = price !== undefined && price !== null && price !== 'None';
    
    if (isPriceProvided && isNaN(parseFloat(price))) {
        return res.status(400).json({ error: "Invalid price" });
    }
    
    // [NEW] Binance MIN_NOTIONAL check
    const execPrice = isPriceProvided ? parseFloat(price) : exchangeState.price;
    const notional = parseFloat(quantity) * execPrice;
    if (notional < 5) {
        console.log(`[MockExchange] MIN_NOTIONAL failure: Order value $${notional.toFixed(4)} < $5`);
        return res.status(400).json({ code: -1013, msg: "Filter failure: MIN_NOTIONAL" });
    }

    const newOrder = {
        id: generateUniqueId(),
        symbol: symbol || "SOL/USDT",
        price: parseFloat(price || exchangeState.price).toString(),
        amount: parseFloat(quantity).toString(),
        origQty: parseFloat(quantity).toString(), // [FIX] Required for fillOrder
        executedQty: "0.00000000",
        cummulativeQuoteQty: "0.00000000",
        side: side.toUpperCase(),
        type: type.toUpperCase(),
        status: "NEW", // Instant fill check next
        filled: "0",
        remaining: parseFloat(quantity).toString(),
        timestamp: Date.now()
    };

    // Fix: Removed double conversion for MARKET BUY. 
    // The Python bot already calculates base quantity and sends it as 'quantity'.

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
    // Check open orders first - compare both id and orderId (different endpoints use different fields)
    let order = exchangeState.openOrders.find(o => o.id === id || o.orderId == id || o.orderId === id);
    if (!order) {
        // Check history
        order = exchangeState.orders.find(o => o.id === id || o.orderId == id || o.orderId === id);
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
    
    const rawPrice = price || req.query.price;
    const isRawPriceProvided = rawPrice !== undefined && rawPrice !== null && rawPrice !== 'None';
    const orderPrice = isRawPriceProvided ? parseFloat(rawPrice) : exchangeState.price;

    const orderSide = (side || req.query.side).toUpperCase();
    const orderType = (type || req.query.type).toUpperCase();
    const clOrdId = newClientOrderId || req.query.newClientOrderId;



    if (isNaN(qty) || qty <= 0) {
        return res.status(400).json({ code: -1100, msg: "Illegal characters found in parameter 'quantity'." });
    }
    if (isRawPriceProvided && (isNaN(orderPrice) || orderPrice < 0)) {
        return res.status(400).json({ code: -1100, msg: "Illegal characters found in parameter 'price'." });
    }

    // [NEW] Binance MIN_NOTIONAL check
    const notional = qty * orderPrice;
    if (notional < 5) {
        console.log(`[MockExchange] MIN_NOTIONAL failure: Order value $${notional.toFixed(4)} < $5`);
        return res.status(400).json({ code: -1013, msg: "Filter failure: MIN_NOTIONAL" });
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

    // Fix: Removed double conversion for MARKET BUY.
    // Binance API expects 'quantity' to be base asset, unless 'quoteOrderQty' is used.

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
    // FIX: Update 'filled' and 'remaining' for compatibility with CCXT/Python Service
    order.filled = order.origQty;
    order.remaining = "0.00000000";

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

    // Parse Assets from Symbol (e.g. "BTC/USDT" -> Base: BTC, Quote: USDT)
    let baseAsset = 'MOCK';
    let quoteAsset = 'USDT';

    // Safety check for symbol
    if (order.symbol) {
        if (order.symbol.includes('/')) {
            [baseAsset, quoteAsset] = order.symbol.split('/');
        } else if (order.symbol.includes('-')) {
            [baseAsset, quoteAsset] = order.symbol.split('-');
        }
    }

    let feeAsset = baseAsset; // Default fallback

    if (order.side === 'BUY') {
        // Fee deducted from Received Asset (Base)
        fee = qty * feeRate;
        feeAsset = baseAsset;

        const netQty = qty - fee;

        // Deduct Quote (Cost), Add Base (Net)
        if (exchangeState.balances[quoteAsset]) {
            exchangeState.balances[quoteAsset].free -= cost;
            exchangeState.balances[quoteAsset].total -= cost;
        }
        if (!exchangeState.balances[baseAsset]) exchangeState.balances[baseAsset] = { free: 0, locked: 0, total: 0 };
        exchangeState.balances[baseAsset].free += netQty;
        exchangeState.balances[baseAsset].total += netQty;

        console.log(`[MockExchange] Balances Updated: -${cost} ${quoteAsset}, +${netQty} ${baseAsset} (Fee: ${fee} ${feeAsset})`);

    } else if (order.side === 'SELL') {
        // Fee deducted from Received Asset (Quote)
        fee = cost * feeRate;
        feeAsset = quoteAsset;

        const netCost = cost - fee;

        // Deduct Base (Qty), Add Quote (Net)
        if (exchangeState.balances[baseAsset]) {
            exchangeState.balances[baseAsset].free -= qty;
            exchangeState.balances[baseAsset].total -= qty;
        }
        if (!exchangeState.balances[quoteAsset]) exchangeState.balances[quoteAsset] = { free: 0, locked: 0, total: 0 };
        exchangeState.balances[quoteAsset].free += netCost;
        exchangeState.balances[quoteAsset].total += netCost;

        console.log(`[MockExchange] Balances Updated: -${qty} ${baseAsset}, +${netCost} ${quoteAsset} (Fee: ${fee} ${feeAsset})`);
    }

    // Correct Fills with Actual Fee
    order.fills = [{
        price: fillPrice.toString(),
        qty: order.origQty,
        commission: fee.toFixed(8),
        commissionAsset: feeAsset
    }];

    const oid = order.id || order.orderId; // Normalize ID
    console.log(`[MockExchange] Order ${order.side} FILLED @ ${fillPrice} (ID: ${oid})`);

    // Add to history (CRITICAL FIX: Ensure ID type match & Key match)
    // Coerce to string for comparison to be safe
    // Check both potential keys in history objects
    if (!exchangeState.orders.find(o => {
        const existingOid = o.id || o.orderId;
        return existingOid.toString() === oid.toString();
    })) {
        exchangeState.orders.push(order);
        console.log(`[MockExchange] Order ${oid} added to History (Fix).`);
    }

    // [FIX] Broadcast the execution report (filled order) immediately
    broadcastUpdate('executionReport', order);

    // [NEW] Broadcast Balance Update (for Simulation UI)
    broadcastUpdate('balance', exchangeState.balances);

    // [NEW] Record & Broadcast Trade History (for Simulation UI Sync)
    const trade = {
        orderId: order.orderId || order.id,
        symbol: order.symbol,
        side: order.side,
        price: fillPrice.toString(),
        qty: order.origQty,
        time: Date.now()
    };
    exchangeState.trades.unshift(trade);
    if (exchangeState.trades.length > 50) exchangeState.trades.pop();
    broadcastUpdate('trades', exchangeState.trades);
}

function matchOrders() {
    // Check all open limits
    const currentPrice = exchangeState.price;
    let Matched = false;

    // We process a copy to allow splice
    // [Debug] Log Open Orders count before match
    // console.log(`[MockExchange] Matching orders... Open: ${exchangeState.openOrders.length}`);

    [...exchangeState.openOrders].forEach(order => {
        if (order.type !== 'LIMIT') return;

        let shouldFill = false;
        if (order.side === 'BUY' && currentPrice <= parseFloat(order.price)) {
            shouldFill = true;
        } else if (order.side === 'SELL' && currentPrice >= parseFloat(order.price)) {
            shouldFill = true;
        }

        if (shouldFill) {
            console.log(`[MockExchange] Matched Order ${order.orderId} (${order.side} @ ${order.price}) vs Price ${currentPrice}`);
            fillOrder(order);
            // Remove from open
            const idx = exchangeState.openOrders.indexOf(order);
            if (idx > -1) {
                exchangeState.openOrders.splice(idx, 1);
                Matched = true;
            } else {
                console.error(`[MockExchange] CRITICAL: Order ${order.orderId} not found in openOrders during splice!`);
            }
        }
    });

    if (Matched) {
        broadcastUpdate('orders', exchangeState.openOrders);
    }
}

// [NEW] Export Connection Handler for Initial Snapshot
router.handleConnection = (ws) => {
    // Wait for Open state
    if (ws.readyState === 1) { // OPEN
        // Send Snapshots
        ws.send(JSON.stringify({ type: 'orders', orders: exchangeState.openOrders }));
        ws.send(JSON.stringify({ type: 'trades', trades: exchangeState.trades }));
        ws.send(JSON.stringify({ type: 'price', price: exchangeState.price }));
        ws.send(JSON.stringify({ type: 'balance', balance: exchangeState.balances }));
    }
};

module.exports = router;
