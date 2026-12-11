import { expect, test } from '@playwright/test';
import type { EditorActions } from '../../src/app/lib/editor-action-protocol.ts';
import { editorCanvas, openSlide } from './helpers.ts';

test('a native save receipt advances the revision without replaying the author broadcast', async ({
  page,
}) => {
  await page.goto('/');
  const state = await page.evaluate(async () => {
    const modulePath = '/lib/replay-editor-actions.ts';
    const { acknowledgeEditorActions, editorActionClientId, installEditorActionReplay } =
      await import(modulePath);
    let receive!: (update: EditorActions) => void;
    installEditorActionReplay({
      on(_: string, callback: typeof receive) {
        receive = callback;
      },
      off() {},
      dispose() {},
    });
    const clientId = editorActionClientId();
    const anchor = document.createElement('div');
    anchor.setAttribute('data-slide-edit-id', 'headline');
    anchor.setAttribute('data-slide-edit-slide', 'example');
    anchor.setAttribute('data-slide-edit-revision', 'original');
    anchor.setAttribute('data-slide-editing', 'true');
    anchor.style.color = 'green';
    document.body.append(anchor);
    const preview = anchor.cloneNode(false) as HTMLElement;
    preview.removeAttribute('data-slide-editing');
    preview.style.color = 'red';
    document.body.append(preview);

    const receipt: EditorActions = {
      slideId: 'example',
      editorClientId: clientId,
      baseRevision: 'first-notes-save',
      revision: 'saved',
      sequence: 2,
      actions: [
        { kind: 'set-style', target: 'headline', key: 'color', before: 'red', value: 'blue' },
      ],
    };
    receive({
      slideId: 'example',
      editorClientId: clientId,
      baseRevision: 'original',
      revision: 'first-notes-save',
      sequence: 1,
      actions: [],
    });
    const afterAbortedNotes = anchor.getAttribute('data-slide-edit-visible-revision');
    receive(receipt);
    const loopbackColor = preview.style.color;
    acknowledgeEditorActions(receipt, clientId);
    return {
      clientId,
      loopbackColor,
      afterAbortedNotes,
      revision: anchor.getAttribute('data-slide-edit-visible-revision'),
      color: anchor.style.color,
      previewColor: preview.style.color,
    };
  });
  expect(state.clientId).toMatch(/^[a-f0-9]{32}$/);
  expect(state).toMatchObject({
    loopbackColor: 'red',
    afterAbortedNotes: 'first-notes-save',
    revision: 'saved',
    color: 'green',
    previewColor: 'blue',
  });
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
  await expect(headline).not.toHaveAttribute('data-osd-removed');

  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText(/The slide changed while these edits were pending/)).toBeVisible();
  expect(writes).toBe(0);
});

for (const kind of ['style', 'position'] as const) {
  test(`undo clears a pending ${kind} edit made before a slide rebuild`, async ({ page }) => {
    await openSlide(page, 'edit-target');
    const headline = editorCanvas(page).getByText('Editable headline', { exact: true });
    await headline.evaluate((element) =>
      element.setAttribute('data-slide-edit-revision', 'before'),
    );
    await headline.click();
    if (kind === 'style') {
      const opacity = page
        .locator('aside[data-inspector-ui]')
        .getByLabel('Opacity', { exact: true });
      await opacity.fill('65');
      await opacity.press('Enter');
    } else {
      await page.keyboard.press('ArrowRight');
    }
    const save = page.getByRole('button', { name: 'Save', exact: true });
    await expect(save).toBeEnabled();
    await headline.evaluate((element) => {
      element.setAttribute('data-slide-edit-revision', 'after');
      element.style.opacity = '0.9';
      element.style.translate = '4px';
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
    await page.keyboard.press('ControlOrMeta+z');
    await expect(save).toHaveCount(0);
    await expect(headline).toHaveCSS('opacity', '0.9');
    await expect(headline).toHaveCSS('translate', '4px');
  });
}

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

test('a slide card refreshes when a saved title is published', async ({ page }) => {
  await page.route('**/@id/__x00__virtual:open-slide/slides', async (route) => {
    const response = await route.fetch();
    const code = (await response.text()).replace(
      'export async function loadSlide(id)',
      'async function originalLoadSlide(id)',
    );
    await route.fulfill({
      response,
      body: `${code}
        let published = false;
        window.addEventListener('open-slide:bundled-slide-changed', () => { published = true });
        export async function loadSlide(id) {
          const slide = await originalLoadSlide(id);
          if (!published || id !== 'edit-target') return slide;
          return { ...slide, meta: { ...slide.meta, title: 'Published title' } };
        }
      `,
    });
  });
  await page.goto('/');
  await expect(page.getByRole('link', { name: 'Edit Target', exact: true })).toBeVisible();
  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent('open-slide:bundled-slide-changed', {
        detail: { slideIds: ['edit-target'] },
      }),
    );
  });
  await expect(page.getByRole('link', { name: 'Published title', exact: true })).toBeVisible();
});

