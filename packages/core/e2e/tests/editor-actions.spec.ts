import { expect, test } from '@playwright/test';
import type { EditorActions } from '../../src/app/lib/editor-action-protocol.ts';
import { editorCanvas, openSlide } from './helpers.ts';

test('a save receipt advances the revision without replacing a newer preview', async ({ page }) => {
  await page.goto('/');
  const state = await page.evaluate(async () => {
    const modulePath = '/lib/replay-editor-actions.ts';
    const { acknowledgeEditorActions, installEditorActionReplay } = await import(modulePath);
    installEditorActionReplay({ on() {}, off() {}, dispose() {} });
    document.documentElement.setAttribute('data-open-slide-editor-client', 'author');
    const anchor = document.createElement('div');
    anchor.setAttribute('data-slide-edit-id', 'headline');
    anchor.setAttribute('data-slide-edit-slide', 'example');
    anchor.setAttribute('data-slide-edit-revision', 'original');
    anchor.setAttribute('data-slide-editing', 'true');
    anchor.style.color = 'green';
    document.body.append(anchor);

    const receipt: EditorActions = {
      slideId: 'example',
      editorClientId: 'author',
      baseRevision: 'original',
      revision: 'saved',
      actions: [
        { kind: 'set-style', target: 'headline', key: 'color', before: 'red', value: 'blue' },
      ],
    };
    acknowledgeEditorActions(receipt);
    return {
      revision: anchor.getAttribute('data-slide-edit-visible-revision'),
      color: anchor.style.color,
    };
  });
  expect(state).toEqual({ revision: 'saved', color: 'green' });
});

test('retrying after a style reset applies the previously conflicted peer action', async ({
  page,
}) => {
  await page.goto('/');
  const initial = await page.evaluate(async () => {
    const modulePath = '/lib/replay-editor-actions.ts';
    const { installEditorActionReplay } = await import(modulePath);
    let receive!: (update: EditorActions) => void;
    installEditorActionReplay({
      on(_: string, callback: typeof receive) {
        receive = callback;
      },
      off() {},
      dispose() {},
    });
    const anchor = document.createElement('div');
    anchor.id = 'peer-style-probe';
    anchor.setAttribute('data-slide-edit-id', 'headline');
    anchor.setAttribute('data-slide-edit-slide', 'example');
    anchor.setAttribute('data-slide-edit-revision', 'original');
    anchor.style.color = 'green';
    document.body.append(anchor);
    receive({
      slideId: 'example',
      baseRevision: 'original',
      revision: 'saved',
      actions: [
        { kind: 'set-style', target: 'headline', key: 'color', before: 'red', value: 'blue' },
      ],
    });
    return anchor.style.color;
  });
  expect(initial).toBe('green');
  const anchor = page.locator('#peer-style-probe');
  await anchor.evaluate((element) => {
    element.style.color = 'red';
  });
  await expect(anchor).toHaveCSS('color', 'rgb(0, 0, 255)');
  await expect(anchor).toHaveAttribute('data-slide-edit-visible-revision', 'saved');
});

test('replaying removal after a rebuilt source rejects the old coordinates', async ({ page }) => {
  await openSlide(page, 'edit-target');
  let writes = 0;
  await page.route('**/__edit/batch', async (route) => {
    writes++;
    await route.fulfill({ status: 500, json: { error: 'unexpected stale write' } });
  });
  const headline = editorCanvas(page).getByText('Editable headline', { exact: true });
  await headline.evaluate((element) =>
    element.setAttribute('data-slide-edit-revision', 'original'),
  );
  await headline.click();
  await page.keyboard.press('Backspace');
  await expect(headline).toHaveAttribute('data-osd-removed');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(headline).not.toHaveAttribute('data-osd-removed');
  await headline.evaluate((element) => element.setAttribute('data-slide-edit-revision', 'rebuilt'));
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(headline).toHaveAttribute('data-osd-removed');

  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText(/The slide changed while these edits were pending/)).toBeVisible();
  expect(writes).toBe(0);
});

test('bundled slide updates refresh the global asset list', async ({ page }) => {
  await page.goto('/assets');
  await expect(page.locator('label').getByText('Upload', { exact: true })).toBeVisible();
  const request = page.waitForRequest(
    (request) => new URL(request.url()).pathname === '/__assets/@global',
  );
  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent('open-slide:bundled-slide-changed', {
        detail: { slideIds: ['edit-target'] },
      }),
    );
  });
  expect((await request).method()).toBe('GET');
});

