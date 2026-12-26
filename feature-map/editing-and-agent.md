# Editing and the in-app agent

Part of the [feature map](../FEATURES.md). Edit this file, then run `node scripts/feature-map.mjs`.

**How it works**

- The deck's source file is the only store. There is no separate document format. Every visual change becomes an edit to `slides/<id>/index.tsx`, made by the syntax tree code in `packages/core/src/editing`.
- In dev, `packages/core/src/vite/loc-tags-plugin.ts` stamps each element with its source line and column. The editor uses that stamp to say which element it is changing.
- `packages/core/src/app/components/inspector/inspector-provider.tsx` holds the editor state in the browser: mode, selection and pending edits. Pending edits are applied to the page at once and stay in memory until they are saved.
- Saving sends one batch to `packages/core/src/vite/routes/edit.ts` on the dev server, which checks the request, rewrites the file and lets live reload redraw the deck.
- Inserted and duplicated elements are written at once by `packages/core/src/app/lib/inspector/use-structure-editor.ts`, together with any pending edits. Deleting, moving and restyling wait for Save.
- The Design panel has its own draft in `packages/core/src/app/components/style-panel/design-provider.tsx`. It shares the save bar and the undo history with the inspector.
- The in-app agent runs in the dev server process through `packages/core/src/agent/runner.ts`. Its events reach the browser over Vite's own socket, and it edits the same files, so its changes appear by live reload.
- A host can also run the editor against a published copy with a separate source folder. `packages/core/src/vite/slide-source.ts` owns that split.

**Names that mislead**

- **Inspector**: the code name for the whole visual editor. The interface calls its panel Format.
- **Style panel**: the code name for the panel the interface calls Design. It edits deck-wide tokens, not the selected element.
- **Worker editor**: `packages/core/src/app/lib/inspector/worker-editor.ts` is not a web worker. It saves edits through a host when there is no dev server.
- **Revert asset**: puts an image placeholder back in the source. It does not restore an older file.

**Traps**

- Undo for inserted and duplicated elements uses tokens kept in server memory in `packages/core/src/vite/routes/edit.ts`. They are lost when the dev server restarts, and undo is refused when the file has changed since that step.
- The edit, notes, design and comment routes only open `index.tsx`. A deck with another entry file can be viewed but not edited on the dev server. See `packages/core/src/editing/slide-ops.ts`.
- With a separate source folder, reading the design uses the published copy while saving merges into the source copy, with no check that the two match. See `packages/core/src/vite/design-plugin.ts`.
- The agent is off whenever a separate source folder is set, even when the config enables it. See `packages/core/src/vite/routes/context.ts`.
- Codex cannot ask for permission during a turn. Its supervised mode is a read-only sandbox instead. See `packages/core/src/agent/providers/codex.ts`.
- A file in `packages/core/src/app` that imports a new file elsewhere in core needs that file in the package's `files` list, or the published package breaks. `packages/core/scripts/check-pack.mjs` catches it.

## Select and format an element

Lets a person click anything on a page and change its text style, colors, spacing, borders and image in a side panel.

- Reach: Edit mode on the deck screen, then click an element; I toggles the Format panel
- Start: `packages/core/src/app/components/inspector/inspector-panel.tsx`
- Code: `packages/core/src/app/components/inspector` (all editor parts), `packages/core/src/app/components/inspector/inspector-provider.tsx` (state and pending edits), `packages/core/src/app/components/inspector/pending-edits.ts` (merges edits to one element), `packages/core/src/app/components/panel/panel-fields.tsx` (number, color and select fields), `packages/core/src/app/lib/inspector` (finding elements, geometry and colors), `packages/core/src/app/lib/inspector/fiber.ts` (maps a page element to its source)
- Data: pending edits in memory; saved in `slides/<id>/index.tsx`
- Proof: `packages/core/e2e/tests/inspector.spec.ts`, `packages/core/e2e/tests/editor-ux.spec.ts`, `packages/core/src/app/components/inspector/pending-edits.test.ts`, `packages/core/src/app/lib/inspector/fiber.test.ts`, `packages/core/src/app/lib/inspector/number-expr.test.ts`
- Docs: `apps/web/content/docs/core-feature/inspector.mdx`

