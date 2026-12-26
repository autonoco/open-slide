# Command line, desktop app, website and release

Part of the [feature map](../FEATURES.md). Edit this file, then run `node scripts/feature-map.mjs`.

**How it works**

- This is a pnpm workspace built with Turborepo. `packages/core` is the runtime and its commands, `packages/cli` is the scaffolder, `apps/web` is the website, `apps/desktop` is the Electron app and `apps/demo` is a sample workspace.
- A user's workspace holds only decks, themes, assets and `open-slide.config.ts`. The app, the Vite config and React tooling all come from the core package through `packages/core/src/vite/config.ts`.
- `open-slide dev` runs two processes. `packages/core/src/cli/dev.ts` is a parent that starts the real server as a child and starts it again when it exits with the restart code in `packages/core/src/supervision.ts`.
- The desktop app does not contain its own editor. `apps/desktop/src/main/server.ts` starts the bundled core dev server for the open workspace, and each tab in `apps/desktop/src/main/tabs.ts` is a web view of it.
- The desktop frame (tab strip, settings, welcome) is a separate React page in `apps/desktop/src/renderer`. It reaches the main process only through `apps/desktop/src/preload/shell.ts`.
- The core package ships its app as source files, not as a bundle, because Vite compiles them inside the user's workspace. The build in `packages/core/tsdown.config.ts` covers only the command line, Vite plugin and public API.
- The website is a Next.js app. Its docs are MDX files in `apps/web/content/docs`.

**Names that mislead**

- **`open-slide` command**: two packages use this name. The scaffolder in `packages/cli/src/index.ts` has `init`. The core package in `packages/core/src/cli/run.ts` has `dev`, `build`, `preview` and `sync:skills`.
- **Changelog**: the website page is written by hand in `apps/web/lib/changelog.ts`. The package changelog in `packages/core/CHANGELOG.md` is made by Changesets.
- **`apps/web/README.md`**: it is the text of the docs starter kit and says little about this site.

**Traps**

- `open-slide init` treats a folder that holds only dotfiles as empty, then writes its own `.gitignore` over any that is there. See `packages/cli/src/init.ts`.
- Syncing skills replaces the workspace's copy of each built-in skill, so local changes to those files are lost. The desktop app does this without asking, once for each core version. See `packages/core/src/cli/sync.ts` and `apps/desktop/src/main/index.ts`.
- The changelog test job in `.github/workflows/ci.yml` is allowed to fail, so a missing website entry does not stop a merge.
- What's New loads release notes from the address in `packages/core/src/vite/routes/update.ts`, which is the upstream project's site. The website here serves its own list from `apps/web/app/api/releases/route.ts`.
- No workflow in `.github/workflows` publishes the packages or builds the desktop app. Both are done by hand.

## Create a new workspace

Asks a few questions and makes a ready folder with a sample deck, config, agent instructions and installed packages.

- Reach: `npx @open-slide/cli init`
- Start: `packages/cli/src/index.ts`
- Code: `packages/cli/src/init.ts` (copies the template and installs), `packages/cli/src/package-manager.ts` (chooses npm, pnpm, yarn or bun), `packages/cli/src/git.ts` (first commit), `packages/cli/template` (files that are copied), `packages/cli` (the package)
- Data: the new folder
- Proof: `packages/cli/src/init.test.ts`, `packages/cli/src/package-manager.test.ts`
- Docs: `apps/web/content/docs/cli/init.mdx`

## Run the dev server

Starts the local app for a workspace and restarts itself when asked, on the same port.

- Reach: `open-slide dev`; restart from the command menu
- Start: `packages/core/src/cli/dev.ts`
- Code: `packages/core/src/cli` (all commands), `packages/core/src/cli/run.ts` (flags), `packages/core/src/cli/preflight.ts` (stops when the workspace has a conflicting Vite), `packages/core/src/supervision.ts` (restart signals), `packages/core/src/cli/ui.ts` (terminal output), `packages/core/src/vite/routes/restart.ts` (restart route)
- Data: `node_modules/.open-slide/` in the workspace
- Proof: `packages/core/src/cli/run.test.ts`, `packages/core/src/cli/preflight.test.ts`, `packages/core/src/cli/ui.test.ts`, `packages/core/src/supervision.test.ts`, `packages/core/e2e/tests/cli.spec.ts`
- Docs: `apps/web/content/docs/cli/dev.mdx`

## Keep built-in skills up to date

Copies the agent skills that come with the core package into the workspace, and offers to do so when they have changed.

