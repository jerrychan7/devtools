import type { Context } from './core/context';
import { dropMarks } from './core/nodes/own-mutations';
import { ShadowRootTracker } from './core/nodes/shadow-roots';
import { type Frame, frames } from './core/frames/frames';
import { mergedFrames, NS_STRIDE, nsPrefix } from './core/frames/merged-frames';
import { NodeRegistry, setNodeIdBase } from './core/nodes/nodes';
import { ObjectRegistry, setObjectIdPrefix } from './core/objects';
import { setSheetIdPrefix } from './domains/css/sheets/sheet-registry';
import { useNatives } from './core/natives';
import { viewProbe } from './core/probe-view';
import { realmOf } from './core/realm';
import { CdpSession } from './core/session';
import { registerAnimation } from './domains/animation/animation';
import { registerAudits } from './domains/audits/audits';
import { registerCss } from './domains/css/css';
import { registerDebugger } from './domains/debugger/debugger';
import { setScriptIdPrefix } from './core/scripts';
import { registerDom } from './domains/dom/dom';
import { registerDomDebugger } from './domains/dom-debugger/dom-debugger';
import { registerEmulation } from './domains/emulation/emulation';
import { registerInput } from './domains/input/input';
import { hookFrameNetwork } from './domains/network/frames';
import { registerConditions } from './domains/network/conditions';
import { registerWorkerConditions } from './domains/network/worker-conditions';
import { registerServiceWorkerConditions } from './domains/network/sw-conditions';
import { registerNetwork, setRequestIdPrefix } from './domains/network/network';
import { registerReporting } from './domains/network/reporting';
import { registerOverlay } from './domains/overlay/overlay';
import type { InspectorOverlayLoader } from './domains/overlay/drawing';
import { registerPage } from './domains/page/page';
import { IsolatedWorlds } from './domains/runtime/worlds';
import { registerRuntime } from './domains/runtime/runtime';
import { createRender, type SnapdomLoader } from './domains/page/render';
import { registerAccessibility, type AccessibilityLoader } from './domains/accessibility/accessibility';
import { registerScreencast } from './domains/page/screencast';
import { registerScreenshot } from './domains/page/screenshot';
import { registerServiceWorker } from './domains/service-worker/service-worker';
import { registerStorage } from './domains/storage/storage';
import { registerStubs } from './domains/stubs';
import { registerTarget } from './domains/target/target';
import { registerWebMcp } from './domains/webmcp/webmcp';
import { installProbe, keep } from './probe';
import { PROBE_KEY, type Probe } from './probe/types';

export { CdpError, CdpSession, END_SESSION_CALLS, type Handler } from './core/session';
export { installProbe } from './probe';
export { registerWorkerConditions } from './domains/network/worker-conditions';
export { OWN_ATTRIBUTE, markOwn, markOwnPopover } from './core/nodes/nodes';
export {
  SHELL_KEY,
  SHELL_MODE_KEY,
  SHELL_PAGE_ID,
  isShellDocument,
  isShellPage,
  readShellConfig,
  refuseShell,
  setShellScriptUrl,
  storeShellConfig,
  storeShellOpen,
  tabId,
} from './probe/shell';
export { isTrusted } from './probe/trust';
export { FRAME_ID, LOADER_ID } from './core/context';
export { frames } from './core/frames/frames';
export {
  childTargets,
  type ChildLink,
  type ChildSession,
  type ChildTargets,
  type ParentLink,
  readScrollParent,
  SCROLL_PARENT,
} from './core/frames/child-targets';
export { scrollFrameAreaIntoView } from './core/frames/geometry';
export { frameOwners, ownerOfWindow, unclaimedFrameWindows, watchOwner } from './frame-owners';
export { mergedFrames, type MergedFrames, type RouteTable } from './core/frames/merged-frames';
export { currentMediaRewrite, onMediaRewriteChange } from './domains/emulation/rewrite/rewrite';
export { injectOwnStyle, scanElements } from './domains/emulation/inject/inject';
export { applyEarly } from './domains/emulation/page-api/early';

/**
 * Puts the ids this page's agent makes from now on in namespace `ns` (core/frames/merged-frames.ts):
 * called by the handshake when the page, a sandboxed iframe's, is merged into its parent's agent,
 * before the link carries anything.
 *
 * @internal
 */
export function setIdNamespace(ns: number): void {
  setNodeIdBase(ns * NS_STRIDE);
  frames.setContextIdBase(ns * NS_STRIDE);
  const prefix = ns ? nsPrefix(ns) : '';
  setObjectIdPrefix(prefix);
  setSheetIdPrefix(prefix);
  setScriptIdPrefix(prefix);
  setRequestIdPrefix(prefix);
}
export type { SnapdomLoader } from './domains/page/render';
export type { AccessibilityLoader } from './domains/accessibility/accessibility';
export { drawnCalls, type InspectorOverlayLoader } from './domains/overlay/drawing';
export { screenshotReady } from './domains/overlay/tool-input/screenshot-tool';

