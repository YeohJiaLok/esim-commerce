/**
 * The console, clicked through like an admin would, checked against what the server saved.
 *
 * The rule every dialog must keep: Cancel, Back, Close and Escape never write anything,
 * and the primary button (or Enter) writes exactly once.
 */
import { expect, test, type Page } from '@playwright/test';
import { adminGet, askDialog, bucket, cell, editDialog, gridCell, openBucket, settle, watchErrors, type Cell } from './support.js';

test.describe.configure({ mode: 'serial' });

let errors: string[] = [];
test.beforeEach(({ page }) => { errors = watchErrors(page); });
test.afterEach(() => { expect(errors, 'no script or console errors in the page').toEqual([]); });

/** A SKU on China · Day Pass that is listed, on sale and on the rule price. */
async function plainSku(page: Page): Promise<Cell> {
  const b = await bucket(page.request, 'China', 'DAILY_PACK');
  const c = b.cells.find((x) => x.listing && x.onSale && !x.overridden && x.sku);
  if (!c) throw new Error('no plain SKU');
  return c;
}
const sameSku = (page: Page, c: Cell) => cell(page.request, 'China', 'DAILY_PACK', c.sku!);

test.describe('SKU price dialog', () => {
  test('Cancel, Escape and a typed-but-cancelled price save nothing', async ({ page }) => {
    const before = await plainSku(page);
    await openBucket(page, 'China', 'Day Pass');

    await gridCell(page, before.label).click();
    await expect(editDialog(page)).toBeVisible();
    await expect(page.locator('#ed-save')).toBeDisabled(); // nothing typed yet: nothing to save
    await page.locator('#ed-p').fill('99.99');
    await expect(page.locator('#ed-save')).toBeEnabled();
    await editDialog(page).getByRole('button', { name: 'Cancel' }).click();
    await expect(editDialog(page)).toBeHidden();

    await gridCell(page, before.label).click();
    await expect(editDialog(page)).toBeVisible();
    await page.locator('#ed-p').fill('88.88');
    await page.keyboard.press('Escape');
    await expect(editDialog(page)).toBeHidden();

    await settle(page);
    const after = await sameSku(page, before);
    expect(after.priceMyr).toBe(before.priceMyr);
    expect(after.overridden).toBe(false);
  });

  test('Enter saves the typed price; "Use rule price" puts the rule price back', async ({ page }) => {
    const c = await plainSku(page);
    const price = (Number(c.rulePriceMyr) + 1).toFixed(2);
    await openBucket(page, 'China', 'Day Pass');

    await gridCell(page, c.label).click();
    await page.locator('#ed-p').fill(price);
    await page.locator('#ed-p').press('Enter');
    await expect(editDialog(page)).toBeHidden();
    await expect.poll(async () => (await sameSku(page, c)).priceMyr).toBe(price);
    expect((await sameSku(page, c)).overridden).toBe(true);

    await gridCell(page, c.label).click();
    await editDialog(page).getByRole('button', { name: 'Use rule price' }).click();
    await expect(editDialog(page)).toBeHidden();
    await expect.poll(async () => (await sameSku(page, c)).overridden).toBe(false);
    expect((await sameSku(page, c)).priceMyr).toBe(c.rulePriceMyr);
  });

  test('a price below break-even is refused until the loss is acknowledged', async ({ page }) => {
    const c = await plainSku(page);
    await openBucket(page, 'China', 'Day Pass');
    await gridCell(page, c.label).click();
    await page.locator('#ed-p').fill('1.00');
    await expect(page.locator('#ed-pv')).toContainText('below break-even');
    await page.locator('#ed-save').click();
    await expect(page.locator('#ed-err')).toContainText('Tick the box');
    await expect(editDialog(page)).toBeVisible();
    await editDialog(page).getByRole('button', { name: 'Cancel' }).click();
    await settle(page);
    expect((await sameSku(page, c)).priceMyr).toBe(c.priceMyr);
  });

  test('stop selling: cancelling the reason keeps the SKU on sale; confirming takes it off; resume puts it back', async ({ page }) => {
    const c = await plainSku(page);
    await openBucket(page, 'China', 'Day Pass');

    await gridCell(page, c.label).click();
    await editDialog(page).getByRole('button', { name: /Stop selling/ }).click();
    await expect(askDialog(page)).toBeVisible();
    await page.locator('#ask-v').fill('should not be saved');
    await askDialog(page).getByRole('button', { name: 'Cancel' }).click();
    await expect(askDialog(page)).toBeHidden();
    await settle(page);
    expect((await sameSku(page, c)).onSale).toBe(true);

    await gridCell(page, c.label).click();
    await editDialog(page).getByRole('button', { name: /Stop selling/ }).click();
    await page.locator('#ask-v').fill('E2E: supplier outage');
    await page.locator('#ask-ok').click();
    await expect.poll(async () => (await sameSku(page, c)).onSale).toBe(false);
    await expect(gridCell(page, c.label)).toHaveClass(/\boff\b/); // the grid shows it before we click again

    await gridCell(page, c.label).click();
    await editDialog(page).getByRole('button', { name: /Resume selling/ }).click();
    await expect.poll(async () => (await sameSku(page, c)).onSale).toBe(true);
    await expect(gridCell(page, c.label)).not.toHaveClass(/\boff\b/);
  });
});

