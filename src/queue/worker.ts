import type { Job, Store } from "../db.js";
import { PermanentError, RetryableError } from "../errors.js";
import type { Logger } from "../logger.js";

export type JobHandler = (payload: unknown, job: Job) => Promise<unknown>;

export interface RetryPolicy {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export const defaultRetryPolicy: RetryPolicy = { maxAttempts: 6, baseDelayMs: 5_000, maxDelayMs: 15 * 60_000 };

/**
 * Backoff exponencial com jitter: 5s, 10s, 20s, 40s... até 15 min, com
 * variação aleatória para que muitos jobs que falharam juntos não voltem
 * todos no mesmo segundo e derrubem a API de novo.
 */
export function nextRetryDelay(
  attempt: number,
  policy: RetryPolicy,
  retryAfterMs?: number,
  random: () => number = Math.random,
): number {
  const exp = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** Math.max(0, attempt - 1));
  const jittered = Math.round(exp * (0.8 + random() * 0.4));
  return Math.max(jittered, retryAfterMs ?? 0);
}

export class Worker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly store: Store,
    private readonly handlers: Record<string, JobHandler>,
    private readonly logger: Logger,
    private readonly policy: RetryPolicy = defaultRetryPolicy,
    private readonly now: () => number = Date.now,
  ) {}

  /** Processa todos os jobs prontos agora. Retorna quantos processou. */
  async drain(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let processed = 0;
    try {
      for (let job = this.store.claimNext(this.now()); job; job = this.store.claimNext(this.now())) {
        await this.process(job);
        processed++;
      }
    } finally {
      this.running = false;
    }
    return processed;
  }

  start(intervalMs: number): void {
    const recovered = this.store.recoverStuck(this.now());
    if (recovered > 0) this.logger.warn("jobs recuperados após reinício", { recovered });
    const tick = () => {
      this.drain()
        .catch((err) => this.logger.error("erro inesperado no worker", { err }))
        .finally(() => {
          if (this.timer) this.timer = setTimeout(tick, intervalMs);
        });
    };
    this.timer = setTimeout(tick, 0);
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private async process(job: Job): Promise<void> {
    const log = this.logger.child({ jobId: job.id, kind: job.kind, key: job.dedupe_key, attempt: job.attempts });
    const handler = this.handlers[job.kind];
    if (!handler) {
      this.store.fail(job, `nenhum handler para o tipo "${job.kind}"`, null, this.now());
      log.error("job sem handler, enviado para falhas definitivas");
      return;
    }

    const started = this.now();
    try {
      const result = await handler(JSON.parse(job.payload), job);
      this.store.complete(job.id, this.now());
      log.info("job concluído", { durationMs: this.now() - started, result });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      const permanent = error instanceof PermanentError;
      const exhausted = job.attempts >= this.policy.maxAttempts;

      if (permanent || exhausted) {
        this.store.fail(job, error.message, null, this.now());
        log.error("job falhou definitivamente", { reason: permanent ? "erro permanente" : "tentativas esgotadas", err: error });
        return;
      }

      const retryAfter = error instanceof RetryableError ? error.retryAfterMs : undefined;
      const delay = nextRetryDelay(job.attempts, this.policy, retryAfter);
      this.store.fail(job, error.message, this.now() + delay, this.now());
      log.warn("job falhou, nova tentativa agendada", { retryInMs: delay, err: error.message });
    }
  }
}
