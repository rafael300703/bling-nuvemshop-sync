import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

/**
 * Formato do webhook do Bling (API v3). Os campos que usamos ficam isolados
 * aqui: se o Bling mudar o payload, só este arquivo muda.
 */
const webhookSchema = z.object({
  eventId: z.string().min(1),
  event: z.string().min(1),
  date: z.string().optional(),
  companyId: z.string().optional(),
  data: z.record(z.string(), z.unknown()),
});

export type BlingWebhook = z.infer<typeof webhookSchema>;

/** Eventos que podem mudar o saldo de um produto. */
const STOCK_EVENTS = new Set(["stock.created", "stock.updated", "stock.deleted", "virtual_stock.updated", "product.updated"]);

export function verifySignature(rawBody: Buffer, header: string | undefined, secret: string): boolean {
  if (!header) return false;
  const received = header.startsWith("sha256=") ? header.slice(7) : header;
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  const a = Buffer.from(received, "hex");
  const b = Buffer.from(expected, "hex");
  // timingSafeEqual evita que um atacante descubra a assinatura medindo tempo de resposta.
  return a.length === b.length && timingSafeEqual(a, b);
}

export function parseWebhook(body: unknown): BlingWebhook {
  return webhookSchema.parse(body);
}

/** Extrai o ID do produto afetado, ou null se o evento não mexe em estoque. */
export function productIdFromEvent(hook: BlingWebhook): string | null {
  if (!STOCK_EVENTS.has(hook.event)) return null;
  const data = hook.data as { produto?: { id?: unknown }; id?: unknown };
  const id = hook.event.startsWith("product.") ? data.id : data.produto?.id;
  return id === undefined || id === null || id === "" ? null : String(id);
}
