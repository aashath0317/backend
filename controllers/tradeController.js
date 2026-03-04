const pool = require('../db');
const { decrypt } = require('../utils/encryption');
const { getAuthenticatedExchange } = require('../utils/exchangeCache');
const ccxt = require('ccxt');

/**
 * Helper to retrieve an authenticated CCXT exchange instance for a given user and exchange name.
 */
const getUserExchangeInstance = async (userId, exchangeName) => {
    // We allow matching by exact name (e.g., 'binance' or 'binance_paper')
    const exRes = await pool.query(
        'SELECT * FROM user_exchanges WHERE user_id = $1 AND exchange_name ILIKE $2 LIMIT 1',
        [userId, exchangeName]
    );

    if (exRes.rows.length === 0) {
        throw new Error(`Exchange connected keys not found for ${exchangeName}`);
    }

    const exData = exRes.rows[0];
    const apiKey = decrypt(exData.api_key);
    const apiSecret = decrypt(exData.api_secret);
    const passphrase = exData.passphrase ? decrypt(exData.passphrase) : null;
    const exchangeId = exchangeName.replace('_paper', '').toLowerCase();
    const isPaper = exchangeName.toLowerCase().includes('_paper');

    const exchange = getAuthenticatedExchange({
        exchangeId,
        userId: userId,
        apiKey,
        apiSecret,
        password: passphrase,
        sandbox: isPaper
    });

    return { exchange, isPaper };
};

// 1. Get Available Balance
const getTradeBalance = async (req, res) => {
    try {
        const { exchange, quote, base } = req.query;
        if (!exchange) return res.status(400).json({ message: "Exchange name is required" });

        const { exchange: ex } = await getUserExchangeInstance(req.user.id, exchange);

        // Fetch balance
        const balance = await ex.fetchBalance();

        let quoteBalance = 0;
        let baseBalance = 0;

        if (quote && balance[quote]) {
            quoteBalance = balance[quote].free || 0;
        }
        if (base && balance[base]) {
            baseBalance = balance[base].free || 0;
        }

        res.json({
            quote: quoteBalance,
            base: baseBalance,
            raw: balance // Optional: send raw balance if needed later
        });

    } catch (error) {
        console.error("Error fetching trade balance:", error.message);
        res.status(500).json({ message: "Failed to fetch balance: " + error.message });
    }
};

// 2. Place Order
const placeOrder = async (req, res) => {
    try {
        const { exchange, symbol, type, side, amount, price, marketType, params = {} } = req.body;

        if (!exchange || !symbol || !type || !side || !amount) {
            return res.status(400).json({ message: "Missing required order parameters" });
        }

        const { exchange: ex } = await getUserExchangeInstance(req.user.id, exchange);

        // Tell ccxt whether to use the spot or futures market
        const defaultType = marketType === 'Future' ? 'swap' : 'spot';
        ex.options['defaultType'] = defaultType;

        // Standardize ccxt format (limit vs market, buy vs sell)
        const parsedAmount = parseFloat(amount);
        const parsedPrice = type.toLowerCase() === 'limit' ? parseFloat(price) : undefined;

        console.log(`Placing order on ${exchange}: ${side} ${parsedAmount} ${symbol} @ ${type} ${parsedPrice || 'Market'}`);

        // For OKX swaps (and some other exchanges), posSide is often required in hedge mode
        // CCXT handles 'posSide' via params. We'll default to 'long' for buy and 'short' for sell if trading futures.
        if (marketType === 'Future') {
            params.posSide = side.toLowerCase() === 'buy' ? 'long' : 'short';
        }

        const order = await ex.createOrder(
            symbol,
            type.toLowerCase(), // 'limit' or 'market'
            side.toLowerCase(), // 'buy' or 'sell'
            parsedAmount,
            parsedPrice,
            params
        );

        res.json({ message: "Order placed successfully", order });

    } catch (error) {
        console.error("Error placing order:", error.message);
        res.status(500).json({ message: "Failed to place order: " + error.message });
    }
};