- Reach: `open-slide sync:skills`, a question when the dev server starts, and automatic when the desktop app opens a workspace
- Start: `packages/core/src/cli/sync.ts`
- Code: `packages/core/src/cli/dev.ts` (check on start), `packages/core/skills` (the skills that are copied)
- Data: `.agents/skills` in the workspace, with links in `.claude/skills`
- Proof: none
- Docs: `apps/web/content/docs/cli/sync-skills.mdx`

## Workspace configuration

Sets the folders, port, allowed hosts, build options and agent switch for one workspace.

- Reach: `open-slide.config.ts` in the workspace
- Start: `packages/core/src/config.ts`
- Code: `packages/core/src/vite/open-slide-plugin.ts` (loads the file and passes it to the app), `packages/core/src/vite/config.ts` (uses it for the server)
- Proof: `packages/core/e2e/tests/build.spec.ts`
- Docs: `apps/web/content/docs/reference/config.mdx`

## Public API for slide code

Gives slide authors the components, hooks, canvas size and types they import in a deck.

- Reach: imports from `@open-slide/core` in slide code
- Start: `packages/core/src/index.ts`
- Code: `packages/core/src/app/lib/sdk.ts` (deck and page types), `packages/core/src/vite/index.ts` (entry for tools that build their own config)
- Proof: `packages/core/src/app/lib/sdk.test.ts` (canvas size only)
- Docs: `apps/web/content/docs/reference/slide-meta.mdx`

## What's New

Shows release notes for the installed version, once after an upgrade or on request.

- Reach: version number in the sidebar footer, and the command menu; dev server only, and not on a hosted build
- Start: `packages/core/src/app/components/update/whats-new-dialog.tsx`
- Code: `packages/core/src/app/components/update` (dialog, notes and card), `packages/core/src/app/lib/use-update.ts` (client state), `packages/core/src/vite/routes/update.ts` (version check and notes)
- Data: last seen version in local storage; notes come from the web
- Proof: `packages/core/e2e/tests/update.spec.ts`, `packages/core/src/vite/routes/update.test.ts`

## Update from inside the app

Would show an update card and install a newer core package with one click.

- Reach: none today; the card shows only when the server reports a newer version, and it never does
- Start: `packages/core/src/vite/routes/update.ts`
- Code: `packages/core/src/app/components/update/update-card.tsx` (card), `packages/core/src/app/lib/use-update.ts` (starts and follows an update)
- Proof: `packages/core/e2e/tests/dev-api.spec.ts`, `packages/core/e2e/tests/update.spec.ts`
- Status: retired, code remains; `selfUpdateDisabled` always returns true

## Desktop app window and tabs

Opens decks as tabs in one native window, with a Home tab, shortcuts and a menu.

- Reach: the desktop app; `pnpm dev:desktop` from the repository root
- Start: `apps/desktop/src/main/index.ts`
- Code: `apps/desktop/src/main` (main process), `apps/desktop/src/main/tabs.ts` (one web view for each tab), `apps/desktop/src/main/tab-order.ts` (recent order), `apps/desktop/src/main/menu.ts` (menus and shortcuts), `apps/desktop/src/main/security.ts` (limits on navigation and permissions), `apps/desktop/src/renderer/components/tab-strip.tsx` (tab bar), `packages/core/src/app/lib/desktop-routes.ts` (which addresses are tabs)
- Data: open tabs and window size in `settings.json` in the app's user data folder
- Proof: `apps/desktop/src/main/index.test.ts`, `apps/desktop/src/main/tabs.test.ts`, `apps/desktop/src/main/tab-order.test.ts`, `packages/core/src/app/lib/desktop-routes.test.ts`

## Desktop tab switcher

Shows pictures of open decks while a person holds Ctrl and presses Tab.

- Reach: Ctrl Tab in the desktop app
- Start: `apps/desktop/src/main/tab-switcher.ts`
- Code: `apps/desktop/src/main/covers.ts` (takes pictures of first pages in a hidden window), `apps/desktop/src/renderer/components/tab-switcher.tsx` (the overlay)
- Data: pictures in memory
- Proof: `apps/desktop/src/main/covers.test.ts`

## Desktop workspaces

Opens, creates and switches workspace folders, installs what a workspace needs, and asks before trusting a new one.

- Reach: welcome screen, File menu and settings in the desktop app
- Start: `apps/desktop/src/main/workspace-controller.ts`
- Code: `apps/desktop/src/main/workspace.ts` (inspects and creates folders), `apps/desktop/src/main/settings.ts` (recent and trusted folders), `apps/desktop/src/renderer/components/welcome.tsx` (welcome screen), `apps/desktop/src/renderer/components/create-workspace-dialog.tsx` (new workspace), `apps/desktop/src/renderer/lib/workspace-actions.ts` (actions shared by screens)
- Data: `settings.json` in the app's user data folder; the default workspace is `~/.open-slide/slides`
- Proof: `apps/desktop/src/main/workspace-controller.test.ts`

