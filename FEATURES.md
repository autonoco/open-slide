# Features

Every feature of open-slide and where its code lives. Find the feature here, then open its area file for the code and tests.

**Keep it current in the same pull request.** Add or change the feature in its `feature-map` file, then run `node scripts/feature-map.mjs`, which writes the tables below. CI runs `node scripts/feature-map.mjs --check` and fails when a path is gone, or when a new folder or a file over 300 lines is in no feature.

No tag means live. _(partial)_ means some of it works. _(behind a flag)_ means off by default. _(retired, code remains)_ means do not build on it.

<!-- index:start -->

### [Command line, desktop app, website and release](feature-map/cli-desktop-and-site.md)

| Feature | What it does | Start in |
| --- | --- | --- |
| Create a new workspace | Asks a few questions and makes a ready folder with a sample deck, config, agent instructions and installed packages. | `packages/cli/src/index.ts` |
| Run the dev server | Starts the local app for a workspace and restarts itself when asked, on the same port. | `packages/core/src/cli/dev.ts` |
| Keep built-in skills up to date | Copies the agent skills that come with the core package into the workspace, and offers to do so when they have changed. | `packages/core/src/cli/sync.ts` |
| Workspace configuration | Sets the folders, port, allowed hosts, build options and agent switch for one workspace. | `packages/core/src/config.ts` |
| Public API for slide code | Gives slide authors the components, hooks, canvas size and types they import in a deck. | `packages/core/src/index.ts` |
| What's New | Shows release notes for the installed version, once after an upgrade or on request. | `packages/core/src/app/components/update/whats-new-dialog.tsx` |
| Update from inside the app _(retired, code remains)_ | Would show an update card and install a newer core package with one click. | `packages/core/src/vite/routes/update.ts` |
| Desktop app window and tabs | Opens decks as tabs in one native window, with a Home tab, shortcuts and a menu. | `apps/desktop/src/main/index.ts` |
| Desktop tab switcher | Shows pictures of open decks while a person holds Ctrl and presses Tab. | `apps/desktop/src/main/tab-switcher.ts` |
| Desktop workspaces | Opens, creates and switches workspace folders, installs what a workspace needs, and asks before trusting a new one. | `apps/desktop/src/main/workspace-controller.ts` |
| Desktop dev server control | Starts, restarts and stops the dev server behind the desktop app, and shows its log when it fails. | `apps/desktop/src/main/server.ts` |
| Unsaved changes prompt on close and quit | Asks whether to save or discard edits before a tab, workspace or the app closes. | `apps/desktop/src/main/unsaved.ts` |
| Desktop agent sign-in | Shows whether Claude Code and Codex are ready, downloads their command line tool when it is missing, and signs in or out. | `apps/desktop/src/main/agents.ts` |
| Desktop intro and first run tour | Plays a short opening animation with sound, then a tour of the features that ends with agent sign-in and choosing a workspace. | `apps/desktop/src/renderer/components/onboarding.tsx` |
| Desktop settings | Lets a person change the workspace, agents, window look and usage data choice in one dialog. | `apps/desktop/src/renderer/components/settings.tsx` |
| Desktop usage data | Sends anonymous usage and error events from packaged desktop builds unless the person turns it off. | `apps/desktop/src/main/telemetry.ts` |
| Desktop packaging _(partial)_ | Builds installers for macOS, Windows and Linux. | `apps/desktop/electron-builder.yml` |
| Website landing page | Introduces the project with a live sample deck, feature sections, questions and the install command. | `apps/web/app/(home)/page.tsx` |
| Website desktop page | Presents the desktop app. | `apps/web/app/(home)/desktop/page.tsx` |
| Website changelog and release feed | Lists releases for readers and serves the same list as data for the What's New dialog. | `apps/web/lib/changelog.ts` |
| Documentation site | Serves the user docs with search, and as plain markdown for agents. | `apps/web/app/docs/[[...slug]]/page.tsx` |
| Website share images and sitemap | Gives search engines and social sites the page list and a picture for each page. | `apps/web/lib/social-image.tsx` |
| Website usage data | Sends page views and errors from the website to PostHog through the site's own address. | `apps/web/instrumentation-client.ts` |
| Demo workspace | Gives maintainers real decks and themes to work against. | `apps/demo/open-slide.config.ts` |
| Checks on every pull request | Runs formatting, lint, package contents, types, unit tests and browser tests, and labels each pull request by size. | `.github/workflows/ci.yml` |
| Release the npm packages | Collects change notes, raises versions and publishes the core and scaffolder packages. | `.changeset/config.json` |

### [Editing and the in-app agent](feature-map/editing-and-agent.md)

