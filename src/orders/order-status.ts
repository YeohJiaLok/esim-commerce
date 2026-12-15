import type { EsimStatus, OrderStatus } from '../generated/prisma/enums.js';
import type { Tx } from '../prisma/prisma.service.js';

/**
 * Order fulfilment status is derived from its units, never set by hand, so it cannot
 * drift. Refund state is reported separately (an order can be FULFILLED and partly
 * refunded at the same time).
 */
export function deriveOrderStatus(units: { status: EsimStatus; deliveredAt: Date | null }[]): OrderStatus {
  if (units.length === 0) return 'RECEIVED';
  const n = (s: EsimStatus) => units.filter((u) => u.status === s).length;
  if (units.every((u) => u.status === 'PENDING')) return 'RECEIVED';
  if (n('PENDING') + n('PURCHASING') + n('ISSUED') > 0) return 'FULFILLING';
  const everDelivered = units.some((u) => u.deliveredAt !== null);
  const failed = n('FAILED');
  if (failed > 0) return everDelivered ? 'PARTIALLY_FAILED' : 'FAILED';
  return everDelivered ? 'FULFILLED' : 'CANCELLED';
}

export async function recomputeOrderStatus(tx: Tx, orderId: string): Promise<OrderStatus> {
  const units = await tx.esimUnit.findMany({ where: { orderId }, select: { status: true, deliveredAt: true } });
  const status = deriveOrderStatus(units);
  await tx.order.update({ where: { id: orderId }, data: { status } });
  return status;
}
