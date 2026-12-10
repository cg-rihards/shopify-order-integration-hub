import { REDACTED_PAYLOAD, WebhookInboxEntry, WebhookTopicHandler } from '../webhooks/types.js';
import { UnrecoverableMessageHandlingError } from '../erp/erpClient.js';

export class WebhookInbox {
  private nextId = 1;
  private readonly entriesById = new Map<number, WebhookInboxEntry>();
  private readonly idByWebhookId = new Map<string, number>();
  private readonly handlers = new Map<string, WebhookTopicHandler>();
  private readonly failedQueue: Array<{
    entryId: number;
    topic: string;
    error: string;
    failedAt: string;
  }> = [];

  public registerHandler(topic: string, handler: WebhookTopicHandler): void {
    this.handlers.set(topic, handler);
  }

  /**
   * Records a webhook delivery deduplicated by webhookId and dispatches processing.
   * Returns true for a new delivery, false for a duplicate.
   */
  public async receive(
    webhookId: string,
    topic: string,
    payload: string,
  ): Promise<{ isNew: boolean; entry: WebhookInboxEntry }> {
    const existingId = this.idByWebhookId.get(webhookId);
    if (existingId !== undefined) {
      return { isNew: false, entry: this.entriesById.get(existingId)! };
    }

    const entry: WebhookInboxEntry = {
      id: this.nextId++,
      webhookId,
      topic,
      payload,
      receivedAt: new Date().toISOString(),
      processedAt: null,
      error: null,
    };

    this.entriesById.set(entry.id, entry);
    this.idByWebhookId.set(webhookId, entry.id);

    // Inline async processing (replaces Symfony Messenger doctrine transport)
    queueMicrotask(() => {
      void this.process(entry.id);
    });

    return { isNew: true, entry };
  }

  public async process(entryId: number): Promise<void> {
    const entry = this.entriesById.get(entryId);
    if (!entry) {
      throw new UnrecoverableMessageHandlingError(`Webhook inbox entry ${entryId} not found.`);
    }

    const handler = this.handlers.get(entry.topic);
    if (!handler) {
      const msg = `No handler for topic ${entry.topic} found.`;
      entry.error = msg;
      this.failedQueue.push({
        entryId,
        topic: entry.topic,
        error: msg,
        failedAt: new Date().toISOString(),
      });
      throw new UnrecoverableMessageHandlingError(msg);
    }

    // Atomic claim check
    if (entry.processedAt !== null) {
      return;
    }
    entry.processedAt = new Date().toISOString();

    try {
      await handler.handle(entry);
      entry.error = null;
    } catch (err) {
      // Roll back processedAt on failure, matching ProcessWebhookHandler transaction rollback
      entry.processedAt = null;
      const message = err instanceof Error ? err.message : String(err);
      entry.error = message;
      this.failedQueue.push({
        entryId,
        topic: entry.topic,
        error: message,
        failedAt: new Date().toISOString(),
      });
      console.error(`[WebhookInbox] Failed processing ${entry.topic} (#${entry.id}): ${message}`);
    }
  }

  public listEntries(): WebhookInboxEntry[] {
    return Array.from(this.entriesById.values());
  }

  public listFailed(): Array<{
    entryId: number;
    topic: string;
    error: string;
    failedAt: string;
  }> {
    return [...this.failedQueue];
  }

  public redactOrdersForCustomer(customerId: string, orderIds: string[]): number {
    const orderIdSet = new Set(orderIds);
    let redactedCount = 0;

    for (const entry of this.entriesById.values()) {
      if (!entry.topic.startsWith('orders/')) {
        continue;
      }
      if (entry.payload === REDACTED_PAYLOAD) {
        continue;
      }
      try {
        const parsed = JSON.parse(entry.payload) as {
          id?: string | number;
          customer?: { id?: string | number };
        };
        const entryCustomerId = parsed.customer?.id !== undefined ? String(parsed.customer.id) : null;
        const entryOrderId = parsed.id !== undefined ? String(parsed.id) : null;

        if (
          (customerId && entryCustomerId === customerId) ||
          (entryOrderId !== null && orderIdSet.has(entryOrderId))
        ) {
          entry.payload = REDACTED_PAYLOAD;
          redactedCount++;
        }
      } catch {
        // Ignore unparseable legacy payloads
      }
    }

    return redactedCount;
  }

  public deleteAllExcept(entryId: number): number {
    let deleted = 0;
    for (const [id, entry] of this.entriesById.entries()) {
      if (id !== entryId) {
        this.entriesById.delete(id);
        this.idByWebhookId.delete(entry.webhookId);
        deleted++;
      }
    }
    return deleted;
  }
}