## Edit text on the canvas

Lets a person type directly into a slide and style only the selected words.

- Reach: double click text in Edit mode, or select it and press Enter; Escape steps back out
- Start: `packages/core/src/app/components/inspector/inline-text-editor.tsx`
- Code: `packages/core/src/app/lib/inspector/text-edit-timeline.ts` (keeps typing and formatting in order for undo), `packages/core/src/app/lib/inspector/text-selection.ts` (selected range), `packages/core/src/app/lib/inspector/inline-text.ts` (text as source sees it), `packages/core/src/app/lib/text-diff.ts` (smallest change)
- Data: pending edits in memory until saved
- Proof: `packages/core/src/app/lib/inspector/text-edit-timeline.test.ts`, `packages/core/e2e/tests/editor-ux.spec.ts`, `packages/core/e2e/tests/editor-whitespace.spec.ts`

## Move, resize, rotate and align

Lets a person drag elements with snapping guides, resize and rotate them, and line several up.

- Reach: drag an element or its handles in Edit mode; Shift click selects more; arrow keys nudge
- Start: `packages/core/src/app/components/inspector/inspect-overlay.tsx`
- Code: `packages/core/src/app/components/inspector/arrange-panel.tsx` (position, size, align and order fields), `packages/core/src/app/lib/inspector/use-visual-editor.ts` (drag sessions), `packages/core/src/app/lib/inspector/geometry.ts` (resize and snap math), `packages/core/src/app/lib/inspector/visual-dom.ts` (reads and writes the page while dragging)
- Data: pending edits in memory until saved
- Proof: `packages/core/e2e/tests/visual-editor.spec.ts`, `packages/core/e2e/tests/visual-resize-regressions.spec.ts`, `packages/core/src/app/lib/inspector/geometry.test.ts`

## Insert, copy, paste and delete elements

Adds text, shapes and images to a page, and copies elements within a deck or to another deck in the same tab.

- Reach: insert toolbar in Edit mode, right click on the canvas, and the usual copy, cut, paste and delete keys
- Start: `packages/core/src/app/lib/inspector/use-structure-editor.ts`
- Code: `packages/core/src/app/components/inspector/insert-toolbar.tsx` (text, shape and image), `packages/core/src/app/components/inspector/canvas-context-menu.tsx` (right click menu), `packages/core/src/app/lib/inspector/element-templates.ts` (source for new elements), `packages/core/src/editing/structure-ops.ts` (plans the change to the source)
- Data: inserts and copies are written to source at once, deletes wait for Save; the clipboard is in memory for the tab
- Proof: `packages/core/e2e/tests/editor-create.spec.ts`, `packages/core/src/editing/structure-ops.test.ts`

## Replace and crop an image

Swaps an image for another asset and sets which part of it shows.

- Reach: select an image in Edit mode, then use the image controls in the Format panel
- Start: `packages/core/src/app/components/inspector/inspector-provider.tsx`
- Code: `packages/core/src/app/components/inspector/asset-picker-dialog.tsx` (choose a file), `packages/core/src/app/components/inspector/image-crop-dialog.tsx` (crop), `packages/core/src/vite/asset-imports.ts` (asset imports in source)
- Data: an asset import and styles in `slides/<id>/index.tsx`
- Proof: `packages/core/src/editing/edit-ops.test.ts`

## Image placeholder

Marks where a picture should go, and accepts an image dropped on it.

- Reach: `ImagePlaceholder` in slide code; drop a file on it in dev
- Start: `packages/core/src/app/components/image-placeholder.tsx`
- Code: `packages/core/src/editing/placeholder-id.ts` (identifies one placeholder), `packages/core/src/editing/revert-asset.ts` (turns an image back into a placeholder)
- Data: the file goes to `slides/<id>/assets/` and the source is changed to use it
- Proof: `packages/core/src/editing/revert-asset.test.ts`
- Docs: `apps/web/content/docs/reference/image-placeholder.mdx`

## Page panel

Sets the page's background color, and shows its transition and reveal steps, when nothing is selected.

