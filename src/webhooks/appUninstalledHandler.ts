import { TokenProvider } from '../shopify/tokenProvider.js';
import { WebhookInboxEntry, WebhookTopicHandler } from './types.js';

export class AppUninstalledHandler implements WebhookTopicHandler {
  constructor(private readonly tokenProvider: TokenProvider) {}

  public handle(_entry: WebhookInboxEntry): void {
    this.tokenProvider.forgetToken();
    console.info('[AppUninstalledHandler] Cleared cached Shopify token');
  }
}
