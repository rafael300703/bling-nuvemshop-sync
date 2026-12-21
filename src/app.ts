import express, { type NextFunction, type Request, type Response } from "express";
import { timingSafeEqual } from "node:crypto";
import { ZodError } from "zod";
import type { JobStatus, Store } from "./db.js";
import type { Logger } from "./logger.js";
import { parseWebhook, productIdFromEvent, verifySignature } from "./webhooks/bling.js";

export const STOCK_JOB = "sync-stock";

export interface AppDeps {
  store: Store;
  logger: Logger;
  webhookSecret: string;
  adminToken?: string;
  /** Chamado após enfileirar, para o worker não esperar o próximo ciclo. */
  onEnqueued?: () => void;
}

type RawRequest = Request & { rawBody?: Buffer };

/**
 * A rota de webhook só valida, registra e enfileira; responde em
 * milissegundos. O trabalho pesado (chamar APIs) fica com o worker. Se o
 * webhook esperasse a Nuvemshop responder, qualquer lentidão viraria timeout
 * e o Bling reenviaria o evento, multiplicando o problema.
 */
export function createApp({ store, logger, webhookSecret, adminToken, onEnqueued }: AppDeps) {
  const app = express();
  app.disable("x-powered-by");
  app.use(
    express.json({
      limit: "256kb",
      // Guarda o corpo original: a assinatura é calculada sobre os bytes exatos.
      verify: (req, _res, buf) => {
        (req as RawRequest).rawBody = buf;
      },
    }),
  );

  app.post("/webhooks/bling", (req: RawRequest, res) => {
    const signature = req.header("x-bling-signature-256");
    if (!req.rawBody || !verifySignature(req.rawBody, signature, webhookSecret)) {
      logger.warn("webhook com assinatura inválida rejeitado", { ip: req.ip });
      res.status(401).json({ error: "assinatura inválida" });
      return;
    }

    let hook;
    try {
      hook = parseWebhook(req.body);
    } catch (err) {
      res.status(400).json({ error: "payload inválido", details: err instanceof ZodError ? err.issues : undefined });
      return;
    }

    const log = logger.child({ eventId: hook.eventId, event: hook.event });
    const productId = productIdFromEvent(hook);

    // Registrar o evento e enfileirar acontecem juntos: se um falhar, o outro
    // é desfeito, e o reenvio do Bling não é confundido com duplicata.
    const outcome = store.atomically(() => {
      if (!store.recordEvent(hook.eventId, hook.event)) return "duplicate" as const;
      if (!productId) return "ignored" as const;
      return store.enqueue(STOCK_JOB, `stock:${productId}`, { productId }) ? ("queued" as const) : ("coalesced" as const);
    });

    if (outcome === "duplicate") {
      log.info("evento duplicado ignorado");
      res.status(200).json({ status: outcome });
      return;
    }
    if (outcome === "ignored") {
      log.debug("evento não afeta estoque, ignorado");
      res.status(200).json({ status: outcome });
      return;
    }

    log.info(outcome === "queued" ? "sincronização enfileirada" : "já havia sincronização pendente para o produto", {
      productId,
    });
    onEnqueued?.();
    res.status(202).json({ status: outcome });
  });

  app.get("/health", (_req, res) => {
    const jobs = store.stats();
    res.status(200).json({ status: "ok", jobs });
  });

  const admin = express.Router();
  admin.use((req, res, next) => {
    if (!adminToken) return next();
    const given = Buffer.from(req.header("authorization")?.replace(/^Bearer\s+/i, "") ?? "");
    const expected = Buffer.from(adminToken);
    if (given.length === expected.length && timingSafeEqual(given, expected)) return next();
    res.status(401).json({ error: "não autorizado" });
  });

  admin.get("/jobs", (req, res) => {
    const status = req.query.status as JobStatus | undefined;
    const valid = ["pending", "running", "done", "dead"];
    if (status && !valid.includes(status)) {
      res.status(400).json({ error: `status deve ser um de: ${valid.join(", ")}` });
      return;
    }
    res.json({ jobs: store.listJobs(status) });
  });

  admin.post("/jobs/:id/retry", (req, res) => {
    const ok = store.retryDead(Number(req.params.id));
    if (ok) onEnqueued?.();
    res.status(ok ? 202 : 404).json({ status: ok ? "requeued" : "não encontrado ou não está em falha definitiva" });
  });

  /** Ressincroniza um produto manualmente (útil para corrigir divergências). */
  admin.post("/resync/:productId", (req, res) => {
    const productId = req.params.productId;
    const created = store.enqueue(STOCK_JOB, `stock:${productId}`, { productId });
    onEnqueued?.();
    res.status(202).json({ status: created ? "queued" : "coalesced" });
  });

  app.use("/admin", admin);

  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    // JSON malformado cai aqui (antes da rota).
    if ((err as { type?: string }).type === "entity.parse.failed") {
      res.status(400).json({ error: "JSON inválido" });
      return;
    }
    logger.error("erro não tratado na requisição", { err });
    res.status(500).json({ error: "erro interno" });
  });

  return app;
}
