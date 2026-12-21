import { PermanentError, RetryableError } from "../errors.js";
import type { BlingApi, NuvemshopApi, ProductStock, StoreVariant } from "./types.js";

/**
 * Simuladores em memória, usados no modo demo e nos testes. Permitem injetar
 * falhas (instabilidade, 429) para mostrar o reprocessamento funcionando.
 */
export class MockBling implements BlingApi {
  readonly products = new Map<string, { sku: string; available: number }>();
  calls = 0;
  /** Quantas das próximas chamadas devem falhar com erro temporário. */
  failNext = 0;

  async getProductStock(productId: string): Promise<ProductStock> {
    this.calls++;
    if (this.failNext > 0) {
      this.failNext--;
      throw new RetryableError("Bling respondeu 503: serviço instável (simulado)");
    }
    const p = this.products.get(productId);
    if (!p) throw new PermanentError(`Bling respondeu 404: produto ${productId} não existe (simulado)`);
    return { productId, sku: p.sku, available: p.available };
  }
}

export class MockNuvemshop implements NuvemshopApi {
  readonly variants = new Map<string, StoreVariant>();
  updates: { sku: string; stock: number }[] = [];
  failNext = 0;

  addVariant(sku: string, productId: string, variantId: string, stock: number | null = 0): void {
    this.variants.set(sku, { sku, productId, variantId, stock });
  }

  async findVariantBySku(sku: string): Promise<StoreVariant | null> {
    return this.variants.get(sku) ?? null;
  }

  async updateVariantStock(productId: string, variantId: string, stock: number): Promise<void> {
    if (this.failNext > 0) {
      this.failNext--;
      throw new RetryableError("Nuvemshop respondeu 429: muitas requisições (simulado)", 200);
    }
    for (const v of this.variants.values()) {
      if (v.productId === productId && v.variantId === variantId) {
        v.stock = stock;
        this.updates.push({ sku: v.sku, stock });
        return;
      }
    }
    throw new PermanentError(`Nuvemshop respondeu 404: variante ${variantId} não existe (simulado)`);
  }
}
