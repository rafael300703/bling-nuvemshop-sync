import { errorFromResponse, RetryableError } from "../errors.js";
import type { NuvemshopApi, StoreVariant } from "./types.js";

export interface NuvemshopHttpOptions {
  storeId: string;
  accessToken: string;
  userAgent: string;
  fetchFn?: typeof fetch;
  baseUrl?: string;
}

interface NsVariant {
  id: number;
  product_id: number;
  sku: string | null;
  stock: number | null;
}

/**
 * Cliente da API da Nuvemshop. Atenção a dois detalhes que costumam derrubar
 * integrações feitas às pressas: o header de autenticação se chama
 * "Authentication" (não "Authorization") e o User-Agent com contato é exigido.
 */
export class NuvemshopHttpClient implements NuvemshopApi {
  private readonly fetchFn: typeof fetch;
  private readonly baseUrl: string;

  constructor(private readonly opts: NuvemshopHttpOptions) {
    this.fetchFn = opts.fetchFn ?? fetch;
    this.baseUrl = (opts.baseUrl ?? "https://api.nuvemshop.com.br/v1") + `/${opts.storeId}`;
  }

  async findVariantBySku(sku: string): Promise<StoreVariant | null> {
    const res = await this.call(`/products/sku/${encodeURIComponent(sku)}`);
    if (res.status === 404) return null;
    if (!res.ok) throw errorFromResponse("Nuvemshop", res.status, await res.text(), res.headers.get("retry-after"));
    const product = (await res.json()) as { id: number; variants: NsVariant[] };
    const variant = product.variants.find((v) => (v.sku ?? "").trim() === sku);
    if (!variant) return null;
    return { productId: String(product.id), variantId: String(variant.id), sku, stock: variant.stock };
  }

  async updateVariantStock(productId: string, variantId: string, stock: number): Promise<void> {
    const res = await this.call(`/products/${productId}/variants/${variantId}`, {
      method: "PUT",
      body: JSON.stringify({ stock }),
    });
    if (!res.ok) throw errorFromResponse("Nuvemshop", res.status, await res.text(), res.headers.get("retry-after"));
  }

  private async call(path: string, init: RequestInit = {}): Promise<Response> {
    try {
      return await this.fetchFn(this.baseUrl + path, {
        ...init,
        headers: {
          Authentication: `bearer ${this.opts.accessToken}`,
          "User-Agent": this.opts.userAgent,
          "Content-Type": "application/json",
        },
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new RetryableError(`Falha de rede ao chamar a Nuvemshop: ${(err as Error).message}`);
    }
  }
}
