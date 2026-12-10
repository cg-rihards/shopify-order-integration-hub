import { GraphqlClient } from '../shopify/graphqlClient.js';
import {
  ShopifyInventoryClient,
  ShopifyInventoryRecord,
} from '../inventory/shopifyInventoryClient.js';

export type BulkImportResource = 'products' | 'inventory' | 'orders';

export type BulkOperationStatus =
  | 'CREATED'
  | 'RUNNING'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELED'
  | 'EXPIRED';

export interface ImportedOrderRecord {
  id: string;
  legacyId: string;
  name: string;
  currencyCode: string;
  createdAt: string;
  erpOrderNumberMetafield: string | null;
  erpExpectedShipDateMetafield: string | null;
  lineItems: Array<{ sku: string; quantity: number }>;
}

export interface BulkImportJob {
  operationId: string;
  resource: BulkImportResource;
  status: BulkOperationStatus;
  mode: 'shopify_graphql' | 'local_simulation';
  objectCount: number;
  importedCount: number;
  url: string | null;
  errorCode: string | null;
  createdAt: string;
  completedAt: string | null;
  sampleRecords: unknown[];
}

const BULK_OPERATION_RUN_QUERY = `
  mutation RunBulkQuery($query: String!) {
    bulkOperationRunQuery(query: $query) {
      bulkOperation {
        id
        status
      }
      userErrors {
        field
        message
      }
    }
  }
`;

// Shopify 2026-01+ / 2026-10 standard: currentBulkOperation is deprecated;
// use bulkOperation(id:) and bulkOperations(first:) instead.
const BULK_OPERATION_BY_ID_QUERY = `
  query GetBulkOperation($id: ID!) {
    bulkOperation(id: $id) {
      id
      status
      errorCode
      objectCount
      url
      partialDataUrl
      createdAt
      completedAt
    }
  }
`;

const BULK_OPERATIONS_LIST_QUERY = `
  query ListBulkOperations($first: Int!) {
    bulkOperations(first: $first) {
      nodes {
        id
        status
        errorCode
        objectCount
        url
        createdAt
        completedAt
      }
    }
  }
`;

const RESOURCE_QUERIES: Record<BulkImportResource, string> = {
  products: `{
    products {
      edges {
        node {
          id
          title
          variants {
            edges {
              node {
                id
                sku
                inventoryItem {
                  id
                  tracked
                }
              }
            }
          }
        }
      }
    }
  }`,
  inventory: `{
    inventoryItems {
      edges {
        node {
          id
          sku
          tracked
          inventoryLevels {
            edges {
              node {
                id
                quantities(names: ["available", "on_hand"]) {
                  name
                  quantity
                }
                location {
                  id
                  name
                }
              }
            }
          }
        }
      }
    }
  }`,
  orders: `{
    orders {
      edges {
        node {
          id
          legacyResourceId
          name
          currencyCode
          createdAt
          erpOrderNumber: metafield(namespace: "erp", key: "order_number") {
            value
          }
          erpExpectedShipDate: metafield(namespace: "erp", key: "expected_ship_date") {
            value
          }
          lineItems {
            edges {
              node {
                sku
                quantity
              }
            }
          }
        }
      }
    }
  }`,
};

export class BulkImportService {
  private readonly jobs = new Map<string, BulkImportJob>();
  private readonly importedOrders = new Map<string, ImportedOrderRecord>();

  constructor(
    private readonly graphqlClient: GraphqlClient,
    private readonly shopifyInventory: ShopifyInventoryClient,
  ) {
    this.seedInitialImportedOrders();
  }

  private seedInitialImportedOrders(): void {
    const seeded: ImportedOrderRecord[] = [
      {
        id: 'gid://shopify/Order/9001001',
        legacyId: '9001001',
        name: '#1001',
        currencyCode: 'EUR',
        createdAt: new Date(Date.now() - 86_400_000).toISOString(),
        erpOrderNumberMetafield: null,
        erpExpectedShipDateMetafield: null,
        lineItems: [{ sku: 'ABC-1', quantity: 2 }],
      },
    ];
    for (const order of seeded) {
      this.importedOrders.set(order.legacyId, order);
    }
  }