test('a saved formatting edit offers publication retry without resaving the edit', async ({
  page,
}) => {
  let saves = 0;
  const revision = 'c'.repeat(64);
  await page.route('**/__edit/batch', async (route) => {
    saves++;
    await route.fulfill({
      json: {
        ok: true,
        changed: true,
        results: [{ ok: true }],
        published: false,
        publicationOrder: 1,
        publicationRevision: revision,
      },
    });
  });
  await page.route('**/__slides/edit-target/publish', async (route) => {
    expect(route.request().postDataJSON()).toEqual({ revision });
    await route.fulfill({ json: { ok: true } });
  });
  await openSlide(page, 'edit-target');
  await editorCanvas(page).getByText('Editable headline', { exact: true }).click();
  const opacity = page.locator('aside[data-inspector-ui]').getByLabel('Opacity', { exact: true });
  await opacity.fill('65');
  await opacity.press('Enter');
  const save = page.getByRole('button', { name: 'Save', exact: true });
  await save.click();
  await expect(page.getByText('Edits saved. Publication is pending.')).toBeVisible();
  await expect(save).toHaveCount(0);
  await page.getByRole('button', { name: 'Retry publication' }).click();
  await expect(page.getByText('Slide published.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry publication' })).toHaveCount(0);
  expect(saves).toBe(1);
});

test('retrying publication leaves a pending formatting draft in the editor', async ({ page }) => {
  let adds = 0;
  await page.route('**/__slides/edit-target/pages/0/add', async (route) => {
    adds++;
    await route.fulfill({
      json: {
        ok: true,
        published: false,
        publicationOrder: 1,
        layout: 'saved-page-layout',
        publicationRevision: 'a'.repeat(64),
      },
    });
  });
  await page.route('**/__slides/edit-target/publish', (route) =>
    route.fulfill({ json: { ok: true } }),
  );
  await openSlide(page, 'edit-target');
  const headline = editorCanvas(page).getByText('Editable headline', { exact: true });
  await headline.click();
  const opacity = page.locator('aside[data-inspector-ui]').getByLabel('Opacity', { exact: true });
  await opacity.fill('65');
  await opacity.press('Enter');
  await expect(headline).toHaveCSS('opacity', '0.65');
  await page.getByRole('button', { name: 'New page', exact: true }).click();
  await expect(page.getByText('Page changes saved. Publication is pending.')).toBeVisible();
  await page.getByRole('button', { name: 'Retry publication' }).click();
  await expect(page.getByText('Slide published.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Go to page 1' }).click();
  await expect(headline).toHaveCSS('opacity', '0.65');
  expect(adds).toBe(1);
});

test('a page command uses the saved layout while Vite still shows the old module', async ({
  page,
}) => {
  await page.route(/\/edit-target\/index\.tsx(?:\?|$)/, async (route) => {
    const response = await route.fetch();
    const code = await response.text();
    await route.fulfill({
      response,
      body: `${code}\nexport const __openSlideEditor = { layout: 'original', revision: 'original' };\n`,
    });
  });
  const layouts: Array<string | null> = [];
  await page.route('**/__slides/edit-target/pages/*/add', async (route) => {
    layouts.push(await route.request().headerValue('x-open-slide-page-layout'));
    await route.fulfill({
      json: {
        ok: true,
        layout: `notes-${layouts.length}`,
        pageRevision: `saved-${layouts.length}`,
      },
    });
  });
  await openSlide(page, 'edit-target');
  const add = page.getByRole('button', { name: 'New page', exact: true });
  for (const count of [2, 3]) {
    await add.click();
    await expect(page.getByRole('button', { name: `Go to page ${count}` })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`[?&]p=${count}$`));
  }
  expect(layouts).toEqual(['original', 'saved-1']);
});

