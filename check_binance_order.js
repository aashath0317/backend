const ccxt = require('ccxt');

async function testSpotBuy() {
    const exchange = new ccxt.pro.binance({
        apiKey: 'HtuinRujD3LSOosdlS1ymeIaRSjB7rvSZFHXinfmfben7EfyD05CCQoa3x9kL0ua',
        secret: 'hU7kLPfKcxF5HVpia7nIyNgMeZPQUw0RqyODEFq1pbU8zB6JGR5AL7N3wWlTjiIa',
        enableRateLimit: true,
        options: {
            defaultType: 'spot', // Crucial: Target the Spot market
        }
    });

    exchange.enableDemoTrading(true);

    try {
        console.log("Connecting to Binance Spot Demo...");

        // 1. Check Balance First
        const balance = await exchange.fetchBalance();
        const usdtBalance = balance.USDT ? balance.USDT.free : 0;
        console.log(`Current Free USDT Balance: ${usdtBalance}`);

        if (usdtBalance < 10) {
            console.log("⚠️ Warning: Your USDT balance might be too low.");
            console.log("Please transfer test USDT to your Spot wallet in the Binance Mock Trading UI.");
        }

        // 2. Place the Market Buy Order
        const symbol = 'BTC/USDT';
        const amountOfBtcToBuy = 0.001;

        console.log(`\n🚀 Attempting to Market Buy ${amountOfBtcToBuy} ${symbol}...`);

        // createMarketBuyOrder(symbol, amount)
        const order = await exchange.createMarketBuyOrder(symbol, amountOfBtcToBuy);

        console.log("✅ Spot Buy Order Executed Successfully!");
        console.log(`Order ID: ${order.id}`);
        console.log(`Filled Average Price: ${order.average || order.price}`);
        console.log(`Total Cost: ${order.cost} USDT`);

    } catch (error) {
        console.error("❌ Spot Buy Failed:");
        console.error(error.message);
    } finally {
        await exchange.close();
    }
}

testSpotBuy();