import { GraphqlClient } from '../shopify/graphqlClient.js';

export interface ShopifyLocation {
  id: string;
  name: string;
  isActive: boolean;
}

export interface ShopifyInventoryRecord {
  inventoryItemId: string;
  sku: string;
  locationId: string;
  locationName: string;
  available: number;
  onHand: number;
  tracked: boolean;
  updatedAt: string;
}

export interface InventorySetQuantityEntry {
  inventoryItemId: string;
  locationId: string;
  quantity: number;
  changeFromQuantity: number | null;
}

export interface InventoryAdjustmentChange {
  name: string;
  delta: number;
  quantityAfter: number;
}

export interface InventorySetResult {
  mode: 'shopify_graphql' | 'local_ledger';
  adjustmentGroupId: string;
  changes: InventoryAdjustmentChange[];
  userErrors: Array<{ code?: string; field?: string[]; message?: string }>;
}

const LOCATIONS_QUERY = `
  query ListLocations {
    locations(first: 20) {
      nodes {
        id
        name
        isActive
      }
    }
  }
`;

const INVENTORY_ITEMS_QUERY = `
  query ListInventoryItems($first: Int!, $query: String) {
    inventoryItems(first: $first, query: $query) {
      nodes {
        id
        sku
        tracked
        inventoryLevels(first: 10) {
          nodes {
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
`;

// Shopify Admin API 2026-04+ / 2026-10 standard:
// - compareQuantity / ignoreCompareQuantity are removed
// - changeFromQuantity is required on each quantity entry (number for CAS, or explicit null)
const INVENTORY_SET_QUANTITIES_MUTATION = `
  mutation InventorySetQuantities($input: InventorySetQuantitiesInput!) @idempotent {
    inventorySetQuantities(input: $input) {
      inventoryAdjustmentGroup {
        id
        createdAt
        reason
        referenceDocumentUri
        changes {
          name
          delta
          quantityAfter
        }
      }
      userErrors {
        code
        field
        message
      }
    }
  }
`;

const MAX_BATCH_SIZE = 250;

export class ShopifyInventoryClient {
  private readonly defaultLocation: ShopifyLocation = {
    id: 'gid://shopify/Location/1000001',
    name: 'Main Warehouse',
    isActive: true,
  };

  private readonly localInventoryBySku = new Map<string, ShopifyInventoryRecord>();
  private readonly skuByInventoryItemId = new Map<string, string>();
  private readonly recentEchoSuppressions = new Map<string, { quantity: number; expiresAt: number }>();

  constructor(private readonly graphqlClient: GraphqlClient) {
    this.seedDefaultCatalog();
  }

  private seedDefaultCatalog(): void {
    const now = new Date().toISOString();
    const initial: ShopifyInventoryRecord[] = [
      {
        inventoryItemId: 'gid://shopify/InventoryItem/500001',
        sku: 'ABC-1',
        locationId: this.defaultLocation.id,
        locationName: this.defaultLocation.name,
        available: 40,
        onHand: 40,
        tracked: true,
        updatedAt: now,
      },
      {
        inventoryItemId: 'gid://shopify/InventoryItem/500002',
        sku: 'XYZ-9',
        locationId: this.defaultLocation.id,
        locationName: this.defaultLocation.name,
        available: 15,
        onHand: 15,
        tracked: true,
        updatedAt: now,
      },
      {
        inventoryItemId: 'gid://shopify/InventoryItem/500003',
        sku: 'PRO-2026',
        locationId: this.defaultLocation.id,
        locationName: this.defaultLocation.name,
        available: 12,
        onHand: 12,
        tracked: true,
        updatedAt: now,
      },
    ];

    for (const item of initial) {
      this.localInventoryBySku.set(item.sku, item);
      this.skuByInventoryItemId.set(item.inventoryItemId, item.sku);
    }
  }

