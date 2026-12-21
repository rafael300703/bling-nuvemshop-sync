/**
 * Contratos que a regra de negócio enxerga. A sincronização não sabe se está
 * falando com a API real ou com um simulador: isso permite testar tudo sem
 * credenciais e trocar de plataforma (ex.: Tiny no lugar do Bling) mexendo
 * só em um adaptador.
 */
export interface ProductStock {
  productId: string;
  sku: string;
  /** Saldo disponível para venda (já descontadas reservas). */
  available: number;
}

export interface BlingApi {
  getProductStock(productId: string): Promise<ProductStock>;
}

export interface StoreVariant {
  productId: string;
  variantId: string;
  sku: string;
  stock: number | null;
}

export interface NuvemshopApi {
  findVariantBySku(sku: string): Promise<StoreVariant | null>;
  updateVariantStock(productId: string, variantId: string, stock: number): Promise<void>;
}
