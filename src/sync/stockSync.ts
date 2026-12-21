import type { BlingApi, NuvemshopApi } from "../clients/types.js";
import type { Logger } from "../logger.js";

export type SyncResult =
  | { status: "updated"; sku: string; from: number | null; to: number }
  | { status: "unchanged"; sku: string; stock: number }
  | { status: "skipped"; sku: string; reason: string };

/**
 * Regra de negócio: leva o saldo ATUAL do Bling para a variante com o mesmo
 * SKU na Nuvemshop.
 *
 * Detalhe importante: o saldo é consultado no Bling na hora de processar, e
 * não copiado do webhook. Assim, se webhooks chegarem fora de ordem ou se
 * vários se acumularem, o resultado final é sempre o estoque correto.
 */
export async function syncProductStock(
  productId: string,
  bling: BlingApi,
  store: NuvemshopApi,
  logger: Logger,
): Promise<SyncResult> {
  const stock = await bling.getProductStock(productId);
  const variant = await store.findVariantBySku(stock.sku);

  if (!variant) {
    // Produto que não é vendido na loja online: não é erro, só não há o que fazer.
    logger.warn("SKU não encontrado na Nuvemshop, ignorando", { sku: stock.sku, blingProductId: productId });
    return { status: "skipped", sku: stock.sku, reason: "SKU não cadastrado na Nuvemshop" };
  }

  if (variant.stock === stock.available) {
    logger.debug("estoque já está igual, nada a fazer", { sku: stock.sku, stock: stock.available });
    return { status: "unchanged", sku: stock.sku, stock: stock.available };
  }

  const previous = variant.stock;
  await store.updateVariantStock(variant.productId, variant.variantId, stock.available);
  logger.info("estoque atualizado na Nuvemshop", { sku: stock.sku, from: previous, to: stock.available });
  return { status: "updated", sku: stock.sku, from: previous, to: stock.available };
}
