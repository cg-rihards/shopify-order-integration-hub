import { ShopifyInventoryClient } from '../inventory/shopifyInventoryClient.js';
import { WebhookInboxEntry, WebhookTopicHandler } from './types.js';

interface InventoryLevelWebhookPayload {
  inventory_item_id?: string | number;
  location_id?: string | number;
  available?: number | null;
  updated_at?: string;
}

export class InventoryLevelsUpdateHandler implements WebhookTopicHandler {
  constructor(private readonly shopifyInventory: ShopifyInventoryClient) {}

  public handle(entry: WebhookInboxEntry): void {
    const payload = JSON.parse(entry.payload) as InventoryLevelWebhookPayload;
    if (
      payload.inventory_item_id === undefined ||
      payload.location_id === undefined ||
      typeof payload.available !== 'number'
    ) {
      console.warn('[InventoryLevelsUpdateHandler] Skipping incomplete payload', payload);
      return;
    }

    const result = this.shopifyInventory.applyWebhookLevelUpdate(
      payload.inventory_item_id,
      payload.location_id,
      payload.available,
    );

    console.info('[InventoryLevelsUpdateHandler] Processed inventory_levels/update', {
      webhook_id: entry.webhookId,
      inventory_item_id: payload.inventory_item_id,
      available: payload.available,
      outcome: result.status,
      sku: result.sku ?? null,
    });
  }
}
