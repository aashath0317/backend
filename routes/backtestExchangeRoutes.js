const express = require('express');
const router = express.Router();
const { WebSocketServer } = require('ws');

const axios = require('axios');

// In-Memory Storage for Simulation
// In-Memory Storage for Simulation
let exchangeState = {
    price: 100.00,
    balances: {
        'USDT': { free: 0.0, locked: 0.0, total: 0.0 },
        'BTC': { free: 0.0, locked: 0.0, total: 0.0 }
    },
    orders: [], // { id, symbol, side, type, quantity, price, status, filled... }
    trades: [], // [NEW] Track recent trades
    openOrders: [],
    isBacktestMode: false,
    backtestConfig: {
        symbol: 'BTCUSDT',
        interval: '1h',
        startTime: null,
        endTime: null,
        playSpeed: 1000 // ms per candle
    },
    historicalCandles: [],
    currentCandleIndex: 0
};

// --- Auto-Movement Loop ---
let autoInterval = null;
let orderIdCounter = 0;
const generateUniqueId = () => {
    const now = Date.now();
    orderIdCounter = (orderIdCounter + 1) % 1000;
    return `${now}${orderIdCounter.toString().padStart(3, '0')}`;
};

const startAutoMovement = async (config = {}) => {
    if (autoInterval) clearInterval(autoInterval);

    // Merge new config
    if (config.symbol) exchangeState.backtestConfig.symbol = config.symbol.toUpperCase();
    if (config.interval) exchangeState.backtestConfig.interval = config.interval;
    if (config.startTime) exchangeState.backtestConfig.startTime = config.startTime;
    if (config.endTime) exchangeState.backtestConfig.endTime = config.endTime;
    if (config.playSpeed) exchangeState.backtestConfig.playSpeed = Math.max(50, parseInt(config.playSpeed));

    console.log(`[BacktestExchange] Fetching historical data for ${exchangeState.backtestConfig.symbol}...`);
    
    try {
        const params = {
            symbol: exchangeState.backtestConfig.symbol,
            interval: exchangeState.backtestConfig.interval,
            limit: 1000
        };
        if (exchangeState.backtestConfig.startTime) params.startTime = exchangeState.backtestConfig.startTime;
        if (exchangeState.backtestConfig.endTime) params.endTime = exchangeState.backtestConfig.endTime;

        const response = await axios.get('https://api.binance.com/api/v3/klines', { params });
        exchangeState.historicalCandles = response.data;
        exchangeState.currentCandleIndex = 0;
        
        if (exchangeState.historicalCandles.length === 0) {
            console.log("[BacktestExchange] No historical data found.");
            return;
        }
        
        exchangeState.isBacktestMode = true;
        console.log(`[BacktestExchange] Backtest STARTED. Loaded ${exchangeState.historicalCandles.length} candles.`);

        // Set initial price to first candle close so we can place grid orders correctly
        exchangeState.price = parseFloat(exchangeState.historicalCandles[0][4]);

        // Initialize Dynamic Balances
        let baseAss = exchangeState.backtestConfig.symbol.replace("USDT", "");
        let quoteAss = "USDT";
        if (exchangeState.backtestConfig.symbol.includes('/')) {
            [baseAss, quoteAss] = exchangeState.backtestConfig.symbol.split('/');
        } else if (exchangeState.backtestConfig.symbol.includes('-')) {
            [baseAss, quoteAss] = exchangeState.backtestConfig.symbol.split('-');
        }
        
        exchangeState.balances = {
             [quoteAss]: { free: 0, locked: 0, total: 0 },
             [baseAss]: { free: 0, locked: 0, total: 0 }
        };

        // [NEW] Grid Bot Initialization
        if (config.bot && config.bot.botType === 'grid') {
            const botConfig = config.bot.config;
            const isAuto = config.bot.setupMode === 'default';

            // Set investment for the mock exchange simulation wallet
            exchangeState.balances[quoteAss].free = parseFloat(botConfig.investment) || 1000;
            exchangeState.balances[quoteAss].total = exchangeState.balances[quoteAss].free;

            
            // Auto Mode: 5% up, 25% down from start price
            const up = isAuto ? exchangeState.price * 1.05 : parseFloat(botConfig.upperPrice);
            const low = isAuto ? exchangeState.price * 0.75 : parseFloat(botConfig.lowerPrice);
            
            const pythonPayload = {
                bot_id: 999999, // Ephemeral Bot ID
                user_id: 1,
                exchange: "mock_backtest",
                pair: exchangeState.backtestConfig.symbol.replace("USDT", "/USDT"),
                api_key: "dummy",
                api_secret: "dummy",
                mode: "paper",
                investment: parseFloat(botConfig.investment) || 1000,
                clean_start: true,
                strategy: {
                    upper_price: up,
                    lower_price: low,
                    grids: parseInt(botConfig.grids || 30),
                    spacing: botConfig.gridType && botConfig.gridType.toLowerCase() === 'geometric' ? 'geometric' : 'arithmetic',
                    order_size_type: botConfig.orderSizeType || 'quote',
                    profit_mode: botConfig.profitMode || 'USDT_ONLY',
                    fiat_profit_style: botConfig.fiatProfitStyle || 'SPLIT',
                    profit_split_ratio: parseFloat(botConfig.profitSplitRatio) || 0.5,
                    trailing_up: botConfig.trailingUp || false,
                    trailing_down: botConfig.trailingDown || false
                }
            };

            // Call Python engine
            try {
                // Ensure any previous ephemeral bot is forcefully stopped first
                await axios.delete('http://localhost:8000/bot/999999?liquidate=true').catch(() => {});
                
                // Now start the fresh one with the new investment setup
                await axios.post('http://localhost:8000/start', pythonPayload);
                console.log("[BacktestExchange] Spawned Python GridBot for backtest.");
            } catch (err) {
                console.error("[BacktestExchange] Failed to spawn Python GridBot:", err.response?.data || err.message);
            }
        }

        // Broadcast reset to clear frontend charts
        broadcastUpdate('clear_chart', true);
        broadcastUpdate('orders', exchangeState.openOrders);

        const runTick = () => {
            if (!exchangeState.isBacktestMode || exchangeState.currentCandleIndex >= exchangeState.historicalCandles.length) {
                stopAutoMovement();
                console.log("[BacktestExchange] Backtest Ended (Reached end of data).");
                return;
            }

            const candle = exchangeState.historicalCandles[exchangeState.currentCandleIndex];
            // Candle format: [ openTime, open, high, low, close, volume, ... ]
            const hPrice = parseFloat(candle[2]);
            const lPrice = parseFloat(candle[3]);
            const cPrice = parseFloat(candle[4]); 
            
            exchangeState.price = cPrice;
            
            // Match & Broadcast
            matchOrders(hPrice, lPrice);
            broadcastUpdate('price', exchangeState.price);

            // Broadcast candle update for frontend chart
            broadcastUpdate('candle', {
                time: Math.floor(candle[0] / 1000), // convert to seconds for lightweight-charts
                open: parseFloat(candle[1]),
                high: parseFloat(candle[2]),
                low: parseFloat(candle[3]),
                close: parseFloat(candle[4]),
                volume: parseFloat(candle[5])
            });

            exchangeState.currentCandleIndex++;
            autoInterval = setTimeout(runTick, exchangeState.backtestConfig.playSpeed);
        };

        autoInterval = setTimeout(runTick, exchangeState.backtestConfig.playSpeed);
        
    } catch (e) {
        console.error("[BacktestExchange] Error fetching backtest data:", e.message);
    }
};