## Desktop dev server control

Starts, restarts and stops the dev server behind the desktop app, and shows its log when it fails.

- Reach: automatic when a workspace opens; server screen on failure
- Start: `apps/desktop/src/main/server.ts`
- Code: `apps/desktop/src/main/process.ts` (runs child processes), `apps/desktop/src/main/shell-env.ts` (reads PATH from the login shell), `apps/desktop/src/renderer/components/server-screen.tsx` (status and log)
- Data: one port for each workspace, kept in `settings.json` so browser storage carries over
- Proof: `apps/desktop/src/main/process.test.ts`

## Unsaved changes prompt on close and quit

Asks whether to save or discard edits before a tab, workspace or the app closes.

- Reach: closing, reloading, switching workspace, restarting or quitting in the desktop app
- Start: `apps/desktop/src/main/unsaved.ts`
- Code: `apps/desktop/src/main/quit.ts` (holds the quit), `apps/desktop/src/preload/view.ts` (bridge inside each deck tab), `packages/core/src/app/lib/desktop-host.ts` (messages between the app and the tab)
- Proof: `apps/desktop/src/main/unsaved.test.ts`, `apps/desktop/src/main/quit.test.ts`

## Desktop agent sign-in

Shows whether Claude Code and Codex are ready, downloads their command line tool when it is missing, and signs in or out.

- Reach: Agents section in desktop settings, and a step in the first run tour
- Start: `apps/desktop/src/main/agents.ts`
- Code: `apps/desktop/src/main/agent-logins.ts` (sign-in state), `apps/desktop/src/main/agent-cli.ts` (downloads and checks the pinned version), `apps/desktop/src/renderer/components/agents-section.tsx` (settings section), `apps/desktop/src/renderer/lib/agent-status.ts` (status text)
- Data: downloaded tools in the app's user data folder; credentials are kept by each tool
- Proof: `apps/desktop/src/main/agent-logins.test.ts`, `apps/desktop/src/renderer/lib/agent-status.test.ts`

## Desktop intro and first run tour

Plays a short opening animation with sound, then a tour of the features that ends with agent sign-in and choosing a workspace.

- Reach: first launch of the desktop app; Help menu, Welcome to open-slide, plays it again
- Start: `apps/desktop/src/renderer/components/onboarding.tsx`
- Code: `apps/desktop/src/renderer/components/onboarding-scenes.tsx` (pictures for each step), `apps/desktop/src/renderer/components/intro.tsx` (opening animation), `apps/desktop/src/renderer/lib/intro-score.ts` (sound), `apps/desktop/src/main/intro-window.ts` (its window), `apps/desktop/src/main/haptics.ts` (trackpad feedback on a Mac), `apps/desktop/src/renderer/components/slide-sketch.tsx` (sample slides)
- Data: `introSeen` and `onboarded` in `settings.json`
- Proof: none

## Desktop settings

Lets a person change the workspace, agents, window look and usage data choice in one dialog.