test('a page action stops if the visible layout changes while notes settle', async ({ page }) => {
  await page.route('**/@id/__x00__virtual:open-slide/slides', async (route) => {
    const response = await route.fetch();
    const code = (await response.text()).replace(
      'export async function loadSlide(id)',
      'async function originalLoadSlide(id)',
    );
    await route.fulfill({
      response,
      body: `${code}
        let reordered = false;
        const OtherPage = () => null;
        window.addEventListener('open-slide:bundled-slide-changed', () => { reordered = true });
        export async function loadSlide(id) {
          const slide = await originalLoadSlide(id);
          if (id !== 'edit-target') return slide;
          const page = slide.default[0];
          const pages = reordered ? [OtherPage, page] : [page, OtherPage];
          const layout = reordered ? 'reordered-layout' : 'original-layout';
          return { ...slide, default: pages, __openSlideEditor: { layout, revision: layout } };
        }
      `,
    });
  });
  await openSlide(page, 'edit-target');
  const headline = editorCanvas(page).getByText('Editable headline', { exact: true });
  await expect(headline).toBeVisible();
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(/\/__notes\?slideId=edit-target$/, async (route) => {
    await wait;
    await route.fulfill({ json: { layout: 'notes' } });
  });
  let writes = 0;
  await page.route('**/__slides/edit-target/pages/*/add', (route) => {
    writes++;
    return route.fulfill({ json: { ok: true } });
  });
  const notesRead = page.waitForRequest((req) =>
    req.url().endsWith('/__notes?slideId=edit-target'),
  );
  await page.getByRole('button', { name: 'New page', exact: true }).click();
  await notesRead;
  try {
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent('open-slide:bundled-slide-changed', {
          detail: { slideIds: ['edit-target'] },
        }),
      );
    });
    await expect(headline).toHaveCount(0);
  } finally {
    release();
  }
  await expect(
    page.getByText(/The page layout changed\. Try again on the current pages/),
  ).toBeVisible();
  expect(writes).toBe(0);
});

test('a retired slide cleanup can be retried after reloading the editor', async ({ page }) => {
  const revision = 'b'.repeat(64);
  let cleaned = false;
  await page.route('**/__slides/retirements', (route) =>
    route.fulfill({
      json: {
        retirements: cleaned
          ? []
          : [{ slideId: 'retired-example', kind: 'cleanup', retirementRevision: revision }],
      },
    }),
  );
  await page.route(`**/__slides/retired-example/retired?revision=${revision}`, (route) => {
    expect(route.request().method()).toBe('DELETE');
    cleaned = true;
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto('/');
  const cleanup = page.getByRole('button', { name: 'Retry cleanup', exact: true });
  await expect(cleanup).toBeVisible();
  await page.reload();
  await expect(cleanup).toBeVisible();
  await cleanup.click();
  await expect(cleanup).toHaveCount(0);
  expect(cleaned).toBe(true);
});

test('a same-layout refresh preserves a queued page command and its rollback', async ({ page }) => {
  await page.route('**/@id/__x00__virtual:open-slide/slides', async (route) => {
    const response = await route.fetch();
    const code = (await response.text()).replace(
      'export async function loadSlide(id)',
      'async function originalLoadSlide(id)',
    );
    await route.fulfill({
      response,
      body: `${code}
        let refreshed = false;
        const UpdatedPage = () => 'Refreshed headline';
        window.addEventListener('open-slide:bundled-slide-changed', () => { refreshed = true });
        export async function loadSlide(id) {
          const slide = await originalLoadSlide(id);
          if (id !== 'edit-target') return slide;
          return {
            ...slide,
            default: refreshed ? [UpdatedPage] : slide.default,
            __openSlideEditor: { layout: 'same-layout', revision: refreshed ? 'new' : 'old' },
          };
        }
      `,
    });
  });
  await openSlide(page, 'edit-target');
  await expect(editorCanvas(page).getByText('Editable headline', { exact: true })).toBeVisible();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(/\/__notes\?slideId=edit-target$/, async (route) => {
    await held;
    await route.fulfill({ json: { layout: 'notes' } });
  });
  await page.route('**/__slides/edit-target/pages/0/add', (route) =>
    route.fulfill({ status: 409, json: { error: 'Page save refused for the test' } }),
  );
  const notes = page.waitForRequest((req) => req.url().endsWith('/__notes?slideId=edit-target'));
  await page.getByRole('button', { name: 'New page', exact: true }).click();
  await notes;
  const refreshed = editorCanvas(page).getByText('Refreshed headline', { exact: true });
  try {
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent('open-slide:bundled-slide-changed', {
          detail: { slideIds: ['edit-target'] },
        }),
      );
    });
    await expect(refreshed).toBeVisible();
  } finally {
    release();
  }
  await expect(page.getByText(/Page save refused for the test/)).toBeVisible();
  await expect(refreshed).toBeVisible();
  await expect(page.getByRole('button', { name: 'Go to page 2', exact: true })).toHaveCount(0);
});

