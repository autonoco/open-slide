# Viewer and presenting

Part of the [feature map](../FEATURES.md). Edit this file, then run `node scripts/feature-map.mjs`.

**How it works**

- The viewer is a React app in the browser. Its routes are listed in `packages/core/src/app/app.tsx` and it starts in `packages/core/src/app/main.tsx`.
- Decks are not fetched from an API. The Vite plugin `packages/core/src/vite/open-slide-plugin.ts` finds `slides/<id>/index.*` in the workspace and serves them as virtual modules, which `packages/core/src/app/lib/slides.ts` imports.
- One page is drawn by `packages/core/src/app/components/slide-canvas.tsx`, which scales a fixed 1920 by 1080 canvas and sets the deck's design as CSS variables. Thumbnails, present mode, embeds and themes all reuse it.
- The deck screen is `packages/core/src/app/routes/slide.tsx`. It owns the toolbar, page index, present mode, export menu and every side panel, so most viewer changes pass through it.
- Present mode is a component inside the deck screen, `packages/core/src/app/components/player.tsx`. The presenter window is a separate page, `packages/core/src/app/routes/presenter.tsx`, and the two talk over a BroadcastChannel in the same browser.
- In dev the gallery, folders, notes and assets write to the workspace through routes on the dev server, in `packages/core/src/vite/api-plugin.ts`. A static build has no server, so those controls are hidden.
- Viewer preferences (sort order, rail width, notes drawer, appearance) live in the browser's local storage, not in the workspace.

**Names that mislead**

- **Draft**: in the gallery it means a deck that is in no folder. It is not a publishing state. See `packages/core/src/app/routes/home.tsx`.
- **Theme**: in the gallery a theme is a markdown prompt plus an optional demo deck in `themes/`. The light and dark appearance control in `packages/core/src/app/components/theme-toggle.tsx` is unrelated.
- **Preview**: `packages/core/src/app/routes/preview.tsx` is a bare page for agents and thumbnails. The Preview mode in the deck toolbar means "not editing".
- **Assets**: `packages/core/src/app/routes/assets.tsx` shows the shared `assets/` folder. A deck's own files are in `slides/<id>/assets` and open as a view of the deck screen.

**Traps**

- `build.showSlideBrowser`, `build.showSlideUi` and `build.allowHtmlDownload` are forced on in dev by `packages/core/src/vite/open-slide-plugin.ts`. Check them with a build, not with the dev server.
- Decks with an `index.jsx`, `index.ts` or `index.js` entry are listed and shown, but the dev server's edit routes only look for `index.tsx`. See `resolveSlideEntry` in `packages/core/src/editing/slide-ops.ts`.
- Renaming a deck changes only `meta.title` in its source. The folder name and the URL stay the same. See `packages/core/src/vite/routes/slides.ts`. The exception is a new untitled deck: after the in-app agent fills it, `packages/core/src/vite/routes/agent.ts` moves it to a new folder and URL.
- The presenter window only sends commands. With no presenting window open in the same browser its page controls do nothing. See `packages/core/src/app/routes/presenter.tsx`.
- The comment in `packages/core/src/config.ts` points to a language switcher in the app. No screen calls `setLocale` in `packages/core/src/app/lib/locale-store.ts`, so that switcher does not exist.
- Some error toasts are English only, for example the publication messages in `packages/core/src/app/lib/slide-publication.ts`.

## Deck gallery

Shows every deck in the workspace as a card with a live or stored first page, with search and sorting.

- Reach: route `/`, unless `build.showSlideBrowser` is off in a static build
- Start: `packages/core/src/app/routes/home.tsx`
- Code: `packages/core/src/app/routes/home-shell.tsx` (sidebar and shared page frame), `packages/core/src/app/lib/last-home-location.ts` (where Back returns to)
- Data: decks from the workspace's `slides/` folder; sort order in local storage; last gallery location in session storage
- Proof: `packages/core/e2e/tests/home.spec.ts`

## Create, rename, duplicate and delete a deck

Lets a person manage decks from the gallery without touching files.

- Reach: gallery, the menu on each card, and New deck when the in-app agent is on; rename also from the title in the deck toolbar; dev server only
- Start: `packages/core/src/vite/routes/slides.ts`
- Code: `packages/core/src/app/routes/home.tsx` (card menu and dialogs), `packages/core/src/app/lib/folders.ts` (client calls), `packages/core/src/editing/slide-ops.ts` (creates, copies, renames and removes deck folders)
- Data: `slides/<id>/` in the workspace; the title is `meta.title` in the deck's source
- Proof: `packages/core/src/editing/slide-ops.test.ts`, `packages/core/e2e/tests/dev-api.spec.ts`, `packages/core/e2e/tests/viewer.spec.ts`

