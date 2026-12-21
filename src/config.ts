import { z } from "zod";

/**
 * Configuração lida das variáveis de ambiente e validada na inicialização.
 * Se algo obrigatório estiver faltando, o serviço nem sobe: melhor falhar
 * cedo do que sincronizar estoque errado em produção.
 */
const schema = z
  .object({
    PORT: z.coerce.number().int().positive().default(3000),
    DATABASE_PATH: z.string().default("./data/sync.db"),
    /** "demo" usa APIs simuladas em memória; "live" chama Bling e Nuvemshop de verdade. */
    MODE: z.enum(["demo", "live"]).default("demo"),
    LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),

    /** Segredo usado para validar a assinatura HMAC dos webhooks do Bling. */
    BLING_WEBHOOK_SECRET: z.string().min(1).default("demo-secret"),
    BLING_CLIENT_ID: z.string().optional(),
    BLING_CLIENT_SECRET: z.string().optional(),
    BLING_REFRESH_TOKEN: z.string().optional(),

    NUVEMSHOP_STORE_ID: z.string().optional(),
    NUVEMSHOP_ACCESS_TOKEN: z.string().optional(),
    NUVEMSHOP_USER_AGENT: z.string().default("bling-nuvemshop-sync (contato@exemplo.com)"),

    /** Protege as rotas /admin. Obrigatório em MODE=live. */
    ADMIN_TOKEN: z.string().optional(),

    /** Tentativas antes de mandar o job para a fila de falhas definitivas. */
    MAX_ATTEMPTS: z.coerce.number().int().min(1).default(6),
    WORKER_INTERVAL_MS: z.coerce.number().int().min(50).default(1000),
  })
  .superRefine((cfg, ctx) => {
    if (cfg.MODE !== "live") return;
    const required = [
      "BLING_CLIENT_ID",
      "BLING_CLIENT_SECRET",
      "BLING_REFRESH_TOKEN",
      "NUVEMSHOP_STORE_ID",
      "NUVEMSHOP_ACCESS_TOKEN",
      "ADMIN_TOKEN",
    ] as const;
    for (const key of required) {
      if (!cfg[key]) {
        ctx.addIssue({ code: "custom", path: [key], message: `${key} é obrigatório em MODE=live` });
      }
    }
    if (cfg.BLING_WEBHOOK_SECRET === "demo-secret") {
      ctx.addIssue({
        code: "custom",
        path: ["BLING_WEBHOOK_SECRET"],
        message: "defina um segredo real em MODE=live",
      });
    }
  });

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Configuração inválida:\n${issues}`);
  }
  return parsed.data;
}
