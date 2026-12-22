// The keys an inspect tool sees first, as Chrome's overlay does (InspectorOverlayAgent::HandleInputEvent):
// while any tool is on (inspect mode's, a highlight's, the persistent overlays', the viewport
// size's…), a key down goes to its overlay page, then to the page unless that page took it; an
// Escape it did not take also ends inspect mode for the frontend (Overlay.inspectModeCanceled), on
// a raw key down alone and by its key code (measured in Chrome 159: a keyDown's Escape, or one
// without the code, ends nothing). Of the pages, only the area screenshot's takes a key: an Escape
// during a drag (screenshot-tool.ts). Input's keys (Input.dispatchKeyEvent) are handed over; the
// browser's own are heard on the top window, before the page, as long as the focus is in it.
import { listenNative } from '../../../core/natives';

/** A key event of Input.dispatchKeyEvent's, as far as the tools go. */
export interface KeyInput {
  type: string;
  key?: string | undefined;
  code?: string | undefined;
  windowsVirtualKeyCode?: number | undefined;
}

/** Chrome's VKEY_ESCAPE. */
const ESCAPE = 27;

/** Each session's tool keys. Never removed: a session lives as long as the page. */
const all = new Set<ToolKeys>();

/** Hands Input.dispatchKeyEvent's event to the tools on: whether one took it, so that the page must not get it. */
export function toolsTakeKey(p: KeyInput): boolean {
  let taken = false;
  for (const keys of all) taken = keys.input(p) || taken;
  return taken;
}

/** One session's tool keys. */
export class ToolKeys {
  private listening: AbortController | null = null;
  /** The tool's overlay page: whether it took a key down. */
  private readonly take: (key: string, code: string) => boolean;
  private readonly canceled: () => void;

  constructor(take: (key: string, code: string) => boolean, canceled: () => void) {
    this.take = take;
    this.canceled = canceled;
    all.add(this);
  }

  /** Whether a tool is on, which gets the keys. */
  on(on: boolean) {
    if (on && !this.listening) {
      this.listening = new AbortController();
      // By the browser's own addEventListener: the page's wrappers (zone.js) do not see ours.
      listenNative(globalThis, 'keydown', e => this.own(e as KeyboardEvent), {
        capture: true,
        signal: this.listening.signal,
      });
    } else if (!on && this.listening) {
      this.listening.abort();
      this.listening = null;
    }
  }

  /** A key down: whether the tool's page took it; an Escape it left ends inspect mode. */
  private keyDown(key: string, code: string, keyCode: number | undefined): boolean {
    const taken = this.take(key, code);
    if (!taken && keyCode === ESCAPE) this.canceled();
    return taken;
  }

  /** Input.dispatchKeyEvent's event: whether the tool took it (see {@link toolsTakeKey}). */
  input(p: KeyInput): boolean {
    if (!this.listening || (p.type !== 'rawKeyDown' && p.type !== 'keyDown')) return false;
    return this.keyDown(p.key ?? '', p.code ?? '', p.type === 'rawKeyDown' ? p.windowsVirtualKeyCode : undefined);
  }

  /** The browser's own key down, on the top window before the page. */
  private own(e: KeyboardEvent) {
    // The page's own events, and Input's (handed over by toolsTakeKey), are not the user's.
    if (!e.isTrusted) return;
    if (this.keyDown(e.key, e.code, e.keyCode)) {
      e.stopImmediatePropagation();
      e.preventDefault();
    }
  }
}
