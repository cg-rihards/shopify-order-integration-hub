import { ErpClient, UnrecoverableMessageHandlingError } from '../erp/erpClient.js';
import { OrderMetafieldWriter } from '../shopify/orderMetafieldWriter.js';
import { WebhookInboxEntry, WebhookTopicHandler } from './types.js';

interface OrderLineItemPayload {
  sku?: unknown;
  quantity?: unknown;
}

interface OrdersCreatePayload {
  id?: unknown;
  name?: unknown;
  currency?: unknown;
  line_items?: unknown;
}

export class OrdersCreateHandler implements WebhookTopicHandler {
  constructor(
    private readonly erpClient: ErpClient,
    private readonly metafieldWriter: OrderMetafieldWriter,
  ) {}

  public async handle(entry: WebhookInboxEntry): Promise<void> {
    const payload = JSON.parse(entry.payload) as OrdersCreatePayload;
    const errors = this.validate(payload);
    if (errors.length > 0) {
      throw new UnrecoverableMessageHandlingError(
        `Invalid orders/create payload: ${errors.join(', ')}`,
      );
    }

    const lineItems = payload.line_items as OrderLineItemPayload[];
    const result = await this.erpClient.createOrder(entry.webhookId, {
      shopifyOrderId: payload.id as string | number,
      orderName: String(payload.name),
      currency: String(payload.currency),
      lines: lineItems.map((line) => ({
        sku: String(line.sku),
        quantity: Number(line.quantity),
      })),
    });

    await this.metafieldWriter.writeErpData(payload.id as string | number, result);

    console.info('[OrdersCreateHandler] Order sent to ERP', {
      shopify_order_id: payload.id,
      erp_order_number: result.erpOrderNumber,
    });
  }

  private validate(payload: unknown): string[] {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return ['payload'];
    }

    const obj = payload as Record<string, unknown>;
    const errors: string[] = [];

    for (const field of ['id', 'name', 'currency']) {
      if (obj[field] === undefined || obj[field] === null || obj[field] === '') {
        errors.push(field);
      }
    }

    const lineItems = obj.line_items;
    if (!Array.isArray(lineItems) || lineItems.length === 0) {
      errors.push('line_items');
      return errors;
    }

    lineItems.forEach((line, index) => {
      for (const field of ['sku', 'quantity']) {
        if (
          !line ||
          typeof line !== 'object' ||
          (line as Record<string, unknown>)[field] === undefined ||
          (line as Record<string, unknown>)[field] === null ||
          (line as Record<string, unknown>)[field] === ''
        ) {
          errors.push(`line_items[${index}].${field}`);
        }
      }
    });

    return errors;
  }
}
