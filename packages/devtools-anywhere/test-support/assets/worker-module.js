// A module worker with an import of its own, and one it imports when asked (worker-target tests).
import { dep } from './worker-module-dep.js';

onmessage = async e => {
  const { lazy } = await import('./worker-module-lazy.js');
  e.ports[0].postMessage([dep, lazy]);
};