test('a delayed discovery result cannot reopen a completed retirement', async ({ page }) => {
  const revision = 'a'.repeat(64);
  const pending = {
    slideId: 'retired-example',
    kind: 'cleanup',
    retirementRevision: revision,
  };
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/__slides/retirements', async (route) =>
    route.fulfill({ json: { retirements: [pending] } }),
  );
  await page.route(`**/__slides/retired-example/retired?revision=${revision}`, (route) =>
    route.fulfill({ json: { ok: true } }),
  );
  await page.goto('/');
  const cleanup = page.getByRole('button', { name: 'Retry cleanup', exact: true });
  await expect(cleanup).toBeVisible();
  await page.route('**/__slides/retirements', async (route) => {
    await held;
    await route.fulfill({
      json: { retirements: [pending, { slideId: 'other-example', kind: 'unavailable' }] },
    });
  });
  const discovery = page.waitForRequest('**/__slides/retirements');
  try {
    await page.getByRole('link', { name: 'Edit Target', exact: true }).click();
    await discovery;
    await cleanup.click();
    await expect(cleanup).toHaveCount(0);
  } finally {
    release();
  }
  await expect(page.getByText(/Could not inspect retired slide "other-example"/)).toBeVisible();
  await expect(cleanup).toHaveCount(0);
});

test('retirement keeps retry after an outage and advances from deletion to cleanup', async ({
  page,
}) => {
  const revision = 'c'.repeat(64);
  await page.route('**/__slides/retirements', (route) =>
    route.fulfill({
      json: {
        retirements: [
          { slideId: 'retired-example', kind: 'deletion', retirementRevision: revision },
        ],
      },
    }),
  );
  let attempts = 0;
  await page.route(`**/__slides/retired-example?retirement=${revision}`, (route) => {
    attempts++;
    return attempts === 1
      ? route.abort()
      : route.fulfill({ json: { ok: true, cleanupPending: true, retirementRevision: revision } });
  });
  await page.route(`**/__slides/retired-example/retired?revision=${revision}`, (route) =>
    route.fulfill({ json: { ok: true } }),
  );
  await page.goto('/');
  const deletion = page.getByRole('button', { name: 'Retry deletion', exact: true });
  await expect(deletion).toBeVisible();
  await page.route('**/__slides/retirements', (route) => route.abort());
  const failedDiscovery = page.waitForEvent('requestfailed', (request) =>
    request.url().endsWith('/__slides/retirements'),
  );
  await deletion.click();
  await failedDiscovery;
  await expect(deletion).toBeVisible();
  await deletion.click();
  await expect(deletion).toHaveCount(0);
  const cleanup = page.getByRole('button', { name: 'Retry cleanup', exact: true });
  await expect(cleanup).toBeVisible();
  await cleanup.click();
  await expect(cleanup).toHaveCount(0);
  expect(attempts).toBe(2);
});

