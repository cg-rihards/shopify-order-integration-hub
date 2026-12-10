import { loadConfig } from './config.js';
import { createContainer } from './container.js';
import { createApp } from './server.js';

const config = loadConfig();
const container = createContainer(config);
const app = createApp(container);

app.listen(config.port, '0.0.0.0', () => {
  console.log(
    `[Order & Inventory Integration Hub] Listening on http://0.0.0.0:${config.port} (Shopify API ${config.shopifyApiVersion})`,
  );
});