| Feature | What it does | Start in |
| --- | --- | --- |
| Select and format an element | Lets a person click anything on a page and change its text style, colors, spacing, borders and image in a side panel. | `packages/core/src/app/components/inspector/inspector-panel.tsx` |
| Edit text on the canvas | Lets a person type directly into a slide and style only the selected words. | `packages/core/src/app/components/inspector/inline-text-editor.tsx` |
| Move, resize, rotate and align | Lets a person drag elements with snapping guides, resize and rotate them, and line several up. | `packages/core/src/app/components/inspector/inspect-overlay.tsx` |
| Insert, copy, paste and delete elements | Adds text, shapes and images to a page, and copies elements within a deck or to another deck in the same tab. | `packages/core/src/app/lib/inspector/use-structure-editor.ts` |
| Replace and crop an image | Swaps an image for another asset and sets which part of it shows. | `packages/core/src/app/components/inspector/inspector-provider.tsx` |
| Image placeholder | Marks where a picture should go, and accepts an image dropped on it. | `packages/core/src/app/components/image-placeholder.tsx` |
| Page panel | Sets the page's background color, and shows its transition and reveal steps, when nothing is selected. | `packages/core/src/app/components/inspector/page-panel.tsx` |
| Save, discard, undo and redo | Collects visual edits so a person can save, throw away or step through them. | `packages/core/src/app/components/inspector/save-bar.tsx` |
| Writing edits to slide source | Turns a visual edit into the smallest safe change to the deck's code. | `packages/core/src/editing/edit-ops.ts` |
| Design panel and design tokens | Changes a deck's colors, fonts, type sizes and corner radius in one place, with a shuffle for new combinations. | `packages/core/src/app/components/style-panel/style-panel.tsx` |
| Comments on a slide | Pins a note to an element or a region so an agent can act on it later. | `packages/core/src/app/components/inspector/comment-layer.tsx` |
| In-app agent chat | Lets a person ask a coding agent to build or change the open deck, and watch its work, questions and permission requests. | `packages/core/src/app/components/agent/agent-panel.tsx` |
| Agent turns and conversation history | Runs one turn at a time for each conversation, and handles stop, edited messages, answers and saved history. | `packages/core/src/agent/runner.ts` |
| Claude Code and Codex connections | Finds the agent command line tools on the person's machine, installs the matching SDK in the workspace and runs turns with it. | `packages/core/src/agent/status.ts` |
| Agent supplied by a host _(behind a flag)_ | Lets a host connect each signed-in person to their own OpenClaw agent instead of a local tool. | `packages/core/src/agent/providers/openclaw.ts` |
| What the person is looking at | Records the open deck, page and selection so an agent in a terminal knows what "this slide" means. | `packages/core/src/vite/current-plugin.ts` |
| Skills for authoring agents | Gives coding agents written instructions for making decks and themes and for applying comments. | `packages/core/skills/slide-authoring` |

### [Export, sharing and hosted builds](feature-map/export-and-hosting.md)

| Feature | What it does | Start in |
| --- | --- | --- |
| Export menu and progress | Lists the export formats for the open deck and shows progress while a file is made. | `packages/core/src/app/routes/slide.tsx` |
| Export to HTML | Saves the deck as one web page that plays without this app, or as a ZIP when it has assets. | `packages/core/src/app/lib/export-html.ts` |
| Export to PDF | Saves the deck as a PDF with one page for each slide. | `packages/core/src/app/lib/export-pdf.ts` |
| Export to editable PowerPoint | Saves a PowerPoint file with real text boxes, shapes, pictures and speaker notes. | `packages/core/src/app/lib/export-pptx.ts` |
| Export for Google Slides | Saves a PowerPoint file adjusted so Google Slides imports its fonts and text well. | `packages/core/src/app/lib/export-pptx.ts` |
| Export to image PowerPoint | Saves a PowerPoint file where every slide is one picture, so it looks exactly like the deck but cannot be edited. | `packages/core/src/app/lib/export-pptx.ts` |
| Copy a link or embed code | Copies a link to the deck, an embed link or iframe code. | `packages/core/src/app/lib/share-links.ts` |
| Embedded player | Plays a deck inside another site's iframe with small controls. | `packages/core/src/app/routes/embed.tsx` |
| Share a document with people _(behind a flag)_ | Sets who can open a deck: only chosen people, everyone in the workspace, or anyone with the link, and lists or removes guests. | `packages/core/src/app/components/share/share-panel.tsx` |
| Static build of a workspace | Turns a workspace into plain files that any static web server can serve. | `packages/core/src/vite/config.ts` |
| Open the live editor from a published deck _(behind a flag)_ | Lets a signed-in person switch from the published copy to an editable one and back. | `packages/core/src/app/lib/hosted-editor.ts` |
| Save edits through a host without a dev server _(behind a flag)_ | Applies edits in the browser and sends the new source to the host, for a published deck that has no dev server behind it. | `packages/core/src/app/lib/inspector/worker-editor.ts` |
| Separate source and published copies _(behind a flag)_ | Keeps edits in a source folder and copies them to the served folder, with recovery if a step is interrupted. | `packages/core/src/vite/slide-source.ts` |
| Live edits seen by other viewers _(behind a flag)_ | Shows one person's saved edits to others who have the same deck open, before the page is rebuilt. | `packages/core/src/vite/editor-actions.ts` |
| Published deck thumbnails | Lets a published gallery show stored pictures instead of drawing every deck, and gives a host a page to make them from. | `packages/core/src/vite/published-previews-plugin.ts` |
| Dev server request checks | Stops other websites from using the dev server's write routes, and other machines from using the local agent. | `packages/core/src/http/request-guard.ts` |