  public async fetchLocations(): Promise<ShopifyLocation[]> {
    if (!this.graphqlClient.isConfigured()) {
      return [this.defaultLocation];
    }

    const data = await this.graphqlClient.query<{
      locations?: { nodes?: ShopifyLocation[] };
    }>(LOCATIONS_QUERY);

    return data.locations?.nodes ?? [];
  }

  public async fetchInventoryBySkus(skus?: string[]): Promise<ShopifyInventoryRecord[]> {
    if (!this.graphqlClient.isConfigured()) {
      const all = Array.from(this.localInventoryBySku.values());
      if (!skus || skus.length === 0) {
        return all;
      }
      const set = new Set(skus);
      return all.filter((r) => set.has(r.sku));
    }

    const queryFilter =
      skus && skus.length > 0
        ? skus.map((s) => `sku:${s}`).join(' OR ')
        : null;

    const data = await this.graphqlClient.query<{
      inventoryItems?: {
        nodes?: Array<{
          id: string;
          sku: string | null;
          tracked: boolean;
          inventoryLevels?: {
            nodes?: Array<{
              id: string;
              quantities: Array<{ name: string; quantity: number }>;
              location: { id: string; name: string };
            }>;
          };
        }>;
      };
    }>(INVENTORY_ITEMS_QUERY, {
      first: 250,
      query: queryFilter,
    });

    const records: ShopifyInventoryRecord[] = [];
    const now = new Date().toISOString();

    for (const item of data.inventoryItems?.nodes ?? []) {
      if (!item.sku) continue;
      for (const level of item.inventoryLevels?.nodes ?? []) {
        const available =
          level.quantities.find((q) => q.name === 'available')?.quantity ?? 0;
        const onHand =
          level.quantities.find((q) => q.name === 'on_hand')?.quantity ?? available;

        const record: ShopifyInventoryRecord = {
          inventoryItemId: item.id,
          sku: item.sku,
          locationId: level.location.id,
          locationName: level.location.name,
          available,
          onHand,
          tracked: item.tracked,
          updatedAt: now,
        };
        records.push(record);
        this.localInventoryBySku.set(item.sku, record);
        this.skuByInventoryItemId.set(item.id, item.sku);
      }
    }

    return records;
  }

  public async setQuantities(params: {
    name?: 'available' | 'on_hand';
    reason?: string;
    referenceDocumentUri: string;
    quantities: InventorySetQuantityEntry[];
  }): Promise<InventorySetResult[]> {
    const name = params.name ?? 'available';
    const reason = params.reason ?? 'correction';
    const results: InventorySetResult[] = [];

    for (let i = 0; i < params.quantities.length; i += MAX_BATCH_SIZE) {
      const batch = params.quantities.slice(i, i + MAX_BATCH_SIZE);
      const res = await this.setQuantitiesBatch(
        name,
        reason,
        params.referenceDocumentUri,
        batch,
      );
      results.push(res);
    }

    return results;
  }

