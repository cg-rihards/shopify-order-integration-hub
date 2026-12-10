import { loadConfig } from '../config.js';
import { TokenProvider } from '../shopify/tokenProvider.js';

async function main() {
  const config = loadConfig();
  const provider = new TokenProvider(
    config.shopifyShop,
    config.shopifyClientId,
    config.shopifyClientSecret,
  );
  const token = await provider.getToken();
  console.log(`Token retrieved (shortened to 12 chars): ${token.slice(0, 12)}...`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
