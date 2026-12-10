import { ErpOrderResult } from '../erp/erpClient.js';
import { UnrecoverableMessageHandlingError } from '../erp/erpClient.js';
import { GraphqlClient } from './graphqlClient.js';

const METAFIELDS_SET_MUTATION = `
  mutation SetErpData($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) {
      metafields {
        id
        namespace
        key
        value
      }
      userErrors {
        field
        message
        code
      }
    }
  }
`;

/** Codes from MetafieldsSetUserErrorCode (2026-10) that can succeed on a later attempt. */
const RETRYABLE_ERROR_CODES = new Set(['STALE_OBJECT', 'INTERNAL_ERROR']);

export interface WrittenOrderMetafield {
  ownerId: string;
  erpOrderNumber: string;
  expectedShipDate: string;
  writtenAt: string;
  mode: 'shopify_graphql' | 'local_ledger';
}

interface MetafieldsSetResponse {
  metafieldsSet?: {
    metafields?: Array<{ id: string; namespace: string; key: string; value: string }>;
    userErrors?: Array<{ field?: string[]; message?: string; code?: string }>;
  };
}

export class OrderMetafieldWriter {
  private readonly writtenLedger = new Map<string, WrittenOrderMetafield>();

  constructor(private readonly graphqlClient: GraphqlClient) {}

  public async writeErpData(
    shopifyOrderId: string | number,
    result: ErpOrderResult,
  ): Promise<WrittenOrderMetafield> {
    const ownerId = String(shopifyOrderId).startsWith('gid://shopify/Order/')
      ? String(shopifyOrderId)
      : `gid://shopify/Order/${shopifyOrderId}`;

    if (!this.graphqlClient.isConfigured()) {
      const record: WrittenOrderMetafield = {
        ownerId,
        erpOrderNumber: result.erpOrderNumber,
        expectedShipDate: result.expectedShipDate,
        writtenAt: new Date().toISOString(),
        mode: 'local_ledger',
      };
      this.writtenLedger.set(ownerId, record);
      return record;
    }

    const metafields = [
      {
        ownerId,
        namespace: 'erp',
        key: 'order_number',
        type: 'single_line_text_field',
        value: result.erpOrderNumber,
      },
      {
        ownerId,
        namespace: 'erp',
        key: 'expected_ship_date',
        type: 'date',
        value: result.expectedShipDate,
      },
    ];

    const data = await this.graphqlClient.query<MetafieldsSetResponse>(
      METAFIELDS_SET_MUTATION,
      { metafields },
    );

    if (!data.metafieldsSet) {
      throw new Error(`metafieldsSet not found: ${JSON.stringify(data)}`);
    }

    const userErrors = data.metafieldsSet.userErrors ?? [];
    if (userErrors.length > 0) {
      if (this.allRetryable(userErrors)) {
        throw new Error(`metafieldsSet failed: ${JSON.stringify(userErrors)}`);
      }
      throw new UnrecoverableMessageHandlingError(
        `metafieldsSet failed with unrecoverable errors: ${JSON.stringify(userErrors)}`,
      );
    }

    const record: WrittenOrderMetafield = {
      ownerId,
      erpOrderNumber: result.erpOrderNumber,
      expectedShipDate: result.expectedShipDate,
      writtenAt: new Date().toISOString(),
      mode: 'shopify_graphql',
    };
    this.writtenLedger.set(ownerId, record);
    return record;
  }

  public getWrittenForOrder(shopifyOrderId: string | number): WrittenOrderMetafield | undefined {
    const ownerId = String(shopifyOrderId).startsWith('gid://shopify/Order/')
      ? String(shopifyOrderId)
      : `gid://shopify/Order/${shopifyOrderId}`;
    return this.writtenLedger.get(ownerId);
  }

  public listWritten(): WrittenOrderMetafield[] {
    return Array.from(this.writtenLedger.values());
  }

  private allRetryable(
    userErrors: Array<{ field?: string[]; message?: string; code?: string }>,
  ): boolean {
    return userErrors.every((err) => err.code && RETRYABLE_ERROR_CODES.has(err.code));
  }
}
