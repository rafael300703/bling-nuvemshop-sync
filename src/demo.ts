/**
 * Demonstração completa em um comando: `npm run demo`.
 *
 * Sobe o servidor com APIs simuladas e dispara webhooks reais (HTTP + HMAC)
 * cobrindo os cenários que quebram integrações feitas às pressas:
 * duplicatas, rajadas, assinatura falsa, instabilidade da API, produto
 * inexistente e SKU que não está na loja.
 */
import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createApp, STOCK_JOB } from "./app.js";
import { MockBling, MockNuvemshop } from "./clients/mocks.js";
import { openDatabase, Store } from "./db.js";
import { createLogger } from "./logger.js";
import { Worker } from "./queue/worker.js";
import { syncProductStock } from "./sync/stockSync.js";

const SECRET = "demo-secret";
const logs: string[] = [];
const logger = createLogger("info", {}, (line) => logs.push(line));
const store = new Store(openDatabase(":memory:"));

const bling = new MockBling();
const nuvemshop = new MockNuvemshop();
bling.products.set("1001", { sku: "CAMISETA-P-AZUL", available: 12 });
bling.products.set("1002", { sku: "CANECA-300ML", available: 7 });
bling.products.set("1003", { sku: "BRINDE-INTERNO", available: 100 }); // não vendido online
nuvemshop.addVariant("CAMISETA-P-AZUL", "501", "9001", 15);
nuvemshop.addVariant("CANECA-300ML", "502", "9002", 40);

const worker = new Worker(
  store,
  { [STOCK_JOB]: (p) => syncProductStock((p as { productId: string }).productId, bling, nuvemshop, logger) },
  logger,
  { maxAttempts: 4, baseDelayMs: 50, maxDelayMs: 400 },
);

const app = createApp({ store, logger, webhookSecret: SECRET });
const server = app.listen(0);
await new Promise((r) => server.once("listening", r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

let seq = 0;
async function send(event: string, productId: string, opts: { eventId?: string; secret?: string } = {}) {
  const body = JSON.stringify({
    eventId: opts.eventId ?? `evt-${++seq}`,
    event,
    date: new Date().toISOString(),
    data: { produto: { id: Number(productId) } },
  });
  const sig = createHmac("sha256", opts.secret ?? SECRET).update(body).digest("hex");
  const res = await fetch(`${base}/webhooks/bling`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Bling-Signature-256": `sha256=${sig}` },
    body,
  });
  return `${res.status} ${((await res.json()) as { status?: string; error?: string }).status ?? ""}`.trim();
}

async function settle() {
  for (let i = 0; i < 100; i++) {
    await worker.drain();
    const s = store.stats();
    if (s.pending === 0 && s.running === 0) return;
    await new Promise((r) => setTimeout(r, 60));
  }
}

const line = (label: string, value: string) => console.log(`  ${label.padEnd(48)} ${value}`);
console.log("\n=== Demonstração: sincronização de estoque Bling → Nuvemshop ===\n");

console.log("1) Webhook normal");
line("estoque da camiseta mudou no Bling (12 un.)", await send("stock.updated", "1001", { eventId: "evt-A" }));

console.log("\n2) O Bling reenvia o MESMO evento (timeout de rede)");
line("reenvio do evt-A", await send("stock.updated", "1001", { eventId: "evt-A" }));

console.log("\n3) Rajada: 5 vendas da caneca em sequência");
for (let i = 0; i < 5; i++) line(`webhook ${i + 1} da caneca`, await send("stock.updated", "1002"));

console.log("\n4) Alguém tenta forjar um webhook");
line("assinatura com segredo errado", await send("stock.updated", "1001", { secret: "hacker" }));

await settle();

console.log("\n5) API do Bling instável (2 falhas seguidas, depois volta)");
bling.products.get("1001")!.available = 9;
bling.failNext = 2;
line("estoque da camiseta mudou para 9", await send("stock.updated", "1001"));
await settle();

console.log("\n6) Produto que não existe no Bling (erro permanente: não insiste)");
line("webhook do produto 9999", await send("stock.updated", "9999"));

console.log("\n7) Produto que não é vendido na loja online");
line("webhook do produto 1003", await send("stock.updated", "1003"));
await settle();

console.log("\n=== Resultado ===\n");
line("chamadas ao Bling", String(bling.calls));
line("atualizações feitas na Nuvemshop", JSON.stringify(nuvemshop.updates));
line("estoque final camiseta (esperado 9)", String(nuvemshop.variants.get("CAMISETA-P-AZUL")!.stock));
line("estoque final caneca (esperado 7)", String(nuvemshop.variants.get("CANECA-300ML")!.stock));
line("jobs por status", JSON.stringify(store.stats()));

const dead = store.listJobs("dead");
if (dead.length) {
  console.log("\n  Falhas definitivas (ficam visíveis em GET /admin/jobs?status=dead):");
  for (const j of dead) console.log(`   - job ${j.id} (${j.dedupe_key}): ${j.last_error}`);
}

console.log(`\n  ${logs.length} linhas de log estruturado geradas. Exemplos:`);
for (const l of logs.filter((l) => /nova tentativa|atualizado|duplicado|definitivamente/.test(l)).slice(0, 4)) {
  console.log("   " + l);
}
console.log();
server.close();