- Reach: Format panel in Edit mode with no element selected
- Start: `packages/core/src/app/components/inspector/page-panel.tsx`
- Code: `packages/core/src/app/components/panel/editor-sidebar.tsx` (chooses Format or Design), `packages/core/src/app/components/panel` (shared sidebar frame and resize handle)
- Data: pending edits in memory until saved
- Proof: none; `packages/core/e2e/tests/panel-motion.spec.ts` covers only the sidebar frame

## Save, discard, undo and redo

Collects visual edits so a person can save, throw away or step through them.

- Reach: save bar on the deck screen; in Edit mode also Cmd S or Ctrl S, and Cmd Z or Ctrl Z
- Start: `packages/core/src/app/components/inspector/save-bar.tsx`
- Code: `packages/core/src/app/components/history-provider.tsx` (undo and redo stack), `packages/core/src/app/components/panel/save-card.tsx` (the bar itself), `packages/core/src/app/lib/unsaved.ts` (tells the desktop app about unsaved work)
- Data: in memory in the tab
- Proof: `packages/core/e2e/tests/inspector-history.spec.ts`, `packages/core/e2e/tests/editor-save-failure.spec.ts`, `packages/core/src/app/lib/unsaved.test.ts`

## Writing edits to slide source

Turns a visual edit into the smallest safe change to the deck's code.

- Reach: dev server routes `/__edit`, `/__edit/batch`, `/__edit/restore` and `/__edit/revert-asset`
- Start: `packages/core/src/editing/edit-ops.ts`
- Code: `packages/core/src/editing` (all source rewriting), `packages/core/src/editing/batch-edit.ts` (applies several edits in one pass), `packages/core/src/vite/routes/edit.ts` (routes and undo tokens), `packages/core/src/app/lib/inspector/use-editor.ts` (client calls), `packages/core/src/vite/loc-tags-plugin.ts` (source positions on elements), `packages/core/src/vite/file-lock.ts` (one write at a time)
- Data: `slides/<id>/index.tsx`; undo tokens in server memory
- Proof: `packages/core/src/editing/edit-ops.test.ts`, `packages/core/src/editing/batch-edit.test.ts`, `packages/core/src/vite/loc-tags-plugin.test.ts`, `packages/core/src/vite/lazy-editor.test.ts`, `packages/core/e2e/tests/inspector.spec.ts`

## Design panel and design tokens

Changes a deck's colors, fonts, type sizes and corner radius in one place, with a shuffle for new combinations.

- Reach: Design control on the deck screen, or the D key; dev server only
- Start: `packages/core/src/app/components/style-panel/style-panel.tsx`
- Code: `packages/core/src/app/components/style-panel` (draft, live preview and panel), `packages/core/src/app/lib/design.ts` (tokens to CSS variables), `packages/core/src/app/lib/design-presets.ts` (shuffle choices), `packages/core/src/vite/design-plugin.ts` (reads and writes tokens in source)
- Data: `const design` in `slides/<id>/index.tsx`
- Proof: `packages/core/e2e/tests/design.spec.ts`, `packages/core/src/vite/design-plugin.test.ts`, `packages/core/src/app/lib/design.test.ts`

## Comments on a slide

Pins a note to an element or a region so an agent can act on it later.

- Reach: Comment mode on the deck screen; click an element or drag a box; dev server only
- Start: `packages/core/src/app/components/inspector/comment-layer.tsx`
- Code: `packages/core/src/app/lib/inspector/use-comments.ts` (client calls), `packages/core/src/vite/routes/comments.ts` (dev routes), `packages/core/src/editing/comments.ts` (reads and writes markers), `packages/core/skills/apply-comments` (instructions an agent follows)
- Data: `@slide-comment` markers inside `slides/<id>/index.tsx`
- Proof: `packages/core/e2e/tests/comments.spec.ts`, `packages/core/src/editing/comments.test.ts`

## In-app agent chat

Lets a person ask a coding agent to build or change the open deck, and watch its work, questions and permission requests.

