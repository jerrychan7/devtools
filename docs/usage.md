# Usage guide

English | [简体中文](usage.zh-CN.md)

Reference for setting devtools-anywhere up. Quick start: [README](../README.md). How it works: [design](design.md). What works, what cannot be done, and how it differs from Chrome: [limitations](limitations.md).

## Pick a setup

| Scenario | Setup |
|---|---|
| Any page, self-hosted, with shell mode | [Script tag](#script-tag) |
| Any page, nothing to host | [Script tag](#script-tag) from a CDN |
| Vite project, in development | [Vite plugin](#vite) |
| A page on a phone, inspected from a computer | [Remote debugging](#remote-debugging) |
| DevTools in a box of the page's own layout | [Element placed by the page](#element-placed-by-the-page) |

## Script tag

```bash
npm i devtools-anywhere @devtools-anywhere/devtools-frontend
```

Serve the two packages' `dist/`, and put the probe first in `<head>`, synchronous:

```html
<script src="/devtools-anywhere/dist/probe.iife.js"
  data-devtools-frontend-url="/devtools-frontend/dist/anywhere_app.html"></script>
```

From jsDelivr or unpkg, pin an exact version: the probe loads the frontend of that same version from there.

```html
<script src="https://cdn.jsdelivr.net/npm/devtools-anywhere@0.2.0/dist/probe.iife.js"></script>
```

| | Self-hosted | CDN (jsDelivr, unpkg) |
|---|---|---|
| `data-devtools-frontend-url` | Required | Optional: the frontend of the same version on the CDN |
| Shell mode | On by default | On by default, without the [Service Worker](#service-worker) |
| UI languages | All, with `@devtools-anywhere/devtools-frontend-locales` in the frontend's directory | English and Chinese |

- After the page loads, the probe mounts one `<devtools-anywhere>` under `<html>`, whatever the page has; a second probe only warns.
- Caching: files under the frontend's `bundle/` are named after their content (cache for good); serve `anywhere_app.html` with `Cache-Control: no-cache`.

### Attributes

| Attribute | Vite option | Default | Effect |
|---|---|---|---|
| `data-devtools-frontend-url` | `devtoolsFrontendUrl` | Script tag from jsDelivr or unpkg: the frontend of the same version there. Other script tags: none. Vite: the installed frontend | The frontend's `anywhere_app.html`. Without one, no panel is mounted |
| `data-no-panel` | — | Off | No panel and no shell mode, whatever the frontend: for a page only [debugged remotely](#remote-debugging) |
| `data-bundle` | — | Next to the probe | URL of `devtools-anywhere.iife.js` |
| `data-open-immediately` | `openImmediately` | Off | Opens DevTools as the page loads |
| `data-default-shell-mode` | `defaultShellMode` | `on` | `off`: no shell mode, the panel covers the page |
| `data-shell-mode-locked` | `shellModeLocked` | Off | Follows `data-default-shell-mode`, ignoring the user's choice (kept for later) and hiding DevTools' switch |
| `data-no-toggler` | `noToggler` | Off | Hides the F12 button |
| `data-service-worker` | `serviceWorker` (on / off) | Off | Turns the [Service Worker](#service-worker) on. As an attribute, its URL (empty: next to the bundle) |
| `data-remote` | `remote` | Off | Connects to a [remote debugging](#remote-debugging) server: its URL (empty: where the probe is served from) |
| `data-id-in-query` | `idInQuery` | Off | For a server with `idInQuery` |
| `data-frame-origins` | `frameOrigins` (array) | None | Origins of [cross-origin iframes](#cross-origin-iframes) this page's DevTools debugs, space-separated; `sandboxed` for its [sandboxed iframes](#sandboxed-iframes) |
| `data-parent-origins` | `parentOrigins` (array) | None | Origins of the pages that may debug this one in their iframe, space-separated |

### Cross-origin iframes

A page cannot reach a cross-origin iframe's document. When the iframe's page loads the probe too, and each side trusts the other, the iframe is debugged from the parent's DevTools as Chrome debugs an out-of-process iframe: its document under the `<iframe>` in Elements, its context in the Console's menu, its requests, styles, highlighting and input.

```html
<!-- https://app.example.com -->
<script src="…/probe.iife.js" data-frame-origins="https://widget.example.net"></script>
<!-- https://widget.example.net, in an iframe of the page above -->
<script src="…/probe.iife.js" data-parent-origins="https://app.example.com"></script>
```

- Both lists are needed, and off by default: the parent's DevTools can run any code in the iframe.
- An entry is an exact origin, or `https://*.example.com` for every subdomain at any depth (not `example.com` itself); scheme and port are exact. `*` alone is ignored, with a warning.
- While linked, the iframe's own F12 button and panel are hidden.
- The link survives the iframe's reloads and navigations to pages that link again; iframes in the iframe link the same way, level by level.
- Without the probe in the iframe's page or both lists, the iframe is shown as elements only. Linked, it differs from Chrome in a few places (its document's request, breakpoints after a navigation, detaching, `DOM.scrollIntoViewIfNeeded` answering before the parents scroll): see [limitations](limitations.md#cross-origin-iframes).

### Sandboxed iframes

An iframe sandboxed without `allow-same-origin` has an opaque (`null`) origin: the page cannot reach its document, and Chrome keeps it in the page's own target, not as a child one. When its document loads the probe too, and the parent allows it, it is merged into the parent's target as in Chrome: Elements shows its document under the `<iframe>`, the Console its context and messages, Network its requests, Sources its scripts, Styles its sheets; highlighting, inspect mode and Input reach into it.

```html
<!-- https://app.example.com -->
<script src="…/probe.iife.js" data-frame-origins="sandboxed"></script>
<!-- the sandboxed document, in <iframe sandbox="allow-scripts" src="/widget.html"> of the page above -->
<script src="…/probe.iife.js" data-parent-origins="https://app.example.com"></script>
```

- Off by default: `sandboxed` in the parent's `data-frame-origins` (it can be listed with origins) turns it on, and the sandboxed document lists the parent's origin in `data-parent-origins`. The parent's DevTools can run any code in the iframe, and the iframe may load third-party scripts.
- Only for a `src` of the page's origin, `about:blank` or `srcdoc`. One whose `src` is of another origin is refused, of the same site too (which Chrome keeps in the page's target): shown as elements only, not listed in the frame tree.
- The check is on the iframe's `src`, not on the document it holds: a sandboxed document has the `null` origin, so the page cannot tell where it came from. Once the iframe navigates (a link followed in it, or its `src` redirected) to another origin, a document there that speaks the probe's handshake is merged too, and what it reports shows up in the page's DevTools. Turn it on only for iframes that stay on your own pages.
- Merged, it differs from Chrome in a few places: see [limitations](limitations.md#sandboxed-iframes).
- Without it, or without the probe in the sandboxed document, the iframe is [shown as elements only](limitations.md#sandboxed-iframes-not-merged).

## Vite

```bash
npm i -D @devtools-anywhere/vite-plugin
```

```js
// vite.config.js
import devtoolsAnywhere from '@devtools-anywhere/vite-plugin'

export default { plugins: [devtoolsAnywhere()] }
```

- `vite serve` only. Injects the probe as the first script of every page; serves the bundle, Service Worker and frontend under `/@devtools-anywhere/`.
- Options: those of the [attributes](#attributes), plus `devtoolsFrontendPath` (another frontend build on disk, `…/anywhere_app.html`; its directory is served).
- `serviceWorker: true`: the plugin also sends `Service-Worker-Allowed`.
- With `@devtools-anywhere/devtools-frontend-locales` installed, all UI languages are served.

## Element placed by the page

```html
<devtools-anywhere devtools-frontend-url="/devtools-frontend/dist/anywhere_app.html" style="height: 400px"></devtools-anywhere>
```

- A block in the page's flow, sized by the page's CSS. DevTools loads once it is connected, and stays loaded while `hidden`.
- No F12 button, dock side, resizing or shell mode; inside the shell's page it works as on its own.
- One attribute, `devtools-frontend-url` (default: the probe's); others are ignored.
- Style DevTools' iframe with `devtools-anywhere::part(iframe)`.

## The panel

| Control | Effect |
|---|---|
| F12 button | Opens the panel |
| Grip on the middle of the panel's inner edge | Resizes the docked panel (in shell mode too, next to DevTools' own resizer) |
| ⋮ → Dock side | Bottom (default), right, left, or undocked: a window moved by its bar, resized from its corner |
| Lock button (left of ⚙) | Shell mode on / off; a dialog explains it first, an info bar shows while it is on |
| Refresh button | Reloads the page |
| × | Closes the panel |

- Dock side and sizes are kept in `localStorage`, sizes as percentages of the viewport (`dvh`/`dvw`), so they fit any screen and orientation.
- In shell mode the page shrinks to make room; otherwise the panel covers it.
- Restyle the F12 button with `devtools-anywhere::part(toggler)`, in shell mode too: there it is in the page iframe (the shell shows its own only for a page without the probe, such as another origin's).
- Moving the element in the DOM reloads DevTools.

### Togglers

Any element can open and close the panel:

```html
<button data-devtools-anywhere-toggle>DevTools</button>
```

| `data-devtools-anywhere-toggle` | On click |
|---|---|
| Empty | Toggles the probe's panel; `aria-expanded` follows it |
| Id of an element the page placed | Fires `devtools-toggle-request` on that element; no `aria-expanded` |

- Clicks are caught on the document, so togglers added later work. The default action is not prevented.
- They work once the probe has loaded `devtools-anywhere.iife.js`.
- In the shell's page, every toggler controls the shell's panel.
- Togglers inside a shadow root, or in a page of another origin than the shell, do nothing.
- A toggler naming a missing element warns, once per value.
- The element fires no open / close event: `aria-expanded` on the togglers is the state.

## Shell mode

The top-level page is replaced by a shell: the page runs in an iframe next to DevTools, as in Chrome.

| | Shell mode | Without |
|---|---|---|
| DevTools across reloads and navigations | Stays open, logs kept | Reopens with the page |
| Device mode | Available | Screencast instead |
| Layout | The page shrinks next to DevTools | The panel covers the page |

On by default for the top-level page, when the bundle and frontend (and Service Worker) are where the probe trusts: on its origin, or from jsDelivr or unpkg, in the probe's package and the frontend's at the same version. It is off when:

| Condition | |
|---|---|
| `data-default-shell-mode="off"` | Unless the user turned it on |
| The user turned it off (lock button) | Unless `data-shell-mode-locked` |
| The page cannot be framed (`X-Frame-Options`, CSP `frame-ancestors`) | For the rest of the session |
| The page keeps navigating the shell away | For the rest of the session |

Caveats: in an iframe, [`100vh`, `position: fixed`, `window.top` and the viewport may behave differently, and the page's HTML is requested twice](limitations.md#shell-mode).

### Service Worker

`data-service-worker` / `serviceWorker`, in shell mode:

- Injects the probe into same-origin pages in the page iframe that lack it.
- Adds request and response headers to same-origin requests (documents, style sheets, scripts, images, …).
- Needs a secure context (HTTPS or localhost), a scope covering the pages (`Service-Worker-Allowed: /`), and no Service Worker of the site's own.

## Remote debugging

```bash
npx -p @devtools-anywhere/remote-server devtools-anywhere-remote
```

1. Add the printed `<script>` to the page:

   ```html
   <script src="http://192.168.1.2:8080/probe.iife.js" data-remote></script>
   ```

2. Open the printed target list (it has the token) on the computer, and click "inspect".

The server serves the probe, bundle and frontend itself, and the frontend runs on the computer: the same-origin rules above do not apply.

### CLI options

| Option | Default | Effect |
|---|---|---|
| `--port`, `-p` | `8080` | Port |
| `--host` | All interfaces | Interface to listen on |
| `--public-url` | LAN address | URL printed for pages, e.g. behind a proxy |
| `--base-path` | `/` | Serve under a path |
| `--token <t>` / `--no-token` | Random | Token for the target list and DevTools; pages need none |
| `--cert`, `--key` | — | HTTPS; needed for HTTPS pages |
| `--id-in-query` | Off | Target in the query, for hosts that route WebSocket upgrades by exact path |
| `--devtools-frontend-path` | The bundled frontend | Another frontend build on disk |
| `--devtools-frontend-url` | — | A frontend hosted elsewhere (a CDN; over HTTPS, the server needs HTTPS too). The WebSocket and token go in the URL fragment, not sent to the CDN |

### Behavior

- Pages connect after load; early output is captured as usual.
- DevTools stays connected across reloads and navigations in the tab. A page whose connection drops reconnects by itself, and stays on the list meanwhile.
- Several DevTools windows can inspect one page, each in its own session.
- The target list can be filtered and shows how many DevTools each page has.
- With a frontend too (`data-devtools-frontend-url`, or the probe from jsDelivr or unpkg), the page also has its own panel; `data-no-panel` goes without it.
- [Breakpoints still need the browser's own debugger](limitations.md#breakpoints-and-profiling) (`chrome://inspect`, Safari Web Inspector).

`data-remote` with a value names the server, when the probe comes from elsewhere. It resolves like a link:

| `data-remote` | Server |
|---|---|
| `http://host:8080/devtools/` | At `/devtools/` |
| `http://host:8080/devtools` | At `/` |

In shell mode:

- The page in the shell connects, not the shell.
- The shell's probe decides for every page in the shell; their own `data-remote` is ignored, so a page's scripts cannot send later pages elsewhere.
- With `data-service-worker`, pages it injects connect too.
- Shell mode needs the frontend where the probe trusts it: not with the probe from the server and a frontend elsewhere.

### Node.js and endpoints

| API / URL | Description |
|---|---|
| `startRemoteServer(options)` | The CLI's server |
| `createRemoteHandler(options)` | Request and upgrade handlers for your own server (Express, Koa, …); `false` for requests not theirs |
| `<base>target/<id>` | The page's WebSocket |
| `<base>client/<id>` | DevTools' WebSocket |
| `<base>?target=<id>`, `<base>?client=<id>` | The same, with `idInQuery` (both forms always accepted) |
| `/json/list` | Targets, in Chrome's format (needs the token) |
| `anywhere_app.html?ws=<host:port/path>` | A frontend opened by itself connects to a target, as Chrome's `devtools_app.html?ws=` (`wss=` over HTTPS; also `#?ws=`) |

## Packages

| Package | Contents |
|---|---|
| `devtools-anywhere` | `probe.iife.js`, `devtools-anywhere.iife.js` (the element), `devtools-anywhere-early.iife.js` (emulation applied before a reloaded page's scripts), `devtools-anywhere-worker.js` (the agent dedicated workers start with), `devtools-anywhere-service-worker.js`, `snapdom.js`, `accessibility.js`, `chromium-html.css` (with `chromium-html.LICENSE.txt`); TypeScript types for the element, its events and the attributes. No module to import |
| `@devtools-anywhere/devtools-frontend` | The frontend, English and Chinese UI |
| `@devtools-anywhere/devtools-frontend-locales` | The other 80 UI languages; serve from the frontend's directory. Missing languages fall back to English |
| `@devtools-anywhere/vite-plugin` | Vite plugin |
| `@devtools-anywhere/remote-server` | Remote debugging server and CLI (`devtools-anywhere-remote`) |

snapDOM (about 90 KB gzip) loads only for the screencast and screenshots; `accessibility.js` only for the accessibility tree; `chromium-html.css` only for the browser default styles. It is a copy of Chromium's `html.css`, the package's only file under the LGPL (2.0 or later; its license is next to it as `chromium-html.LICENSE.txt`, and in THIRD_PARTY_LICENSES.md). A site that does not want it can leave both files out: Styles then shows no user agent stylesheet rules, and nothing else changes.
