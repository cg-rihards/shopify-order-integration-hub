import crypto from 'node:crypto';
import { loadConfig } from '../config.js';
import { HmacVerifier } from '../shopify/hmacVerifier.js';

async function main() {
  const config = loadConfig();
  const args = process.argv.slice(2);
  const topic = args.find((a) => !a.startsWith('--')) || 'orders/create';
  const fail = args.includes('--fail');
  const orderIdArg = args.find((a) => a.startsWith('--order-id='));
  const urlArg = args.find((a) => a.startsWith('--url='));

  const orderId = orderIdArg
    ? Number(orderIdArg.split('=')[1])
    : Math.floor(1_000_000 + Math.random() * 8_999_999);
  const url = urlArg
    ? urlArg.split('=')[1]
    : `http://127.0.0.1:${config.port}/webhooks/shopify`;

  const body = JSON.stringify({
    id: orderId,
    name: fail ? '#FAIL' : `#${Math.floor(1000 + Math.random() * 8999)}`,
    currency: 'EUR',
    line_items: [{ sku: 'ABC-1', quantity: 2 }],
  });

  const webhookId = crypto.randomBytes(16).toString('hex');
  const verifier = new HmacVerifier(config.shopifyClientSecret);
  const signature = verifier.sign(body);

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Topic': topic,
      'X-Shopify-Webhook-Id': webhookId,
      'X-Shopify-Hmac-Sha256': signature,
    },
    body,
  });

  console.log(`webhook_id: ${webhookId}`);
  console.log(`status: ${response.status}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
