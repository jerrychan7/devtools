# Roadmap

English | [简体中文](roadmap.zh-CN.md)

What has been discussed and is not done yet, and why. Directions and known trade-offs only, no dates. Items move to the CHANGELOG when done.

## Real CDP on Android, through ADB wireless debugging

**Why**: some things a page's own CDP cannot do: screenshots (now redrawn from the DOM by snapDOM, marked `approximate`), real network timing, the Performance panel, breakpoints. Chrome on Android has all of CDP, and with Android's Wireless debugging (Android 11 and later) a computer reaches it without a cable.

**The idea**: the remote server connects to that Chrome's real CDP through `adb` (pairing, connecting, `adb forward tcp:<port> localabstract:chrome_devtools_remote`). The probe in the page still provides what real CDP does not have, such as the earliest logs; the frontend gets both, or switches to real CDP where it can.

**Open questions**:

- how the two sources of CDP are combined: by method, all or nothing, or two connections in the frontend;
- where pairing (pairing code, mDNS discovery) happens: the CLI or a UI;
- what to do without `adb` on the computer: ship one, or implement the ADB protocol in JS;
- how to test it: CI has no phone; whether an emulator will do.

**Status**: a direction only; no design discussed yet.

## More that can be filled in the page

All with standard page APIs, matching Chrome.

