import 'dotenv/config';

export const SHOPIFY_API_VERSION = '2026-10';

export interface AppConfig {
  port: number;
  appEnv: string;
  erpBaseUrl: string;
  shopifyShop: string;
  shopifyClientId: string;
  shopifyClientSecret: string;
  shopifyApiVersion: string;
}

export function loadConfig(): AppConfig {
  return {
    port: Number(process.env.PORT || 3000),
    appEnv: process.env.APP_ENV || process.env.NODE_ENV || 'development',
    erpBaseUrl: (process.env.ERP_BASE_URL || '').replace(/\/+$/, ''),
    shopifyShop: (process.env.SHOPIFY_SHOP || '').trim(),
    shopifyClientId: (process.env.SHOPIFY_CLIENT_ID || '').trim(),
    shopifyClientSecret: (process.env.SHOPIFY_CLIENT_SECRET || '').trim(),
    shopifyApiVersion: SHOPIFY_API_VERSION,
  };
}
