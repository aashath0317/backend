const ccxt = require('ccxt');

async function runBothMarkets() {
    // You can use the exact same keys for both!
    const demoKeys = {
        apiKey: 'HtuinRujD3LSOosdlS1ymeIaRSjB7rvSZFHXinfmfben7EfyD05CCQoa3x9kL0ua',
        secret: 'hU7kLPfKcxF5HVpia7nIyNgMeZPQUw0RqyODEFq1pbU8zB6JGR5AL7N3wWlTjiIa',
        enableRateLimit: true,
    };

    // 1. Initialize the Spot instance
    const spotExchange = new ccxt.pro.binance({
        ...demoKeys,
        options: { defaultType: 'spot' }
    });
    spotExchange.enableDemoTrading(true);

    // 2. Initialize the Futures instance
    const futuresExchange = new ccxt.pro.binance({
        ...demoKeys,
        options: { defaultType: 'future' }
    });
    futuresExchange.enableDemoTrading(true);

    try {
        console.log("Connecting to both markets...");

        // Fetch balances from both simultaneously
        const [spotBalance, futuresBalance] = await Promise.all([
            spotExchange.fetchBalance(),
            futuresExchange.fetchBalance()
        ]);

        console.log(`Spot USDT: ${spotBalance.USDT ? spotBalance.USDT.free : 0}`);
        console.log(`Futures USDT: ${futuresBalance.USDT ? futuresBalance.USDT.free : 0}`);

    } catch (error) {
        console.error("❌ Error:", error.message);
    } finally {
        // Always close both WebSocket connections when done
        await spotExchange.close();
        await futuresExchange.close();
    }
}

runBothMarkets();