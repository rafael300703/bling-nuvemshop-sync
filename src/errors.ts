/**
 * A distinção mais importante de uma integração: o erro passa sozinho se
 * tentarmos de novo (rede, 429, 5xx) ou nunca vai passar (SKU inexistente,
 * 400, 404)? Retentar erro permanente só gasta cota de API e esconde o
 * problema; desistir de erro temporário perde venda.
 */
export class RetryableError extends Error {
  constructor(
    message: string,
    /** Quando a API informa (ex.: header Retry-After), respeitamos. */
    public readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "RetryableError";
  }
}

export class PermanentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentError";
  }
}

/** Converte uma resposta HTTP sem sucesso no tipo de erro certo. */
export function errorFromResponse(service: string, status: number, body: string, retryAfter?: string | null): Error {
  const snippet = body.slice(0, 300);
  if (status === 429 || status >= 500) {
    const seconds = retryAfter ? Number(retryAfter) : NaN;
    return new RetryableError(
      `${service} respondeu ${status}: ${snippet}`,
      Number.isFinite(seconds) ? seconds * 1000 : undefined,
    );
  }
  return new PermanentError(`${service} respondeu ${status}: ${snippet}`);
}