## Folders for decks

Groups decks in the sidebar under named folders with an emoji or a color, by menu or by dragging a card.

- Reach: gallery sidebar; creating and changing folders needs the dev server
- Start: `packages/core/src/app/components/sidebar/sidebar.tsx`
- Code: `packages/core/src/app/components/sidebar` (folder rows, icon picker, footer), `packages/core/src/app/components/sidebar/folder-item.tsx` (one row with rename, delete and drop), `packages/core/src/app/lib/folders.ts` (client state), `packages/core/src/vite/routes/folders.ts` (dev routes), `packages/core/src/files/folders.ts` (reads and writes the manifest)
- Data: `slides/.folders.json` in the workspace; a static build carries a snapshot of it
- Proof: `packages/core/src/files/folders.test.ts`, `packages/core/e2e/tests/dev-api.spec.ts`, `packages/core/e2e/tests/home.spec.ts`

## Theme gallery and theme page

Lists the workspace's themes with their colors, a demo deck, the prompt to copy and the decks that use them.

- Reach: routes `/themes` and `/themes/:themeId`, and the theme badge on a deck card
- Start: `packages/core/src/app/components/themes/theme-detail.tsx`
- Code: `packages/core/src/app/components/themes` (gallery, detail and shared parts), `packages/core/src/app/routes/themes.tsx` (routes), `packages/core/src/app/lib/themes.ts` (reads color swatches out of the prompt), `packages/core/src/vite/themes-plugin.ts` (finds theme files)
- Data: `themes/<id>.md` and an optional `themes/<id>.demo.tsx` in the workspace
- Proof: `packages/core/e2e/tests/themes.spec.ts`
- Docs: `apps/web/content/docs/core-feature/themes.mdx`

## Asset manager

Uploads, renames, previews, filters and deletes images, fonts and other files, and shows which decks use a file before it is removed.

- Reach: route `/assets` for shared files, and the Assets tab on a deck for its own files; needs the dev server
- Start: `packages/core/src/app/components/asset-view.tsx`
- Code: `packages/core/src/app/lib/assets.ts` (client calls and types), `packages/core/src/app/lib/asset-filter.ts` (type filters), `packages/core/src/app/routes/assets.tsx` (shared page), `packages/core/src/vite/routes/assets.ts` (dev routes), `packages/core/src/files` (safe names, paths and types), `packages/core/src/app/lib/asset-removal-protocol.ts` (what a removal must confirm), `packages/core/src/vite/asset-revert.ts` (puts placeholders back where a deleted image was used)
- Data: `assets/` and `slides/<id>/assets/` in the workspace
- Proof: `packages/core/e2e/tests/assets.spec.ts`, `packages/core/src/files/assets.test.ts`, `packages/core/src/app/lib/asset-filter.test.ts`
- Docs: `apps/web/content/docs/core-feature/assets-manager.mdx`

## Logo and Google Fonts search

Finds a brand logo or a font on the web and saves it into the workspace as an asset.

- Reach: search dialogs in the asset manager; dev server only
- Start: `packages/core/src/app/components/asset-view.tsx`
- Code: `packages/core/src/vite/routes/svgl.ts` (relays logo search to svgl), `packages/core/src/vite/routes/gfonts.ts` (searches Google Fonts and relays the font file)
- Data: the chosen file is saved as a normal asset
- Proof: none

## Command menu

Jumps to a deck or page and runs actions such as overview, present, export, appearance and restart from the keyboard.

- Reach: Cmd K or Ctrl K, the search control in the gallery, and the More menu on small screens
- Start: `packages/core/src/app/components/command/command-menu.tsx`
- Code: `packages/core/src/app/components/command` (shared list), `packages/core/src/app/components/command/home-command-menu.tsx` (gallery commands), `packages/core/src/app/components/command/slide-command-menu.tsx` (deck commands), `packages/core/src/app/lib/use-slide-titles.ts` (deck titles for the list), `packages/core/src/app/lib/keys.ts` (shortcut helpers), `packages/core/src/app/lib/use-restart-server.ts` (restart command)
- Proof: `packages/core/e2e/tests/command-menu.spec.ts`

## Light and dark appearance

Switches the app's own interface between light, dark and the system setting; deck pages do not change.

- Reach: the sun and moon control in the sidebar footer, and the command menu
- Start: `packages/core/src/app/components/theme-toggle.tsx`
- Code: `packages/core/src/app/app.tsx` (provider), `packages/core/src/app/styles.css` (tokens for both modes)
- Data: local storage, written by the next-themes library
- Proof: `packages/core/e2e/tests/home.spec.ts`

## Interface language

Shows the app's own interface in English, Spanish, Japanese, or Simplified or Traditional Chinese.

