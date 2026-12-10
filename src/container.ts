import { BulkImportService } from './bulk/bulkImportService.js';
import { AppConfig, loadConfig } from './config.js';
import { ErpClient } from './erp/erpClient.js';
import { WebhookInbox } from './inbox/webhookInbox.js';
import { InventorySyncService } from './inventory/inventorySyncService.js';
import { ShopifyInventoryClient } from './inventory/shopifyInventoryClient.js';
import { ReconciliationService } from './reconciliation/reconciliationService.js';
import { GraphqlClient } from './shopify/graphqlClient.js';
import { HmacVerifier } from './shopify/hmacVerifier.js';
import { OrderMetafieldWriter } from './shopify/orderMetafieldWriter.js';
import { TokenProvider } from './shopify/tokenProvider.js';
import { AppScopesUpdateHandler } from './webhooks/appScopesUpdateHandler.js';
import { AppUninstalledHandler } from './webhooks/appUninstalledHandler.js';
import { CustomersDataRequestHandler } from './webhooks/customersDataRequestHandler.js';
import { CustomersRedactHandler } from './webhooks/customersRedactHandler.js';
import { InventoryLevelsUpdateHandler } from './webhooks/inventoryLevelsUpdateHandler.js';
import { OrdersCreateHandler } from './webhooks/ordersCreateHandler.js';
import { ShopRedactHandler } from './webhooks/shopRedactHandler.js';

export interface AppContainer {
  config: AppConfig;
  hmacVerifier: HmacVerifier;
  tokenProvider: TokenProvider;
  graphqlClient: GraphqlClient;
  erpClient: ErpClient;
  metafieldWriter: OrderMetafieldWriter;
  shopifyInventory: ShopifyInventoryClient;
  inventorySync: InventorySyncService;
  bulkImport: BulkImportService;
  inbox: WebhookInbox;
  reconciliation: ReconciliationService;
}

export function createContainer(config: AppConfig = loadConfig()): AppContainer {
  const hmacVerifier = new HmacVerifier(config.shopifyClientSecret);
  const tokenProvider = new TokenProvider(
    config.shopifyShop,
    config.shopifyClientId,
    config.shopifyClientSecret,
  );
  const graphqlClient = new GraphqlClient(tokenProvider, config.shopifyShop);
  const erpClient = new ErpClient(config.erpBaseUrl);
  const metafieldWriter = new OrderMetafieldWriter(graphqlClient);
  const shopifyInventory = new ShopifyInventoryClient(graphqlClient);
  const inventorySync = new InventorySyncService(erpClient, shopifyInventory);
  const bulkImport = new BulkImportService(graphqlClient, shopifyInventory);
  const inbox = new WebhookInbox();

  inbox.registerHandler(
    'orders/create',
    new OrdersCreateHandler(erpClient, metafieldWriter),
  );
  inbox.registerHandler(
    'inventory_levels/update',
    new InventoryLevelsUpdateHandler(shopifyInventory),
  );
  inbox.registerHandler(
    'app/uninstalled',
    new AppUninstalledHandler(tokenProvider),
  );
  inbox.registerHandler('app/scopes_update', new AppScopesUpdateHandler());
  inbox.registerHandler(
    'customers/data_request',
    new CustomersDataRequestHandler(),
  );
  inbox.registerHandler('customers/redact', new CustomersRedactHandler(inbox));
  inbox.registerHandler(
    'shop/redact',
    new ShopRedactHandler(inbox, tokenProvider),
  );

  const reconciliation = new ReconciliationService(
    erpClient,
    shopifyInventory,
    inventorySync,
    bulkImport,
    inbox,
    metafieldWriter,
  );

  return {
    config,
    hmacVerifier,
    tokenProvider,
    graphqlClient,
    erpClient,
    metafieldWriter,
    shopifyInventory,
    inventorySync,
    bulkImport,
    inbox,
    reconciliation,
  };
}
