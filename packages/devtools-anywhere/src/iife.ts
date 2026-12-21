// Entry of devtools-anywhere.iife.js: installs the probe (if probe.iife.js did not run
// earlier), registers <devtools-anywhere>, and exposes the API as `window.DevtoolsAnywhere`.
// Inside the page iframe of shell mode, it connects the page's CDP session to the shell and shows
// the shell element's F12 button in the page.
import {
  applyEarly,
  childTargets,
  createCdpSession,
  currentMediaRewrite,
  drawnCalls,
  screenshotReady,
  injectOwnStyle,
  installProbe,
  isShellPage,
  mergedFrames,
  onMediaRewriteChange,
  scanElements,
  setShellScriptUrl,
  registerWorkerConditions,
} from './cdp-agent';
import { connectFrontend, connectToShell, emulateInShell, shellClients } from './connection';
import {
  createGlobalElement,
  createPageSession,
  defineDevtoolsAnywhere,
  drawingLoader,
  mountShellToggler,
  setBundleUrl,
} from './element';
import type { DevtoolsAnywhereApi } from './api';
import { ACCESSIBILITY_SCRIPT, INSPECTOR_OVERLAY_SCRIPT, SNAPDOM_SCRIPT } from './embedder';
import { linkFrames } from './frame-links';
import { connectRemote } from './remote';

/** Set by the build: true in the tests' bundle (dist-test/) alone. */
declare const DEVTOOLS_ANYWHERE_TEST: boolean;

// The probe loads this bundle inside the shell's page iframe, and the page may load it
// again itself: only the first copy runs.
if (!('DevtoolsAnywhere' in window)) {
  const script = document.currentScript as HTMLScriptElement | null;
  // Shell configs may only point where this script trusts (trust.ts).
  if (script?.src) setShellScriptUrl(script.src);
  const probe = installProbe();
  // A reloaded page's emulation, before its scripts when the probe loaded this bundle for it.
  applyEarly();
  // The page's workers follow its time zone and locale (and its opener's, shared) from now on,
  // with no DevTools session too, as Chrome's do.
  registerWorkerConditions(probe);
  if (script?.src) {
    setBundleUrl(script.src);
    // DevTools' own code is not one of the page's requests.
    probe.ownUrls.add(script.src);
    probe.ownUrls.add(new URL(SNAPDOM_SCRIPT, script.src).href);
    probe.ownUrls.add(new URL(ACCESSIBILITY_SCRIPT, script.src).href);
    probe.ownUrls.add(new URL(INSPECTOR_OVERLAY_SCRIPT, script.src).href);
  }
  defineDevtoolsAnywhere();
  if (isShellPage()) {
    connectToShell(createPageSession());
    // The shell element's F12 button, where the page's styles reach it.
    mountShellToggler();
  }
  const api: DevtoolsAnywhereApi = {
    connectFrontend,
    connectRemote: (serverUrl, options) => connectRemote(createPageSession, serverUrl, options),
    createCdpSession: options => emulateInShell(createCdpSession({ loadInspectorOverlay: drawingLoader, ...options })),
    createGlobalElement,
    linkFrames: options => linkFrames(options, createPageSession),
  };
  Object.assign(window, { DevtoolsAnywhere: api });
  // What the tests read in the page; not in the published bundle.
  if (DEVTOOLS_ANYWHERE_TEST)
    Object.assign(window, {
      __devtoolsAnywhereTest: {
        childTargets,
        mergedFrames,
        shellClients,
        emulation: { currentMediaRewrite, injectOwnStyle, onMediaRewriteChange, scanElements },
        overlay: { drawnCalls, screenshotReady },
      },
    });
}
