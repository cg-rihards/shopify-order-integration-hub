import { WebhookInbox } from '../inbox/webhookInbox.js';
import { REDACTED_PAYLOAD, WebhookInboxEntry, WebhookTopicHandler } from './types.js';

export class CustomersRedactHandler implements WebhookTopicHandler {
  constructor(private readonly inbox: WebhookInbox) {}

  public handle(entry: WebhookInboxEntry): void {
    const payload = JSON.parse(entry.payload) as {
      customer?: { id?: string | number };
      orders_to_redact?: Array<string | number>;
    };

    const customerId = payload.customer?.id !== undefined ? String(payload.customer.id) : '';
    const orderIds = Array.isArray(payload.orders_to_redact)
      ? payload.orders_to_redact.map(String)
      : [];

    const redactedOrders = this.inbox.redactOrdersForCustomer(customerId, orderIds);
    entry.payload = REDACTED_PAYLOAD;

    console.info('[CustomersRedactHandler] Redacted customer order payloads', {
      customer_id: customerId,
      redacted_orders: redactedOrders,
    });
  }
}