test('retirement discovery reconciles lost deletion and cleanup responses', async ({ page }) => {
  const revision = 'd'.repeat(64);
  let kind: 'deletion' | 'cleanup' | undefined = 'deletion';
  await page.route('**/__slides/retirements', (route) =>
    route.fulfill({
      json: {
        retirements: kind
          ? [{ slideId: 'retired-example', kind, retirementRevision: revision }]
          : [],
      },
    }),
  );
  await page.route(`**/__slides/retired-example?retirement=${revision}`, (route) => {
    kind = 'cleanup';
    return route.abort();
  });
  await page.route(`**/__slides/retired-example/retired?revision=${revision}`, (route) => {
    kind = undefined;
    return route.abort();
  });

  await page.goto('/');
  const deletion = page.getByRole('button', { name: 'Retry deletion', exact: true });
  const cleanup = page.getByRole('button', { name: 'Retry cleanup', exact: true });
  await deletion.click();
  await expect(cleanup).toBeVisible();
  await expect(deletion).toHaveCount(0);
  await cleanup.click();
  await expect(cleanup).toHaveCount(0);
  expect(kind).toBeUndefined();
});

test('a fresh module clears the stale navigation warning without a page reload', async ({
  page,
}) => {
  await page.route('**/s/edit-target', async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      headers: { ...response.headers(), 'server-timing': 'open-slide-stale;desc="stale"' },
    });
  });
  await page.route('**/@id/__x00__virtual:open-slide/slides', async (route) => {
    const response = await route.fetch();
    const code = (await response.text()).replace(
      'export async function loadSlide(id)',
      'async function originalLoadSlide(id)',
    );
    await route.fulfill({
      response,
      body: `${code}
        let revision = 'stale';
        window.addEventListener('open-slide:bundled-slide-changed', () => { revision = 'fresh' });
        export async function loadSlide(id) {
          const slide = await originalLoadSlide(id);
          return { ...slide, __openSlideEditor: { revision, layout: 'test' } };
        }
      `,
    });
  });
  await openSlide(page, 'edit-target');
  const warning = page.getByText('Showing the last published slide.', { exact: false });
  await expect(warning).toBeVisible();
  await page.evaluate(() => {
    document.documentElement.dataset.staleTest = 'same-document';
    window.dispatchEvent(
      new CustomEvent('open-slide:bundled-slide-changed', {
        detail: { slideIds: ['edit-target'] },
      }),
    );
  });
  await expect(warning).toHaveCount(0);
  await expect(page.locator('html')).toHaveAttribute('data-stale-test', 'same-document');
});

test('a delayed save receipt replays only the newer edit for its own rebuilt target', async ({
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
  const body = editorCanvas(page).getByText('Rebuilt body slot', { exact: true });
  try {
    await page
      .locator('html')
      .evaluate((root) => root.removeAttribute('data-open-slide-editor-client'));
    await opacity.fill('65');
    await opacity.press('Enter');
    await headline.evaluate((el) => {
      const relocated = el.cloneNode(true) as HTMLElement;
      relocated.setAttribute('data-slide-edit-revision', 'saved');
      relocated.setAttribute('data-slide-loc', '30:4');
      relocated.style.opacity = '0.5';
      el.after(relocated);
      el.setAttribute('data-slide-edit-id', 'body');
      el.setAttribute('data-slide-edit-revision', 'saved');
      el.textContent = 'Rebuilt body slot';
      el.style.opacity = '';
    });
    await opacity.fill('75');
    await opacity.press('Enter');
    await expect(headline).toHaveCSS('opacity', '0.5');
    await expect(body).toHaveCSS('opacity', '0.75');
  } finally {
    releaseFirst();
  }
  await expect(headline).toHaveCSS('opacity', '0.65');
  await expect(body).toHaveCSS('opacity', '0.75');
  await expect(save).toBeEnabled();
  const secondWrite = page.waitForRequest('**/__edit/batch');
  await save.click();
  expect((await secondWrite).postDataJSON()).toMatchObject({
    baseRevision: 'saved',
    edits: [
      { line: 30, column: 4, editorTarget: 'headline', ops: [{ key: 'opacity', value: '0.65' }] },
      { editorTarget: 'body', ops: [{ key: 'opacity', value: '0.75' }] },
    ],
  });
});
