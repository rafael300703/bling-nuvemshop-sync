import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp, STOCK_JOB } from "./app.js";
import { BlingHttpClient } from "./clients/bling.js";
import { MockBling, MockNuvemshop } from "./clients/mocks.js";
import { RateLimiter } from "./clients/rateLimiter.js";
import { openDatabase, Store } from "./db.js";
import { createLogger } from "./logger.js";
import { nextRetryDelay, Worker } from "./queue/worker.js";
import { syncProductStock } from "./sync/stockSync.js";
import { verifySignature } from "./webhooks/bling.js";

const SECRET = "test-secret";
const silent = createLogger("error", {}, () => {});

function setup() {
  const store = new Store(openDatabase(":memory:"));
  const bling = new MockBling();
  const shop = new MockNuvemshop();
  bling.products.set("1", { sku: "SKU-1", available: 5 });
  shop.addVariant("SKU-1", "p1", "v1", 10);
  // Relógio falso um pouco à frente do real: jobs enfileirados agora já estão prontos.
  let clock = Date.now() + 1000;
  const worker = new Worker(
    store,
    { [STOCK_JOB]: (p) => syncProductStock((p as { productId: string }).productId, bling, shop, silent) },
    silent,
    { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 10_000 },
    () => clock,
  );
  return { store, bling, shop, worker, advance: (ms: number) => (clock += ms), now: () => clock };
}

describe("assinatura do webhook", () => {
  const body = Buffer.from('{"eventId":"1"}');
  const sig = createHmac("sha256", SECRET).update(body).digest("hex");

  it("aceita assinatura correta, com ou sem prefixo sha256=", () => {
    expect(verifySignature(body, `sha256=${sig}`, SECRET)).toBe(true);
    expect(verifySignature(body, sig, SECRET)).toBe(true);
  });

  it("rejeita assinatura errada, ausente ou de outro corpo", () => {
    expect(verifySignature(body, "sha256=abc", SECRET)).toBe(false);
    expect(verifySignature(body, undefined, SECRET)).toBe(false);
    expect(verifySignature(Buffer.from('{"eventId":"2"}'), sig, SECRET)).toBe(false);
  });
});

