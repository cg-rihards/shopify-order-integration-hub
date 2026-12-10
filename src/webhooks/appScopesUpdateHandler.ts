import { WebhookInboxEntry, WebhookTopicHandler } from './types.js';

export class AppScopesUpdateHandler implements WebhookTopicHandler {
  public handle(entry: WebhookInboxEntry): void {
    console.info('[AppScopesUpdateHandler] App scopes updated', {
      webhook_id: entry.webhookId,
    });
  }
}
