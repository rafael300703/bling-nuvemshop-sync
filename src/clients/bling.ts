import { errorFromResponse, PermanentError, RetryableError } from "../errors.js";
import type { Logger } from "../logger.js";
import type { BlingApi, ProductStock } from "./types.js";
import { RateLimiter } from "./rateLimiter.js";

const BASE_URL = "https://api.bling.com.br/Api/v3";
const REFRESH_TOKEN_KEY = "bling.refresh_token";

export interface TokenStorage {
  getValue(key: string): string | undefined;
  setValue(key: string, value: string): void;
}

export interface BlingHttpOptions {
  clientId: string;
  clientSecret: string;
  initialRefreshToken: string;
  storage: TokenStorage;
  logger: Logger;
  fetchFn?: typeof fetch;
  /** O Bling limita a cerca de 3 requisições por segundo por conta. */
  minIntervalMs?: number;
}

/**
 * Cliente da API v3 do Bling.
 *
 * - OAuth2 com renovação automática do access token. O refresh token muda a
 *   cada renovação, então o novo é salvo no banco; senão, um restart depois
 *   da primeira renovação deixaria a integração sem acesso.
 * - Respeita o limite de requisições por segundo para não tomar 429.
 * - Os nomes dos campos do Bling ficam só neste arquivo.
 */
export class BlingHttpClient implements BlingApi {
  private accessToken: string | null = null;
  private refreshing: Promise<void> | null = null;
  private readonly limiter: RateLimiter;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly opts: BlingHttpOptions) {
    this.limiter = new RateLimiter(opts.minIntervalMs ?? 350);
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  async getProductStock(productId: string): Promise<ProductStock> {
    const product = await this.request<{ data: { id: number; codigo: string } }>(`/produtos/${encodeURIComponent(productId)}`);
    const sku = product.data.codigo?.trim();
    if (!sku) throw new PermanentError(`Produto ${productId} no Bling está sem código (SKU)`);

    const balances = await this.request<{
      data: { produto: { id: number }; saldoVirtualTotal: number }[];
    }>(`/estoques/saldos?idsProdutos[]=${encodeURIComponent(productId)}`);
    const entry = balances.data.find((b) => String(b.produto.id) === String(productId));
    if (!entry) throw new PermanentError(`Bling não retornou saldo para o produto ${productId}`);

    return { productId, sku, available: Math.max(0, Math.floor(entry.saldoVirtualTotal)) };
  }

  private async request<T>(path: string, retriedAuth = false): Promise<T> {
    if (!this.accessToken) await this.refreshAccessToken();
    await this.limiter.wait();

    let res: Response;
    try {
      res = await this.fetchFn(BASE_URL + path, {
        headers: { Authorization: `Bearer ${this.accessToken}`, Accept: "application/json" },
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new RetryableError(`Falha de rede ao chamar o Bling: ${(err as Error).message}`);
    }

    if (res.status === 401 && !retriedAuth) {
      this.opts.logger.info("access token do Bling expirou, renovando");
      this.accessToken = null;
      return this.request<T>(path, true);
    }
    if (!res.ok) throw errorFromResponse("Bling", res.status, await res.text(), res.headers.get("retry-after"));
    return (await res.json()) as T;
  }

  /** Várias requisições simultâneas compartilham uma única renovação. */
  private refreshAccessToken(): Promise<void> {
    this.refreshing ??= this.doRefresh().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async doRefresh(): Promise<void> {
    const refreshToken = this.opts.storage.getValue(REFRESH_TOKEN_KEY) ?? this.opts.initialRefreshToken;
    const basic = Buffer.from(`${this.opts.clientId}:${this.opts.clientSecret}`).toString("base64");
    let res: Response;
    try {
      res = await this.fetchFn(`${BASE_URL}/oauth/token`, {
        method: "POST",
        headers: {
          Authorization: `Basic ${basic}`,
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new RetryableError(`Falha de rede ao renovar token do Bling: ${(err as Error).message}`);
    }
    if (!res.ok) {
      const body = await res.text();
      // 400/401 aqui quase sempre é refresh token inválido: exige ação humana.
      if (res.status < 500 && res.status !== 429) {
        throw new PermanentError(`Não foi possível renovar o token do Bling (${res.status}). Autorize o app de novo. ${body.slice(0, 200)}`);
      }
      throw errorFromResponse("Bling OAuth", res.status, body, res.headers.get("retry-after"));
    }
    const json = (await res.json()) as { access_token: string; refresh_token: string };
    this.accessToken = json.access_token;
    this.opts.storage.setValue(REFRESH_TOKEN_KEY, json.refresh_token);
    this.opts.logger.info("token do Bling renovado");
  }
}
