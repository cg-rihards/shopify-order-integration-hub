export const REDACTED_PAYLOAD = '{"redacted":true}';

export interface WebhookInboxEntry {
  id: number;
  webhookId: string;
  topic: string;
  payload: string;
  receivedAt: string;
  processedAt: string | null;
  error: string | null;
}

export interface WebhookTopicHandler {
  handle(entry: WebhookInboxEntry): Promise<void> | void;
}