  public async startBulkImport(resource: BulkImportResource): Promise<BulkImportJob> {
    const query = RESOURCE_QUERIES[resource];

    if (!this.graphqlClient.isConfigured()) {
      const operationId = `gid://shopify/BulkOperation/${Date.now()}`;
      const jsonl = this.buildSimulatedJsonl(resource);
      const imported = this.ingestJsonl(resource, jsonl);

      const job: BulkImportJob = {
        operationId,
        resource,
        status: 'COMPLETED',
        mode: 'local_simulation',
        objectCount: imported.lineCount,
        importedCount: imported.records.length,
        url: null,
        errorCode: null,
        createdAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        sampleRecords: imported.records.slice(0, 10),
      };

      this.jobs.set(operationId, job);
      return job;
    }

    const data = await this.graphqlClient.query<{
      bulkOperationRunQuery?: {
        bulkOperation?: { id: string; status: BulkOperationStatus };
        userErrors?: Array<{ field?: string[]; message?: string }>;
      };
    }>(BULK_OPERATION_RUN_QUERY, { query });

    const payload = data.bulkOperationRunQuery;
    if (!payload) {
      throw new Error(`bulkOperationRunQuery missing in response: ${JSON.stringify(data)}`);
    }

    const errors = payload.userErrors ?? [];
    if (errors.length > 0 || !payload.bulkOperation) {
      throw new Error(`bulkOperationRunQuery failed: ${JSON.stringify(errors)}`);
    }

    const job: BulkImportJob = {
      operationId: payload.bulkOperation.id,
      resource,
      status: payload.bulkOperation.status,
      mode: 'shopify_graphql',
      objectCount: 0,
      importedCount: 0,
      url: null,
      errorCode: null,
      createdAt: new Date().toISOString(),
      completedAt: null,
      sampleRecords: [],
    };

    this.jobs.set(job.operationId, job);
    return job;
  }

  public async pollBulkOperation(operationId: string): Promise<BulkImportJob> {
    const existing = this.jobs.get(operationId);

    if (!this.graphqlClient.isConfigured()) {
      if (!existing) {
        throw new Error(`Bulk operation ${operationId} not found.`);
      }
      return existing;
    }

    const data = await this.graphqlClient.query<{
      bulkOperation?: {
        id: string;
        status: BulkOperationStatus;
        errorCode: string | null;
        objectCount: string | number;
        url: string | null;
        createdAt: string;
        completedAt: string | null;
      } | null;
    }>(BULK_OPERATION_BY_ID_QUERY, { id: operationId });

    const op = data.bulkOperation;
    if (!op) {
      throw new Error(`Bulk operation ${operationId} not found in Shopify.`);
    }

    const resource: BulkImportResource = existing?.resource ?? 'inventory';
    const job: BulkImportJob = {
      operationId: op.id,
      resource,
      status: op.status,
      mode: 'shopify_graphql',
      objectCount: Number(op.objectCount || 0),
      importedCount: existing?.importedCount ?? 0,
      url: op.url,
      errorCode: op.errorCode,
      createdAt: op.createdAt,
      completedAt: op.completedAt,
      sampleRecords: existing?.sampleRecords ?? [],
    };

    if (op.status === 'COMPLETED' && op.url && job.importedCount === 0) {
      const response = await fetch(op.url, { signal: AbortSignal.timeout(30_000) });
      if (response.ok) {
        const jsonl = await response.text();
        const imported = this.ingestJsonl(resource, jsonl);
        job.importedCount = imported.records.length;
        job.sampleRecords = imported.records.slice(0, 10);
      }
    }

    this.jobs.set(job.operationId, job);
    return job;
  }

