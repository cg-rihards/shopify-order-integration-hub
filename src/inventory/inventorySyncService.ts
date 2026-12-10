import crypto from 'node:crypto';
import { ErpClient } from '../erp/erpClient.js';
import {
  InventorySetQuantityEntry,
  ShopifyInventoryClient,
} from './shopifyInventoryClient.js';

export interface SyncInventoryOptions {
  skus?: string[];
  locationId?: string;
  force?: boolean;
  reason?: string;
  idempotencyKey?: string;
}

export interface SyncSkuOutcome {
  sku: string;
  previousShopifyQty: number | null;
  targetErpQty: number;
  status: 'synced' | 'unchanged' | 'missing_in_shopify' | 'error';
  message?: string;
}

export interface InventorySyncReport {
  syncId: string;
  idempotencyKey: string;
  deduplicated: boolean;
  executedAt: string;
  totalEvaluated: number;
  syncedCount: number;
  unchangedCount: number;
  missingCount: number;
  errorCount: number;
  outcomes: SyncSkuOutcome[];
}

export class InventorySyncService {
  private readonly idempotencyLedger = new Map<string, InventorySyncReport>();
  private readonly syncHistory: InventorySyncReport[] = [];

  constructor(
    private readonly erpClient: ErpClient,
    private readonly shopifyInventory: ShopifyInventoryClient,
  ) {}

  public async syncFromErp(options: SyncInventoryOptions = {}): Promise<InventorySyncReport> {
    const idempotencyKey =
      options.idempotencyKey || `sync-${crypto.randomUUID()}`;

    const existing = this.idempotencyLedger.get(idempotencyKey);
    if (existing) {
      return { ...existing, deduplicated: true };
    }

    const [erpItems, shopifyItems] = await Promise.all([
      this.erpClient.getInventory(options.skus),
      this.shopifyInventory.fetchInventoryBySkus(options.skus),
    ]);

    const shopifyBySku = new Map(shopifyItems.map((item) => [item.sku, item]));
    const outcomes: SyncSkuOutcome[] = [];
    const pendingMutations: Array<{
      sku: string;
      previousQty: number;
      entry: InventorySetQuantityEntry;
    }> = [];

    for (const erpItem of erpItems) {
      const shopifyItem = shopifyBySku.get(erpItem.sku);
      if (!shopifyItem) {
        outcomes.push({
          sku: erpItem.sku,
          previousShopifyQty: null,
          targetErpQty: erpItem.available,
          status: 'missing_in_shopify',
          message: 'SKU not found in Shopify inventory catalog',
        });
        continue;
      }

      if (shopifyItem.available === erpItem.available) {
        outcomes.push({
          sku: erpItem.sku,
          previousShopifyQty: shopifyItem.available,
          targetErpQty: erpItem.available,
          status: 'unchanged',
        });
        continue;
      }

      const locationId = options.locationId || shopifyItem.locationId;
      pendingMutations.push({
        sku: erpItem.sku,
        previousQty: shopifyItem.available,
        entry: {
          inventoryItemId: shopifyItem.inventoryItemId,
          locationId,
          quantity: erpItem.available,
          // 2026-10 CAS concurrency guard: pass current expected qty, or explicit null when forcing
          changeFromQuantity: options.force ? null : shopifyItem.available,
        },
      });
    }

    if (pendingMutations.length > 0) {
      const referenceDocumentUri = `gid://erp-hub/InventorySync/${idempotencyKey}`;
      const batchResults = await this.shopifyInventory.setQuantities({
        name: 'available',
        reason: options.reason || 'correction',
        referenceDocumentUri,
        quantities: pendingMutations.map((m) => m.entry),
      });

      const allErrors = batchResults.flatMap((r) => r.userErrors);
      const staleError = allErrors.some((e) => e.code === 'CHANGE_FROM_QUANTITY_STALE');

      if (allErrors.length > 0 && staleError && !options.force) {
        // Retry once with refreshed quantities on CAS stale conflict
        const refreshed = await this.shopifyInventory.fetchInventoryBySkus(
          pendingMutations.map((m) => m.sku),
        );
        const refreshedMap = new Map(refreshed.map((r) => [r.sku, r]));
        const retryEntries = pendingMutations.map((m) => ({
          ...m.entry,
          changeFromQuantity: refreshedMap.get(m.sku)?.available ?? null,
        }));
        const retryResults = await this.shopifyInventory.setQuantities({
          name: 'available',
          reason: options.reason || 'correction',
          referenceDocumentUri: `${referenceDocumentUri}-retry`,
          quantities: retryEntries,
        });
        const retryErrors = retryResults.flatMap((r) => r.userErrors);
        for (const m of pendingMutations) {
          if (retryErrors.length === 0) {
            outcomes.push({
              sku: m.sku,
              previousShopifyQty: m.previousQty,
              targetErpQty: m.entry.quantity,
              status: 'synced',
            });
          } else {
            outcomes.push({
              sku: m.sku,
              previousShopifyQty: m.previousQty,
              targetErpQty: m.entry.quantity,
              status: 'error',
              message: retryErrors.map((e) => e.message).join('; '),
            });
          }
        }
      } else {
        for (const m of pendingMutations) {
          if (allErrors.length === 0) {
            outcomes.push({
              sku: m.sku,
              previousShopifyQty: m.previousQty,
              targetErpQty: m.entry.quantity,
              status: 'synced',
            });
          } else {
            outcomes.push({
              sku: m.sku,
              previousShopifyQty: m.previousQty,
              targetErpQty: m.entry.quantity,
              status: 'error',
              message: allErrors.map((e) => `${e.code}: ${e.message}`).join('; '),
            });
          }
        }
      }
    }

    const report: InventorySyncReport = {
      syncId: `sync_${Date.now()}`,
      idempotencyKey,
      deduplicated: false,
      executedAt: new Date().toISOString(),
      totalEvaluated: erpItems.length,
      syncedCount: outcomes.filter((o) => o.status === 'synced').length,
      unchangedCount: outcomes.filter((o) => o.status === 'unchanged').length,
      missingCount: outcomes.filter((o) => o.status === 'missing_in_shopify').length,
      errorCount: outcomes.filter((o) => o.status === 'error').length,
      outcomes,
    };

    this.idempotencyLedger.set(idempotencyKey, report);
    this.syncHistory.unshift(report);
    if (this.syncHistory.length > 50) {
      this.syncHistory.pop();
    }

    return report;
  }

  public getHistory(): InventorySyncReport[] {
    return [...this.syncHistory];
  }
}
