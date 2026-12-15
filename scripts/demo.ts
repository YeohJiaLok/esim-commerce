/**
 * Narrated walkthrough of the brief's scenarios against the seeded database, with the
 * in-process provider and marketplace fakes (INTEGRATION_MODE=mock).
 *
 *   npm run setup      (runs it once, on a fresh database)
 *   npm run demo       (any time after: adds another day)
 *
 * Every run uses fresh order numbers, so it can be repeated.
 */
import { createContext } from './bootstrap.js';

const app = await createContext();
const { PrismaService } = await import('../src/prisma/prisma.service.js');
const { JobQueue, JobType } = await import('../src/jobs/job-queue.service.js');
const { MockProvider } = await import('../src/provider/mock-provider.js');
const { FakeShopeeApi } = await import('../src/channels/shopee/fake-shopee.api.js');
const { FakeLazadaApi } = await import('../src/channels/lazada/fake-lazada.api.js');
const { ChannelSyncService } = await import('../src/channels/channel-sync.service.js');
const { OrderIngestionService } = await import('../src/orders/order-ingestion.service.js');
const { RefundService } = await import('../src/refunds/refund.service.js');
const { LedgerService } = await import('../src/ledger/ledger.service.js');
const { ReportsService } = await import('../src/reports/reports.service.js');
const { OrdersQueryService } = await import('../src/orders/orders-query.service.js');
const { PricingService } = await import('../src/pricing/pricing.service.js');
const { ReconciliationService } = await import('../src/safeguards/reconciliation.service.js');
const { ProviderAccountService } = await import('../src/safeguards/provider-account.service.js');
const { OpsAlerts } = await import('../src/safeguards/ops-alerts.js');
const { CatalogueService } = await import('../src/catalogue/catalogue.service.js');
const { ListingService } = await import('../src/catalogue/listing.service.js');
const { providerProductSchema } = await import('../src/catalogue/provider-product.schema.js');
const { readFileSync } = await import('node:fs');

const prisma = app.get(PrismaService);
const jobs = app.get(JobQueue);
const provider = app.get(MockProvider);
const shopee = app.get(FakeShopeeApi);
const lazada = app.get(FakeLazadaApi);
const sync = app.get(ChannelSyncService);
const refunds = app.get(RefundService);
const ledger = app.get(LedgerService);
const ordersQuery = app.get(OrdersQueryService);
provider.autoEmit = false;

// `npm run setup` passes --if-empty: it loads the demo once, on a fresh mock-mode database,
// so the console opens on a trading day. Re-running setup then changes nothing.
if (process.argv.includes('--if-empty')) {
  const { AppConfig } = await import('../src/config/app-config.js');
  const reason = !app.get(AppConfig).isMock ? 'live integrations' : (await prisma.order.count()) > 0 ? 'orders already on file' : null;
  if (reason) {
    console.log(`Demo data not loaded (${reason}). Run \`npm run demo\` to add another day.`);
    await app.close();
    process.exit(0);
  }
}

const run = Date.now().toString(36).toUpperCase();
const h = (s: string) => console.log(`\n\x1b[1m== ${s} ==\x1b[0m`);
const say = (s: string) => console.log(`   ${s}`);

async function settle() {
  for (let i = 0; i < 20; i++) {
    const n = (await jobs.drain()) + (await provider.flushWebhooks());
    if (n === 0) return;
  }
}
async function unitsOf(orderId: string) {
  return prisma.esimUnit.findMany({ where: { orderId }, orderBy: { channelOrderNo: 'asc' } });
}
async function showProfit(orderId: string) {
  const p = await ledger.orderProfit(orderId);
  const s = p.summary;
  say(`profit ${p.orderNumber} [${p.settlementStatus}]: revenue ${s.revenue}, fees ${s.channelFees}, buyer refunds ${s.buyerRefunds}, provider cost ${s.providerCost}, provider credits ${s.providerCredits} => PROFIT MYR ${s.profit} (${s.marginPct ?? '-'}%)`);
}
const variation = (channel: 'WEBSITE' | 'SHOPEE' | 'LAZADA', sellerSku: string) =>
  prisma.listingVariation.findUniqueOrThrow({ where: { channel_sellerSku: { channel, sellerSku } }, include: { listing: true } });

