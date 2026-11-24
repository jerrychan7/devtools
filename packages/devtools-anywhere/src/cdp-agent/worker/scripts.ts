// The worker's scripts as its Debugger reports them (scriptParsed, getScriptSource): the page's
// script, those it loads with importScripts(), and a module's imports: its static ones, read from
// its text (module-imports.ts), and the dynamic ones, from the worker's Resource Timing.
import { staticImports } from './module-imports';

export interface WorkerScript {
  url: string;
  isModule: boolean;
  /** Its text, read when asked for, from the HTTP cache mostly; a blob's at once, before it can be revoked. */
  source?: Promise<string> | undefined;
}

export class WorkerScripts {
  readonly list: WorkerScript[] = [];
  readonly #listeners = new Set<(script: WorkerScript) => void>();

  /** `fetch` is the worker's own, before the agent hooked it: reading a script is no request of the page's. */
  constructor(private readonly fetch: typeof globalThis.fetch) {}

  add(url: string, isModule: boolean) {
    if (this.list.some(script => script.url === url)) return;
    const script: WorkerScript = { url, isModule };
    // A blob's at once, and synchronously: the page may revoke it as soon as the worker loaded it.
    if (url.startsWith('blob:')) script.source = readNow(url) ?? this.#read(url);
    this.list.push(script);
    this.#listeners.forEach(listener => listener(script));
    if (isModule) void this.#follow(script);
  }

  /** Adds the modules a module imports statically, as the browser loads them with it. */
  async #follow(script: WorkerScript) {
    const source = await this.source(script.url)?.catch(() => undefined);
    if (source === undefined) return;
    for (const specifier of staticImports(source)) {
      // Bare specifiers do not load in a worker: no import map applies.
      if (!/^(\.{0,2}\/|[a-z][a-z0-9+.-]*:)/i.test(specifier)) continue;
      try {
        this.add(new URL(specifier, script.url).href, true);
      } catch {}
    }
  }

  /**
   * Follows the modules the worker imports dynamically: Resource Timing lists them as `script`;
   * importScripts()'s are added before, when they run.
   */
  watchDynamicImports(observe: typeof PerformanceObserver | undefined) {
    if (!observe) return;
    try {
      new observe(list => {
        for (const entry of list.getEntries())
          if ((entry as PerformanceResourceTiming).initiatorType === 'script') this.add(entry.name, true);
      }).observe({ type: 'resource', buffered: true });
    } catch {}
  }

  onScript(listener: (script: WorkerScript) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  source(url: string): Promise<string> | undefined {
    const script = this.list.find(s => s.url === url);
    if (!script) return undefined;
    script.source ??= this.#read(url);
    return script.source;
  }

  #read(url: string): Promise<string> {
    const text = this.fetch(url, { cache: 'force-cache' }).then(response => response.text());
    // Read again next time if this read failed.
    text.catch(() => {
      const script = this.list.find(s => s.url === url);
      if (script?.source === text) script.source = undefined;
    });
    return text;
  }
}

/** XHR's own, taken before the agent hooks it (network.ts): reading a script is no request of the page's. */
const xhrOpen = typeof XMLHttpRequest === 'function' ? XMLHttpRequest.prototype.open : undefined;
const xhrSend = typeof XMLHttpRequest === 'function' ? XMLHttpRequest.prototype.send : undefined;

/** A blob's text, read synchronously (an XHR, which a worker may make so): undefined if it cannot be. */
function readNow(url: string): Promise<string> | undefined {
  if (!xhrOpen || !xhrSend) return undefined;
  try {
    const xhr = new XMLHttpRequest();
    Reflect.apply(xhrOpen, xhr, ['GET', url, false]);
    Reflect.apply(xhrSend, xhr, []);
    return Promise.resolve(xhr.responseText);
  } catch {
    return undefined;
  }
}