// 3. Get Open Orders
const getOpenOrders = async (req, res) => {
    try {
        const { exchange, symbol, marketType } = req.query;
        if (!exchange) return res.status(400).json({ message: "Exchange name is required" });

        const { exchange: ex } = await getUserExchangeInstance(req.user.id, exchange);

        if (marketType) {
            ex.options['defaultType'] = marketType === 'Future' ? 'swap' : 'spot';
        }

        let orders = [];
        if (ex.has['fetchOpenOrders']) {
            // Fetch all open orders without symbol filtering to bypass exchange-specific quirks (like OKX testnet)
            // We can filter on the frontend if needed, but fetching all is generally safer for a unified 'Open Orders' view.
            orders = await ex.fetchOpenOrders();
        } else {
            console.warn(`Exchange ${exchange} does not support fetchOpenOrders`);
        }

        res.json(orders);
    } catch (error) {
        console.error("Error fetching open orders:", error.message);
        res.status(500).json({ message: "Failed to fetch open orders: " + error.message });
    }
};

// 4. Cancel Order
const cancelOrder = async (req, res) => {
    try {
        const { id } = req.params;
        const { exchange, symbol, marketType } = req.body;

        if (!exchange || !symbol) {
            return res.status(400).json({ message: "Exchange and symbol are required to cancel order" });
        }

        const { exchange: ex } = await getUserExchangeInstance(req.user.id, exchange);

        if (marketType) {
            ex.options['defaultType'] = marketType === 'Future' ? 'swap' : 'spot';
        }

        const result = await ex.cancelOrder(id, symbol);

        res.json({ message: "Order cancelled successfully", result });
    } catch (error) {
        console.error("Error cancelling order:", error.message);
        res.status(500).json({ message: "Failed to cancel order: " + error.message });
    }
};

// 5. Get Trade History
const getTradeHistory = async (req, res) => {
    try {
        const { exchange, symbol, limit = 50, marketType } = req.query;
        if (!exchange) return res.status(400).json({ message: "Exchange name is required" });

        const { exchange: ex } = await getUserExchangeInstance(req.user.id, exchange);

        if (marketType) {
            ex.options['defaultType'] = marketType === 'Future' ? 'swap' : 'spot';
        }

        let trades = [];
        if (ex.has['fetchMyTrades']) {
            // Note: Use undefined to fetch across all pairs to bypass quirks (like okx testnet requiring specific instrument id)
            // Can be filtered on frontend if needed
            trades = await ex.fetchMyTrades(undefined, undefined, limit);
        } else {
            console.warn(`Exchange ${exchange} does not support fetchMyTrades`);
        }

        // Sort descending by timestamp (newest first)
        trades.sort((a, b) => b.timestamp - a.timestamp);

        res.json(trades);
    } catch (error) {
        console.error("Error fetching trade history:", error.message);
        res.status(500).json({ message: "Failed to fetch trade history: " + error.message });
    }
};

// 6. Get Positions (For Futures/Margin)
const getPositions = async (req, res) => {
    try {
        const { exchange, symbol, marketType } = req.query;
        if (!exchange) return res.status(400).json({ message: "Exchange name is required" });

        const { exchange: ex } = await getUserExchangeInstance(req.user.id, exchange);

        if (marketType) {
            ex.options['defaultType'] = marketType === 'Future' ? 'swap' : 'spot';
        }

        let positions = [];
        if (ex.has['fetchPositions']) {
            // It's often safer to fetch all positions and filter on the frontend to avoid CCXT single-symbol mapping quirks
            positions = await ex.fetchPositions(undefined, { marginMode: 'cross' }); // OKX swap cross margin mode often requires this, or hedge mode.  Fallback is safely fetch all.

            // Only OKX swaps specifically: If we get an error about "Instrument ID does not match", we can try fetching all.
            // CCXT handles the generic fetchPositions() by fetching all active.

            // Filter out empty/closed positions since some exchanges return them with 0 size
            positions = positions.filter(p => {
                const size = parseFloat(p.contracts || p.info?.size || p.info?.pos || 0);
                const notional = parseFloat(p.notional || 0);
                // CCXT often adds an 'id' or marks it 'open' if it's genuinely an open position
                return size > 0 || size < 0 || notional > 0 || notional < 0 || (p.contracts !== undefined && p.contracts !== 0);
            });
        }

        res.json(positions);
    } catch (error) {
        console.error("Error fetching positions:", error.message);
        res.status(500).json({ message: "Failed to fetch positions: " + error.message });
    }
};

module.exports = {
    getTradeBalance,
    placeOrder,
    getOpenOrders,
    cancelOrder,
    getTradeHistory,
    getPositions
};