- Reach: Settings in the tab strip, in the app menu on a Mac and in the File menu elsewhere
- Start: `apps/desktop/src/renderer/components/settings.tsx`
- Code: `apps/desktop/src/renderer` (the frame's React app), `apps/desktop/src/preload` (bridges to the main process), `apps/desktop/src/shared` (types both sides use), `apps/desktop/src/main/settings.ts` (reads and writes the file)
- Data: `settings.json` in the app's user data folder
- Proof: none

## Desktop usage data

Sends anonymous usage and error events from packaged desktop builds unless the person turns it off.

- Reach: switch in desktop settings; `OPEN_SLIDE_TELEMETRY=0` or `DO_NOT_TRACK=1` also turn it off
- Start: `apps/desktop/src/main/telemetry.ts`
- Code: `apps/desktop/src/renderer/lib/report-errors.ts` (errors in the frame)
- Data: sent to PostHog; the choice is in `settings.json`
- Proof: `apps/desktop/src/main/telemetry.test.ts`
- Docs: `apps/web/content/docs/reference/desktop-telemetry.mdx`

## Desktop packaging

Builds installers for macOS, Windows and Linux.

- Reach: package scripts in `apps/desktop/package.json`, run by hand
- Start: `apps/desktop/electron-builder.yml`
- Code: `apps/desktop/electron.vite.config.ts` (builds main, preload and renderer), `apps/desktop/scripts/start.mjs` (development launch), `apps/desktop/scripts/build-native.mjs` (Mac haptics module), `apps/desktop/scripts/upload-sourcemaps.mjs` (error source maps)
- Proof: none
- Docs: `apps/desktop/README.md`
- Status: partial, there is no automatic update, signing setup or build job in this repository

## Website landing page

Introduces the project with a live sample deck, feature sections, questions and the install command.

- Reach: website route `/`
- Start: `apps/web/app/(home)/page.tsx`
- Code: `apps/web/components/landing` (page sections), `apps/web/components/landing/live-demo.tsx` (playable sample), `apps/web/components/landing/demo-slide/edge.tsx` (sample slide), `apps/web/components/landing/demo-slide/metrics.tsx` (sample slide), `apps/web/components/landing/demo-slide/orbits.tsx` (sample slide), `apps/web/components/landing/inspector.tsx` (editor illustration), `apps/web/components/landing/primitives.tsx` (illustrated building blocks), `apps/web/components/landing/wordmark.tsx` (animated logo), `apps/web/lib/github.ts` (star count)
- Proof: none

## Website desktop page

Presents the desktop app.

- Reach: website route `/desktop`
- Start: `apps/web/app/(home)/desktop/page.tsx`
- Code: `apps/web/components/desktop` (page sections), `apps/web/components/desktop/features.tsx` (feature list), `apps/web/components/desktop/window-mock.tsx` (drawn app window), `apps/web/components/desktop/blueprint-field.tsx` (animated background)
- Proof: none

## Website changelog and release feed

Lists releases for readers and serves the same list as data for the What's New dialog.

- Reach: website routes `/changelog` and `/api/releases`, with a share image for each version
- Start: `apps/web/lib/changelog.ts`
- Code: `apps/web/components/changelog/timeline.tsx` (page), `apps/web/lib/changelog-source.ts` (reads the package changelog), `apps/web/lib/releases.ts` (feed), `apps/web/app/api/releases/route.ts` (route), `apps/web/app/og/releases/[version]/route.tsx` (share image)
- Data: entries are written by hand in the start file
- Proof: `apps/web/lib/changelog.test.ts`, `apps/web/lib/releases.test.ts`

## Documentation site

Serves the user docs with search, and as plain markdown for agents.

- Reach: website routes under `/docs`, `/llms.txt` and `/llms-full.txt`, and any docs address ending in `.mdx`
- Start: `apps/web/app/docs/[[...slug]]/page.tsx`
- Code: `apps/web/content/docs` (the pages), `apps/web/lib/source.ts` (loads them), `apps/web/app/api/search/route.ts` (search), `apps/web/proxy.ts` (chooses markdown or a page), `apps/web/app/llms.mdx/docs/[[...slug]]/route.ts` (markdown pages), `apps/web` (the site)
- Proof: none

## Website share images and sitemap

Gives search engines and social sites the page list and a picture for each page.

- Reach: website routes `/sitemap.xml`, `/robots.txt` and `/og/docs/...`
- Start: `apps/web/lib/social-image.tsx`
- Code: `apps/web/app/sitemap.ts` (page list), `apps/web/app/robots.ts` (crawler rules), `apps/web/app/opengraph-image.tsx` (home picture), `apps/web/app/og/docs/[...slug]/route.tsx` (docs pictures)
- Proof: none

## Website usage data

Sends page views and errors from the website to PostHog through the site's own address.

- Reach: every page of the website
- Start: `apps/web/instrumentation-client.ts`
- Code: `apps/web/next.config.mjs` (passes `/ingest` on to PostHog)
- Data: held by PostHog
- Proof: none

## Demo workspace

Gives maintainers real decks and themes to work against.

- Reach: `pnpm dev` from the repository root
- Start: `apps/demo/open-slide.config.ts`
- Code: `apps/demo/slides` (sample decks), `apps/demo/themes` (sample themes)
- Proof: none

## Checks on every pull request

Runs formatting, lint, package contents, types, unit tests and browser tests, and labels each pull request by size.

- Reach: GitHub Actions on pull requests and pushes to `main` and `staging`
- Start: `.github/workflows/ci.yml`
- Code: `.github/workflows/pr-size.yml` (size label), `packages/core/playwright.config.ts` (browser tests), `packages/core/e2e` (tests and their sample workspace), `.github/dependabot.yml` (dependency updates)
- Proof: none

## Release the npm packages

Collects change notes, raises versions and publishes the core and scaffolder packages.

- Reach: `pnpm release` from the repository root, run by hand
- Start: `.changeset/config.json`
- Code: `packages/core/tsdown.config.ts` (builds core), `packages/cli/tsdown.config.ts` (builds the scaffolder and records the core version), `packages/core/scripts/check-pack.mjs` (checks that the package holds every file it imports)
- Data: change notes in `.changeset`; versions in each package file
- Proof: `packages/core/package.test.ts`
