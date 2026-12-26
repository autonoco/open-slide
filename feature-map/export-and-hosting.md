# Export, sharing and hosted builds

Part of the [feature map](../FEATURES.md). Edit this file, then run `node scripts/feature-map.mjs`.

**How it works**

- Every export runs in the browser. There is no export server. The menu is in `packages/core/src/app/routes/slide.tsx`, and the same actions are in `packages/core/src/app/components/command/slide-command-menu.tsx`.
- PDF and PowerPoint exports first draw every page off screen in its final state. PDF does this in `packages/core/src/app/lib/export-pdf.ts`, PowerPoint in `packages/core/src/app/lib/pptx/render.ts`.
- The editable PowerPoint path measures the drawn page with `packages/core/src/app/lib/pptx/measure.ts`, turns it into a neutral scene, and writes the file with `packages/core/src/app/lib/pptx/ooxml.ts`.
- A static build has no server of its own. `packages/core/src/cli/build.ts` writes plain files to `dist/`, and all the dev routes are absent.
- A host can serve the published build and also run a live editor. The browser side of that is chosen by build environment variables read in `packages/core/src/app/lib/hosted-editor.ts`.
- With a host, decks can have two copies: the source being edited and the published copy being served. `packages/core/src/vite/slide-source.ts` moves changes from one to the other.
- Requests that write are checked for origin in `packages/core/src/http/request-guard.ts`, and for content type only where a route asks for a JSON body. The agent routes also refuse other machines unless a host is in charge.

**Names that mislead**

- **`allowHtmlDownload`**: this build option hides every export, PDF and PowerPoint included, not only HTML. See `packages/core/src/app/routes/slide.tsx`.
- **Embed**: `packages/core/src/app/routes/embed.tsx` is a player for an iframe. It is not the HTML export, which has its own small player.
- **Google Slides export**: it saves a PowerPoint file tuned for import. It does not talk to a Google account. See `packages/core/src/app/lib/export-pptx.ts`.
- **Hosted**: in this code it means a host runs the dev server or serves the build for signed-in people. An ordinary static deploy is not "hosted".

**Traps**

- A blank or half drawn page in a PDF or PowerPoint file usually means the page was not ready. Both exports wait for fonts with no limit, up to 10 seconds for `data-waitfor` targets and up to 15 seconds for animations. See `packages/core/src/app/lib/print-ready.ts` and the two export files. The HTML export has none of these waits.
- PDF export removes box shadows and gradient backgrounds on purpose. See `packages/core/src/app/lib/export-pdf.ts`.
- PDF export is refused in Safari. See `isSafari` in `packages/core/src/app/lib/export-pdf.ts`.
- HTML export skips any asset it fails to fetch and gives no warning, so the saved file can keep a dead address. See `packages/core/src/app/lib/export-html.ts`.
- Both PowerPoint exports report the `done` phase in a `finally` block, so it does not mean success. The deck screen replaces the toast with an error when the export throws. See `packages/core/src/app/lib/export-pptx.ts`.
- The HTML file has no page transitions and its player is separate code, so a fix in present mode does not reach it. See `packages/core/src/app/lib/export-html.ts`.

## Export menu and progress

Lists the export formats for the open deck and shows progress while a file is made.

- Reach: Export menu on the deck screen, the More menu on small screens, and the command menu
- Start: `packages/core/src/app/routes/slide.tsx`
- Code: `packages/core/src/app/components/export-progress-toast.tsx` (progress toast), `packages/core/src/app/components/command/slide-command-menu.tsx` (same actions by keyboard)
- Proof: none
- Docs: `apps/web/content/docs/core-feature/export.mdx`

## Export to HTML

Saves the deck as one web page that plays without this app, or as a ZIP when it has assets.

- Reach: Export menu, HTML
- Start: `packages/core/src/app/lib/export-html.ts`
- Code: `packages/core/src/app/lib/dom.ts` (download helper)
- Data: a file saved by the browser
- Proof: none

## Export to PDF

Saves the deck as a PDF with one page for each slide.

- Reach: Export menu, PDF; the browser shows its print dialog, the desktop app saves a file directly
- Start: `packages/core/src/app/lib/export-pdf.ts`
- Code: `packages/core/src/app/lib/print-ready.ts` (waits for fonts and animations), `packages/core/src/app/lib/desktop.ts` (hands the print to the desktop app), `apps/desktop/src/main/pdf.ts` (desktop print and save dialog)
- Data: a file saved by the browser or the desktop app
- Proof: `packages/core/src/app/lib/print-ready.test.ts`

