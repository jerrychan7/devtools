// Globals the tests read and write inside test pages (through page.evaluate).
// Types come straight from the devtools-anywhere sources (api.ts, cdp-agent/probe/types.ts), so
// no build is needed. Those modules export only what the other code uses, not what the tests would like:
// types they do not export are derived from those they do.
import type { DevtoolsAnywhereApi } from '../packages/devtools-anywhere/src/api.ts';
import type { ChildTargets } from '../packages/devtools-anywhere/src/cdp-agent/core/frames/child-targets.ts';
import type { MergedFrames } from '../packages/devtools-anywhere/src/cdp-agent/core/frames/merged-frames.ts';
import type { Probe } from '../packages/devtools-anywhere/src/cdp-agent/probe/types.ts';
import type { Harness } from '../packages/devtools-anywhere/test-support/oopif/child-targets-harness.ts';

type CdpSession = ReturnType<DevtoolsAnywhereApi['createCdpSession']>;

declare global {
  /** A CDP message as the fake frontends receive it (parsed JSON). */
  interface ReceivedMessage {
    id?: number;
    result?: unknown;
    method?: string;
    params?: unknown;
  }

  /** The <devtools-anywhere> element: it has no API of its own. */
  type DevtoolsAnywhereElement = HTMLElement;

  interface HTMLElementTagNameMap {
    'devtools-anywhere': DevtoolsAnywhereElement;
  }

  interface Window {
    /** devtools-anywhere.iife.js */
    DevtoolsAnywhere: DevtoolsAnywhereApi;
    __devtoolsAnywhereProbe__?: Probe;
    /** The harness's CDP session in the page, and the events it emitted. */
    __session: CdpSession;
    __ours: { method: string; params: unknown }[];
    /** The CSP directives the page violated (overlay-drawing.conformance.test.ts). */
    __violations: string[];
    /** A root the page took out, to put back. */
    __root: Element;
    /** Puts back the browser's functions a test wrapped. */
    __restore: () => void;
    /** Fixture elements whose aria-owns setBody puts back one at a time (test-support/accessibility.ts). */
    __axOwners?: (readonly [Element, string])[];
    /** The page's agent with stand-in cross-origin iframe agents (target.test.ts). */
    __harness?: Harness;
    /** More CDP sessions in the page (multi-session.test.ts). */
    __sessions?: CdpSession[];
    /** nodeHighlightRequested per session, and the page's moves (multi-session.test.ts). */
    __hoverEvents?: { first: number; second: number; page: number };
    /** A CDP session with a stand-in snapDOM, the frames it sent and the scales it rendered at. */
    __screencast?: {
      session: CdpSession;
      frames: { sessionId: number; data: string; deviceWidth: number }[];
      scales: number[];
      /** A session like it whose frames are acknowledged as they come, and how many came. */
      witness: { session: CdpSession; frames: number };
    };
    /** Page.screencastFrame messages the real frontend received. */
    __screencastFrames?: number;
    /** Input events the input conformance page saw, as `type:targetId`. */
    __inputEvents?: string[];
    /** Messages the fake frontend received. */
    received?: ReceivedMessage[];
    /** The embedder's notices (objects) the fake frontend received. */
    notices?: unknown[];
    /** The real frontend's postMessage targets, the page's original postMessage, and the messages the frontend dispatched. */
    __targets?: string[];
    __postMessage?: typeof window.postMessage;
    __received?: unknown[];
    /** Markers set by test pages and fixtures. */
    __pageScriptRan?: boolean;
    __frame?: HTMLIFrameElement;
    __hacked?: number;
    __fireOnce?: () => boolean;
    /** The aria-expanded values a toggler took, and the shell element's state listeners (toggler.test.ts). */
    __toggles?: string[];
    __toggleListeners?: Set<unknown>;
    /** Clicks the page's button got, and the removed <devtools-anywhere> (disconnect.test.ts). */
    __clicks?: number;
    __devtools?: DevtoolsAnywhereElement;
    resourceLoaded?: boolean;
    /** Internals the tests' bundle (dist-test/) exposes. */
    __devtoolsAnywhereTest: {
      childTargets: ChildTargets;
      mergedFrames: MergedFrames;
      shellClients: () => string[];
      /** The emulation's stable APIs, and the own style sheets and scans (domains/emulation/inject/inject.ts). */
      emulation: {
        currentMediaRewrite: () => ((text: string) => string) | null;
        onMediaRewriteChange: (listener: () => void) => () => void;
        injectOwnStyle: (name: string, css: string | null) => void;
        scanElements: (name: string, visit: ((el: Element) => void) | null) => void;
      };
      /** What the overlay's drawing layer dispatched to Chrome's overlay code last (domains/overlay/drawing.ts). */
      overlay: { drawnCalls: () => [name: string, argument: unknown][]; screenshotReady: () => boolean };
    };
    /** The commands the real frontend sent, those unanswered, and the last fence (tests/support/real-frontend.ts). */
    __commands?: { sent: string[]; pending: Map<number, string>; work: number; fence: number };
    /** The links frame-links.test.ts has seen, and how many of them have closed. */
    __links?: { frameId: string; closed: boolean }[];
    /** Whether the page answers the echo messages of frame-links.test.ts. */
    __echoes?: boolean;
    /** The windows whose hello the page of frame-links.test.ts has heard. */
    __helloFrom?: Set<MessageEventSource | null>;
    /** The layouts asked of embeds (getClientRects) since a test started counting. */
    __rects?: number;
    /** A flatten client of the page's agent: its events, and its commands' replies (oopif.conformance.test.ts). */
    __client?: {
      log: Record<string, unknown>[];
      send(method: string, params?: object, sessionId?: string): Promise<Record<string, unknown>>;
    };
    /** That client's setting up of each target it was attached to, in order (oopif-sides.ts). */
    __setUps?: Promise<void>[];
    /** Flatten clients of the page's agent, each a session of its own (target-clients.conformance.test.ts). */
    __clients?: {
      log: Record<string, unknown>[];
      send(method: string, params?: object, sessionId?: string): Promise<Record<string, unknown>>;
    }[];
  }
}