| Item | Now | How, in the page |
|---|---|---|
| Remaining gaps of the persistent overlays | Grid and flex are drawn by Chrome's overlay code, but from incomplete data: several names of one grid line are listed in our order, not in Blink's (its hash maps'), so a label of more than one name may order them differently; the descendants a container query overlay marks, and the snap areas a scroll snap overlay draws, are found again once a second, so a change of which ones they are shows up to a second late, a large container's descendants a few frames later still, as they are looked for in chunks of at most 4 ms per frame (their boxes follow on each frame) | Grid and flex: compute the missing fields for Chrome's overlay code; container query and scroll snap: find what they mark on each layout change rather than once a second |
| Area screenshots | `Overlay.setInspectMode` with `captureAreaScreenshot` (the Command menu's "Capture area screenshot") is accepted and does nothing: no selection, no `Overlay.screenshotRequested`; Chrome's tool takes the input, draws the area dragged out and asks for its screenshot | A layer over the page that takes the input while the mode is on, drawn by Chrome's overlay code (its `screenshot` page), sending `Overlay.screenshotRequested` with the area; `Page.captureScreenshot` then clips to it |
| The viewport size in a merged sandboxed iframe | For the second the viewport size's label shows after a resize, inspect mode still takes the input over a merged sandboxed iframe, whose agent does not hear of the resize; Chrome's label takes it from the whole page | Tell the iframes' agents to leave inspect mode's tool for that second, as the title bar does |
| Boxes moved by `offset-path` | `DOM.getBoxModel` and `DOM.getContentQuads` of an element whose ancestor (or itself) is moved along an `offset-path`, under a transform, fall back to its bounding rectangle, as the motion is not followed like a transform | Compose the offset transform (position along the path, `offset-rotate`, `offset-anchor`) from the computed styles with the others |
| `::backdrop` pseudo-elements | The DOM shows no `::backdrop` node under a modal dialog, an open popover or a fullscreen element, and an animation of one names its host element; Chrome shows the pseudo-element (`DOM.pseudoElementAdded`, in the host's `pseudoElements`) and names it | Add `backdrop` to the pseudo-element nodes, present while the host is in the top layer (`:modal`, `:popover-open`, `:fullscreen`). Hard parts: the type list is shared with CSS (matched styles, cascade, computed updates, user agent rules), whose output then changes and needs its own comparison with Chrome; `showPopover()` and fullscreen change no attribute, so the `toggle` and `fullscreenchange` events must be watched |
| Default styles of Firefox and Safari | Only Chromium's `html.css` ships: in Firefox or Safari, the user agent stylesheet rules in Styles are Chrome's, not the ones in effect | Load the sheet of the page's engine, with the same matching: Firefox's are in `layout/style/res/` (`html.css`, `forms.css`, `ua.css`, …, MPL-2.0), Safari's is WebKit's `html.css` (LGPL, the same origin as Chromium's). Hard parts: the many `-moz-` internals are dropped by the page's parser, so measure first how many rules are left; with no CDP to compare rule by rule, only each browser's own DevTools by hand or `getComputedStyle` can check them; one version is pinned as an approximation |
| Isolated worlds: what is left | Simulated in the page's world ([limitations](limitations.md#isolated-worlds)): `var` and function declarations of `Runtime.evaluate` in a world do not stay; a merged sandboxed iframe's frame is refused by `Page.createIsolatedWorld` | Declarations: rewrite them into properties of the world's global, as console input's are made bindings (`domains/runtime/repl.ts`). Merged frames: route `Page.createIsolatedWorld` by `frameId` to the iframe's agent (core/frames/merged-frames.ts). Out of reach: the world reading the page's globals and changes to built-ins, which only a realm of its own would avoid |

Of little value: the performance monitor (`Performance.getMetrics`: only the DOM node count and Chrome's `performance.memory`); event listeners' source locations (a stack captured on each add, which slows pages down). Not to do: low contrast in the Issues panel, as Chrome itself no longer has `Audits.checkContrast` or the low text contrast issue.

Lowest priority: matching selectors with namespace prefixes (`svg|a`, `[xlink|href]`) without a probe. In a sheet with `@namespace` rules, such a selector is now matched by adopting a probe sheet into the document and reading `getComputedStyle`, which recomputes styles each time and costs in proportion to the document (about 2.3 ms per 10,000 elements, once to adopt and once to remove). How: split the selector into compound selectors, match each without its prefixes with `matches()` and compare the element's `namespaceURI`, walk the combinators ourselves, and test `[ns|attr]` with `getAttributeNS`; a prefix inside `:is()`, `:not()` or `:has()`, or a pseudo-element, still takes the probe. Hard part: the edges of the default namespace (`*`, type selectors, inside `:is()`), each to compare with Chrome. Worth it only for pages with many prefixed selectors, where the probe shows up.

## Commands without effect

Settled: a command the page cannot carry out fails with a server error (-32000), "Not supported in the page: <why>" (`cdp-agent/domains/stubs.ts`): Autofill's addresses, background service recording, the service worker commands that need the worker itself (inspecting, starting and stopping workers, delivering push messages and periodic sync events; `skipWaiting` when the waiting worker does not skip waiting on the page's request) and forcing updates on page load (turning it off succeeds), auto dark mode, turning focus emulation on (turning it off succeeds), resetting the pinch zoom, disabling JavaScript (turning it off succeeds), CPU throttling above a rate of 1, bypassing the service worker, interest group and shared storage tracking, remote target locations, the security isolation status (COOP, COEP and CSP are response headers), the browser's feature flags, network throttling (any latency, throughput or packet loss; without them, and offline, it succeeds), and enabling the domains whose events only the browser has: `Autofill`, `Database` (WebSQL), `HeapProfiler`, `Preload`, `Profiler`. The frontend does not log server errors, and its models start the same when these replies fail; the Frames view leaves out the isolation section and the bounce tracking view shows as disabled, as with the made-up answers before. Read commands fail too rather than answer with made-up data, while `CSS.getEnvironmentVariables` reads the env() values the page resolves. A command the page can only partly carry out is judged by its core effect: without it, the command cannot be carried out (focus emulation cannot keep `:focus` styles); with it, it is not done yet (a user agent override cannot change the document's own request, but scripts and later requests see it). A command that can be done in the page but is not yet still succeeds and is listed in the table above, as does enabling a domain whose events the page can give later; `Accessibility`, `Animation`, `Audits`, `Log` and `ServiceWorker` are implemented; `Inspector.enable` succeeds, as it is about the connection itself.

## Patches from an older release line

The two gaps noted in DEV.md, "Patching an older release": CI does not run on `release/**` branches, and a release always moves npm's `latest` and `chrome-<milestone>` and GitHub's Latest release. The plan is for `scripts/release.ts` to decide which tags to move, by semver. To do when an older release first needs a patch.

## Shelved

- **Dragging the divider in shell mode**: Chrome keeps mouse events in the frame where the button was pressed, so a fast drag loses the divider. It does not reproduce headless, and the earlier attempts were reverted.
- **Touch screens**: many small things to improve; low priority.
- **Sandboxed iframes whose `src` is of another origin** (same-site or cross-site): refused, shown as elements only. Chrome keeps same-site ones in the page's target and makes cross-site ones child targets. Left as is: a sandboxed document's origin is `null`, so trusting one means trusting its `src`, which its navigations make unverifiable; the cases are rare and the gain does not cover the added trust.
- **Nested merged sandboxed iframes**: a sandboxed iframe with the probe inside a merged one shows as an empty iframe, where Chrome shows its document; its agent could merge it in turn, its parent's agent passing it on (core/frames/merged-frames.ts). A zoomed iframe without the probe inside a merged one is cross-origin to it (the sandbox carries over) and out of reach, as its box model is in Chrome's terms (measured in Chrome 159).
- **Merged sandboxed iframes: the initial about:blank's context and the `loaderId` of their navigations**: the context is missing (Chrome reports it only to a client attached before the iframe navigates, which ours seldom is); `frameNavigated` keeps the old `loaderId`, as the page cannot tell an iframe that loaded before it looked from one that has not loaded yet, and a new one would break the document request's `loaderId`.
