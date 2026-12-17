import { expect, type APIRequestContext, type Page } from '@playwright/test';

export const E2E_ADMIN_KEY = 'e2e-admin-key-0001';

export interface Cell {
  row: number;
  col: number;
  label: string;
  listing: number | null;
  sku: string | null;
  priceMyr: string;
  rulePriceMyr: string;
  breakEvenPriceMyr: string;
  overridden: boolean;
  onSale: boolean;
  variationId: string | null;
}
export interface GridListing {
  n: number;
  id: string;
  title: string;
  generatedTitle: string;
  renamed: boolean;
  pinned: boolean;
  manual: boolean;
  skus: number;
}
export interface Bucket {
  destinationName: string;
  productType: 'DAILY_PACK' | 'DATA_PACK';
  listings: GridListing[];
  cells: Cell[];
}

/** Admin API call, as the tests' source of truth for what the console actually saved. */
export async function adminGet<T>(request: APIRequestContext, path: string): Promise<T> {
  const res = await request.get(path, { headers: { 'x-api-key': E2E_ADMIN_KEY } });
  expect(res.status(), `${path}: ${await res.text()}`).toBe(200);
  return (await res.json()) as T;
}

export async function bucket(request: APIRequestContext, destination: string, type: Bucket['productType'], channel = 'SHOPEE'): Promise<Bucket> {
  const grid = await adminGet<{ buckets: Bucket[] }>(request, `/admin/listings/grid?channel=${channel}`);
  const b = grid.buckets.find((x) => x.destinationName === destination && x.productType === type);
  if (!b) throw new Error(`no bucket ${destination} ${type}`);
  return b;
}

export async function cell(request: APIRequestContext, destination: string, type: Bucket['productType'], sku: string): Promise<Cell> {
  const c = (await bucket(request, destination, type)).cells.find((x) => x.sku === sku);
  if (!c) throw new Error(`no cell ${sku}`);
  return c;
}

/** Fails the test on any uncaught script error or console error in the page. */
export function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
  return errors;
}

export async function openBucket(page: Page, destination: string, type: 'Day Pass' | 'Data Plan'): Promise<void> {
  await page.goto('/console#listings');
  await page.locator('.gi').filter({ hasText: destination }).filter({ hasText: type }).click();
  await expect(page.locator('#gdetail .g')).toBeVisible();
}

export const gridCell = (page: Page, label: string) => page.locator(`#gdetail .g .c[aria-label^="${label}:"]`);
export const editDialog = (page: Page) => page.locator('#edlg');
export const askDialog = (page: Page) => page.locator('#askdlg');

/** Lets any request a stray click might have sent reach the server before we look. */
export const settle = (page: Page) => page.waitForTimeout(600);