const stopAutoMovement = () => {
    if (autoInterval) {
        clearTimeout(autoInterval);
        clearInterval(autoInterval);
    }
    autoInterval = null;
    exchangeState.isBacktestMode = false;
    exchangeState.isPaused = false;
    
    // Stop Python Engine
    axios.delete('http://localhost:8000/bot/999999?liquidate=true').catch(e => console.error("GridBot Stop Error:", e.message));
    // Clear ephemeral orders cleanly from node side as well
    exchangeState.openOrders = [];
    exchangeState.orders = [];
    exchangeState.trades = [];

    // Reset balances to 0 when backtest concludes
    exchangeState.balances = {
        'USDT': { free: 0.0, locked: 0.0, total: 0.0 },
        'BTC': { free: 0.0, locked: 0.0, total: 0.0 }
    };
    broadcastUpdate('balance', exchangeState.balances);

    console.log("[BacktestExchange] Backtest STOPPED");
    broadcastUpdate('status', { isAutoMoving: false, isPaused: false });
};

const pauseAutoMovement = () => {
    if (autoInterval) {
        clearTimeout(autoInterval);
        clearInterval(autoInterval);
    }
    autoInterval = null;
    exchangeState.isPaused = true;
    console.log("[BacktestExchange] Backtest PAUSED");
    broadcastUpdate('status', { isAutoMoving: true, isPaused: true });
};

