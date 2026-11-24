// What the shell's Service Worker tells the probe of a page's response, for its workers. Types only, and no DOM
// types: the Service Worker (tsconfig.service-worker.json, WebWorker lib) imports it too.

/** What the shell's Service Worker saw of the page's response (`data-worker-policy`). */
export interface WorkerPolicy {
  /** Its Content-Security-Policy and Content-Security-Policy-Report-Only headers. */
  csp: string[];
  /** Its Cross-Origin-Embedder-Policy header, if any. */
  coep: string | null;
}
