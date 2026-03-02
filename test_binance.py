import asyncio
import ccxt.async_support as ccxt


async def test_binance():
    api_key = "HtuinRujD3LSOosdlS1ymeIaRSjB7rvSZFHXinfmfben7EfyD05CCQoa3x9kL0ua"
    secret = "hU7kLPfKcxF5HVpia7nIyNgMeZPQUw0RqyODEFq1pbU8zB6JGR5AL7N3wWlTjiIa"

    # Test Futures
    try:
        print("\n--- Testing Futures ---")
        exchange_future = ccxt.binance(
            {
                "apiKey": api_key,
                "secret": secret,
                "enableRateLimit": True,
                "options": {
                    "defaultType": "future",
                    # 'fetchCurrencies': False
                },
            }
        )
        exchange_future.enable_demo_trading(True)
        # Force load markets first to see where it fails
        print("Loading markets...")
        await exchange_future.load_markets()
        print("Fetching balance...")
        bal = await exchange_future.fetch_balance()
        print("Futures USDT Free:", bal.get("USDT", {}).get("free", 0))
    except Exception as e:
        print("Futures Error:", e)
    finally:
        await exchange_future.close()

    # Test Spot
    try:
        print("\n--- Testing Spot ---")
        exchange_spot = ccxt.binance(
            {
                "apiKey": api_key,
                "secret": secret,
                "enableRateLimit": True,
                "options": {
                    "defaultType": "spot",
                    # 'fetchCurrencies': False
                },
            }
        )
        exchange_spot.enable_demo_trading(True)
        # Force load markets first to see where it fails
        print("Loading markets...")
        await exchange_spot.load_markets()
        print("Fetching balance...")
        bal = await exchange_spot.fetch_balance()
        print("Spot USDT Free:", bal.get("USDT", {}).get("free", 0))
    except Exception as e:
        print("Spot Error:", e)
    finally:
        await exchange_spot.close()


if __name__ == "__main__":
    asyncio.run(test_binance())
