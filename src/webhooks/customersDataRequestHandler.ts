import { WebhookInboxEntry, WebhookTopicHandler } from './types.js';

export class CustomersDataRequestHandler implements WebhookTopicHandler {
  public handle(entry: WebhookInboxEntry): void {
    const payload = JSON.parse(entry.payload) as {
      data_request?: { id?: string | number };
      customer?: { id?: string | number };
    };
    console.info('[CustomersDataRequestHandler] Customer data request received', {
      data_request_id: payload.data_request?.id ?? null,
      customer_id: payload.customer?.id ?? null,
    });
  }
}
