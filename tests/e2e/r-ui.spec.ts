import { expect, test } from '@playwright/test';
import { PASSWORD, WEB } from '../helpers/api.js';
import { openDispute, sessions } from '../helpers/fixtures.js';

async function signIn(page: import('@playwright/test').Page, email: string) {
  await page.goto(`${WEB}/signin`);
  await page.getByLabel(/email/i).fill(email);
  await page.getByLabel(/password/i).fill(PASSWORD);
  await page.getByRole('button', { name: /sign in/i }).click();
  await expect(page).toHaveURL(/disputes/, { timeout: 20_000 });
}

test.describe('Browser regressions (R5 / R8 / R11)', () => {
  test('R5 — chat: message persists across reload; no undefined text', async ({ page }) => {
    const s = await sessions();
    const { disputeId } = await openDispute({ buyer: s.buyer, seller: s.seller });
    const stamp = `R5 UI ${Date.now()}`;

    await signIn(page, 'buyer@trustedpayer.test');
    await page.goto(`${WEB}/disputes/${disputeId}`);
    await expect(page.getByRole('heading').first()).toBeVisible({ timeout: 15_000 });

    const composer = page.getByPlaceholder(/write a message/i);
    await composer.fill(stamp);
    await page.getByRole('button', { name: /send message/i }).click();
    await expect(page.getByText(stamp)).toBeVisible({ timeout: 10_000 });

    await page.reload();
    await expect(page.getByText(stamp)).toBeVisible({ timeout: 15_000 });
    const bodyText = await page.locator('main').innerText();
    expect(bodyText).not.toMatch(/\bundefined\b/);
  });

  test('R8 — evidence window indicator before first submission', async ({ page }) => {
    const s = await sessions();
    const { disputeId } = await openDispute({ buyer: s.buyer, seller: s.seller, amountNgn: 80_000 });
    // Drive to Tier 3 via API so the Evidence tab exists.
    const { escalateTier3, payArbitrationFee } = await import('../helpers/fixtures.js');
    await escalateTier3(disputeId, s.buyer.accessToken, 'nicarb');
    await payArbitrationFee(disputeId, s.buyer.accessToken);

    await signIn(page, 'buyer@trustedpayer.test');
    await page.goto(`${WEB}/disputes/${disputeId}`);
    await page.getByRole('button', { name: /^Evidence$/i }).click();
    await expect(page.getByText(/vault sealed/i)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(/not yet open|window not started|opens on first/i)).toBeVisible();
  });

  test('R11 — two browser sessions stay in sync via websocket', async ({ browser }) => {
    const s = await sessions();
    const { disputeId } = await openDispute({ buyer: s.buyer, seller: s.seller });
    const stamp = `R11 WS ${Date.now()}`;

    const buyerCtx = await browser.newContext();
    const sellerCtx = await browser.newContext();
    const buyerPage = await buyerCtx.newPage();
    const sellerPage = await sellerCtx.newPage();

    const sellerJoined = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Seller WS never received joined ack')), 20_000);
      sellerPage.on('websocket', (ws) => {
        ws.on('framereceived', (frame) => {
          if (typeof frame.payload !== 'string') return;
          if (frame.payload.includes('"event":"joined"') && frame.payload.includes(disputeId)) {
            clearTimeout(timer);
            resolve();
          }
        });
      });
    });

    await signIn(buyerPage, 'buyer@trustedpayer.test');
    await signIn(sellerPage, 'seller@trustedpayer.test');
    await buyerPage.goto(`${WEB}/disputes/${disputeId}`);
    await sellerPage.goto(`${WEB}/disputes/${disputeId}`);
    await expect(buyerPage.getByPlaceholder(/write a message/i)).toBeVisible({ timeout: 15_000 });
    await expect(sellerPage.getByPlaceholder(/write a message/i)).toBeVisible({ timeout: 15_000 });
    await expect(sellerPage.locator('[title="Live updates connected"]')).toBeVisible({ timeout: 15_000 });
    await sellerJoined;

    await buyerPage.getByPlaceholder(/write a message/i).fill(stamp);
    await buyerPage.getByRole('button', { name: /send message/i }).click();
    await expect(buyerPage.getByText(stamp)).toBeVisible({ timeout: 15_000 });
    await expect(sellerPage.getByText(stamp)).toBeVisible({ timeout: 30_000 });

    await buyerCtx.close();
    await sellerCtx.close();
  });
});