const resumeAutoMovement = () => {
    if (!exchangeState.isBacktestMode || !exchangeState.historicalCandles.length) return;
    
    exchangeState.isPaused = false;
    console.log("[BacktestExchange] Backtest RESUMED");
    broadcastUpdate('status', { isAutoMoving: true, isPaused: false });

    // Re-bind runTick from the outer scope or recreate the logic
    // We can just call a global tick function:
    const runTick = () => {
        if (!exchangeState.isBacktestMode || exchangeState.isPaused || exchangeState.currentCandleIndex >= exchangeState.historicalCandles.length) {
            if (!exchangeState.isPaused) stopAutoMovement();
            return;
        }

        const candle = exchangeState.historicalCandles[exchangeState.currentCandleIndex];
        const hPrice = parseFloat(candle[2]);
        const lPrice = parseFloat(candle[3]);
        const newPrice = parseFloat(candle[4]);
        
        exchangeState.price = newPrice;
        matchOrders(hPrice, lPrice);
        broadcastUpdate('price', exchangeState.price);

        broadcastUpdate('candle', {
            time: Math.floor(candle[0] / 1000),
            open: parseFloat(candle[1]),
            high: parseFloat(candle[2]),
            low: parseFloat(candle[3]),
            close: parseFloat(candle[4]),
            volume: parseFloat(candle[5])
        });

        exchangeState.currentCandleIndex++;
        autoInterval = setTimeout(runTick, exchangeState.backtestConfig.playSpeed);
    };

    autoInterval = setTimeout(runTick, exchangeState.backtestConfig.playSpeed);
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
    stopAutoMovement();
    exchangeState = {
        price: 100.00,
        balances: {
            'USDT': { free: 100000.0, locked: 0.0, total: 100000.0 },
            'BTC': { free: 100.0, locked: 0.0, total: 100.0 },
            'ETH': { free: 1000.0, locked: 0.0, total: 1000.0 },
            'MOCK': { free: 10000.0, locked: 0.0, total: 10000.0 }
        },
        orders: [],
        trades: [],
        openOrders: [],
        isBacktestMode: false,
        isPaused: false,
        backtestConfig: exchangeState.backtestConfig,
        historicalCandles: [],
        currentCandleIndex: 0
    };
    broadcastUpdate('orders', []);
    res.json({ message: "Exchange state reset" });
});

// Auto Control
router.post('/control/toggle', async (req, res) => {
    const { enabled, pause, resume, symbol, interval, startTime, endTime, playSpeed, bot } = req.body;
    
    if (pause) {
        pauseAutoMovement();
        return res.json({ message: "Backtest PAUSED", isPaused: true });
    }
    
    if (resume) {
        resumeAutoMovement();
        return res.json({ message: "Backtest RESUMED", isPaused: false });
    }

    if (enabled) {
        await startAutoMovement({ symbol, interval, startTime, endTime, playSpeed, bot });
    } else {
        stopAutoMovement();
    }
    res.json({
        message: `Backtest ${enabled ? 'STARTED' : 'STOPPED'}`,
        isBacktestMode: exchangeState.isBacktestMode,
        isPaused: exchangeState.isPaused,
        backtestConfig: exchangeState.backtestConfig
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
        } else if (order.symbol.endsWith('USDT')) {
            baseAsset = order.symbol.replace('USDT', '');
            quoteAsset = 'USDT';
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
    
    // Broadcast explicit updated balances
    broadcastUpdate('balance', exchangeState.balances);

    // [FIX] Broadcast the execution report (filled order) immediately
    broadcastUpdate('executionReport', order);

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

function matchOrders(highPrice = null, lowPrice = null) {
    // Check all open limits
    const currentPrice = exchangeState.price;
    const h = highPrice || currentPrice;
    const l = lowPrice || currentPrice;

    let Matched = false;

    // We process a copy to allow splice
    // [Debug] Log Open Orders count before match
    // console.log(`[MockExchange] Matching orders... Open: ${exchangeState.openOrders.length}`);

    [...exchangeState.openOrders].forEach(order => {
        if (order.type !== 'LIMIT') return;

        let shouldFill = false;
        // A buy order fills if the market dips AT or BELOW the limit price
        if (order.side === 'BUY' && l <= parseFloat(order.price)) {
            shouldFill = true;
        } 
        // A sell order fills if the market jumps AT or ABOVE the limit price
        else if (order.side === 'SELL' && h >= parseFloat(order.price)) {
            shouldFill = true;
        }

        if (shouldFill) {
            console.log(`[MockExchange] Matched Order ${order.orderId || order.id} (${order.side} @ ${order.price}) vs High/Low ${h}/${l}`);
            fillOrder(order);
            // Remove from open
            const idx = exchangeState.openOrders.indexOf(order);
            if (idx > -1) {
                exchangeState.openOrders.splice(idx, 1);
                Matched = true;
            } else {
                console.error(`[MockExchange] CRITICAL: Order ${order.orderId} not found in openOrders during splice!`);
            }

            // [NEW] Trigger grid flip removed because we use real gridbot directly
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
