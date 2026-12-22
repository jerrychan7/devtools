# Chrome's overlay drawing code

`main.js` is the build output of devtools-frontend's `inspector_overlay` (the code Chrome runs in
its overlay to draw highlights, grids, flex containers and the like), unchanged, at the commit in
`REVISION` (that of `packages/devtools-frontend/REVISION`):
<https://chromium.googlesource.com/devtools/devtools-frontend/+/3d48567555b6795967c376050698efe2bf4f0f98/inspector_overlay/>.

License: BSD-3-Clause (The Chromium Authors), `LICENSE`. It is shipped as a separate file
(`dist/inspector-overlay.js`, with `dist/inspector-overlay.LICENSE.txt`), loaded at run time, not
compiled into the bundle.

- The frontend build (`packages/devtools-frontend/scripts/build.ts`) builds it with the release
  files and copies it here, with `REVISION`: commit both with the frontend update. The
  devtools-anywhere build warns when `REVISION` is not the frontend's.
- The devtools-anywhere build (`scripts/inspector-overlay.ts`) makes it into
  `dist/inspector-overlay.js`: a module whose `install(win)` runs it against another window, and
  without the `innerHTML` writes that pages requiring Trusted Types refuse. It fails when a new
  version writes HTML some other way.
- `../drawing.ts` loads that module on demand, runs it in an iframe over the page and dispatches to
  it what to draw, in the format Blink gives Chrome's overlay (`../highlights/`).

Its dispatch entry (`window.dispatch([name, argument])`) is not a public API: a frontend update
may change it, which the overlay's conformance tests would show.
