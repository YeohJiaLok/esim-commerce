import { Body, Controller, Delete, Get, Headers, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { ApiDoc } from './openapi.js';
import { RequireApiKey, ZodPipe } from '../common/http.js';
import { CatalogueService } from '../catalogue/catalogue.service.js';
import { planToMarkdown } from '../catalogue/grouping/report.js';
import { ListingService } from '../catalogue/listing.service.js';
import { ChannelSyncService } from '../channels/channel-sync.service.js';
import { LedgerService } from '../ledger/ledger.service.js';
import { FulfilmentService } from '../orders/fulfilment.service.js';
import { OrdersQueryService } from '../orders/orders-query.service.js';
import { PricingService } from '../pricing/pricing.service.js';
import { JobQueue } from '../jobs/job-queue.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { RefundService } from '../refunds/refund.service.js';
import { ReportsService, type GroupBy } from '../reports/reports.service.js';
import { OpsAlerts } from '../safeguards/ops-alerts.js';
import { ProviderAccountService } from '../safeguards/provider-account.service.js';
import { ReconciliationService } from '../safeguards/reconciliation.service.js';

const channel = z.enum(['WEBSITE', 'SHOPEE', 'LAZADA']);
const marketplace = z.enum(['SHOPEE', 'LAZADA']);
const decimal = z.string().regex(/^\d+(\.\d+)?$/);
const money = z.string().regex(/^\d+(\.\d{1,2})?$/);
/** A decimal above zero (markup, exchange rate): 0 would make every price RM 0.00. */
/** A listing title someone typed: the same rule for the draft check, create and rename. */
const listingTitle = z.string().trim().min(5, 'A listing title needs at least 5 characters').max(255);
const positiveDecimal = decimal.refine((v) => Number(v) > 0, 'Must be greater than 0');
const dateRange = z.object({
  from: z.coerce.date().default(() => new Date(Date.now() - 30 * 86_400_000)),
  to: z.coerce.date().default(() => new Date(Date.now() + 86_400_000)),
});

const actorOf = (h?: string) => (h && h.trim() ? h.trim().slice(0, 100) : 'admin');

/** Back-office API (x-api-key: ADMIN_API_KEY). `x-actor` names the person for the audit log. */
@Controller('admin')
@RequireApiKey('admin')
export class AdminController {
  constructor(
    private readonly catalogue: CatalogueService,
    private readonly listings: ListingService,
    private readonly pricing: PricingService,
    private readonly orders: OrdersQueryService,
    private readonly fulfilment: FulfilmentService,
    private readonly refunds: RefundService,
    private readonly ledger: LedgerService,
    private readonly reports: ReportsService,
    private readonly sync: ChannelSyncService,
    private readonly prisma: PrismaService,
    private readonly account: ProviderAccountService,
    private readonly reconciliation: ReconciliationService,
    private readonly alerts: OpsAlerts,
    private readonly jobs: JobQueue,
  ) {}

  // ---- catalogue & listings ---------------------------------------------------

  @Post('catalogue/sync')
  @ApiDoc('Pull the provider catalogue (all pages) and reprice changed products')
  syncCatalogue() {
    return this.catalogue.syncFromProvider();
  }

  /** Dry run: the grouping the engine would produce now. ?format=markdown for a table. */
  @Get('listings/plan')
  @ApiDoc('Dry-run the listing grouping for a channel', { description: 'format=markdown returns the plan as a table.' })
  async plan(@Query(new ZodPipe(z.object({ channel, format: z.enum(['json', 'markdown']).default('json') }))) q: { channel: z.infer<typeof channel>; format: 'json' | 'markdown' }) {
    const { plan } = await this.listings.plan(q.channel);
    return q.format === 'markdown' ? { markdown: planToMarkdown(plan) } : plan;
  }

  @Get('listings/preview')
  @ApiDoc('What applying the grouping plan now would change (listings created / changed / archived, SKUs added / moved)')
  preview(@Query(new ZodPipe(z.object({ channel }))) q: { channel: z.infer<typeof channel> }) {
    return this.listings.preview(q.channel);
  }

  @Post('listings/apply')
  @ApiDoc('Write the grouping plan for a channel (idempotent upsert)')
  apply(@Body(new ZodPipe(z.object({ channel }))) b: { channel: z.infer<typeof channel> }, @Headers('x-actor') actor?: string) {
    return this.listings.applyPlan(b.channel, actorOf(actor));
  }

  @Post('listings/publish')
  @ApiDoc('Create/update the marketplace listings (tiers and SKUs)')
  publish(@Body(new ZodPipe(z.object({ channel: marketplace }))) b: { channel: 'SHOPEE' | 'LAZADA' }) {
    return this.listings.publish(b.channel);
  }

  @Get('listings')
  @ApiDoc('Listings with variations, prices and sync status')
  list(@Query(new ZodPipe(z.object({ channel: channel.optional(), destination: z.string().optional(), includeArchived: z.stringbool().optional() }))) q: { channel?: z.infer<typeof channel>; destination?: string; includeArchived?: boolean }) {
    return this.listings.list({ channel: q.channel, destinationId: q.destination, includeArchived: q.includeArchived });
  }

  @Get('listings/grid')
  @ApiDoc('Grouping grid for the visualiser: every product placed in its listing (or dropped, with the reason), with price, cost and break-even')
  grid(@Query(new ZodPipe(z.object({ channel }))) q: { channel: z.infer<typeof channel> }) {
    return this.listings.grid(q.channel);
  }

  @Post('listings/draft')
  @ApiDoc('Dry-run a hand-built listing: the listing it would be, every rule it breaks, and how the engine would regroup the rest of its destination')
  draft(@Body(new ZodPipe(z.object({ channel, productCodes: z.array(z.string().min(1)).max(500), title: listingTitle.nullable().optional(), listingId: z.uuid().optional() }))) b: { channel: z.infer<typeof channel>; productCodes: string[]; title?: string | null; listingId?: string }) {
    return this.listings.draft(b.channel, b.productCodes, { title: b.title, listingId: b.listingId });
  }

  /** Build a listing by hand from chosen products. It is pinned; the rest of its destination is regrouped. */
  @Post('listings')
  @ApiDoc('Create a listing by hand (pinned); the engine regroups the rest of its destination in the same transaction', { description: '422 with every broken rule (SKU limit, price ratio, mixed destinations, products pinned elsewhere).' })
  createListing(@Body(new ZodPipe(z.object({ channel, productCodes: z.array(z.string().min(1)).min(1).max(500), title: listingTitle.nullable().optional() }))) b: { channel: z.infer<typeof channel>; productCodes: string[]; title?: string | null }, @Headers('x-actor') actor?: string) {
    return this.listings.createManual(b.channel, b.productCodes, b.title ?? null, actorOf(actor));
  }

  @Put('listings/:id/products')
  @ApiDoc('Change the products of a pinned listing; the engine regroups what it lets go')
  setListingProducts(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(z.object({ productCodes: z.array(z.string().min(1)).min(1).max(500) }))) b: { productCodes: string[] }, @Headers('x-actor') actor?: string) {
    return this.listings.setPinnedProducts(id, b.productCodes, actorOf(actor));
  }

  @Put('listings/:id/pinned')
  @ApiDoc('Pin a listing (the engine keeps it exactly as it is) or unpin it (the engine regroups its products)')
  setListingPinned(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(z.object({ pinned: z.boolean() }))) b: { pinned: boolean }, @Headers('x-actor') actor?: string) {
    return this.listings.setPinned(id, b.pinned, actorOf(actor));
  }

  @Delete('listings/:id')
  @ApiDoc('Delete a hand-built listing (archived for order history; its products go back to the engine)')
  deleteListing(@Param('id', ParseUUIDPipe) id: string, @Headers('x-actor') actor?: string) {
    return this.listings.deleteManual(id, actorOf(actor));
  }

  /** Rename a listing; { "title": null } restores the generated title. Pushed to a published marketplace item. */
  @Patch('listings/:id')
  @ApiDoc('Rename a listing (null restores the generated title); kept across regrouping and pushed to the marketplace')
  rename(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(z.object({ title: listingTitle.nullable() }))) b: { title: string | null }, @Headers('x-actor') actor?: string) {
    return this.listings.rename(id, b.title, actorOf(actor));
  }

  /** Stop or resume selling one SKU on its channel (marketplace stock 0; website checkout refuses it). */
  @Put('variations/:id/on-sale')
  @ApiDoc('Stop or resume selling one SKU on its channel', { description: 'The SKU keeps its slot in the listing; marketplaces get stock 0 for it by a job.' })
  setOnSale(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(z.object({ onSale: z.boolean(), reason: z.string().max(500).optional() }))) b: { onSale: boolean; reason?: string }, @Headers('x-actor') actor?: string) {
    return this.listings.setSelling(id, b.onSale, actorOf(actor), b.reason);
  }

  // ---- pricing ----------------------------------------------------------------

  @Get('pricing/rules')
  @ApiDoc('Pricing rules (latest first)')
  rules() {
    return this.pricing.listRules();
  }

  /** New markup / FX rule (global when channel is null); reprices and pushes. */
  @Post('pricing/rules')
  @ApiDoc('Add a markup / FX rule (global or per channel); reprices and queues marketplace pushes', { description: 'Refused with 422 when it would breach a Shopee 7x listing range, or price SKUs below break-even after channel fees (unless acknowledgeLoss).' })
  setRule(@Body(new ZodPipe(z.object({ channel: channel.nullable().default(null), markup: positiveDecimal, usdToMyr: positiveDecimal, acknowledgeLoss: z.boolean().optional() }))) b: { channel: z.infer<typeof channel> | null; markup: string; usdToMyr: string; acknowledgeLoss?: boolean }, @Headers('x-actor') actor?: string) {
    return this.pricing.setRule(b, actorOf(actor));
  }

  /** Active SKUs priced below break-even after channel fees (pricing leak report). */
  @Get('pricing/below-break-even')
  @ApiDoc('Active SKUs priced below break-even after channel fees')
  belowBreakEven(@Query(new ZodPipe(z.object({ channel: channel.optional() }))) q: { channel?: z.infer<typeof channel> }) {
    return this.pricing.belowBreakEven(q.channel);
  }

  /** Admin price for one variation on its channel; { "priceMyr": null } clears it. */
  @Put('variations/:id/price')
  @ApiDoc('Override the price of one variation on its channel (null clears)', { description: 'Checked against the channel listing limits and break-even; pushed to the marketplace by a job.' })
  setPrice(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(z.object({ priceMyr: money.nullable(), acknowledgeLoss: z.boolean().optional() }))) b: { priceMyr: string | null; acknowledgeLoss?: boolean }, @Headers('x-actor') actor?: string) {
    return this.pricing.setOverride(id, b.priceMyr, actorOf(actor), { acknowledgeLoss: b.acknowledgeLoss });
  }

  // ---- orders -------------------------------------------------------------------

  @Get('orders')
  @ApiDoc('Orders, newest first (cursor pagination)')
  listOrders(@Query(new ZodPipe(z.object({
    channel: channel.optional(),
    status: z.enum(['RECEIVED', 'FULFILLING', 'FULFILLED', 'PARTIALLY_FAILED', 'FAILED', 'CANCELLED']).optional(),
    needsAttention: z.stringbool().optional(),
    take: z.coerce.number().int().min(1).max(200).default(50),
    cursor: z.uuid().optional(),
  }))) q: Parameters<OrdersQueryService['list']>[0]) {
    return this.orders.list(q);
  }

  @Get('orders/:id')
  @ApiDoc('Order detail: items, eSIM units, purchase attempts, deliveries, refunds')
  getOrder(@Param('id', ParseUUIDPipe) id: string) {
    return this.orders.view(id, 'admin');
  }

  /** Profit of one order, with every ledger line and where it came from. */
  @Get('orders/:id/profit')
  @ApiDoc('Profit of one order with every ledger line and its source')
  profit(@Param('id', ParseUUIDPipe) id: string) {
    return this.ledger.orderProfit(id);
  }

  @Post('orders/:id/retry-failed')
  @ApiDoc('Re-queue the failed eSIM units of an order')
  async retryFailed(@Param('id', ParseUUIDPipe) id: string, @Headers('x-actor') actor?: string) {
    return { requeued: await this.fulfilment.retryFailed(id, actorOf(actor)) };
  }

  // ---- refunds ------------------------------------------------------------------

  @Post('refunds/:id/decision')
  @ApiDoc('Approve (optionally adjusting amounts per eSIM) or reject a website refund')
  decide(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(z.object({ approve: z.boolean(), lines: z.array(z.object({ lineId: z.uuid(), buyerRefundMyr: money })).optional(), note: z.string().max(500).optional() }))) b: { approve: boolean; lines?: { lineId: string; buyerRefundMyr: string }[]; note?: string },
    @Headers('x-actor') actor?: string,
  ) {
    return this.refunds.decide(id, b, actorOf(actor));
  }

  /** Refunded eSIMs still to be claimed from the provider (manual process). */
  @Get('refunds/provider-credits/pending')
  @ApiDoc('Refunded eSIMs whose provider credit is still to be claimed')
  pendingCredits() {
    return this.refunds.pendingProviderCredits();
  }

  /** Record what the provider credited back for one refunded eSIM (can be 0). */
  @Post('refund-lines/:id/provider-credit')
  @ApiDoc('Record the credit the provider gave back for one refunded eSIM')
  providerCredit(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(z.object({ amountUsd: money, ticketRef: z.string().max(100).optional(), note: z.string().max(500).optional() }))) b: { amountUsd: string; ticketRef?: string; note?: string },
    @Headers('x-actor') actor?: string,
  ) {
    return this.refunds.recordProviderCredit(id, b, actorOf(actor));
  }

  // ---- reports & ops --------------------------------------------------------------

  @Get('reports/profit')
  @ApiDoc('Profit report grouped by any of day, channel, destination')
  profitReport(@Query(new ZodPipe(dateRange.extend({ groupBy: z.string().default('day,channel') }))) q: { from: Date; to: Date; groupBy: string }) {
    const groupBy = q.groupBy.split(',').map((s) => s.trim()).filter((s): s is GroupBy => ['day', 'channel', 'destination'].includes(s));
    return this.reports.profit({ from: q.from, to: q.to, groupBy });
  }

  @Get('reports/refunds')
  @ApiDoc('Refund report by destination: rate, buyer refunds, provider credits, leakage')
  refundReport(@Query(new ZodPipe(dateRange)) q: { from: Date; to: Date }) {
    return this.reports.refunds(q);
  }

  /** Run a marketplace poll now (normally every 5 minutes). */
  @Post('marketplaces/:channel/poll')
  @ApiDoc('Poll a marketplace for new/changed orders and returns now')
  poll(@Param('channel', new ZodPipe(marketplace)) ch: 'SHOPEE' | 'LAZADA') {
    return this.sync.poll(ch);
  }

  // ---- safeguards -------------------------------------------------------------------

  /** Provider account: purchasing paused?, last balance, purchases waiting. */
  @Get('provider/status')
  @ApiDoc('Provider account: circuit breaker state, last balance, purchases waiting')
  providerStatus() {
    return this.account.status();
  }

  @Post('provider/check-balance')
  @ApiDoc('Read the provider balance now (resumes purchasing if it was paused and money is back)')
  checkBalance() {
    return this.account.checkBalance();
  }

  /** Manual override of the circuit breaker (normally resumes by itself after a top-up). */
  @Post('provider/resume')
  @ApiDoc('Manually resume eSIM purchasing (audited)')
  resume(@Body(new ZodPipe(z.object({ reason: z.string().min(1).max(500) }))) b: { reason: string }, @Headers('x-actor') actor?: string) {
    return this.account.resume(actorOf(actor), b.reason);
  }

  @Get('reconciliation/issues')
  @ApiDoc('Discrepancies between the provider, our eSIM units and our ledger')
  reconciliationIssues(@Query(new ZodPipe(z.object({ status: z.enum(['OPEN', 'RESOLVED']).optional() }))) q: { status?: 'OPEN' | 'RESOLVED' }) {
    return this.reconciliation.list(q.status);
  }

  /** Run the provider reconciliation now (normally daily), optionally over a given window. */
  @Post('reconciliation/run')
  @ApiDoc('Run the provider reconciliation now (normally daily)')
  runReconciliation(@Body(new ZodPipe(z.object({ from: z.coerce.date().optional(), to: z.coerce.date().optional() }))) b: { from?: Date; to?: Date }) {
    return this.reconciliation.run(b.from && b.to ? { from: b.from, to: b.to } : undefined);
  }

  @Post('reconciliation/issues/:id/resolve')
  @ApiDoc('Resolve a reconciliation issue with a note (audited)')
  resolveIssue(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(z.object({ note: z.string().min(1).max(1000) }))) b: { note: string }, @Headers('x-actor') actor?: string) {
    return this.reconciliation.resolve(id, actorOf(actor), b.note);
  }

  /** Latest operational alerts, from every process (API, workers, scripts). */
  @Get('alerts')
  @ApiDoc('Latest operational alerts (newest first)')
  recentAlerts(@Query(new ZodPipe(z.object({ take: z.coerce.number().int().min(1).max(500).default(100) }))) q: { take: number }) {
    return this.alerts.list(q.take);
  }

  /** Jobs that gave up (DEAD) or keep failing: the ops inbox. */
  @Get('jobs/problems')
  @ApiDoc('Dead or repeatedly failing jobs')
  problems() {
    return this.prisma.job.findMany({
      where: { OR: [{ status: 'DEAD' }, { status: 'PENDING', attempts: { gte: 3 } }] },
      orderBy: { updatedAt: 'desc' },
      take: 100,
    });
  }

  /** Run a DEAD job again once its cause is fixed (audited). */
  @Post('jobs/:id/retry')
  @ApiDoc('Retry a DEAD job (fresh attempts, due now)')
  retryJob(@Param('id', ParseUUIDPipe) id: string, @Headers('x-actor') actor?: string) {
    return this.jobs.retry(id, actorOf(actor));
  }
}