- Reach: the deprecated `locale` field in `open-slide.config.ts`, or a stored browser value; no screen offers a choice
- Start: `packages/core/src/app/lib/locale-store.ts`
- Code: `packages/core/src/locale` (public entry and formatting), `packages/core/src/locale/types.ts` (every string a language must supply), `packages/core/src/locale/en.ts` (English, the default), `packages/core/src/locale/es.ts` (Spanish), `packages/core/src/locale/ja.ts` (Japanese), `packages/core/src/locale/zh-cn.ts` (Simplified Chinese), `packages/core/src/locale/zh-tw.ts` (Traditional Chinese), `packages/core/src/app/lib/use-locale.ts` (hook the interface reads)
- Data: local storage key `open-slide:locale`, which wins over the config
- Proof: none
- Docs: `apps/web/content/docs/reference/config.mdx`
- Status: partial, the languages and the setter exist but no control calls the setter

## View a deck

Opens one deck with its current page, thumbnails and toolbar, and moves between pages by keyboard, wheel or click.

- Reach: route `/s/:slideId`, with the page in the `p` query value
- Start: `packages/core/src/app/routes/slide.tsx`
- Code: `packages/core/src/app/routes` (every screen), `packages/core/src/app/components/slide-canvas.tsx` (scales and draws a page), `packages/core/src/app/lib/use-slide-module.ts` (loads and reloads the deck), `packages/core/src/app/lib/use-wheel-page-navigation.ts` (wheel), `packages/core/src/app/lib/use-click-page-navigation.ts` (click), `packages/core/src/app/lib/page-context.tsx` (page number for slide code)
- Data: page number in the URL; deck source in `slides/<id>/index.tsx`
- Proof: `packages/core/e2e/tests/viewer.spec.ts`, `packages/core/e2e/tests/toolbar.spec.ts`, `packages/core/e2e/tests/build.spec.ts`

## Live reload when a deck changes

Redraws the open deck when its source is saved, without a page refresh, and adds or removes decks as files appear.

