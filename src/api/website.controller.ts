import { Body, Controller, Get, HttpCode, Param, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { ApiDoc } from './openapi.js';
import { RequireApiKey, ZodPipe } from '../common/http.js';
import { dec, sum } from '../common/money.js';
import { ValidationError } from '../common/errors.js';
import { ListingService } from '../catalogue/listing.service.js';
import { OrderIngestionService } from '../orders/order-ingestion.service.js';
import { OrdersQueryService } from '../orders/orders-query.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { RefundService } from '../refunds/refund.service.js';

const money = z.string().regex(/^\d+(\.\d{1,2})?$/, 'MYR amount, e.g. "17.28"');

const placeOrderSchema = z.object({
  /** The website's own order id: our idempotency key for this order. */
  reference: z.string().min(1).max(60).regex(/^[A-Za-z0-9-]+$/),
  buyer: z.object({ name: z.string().max(200).optional(), email: z.email() }),
  items: z.array(z.object({ sku: z.string().min(1), quantity: z.number().int().min(1).max(20) })).min(1).max(20),
  /** What the payment gateway captured; may be below list price (discount codes). */
  amountPaidMyr: money,
  paymentRef: z.string().max(100).optional(),
});

const refundSchema = z.object({
  requestId: z.string().min(1).max(60),
  unitIds: z.array(z.uuid()).min(1).optional(),
  reason: z.string().max(500).optional(),
});

/** API called by our own website backend (x-api-key: WEBSITE_API_KEY). */
@Controller('website')
@RequireApiKey('website')
export class WebsiteController {
  constructor(
    private readonly ingestion: OrderIngestionService,
    private readonly orders: OrdersQueryService,
    private readonly refunds: RefundService,
    private readonly listings: ListingService,
    private readonly prisma: PrismaService,
  ) {}

  @Get('listings')
  @ApiDoc('Website listings and prices')
  async shop(@Query('destination') destination?: string) {
    return this.listings.list({ channel: 'WEBSITE', destinationId: destination, onSaleOnly: true });
  }

  /**
   * Place a paid order. Idempotent on `reference`: a retry returns the same order
   * with 200 instead of 201, and never buys a second set of eSIMs.
   */
  @Post('orders')
  @ApiDoc('Place a paid order (idempotent on reference: 201 new, 200 existing)', { description: 'Prices are taken from our listings, never from the request.' })
  async placeOrder(@Body(new ZodPipe(placeOrderSchema)) body: z.infer<typeof placeOrderSchema>, @Res({ passthrough: true }) res: Response) {
    // Server-side prices: the website cannot set its own price.
    const variations = await this.prisma.listingVariation.findMany({
      where: { channel: 'WEBSITE', sellerSku: { in: body.items.map((i) => i.sku) }, isActive: true, delistedAt: null, listing: { status: 'ACTIVE' } },
    });
    const bySku = new Map(variations.map((v) => [v.sellerSku, v]));
    const missing = body.items.filter((i) => !bySku.has(i.sku)).map((i) => i.sku);
    if (missing.length) throw new ValidationError(`Unknown or unavailable SKU(s): ${missing.join(', ')}`);
    const subtotal = sum(body.items.map((i) => bySku.get(i.sku)!.priceMyr.times(i.quantity)));
    if (dec(body.amountPaidMyr).greaterThan(subtotal)) {
      throw new ValidationError(`amountPaidMyr ${body.amountPaidMyr} exceeds the order total ${subtotal.toFixed(2)}`);
    }

    const { orderId, created } = await this.ingestion.ingest({
      channel: 'WEBSITE',
      externalOrderId: body.reference,
      externalStatus: 'PAID',
      buyerName: body.buyer.name ?? null,
      buyerEmail: body.buyer.email,
      placedAt: new Date(),
      buyerPaidMyr: body.amountPaidMyr,
      items: body.items.map((i, idx) => ({ externalItemId: `${body.reference}-${idx + 1}`, sellerSku: i.sku, quantity: i.quantity, unitPriceMyr: bySku.get(i.sku)!.priceMyr.toFixed(2) })),
      raw: { paymentRef: body.paymentRef ?? null },
    });
    res.status(created ? 201 : 200);
    return this.orders.view(orderId, 'buyer');
  }

  @Get('orders/:reference')
  @ApiDoc('Order and its eSIMs (QR only once delivered, never for refunded eSIMs)')
  async getOrder(@Param('reference') reference: string) {
    return this.orders.byExternal('WEBSITE', reference, 'buyer');
  }

  /** Buyer asks for a refund (whole order, or specific eSIMs); an admin decides. */
  @Post('orders/:reference/refunds')
  @ApiDoc('Buyer refund request for the whole order or specific eSIMs')
  @HttpCode(201)
  async requestRefund(@Param('reference') reference: string, @Body(new ZodPipe(refundSchema)) body: z.infer<typeof refundSchema>) {
    const order = await this.orders.byExternal('WEBSITE', reference, 'buyer');
    await this.refunds.requestWebsiteRefund(order.id, body);
    return this.orders.view(order.id, 'buyer');
  }
}
