import { BulkImportService, ImportedOrderRecord } from '../bulk/bulkImportService.js';
import { ErpClient } from '../erp/erpClient.js';
import { WebhookInbox } from '../inbox/webhookInbox.js';
import { InventorySyncReport, InventorySyncService } from '../inventory/inventorySyncService.js';
import { ShopifyInventoryClient } from '../inventory/shopifyInventoryClient.js';
import { OrderMetafieldWriter } from '../shopify/orderMetafieldWriter.js';
import { REDACTED_PAYLOAD } from '../webhooks/types.js';

export type OrderReconciliationStatus =
  | 'matched'
  | 'missing_in_erp'
  | 'missing_metafield'
  | 'healed';

export interface OrderReconciliationItem {
  shopifyOrderId: string;
  orderName: string;
  status: OrderReconciliationStatus;
  erpOrderNumber: string | null;
  expectedShipDate: string | null;
  actionTaken?: string;
}

export interface OrderReconciliationReport {
  reportId: string;
  type: 'orders';
  executedAt: string;
  autoHeal: boolean;
  totalOrders: number;
  matchedCount: number;
  missingInErpCount: number;
  missingMetafieldCount: number;
  healedCount: number;
  items: OrderReconciliationItem[];
}

export type InventoryReconciliationStatus =
  | 'in_sync'
  | 'drifted'
  | 'missing_in_shopify'
  | 'missing_in_erp'
  | 'fixed';

export interface InventoryReconciliationItem {
  sku: string;
  erpAvailable: number | null;
  shopifyAvailable: number | null;
  delta: number | null;
  status: InventoryReconciliationStatus;
}

export interface InventoryReconciliationReport {
  reportId: string;
  type: 'inventory';
  executedAt: string;
  autoFix: boolean;
  totalSkus: number;
  inSyncCount: number;
  driftedCount: number;
  missingInShopifyCount: number;
  missingInErpCount: number;
  fixedCount: number;
  items: InventoryReconciliationItem[];
  syncReport?: InventorySyncReport;
}

export type ReconciliationReport = OrderReconciliationReport | InventoryReconciliationReport;

export class ReconciliationService {
  private readonly reports: ReconciliationReport[] = [];

  constructor(
    private readonly erpClient: ErpClient,
    private readonly shopifyInventory: ShopifyInventoryClient,
    private readonly inventorySync: InventorySyncService,
    private readonly bulkImport: BulkImportService,
    private readonly inbox: WebhookInbox,
    private readonly metafieldWriter: OrderMetafieldWriter,
  ) {}

  public async reconcileOrders(options: { autoHeal?: boolean } = {}): Promise<OrderReconciliationReport> {
    const autoHeal = Boolean(options.autoHeal);
    const shopifyOrders = this.collectKnownShopifyOrders();
    const items: OrderReconciliationItem[] = [];

    for (const order of shopifyOrders) {
      const erpOrder = this.erpClient.findOrderByShopifyId(order.legacyId);
      const writtenMetafield = this.metafieldWriter.getWrittenForOrder(order.legacyId);
      const hasMetafield =
        Boolean(writtenMetafield?.erpOrderNumber) ||
        Boolean(order.erpOrderNumberMetafield);

      if (!erpOrder) {
        if (autoHeal) {
          const erpResult = await this.erpClient.createOrder(
            `reconcile-order-${order.legacyId}`,
            {
              shopifyOrderId: order.legacyId,
              orderName: order.name,
              currency: order.currencyCode,
              lines: order.lineItems,
            },
          );
          await this.metafieldWriter.writeErpData(order.legacyId, erpResult);
          items.push({
            shopifyOrderId: order.legacyId,
            orderName: order.name,
            status: 'healed',
            erpOrderNumber: erpResult.erpOrderNumber,
            expectedShipDate: erpResult.expectedShipDate,
            actionTaken: 'pushed_to_erp_and_wrote_metafields',
          });
        } else {
          items.push({
            shopifyOrderId: order.legacyId,
            orderName: order.name,
            status: 'missing_in_erp',
            erpOrderNumber: null,
            expectedShipDate: null,
          });
        }
        continue;
      }

      if (!hasMetafield) {
        if (autoHeal) {
          await this.metafieldWriter.writeErpData(order.legacyId, {
            erpOrderNumber: erpOrder.erpOrderNumber,
            expectedShipDate: erpOrder.expectedShipDate,
          });
          items.push({
            shopifyOrderId: order.legacyId,
            orderName: order.name,
            status: 'healed',
            erpOrderNumber: erpOrder.erpOrderNumber,
            expectedShipDate: erpOrder.expectedShipDate,
            actionTaken: 'wrote_missing_metafields',
          });
        } else {
          items.push({
            shopifyOrderId: order.legacyId,
            orderName: order.name,
            status: 'missing_metafield',
            erpOrderNumber: erpOrder.erpOrderNumber,
            expectedShipDate: erpOrder.expectedShipDate,
          });
        }
        continue;
      }

      items.push({
        shopifyOrderId: order.legacyId,
        orderName: order.name,
        status: 'matched',
        erpOrderNumber: erpOrder.erpOrderNumber,
        expectedShipDate: erpOrder.expectedShipDate,
      });
    }

    const report: OrderReconciliationReport = {
      reportId: `rec_ord_${Date.now()}`,
      type: 'orders',
      executedAt: new Date().toISOString(),
      autoHeal,
      totalOrders: items.length,
      matchedCount: items.filter((i) => i.status === 'matched').length,
      missingInErpCount: items.filter((i) => i.status === 'missing_in_erp').length,
      missingMetafieldCount: items.filter((i) => i.status === 'missing_metafield').length,
      healedCount: items.filter((i) => i.status === 'healed').length,
      items,
    };

    this.saveReport(report);
    return report;
  }