describe("rota de webhook", () => {
  let server: Server;
  let base: string;
  let ctx: ReturnType<typeof setup>;

  beforeEach(async () => {
    ctx = setup();
    server = createApp({ store: ctx.store, logger: silent, webhookSecret: SECRET }).listen(0);
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(() => void server.close());

  async function post(payload: object, secret = SECRET) {
    const body = JSON.stringify(payload);
    const sig = createHmac("sha256", secret).update(body).digest("hex");
    const res = await fetch(`${base}/webhooks/bling`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Bling-Signature-256": `sha256=${sig}` },
      body,
    });
    return { status: res.status, body: (await res.json()) as { status?: string } };
  }

  const hook = (eventId: string, productId = 1, event = "stock.updated") => ({
    eventId,
    event,
    data: { produto: { id: productId } },
  });

  it("enfileira, ignora duplicata e agrupa rajadas do mesmo produto", async () => {
    expect((await post(hook("a"))).body.status).toBe("queued");
    expect((await post(hook("a"))).body.status).toBe("duplicate");
    expect((await post(hook("b"))).body.status).toBe("coalesced");
    expect(ctx.store.stats().pending).toBe(1);
  });

  it("rejeita assinatura inválida sem registrar nada", async () => {
    expect((await post(hook("x"), "outro")).status).toBe(401);
    expect(ctx.store.stats().pending).toBe(0);
  });

  it("rejeita payload sem eventId", async () => {
    expect((await post({ event: "stock.updated", data: {} })).status).toBe(400);
  });

  it("ignora eventos que não mexem em estoque", async () => {
    expect((await post(hook("c", 1, "order.created"))).body.status).toBe("ignored");
    expect(ctx.store.stats().pending).toBe(0);
  });
});

describe("worker e reprocessamento", () => {
  it("sincroniza o estoque do Bling para a Nuvemshop", async () => {
    const { store, shop, worker } = setup();
    store.enqueue(STOCK_JOB, "stock:1", { productId: "1" });
    await worker.drain();
    expect(shop.variants.get("SKU-1")!.stock).toBe(5);
    expect(store.stats().done).toBe(1);
  });

  it("tenta de novo após erro temporário e respeita o atraso", async () => {
    const { store, bling, shop, worker, advance } = setup();
    bling.failNext = 1;
    store.enqueue(STOCK_JOB, "stock:1", { productId: "1" });

    await worker.drain();
    expect(store.stats().pending).toBe(1);
    expect(shop.updates).toHaveLength(0);

    await worker.drain(); // ainda não chegou a hora
    expect(bling.calls).toBe(1);

    advance(5_000);
    await worker.drain();
    expect(shop.variants.get("SKU-1")!.stock).toBe(5);
    expect(store.stats().done).toBe(1);
  });

  it("não insiste em erro permanente", async () => {
    const { store, bling, worker } = setup();
    store.enqueue(STOCK_JOB, "stock:404", { productId: "404" });
    await worker.drain();
    expect(store.stats().dead).toBe(1);
    expect(bling.calls).toBe(1);
  });

  it("desiste após esgotar as tentativas e permite reprocessar manualmente", async () => {
    const { store, bling, worker, advance } = setup();
    bling.failNext = 99;
    store.enqueue(STOCK_JOB, "stock:1", { productId: "1" });
    for (let i = 0; i < 5; i++) {
      await worker.drain();
      advance(60_000);
    }
    expect(bling.calls).toBe(3);
    const [dead] = store.listJobs("dead");
    expect(dead).toBeDefined();

    bling.failNext = 0;
    expect(store.retryDead(dead!.id)).toBe(true);
    await worker.drain();
    expect(store.stats()).toMatchObject({ done: 1, dead: 0 });
  });

  it("recupera jobs presos em 'running' após uma queda", () => {
    const { store, now } = setup();
    store.enqueue(STOCK_JOB, "stock:1", { productId: "1" });
    store.claimNext(now());
    expect(store.stats().running).toBe(1);
    expect(store.recoverStuck(now())).toBe(1);
    expect(store.stats().pending).toBe(1);
  });
});

describe("regra de sincronização", () => {
  it("não chama a Nuvemshop quando o estoque já está igual", async () => {
    const { bling, shop } = setup();
    shop.variants.get("SKU-1")!.stock = 5;
    const result = await syncProductStock("1", bling, shop, silent);
    expect(result.status).toBe("unchanged");
    expect(shop.updates).toHaveLength(0);
  });

  it("ignora SKU que não existe na loja, sem erro", async () => {
    const { bling, shop } = setup();
    bling.products.set("2", { sku: "SO-NO-BLING", available: 3 });
    expect((await syncProductStock("2", bling, shop, silent)).status).toBe("skipped");
  });
});

describe("backoff e limite de requisições", () => {
  const policy = { maxAttempts: 6, baseDelayMs: 1000, maxDelayMs: 8000 };

  it("cresce exponencialmente até o teto", () => {
    const fixed = () => 0.5; // sem variação aleatória
    expect([1, 2, 3, 4, 5].map((a) => nextRetryDelay(a, policy, undefined, fixed))).toEqual([1000, 2000, 4000, 8000, 8000]);
  });

  it("respeita o Retry-After informado pela API", () => {
    expect(nextRetryDelay(1, policy, 30_000, () => 0.5)).toBe(30_000);
  });

  it("espaça chamadas concorrentes", async () => {
    let t = 0;
    const waits: number[] = [];
    const limiter = new RateLimiter(350, () => t, async (ms) => void waits.push(ms));
    await Promise.all([limiter.wait(), limiter.wait(), limiter.wait()]);
    expect(waits).toEqual([350, 700]);
  });
});

describe("cliente do Bling (OAuth)", () => {
  it("renova o token, salva o novo refresh token e repete após 401", async () => {
    const saved = new Map<string, string>();
    const calls: string[] = [];
    let tokenVersion = 0;
    const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      calls.push(u.replace("https://api.bling.com.br/Api/v3", ""));
      if (u.endsWith("/oauth/token")) {
        tokenVersion++;
        return Response.json({ access_token: `acc-${tokenVersion}`, refresh_token: `ref-${tokenVersion}` });
      }
      const auth = (init?.headers as Record<string, string>).Authorization;
      if (auth === "Bearer acc-1") return new Response("expired", { status: 401 });
      if (u.includes("/produtos/")) return Response.json({ data: { id: 7, codigo: "SKU-7" } });
      return Response.json({ data: [{ produto: { id: 7 }, saldoVirtualTotal: 4 }] });
    }) as typeof fetch;

    const client = new BlingHttpClient({
      clientId: "id",
      clientSecret: "secret",
      initialRefreshToken: "ref-0",
      storage: { getValue: (k) => saved.get(k), setValue: (k, v) => void saved.set(k, v) },
      logger: silent,
      fetchFn: fakeFetch,
      minIntervalMs: 0,
    });

    expect(await client.getProductStock("7")).toEqual({ productId: "7", sku: "SKU-7", available: 4 });
    expect(calls.filter((c) => c === "/oauth/token")).toHaveLength(2);
    expect(saved.get("bling.refresh_token")).toBe("ref-2");
  });
});