- Reach: agent panel on the deck screen, or the A key; New deck opens it too; dev server only
- Start: `packages/core/src/app/components/agent/agent-panel.tsx`
- Code: `packages/core/src/app/components/agent` (composer, menus and history), `packages/core/src/app/components/agent/transcript.tsx` (messages, tools and questions), `packages/core/src/app/components/agent/agent-presence.tsx` (shows on the canvas that the agent is working), `packages/core/src/app/lib/agent/use-agent.ts` (client store), `packages/core/src/vite/routes/agent.ts` (session routes), `packages/core/src/vite/routes/agent-events.ts` (live events)
- Data: `node_modules/.open-slide/agent-sessions.json` in the workspace; chosen agent, model and mode in local storage
- Proof: `packages/core/e2e/tests/agent.spec.ts`, `packages/core/src/vite/routes/agent.test.ts`, `packages/core/src/vite/routes/agent-events.test.ts`
- Docs: `apps/web/content/docs/core-feature/agent.mdx`

## Agent turns and conversation history

Runs one turn at a time for each conversation, and handles stop, edited messages, answers and saved history.

- Reach: called by the agent routes; no screen of its own
- Start: `packages/core/src/agent/runner.ts`
- Code: `packages/core/src/agent` (runner, prompt, store and detection), `packages/core/src/agent/store.ts` (saves conversations), `packages/core/src/agent/prompt.ts` (adds the open deck, page and selection)
- Data: `node_modules/.open-slide/agent-sessions.json` in the workspace
- Proof: `packages/core/src/agent/runner.test.ts`, `packages/core/src/agent/store.test.ts`, `packages/core/src/agent/prompt.test.ts`, `packages/core/src/vite/api-plugin.test.ts`

## Claude Code and Codex connections

Finds the agent command line tools on the person's machine, installs the matching SDK in the workspace and runs turns with it.

- Reach: connect view in the agent panel; routes `/__agent/status` and `/__agent/install`
- Start: `packages/core/src/agent/status.ts`
- Code: `packages/core/src/agent/detect.ts` (finds tools and SDKs), `packages/core/src/agent/providers/claude.ts` (Claude Code), `packages/core/src/agent/providers/codex.ts` (Codex), `packages/core/src/app/components/agent/connect-view.tsx` (connect screen)
- Data: the SDK is a dev dependency of the workspace; sign-in belongs to each tool
- Proof: `packages/core/src/agent/detect.test.ts`, `packages/core/src/agent/providers/claude.test.ts`, `packages/core/src/agent/providers/codex.test.ts`

## Agent supplied by a host

Lets a host connect each signed-in person to their own OpenClaw agent instead of a local tool.

- Reach: the same agent panel when a host runs the dev server
- Start: `packages/core/src/agent/providers/openclaw.ts`
- Code: `packages/core/src/http/hosted-agent.ts` (reads the identity the host forwards), `packages/core/src/vite/routes/agent.ts` (keeps each person's conversations apart)
- Data: `node_modules/.open-slide/agent-sessions.hosted.json` in the workspace
- Proof: `packages/core/src/agent/providers/openclaw.test.ts`, `packages/core/src/http/hosted-agent.test.ts`
- Status: behind a flag, on only when a host sets the hosted build variable

## What the person is looking at

Records the open deck, page and selection so an agent in a terminal knows what "this slide" means.

- Reach: automatic in dev; used by the `current-slide` skill
- Start: `packages/core/src/vite/current-plugin.ts`
- Code: `packages/core/skills/current-slide` (tells the agent how to read it), `packages/core/src/app/routes/slide.tsx` (sends the current state)
- Data: `node_modules/.open-slide/current.json` in the workspace
- Proof: none

## Skills for authoring agents

Gives coding agents written instructions for making decks and themes and for applying comments.

- Reach: `.agents/skills` in a workspace, copied there by the scaffolder and by `open-slide sync:skills`
- Start: `packages/core/skills/slide-authoring`
- Code: `packages/core/skills/create-slide` (new deck), `packages/core/skills/create-theme` (new theme), `packages/core/src/cli/sync.ts` (copies them)
- Proof: none
- Docs: `apps/web/content/docs/skills/overview.mdx`