  public async reconcileInventory(options: {
    locationId?: string;
    autoFix?: boolean;
    force?: boolean;
  } = {}): Promise<InventoryReconciliationReport> {
    const autoFix = Boolean(options.autoFix);
    const [erpItems, shopifyItems] = await Promise.all([
      this.erpClient.getInventory(),
      this.shopifyInventory.fetchInventoryBySkus(),
    ]);

    const erpMap = new Map(erpItems.map((i) => [i.sku, i]));
    const shopifyMap = new Map(shopifyItems.map((i) => [i.sku, i]));
    const allSkus = new Set([...erpMap.keys(), ...shopifyMap.keys()]);

    const items: InventoryReconciliationItem[] = [];
    const driftedSkus: string[] = [];

    for (const sku of allSkus) {
      const erp = erpMap.get(sku);
      const shopify = shopifyMap.get(sku);

      if (erp && !shopify) {
        items.push({
          sku,
          erpAvailable: erp.available,
          shopifyAvailable: null,
          delta: null,
          status: 'missing_in_shopify',
        });
        continue;
      }

      if (!erp && shopify) {
        items.push({
          sku,
          erpAvailable: null,
          shopifyAvailable: shopify.available,
          delta: null,
          status: 'missing_in_erp',
        });
        continue;
      }

      if (erp && shopify) {
        const delta = erp.available - shopify.available;
        if (delta === 0) {
          items.push({
            sku,
            erpAvailable: erp.available,
            shopifyAvailable: shopify.available,
            delta: 0,
            status: 'in_sync',
          });
        } else {
          driftedSkus.push(sku);
          items.push({
            sku,
            erpAvailable: erp.available,
            shopifyAvailable: shopify.available,
            delta,
            status: 'drifted',
          });
        }
      }
    }

    let syncReport: InventorySyncReport | undefined;
    if (autoFix && driftedSkus.length > 0) {
      syncReport = await this.inventorySync.syncFromErp({
        skus: driftedSkus,
        locationId: options.locationId,
        force: options.force,
        reason: 'cycle_count_available',
      });

      const syncedSkus = new Set(
        syncReport.outcomes.filter((o) => o.status === 'synced').map((o) => o.sku),
      );
      for (const item of items) {
        if (syncedSkus.has(item.sku)) {
          item.status = 'fixed';
          item.shopifyAvailable = item.erpAvailable;
          item.delta = 0;
        }
      }
    }

    const report: InventoryReconciliationReport = {
      reportId: `rec_inv_${Date.now()}`,
      type: 'inventory',
      executedAt: new Date().toISOString(),
      autoFix,
      totalSkus: items.length,
      inSyncCount: items.filter((i) => i.status === 'in_sync').length,
      driftedCount: items.filter((i) => i.status === 'drifted').length,
      missingInShopifyCount: items.filter((i) => i.status === 'missing_in_shopify').length,
      missingInErpCount: items.filter((i) => i.status === 'missing_in_erp').length,
      fixedCount: items.filter((i) => i.status === 'fixed').length,
      items,
      syncReport,
    };

    this.saveReport(report);
    return report;
  }

  public getReports(): ReconciliationReport[] {
    return [...this.reports];
  }

  private collectKnownShopifyOrders(): ImportedOrderRecord[] {
    const byId = new Map<string, ImportedOrderRecord>();
    for (const imported of this.bulkImport.getImportedOrders()) {
      byId.set(imported.legacyId, imported);
    }

    for (const entry of this.inbox.listEntries()) {
      if (entry.topic !== 'orders/create' || entry.payload === REDACTED_PAYLOAD) {
        continue;
      }
      try {
        const payload = JSON.parse(entry.payload) as {
          id?: string | number;
          name?: string;
          currency?: string;
          line_items?: Array<{ sku?: string; quantity?: number }>;
        };
        if (payload.id === undefined) continue;
        const legacyId = String(payload.id);
        if (!byId.has(legacyId)) {
          byId.set(legacyId, {
            id: `gid://shopify/Order/${legacyId}`,
            legacyId,
            name: String(payload.name ?? `#${legacyId}`),
            currencyCode: String(payload.currency ?? 'EUR'),
            createdAt: entry.receivedAt,
            erpOrderNumberMetafield: null,
            erpExpectedShipDateMetafield: null,
            lineItems: (payload.line_items ?? []).map((l) => ({
              sku: String(l.sku ?? 'UNKNOWN'),
              quantity: Number(l.quantity ?? 1),
            })),
          });
        }
      } catch {
        // Ignore unparseable webhook entries
      }
    }

    return Array.from(byId.values());
  }

  private saveReport(report: ReconciliationReport): void {
    this.reports.unshift(report);
    if (this.reports.length > 50) {
      this.reports.pop();
    }
  }
}
