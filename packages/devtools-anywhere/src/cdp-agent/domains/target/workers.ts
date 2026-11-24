import type { Protocol } from 'devtools-protocol';
import type { CdpSession } from '../../core/session';
import type { WorkerRecord, WorkerRegistry } from '../../probe/workers';
import type { PortMessage } from '../../worker/protocol';

/**
 * The page's dedicated workers as targets of type `worker` (docs/design.md, "Dedicated workers"),
 * auto-attached as Chrome attaches them to the page's session: each client that turns auto-attach
 * on gets a session of its own with each worker's agent (src/cdp-agent/worker/), over the port the
 * probe handed the worker (probe/workers.ts), and its messages are routed to it by `sessionId`.
 */

/** A worker's port, shared by every client's sessions with it. */
interface Link {
  readonly targetId: string;
  /** The listener of each session on the port, by its key there. */
  readonly sessions: Map<string, (message: string) => void>;
}

const links = new WeakMap<WorkerRecord, Link>();
let keySeq = 0;

/** A target id: random, like Chrome's. */
function newTargetId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, b => b.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase();
}

function linkOf(record: WorkerRecord): Link {
  let link = links.get(record);
  if (link) return link;
  const sessions = new Map<string, (message: string) => void>();
  link = { targetId: newTargetId(), sessions };
  links.set(record, link);
  // Starts the port: what the worker said meanwhile comes now, for the sessions open by then.
  record.port.onmessage = (event: MessageEvent<PortMessage>) => {
    const { s, m } = event.data;
    if (typeof s === 'string' && typeof m === 'string') sessions.get(s)?.(m);
  };
  return link;
}

interface Attached {
  readonly sessionId: string;
  readonly key: string;
  readonly off: () => void;
}

/** How many clients have each worker attached: its info's `attached`. */
const attachments = new WeakMap<WorkerRecord, number>();
/** The clients that auto-attach with waitForDebuggerOnStart: new workers are held while there is one. */
const waitingClients = new Set<object>();

const count = (record: WorkerRecord, by: number) => attachments.set(record, (attachments.get(record) ?? 0) + by);

/** One client's worker targets: what the Target domain (target.ts) does with them. */
export interface WorkerTargets {
  /** Auto-attach turned on or off; `wait`, holding new workers till the client tells them to run. */
  setAutoAttach(on: boolean, wait: boolean): void;
  /** Discovery turned on or off: on, each worker is announced, as Chrome does. */
  setDiscover(on: boolean): void;
  /** The workers' infos, as Target.getTargets lists them. */
  infos(): Protocol.Target.TargetInfo[];
  /** The info of the worker of that target id, if one is. */
  info(targetId: string | undefined): Protocol.Target.TargetInfo | undefined;
  /** Detaches the target of that session or target id; false if none is a worker's. */
  detach(params: Protocol.Target.DetachFromTargetRequest): boolean;
  /** The client left: no one to tell. */
  reset(): void;
}

/**
 * Follows the page's workers for the client of `session`. `parent` is the page's target id and its
 * top frame's id, `newSessionId` makes session ids as the Target domain does.
 */
