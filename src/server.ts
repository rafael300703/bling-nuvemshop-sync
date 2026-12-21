import { existsSync } from "node:fs";
import { createApp, STOCK_JOB } from "./app.js";
import { BlingHttpClient } from "./clients/bling.js";
import { MockBling, MockNuvemshop } from "./clients/mocks.js";
import { NuvemshopHttpClient } from "./clients/nuvemshop.js";
import type { BlingApi, NuvemshopApi } from "./clients/types.js";
import { loadConfig } from "./config.js";
import { openDatabase, Store } from "./db.js";
import { createLogger } from "./logger.js";
import { Worker, defaultRetryPolicy } from "./queue/worker.js";
import { syncProductStock } from "./sync/stockSync.js";

// Carrega o .env se existir. Variáveis já definidas no ambiente (Docker, painel do host) têm prioridade.
if (existsSync(".env")) process.loadEnvFile(".env");

const config = loadConfig();
const logger = createLogger(config.LOG_LEVEL, { service: "bling-nuvemshop-sync" });
const store = new Store(openDatabase(config.DATABASE_PATH));

let bling: BlingApi;
let nuvemshop: NuvemshopApi;

if (config.MODE === "live") {
  bling = new BlingHttpClient({
    clientId: config.BLING_CLIENT_ID!,
    clientSecret: config.BLING_CLIENT_SECRET!,
    initialRefreshToken: config.BLING_REFRESH_TOKEN!,
    storage: store,
    logger: logger.child({ client: "bling" }),
  });
  nuvemshop = new NuvemshopHttpClient({
    storeId: config.NUVEMSHOP_STORE_ID!,
    accessToken: config.NUVEMSHOP_ACCESS_TOKEN!,
    userAgent: config.NUVEMSHOP_USER_AGENT,
  });
} else {
  // Modo demo: produtos de exemplo para testar com curl sem credenciais.
  const mockBling = new MockBling();
  const mockStore = new MockNuvemshop();
  mockBling.products.set("1001", { sku: "CAMISETA-P-AZUL", available: 12 });
  mockBling.products.set("1002", { sku: "CANECA-300ML", available: 40 });
  mockStore.addVariant("CAMISETA-P-AZUL", "501", "9001", 15);
  mockStore.addVariant("CANECA-300ML", "502", "9002", 40);
  bling = mockBling;
  nuvemshop = mockStore;
  logger.info("rodando em modo DEMO com APIs simuladas", { produtos: ["1001", "1002"] });
}

const worker = new Worker(
  store,
  {
    [STOCK_JOB]: (payload, job) =>
      syncProductStock((payload as { productId: string }).productId, bling, nuvemshop, logger.child({ jobId: job.id })),
  },
  logger,
  { ...defaultRetryPolicy, maxAttempts: config.MAX_ATTEMPTS },
);

const app = createApp({
  store,
  logger,
  webhookSecret: config.BLING_WEBHOOK_SECRET,
  adminToken: config.ADMIN_TOKEN,
  onEnqueued: () => void worker.drain(),
});

const server = app.listen(config.PORT, () => {
  logger.info("servidor no ar", { port: config.PORT, mode: config.MODE });
  worker.start(config.WORKER_INTERVAL_MS);
});

// Desligamento limpo: para de aceitar requisições e deixa o job atual terminar.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    logger.info("desligando", { signal });
    worker.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10_000).unref();
  });
}
