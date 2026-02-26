
const ccxt = require('ccxt');

async function testBybitDemo() {
    // Initialize the CCXT Pro Bybit instance
    const exchange = new ccxt.pro.bybit({
        apiKey: 'OvMT3Xlhba32TyHzCL', // Replace with your key
        secret: '8WQyottq94fG5V36PJqgTn2pU3NK2eAquDEG', // Replace with your secret
        enableRateLimit: true,
    });

    // CRITICAL: Use enableDemoTrading for Bybit's Demo environment
    // Do NOT use setSandboxMode(true)
    exchange.enableDemoTrading(true);

    try { // <-- Fixed: Changed 'try:' to 'try {'
        console.log("Connecting to Bybit Demo Trading...");

        // 1. Test REST Connection (Safe, read-only)
        const balance = await exchange.fetchBalance();
        console.log("✅ REST Connection Successful!");
        const usdtBalance = balance.USDT ? balance.USDT.free : 0;
        console.log(`Free USDT Balance: ${usdtBalance}`);

        // 2. Test CCXT Pro WebSocket Connection
        console.log("\nTesting WebSocket connection (watching order book)...");
        const orderbook = await exchange.watchOrderBook('BTC/USDT');
        console.log("✅ WebSocket Connection Successful!");
        console.log(`Current BTC/USDT Best Bid: ${orderbook.bids[0][0]}`);

    } catch (error) {
        console.error("❌ Connection Failed. Check your keys or IP restrictions.");
        console.error(error.message);
    } finally {
        await exchange.close();
    }
}

testBybitDemo();