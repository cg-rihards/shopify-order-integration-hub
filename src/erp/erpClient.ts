export class UnrecoverableMessageHandlingError extends Error {
  public readonly unrecoverable = true;

  constructor(message: string) {
    super(message);
    this.name = 'UnrecoverableMessageHandlingError';
  }
}

export class RetryableHttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'RetryableHttpError';
  }
}

export interface ErpOrderLine {
  sku: string;
  quantity: number;
}

export interface ErpCreateOrderInput {
  shopifyOrderId: string | number;
  orderName: string;
  currency: string;
  lines: ErpOrderLine[];
}

export interface ErpOrderResult {
  erpOrderNumber: string;
  expectedShipDate: string; // YYYY-MM-DD
}

export interface ErpOrderRecord extends ErpCreateOrderInput, ErpOrderResult {
  idempotencyKey: string;
  createdAt: string;
}

export interface ErpInventoryItem {
  sku: string;
  available: number;
  warehouse: string;
  updatedAt: string;
}

export class ErpClient {
  private readonly ordersByIdempotencyKey = new Map<string, ErpOrderRecord>();
  private readonly ordersByShopifyId = new Map<string, ErpOrderRecord>();
  private readonly inventory = new Map<string, ErpInventoryItem>();

  constructor(private readonly baseUrl: string) {
    this.seedDefaultInventory();
  }

  private seedDefaultInventory(): void {
    const now = new Date().toISOString();
    const defaults: ErpInventoryItem[] = [
      { sku: 'ABC-1', available: 42, warehouse: 'MAIN-EU', updatedAt: now },
      { sku: 'XYZ-9', available: 15, warehouse: 'MAIN-EU', updatedAt: now },
      { sku: 'PRO-2026', available: 8, warehouse: 'MAIN-EU', updatedAt: now },
    ];
    for (const item of defaults) {
      this.inventory.set(item.sku, item);
    }
  }

  public async createOrder(
    idempotencyKey: string,
    order: ErpCreateOrderInput,
  ): Promise<ErpOrderResult> {
    if (!this.baseUrl) {
      return this.mockCreateOrder(idempotencyKey, order);
    }

    const response = await fetch(`${this.baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify(order),
      signal: AbortSignal.timeout(5_000),
    });

    if (!response.ok) {
      const status = response.status;
      const bodyText = await response.text().catch(() => '');
      if (status === 408 || status === 429 || status >= 500) {
        throw new RetryableHttpError(status, `Create order failed (ERP ${status}): ${bodyText}`);
      }
      throw new UnrecoverableMessageHandlingError(
        `Create order failed (erp client ${status}): ${bodyText}`,
      );
    }

    const data = (await response.json()) as Record<string, unknown>;
    const result = this.toResult(data);

    const record: ErpOrderRecord = {
      ...order,
      ...result,
      idempotencyKey,
      createdAt: new Date().toISOString(),
    };
    this.ordersByIdempotencyKey.set(idempotencyKey, record);
    this.ordersByShopifyId.set(String(order.shopifyOrderId), record);

    return result;
  }

  private mockCreateOrder(
    idempotencyKey: string,
    order: ErpCreateOrderInput,
  ): ErpOrderResult {
    const existing = this.ordersByIdempotencyKey.get(idempotencyKey);
    if (existing) {
      return {
        erpOrderNumber: existing.erpOrderNumber,
        expectedShipDate: existing.expectedShipDate,
      };
    }

    // Matches docker/wiremock/mappings/create-order-fail.json
    if (order.orderName === '#FAIL') {
      throw new RetryableHttpError(503, 'Mock ERP responded 503 Service Unavailable for #FAIL');
    }

    // Matches docker/wiremock/mappings/create-order.json
    const randomSix = Math.floor(100_000 + Math.random() * 900_000);
    const shipDate = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);

    const record: ErpOrderRecord = {
      ...order,
      erpOrderNumber: `ERP-${randomSix}`,
      expectedShipDate: shipDate,
      idempotencyKey,
      createdAt: new Date().toISOString(),
    };

    this.ordersByIdempotencyKey.set(idempotencyKey, record);
    this.ordersByShopifyId.set(String(order.shopifyOrderId), record);

    // Deduct ordered quantities from ERP inventory snapshot
    for (const line of order.lines) {
      const current = this.inventory.get(line.sku);
      if (current) {
        current.available = Math.max(0, current.available - Number(line.quantity || 0));
        current.updatedAt = new Date().toISOString();
      }
    }

    return {
      erpOrderNumber: record.erpOrderNumber,
      expectedShipDate: record.expectedShipDate,
    };
  }

  public toResult(data: Record<string, unknown>): ErpOrderResult {
    const number = data.erpOrderNumber;
    const date = data.expectedShipDate;
    const errorMessage =
      'Create order failed (erp client): missing or invalid erpOrderNumber/expectedShipDate';

    if (typeof number !== 'string' || number === '' || typeof date !== 'string') {
      throw new UnrecoverableMessageHandlingError(errorMessage);
    }

    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
      throw new UnrecoverableMessageHandlingError(errorMessage);
    }

    return {
      erpOrderNumber: number,
      expectedShipDate: date,
    };
  }

  public async getInventory(skus?: string[]): Promise<ErpInventoryItem[]> {
    if (this.baseUrl) {
      try {
        const url = new URL(`${this.baseUrl}/api/inventory`);
        if (skus && skus.length > 0) {
          url.searchParams.set('skus', skus.join(','));
        }
        const response = await fetch(url.toString(), {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(5_000),
        });
        if (response.ok) {
          const data = (await response.json()) as { items?: ErpInventoryItem[] };
          if (Array.isArray(data.items)) {
            for (const item of data.items) {
              this.inventory.set(item.sku, item);
            }
            return data.items;
          }
        }
      } catch {
        // Fallback to local ERP inventory snapshot when external stub does not expose /api/inventory
      }
    }

    const all = Array.from(this.inventory.values());
    if (!skus || skus.length === 0) {
      return all;
    }
    const filter = new Set(skus);
    return all.filter((item) => filter.has(item.sku));
  }

  public upsertInventoryItem(sku: string, available: number, warehouse = 'MAIN-EU'): ErpInventoryItem {
    const item: ErpInventoryItem = {
      sku,
      available,
      warehouse,
      updatedAt: new Date().toISOString(),
    };
    this.inventory.set(sku, item);
    return item;
  }

  public listOrders(): ErpOrderRecord[] {
    return Array.from(this.ordersByShopifyId.values());
  }

  public findOrderByShopifyId(shopifyOrderId: string | number): ErpOrderRecord | undefined {
    return this.ordersByShopifyId.get(String(shopifyOrderId));
  }
}