  public async listBulkOperations(): Promise<BulkImportJob[]> {
    if (!this.graphqlClient.isConfigured()) {
      return Array.from(this.jobs.values()).sort((a, b) =>
        b.createdAt.localeCompare(a.createdAt),
      );
    }

    const data = await this.graphqlClient.query<{
      bulkOperations?: {
        nodes?: Array<{
          id: string;
          status: BulkOperationStatus;
          errorCode: string | null;
          objectCount: string | number;
          url: string | null;
          createdAt: string;
          completedAt: string | null;
        }>;
      };
    }>(BULK_OPERATIONS_LIST_QUERY, { first: 20 });

    return (data.bulkOperations?.nodes ?? []).map((op) => {
      const cached = this.jobs.get(op.id);
      return {
        operationId: op.id,
        resource: cached?.resource ?? 'inventory',
        status: op.status,
        mode: 'shopify_graphql',
        objectCount: Number(op.objectCount || 0),
        importedCount: cached?.importedCount ?? 0,
        url: op.url,
        errorCode: op.errorCode,
        createdAt: op.createdAt,
        completedAt: op.completedAt,
        sampleRecords: cached?.sampleRecords ?? [],
      };
    });
  }

  public ingestJsonl(
    resource: BulkImportResource,
    jsonlText: string,
  ): { lineCount: number; records: unknown[] } {
    const lines = jsonlText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const parsedNodes = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const byId = new Map<string, Record<string, unknown>>();
    const childrenByParent = new Map<string, Array<Record<string, unknown>>>();

    for (const node of parsedNodes) {
      if (typeof node.id === 'string') {
        byId.set(node.id, node);
      }
      if (typeof node.__parentId === 'string') {
        const list = childrenByParent.get(node.__parentId) ?? [];
        list.push(node);
        childrenByParent.set(node.__parentId, list);
      }
    }

    if (resource === 'inventory' || resource === 'products') {
      const records: ShopifyInventoryRecord[] = [];
      const now = new Date().toISOString();

      for (const node of parsedNodes) {
        if (typeof node.__parentId !== 'string' && typeof node.sku === 'string' && typeof node.id === 'string') {
          // InventoryItem parent in inventory query
          const levels = childrenByParent.get(node.id) ?? [];
          for (const lvl of levels) {
            const quantities = (lvl.quantities as Array<{ name: string; quantity: number }>) ?? [];
            const loc = (lvl.location as { id?: string; name?: string }) ?? {};
            const available = quantities.find((q) => q.name === 'available')?.quantity ?? 0;
            const onHand = quantities.find((q) => q.name === 'on_hand')?.quantity ?? available;
            const record: ShopifyInventoryRecord = {
              inventoryItemId: node.id,
              sku: node.sku,
              locationId: loc.id || 'gid://shopify/Location/1000001',
              locationName: loc.name || 'Main Warehouse',
              available,
              onHand,
              tracked: Boolean(node.tracked ?? true),
              updatedAt: now,
            };
            this.shopifyInventory.upsertLocalRecord(record);
            records.push(record);
          }
        } else if (typeof node.__parentId === 'string' && typeof node.sku === 'string') {
          // ProductVariant child in products query
          const invItem = (node.inventoryItem as { id?: string; tracked?: boolean }) ?? {};
          if (invItem.id) {
            const record: ShopifyInventoryRecord = {
              inventoryItemId: invItem.id,
              sku: node.sku,
              locationId: 'gid://shopify/Location/1000001',
              locationName: 'Main Warehouse',
              available: 0,
              onHand: 0,
              tracked: Boolean(invItem.tracked ?? true),
              updatedAt: now,
            };
            this.shopifyInventory.upsertLocalRecord(record);
            records.push(record);
          }
        }
      }

      return { lineCount: lines.length, records };
    }

    // Orders import
    const importedOrders: ImportedOrderRecord[] = [];
    for (const node of parsedNodes) {
      if (typeof node.__parentId === 'string' || typeof node.id !== 'string') {
        continue;
      }
      if (!node.id.startsWith('gid://shopify/Order/')) {
        continue;
      }
      const children = childrenByParent.get(node.id) ?? [];
      const legacyId = String(node.legacyResourceId ?? node.id.split('/').pop() ?? '');
      const orderRecord: ImportedOrderRecord = {
        id: node.id,
        legacyId,
        name: String(node.name ?? `#${legacyId}`),
        currencyCode: String(node.currencyCode ?? 'EUR'),
        createdAt: String(node.createdAt ?? new Date().toISOString()),
        erpOrderNumberMetafield:
          (node.erpOrderNumber as { value?: string } | null)?.value ?? null,
        erpExpectedShipDateMetafield:
          (node.erpExpectedShipDate as { value?: string } | null)?.value ?? null,
        lineItems: children.map((c) => ({
          sku: String(c.sku ?? 'UNKNOWN'),
          quantity: Number(c.quantity ?? 1),
        })),
      };
      this.importedOrders.set(legacyId, orderRecord);
      importedOrders.push(orderRecord);
    }

    return { lineCount: lines.length, records: importedOrders };
  }

