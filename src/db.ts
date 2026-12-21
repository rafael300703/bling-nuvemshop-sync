import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Persistência em SQLite (módulo nativo do Node 22, sem dependência externa).
 * Duas tabelas fazem todo o trabalho pesado de confiabilidade:
 *
 *  - webhook_events: guarda o ID de cada evento recebido. Se o Bling reenviar
 *    o mesmo evento (o que acontece em timeouts), ele é ignorado.
 *  - jobs: fila durável. Se o processo cair no meio, nada se perde: ao subir
 *    de novo, os jobs pendentes continuam de onde pararam.
 */
export type JobStatus = "pending" | "running" | "done" | "dead";

export interface Job {
  id: number;
  kind: string;
  dedupe_key: string;
  payload: string;
  status: JobStatus;
  attempts: number;
  next_run_at: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

export function openDatabase(path: string): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS webhook_events (
      event_id    TEXT PRIMARY KEY,
      event_type  TEXT NOT NULL,
      received_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS jobs (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      kind        TEXT NOT NULL,
      dedupe_key  TEXT NOT NULL,
      payload     TEXT NOT NULL,
      status      TEXT NOT NULL DEFAULT 'pending',
      attempts    INTEGER NOT NULL DEFAULT 0,
      next_run_at INTEGER NOT NULL,
      last_error  TEXT,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );

    -- Só pode existir UM job pendente por chave (ex.: "stock:12345").
    -- Dez webhooks seguidos do mesmo produto viram uma única sincronização.
    CREATE UNIQUE INDEX IF NOT EXISTS jobs_one_pending_per_key
      ON jobs (dedupe_key) WHERE status = 'pending';

    CREATE INDEX IF NOT EXISTS jobs_ready ON jobs (status, next_run_at);

    -- Guarda o refresh token do Bling, que muda a cada renovação.
    CREATE TABLE IF NOT EXISTS kv (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  return db;
}

export class Store {
  constructor(private readonly db: DatabaseSync) {}

  /** Executa várias operações como uma só: ou todas acontecem, ou nenhuma. */
  atomically<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Registra o evento. Retorna false se ele já tinha sido recebido antes. */
  recordEvent(eventId: string, eventType: string, now = Date.now()): boolean {
    const result = this.db
      .prepare(`INSERT INTO webhook_events (event_id, event_type, received_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING`)
      .run(eventId, eventType, now);
    return Number(result.changes) === 1;
  }

  /**
   * Enfileira um job. Se já existe um pendente com a mesma chave, não cria
   * outro (coalescência). Retorna true se criou um job novo.
   */
  enqueue(kind: string, dedupeKey: string, payload: unknown, now = Date.now()): boolean {
    const result = this.db
      .prepare(
        `INSERT INTO jobs (kind, dedupe_key, payload, status, attempts, next_run_at, created_at, updated_at)
         VALUES (?, ?, ?, 'pending', 0, ?, ?, ?)
         ON CONFLICT (dedupe_key) WHERE status = 'pending' DO NOTHING`,
      )
      .run(kind, dedupeKey, JSON.stringify(payload), now, now, now);
    return Number(result.changes) === 1;
  }

  /** Pega o próximo job pronto e marca como "running" de forma atômica. */
  claimNext(now = Date.now()): Job | undefined {
    const row = this.db
      .prepare(
        `UPDATE jobs SET status = 'running', attempts = attempts + 1, updated_at = ?
         WHERE id = (
           SELECT id FROM jobs WHERE status = 'pending' AND next_run_at <= ?
           ORDER BY next_run_at, id LIMIT 1
         )
         RETURNING *`,
      )
      .get(now, now);
    return row as Job | undefined;
  }

  complete(id: number, now = Date.now()): void {
    this.db.prepare(`UPDATE jobs SET status = 'done', last_error = NULL, updated_at = ? WHERE id = ?`).run(now, id);
  }

  /** Reagenda o job para nova tentativa ou, se esgotou, manda para "dead". */
  fail(job: Job, error: string, retryAt: number | null, now = Date.now()): void {
    if (retryAt === null) {
      this.db
        .prepare(`UPDATE jobs SET status = 'dead', last_error = ?, updated_at = ? WHERE id = ?`)
        .run(error, now, job.id);
      return;
    }
    // Se, enquanto este job rodava, chegou um evento novo do mesmo produto,
    // já existe outro pendente com a mesma chave: basta encerrar este.
    const pendingTwin = this.db
      .prepare(`SELECT id FROM jobs WHERE dedupe_key = ? AND status = 'pending' AND id <> ?`)
      .get(job.dedupe_key, job.id);
    if (pendingTwin) {
      this.db
        .prepare(`UPDATE jobs SET status = 'done', last_error = ?, updated_at = ? WHERE id = ?`)
        .run(`superseded: ${error}`, now, job.id);
      return;
    }
    this.db
      .prepare(`UPDATE jobs SET status = 'pending', last_error = ?, next_run_at = ?, updated_at = ? WHERE id = ?`)
      .run(error, retryAt, now, job.id);
  }

  /** Recupera jobs que ficaram "running" porque o processo caiu no meio. */
  recoverStuck(now = Date.now()): number {
    const result = this.db
      .prepare(
        `UPDATE jobs SET status = 'pending', next_run_at = ?, updated_at = ?
         WHERE status = 'running'
           AND NOT EXISTS (SELECT 1 FROM jobs j2 WHERE j2.dedupe_key = jobs.dedupe_key AND j2.status = 'pending')`,
      )
      .run(now, now);
    this.db.prepare(`UPDATE jobs SET status = 'done', updated_at = ? WHERE status = 'running'`).run(now);
    return Number(result.changes);
  }

  /** Recoloca na fila um job que tinha esgotado as tentativas. */
  retryDead(id: number, now = Date.now()): boolean {
    const result = this.db
      .prepare(
        `UPDATE jobs SET status = 'pending', attempts = 0, next_run_at = ?, updated_at = ?
         WHERE id = ? AND status = 'dead'
           AND NOT EXISTS (SELECT 1 FROM jobs j2 WHERE j2.dedupe_key = jobs.dedupe_key AND j2.status = 'pending')`,
      )
      .run(now, now, id);
    return Number(result.changes) === 1;
  }

  getValue(key: string): string | undefined {
    const row = this.db.prepare(`SELECT value FROM kv WHERE key = ?`).get(key) as { value: string } | undefined;
    return row?.value;
  }

  setValue(key: string, value: string): void {
    this.db
      .prepare(`INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`)
      .run(key, value);
  }

  stats(): Record<JobStatus, number> {
    const rows = this.db.prepare(`SELECT status, COUNT(*) AS n FROM jobs GROUP BY status`).all() as {
      status: JobStatus;
      n: number;
    }[];
    const out: Record<JobStatus, number> = { pending: 0, running: 0, done: 0, dead: 0 };
    for (const r of rows) out[r.status] = Number(r.n);
    return out;
  }

  listJobs(status?: JobStatus, limit = 50): Job[] {
    const sql = status
      ? `SELECT * FROM jobs WHERE status = ? ORDER BY id DESC LIMIT ?`
      : `SELECT * FROM jobs ORDER BY id DESC LIMIT ?`;
    const stmt = this.db.prepare(sql);
    return (status ? stmt.all(status, limit) : stmt.all(limit)) as unknown as Job[];
  }
}