  private async setQuantitiesBatch(
    name: 'available' | 'on_hand',
    reason: string,
    referenceDocumentUri: string,
    quantities: InventorySetQuantityEntry[],
  ): Promise<InventorySetResult> {
    if (!this.graphqlClient.isConfigured()) {
      const changes: InventoryAdjustmentChange[] = [];
      const userErrors: Array<{ code?: string; field?: string[]; message?: string }> = [];
      const now = new Date().toISOString();

      for (const entry of quantities) {
        const sku = this.skuByInventoryItemId.get(entry.inventoryItemId);
        const existing = sku ? this.localInventoryBySku.get(sku) : undefined;
        if (!existing) {
          userErrors.push({
            code: 'INVALID_INVENTORY_ITEM',
            field: ['quantities'],
            message: `Inventory item ${entry.inventoryItemId} not found`,
          });
          continue;
        }

        const currentQty = name === 'on_hand' ? existing.onHand : existing.available;
        if (
          entry.changeFromQuantity !== null &&
          entry.changeFromQuantity !== currentQty
        ) {
          userErrors.push({
            code: 'CHANGE_FROM_QUANTITY_STALE',
            field: ['quantities', 'changeFromQuantity'],
            message: `Expected ${entry.changeFromQuantity} but current ${name} quantity is ${currentQty} for ${existing.sku}`,
          });
          continue;
        }

        const delta = entry.quantity - currentQty;
        if (name === 'on_hand') {
          existing.onHand = entry.quantity;
        } else {
          existing.available = entry.quantity;
          existing.onHand = entry.quantity;
        }
        existing.updatedAt = now;

        this.recordEchoSuppression(entry.inventoryItemId, entry.locationId, entry.quantity);

        changes.push({
          name,
          delta,
          quantityAfter: entry.quantity,
        });
      }

      return {
        mode: 'local_ledger',
        adjustmentGroupId: `gid://shopify/InventoryAdjustmentGroup/${Date.now()}`,
        changes,
        userErrors,
      };
    }

    const data = await this.graphqlClient.query<{
      inventorySetQuantities?: {
        inventoryAdjustmentGroup?: {
          id: string;
          changes?: InventoryAdjustmentChange[];
        };
        userErrors?: Array<{ code?: string; field?: string[]; message?: string }>;
      };
    }>(INVENTORY_SET_QUANTITIES_MUTATION, {
      input: {
        name,
        reason,
        referenceDocumentUri,
        quantities,
      },
    });

    const payload = data.inventorySetQuantities;
    if (!payload) {
      throw new Error(`inventorySetQuantities missing in response: ${JSON.stringify(data)}`);
    }

    const userErrors = payload.userErrors ?? [];
    if (userErrors.length === 0) {
      for (const q of quantities) {
        this.recordEchoSuppression(q.inventoryItemId, q.locationId, q.quantity);
        const sku = this.skuByInventoryItemId.get(q.inventoryItemId);
        const existing = sku ? this.localInventoryBySku.get(sku) : undefined;
        if (existing) {
          existing.available = q.quantity;
          existing.updatedAt = new Date().toISOString();
        }
      }
    }

    return {
      mode: 'shopify_graphql',
      adjustmentGroupId: payload.inventoryAdjustmentGroup?.id ?? '',
      changes: payload.inventoryAdjustmentGroup?.changes ?? [],
      userErrors,
    };
  }

  public upsertLocalRecord(record: ShopifyInventoryRecord): void {
    this.localInventoryBySku.set(record.sku, record);
    this.skuByInventoryItemId.set(record.inventoryItemId, record.sku);
  }

  public applyWebhookLevelUpdate(
    inventoryItemIdRaw: string | number,
    locationIdRaw: string | number,
    available: number,
  ): { status: 'suppressed_echo' | 'updated_local' | 'unknown_item'; sku?: string } {
    const inventoryItemId = String(inventoryItemIdRaw).startsWith('gid://')
      ? String(inventoryItemIdRaw)
      : `gid://shopify/InventoryItem/${inventoryItemIdRaw}`;
    const locationId = String(locationIdRaw).startsWith('gid://')
      ? String(locationIdRaw)
      : `gid://shopify/Location/${locationIdRaw}`;

    const key = `${inventoryItemId}::${locationId}`;
    const echo = this.recentEchoSuppressions.get(key);
    if (echo && Date.now() < echo.expiresAt && echo.quantity === available) {
      this.recentEchoSuppressions.delete(key);
      return {
        status: 'suppressed_echo',
        sku: this.skuByInventoryItemId.get(inventoryItemId),
      };
    }

    const sku = this.skuByInventoryItemId.get(inventoryItemId);
    if (!sku) {
      return { status: 'unknown_item' };
    }

    const existing = this.localInventoryBySku.get(sku);
    if (existing) {
      existing.available = available;
      existing.updatedAt = new Date().toISOString();
    }

    return { status: 'updated_local', sku };
  }

  private recordEchoSuppression(
    inventoryItemId: string,
    locationId: string,
    quantity: number,
  ): void {
    const key = `${inventoryItemId}::${locationId}`;
    this.recentEchoSuppressions.set(key, {
      quantity,
      expiresAt: Date.now() + 60_000,
    });
  }
}
