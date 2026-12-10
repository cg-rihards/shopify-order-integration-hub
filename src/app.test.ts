import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig } from './config.js';
import { createContainer } from './container.js';
import { createApp } from './server.js';
import { REDACTED_PAYLOAD } from './webhooks/types.js';

function makeContainer() {
  const base = loadConfig();
  return createContainer({
    ...base,
    port: 0,
    erpBaseUrl: '',
    shopifyShop: '',
    shopifyClientId: '',
    shopifyClientSecret: 'test-secret',
  });
}

test('HmacVerifier validates Shopify SHA-256 signatures', () => {
  const container = makeContainer();
  const body = JSON.stringify({ id: 123 });
  const sig = container.hmacVerifier.sign(body);

  assert.equal(container.hmacVerifier.isValid(body, sig), true);
  assert.equal(container.hmacVerifier.isValid(body, 'invalid-sig'), false);
  assert.equal(container.hmacVerifier.isValid('', sig), false);
});

test('WebhookInbox deduplicates, processes orders/create, and supports GDPR redaction', async () => {
  const container = makeContainer();
  const payload = JSON.stringify({
    id: 424242,
    name: '#4242',
    currency: 'EUR',
    customer: { id: 999 },
    line_items: [{ sku: 'ABC-1', quantity: 2 }],
  });

  const first = await container.inbox.receive('wh-1', 'orders/create', payload);
  const dup = await container.inbox.receive('wh-1', 'orders/create', payload);
  assert.equal(first.isNew, true);
  assert.equal(dup.isNew, false);

  await new Promise((r) => setTimeout(r, 25));

  const erpOrder = container.erpClient.findOrderByShopifyId(424242);
  assert.ok(erpOrder?.erpOrderNumber.startsWith('ERP-'));
  const metafield = container.metafieldWriter.getWrittenForOrder(424242);
  assert.equal(metafield?.erpOrderNumber, erpOrder?.erpOrderNumber);

  // Trigger customers/redact
  const redactPayload = JSON.stringify({
    customer: { id: 999 },
    orders_to_redact: [424242],
  });
  await container.inbox.receive('wh-2', 'customers/redact', redactPayload);
  await new Promise((r) => setTimeout(r, 25));

  const entries = container.inbox.listEntries();
  assert.equal(entries[0].payload, REDACTED_PAYLOAD);
  assert.equal(entries[1].payload, REDACTED_PAYLOAD);
});

test('Inventory sync, bulk import, and reconciliation (P1-B) work end-to-end with 2026-10 semantics', async () => {
  const container = makeContainer();

  // Check initial drift: ABC-1 ERP=42 vs Shopify=40
  const initialRec = await container.reconciliation.reconcileInventory({ autoFix: false });
  assert.equal(initialRec.driftedCount, 2); // ABC-1 (42 vs 40) and PRO-2026 (8 vs 12)

  // Auto-fix drift via 2026-10 inventorySetQuantities + changeFromQuantity CAS
  const fixedRec = await container.reconciliation.reconcileInventory({ autoFix: true });
  assert.equal(fixedRec.fixedCount, 2);
  assert.ok(fixedRec.syncReport);

  // Echo suppression: Shopify webhook with the synced value must be suppressed
  const echoResult = container.shopifyInventory.applyWebhookLevelUpdate(
    500001,
    1000001,
    42,
  );
  assert.equal(echoResult.status, 'suppressed_echo');

  // Bulk import orders & reconcile orders with autoHeal
  const bulkJob = await container.bulkImport.startBulkImport('orders');
  assert.equal(bulkJob.status, 'COMPLETED');
  assert.equal(bulkJob.importedCount, 2);

  const polled = await container.bulkImport.pollBulkOperation(bulkJob.operationId);
  assert.equal(polled.operationId, bulkJob.operationId);

  const orderRec = await container.reconciliation.reconcileOrders({ autoHeal: true });
  assert.equal(orderRec.healedCount, 2);
});

test('Express HTTP routes respond properly for webhooks and P1-B endpoints', async () => {
  const container = makeContainer();
  const app = createApp(container);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));

  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as { apiVersion: string };
    assert.equal(healthJson.apiVersion, '2026-10');

    // Unsigned webhook -> 401
    const unauth = await fetch(`${baseUrl}/webhooks/shopify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 1 }),
    });
    assert.equal(unauth.status, 401);

    // Signed webhook -> 202 then 200 on duplicate
    const body = JSON.stringify({
      id: 777111,
      name: '#7771',
      currency: 'EUR',
      line_items: [{ sku: 'XYZ-9', quantity: 1 }],
    });
    const sig = container.hmacVerifier.sign(body);
    const headers = {
      'Content-Type': 'application/json',
      'X-Shopify-Topic': 'orders/create',
      'X-Shopify-Webhook-Id': 'wh-http-1',
      'X-Shopify-Hmac-Sha256': sig,
    };

    const accepted = await fetch(`${baseUrl}/webhooks/shopify`, {
      method: 'POST',
      headers,
      body,
    });
    assert.equal(accepted.status, 202);

    const dup = await fetch(`${baseUrl}/webhooks/shopify`, {
      method: 'POST',
      headers,
      body,
    });
    assert.equal(dup.status, 200);

    const syncRes = await fetch(`${baseUrl}/api/inventory/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'http-sync-1' },
      body: JSON.stringify({}),
    });
    assert.equal(syncRes.status, 201);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