- Reach: automatic while the dev server runs
- Start: `packages/core/src/vite/open-slide-plugin.ts`
- Code: `packages/core/src/app/lib/use-slide-module.ts` (swaps the open deck), `packages/core/src/vite/routes/watchers.ts` (tells the browser when folders or assets change), `packages/core/src/vite/recent-writes.ts` (ignores the server's own writes)
- Proof: `packages/core/e2e/tests/hmr.spec.ts`, `packages/core/src/vite/open-slide-plugin.test.ts`

## Thumbnail rail and page actions

Shows every page beside the canvas and lets a person reorder, add, duplicate and delete pages.

- Reach: left side of the deck screen; drag to reorder and use the page menu; changes need the dev server
- Start: `packages/core/src/app/components/thumbnail-rail.tsx`
- Code: `packages/core/src/app/components/thumbnail-rail-scroll.ts` (keeps the current page in view), `packages/core/src/app/routes/slide.tsx` (sends page changes and rolls back on failure), `packages/core/src/vite/routes/slides.ts` (page routes), `packages/core/src/editing/page-ops.ts` (rewrites the page list in source)
- Data: the default export array in `slides/<id>/index.tsx`; rail width in local storage
- Proof: `packages/core/src/app/components/thumbnail-rail-scroll.test.ts`, `packages/core/e2e/tests/viewer.spec.ts`

## Page overview grid

Shows all pages at once so a person can jump to one.

- Reach: the O key or the overview control, on the deck screen and while presenting
- Start: `packages/core/src/app/components/overview-grid.tsx`
- Proof: `packages/core/e2e/tests/viewer.spec.ts`, `packages/core/e2e/tests/present.spec.ts`

## Speaker notes

Lets an author write notes for each page under the canvas; they are saved as the author types and shown in the presenter window.

- Reach: Notes drawer at the bottom of the deck screen, on the dev server and not on small screens; the presenter window shows notes in any build
- Start: `packages/core/src/app/components/notes-drawer.tsx`
- Code: `packages/core/src/app/lib/inspector/use-notes.ts` (autosave and conflicts), `packages/core/src/vite/notes-plugin.ts` (reads and writes notes in source), `packages/core/src/app/components/note-markdown.tsx` (draws formatted notes), `packages/core/src/app/lib/note-markdown.ts` (parses them)
- Data: `export const notes` in `slides/<id>/index.tsx`; whether the drawer is open is in local storage
- Proof: `packages/core/src/vite/notes-plugin.test.ts`, `packages/core/e2e/tests/viewer.spec.ts`, `packages/core/src/app/lib/inspector/use-notes.test.ts`, `packages/core/src/app/lib/note-markdown.test.ts`, `packages/core/src/app/components/note-markdown.test.tsx`

## Present mode

Plays the deck in the window or full screen with keyboard, wheel, touch and an on-screen control bar.

- Reach: Present menu on the deck screen; Enter for the window, F for full screen
- Start: `packages/core/src/app/components/player.tsx`
- Code: `packages/core/src/app/components/present` (overlays and input hooks), `packages/core/src/app/components/present/control-bar.tsx` (controls near the bottom edge), `packages/core/src/app/components/present/use-touch-swipe.ts` (swipe and tap), `packages/core/src/app/components/present/curtain.tsx` (opening cover), `packages/core/src/app/components/present/jump-input.tsx` (type a page number)
- Data: position is in memory; nothing is saved
- Proof: `packages/core/e2e/tests/present.spec.ts`
- Docs: `apps/web/content/docs/core-feature/present-mode.mdx`

## Laser pointer, blackout and shortcut help

Gives the presenter a pointer, a black or white screen and a list of keys during a talk.

- Reach: in present mode, keys L, B, W and H
- Start: `packages/core/src/app/components/player.tsx`
- Code: `packages/core/src/app/components/present/laser-pointer.tsx` (pointer), `packages/core/src/app/components/present/blackout-overlay.tsx` (black and white screens), `packages/core/src/app/components/present/help-overlay.tsx` (key list)
- Proof: `packages/core/e2e/tests/present.spec.ts`

## Presenter window

Shows the current and next page, notes, a clock and time budgets in a second window that drives the audience window.

- Reach: P on the deck screen or in present mode, or Present menu; route `/s/:slideId/presenter`
- Start: `packages/core/src/app/routes/presenter.tsx`
- Code: `packages/core/src/app/components/present/use-presenter-channel.ts` (messages between the windows), `packages/core/src/app/components/present/page-timer.ts` (time per page), `packages/core/src/app/components/preview-step-host.tsx` (next page preview)
- Data: state passes over a BroadcastChannel; budgets come from `export const durations` in the deck source, in seconds
- Proof: `packages/core/e2e/tests/presenter.spec.ts`, `packages/core/src/app/components/present/page-timer.test.ts`

## Reveal steps on a page

Lets slide code show parts of a page one at a time before the deck moves on.

- Reach: `Steps`, `Step` and `useIsActivePage` imported from the core package in slide code
- Start: `packages/core/src/app/lib/step-context.tsx`
- Code: `packages/core/src/app/components/player.tsx` (advances steps before pages), `packages/core/src/index.ts` (public exports)
- Proof: `packages/core/e2e/tests/present.spec.ts`, `packages/core/e2e/tests/preview.spec.ts`
- Docs: `apps/web/content/docs/primitive/step.mdx`

## Page transitions and morphing elements

Animates the change between pages, and moves a matching element from one page to the next.

- Reach: `transition` on a deck or page, and `MorphElement`, in slide code
- Start: `packages/core/src/app/components/slide-transition-layer.tsx`
- Code: `packages/core/src/app/lib/transition.ts` (which transition applies), `packages/core/src/app/components/morph-element.tsx` (marks matching elements)
- Proof: `packages/core/src/app/lib/transition.test.ts`
- Docs: `apps/web/content/docs/primitive/transition.mdx`

## Preloading of slide images and fonts

Loads a deck's images and fonts ahead of time so pages do not appear half drawn.

- Reach: automatic when a deck opens; Present waits for it
- Start: `packages/core/src/app/components/slide-preload-layer.tsx`
- Code: `packages/core/src/app/routes/slide.tsx` (waits before presenting)
- Data: a per-tab record of decks already loaded
- Proof: none

## Slide error screens

Shows what broke in a deck, keeps the last working version on screen, and offers a prompt to paste to an agent.

- Reach: automatic when a deck does not compile or a page throws; the prompt is offered on the dev server only
- Start: `packages/core/src/app/components/slide-error.tsx`
- Code: `packages/core/src/app/lib/slide-errors.ts` (reads the error and builds the prompt), `packages/core/src/app/lib/use-slide-module.ts` (keeps the stale deck)
- Proof: `packages/core/e2e/tests/slide-errors.spec.ts`, `packages/core/src/app/lib/slide-errors.test.ts`

## Single page preview for agents

Draws one page at native size with no controls, so an agent or the desktop app can take a picture of it.

- Reach: route `/s/:slideId/preview` with `p` and `step` query values; dev server only
- Start: `packages/core/src/app/routes/preview.tsx`
- Code: `packages/core/src/vite/server-info-plugin.ts` (writes the running server's address for agents)
- Data: `node_modules/.open-slide/server.json` in the workspace
- Proof: `packages/core/e2e/tests/preview.spec.ts`, `packages/core/src/vite/server-info-plugin.test.ts`
