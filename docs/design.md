# Design

English | [简体中文](design.zh-CN.md)

How devtools-anywhere works and why it is built this way. For using it, see the [usage guide](usage.md); for working on it, the [development guide](../DEV.md).

## Technology choices

| Part | Choice | Rationale |
|---|---|---|
| CDP implementation | Written in this project, using [chobitsu](https://github.com/liriliri/chobitsu) as a reference | In-page debugging can only collect data through JS APIs, so it has to be written in JS/TS. Owning it lets the probe and the CDP domains share the same hooks (no replay tricks), fixes chobitsu's known issues, and tracks the latest protocol through [`devtools-protocol`](https://github.com/ChromeDevTools/devtools-protocol) types |
| Frontend | Official devtools-frontend, built from source with a small patch set | The build pins an official revision and keeps patches as `.patch` files that are replayed on upgrade, instead of maintaining a long-lived fork branch. The patches only register an own entrypoint (`anywhere_app`); everything else is done without touching upstream code (see [Working on the frontend](../DEV.md#working-on-the-frontend)) |
| Isolation | iframe | Keeps DevTools' own DOM, logs and requests out of the inspected page, and prevents the two global environments from interfering with each other |

This project depends on neither Chii nor chobitsu. Their source is read as a reference for edge cases, but no code is copied; real Chrome's CDP output and the protocol definition are the source of truth.

## Architecture

```
┌────────── Top-level window (shell) ──────────┐
│  ┌────────────────────────────────────────┐  │
│  │ Page iframe                            │  │
│  │  Probe (first sync script in <head>)   │  │
│  │   └─ buffer → CDP runtime (lazy)       │  │
│  └───────────────────┬────────────────────┘  │
│          postMessage (origin-checked)        │
│  ┌───────────────────┴────────────────────┐  │
│  │ DevTools iframe                        │  │
│  └────────────────────────────────────────┘  │
└──────────────────────────────────────────────┘
```

### 1. Probe

A synchronous script of about 27 KB minified (raw bytes, not gzip; including shell mode, auto-mounting and remote debugging) that must be the first script executed in `<head>`.

- Immediately hooks `console`, `window.onerror`, `unhandledrejection`, `fetch`, `XHR` and `WebSocket`, and writes events with timestamps into a buffer. WebSocket frames are kept as given; binary payloads are only converted to base64 by the CDP agent. Until a CDP session mounts, each list (console messages, requests, WebSockets, frames per WebSocket) keeps its last 10,000 entries, a bound for pages that never load one. The session then sets its own limits: the last 1000 console messages, like V8; every request and WebSocket, like Chrome, dropping only the oldest response bodies past the buffer sizes given to `Network.enable` (Chrome's defaults when none are).
- Requests that cannot be hooked (the document, style sheets, scripts, images, fonts, …) are recorded from Resource Timing; a buffered `PerformanceObserver` also delivers those from before the probe ran. They have URL, type, timing, size and (where the browser exposes it) status and MIME type, but no headers; their bodies are loaded again from the HTTP cache on demand. In shell mode with the Service Worker, it adds the request and response headers of same-origin ones. Hooks stay first because they work from the very start, keep call stacks, and need no deployment; a Service Worker only controls pages after it is installed, conflicts with a site's own, and would have to proxy requests to see responses.
- The CDP runtime and the frontend are loaded lazily. The runtime's Runtime and Network domains consume the probe's buffer directly and subscribe to new events, so every API is hooked only once.

Nothing outside a page can observe its output; only a script that runs before the page's own code can capture the earliest output. The full CDP runtime is too large to load synchronously, so only the minimal capture logic goes first.

This approach has been validated: see [experiments/early-capture/RESULTS.md](../experiments/early-capture/RESULTS.md). With a ~1.4 KB probe and chobitsu loaded lazily, every early console call, exception and request reached DevTools, with expandable objects and original timestamps and stacks.

### 2. Shell mode (in-place rewrite)

No standalone `devtools.html` is hosted, and there is no navigation to a blob URL, since blob URLs break on reload and cannot be shared. Instead:

1. With the zero-config probe (`data-devtools-frontend-url`, or the Vite plugin), the top-level page enters shell mode by default on its first load: the probe stores the frontend and bundle URLs in `sessionStorage` itself, before the page's scripts run, so the page is not reloaded. DevTools starts hidden unless `data-open-immediately` is set. Otherwise, the lock button in DevTools' toolbar, "Keep DevTools open across reloads", stores them and reloads the page.
2. The probe, being the first script, sees the config in the top-level window. It writes an unclosed `<plaintext>` so the rest of the page becomes inert text (none of its scripts run), then replaces the document with the shell via `document.open()` / `document.write()`. The shell contains the page iframe (pointing to `location.href`) and `<devtools-anywhere>`, which knows it is the shell's element by the document it is in. (Chrome ignores `document.open()` after `window.stop()`, hence `<plaintext>`.)
3. Inside the iframe, the probe captures as usual and loads the bundle, which connects the page's CDP session to the shell. The shell relays messages between the page and the frontend, and between the page and its other clients (remote debugging): each is a client of its own, as in Chrome. The page has one device metrics override, the last one set; a client's clear, or the end of its session, lifts it only if that client's own is on, and after a reload the overrides are applied again in the order the clients attached, so the last-attached client's holds.
4. When the page reloads or navigates, the new page says hello; the shell tells the frontend the page navigated and re-sends every `enable` command the frontend has sent, so the new page replays its own earliest output. The address bar and title follow the page, through loads, history traversals and same-document navigations (`pushState` where the Navigation API exists), so that a reload or a copied link opens the page shown.
5. DevTools fills the shell and lays out the page and itself, as in Chrome: the page iframe goes where the frontend's page area is, on top of it. Dock side and sizes are DevTools' own, set with its resizer. A grip also sits against the middle of DevTools' edge, on the page's side, like a tab of the panel; it is larger on touch screens. Undocked, DevTools is a window over the page. The toolbar's device button is device mode, as in Chrome, in place of the screencast: the page iframe is sized as the device and scaled to fit, and the toolbar's menu takes screenshots. Undocked, device mode's toolbar is drawn in a page of the frontend's (`device_mode_emulation_frame.html`, as Chrome does) shown under the window.
6. The toolbar's × hides DevTools and stays in shell mode; the page fills the shell at its own size until DevTools is shown again. The lock button again clears the config and reloads the page on its own; the choice is remembered in `localStorage`, and wins over the page's `data-default-shell-mode` from then on, unless the page sets `data-shell-mode-locked`.

The stored URLs are only trusted where the probe script says; otherwise the config is cleared and the page loads normally. That is the probe's origin, but on an npm CDN (jsDelivr, unpkg), where anyone can publish, only the probe's package and the frontend's, at the probe's version: the URLs are compared once parsed (so `..` and `%2e%2e` are resolved), and escaped slashes are refused. Shell mode therefore needs the bundle and the frontend served with the probe, from the page's origin or from such a CDN.

Inside an iframe, `viewport`, `100vh`, `position: fixed`, `window.top` and others may behave differently from a top-level page; the page's HTML is requested twice (by the top-level window, then by the iframe), and a page returned for a form POST is requested again with GET. Turn shell mode off with `data-default-shell-mode="off"` (the Vite plugin's `defaultShellMode: 'off'`), and DevTools is embedded directly in the page. A page that refuses to be framed (`X-Frame-Options`, CSP `frame-ancestors`), or that keeps navigating the shell away, is shown on its own for the rest of the session.

### 3. Injection

| Method | When to use |
|---|---|
| Add a `<script>` manually (must be the first one in `<head>`) | Any page |
| `@devtools-anywhere/vite-plugin`: injects in development only (`vite serve`) | Projects using Vite (a webpack plugin may follow) |
| `devtools-anywhere-service-worker.js`: in shell mode, injects the probe into same-origin pages loaded in the page iframe that do not include it | Secure context (HTTPS or localhost), a scope covering the pages (`Service-Worker-Allowed: /`), and no Service Worker of the site's own |

All methods share the same probe.

### 4. Cross-origin iframes

A page cannot reach into a cross-origin iframe, so an iframe whose page loads the probe and the bundle too is debugged by its own CDP agent, linked to the parent's, as Chrome debugs an out-of-process iframe as a target of its own (`src/frame-links/`, `src/cdp-agent/core/frames/child-targets.ts`).

- **Trust in both directions.** The parent lists the iframes its DevTools may debug (`data-frame-origins`), the iframe the pages that may debug it (`data-parent-origins`); both are empty by default, so nothing is linked unless both sides name each other. One side alone is not enough: the parent's list keeps a page from handing its DevTools to an iframe it did not choose, and the iframe's keeps any page that frames it from reading it.
- **Handshake.** The iframe says hello to its parent when its agent is ready (or when the parent pings: the parent's agent became ready, came back from the back/forward cache, or was linked to its own parent). Hello and ping carry nothing of the page, so they may go to every origin when a list has a wildcard; the parent answers a trusted hello with a welcome sent to the iframe's exact origin, carrying the frame ids and a `MessagePort`, and the iframe checks the welcome's origin. The port carries CDP messages; the end that closes it sends a bye, since a port has no close event.
- **Child targets and sessions.** The parent's Target domain announces the link as an `iframe` target (`Target.setAutoAttach`) and routes messages by `sessionId`. Each client that attaches it gets a session of its own with the iframe's agent, over a port of its own, as Chrome gives each client its own session; ending the session disables what that client enabled there.
- **Relinking.** When a link closes and its element is gone, the target ends at once. Otherwise the target is kept for the iframe's next document: 10 seconds, or 2 seconds after the iframe's next load, so a navigation keeps the target while an iframe left without the probe (or no longer trusted) does not keep a dead one. These times only cover the wait for the next document's probe: the bundle is loaded after the page, which can take much longer on a slow network. So the probe tells a trusted parent, as it runs, that its agent is coming, and the parent then waits with no limit: until the hello, the element's removal or the parent's leaving, or until the probe says that the bundle failed to load (2 seconds more) or that its document goes (the times above again, for the next one). The message carries an id of the document, since the next document's "coming" may arrive before this one's "leaving"; a second load without either also ends the wait. It is checked as a hello is, and only keeps a target that is there already: a page of a trusted origin could hold its own target by never saying hello, but no longer than its document stays. Without the message (an older probe), the times apply.

### 5. Sandboxed iframes (merged)

An iframe sandboxed without `allow-same-origin` (with a `src` of the page's origin, `about:blank` or `srcdoc`) is in the page's own target in Chrome, so its agent links as a cross-origin iframe's does but is merged into the parent's target instead of becoming a child one (`src/frame-links/`, `src/cdp-agent/core/frames/merged-frames.ts`).

- **Trust.** Off unless the parent's `data-frame-origins` lists `sandboxed`; no origin or wildcard matches `null`. The parent takes a hello from the `null` origin only when it is trusted, comes from the owner element's own `contentWindow`, and that owner is an opaque sandboxed frame of the page (a `src` of another origin refused, same-site too). The welcome cannot be sent to an opaque origin, so it goes to `*`, but only to that window, carrying the hello's nonce, and only if the frame's document (its loader id) has not changed since the hello. It says `merge`, with an id namespace and the document's loader id; the iframe accepts a merge only when its own origin is `null`. The hello is `{ type, id, ns? }`.
- **Ids.** Each new document gets a new namespace; a document that links again (pinged, back from the back/forward cache) sends its namespace in the hello and keeps it, if it is the one last given to that element. When a document goes, the page sends `Runtime.executionContextDestroyed` for its contexts; a reloaded document's context ids are new, as in Chrome. The iframe's agent allocates its ids in its namespace: node, backend node and execution context ids from `ns × 2^32`, object, style sheet, script, request and loader ids with an `m{ns}.` prefix. The owner of an id is read off it, with no table to keep.
- **Routing.** Each domain registers a table with `mergedFrames.registerRoutes`: the commands to route by the ids in their parameters, sent as they are to the owning frame's agent, on a session of that client's own; and the commands to fan out (`enable`, `disable`, id-less settings), run by the page and then by every merged frame, replayed to a frame that links again. The frames' events are posted to the client as the page's own, as they are. No `Target.attachedToTarget` is sent.
- **Grafts.** A few results are assembled by the page: `DOM.getDocument` and `describeNode` graft the frame's document under the iframe as `contentDocument`; `performSearch` merges the frames' parts; points and quads are mapped through the iframe's content box (getNodeForLocation, getBoxModel, highlightNode, Input); Page keeps the frame the page's opaque one, taking its URL from the iframe's agent.

## Packaging

Why the packages listed in the [usage guide](usage.md#packages) are split this way:

- The in-page CDP agent and its probe are not a separate package: the probe and the domains share the same hooks and buffers, and only `devtools-anywhere` uses them. They live in `devtools-anywhere` (`src/cdp-agent/`), which rules out version mismatches; the probe is still built as a separate tiny file, `probe.iife.js`.
- The frontend is separate because it is large (about 16 MB) and follows Chrome's release cadence. Its other languages (about 42 MB) are another package, so that only those who need them install them.
- All packages share one version number and are released together, so matching versions always work together.

## References

- [chobitsu](https://github.com/liriliri/chobitsu): reference for the CDP implementation
- [Chii](https://github.com/liriliri/chii): embedded mode in `src/target/DevtoolsFrame.ts`, and its remote debugging server
- [ChromeDevTools/devtools-frontend](https://github.com/ChromeDevTools/devtools-frontend)
- [ChromeDevTools/devtools-protocol](https://github.com/ChromeDevTools/devtools-protocol)
- [Puppeteer](https://github.com/puppeteer/puppeteer): used as the source of truth in conformance tests
- [solid-playground preview](https://github.com/solidjs/solid-playground/blob/master/packages/solid-repl/src/components/preview.tsx)