  public getImportedOrders(): ImportedOrderRecord[] {
    return Array.from(this.importedOrders.values());
  }

  private buildSimulatedJsonl(resource: BulkImportResource): string {
    if (resource === 'inventory') {
      return [
        JSON.stringify({ id: 'gid://shopify/InventoryItem/500001', sku: 'ABC-1', tracked: true }),
        JSON.stringify({
          id: 'gid://shopify/InventoryLevel/700001',
          __parentId: 'gid://shopify/InventoryItem/500001',
          quantities: [
            { name: 'available', quantity: 40 },
            { name: 'on_hand', quantity: 40 },
          ],
          location: { id: 'gid://shopify/Location/1000001', name: 'Main Warehouse' },
        }),
        JSON.stringify({ id: 'gid://shopify/InventoryItem/500002', sku: 'XYZ-9', tracked: true }),
        JSON.stringify({
          id: 'gid://shopify/InventoryLevel/700002',
          __parentId: 'gid://shopify/InventoryItem/500002',
          quantities: [
            { name: 'available', quantity: 15 },
            { name: 'on_hand', quantity: 15 },
          ],
          location: { id: 'gid://shopify/Location/1000001', name: 'Main Warehouse' },
        }),
        JSON.stringify({ id: 'gid://shopify/InventoryItem/500003', sku: 'PRO-2026', tracked: true }),
        JSON.stringify({
          id: 'gid://shopify/InventoryLevel/700003',
          __parentId: 'gid://shopify/InventoryItem/500003',
          quantities: [
            { name: 'available', quantity: 12 },
            { name: 'on_hand', quantity: 12 },
          ],
          location: { id: 'gid://shopify/Location/1000001', name: 'Main Warehouse' },
        }),
      ].join('\n');
    }

    if (resource === 'products') {
      return [
        JSON.stringify({ id: 'gid://shopify/Product/800001', title: 'Integration Hub Kit' }),
        JSON.stringify({
          id: 'gid://shopify/ProductVariant/810001',
          __parentId: 'gid://shopify/Product/800001',
          sku: 'ABC-1',
          inventoryItem: { id: 'gid://shopify/InventoryItem/500001', tracked: true },
        }),
        JSON.stringify({
          id: 'gid://shopify/ProductVariant/810002',
          __parentId: 'gid://shopify/Product/800001',
          sku: 'PRO-2026',
          inventoryItem: { id: 'gid://shopify/InventoryItem/500003', tracked: true },
        }),
      ].join('\n');
    }

    return [
      JSON.stringify({
        id: 'gid://shopify/Order/9001001',
        legacyResourceId: '9001001',
        name: '#1001',
        currencyCode: 'EUR',
        createdAt: new Date(Date.now() - 86_400_000).toISOString(),
        erpOrderNumber: null,
        erpExpectedShipDate: null,
      }),
      JSON.stringify({
        __parentId: 'gid://shopify/Order/9001001',
        sku: 'ABC-1',
        quantity: 2,
      }),
      JSON.stringify({
        id: 'gid://shopify/Order/9001002',
        legacyResourceId: '9001002',
        name: '#1002',
        currencyCode: 'EUR',
        createdAt: new Date(Date.now() - 43_200_000).toISOString(),
        erpOrderNumber: null,
        erpExpectedShipDate: null,
      }),
      JSON.stringify({
        __parentId: 'gid://shopify/Order/9001002',
        sku: 'XYZ-9',
        quantity: 1,
      }),
    ].join('\n');
  }
}
