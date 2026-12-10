interface CachedToken {
  token: string;
  expiresAt: number;
}

const TTL_MS = 23 * 3600 * 1000;

export class TokenProvider {
  private cache: CachedToken | null = null;

  constructor(
    private readonly shop: string,
    private readonly clientId: string,
    private readonly clientSecret: string,
  ) {}

  public isConfigured(): boolean {
    return Boolean(this.shop && this.clientId && this.clientSecret);
  }

  public async getToken(): Promise<string> {
    if (this.cache && Date.now() < this.cache.expiresAt) {
      return this.cache.token;
    }

    if (!this.isConfigured()) {
      throw new Error('Shopify credentials (SHOPIFY_SHOP, SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET) are not configured.');
    }

    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: this.clientId,
      client_secret: this.clientSecret,
    });

    const response = await fetch(`https://${this.shop}/admin/oauth/access_token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
      signal: AbortSignal.timeout(15_000),
    });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`Shopify token request failed (${response.status}): ${text}`);
    }

    const data = (await response.json()) as { access_token?: string };
    if (!data.access_token) {
      throw new Error('Shopify token response missing access_token');
    }

    this.cache = {
      token: data.access_token,
      expiresAt: Date.now() + TTL_MS,
    };

    return data.access_token;
  }

  public forgetToken(): void {
    this.cache = null;
  }
}
