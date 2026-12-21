/**
 * Cria na loja demo da Nuvemshop os produtos de teste usados no sincronizador.
 * É idempotente: se o SKU já existe, pula.
 *
 * Uso: npx tsx scripts/seed-nuvemshop.ts   (lê NUVEMSHOP_STORE_ID, NUVEMSHOP_ACCESS_TOKEN e NUVEMSHOP_USER_AGENT do ambiente)
 */
const storeId = process.env.NUVEMSHOP_STORE_ID;
const token = process.env.NUVEMSHOP_ACCESS_TOKEN;
const userAgent = process.env.NUVEMSHOP_USER_AGENT;

if (!storeId || !token || !userAgent) {
  console.error("Defina NUVEMSHOP_STORE_ID, NUVEMSHOP_ACCESS_TOKEN e NUVEMSHOP_USER_AGENT.");
  process.exit(1);
}

const base = `https://api.nuvemshop.com.br/v1/${storeId}`;
const headers = { Authentication: `bearer ${token}`, "User-Agent": userAgent, "Content-Type": "application/json" };

// Os mesmos SKUs devem existir no Bling para o webhook casar os produtos.
const products = [
  { name: "Camiseta Básica Preta (teste)", sku: "RZ-CAM-PRETA-M", price: "59.90", stock: 10 },
  { name: "Caneca Cerâmica 300ml (teste)", sku: "RZ-CANECA-300", price: "34.90", stock: 25 },
  { name: "Boné Aba Curva (teste)", sku: "RZ-BONE-AZUL", price: "49.90", stock: 0 },
];

for (const p of products) {
  const existing = await fetch(`${base}/products/sku/${encodeURIComponent(p.sku)}`, { headers });
  if (existing.ok) {
    console.log(`= ${p.sku} já existe, pulando`);
    continue;
  }
  if (existing.status !== 404) {
    console.error(`! Erro ao consultar ${p.sku}: ${existing.status} ${await existing.text()}`);
    process.exit(1);
  }

  const res = await fetch(`${base}/products`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: { pt: p.name },
      published: false,
      variants: [{ sku: p.sku, price: p.price, stock: p.stock, stock_management: true }],
    }),
  });
  if (!res.ok) {
    console.error(`! Erro ao criar ${p.sku}: ${res.status} ${await res.text()}`);
    process.exit(1);
  }
  const created = (await res.json()) as { id: number };
  console.log(`+ ${p.sku} criado (produto ${created.id}, estoque ${p.stock})`);
}