test.describe('Listings', () => {
  test('rename: Cancel keeps the title, Save renames, an empty title restores the generated one', async ({ page }) => {
    const l = (await bucket(page.request, 'Singapore', 'DAILY_PACK')).listings[0]!;
    const title = async () => (await bucket(page.request, 'Singapore', 'DAILY_PACK')).listings.find((x) => x.id === l.id)!;
    await openBucket(page, 'Singapore', 'Day Pass');
    const rename = page.locator(`#gdetail .legend tr[data-l="${l.n}"] [data-act="rename"]`);

    await rename.click();
    await page.locator('#ask-v').fill('Should not be saved');
    await askDialog(page).getByRole('button', { name: 'Cancel' }).click();
    await settle(page);
    expect((await title()).title).toBe(l.title);

    await rename.click();
    await page.locator('#ask-v').fill('Singapore eSIM E2E Title');
    await page.locator('#ask-ok').click();
    await expect.poll(async () => (await title()).title).toBe('Singapore eSIM E2E Title');

    await rename.click();
    await page.locator('#ask-v').fill('');
    await page.locator('#ask-ok').click();
    await expect.poll(async () => (await title()).renamed).toBe(false);
    expect((await title()).title).toBe(l.generatedTitle);
  });

  test('pin is kept; Cancel on "Unpin?" keeps it pinned; confirming unpins', async ({ page }) => {
    const l = (await bucket(page.request, 'Singapore', 'DATA_PACK')).listings[0]!;
    const now = async () => (await bucket(page.request, 'Singapore', 'DATA_PACK')).listings.find((x) => x.id === l.id);
    await openBucket(page, 'Singapore', 'Data Plan');
    const row = page.locator(`#gdetail .legend tr[data-l="${l.n}"]`);

    await row.locator('[data-act="pin"]').click();
    await expect.poll(async () => (await now())?.pinned).toBe(true);

    await row.locator('[data-act="unpin"]').click();
    await expect(editDialog(page)).toContainText('Unpin this listing?');
    await editDialog(page).getByRole('button', { name: 'Cancel' }).click();
    await expect(editDialog(page)).toBeHidden();
    await settle(page);
    expect((await now())?.pinned).toBe(true);

    await row.locator('[data-act="unpin"]').click();
    await editDialog(page).getByRole('button', { name: 'Unpin and regroup' }).click();
    await expect.poll(async () => (await bucket(page.request, 'Singapore', 'DATA_PACK')).listings.some((x) => x.pinned)).toBe(false);
  });

  test('build a listing by hand: Back and Escape create nothing; Create does; Delete asks first', async ({ page }) => {
    const manual = async () => (await bucket(page.request, 'Thailand', 'DATA_PACK')).listings.filter((x) => x.manual);
    test.skip((await manual()).length > 0, 'Thailand · Data Plan already has a hand-built listing');
    await openBucket(page, 'Thailand', 'Data Plan');

    // Pick 2 × 2 SKUs by clicking.
    await page.locator('#compose').click();
    for (const label of ['1GB · 7 days', '1GB · 10 days', '3GB · 7 days', '3GB · 10 days']) await gridCell(page, label).click();
    await expect(page.locator('#cm-n .v')).toHaveText('4');
    await expect(page.locator('#cp-msg')).toHaveClass(/good/);

    // The confirm dialog's Back button must not create the listing.
    await page.locator('#cp-go').click();
    await expect(editDialog(page)).toContainText('New Shopee MY listing');
    await editDialog(page).getByRole('button', { name: 'Back' }).click();
    await expect(editDialog(page)).toBeHidden();
    await expect(page.locator('#cp')).toBeVisible(); // still composing
    // Enter in the title field submits, so Escape here must close without saving too.
    await page.locator('#cp-go').click();
    await page.keyboard.press('Escape');
    await expect(editDialog(page)).toBeHidden();
    await settle(page);
    expect(await manual()).toHaveLength(0);

    // Escape leaves compose mode.
    await page.keyboard.press('Escape');
    await expect(page.locator('#cp')).toBeHidden();

    // Create by dragging a rectangle. Compose mode scrolls its panel into view: let it settle
    // and measure the cells only then, as a person would see where they drag.
    await page.locator('#compose').click();
    await expect(page.locator('#cp')).toBeVisible();
    await page.waitForTimeout(400);
    await gridCell(page, '3GB · 10 days').scrollIntoViewIfNeeded();
    const from = await gridCell(page, '1GB · 7 days').boundingBox();
    const gridTop = (await page.locator('#gdetail .g').boundingBox())!.y;
    const to = await gridCell(page, '3GB · 10 days').boundingBox();
    await page.mouse.move(from!.x + from!.width / 2, from!.y + from!.height / 2);
    await page.mouse.down();
    // Nothing above the grid may change size when a drag starts: the cells must stay under the pointer.
    expect((await page.locator('#gdetail .g').boundingBox())!.y).toBeCloseTo(gridTop, 0);
    await page.mouse.move(to!.x + to!.width / 2, to!.y + to!.height / 2, { steps: 6 });
    await page.mouse.up();
    await expect(page.locator('#cm-n .v')).toHaveText('4');
    await expect(page.locator('#cp-msg')).toHaveClass(/good/);
    await page.locator('#cp-go').click();
    await page.locator('#cc-title').fill('Thailand eSIM 1-3GB, 7-10 Days | E2E');
    await editDialog(page).getByRole('button', { name: 'Create listing' }).click();
    await expect(editDialog(page)).toBeHidden();
    await expect.poll(async () => (await manual()).length).toBe(1);
    const created = (await manual())[0]!;
    expect(created.skus).toBe(4);
    expect(created.title).toBe('Thailand eSIM 1-3GB, 7-10 Days | E2E');
    expect(created.pinned).toBe(true);

    // Delete: Cancel keeps it.
    const row = page.locator(`#gdetail .legend tr[data-l="${created.n}"]`);
    await row.locator('[data-act="delete"]').click();
    await expect(editDialog(page)).toContainText('Delete this listing?');
    await editDialog(page).getByRole('button', { name: 'Cancel' }).click();
    await settle(page);
    expect(await manual()).toHaveLength(1);

    await row.locator('[data-act="delete"]').click();
    await editDialog(page).getByRole('button', { name: 'Delete listing' }).click();
    await expect.poll(async () => (await manual()).length).toBe(0);
  });

  test('regroup: Close applies nothing, and a plan that loads after the dialog was reused does not overwrite it', async ({ page }) => {
    const before = await adminGet<{ totals: { listings: number; skus: number } }>(page.request, '/admin/listings/grid?channel=SHOPEE');
    await openBucket(page, 'China', 'Day Pass');
    await page.locator('#regroup').click();
    await expect(editDialog(page)).toContainText('Regroup Shopee MY listings');
    await expect(page.locator('#rg-b')).not.toContainText('Could not');
    await expect(page.locator('#rg-b .alert')).toBeVisible();
    await editDialog(page).getByRole('button', { name: 'Close' }).click();
    await expect(editDialog(page)).toBeHidden();

    // Close at once, open a SKU: the late plan must not land in the SKU dialog.
    await page.locator('#regroup').click();
    await page.keyboard.press('Escape');
    const c = await plainSku(page);
    await gridCell(page, c.label).click();
    await page.waitForTimeout(1500);
    await expect(page.locator('#ed-p')).toBeVisible();
    await expect(editDialog(page)).not.toContainText('Regroup');
    await editDialog(page).getByRole('button', { name: 'Cancel' }).click();

    await settle(page);
    const after = await adminGet<{ totals: { listings: number; skus: number } }>(page.request, '/admin/listings/grid?channel=SHOPEE');
    expect(after.totals).toEqual(before.totals);
  });
});

