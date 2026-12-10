import { loadConfig } from '../config.js';
import { GraphqlClient } from '../shopify/graphqlClient.js';
import { TokenProvider } from '../shopify/tokenProvider.js';

async function main() {
  const config = loadConfig();
  const provider = new TokenProvider(
    config.shopifyShop,
    config.shopifyClientId,
    config.shopifyClientSecret,
  );
  const client = new GraphqlClient(provider, config.shopifyShop);
  const data = await client.query<{ shop: { name: string; currencyCode: string } }>(
    '{ shop { name currencyCode } }',
  );
  console.log(`Shop: ${data.shop.name} (currency: ${data.shop.currencyCode})`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