/** @internal */
export interface CdpSessionOptions {
  /**
   * Loads snapDOM (`() => import('@zumer/snapdom')`), which renders the frames of
   * Page.startScreencast and the images of Page.captureScreenshot. Without it, neither is
   * available.
   */
  loadSnapdom?: SnapdomLoader;
  /**
   * Loads accessibility.js, which computes the Accessibility domain's tree. Without it, the
   * domain's commands fail.
   */
  loadAccessibility?: AccessibilityLoader;
  /**
   * Loads inspector-overlay.js, Chrome's overlay drawing code, which draws the grid and flex
   * overlays. Without it, they are not drawn.
   */
  loadInspectorOverlay?: InspectorOverlayLoader;
}

/** Whether the probe hooks the iframes the page's frame registry finds. */
let hookingFrames = false;

/**
 * Has the probe capture the console calls, uncaught errors and requests of each same-origin iframe
 * document, from the moment the frame registry finds it (on load, for a document that replaced
 * another): what a document logged before is not captured; its requests from before are, as far
 * as Resource Timing knows them. For the page's lifetime, like the probe's hooks
 * of the top page; the registry keeps watching the documents for iframes meanwhile.
 */
function hookFrames(probe: Probe) {
  if (hookingFrames) return;
  hookingFrames = true;
  // Iframes in closed shadow trees too, and in shadow trees attached from now on.
  frames.shadowRootOf = host => host.shadowRoot ?? probe.shadowRoots.get(host) ?? null;
  probe.onShadowRoot(root => frames.watchShadowRoot(root));
  const hook = (frame: Frame) => {
    if (frame === frames.top) return;
    // One frame that cannot be hooked does not keep the others from it.
    try {
      probe.hookWindow(realmOf(frame.document));
      // A document that loaded a probe itself keeps that one's hooks: they ask it.
      const own: Probe | undefined = Reflect.get(realmOf(frame.document), PROBE_KEY);
      if (own) own.onRecords = dropMarks;
      hookFrameNetwork(probe, frames, frame);
      // Its dedicated workers, targets of the page's, of this frame (domains/target/workers.ts).
      probe.workers?.hookWindow(realmOf(frame.document), () => frame.id);
    } catch {}
  };
  frames.onChange(({ type, frame }) => {
    if (type !== 'detached') hook(frame);
  });
  for (const frame of frames) hook(frame);
}

/** How many console messages V8 keeps (V8ConsoleMessageStorage's limit). */
const MAX_CONSOLE_MESSAGES = 1000;

/**
 * Creates an in-page CDP agent. Reuses the probe if probe.iife.js already ran;
 * otherwise installs it now, so output from this point on is captured.
 *
 * @internal
 */
export function createCdpSession(options: CdpSessionOptions = {}): CdpSession {
  const probe = installProbe();
  // The functions the probe took before the page's code: the agent calls those, not the page's wrappers.
  useNatives(probe);
  // The session sets how much the probe keeps: V8 keeps the last 1000 console messages; like
  // Chrome, requests and WebSockets are not limited in number, only their bodies in bytes (set
  // by each session's probe view).
  Object.assign(probe.limits, {
    logs: MAX_CONSOLE_MESSAGES,
    requests: Infinity,
    sockets: Infinity,
    socketEvents: Infinity,
  });
  keep(probe.logs, MAX_CONSOLE_MESSAGES);
  probe.onRecords = dropMarks;
  hookFrames(probe);
  const view = viewProbe(probe);
  const session = new CdpSession();
  const ctx: Context = {
    session,
    objects: new ObjectRegistry(),
    nodes: new NodeRegistry(frames.shadowRootOf, frames),
    probe: view,
    frames,
    shadowRoots: new ShadowRootTracker(frames, frames.shadowRootOf, view.onShadowRoot),
    worlds: new IsolatedWorlds(frames, session),
  };
  // Commands for the sandboxed iframes merged into this page's agent go to theirs.
  mergedFrames.attach(ctx.session);
  ctx.session.onReset(() => {
    ctx.probe.close();
    ctx.objects.reset();
    ctx.nodes.reset();
    ctx.nodes.inspected = [];
  });
  registerStubs(ctx.session);
  registerTarget(ctx);
  registerRuntime(ctx);
  registerNetwork(ctx);
  registerConditions(ctx.session, probe);
  registerWorkerConditions(probe);
  registerServiceWorkerConditions(probe);
  registerReporting(ctx.session);
  registerPage(ctx);
  registerDom(ctx);
  registerOverlay(ctx, options.loadInspectorOverlay, options.loadAccessibility);
  registerCss(ctx);
  registerStorage(ctx);
  registerServiceWorker(ctx);
  registerDomDebugger(ctx);
  registerDebugger(ctx);
  const render = options.loadSnapdom && createRender(options.loadSnapdom);
  registerScreencast(ctx, render);
  registerScreenshot(ctx, render);
  registerInput(ctx);
  registerEmulation(ctx);
  registerWebMcp(ctx);
  registerAnimation(ctx);
  registerAudits(ctx);
  registerAccessibility(ctx, options.loadAccessibility);
  return ctx.session;
}
