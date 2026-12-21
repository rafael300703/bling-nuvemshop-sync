/**
 * Garante um intervalo mínimo entre chamadas, mesmo com várias chamadas
 * concorrentes: cada uma reserva o próximo "horário livre" antes de esperar.
 */
export class RateLimiter {
  private nextSlot = 0;

  constructor(
    private readonly minIntervalMs: number,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  async wait(): Promise<void> {
    const now = this.now();
    const slot = Math.max(now, this.nextSlot);
    this.nextSlot = slot + this.minIntervalMs;
    const delay = slot - now;
    if (delay > 0) await this.sleep(delay);
  }
}
