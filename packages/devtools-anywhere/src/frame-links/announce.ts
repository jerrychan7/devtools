// The probe's part of the handshake (protocol.ts), in probe.iife.js: small, it takes neither the
// lists' parser nor its warnings, which the bundle has.
import { FRAME_COMING, type FrameComing } from './protocol';

/**
 * Tells the parent window, if of one of `parentOrigins` (data-parent-origins), that this document's
 * agent is coming, and that it is not if the document goes first. Returns a function to call once
 * the bundle has run, its hello said, or failed to load.
 */
export function announceAgent(parentOrigins: string): () => void {
  // Known in most browsers: an origin that is not the parent's is not posted to, which would log an error.
  const ancestor = location.ancestorOrigins?.[0];
  const id = Math.random();
  let done = false;
  const post = (stage: FrameComing['stage']) => {
    if (done) return;
    done = stage !== 'coming';
    for (const entry of parentOrigins.split(/\s+/)) {
      try {
        // postMessage cannot address a wildcard; the message carries nothing of the page.
        const any = entry.includes('*');
        if (any || !ancestor || ancestor === 'null' || new URL(entry).origin === ancestor)
          parent.postMessage({ type: FRAME_COMING, id, stage }, any ? '*' : entry);
      } catch {
        // Not an origin: the bundle warns of it.
      }
    }
  };
  post('coming');
  addEventListener('pagehide', () => post('leaving'));
  return () => post('settled');
}