## Export to editable PowerPoint

Saves a PowerPoint file with real text boxes, shapes, pictures and speaker notes.

- Reach: Export menu, PowerPoint
- Start: `packages/core/src/app/lib/export-pptx.ts`
- Code: `packages/core/src/app/lib/pptx` (all conversion code), `packages/core/src/app/lib/pptx/measure.ts` (reads the drawn page into shapes), `packages/core/src/app/lib/pptx/css.ts` (reads borders, shadows, gradients and transforms), `packages/core/src/app/lib/pptx/text-lines.ts` (keeps line breaks), `packages/core/src/app/lib/pptx/raster.ts` (turns what cannot be converted into a picture), `packages/core/src/app/lib/pptx/ooxml.ts` (writes the file), `packages/core/src/app/lib/pptx/fonts.ts` (picks the font name written for each text)
- Data: a file saved by the browser
- Proof: `packages/core/e2e/tests/export.spec.ts`, `packages/core/src/app/lib/pptx/ooxml.test.ts`, `packages/core/src/app/lib/pptx/css.test.ts`, `packages/core/src/app/lib/pptx/text-lines.test.ts`, `packages/core/src/app/lib/pptx/link.test.ts`, `packages/core/src/app/lib/pptx/bullet-width.test.ts`

## Export for Google Slides

Saves a PowerPoint file adjusted so Google Slides imports its fonts and text well.

- Reach: Export menu, Google Slides
- Start: `packages/core/src/app/lib/export-pptx.ts`
- Code: `packages/core/src/app/lib/pptx/fonts.ts` (chooses fonts Google Slides has), `packages/core/src/app/lib/pptx/measure.ts` (target specific layout)
- Data: a file saved by the browser, named `<deck>.google-slides.pptx`
- Proof: `packages/core/src/app/lib/pptx/google-slides.test.ts`

## Export to image PowerPoint

Saves a PowerPoint file where every slide is one picture, so it looks exactly like the deck but cannot be edited.

- Reach: Export menu, image PowerPoint
- Start: `packages/core/src/app/lib/export-pptx.ts`
- Code: `packages/core/src/app/lib/pptx/render.ts` (draws pages off screen)
- Data: a file saved by the browser
- Proof: `packages/core/e2e/tests/export.spec.ts`

## Copy a link or embed code

Copies a link to the deck, an embed link or iframe code.

- Reach: Share menu on the deck screen
- Start: `packages/core/src/app/lib/share-links.ts`
- Code: `packages/core/src/app/routes/slide.tsx` (menu)
- Proof: `packages/core/src/app/lib/share-links.test.ts`, `packages/core/e2e/tests/embed.spec.ts`

## Embedded player

Plays a deck inside another site's iframe with small controls.

- Reach: route `/s/:slideId/embed`
- Start: `packages/core/src/app/routes/embed.tsx`
- Code: `packages/core/src/app/components/slide-canvas.tsx` (draws the page), `packages/core/src/app/components/slide-transition-layer.tsx` (transitions)
- Proof: `packages/core/e2e/tests/embed.spec.ts`

## Share a document with people

Sets who can open a deck: only chosen people, everyone in the workspace, or anyone with the link, and lists or removes guests.

- Reach: Share panel on the deck screen, in place of the copy menu, on a hosted build
- Start: `packages/core/src/app/components/share/share-panel.tsx`
- Code: `packages/core/src/app/components/share` (panel), `packages/core/src/app/lib/document-shares.ts` (requests to the host and access rules)
- Data: held by the host, not in this repository
- Proof: `packages/core/src/app/lib/document-shares.test.ts`
- Status: behind a flag, on only when a host sets the hosted build variable

## Static build of a workspace

Turns a workspace into plain files that any static web server can serve.

- Reach: `open-slide build`, then `open-slide preview` to try it
- Start: `packages/core/src/vite/config.ts`
- Code: `packages/core/src/cli/build.ts` (command), `packages/core/src/vite/open-slide-plugin.ts` (build options passed to the app), `packages/core/src/config.ts` (option names and defaults)
- Data: `dist/` in the workspace, or the folder given by a flag
- Proof: `packages/core/e2e/tests/build.spec.ts`
- Docs: `apps/web/content/docs/cli/build.mdx`