export function workerTargets(
  session: CdpSession,
  registry: WorkerRegistry | undefined,
  parent: () => { targetId: string; frameId: string },
  newSessionId: () => string
): WorkerTargets {
  const attached = new Map<WorkerRecord, Attached>();
  let autoAttach = false;
  let discover = false;
  /** The registry is listened to only while auto-attach or discovery is on: a client gone leaves nothing behind. */
  let offs: (() => void)[] = [];

  const infoOf = (record: WorkerRecord): Protocol.Target.TargetInfo => {
    const { targetId, frameId } = parent();
    return {
      targetId: linkOf(record).targetId,
      type: 'worker',
      // Chrome's title for a worker is its name, else its URL.
      title: record.name || record.url,
      url: record.url,
      attached: (attachments.get(record) ?? 0) > 0,
      parentId: targetId,
      canAccessOpener: false,
      // The frame that started it: a same-origin iframe's, as in Chrome.
      parentFrameId: record.frameId?.() ?? frameId,
    };
  };

  function attach(record: WorkerRecord) {
    if (record.ended || attached.has(record)) return;
    const link = linkOf(record);
    const sessionId = newSessionId();
    const key = `${++keySeq}`;
    link.sessions.set(key, message => {
      // The worker's agent is the page's own: only its replies and events, on to the client on the session.
      const parsed: unknown = JSON.parse(message);
      if (typeof parsed === 'object' && parsed !== null) session.post(JSON.stringify({ ...parsed, sessionId }));
    });
    record.port.postMessage({ s: key, open: 1 } satisfies PortMessage);
    const offRoute = session.route(sessionId, message => {
      const { sessionId: _, ...rest } = message;
      record.port.postMessage({ s: key, m: JSON.stringify(rest) } satisfies PortMessage);
    });
    count(record, 1);
    attached.set(record, {
      sessionId,
      key,
      off: () => {
        offRoute();
        link.sessions.delete(key);
        count(record, -1);
      },
    });
    session.emit('Target.attachedToTarget', {
      sessionId,
      targetInfo: infoOf(record),
      // Held till told to run, as Chrome holds a worker started while a client waits for it.
      waitingForDebugger: record.waiting === true,
    } satisfies Protocol.Target.AttachedToTargetEvent);
  }

  function detach(record: WorkerRecord, notify: boolean) {
    const entry = attached.get(record);
    if (!entry) return;
    attached.delete(record);
    entry.off();
    // What the client started there ends, as when a client leaves Chrome.
    if (!record.ended) record.port.postMessage({ s: entry.key, close: 1 } satisfies PortMessage);
    if (notify)
      session.emit('Target.detachedFromTarget', {
        sessionId: entry.sessionId,
        targetId: linkOf(record).targetId,
      } satisfies Protocol.Target.DetachedFromTargetEvent);
  }

  /** A new worker: as in Chrome, announced first without its URL, then with it, then attached. */
  function added(record: WorkerRecord) {
    if (discover) {
      const info = infoOf(record);
      session.emit('Target.targetCreated', {
        targetInfo: { ...info, title: '', url: '', attached: false },
      } satisfies Protocol.Target.TargetCreatedEvent);
      session.emit('Target.targetInfoChanged', {
        targetInfo: { ...info, attached: info.attached || autoAttach },
      } satisfies Protocol.Target.TargetInfoChangedEvent);
    }
    if (autoAttach) attach(record);
  }

  /** A worker ended: as in Chrome, no longer attached, detached, then destroyed. */
  function ended(record: WorkerRecord) {
    if (discover && attached.has(record))
      session.emit('Target.targetInfoChanged', {
        targetInfo: { ...infoOf(record), attached: false },
      } satisfies Protocol.Target.TargetInfoChangedEvent);
    detach(record, true);
    if (discover)
      session.emit('Target.targetDestroyed', {
        targetId: linkOf(record).targetId,
      } satisfies Protocol.Target.TargetDestroyedEvent);
  }

  function listen() {
    const on = autoAttach || discover;
    if (on && !offs.length && registry) offs = [registry.onWorker(added), registry.onEnd(ended)];
    if (!on) {
      offs.forEach(off => off());
      offs = [];
    }
  }

  const live = () => registry?.list ?? [];

  return {
    setAutoAttach(on, wait) {
      autoAttach = on;
      if (on && wait) waitingClients.add(session);
      else waitingClients.delete(session);
      if (registry) registry.waitForDebugger = waitingClients.size > 0;
      listen();
      if (on) live().forEach(attach);
      else for (const record of Array.from(attached.keys())) detach(record, true);
    },
    setDiscover(on) {
      const was = discover;
      discover = on;
      listen();
      if (on && !was)
        for (const record of live())
          session.emit('Target.targetCreated', {
            targetInfo: infoOf(record),
          } satisfies Protocol.Target.TargetCreatedEvent);
    },
    infos: () => live().map(infoOf),
    info(targetId) {
      const record = live().find(r => linkOf(r).targetId === targetId);
      return record && infoOf(record);
    },
    detach(params) {
      for (const [record, entry] of attached)
        if (entry.sessionId === params.sessionId || linkOf(record).targetId === params.targetId) {
          detach(record, true);
          return true;
        }
      return false;
    },
    reset() {
      autoAttach = false;
      waitingClients.delete(session);
      if (registry) registry.waitForDebugger = waitingClients.size > 0;
      discover = false;
      listen();
      for (const record of Array.from(attached.keys())) detach(record, false);
    },
  };
}