try {
  // ---------------------------------------------------------------------------
  h('1. Website order: 2 x China 1GB/day 4 days + 1 x Thailand 10GB 7 days');
  const cn = await variation('WEBSITE', 'ES-CN-D-1GB-4D');
  const th = await variation('WEBSITE', 'ES-TH-P-10GB-7D');
  const ingest = app.get(OrderIngestionService);
  const webOrder = {
    channel: 'WEBSITE' as const, externalOrderId: `DEMO-${run}`, externalStatus: 'PAID', buyerEmail: 'traveller@example.com', placedAt: new Date(),
    buyerPaidMyr: cn.priceMyr.times(2).plus(th.priceMyr).toFixed(2),
    items: [
      { externalItemId: 'l1', sellerSku: cn.sellerSku, quantity: 2, unitPriceMyr: cn.priceMyr.toFixed(2) },
      { externalItemId: 'l2', sellerSku: th.sellerSku, quantity: 1, unitPriceMyr: th.priceMyr.toFixed(2) },
    ],
  };
  const { orderId: webId } = await ingest.ingest(webOrder);
  say(`order received, ${(await unitsOf(webId)).length} eSIM units queued (one provider order each)`);
  await jobs.drain();
  say(`provider create calls: ${provider.createCalls.length}; units now ${(await unitsOf(webId)).map((u) => u.status).join(', ')} (waiting for webhook eventType=1)`);
  await settle();
  for (const u of await unitsOf(webId)) say(`${u.channelOrderNo}: ${u.status} iccid=${u.iccid} qr=${u.qrCode?.slice(0, 40)}...`);

  h('2. Duplicates: same order again + provider webhook replayed');
  const again = await ingest.ingest(webOrder);
  await provider.replay(0);
  await settle();
  say(`re-ingest returned created=${again.created}; eSIMs bought for this order so far: ${provider.esimsBought} (still 3)`);
  await showProfit(webId);

  // ---------------------------------------------------------------------------
  h('3. Shopee: push -> order re-read -> 2 eSIMs -> shipped -> escrow settles');
  const sv = await variation('SHOPEE', 'ES-VN-D-2GB-5D');
  const sn = `${run}SHP`;
  const price = Number(sv.priceMyr);
  shopee.addOrder({
    order_sn: sn, order_status: 'READY_TO_SHIP', total_amount: price * 2, buyer_username: 'demo_buyer',
    item_list: [{ item_id: Number(sv.listing.externalItemId), model_id: Number(sv.externalModelId), model_sku: sv.sellerSku, model_quantity_purchased: 2, model_original_price: price }],
  });
  const { raw, authorization } = shopee.orderStatusPush(sn, 'READY_TO_SHIP');
  say(`push signature valid: ${await sync.receivePush('SHOPEE', Buffer.from(raw), { authorization })}`);
  await settle();
  const shpOrder = await prisma.order.findFirstOrThrow({ where: { channel: 'SHOPEE', externalOrderId: sn } });
  say(`order ${shpOrder.orderNumber}: ${shpOrder.status}; shipped on Shopee: ${shopee.shipped.includes(sn)}`);
  await showProfit(shpOrder.id);
  const gross = price * 2;
  shopee.escrow.set(sn, { escrow_amount: +(gross * 0.86).toFixed(2), original_price: gross, commission_fee: +(gross * 0.1).toFixed(2), service_fee: +(gross * 0.02).toFixed(2), seller_transaction_fee: +(gross * 0.02).toFixed(2) });
  await sync.syncSettlement(shpOrder.id);
  await showProfit(shpOrder.id);

  // ---------------------------------------------------------------------------
  h('4. Refund case 1: website buyer cancels before installing');
  const { orderId: r1 } = await ingest.ingest({ ...webOrder, externalOrderId: `DEMO-${run}-R1`, items: [webOrder.items[1]!], buyerPaidMyr: th.priceMyr.toFixed(2) });
  await settle();
  const req = await refunds.requestWebsiteRefund(r1, { requestId: `RQ-${run}`, reason: 'Trip cancelled' });
  const line1 = await prisma.refundLine.findFirstOrThrow({ where: { refundId: req.id } });
  say(`refund requested: usage=${line1.usageAtRefund}, suggested buyer refund MYR ${line1.buyerRefundMyr.toFixed(2)} (${line1.note})`);
  await refunds.decide(req.id, { approve: true }, 'demo-admin');
  const view = await ordersQuery.view(r1, 'buyer');
  say(`after approval the buyer sees: status=${view.esims[0]!.status}, qrCode=${view.esims[0]!.qrCode}`);
  const cost1 = (await unitsOf(r1))[0]!.costUsd!.toFixed(2);
  await refunds.recordProviderCredit(line1.id, { amountUsd: cost1, ticketRef: 'PRV-DEMO-1' }, 'demo-admin');
  say(`provider credited the full USD ${cost1} (recorded by admin)`);
  await showProfit(r1);

  h('5. Refund case 2: Shopee return after a few days of use');
  const sn2 = `${run}SHP2`;
  shopee.addOrder({
    order_sn: sn2, order_status: 'READY_TO_SHIP', total_amount: price,
    item_list: [{ item_id: Number(sv.listing.externalItemId), model_id: Number(sv.externalModelId), model_sku: sv.sellerSku, model_quantity_purchased: 1, model_original_price: price }],
  });
  await sync.syncOrder('SHOPEE', sn2);
  await settle();
  const o2 = await prisma.order.findFirstOrThrow({ where: { externalOrderId: sn2 } });
  const [u2] = await unitsOf(o2.id);
  await provider.emitProfileState(u2!.iccid!, 'Enabled');
  await provider.emitOrderStatus(u2!.providerOrderNo!, 'INUSE');
  await settle();
  shopee.addReturn({ return_sn: `RET-${run}`, order_sn: sn2, status: 'ACCEPTED', refund_amount: +(price * 0.4).toFixed(2), reason: 'Poor coverage', item: [{ item_id: Number(sv.listing.externalItemId), model_id: Number(sv.externalModelId), amount: 1, variation_sku: sv.sellerSku }] });
  await sync.syncRefund('SHOPEE', sn2, `RET-${run}`);
  const line2 = await prisma.refundLine.findFirstOrThrow({ where: { unitId: u2!.id } });
  say(`Shopee refunded the buyer MYR ${line2.buyerRefundMyr.toFixed(2)}; eSIM was ${line2.usageAtRefund}`);
  await refunds.recordProviderCredit(line2.id, { amountUsd: (Number(u2!.costUsd) * 0.25).toFixed(2), ticketRef: 'PRV-DEMO-2' }, 'demo-admin');
  say(`provider credited only 25% of the cost back`);
  await showProfit(o2.id);

  h('6. Refund case 3: Lazada order of 3 eSIMs, buyer refunds 1');
  const lv = await variation('LAZADA', 'ES-SG-P-5GB-7D');
  const lzId = `${run}LZ`;
  lazada.addOrder(lzId, [{ sku: lv.sellerSku, price: lv.priceMyr.toFixed(2), qty: 3 }]);
  await sync.syncOrder('LAZADA', lzId);
  await settle();
  const lzItems = lazada.items.get(lzId)!;
  lazada.addReverse({ reverse_order_id: `REV-${run}`, trade_order_id: lzId, reverse_order_lines: [{ trade_order_line_id: String(lzItems[0]!.order_item_id), refund_amount: lv.priceMyr.toFixed(2), reverse_status: 'REFUND_SUCCESS' }] });
  await sync.syncRefund('LAZADA', lzId, `REV-${run}`);
  const lzOrder = await prisma.order.findFirstOrThrow({ where: { externalOrderId: lzId } });
  for (const u of await unitsOf(lzOrder.id)) say(`${u.channelOrderNo} (lazada item ${u.externalLineRef}): ${u.status}`);
  await showProfit(lzOrder.id);

  // ---------------------------------------------------------------------------
  h('7. Pricing: an admin override on Shopee is pushed; one below break-even is refused');
  const pricing = app.get(PricingService);
  const target = await variation('SHOPEE', 'ES-CN-D-1GB-5D');
  await pricing.setOverride(target.id, target.priceMyr.plus(1).toFixed(2), 'demo-admin');
  await jobs.drain();
  say(`pushed to Shopee update_price: ${JSON.stringify(shopee.priceUpdates.at(-1))}`);
  await pricing.setOverride(target.id, '0.50', 'demo-admin').catch((e: Error & { details?: unknown }) => say(`refused: ${e.message} ${JSON.stringify(e.details)}`));
  await pricing.setOverride(target.id, null, 'demo-admin');
  await jobs.drain();

  // ---------------------------------------------------------------------------
  // The fake marketplaces live in this process only, so every payout has to land before
  // the demo exits; otherwise a server started later would poll for settlements it can't see.
  h('8. Payout: Shopee and Lazada settle the remaining orders, fees and refunds become final');
  const returned = +(price * 0.4).toFixed(2);
  shopee.escrow.set(sn2, {
    escrow_amount: +(price * 0.86 - returned).toFixed(2), original_price: price, commission_fee: +(price * 0.1).toFixed(2),
    service_fee: +(price * 0.02).toFixed(2), seller_transaction_fee: +(price * 0.02).toFixed(2), seller_return_refund: returned,
  });
  const lzGross = Number(lv.priceMyr) * 3;
  lazada.finance.set(lzId, [
    { transaction_number: `${run}-1`, fee_name: 'Item Price Credit', amount: lzGross.toFixed(2), order_no: lzId },
    { transaction_number: `${run}-2`, fee_name: 'Commission', amount: (-lzGross * 0.08).toFixed(2), order_no: lzId },
    { transaction_number: `${run}-3`, fee_name: 'Payment Fee', amount: (-lzGross * 0.02).toFixed(2), order_no: lzId },
    { transaction_number: `${run}-4`, fee_name: 'Reversal Item Price', amount: (-Number(lv.priceMyr)).toFixed(2), order_no: lzId },
  ]);
  say(`settlement polls brought forward: ${await jobs.wake(JobType.SYNC_SETTLEMENT)}`);
  await settle();
  await showProfit(o2.id);
  await showProfit(lzOrder.id);
  const waiting = await prisma.job.count({ where: { type: JobType.SYNC_SETTLEMENT, status: { in: ['PENDING', 'RUNNING'] } } });
  say(`settlement polls still waiting: ${waiting}`);

  // ---------------------------------------------------------------------------
  // Things that go wrong on a normal trading day. Each leaves a trace in the console's
  // Safeguards page (alerts, job problems, prices below break-even) and Listings page.
  h('9. Pricing incidents: Shopee refuses a price, a provider cost rise strands a campaign price');
  const listingsSvc = app.get(ListingService);
  const catalogue = app.get(CatalogueService);
  // a) Flash Sale lock. The admin lowers a price while Shopee runs a Flash Sale on that model.
  const fs = await variation('SHOPEE', 'ES-SG-P-10GB-7D');
  await pricing.setOverride(fs.id, null, 'demo-admin');
  await jobs.drain();
  const fsRule = (await variation('SHOPEE', 'ES-SG-P-10GB-7D')).priceMyr;
  shopee.priceLocks.set(Number(fs.externalModelId), 'Model is in an ongoing Flash Sale; the price cannot be changed until the promotion ends');
  await pricing.setOverride(fs.id, fsRule.minus(1).toFixed(2), 'ops.aina');
  await jobs.drain();
  const dead = await prisma.job.findFirst({ where: { type: JobType.PUSH_LISTING_PRICES, status: 'DEAD' }, orderBy: { updatedAt: 'desc' } });
  say(`Shopee refused RM ${fsRule.minus(1).toFixed(2)} for ${fs.sellerSku}: job ${dead?.status} after ${dead?.attempts} attempt (no pointless retries); console: Safeguards > Job problems > Retry once the sale ends`);
  // b) Campaign price set by an admin, then the provider raises its cost by 35%.
  const fileList = (JSON.parse(readFileSync('data/provider-products.json', 'utf8')) as { data: { list: { productCode: string }[] } }).data.list;
  const camp = await variation('SHOPEE', 'ES-CN-P-10GB-30D');
  const campProduct = await prisma.providerProduct.findUniqueOrThrow({ where: { id: camp.providerProductId } });
  const original = providerProductSchema.parse(fileList.find((p) => p.productCode === campProduct.productCode));
  await catalogue.upsert([original], { fullSnapshot: false }); // back to list price (repeat runs)
  await pricing.setOverride(camp.id, null, 'demo-admin');
  const campRule = (await variation('SHOPEE', 'ES-CN-P-10GB-30D')).priceMyr;
  const campaign = campRule.floor().minus(0.1).toFixed(2);
  await pricing.setOverride(camp.id, campaign, 'marketing.daniel');
  await jobs.drain();
  say(`campaign price for ${camp.sellerSku}: RM ${campaign} (rule price RM ${campRule.toFixed(2)})`);
  const costSync = await catalogue.upsert([{ ...original, netPrice: (Number(original.netPrice) * 1.35).toFixed(2) }], { fullSnapshot: false });
  await jobs.drain();
  const below = await pricing.belowBreakEven('SHOPEE');
  say(`provider raised ${original.productCode} from USD ${original.netPrice} to USD ${(Number(original.netPrice) * 1.35).toFixed(2)}: ${costSync.variationsRepriced} rule prices followed; the campaign price did not`);
  for (const b of below) say(`below break-even: ${b.sellerSku} RM ${b.priceMyr} < RM ${b.breakEvenPriceMyr}, loses RM ${(-Number(b.estimatedProfitMyr)).toFixed(2)} per sale`);

  h('10. Catalogue edits: a hand-built listing, a listing renamed for search, a SKU taken off sale');
  // The engine trims Hong Kong's long-tail durations from Shopee. Marketing wants them
  // back as one "long-stay" listing: built by hand, pinned, and published.
  const longStayTitle = 'Hong Kong & Macau Long-Stay eSIM 1-3GB/Day, 11-14 Days | Instant QR';
  const existing = await prisma.listing.findFirst({ where: { channel: 'SHOPEE', pinned: true, status: 'ACTIVE', titleOverride: longStayTitle } });
  if (existing) say(`hand-built listing already there: "${longStayTitle}"`);
  else {
    const codes = (await prisma.providerProduct.findMany({
      where: { status: 'ACTIVE', destinationId: 'HK-MO', productType: 'DAILY_PACK', allowanceMb: { in: [1024, 2048, 3072] }, usagePeriodDays: { in: [11, 13, 14] } },
      select: { productCode: true },
    })).map((p) => p.productCode);
    const draft = await listingsSvc.draft('SHOPEE', codes, { title: longStayTitle });
    say(`dry run: ${draft.listing!.skus} SKUs, price ratio ${draft.listing!.priceRatio}x (limit 7x), valid=${draft.valid}; Hong Kong day passes go from ${draft.group!.listingsBefore} to ${draft.group!.listingsAfter} listings`);
    const made = await listingsSvc.createManual('SHOPEE', codes, longStayTitle, 'marketing.daniel');
    const pub = await listingsSvc.publish('SHOPEE');
    say(`created and pinned "${made.title}"; published to Shopee: ${pub.published}`);
  }
  const vn = await variation('SHOPEE', 'ES-VN-D-2GB-5D');
  const renamed = await listingsSvc.rename(vn.listingId, 'Vietnam eSIM 1-3GB/Day, 4-10 Days | Instant QR Code | Viettel 4G/5G', 'marketing.daniel');
  const off = await variation('SHOPEE', 'ES-TH-D-UNL-9D');
  await listingsSvc.setSelling(off.id, false, 'ops.aina', 'Provider reports AIS network maintenance in Bangkok');
  await jobs.drain();
  say(`renamed listing: "${renamed.title}" (generated title kept for regrouping)`);
  say(`off sale: ${off.sellerSku} on Shopee (stock 0 pushed: ${shopee.itemUpdates.some((u) => u.path.endsWith('update_stock'))})`);

  h('11. Provider account runs dry: purchasing pauses itself, resumes after the top-up');
  const account = app.get(ProviderAccountService);
  provider.balanceUsd = '182.40';
  await account.checkBalance();
  say('balance USD 182.40: low-balance warning raised');
  provider.injectFault({ kind: 'business', subCode: '4010' });
  const { orderId: dryId } = await ingest.ingest({ ...webOrder, externalOrderId: `DEMO-${run}-DRY`, items: [webOrder.items[0]!], buyerPaidMyr: cn.priceMyr.times(2).toFixed(2) });
  await jobs.drain();
  say(`order DEMO-${run}-DRY: provider answered 4010 (balance too low); purchasing paused: ${(await account.state()).purchasingPaused}; units waiting: ${(await unitsOf(dryId)).map((u) => u.status).join(', ')}`);
  provider.balanceUsd = '10000.00';
  const probe = await account.checkBalance();
  await settle();
  say(`finance topped up: resumed=${probe.resumed}; units now ${(await unitsOf(dryId)).map((u) => u.status).join(', ')}`);

  // ---------------------------------------------------------------------------
  h('12. Reconciliation: the provider charged for eSIMs our books do not show');
  // Two things that happen in real life. Both are left OPEN so the console's Safeguards
  // page has real discrepancies to show and resolve.
  const lostNo = provider.addOrphanOrder(`LOST-${run}`);
  say(`provider order ${lostNo}: a create call went through at the provider, but its response and webhook never reached us`);
  const [dupUnit] = await unitsOf(webId);
  const dupNo = provider.addOrphanOrder(dupUnit!.channelOrderNo);
  say(`provider order ${dupNo}: a second eSIM for ${dupUnit!.channelOrderNo}, which the buyer already has`);
  const recon = await app.get(ReconciliationService).run({ from: new Date(Date.now() - 3 * 3600_000), to: new Date(Date.now() + 3600_000) });
  say(`scanned ${recon.providerOrdersScanned} provider orders; new issues: ${JSON.stringify(recon.newIssues)}; open: ${recon.openIssues}`);
  for (const i of await app.get(ReconciliationService).list('OPEN')) {
    say(`${i.kind} ${i.reference}: MYR ${i.amountMyr ?? '-'} at stake. ${(i.details as { action?: string }).action ?? ''}`);
  }
  say('open the console, Safeguards: both are listed with the money at stake; "Resolve…" records what was done');

  h('13. Report: profit by channel x destination (all demo runs so far)');
  const report = await app.get(ReportsService).profit({ from: new Date(Date.now() - 86_400_000), to: new Date(Date.now() + 86_400_000), groupBy: ['channel', 'destination'] });
  console.table(report.rows);
  const rr = await app.get(ReportsService).refunds({ from: new Date(Date.now() - 86_400_000), to: new Date(Date.now() + 86_400_000) });
  console.table(rr.rows);
  const alerts = await app.get(OpsAlerts).list(10);
  say(`alerts on file (newest first): ${alerts.map((a) => a.code).join(', ')}`);
} finally {
  await app.get(OpsAlerts).flush();
  await app.close();
}