## Open the live editor from a published deck

Lets a signed-in person switch from the published copy to an editable one and back.

- Reach: Edit on a published deck; adds `edit=1` to the address
- Start: `packages/core/src/app/lib/hosted-editor.ts`
- Code: `packages/core/src/app/components/inspector/inspector-provider.tsx` (starts in Edit mode), `packages/core/src/vite/editor-authorization-plugin.ts` (refuses writes the host did not allow), `packages/core/src/app/lib/editor-relay-access.ts` (checks access before live updates)
- Proof: `packages/core/src/app/lib/hosted-editor.test.ts`, `packages/core/src/app/lib/editor-relay-access.test.ts`, `packages/core/src/vite/lazy-editor.test.ts`
- Status: behind a flag, on only when a host sets the hosted build variable

## Save edits through a host without a dev server

Applies edits in the browser and sends the new source to the host, for a published deck that has no dev server behind it.

- Reach: Save on a build made with the worker editor variable
- Start: `packages/core/src/app/lib/inspector/worker-editor.ts`
- Code: `packages/core/src/editing/batch-edit.ts` (the same edit code the dev server uses), `packages/core/src/app/lib/inspector/use-editor.ts` (chooses this path)
- Data: source files and publication state held by the host
- Proof: `packages/core/src/app/lib/inspector/worker-editor.test.ts`, `packages/core/e2e/tests/worker-editor.spec.ts`
- Status: behind a flag, on only when a host sets the worker editor build variable

## Separate source and published copies

Keeps edits in a source folder and copies them to the served folder, with recovery if a step is interrupted.

- Reach: a host passes a source folder when it creates the Vite config; the app shows a retry when publishing did not finish
- Start: `packages/core/src/vite/slide-source.ts`
- Code: `packages/core/src/vite/editor-source-boundary.ts` (keeps the two folders apart), `packages/core/src/vite/routes/slides.ts` (publish and retirement routes), `packages/core/src/app/lib/slide-publication.ts` (messages and retry)
- Data: two folders on disk, with a journal of unfinished steps
- Proof: `packages/core/src/vite/lazy-editor.test.ts`, `packages/core/src/vite/editor-source-boundary.test.ts`, `packages/core/src/app/lib/slide-publication.test.ts`
- Status: behind a flag, on only when a host passes a source folder

## Live edits seen by other viewers

Shows one person's saved edits to others who have the same deck open, before the page is rebuilt.

- Reach: automatic when a host turns on editor broadcasts
- Start: `packages/core/src/vite/editor-actions.ts`
- Code: `packages/core/src/app/lib/replay-editor-actions.ts` (applies edits in the other browser), `packages/core/src/app/lib/editor-action-protocol.ts` (message format)
- Data: messages only; the source file stays the record
- Proof: `packages/core/src/vite/editor-actions.test.ts`, `packages/core/e2e/tests/editor-actions.spec.ts`
- Status: behind a flag, on only when a host asks for broadcasts

## Published deck thumbnails

Lets a published gallery show stored pictures instead of drawing every deck, and gives a host a page to make them from.

- Reach: gallery cards in a static build; route `/__documents` for the tool that takes the pictures
- Start: `packages/core/src/vite/published-previews-plugin.ts`
- Code: `packages/core/src/app/gallery-capture.tsx` (draws a first page and says when it is ready), `packages/core/src/app/routes/home.tsx` (shows the pictures)
- Data: `slides/.documents/index.json` and the pictures beside it
- Proof: `packages/core/src/vite/published-previews-plugin.test.ts`

## Dev server request checks

Stops other websites from using the dev server's write routes, and other machines from using the local agent.

- Reach: every dev route that changes something
- Start: `packages/core/src/http/request-guard.ts`
- Code: `packages/core/src/http` (request checks and host identity), `packages/core/src/vite/api-plugin.ts` (registers the dev routes), `packages/core/src/vite/routes/context.ts` (shared paths and replies), `packages/core/src/vite/content-digest-plugin.ts` (response digest for a host that relays files), `packages/core/src/vite/fs-deny.ts` (keeps saved agent conversations from being served)
- Proof: `packages/core/src/http/request-guard.test.ts`, `packages/core/src/vite/content-digest-plugin.test.ts`, `packages/core/src/vite/fs-deny.test.ts`, `packages/core/e2e/tests/dev-api.spec.ts`
