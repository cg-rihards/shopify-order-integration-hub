import { WebhookInbox } from '../inbox/webhookInbox.js';
import { TokenProvider } from '../shopify/tokenProvider.js';
import { REDACTED_PAYLOAD, WebhookInboxEntry, WebhookTopicHandler } from './types.js';

export class ShopRedactHandler implements WebhookTopicHandler {
  constructor(
    private readonly inbox: WebhookInbox,
    private readonly tokenProvider: TokenProvider,
  ) {}

  public handle(entry: WebhookInboxEntry): void {
    const deletedCount = this.inbox.deleteAllExcept(entry.id);
    entry.payload = REDACTED_PAYLOAD;
    this.tokenProvider.forgetToken();

    console.info('[ShopRedactHandler] Redacted shop inbox data', {
      deleted_entries: deletedCount,
    });
  }
}
