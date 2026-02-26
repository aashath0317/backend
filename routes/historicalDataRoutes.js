const express = require('express');
const axios = require('axios');
const router = express.Router();

/**
 * @desc Get historical candlestick data from Binance API
 * @route GET /api/historical
 * @access Public
 * @query_params symbol, interval, startTime, endTime
 */
router.get('/', async (req, res) => {
    try {
        const { symbol, interval = '1h', startTime, endTime, mode } = req.query;

        if (!symbol) {
            return res.status(400).json({ error: 'Symbol is required' });
        }

        // If mode is tick, we force a 1m interval to get maximum granularity for simulation
        const fetchInterval = mode === 'tick' ? '1m' : interval;

        const params = {
            symbol: symbol.toUpperCase(),
            interval: fetchInterval
        };

        if (startTime) params.startTime = startTime;
        if (endTime) params.endTime = endTime;

        // Binance default limit is 500, max 1000
        params.limit = req.query.limit ? parseInt(req.query.limit) : 1000;

        console.log(`[HistoricalData] Fetching ${params.limit} klines for ${params.symbol} at ${params.interval}...`);

        const response = await axios.get('https://api.binance.com/api/v3/klines', { params });

        console.log(`[HistoricalData] Success! Fetched ${response.data.length} klines for ${params.symbol}.`);

        return res.json({ data: response.data, fetchInterval, originalInterval: interval, mode });
    } catch (error) {
        console.error(`[HistoricalData] Error fetching from Binance:`, error.message);
        return res.status(500).json({ error: 'Failed to fetch historical data' });
    }
});

module.exports = router;