test('a peer text edit retries when undo restores the old content', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(async () => {
    const modulePath = '/lib/replay-editor-actions.ts';
    const { installEditorActionReplay } = await import(modulePath);
    let receive!: (update: EditorActions) => void;
    installEditorActionReplay({
      on(_: string, callback: typeof receive) {
        receive = callback;
      },
      off() {},
      dispose() {},
    });
    for (const id of ['text-node-added', 'text-node-edited']) {
      const anchor = document.createElement('div');
      anchor.id = id;
      anchor.textContent = 'Local preview';
      anchor.setAttribute('data-slide-edit-id', 'headline');
      anchor.setAttribute('data-slide-edit-slide', 'example');
      anchor.setAttribute('data-slide-edit-revision', 'original');
      document.body.append(anchor);
    }
    receive({
      slideId: 'example',
      baseRevision: 'original',
      revision: 'saved',
      actions: [{ kind: 'set-text', target: 'headline', before: 'Original', value: 'From peer' }],
    });
  });

  const replaced = page.locator('#text-node-added');
  const edited = page.locator('#text-node-edited');
  await expect(replaced).toHaveText('Local preview');
  await expect(edited).toHaveText('Local preview');
  await replaced.evaluate((element) => {
    element.textContent = 'Original';
  });
  await edited.evaluate((element) => {
    (element.firstChild as Text).data = 'Original';
  });
  for (const anchor of [replaced, edited]) {
    await expect(anchor).toHaveText('From peer');
    await expect(anchor).toHaveAttribute('data-slide-edit-visible-revision', 'saved');
  }
});

test('warns when opening the last published slide after a refresh failure', async ({ page }) => {
  const routePath = '**/s/edit-target';
  await page.route(routePath, async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      headers: { ...response.headers(), 'server-timing': 'open-slide-stale' },
    });
  });
  await openSlide(page, 'edit-target');
  await expect(editorCanvas(page).getByText('Editable headline', { exact: true })).toBeVisible();
  const warning = page.getByText('Showing the last published slide.', { exact: false });
  await expect(warning).toBeVisible();
  await page.unroute(routePath);
  await page.reload();
  await expect(editorCanvas(page).getByText('Editable headline', { exact: true })).toBeVisible();
  await expect(warning).toHaveCount(0);
});

test('a newer style edit survives its own save and follows the rebuilt target', async ({
  page,
}) => {
  await openSlide(page, 'edit-target');
  const headline = editorCanvas(page).getByText('Editable headline', { exact: true });
  await headline.evaluate((el) => {
    el.setAttribute('data-slide-edit-id', 'headline');
    el.setAttribute('data-slide-edit-slide', 'edit-target');
    el.setAttribute('data-slide-edit-revision', 'original');
    document.documentElement.setAttribute('data-open-slide-editor-client', 'author');
  });
  await headline.click();
  const panel = page.locator('aside[data-inspector-ui]');
  const opacity = panel.getByLabel('Opacity', { exact: true });
  const save = page.getByRole('button', { name: 'Save', exact: true });
  let releaseFirst!: () => void;
  const ready = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let count = 0;
  await page.route('**/__edit/batch', async (route) => {
    if (++count === 1) {
      await ready;
      await route.fulfill({
        json: {
          ok: true,
          changed: true,
          results: [{ ok: true }],
          editorActions: {
            slideId: 'edit-target',
            editorClientId: 'author',
            baseRevision: 'original',
            revision: 'saved',
            actions: [
              { kind: 'set-style', target: 'headline', key: 'opacity', before: '', value: '0.5' },
            ],
          },
        },
      });
    } else {
      await route.fulfill({ json: { ok: true, changed: true, results: [{ ok: true }] } });
    }
  });
  await opacity.fill('50');
  await opacity.press('Enter');
  const firstWrite = page.waitForRequest('**/__edit/batch');
  await save.click();
  await firstWrite;
  try {
    await opacity.fill('65');
    await opacity.press('Enter');
  } finally {
    releaseFirst();
  }
  await expect(save).toBeEnabled();
  await headline.evaluate((el) => {
    el.setAttribute('data-slide-edit-revision', 'saved');
    el.setAttribute('data-slide-loc', '30:4');
  });
  const secondWrite = page.waitForRequest('**/__edit/batch');
  await save.click();
  expect((await secondWrite).postDataJSON()).toMatchObject({
    baseRevision: 'saved',
    edits: [
      { line: 30, column: 4, editorTarget: 'headline', ops: [{ key: 'opacity', value: '0.65' }] },
    ],
  });
});
