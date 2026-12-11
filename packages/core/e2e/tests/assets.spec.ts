import { expect, test } from '@playwright/test';
import { TINY_PNG } from './helpers.ts';

test.describe('asset manager', () => {
  const ASSET = 'e2e-asset.png';

  test.afterEach(async ({ request }) => {
    await request.delete(`/__assets/@global/${ASSET}`);
  });

  test('uploads an asset and deletes it from the grid', async ({ page, request }) => {
    await request.delete(`/__assets/@global/${ASSET}`);
    await page.goto('/assets');
    await expect(page.locator('label').getByText('Upload', { exact: true })).toBeVisible({
      timeout: 30_000,
    });

    await page.locator('input[type="file"]').setInputFiles({
      name: ASSET,
      mimeType: 'image/png',
      buffer: TINY_PNG,
    });
    await expect(page.getByText(ASSET, { exact: true })).toBeVisible();

    await page.getByRole('button', { name: `Actions for ${ASSET}` }).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(page.getByText(ASSET, { exact: true })).toHaveCount(0);
  });

  test('checks for new draft references before reverting published uses', async ({
    page,
    request,
  }) => {
    const assetPath = `/__assets/@global/${ASSET}`;
    expect((await request.post(assetPath, { data: TINY_PNG })).ok()).toBe(true);
    const published = { slideId: 'alpha', count: 1 };
    let confirmations = 0;
    let mutations = 0;
    const revision = 'a'.repeat(64);
    await page.route(`**${assetPath}/removal`, (route) => {
      if (route.request().method() === 'GET') {
        return route.fulfill({ json: { revision, usages: [published], totalCount: 1 } });
      }
      expect(route.request().method()).toBe('POST');
      confirmations++;
      expect(route.request().postDataJSON()).toEqual({ revision });
      return route.fulfill({
        status: 409,
        json: {
          plan: {
            revision: 'b'.repeat(64),
            usages: [published, { slideId: 'draft', count: 0, manual: true }],
            totalCount: 1,
          },
        },
      });
    });
    await page.route('**/__edit/revert-asset', (route) => {
      mutations++;
      return route.fulfill({ status: 409, json: { error: 'unexpected revert' } });
    });
    await page.route(`**${assetPath}`, (route) => {
      if (route.request().method() === 'GET') return route.continue();
      mutations++;
      return route.fulfill({ status: 409, json: { error: 'unexpected removal' } });
    });
    await page.goto('/assets');
    await page.getByRole('button', { name: `Actions for ${ASSET}` }).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await page.getByRole('button', { name: 'Delete & revert' }).click();
    const dialog = page.getByRole('dialog', { name: 'Delete asset' });
    await expect(dialog.getByText('draft', { exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Delete & revert' })).toBeDisabled();
    expect(confirmations).toBe(1);
    expect(mutations).toBe(0);
    expect((await request.get(assetPath)).ok()).toBe(true);
  });

  test('ignores a removal conflict after a newer dialog is cancelled', async ({
    page,
    request,
  }) => {
    const assetPath = `/__assets/@global/${ASSET}`;
    expect((await request.post(assetPath, { data: TINY_PNG })).ok()).toBe(true);
    const plan = { revision: 'a'.repeat(64), usages: [], totalCount: 0 };
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(`**${assetPath}/removal`, async (route) => {
      if (route.request().method() === 'GET') return route.fulfill({ json: plan });
      expect(route.request().method()).toBe('POST');
      await held;
      await route.fulfill({ status: 409, json: { plan: { ...plan, revision: 'b'.repeat(64) } } });
    });
    await page.goto('/assets');
    const actions = page.getByRole('button', { name: `Actions for ${ASSET}` });
    const dialog = page.getByRole('dialog', { name: 'Delete asset' });
    await actions.click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    const pending = page.waitForRequest(
      (req) => req.method() === 'POST' && req.url().endsWith('/removal'),
    );
    try {
      await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
      await pending;
      await actions.click();
      await page.getByRole('menuitem', { name: 'Delete' }).click();
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      const conflict = page.waitForResponse(
        (res) => res.status() === 409 && res.url().endsWith('/removal'),
      );
      release();
      await (await conflict).finished();
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      );
      await expect(dialog).toHaveCount(0);
    } finally {
      release();
    }
  });
});

test('a stale slide refresh never replaces the global asset list', async ({ page }) => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = false;
  let delaySlideList = false;
  function asset(name: string) {
    return {
      name,
      url: '/unused-test-image.png',
      size: 1,
      createdAt: 1,
      mtime: 1,
      mime: 'image/png',
      unused: true,
    };
  }
  await page.route('**/__assets/edit-target', async (route) => {
    if (delaySlideList) {
      started = true;
      await pending;
    }
    await route.fulfill({ json: { assets: [asset('slide-only.png')] } });
  });
  await page.route('**/__assets/@global', (route) =>
    route.fulfill({ json: { assets: [asset('global-only.png')] } }),
  );
  await page.goto('/s/edit-target?view=assets');
  await expect(page.getByText('slide-only.png', { exact: true })).toBeVisible();

  delaySlideList = true;
  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent('open-slide:bundled-slide-changed', {
        detail: { slideIds: ['edit-target'] },
      }),
    );
  });
  await expect.poll(() => started).toBe(true);
  const delayedResponse = page.waitForResponse('**/__assets/edit-target');
  try {
    await page.getByRole('tab', { name: 'Global', exact: true }).click();
    await expect(page.getByText('global-only.png', { exact: true })).toBeVisible();
  } finally {
    release();
  }
  const response = await delayedResponse;
  await response.finished();
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  await expect(page.getByText('global-only.png', { exact: true })).toBeVisible();
  await expect(page.getByText('slide-only.png', { exact: true })).toHaveCount(0);
});
