// The worker's scripts as its Debugger reports them (scriptParsed, getScriptSource): the page's
// script, and those it loads with importScripts(). A module's own imports are not seen.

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
    if (url.startsWith('blob:')) script.source = this.#read(url);
    this.list.push(script);
    this.#listeners.forEach(listener => listener(script));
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