### [Viewer and presenting](feature-map/viewer-and-presenting.md)

| Feature | What it does | Start in |
| --- | --- | --- |
| Deck gallery | Shows every deck in the workspace as a card with a live or stored first page, with search and sorting. | `packages/core/src/app/routes/home.tsx` |
| Create, rename, duplicate and delete a deck | Lets a person manage decks from the gallery without touching files. | `packages/core/src/vite/routes/slides.ts` |
| Folders for decks | Groups decks in the sidebar under named folders with an emoji or a color, by menu or by dragging a card. | `packages/core/src/app/components/sidebar/sidebar.tsx` |
| Theme gallery and theme page | Lists the workspace's themes with their colors, a demo deck, the prompt to copy and the decks that use them. | `packages/core/src/app/components/themes/theme-detail.tsx` |
| Asset manager | Uploads, renames, previews, filters and deletes images, fonts and other files, and shows which decks use a file before it is removed. | `packages/core/src/app/components/asset-view.tsx` |
| Logo and Google Fonts search | Finds a brand logo or a font on the web and saves it into the workspace as an asset. | `packages/core/src/app/components/asset-view.tsx` |
| Command menu | Jumps to a deck or page and runs actions such as overview, present, export, appearance and restart from the keyboard. | `packages/core/src/app/components/command/command-menu.tsx` |
| Light and dark appearance | Switches the app's own interface between light, dark and the system setting; deck pages do not change. | `packages/core/src/app/components/theme-toggle.tsx` |
| Interface language _(partial)_ | Shows the app's own interface in English, Spanish, Japanese, or Simplified or Traditional Chinese. | `packages/core/src/app/lib/locale-store.ts` |
| View a deck | Opens one deck with its current page, thumbnails and toolbar, and moves between pages by keyboard, wheel or click. | `packages/core/src/app/routes/slide.tsx` |
| Live reload when a deck changes | Redraws the open deck when its source is saved, without a page refresh, and adds or removes decks as files appear. | `packages/core/src/vite/open-slide-plugin.ts` |
| Thumbnail rail and page actions | Shows every page beside the canvas and lets a person reorder, add, duplicate and delete pages. | `packages/core/src/app/components/thumbnail-rail.tsx` |
| Page overview grid | Shows all pages at once so a person can jump to one. | `packages/core/src/app/components/overview-grid.tsx` |
| Speaker notes | Lets an author write notes for each page under the canvas; they are saved as the author types and shown in the presenter window. | `packages/core/src/app/components/notes-drawer.tsx` |
| Present mode | Plays the deck in the window or full screen with keyboard, wheel, touch and an on-screen control bar. | `packages/core/src/app/components/player.tsx` |
| Laser pointer, blackout and shortcut help | Gives the presenter a pointer, a black or white screen and a list of keys during a talk. | `packages/core/src/app/components/player.tsx` |
| Presenter window | Shows the current and next page, notes, a clock and time budgets in a second window that drives the audience window. | `packages/core/src/app/routes/presenter.tsx` |
| Reveal steps on a page | Lets slide code show parts of a page one at a time before the deck moves on. | `packages/core/src/app/lib/step-context.tsx` |
| Page transitions and morphing elements | Animates the change between pages, and moves a matching element from one page to the next. | `packages/core/src/app/components/slide-transition-layer.tsx` |
| Preloading of slide images and fonts | Loads a deck's images and fonts ahead of time so pages do not appear half drawn. | `packages/core/src/app/components/slide-preload-layer.tsx` |
| Slide error screens | Shows what broke in a deck, keeps the last working version on screen, and offers a prompt to paste to an agent. | `packages/core/src/app/components/slide-error.tsx` |
| Single page preview for agents | Draws one page at native size with no controls, so an agent or the desktop app can take a picture of it. | `packages/core/src/app/routes/preview.tsx` |

<!-- index:end -->
