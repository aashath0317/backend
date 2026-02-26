const ccxt = require('ccxt');

async function testBybitPaper() {
    console.log("=== Testing Bybit Testnet Connection ===");
    console.log("⚠️ Make sure you generated these keys at testnet.bybit.com\n");

    // Replace these with your actual testnet keys
    const apiKey = 'OvMT3Xlhba32TyHzCL';
    const secret = '8WQyottq94fG5V36PJqgTn2pU3NK2eAquDEG';



    try {
        const exchange = new ccxt.bybit({
            apiKey: apiKey,
            secret: secret,
            enableRateLimit: true,
        });

        // CRITICAL FOR PAPER TRADING
        exchange.setSandboxMode(true);

        console.log("Connecting to Bybit Testnet...");

        // Fetch balance to verify credentials
        const balance = await exchange.fetchBalance();

        console.log("✅ Connection Successful!");
        console.log("\n--- Available Balances ---");

        // Print out balances that are greater than 0
        let hasBalance = false;
        for (const [coin, amount] of Object.entries(balance.total)) {
            if (amount > 0) {
                console.log(`${coin}: ${amount}`);
                hasBalance = true;
            }
        }

        if (!hasBalance) {
            console.log("Account is empty (0 balance).");
        }

    } catch (error) {
        console.error("❌ Connection Failed!");
        console.error("Error Message:", error.message);

        if (error.message.includes('10003') || error.message.includes('API key is invalid')) {
            console.log("\n💡 FIX:");
            console.log("This means your API key was rejected by testnet.bybit.com.");
            console.log("1. Go to https://testnet.bybit.com/");
            console.log("2. Create a new API key with Read-Write permissions");
            console.log("3. Ensure the key has permissions for 'Spot' and 'Contract' (or Unified Trading)");
        }
    }
}

testBybitPaper();
