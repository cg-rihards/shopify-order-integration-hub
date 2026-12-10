import { SHOPIFY_API_VERSION } from '../config.js';
import { TokenProvider } from './tokenProvider.js';

export interface GraphqlResponse<T = Record<string, unknown>> {
  data?: T;
  errors?: unknown;
  extensions?: Record<string, unknown>;
}

export class GraphqlClient {
  public static readonly API_VERSION = SHOPIFY_API_VERSION;

  constructor(
    private readonly tokenProvider: TokenProvider,
    private readonly shop: string,
  ) {}

  public isConfigured(): boolean {
    return this.tokenProvider.isConfigured();
  }

  public async query<T = Record<string, unknown>>(
    query: string,
    variables: Record<string, unknown> = {},
  ): Promise<T> {
    const token = await this.tokenProvider.getToken();

    const response = await fetch(
      `https://${this.shop}/admin/api/${GraphqlClient.API_VERSION}/graphql.json`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Shopify-Access-Token': token,
        },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(20_000),
      },
    );

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`Shopify GraphQL HTTP error (${response.status}): ${text}`);
    }

    const payload = (await response.json()) as GraphqlResponse<T>;
    if (payload.errors) {
      throw new Error(`GraphQL error: ${JSON.stringify(payload.errors)}`);
    }

    if (!payload.data) {
      throw new Error(`GraphQL response missing data: ${JSON.stringify(payload)}`);
    }

    return payload.data;
  }
}
