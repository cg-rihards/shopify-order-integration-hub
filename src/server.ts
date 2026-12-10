import crypto from 'node:crypto';
import express, { NextFunction, Request, Response } from 'express';
import { BulkImportResource } from './bulk/bulkImportService.js';
import { AppContainer, createContainer } from './container.js';

interface RawBodyRequest extends Request {
  rawBody?: Buffer;
}

export function createApp(container: AppContainer = createContainer()) {
  const app = express();

  app.use(
    express.json({
      limit: '5mb',
      verify: (req, _res, buf) => {
        (req as RawBodyRequest).rawBody = buf;
      },
    }),
  );

  // Raw fallback for non-JSON payloads sent to /webhooks/shopify
  app.use('/webhooks/shopify', (req: RawBodyRequest, res: Response, next: NextFunction) => {
    if (req.rawBody !== undefined) {
      next();
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      req.rawBody = Buffer.concat(chunks);
      next();
    });
    req.on('error', (err) => res.status(400).json({ error: err.message }));
  });

  app.get('/', (_req: Request, res: Response) => {
    res.json({
      service: 'Order & Inventory Integration Hub',
      shopifyApiVersion: container.config.shopifyApiVersion,
      shopifyConfigured: container.graphqlClient.isConfigured(),
      erpMode: container.config.erpBaseUrl ? 'remote' : 'local_stub',
      endpoints: {
        health: 'GET /health',
        webhookReceiver: 'POST /webhooks/shopify',
        webhookInbox: 'GET /webhooks/inbox',
        webhookSimulate: 'POST /webhooks/simulate',
        inventorySnapshot: 'GET /api/inventory',
        inventorySync: 'POST /api/inventory/sync',
        bulkImportStart: 'POST /api/bulk-import',
        bulkImportList: 'GET /api/bulk-import',
        bulkImportStatus: 'GET /api/bulk-import/:id',
        reconcileOrders: 'POST /api/reconcile/orders',
        reconcileInventory: 'POST /api/reconcile/inventory',
        reconcileReports: 'GET /api/reconcile/reports',
      },
    });
  });

  app.get('/health', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      apiVersion: container.config.shopifyApiVersion,
    });
  });

  // --- M2 & P1-A: Shopify Webhook Receiver ---
  app.post('/webhooks/shopify', async (req: RawBodyRequest, res: Response, next: NextFunction) => {
    try {
      const rawBody = req.rawBody ?? Buffer.alloc(0);
      const hmacHeader = req.header('X-Shopify-Hmac-Sha256');

      if (!container.hmacVerifier.isValid(rawBody, hmacHeader)) {
        res.status(401).end();
        return;
      }

      const webhookId = req.header('X-Shopify-Webhook-Id') ?? '';
      const topic = req.header('X-Shopify-Topic') ?? '';

      if (!webhookId || !topic) {
        res.status(400).end();
        return;
      }

      const { isNew } = await container.inbox.receive(
        webhookId,
        topic,
        rawBody.toString('utf8'),
      );

      if (!isNew) {
        res.status(200).end();
        return;
      }

      res.status(202).end();
    } catch (err) {
      next(err);
    }
  });

  app.get('/webhooks/inbox', (_req: Request, res: Response) => {
    res.json({
      entries: container.inbox.listEntries(),
      failed: container.inbox.listFailed(),
      writtenMetafields: container.metafieldWriter.listWritten(),
    });
  });

  app.post('/webhooks/simulate', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const topic = typeof req.body?.topic === 'string' ? req.body.topic : 'orders/create';
      const fail = Boolean(req.body?.fail);
      const orderId =
        req.body?.orderId !== undefined
          ? Number(req.body.orderId)
          : Math.floor(1_000_000 + Math.random() * 8_999_999);

      const payloadObj =
        topic === 'orders/create'
          ? {
              id: orderId,
              name: fail ? '#FAIL' : `#${Math.floor(1000 + Math.random() * 8999)}`,
              currency: 'EUR',
              line_items: [{ sku: 'ABC-1', quantity: 2 }],
            }
          : req.body?.payload ?? { id: orderId };

      const raw = JSON.stringify(payloadObj);
      const webhookId = crypto.randomBytes(16).toString('hex');
      const { isNew, entry } = await container.inbox.receive(webhookId, topic, raw);

      res.status(isNew ? 202 : 200).json({
        webhookId,
        topic,
        entryId: entry.id,
        status: isNew ? 'accepted' : 'duplicate',
      });
    } catch (err) {
      next(err);
    }
  });

  // --- P1-B: Inventory Sync ---
  app.get('/api/inventory', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const [erp, shopify, locations] = await Promise.all([
        container.erpClient.getInventory(),
        container.shopifyInventory.fetchInventoryBySkus(),
        container.shopifyInventory.fetchLocations(),
      ]);
      res.json({
        apiVersion: container.config.shopifyApiVersion,
        locations,
        erp,
        shopify,
        syncHistory: container.inventorySync.getHistory(),
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/inventory/sync', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const skus = Array.isArray(req.body?.skus)
        ? req.body.skus.map(String)
        : undefined;
      const locationId =
        typeof req.body?.locationId === 'string' ? req.body.locationId : undefined;
      const force = Boolean(req.body?.force);
      const reason =
        typeof req.body?.reason === 'string' ? req.body.reason : undefined;
      const idempotencyKey =
        req.header('Idempotency-Key') ||
        (typeof req.body?.idempotencyKey === 'string'
          ? req.body.idempotencyKey
          : undefined);

      const report = await container.inventorySync.syncFromErp({
        skus,
        locationId,
        force,
        reason,
        idempotencyKey,
      });

      res.status(report.deduplicated ? 200 : 201).json(report);
    } catch (err) {
      next(err);
    }
  });

  // --- P1-B: Bulk Import (2026-10 bulkOperationRunQuery & bulkOperation(id:)) ---
  app.post('/api/bulk-import', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const resource = (req.body?.resource || 'inventory') as BulkImportResource;
      if (!['products', 'inventory', 'orders'].includes(resource)) {
        res.status(400).json({
          error: 'Invalid resource. Expected one of: products, inventory, orders',
        });
        return;
      }

      const job = await container.bulkImport.startBulkImport(resource);
      res.status(202).json(job);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/bulk-import', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const jobs = await container.bulkImport.listBulkOperations();
      res.json({
        apiVersion: container.config.shopifyApiVersion,
        operations: jobs,
        importedOrders: container.bulkImport.getImportedOrders(),
      });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/bulk-import/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const rawId = decodeURIComponent(String(req.params.id));
      const operationId = rawId.startsWith('gid://')
        ? rawId
        : `gid://shopify/BulkOperation/${rawId}`;
      const job = await container.bulkImport.pollBulkOperation(operationId);
      res.json(job);
    } catch (err) {
      next(err);
    }
  });

  // --- P1-B: Reconciliation ---
  app.post('/api/reconcile/orders', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const autoHeal = Boolean(req.body?.autoHeal);
      const report = await container.reconciliation.reconcileOrders({ autoHeal });
      res.json(report);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/reconcile/inventory', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const autoFix = Boolean(req.body?.autoFix);
      const force = Boolean(req.body?.force);
      const locationId =
        typeof req.body?.locationId === 'string' ? req.body.locationId : undefined;
      const report = await container.reconciliation.reconcileInventory({
        autoFix,
        force,
        locationId,
      });
      res.json(report);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/reconcile/reports', (_req: Request, res: Response) => {
    res.json({
      reports: container.reconciliation.getReports(),
    });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const message = err instanceof Error ? err.message : 'Internal server error';
    console.error('[ExpressError]', message);
    res.status(500).json({ error: message });
  });

  return app;
}