test.describe('Safeguards', () => {
  test('resolving a discrepancy: Cancel keeps it open; a note resolves it', async ({ page }) => {
    const open = () => adminGet<{ id: string }[]>(page.request, '/admin/reconciliation/issues?status=OPEN');
    const before = await open();
    test.skip(before.length === 0, 'no open discrepancy left to resolve (the demo plants two)');
    await page.goto('/console#safeguards');

    await page.locator('[data-resolve]').first().click();
    await page.locator('#ask-v').fill('should not be saved');
    await askDialog(page).getByRole('button', { name: 'Cancel' }).click();
    await settle(page);
    expect(await open()).toHaveLength(before.length);

    await page.locator('[data-resolve]').first().click();
    await page.locator('#ask-v').fill('E2E: refunded the duplicate');
    await page.locator('#ask-ok').click();
    await expect.poll(async () => (await open()).length).toBe(before.length - 1);
  });

  test('"Fix price…" opens the SKU dialog, and Cancel leaves the loss-making price alone', async ({ page }) => {
    const leaks = () => adminGet<{ sellerSku: string; priceMyr: string }[]>(page.request, '/admin/pricing/below-break-even');
    const before = await leaks();
    // The demo plants one (a provider cost rise); re-running the seed restores the catalogue cost.
    test.skip(before.length === 0, 'no price below break-even on file');
    await page.goto('/console#safeguards');
    await page.locator('[data-fix]').first().click();
    await expect(editDialog(page)).toContainText(before[0]!.sellerSku);
    await editDialog(page).getByRole('button', { name: 'Cancel' }).click();
    await settle(page);
    expect(await leaks()).toEqual(before);
  });
});

test.describe('Every page', () => {
  test('loads without errors, on every channel and view', async ({ page }) => {
    for (const route of ['overview', 'profit', 'refunds', 'safeguards']) {
      await page.goto(`/console#${route}`);
      await expect(page.locator('#view .ph h1')).toBeVisible();
      await expect(page.locator('#view .alert.crit', { hasText: 'Could not load' })).toHaveCount(0);
    }
    await page.goto('/console#listings');
    for (const channel of ['Lazada MY', 'Website', 'Shopee MY']) {
      await page.locator('[data-seg="channel"]', { hasText: channel }).click();
      await expect(page.locator('#gdetail .g')).toBeVisible();
    }
    await page.locator('[data-seg="view"]', { hasText: 'Table' }).click();
    await expect(page.locator('#ltbl table')).toBeVisible();
    await page.locator('[data-seg="view"]', { hasText: 'Grid' }).click();
    await page.locator('#theme').click();
    await expect(page.locator('#gdetail .g')).toBeVisible();
  });
});
