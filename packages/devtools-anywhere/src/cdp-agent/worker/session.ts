// One client's session with a dedicated worker's agent: what Chrome's worker target answers of
// Runtime, Network and Log, and its answers to the rest the frontend sends a worker.
import type { Protocol } from 'devtools-protocol';
import { ObjectRegistry } from '../core/objects';
import { CdpError, type CdpSession } from '../core/session';
import { parseStack } from '../core/stack';
import { networkSettingsHandlers, requestEvents, type Settings, type WorkerNetwork } from './network';
import { WORKER_SCRIPT } from './protocol';
import type { WorkerScript, WorkerScripts } from './scripts';

export interface ConsoleCall {
  type: Protocol.Runtime.ConsoleAPICalledEvent['type'];
  args: unknown[];
  timestamp: number;
  stack: string | undefined;
}

export interface Uncaught {
  error: unknown;
  message: string;
  url: string;
  line: number;
  column: number;
  inPromise: boolean;
}

/** What the worker's sessions share. */
export interface WorkerState {
  /** The page's script's URL: the target's, and its execution context's origin, as in Chrome. */
  readonly url: string;
  network: WorkerNetwork | undefined;
  readonly consoleCalls: ConsoleCall[];
  onConsole(listener: (call: ConsoleCall) => void): () => void;
  /** The worker's uncaught errors so far: Chrome reports them to a session that enables Runtime later too. */
  readonly exceptions: Uncaught[];
  /** Records an uncaught error of the worker, and tells the sessions. */
  exception(uncaught: Uncaught): void;
  onException(listener: (uncaught: Uncaught) => void): () => void;
  applyUserAgent(): void;
  /** The worker's scripts, for the Debugger. */
  readonly scripts: WorkerScripts;
  /** Runs the page's script of a worker held till a client tells it to; undefined once it ran, or if not held. */
  resume?: (() => void) | undefined;
}

/** The worker's one execution context, as in Chrome. */
const CONTEXT_ID = 1;
const uniqueId = `${Math.floor(Math.random() * 1e18)}.${Math.floor(Math.random() * 1e18)}`;
const PAGES_ONLY = 'Operation is only supported for pages, not workers';

const scriptIds = new Map<string, string>();
const scriptIdOf = (url: string) => {
  let id = scriptIds.get(url);
  if (!id) scriptIds.set(url, (id = String(scriptIds.size + 1)));
  return id;
};
/** The call frames of a stack, without the agent's own. */
const framesOf = (stack: string | undefined) =>
  parseStack(stack, scriptIdOf).filter(frame => !frame.url.includes(WORKER_SCRIPT));

const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  v !== null && (typeof v === 'object' || typeof v === 'function') && typeof Reflect.get(v, 'then') === 'function';

let exceptionSeq = 0;

/**
 * An error's description without the agent's frames: the page's script runs from the agent's
 * (importScripts, import()), whose frames V8 puts in the stack, under the page's own.
 */
function withoutAgent(object: Protocol.Runtime.RemoteObject): Protocol.Runtime.RemoteObject {
  if (object.subtype !== 'error' || !object.description) return object;
  const lines = object.description.split('\n').filter(line => !(/^\s+at /.test(line) && line.includes(WORKER_SCRIPT)));
  return { ...object, description: lines.join('\n') };
}

/** Registers the domains on `session`; returns what ends it. */
export function openSession(session: CdpSession, state: WorkerState, settings: Settings): () => void {
  const objects = new ObjectRegistry();
  const offs: (() => void)[] = [];
  let runtime = false;
  let network = false;
  const sent = new Map<string, Set<string>>();

  const details = (
    error: unknown,
    group: string | undefined,
    preview: boolean | undefined,
    text = 'Uncaught',
    where?: Partial<Uncaught>
  ): Protocol.Runtime.ExceptionDetails => {
    const stack = error instanceof Error ? error.stack : undefined;
    const callFrames = framesOf(stack);
    const top = callFrames[0];
    const url = where?.url || top?.url;
    return {
      exceptionId: ++exceptionSeq,
      text,
      lineNumber: where?.line ? where.line - 1 : (top?.lineNumber ?? 0),
      columnNumber: where?.column ? where.column - 1 : (top?.columnNumber ?? 0),
      ...(url && { url, scriptId: scriptIdOf(url) }),
      ...(callFrames.length && { stackTrace: { callFrames } }),
      exception: withoutAgent(objects.wrap(error, { group, generatePreview: preview })),
      executionContextId: CONTEXT_ID,
    };
  };

  /** `replayed`: made before the session enabled Runtime, which Chrome sends without previews. */
  const sendConsole = (call: ConsoleCall, replayed = false) => {
    const callFrames = framesOf(call.stack);
    session.emit('Runtime.consoleAPICalled', {
      type: call.type,
      args: call.args.map(arg =>
        objects.wrap(arg, {
          group: 'console',
          generatePreview: !replayed,
          table: call.type === 'table' && !replayed ? {} : undefined,
        })
      ),
      executionContextId: CONTEXT_ID,
      timestamp: call.timestamp,
      ...(callFrames.length && { stackTrace: { callFrames } }),
    } satisfies Protocol.Runtime.ConsoleAPICalledEvent);
  };

  const onException = (uncaught: Uncaught) => {
    if (!runtime) return;
    session.emit('Runtime.exceptionThrown', {
      timestamp: Date.now(),
      exceptionDetails: details(
        uncaught.error,
        undefined,
        true,
        uncaught.inPromise ? 'Uncaught (in promise)' : 'Uncaught',
        uncaught
      ),
    } satisfies Protocol.Runtime.ExceptionThrownEvent);
  };

  // Global code, as the console's input runs in Chrome: indirect eval, the worker's own.
  const globalEval: (code: string) => unknown = Reflect.get(globalThis, 'eval');
  const evaluateGlobal = (code: string): unknown => globalEval(code);

  const result = (
    value: unknown,
    params: { generatePreview?: boolean; returnByValue?: boolean; objectGroup?: string }
  ) => ({
    result: objects.wrap(value, {
      generatePreview: params.generatePreview,
      returnByValue: params.returnByValue,
      group: params.objectGroup,
    }),
  });

  session.register('Runtime', {
    enable() {
      if (runtime) return;
      runtime = true;
      session.emit('Runtime.executionContextCreated', {
        // Named as the worker, as in Chrome.
        context: { id: CONTEXT_ID, origin: state.url, name: self.name, uniqueId },
      } satisfies Protocol.Runtime.ExecutionContextCreatedEvent);
      state.consoleCalls.forEach(call => sendConsole(call, true));
      offs.push(state.onConsole(call => runtime && sendConsole(call)));
      state.exceptions.forEach(onException);
      offs.push(state.onException(onException));
    },
    disable() {
      runtime = false;
    },
    async evaluate(params: Protocol.Runtime.EvaluateRequest): Promise<Protocol.Runtime.EvaluateResponse> {
      let inPromise = false;
      try {
        let value: unknown;
        try {
          value = evaluateGlobal(params.expression);
        } catch (error) {
          const allowAwait = params.replMode || params.awaitPromise;
          if (!(error instanceof SyntaxError) || !allowAwait || !/\bawait\b/.test(params.expression)) throw error;
          value = evaluateGlobal(`(async () => (${params.expression.replace(/[\s;]+$/, '')}\n))()`);
          params = { ...params, awaitPromise: true };
        }
        if (params.awaitPromise && isThenable(value)) {
          inPromise = true;
          value = await value;
        }
        return result(value, params);
      } catch (error) {
        return {
          result: objects.wrap(error, { group: params.objectGroup, generatePreview: params.generatePreview }),
          exceptionDetails: details(
            error,
            params.objectGroup,
            params.generatePreview,
            inPromise ? 'Uncaught (in promise)' : 'Uncaught'
          ),
        };
      }
    },
    async callFunctionOn(
      params: Protocol.Runtime.CallFunctionOnRequest
    ): Promise<Protocol.Runtime.CallFunctionOnResponse> {
      if (
        params.objectId === undefined &&
        params.executionContextId === undefined &&
        params.uniqueContextId === undefined
      )
        throw new CdpError('Either objectId or executionContextId or uniqueContextId must be specified', -32602);
      const self = params.objectId ? objects.get(params.objectId) : undefined;
      const args = (params.arguments ?? []).map(arg => {
        if (arg.objectId) return objects.get(arg.objectId);
        if (arg.unserializableValue !== undefined) return evaluateGlobal(arg.unserializableValue);
        return arg.value;
      });
      let inPromise = false;
      try {
        const fn = evaluateGlobal(`(${params.functionDeclaration}\n)`);
        if (typeof fn !== 'function') throw new CdpError('Given expression does not evaluate to a function');
        let value: unknown = Reflect.apply(fn, self, args);
        if (params.awaitPromise && isThenable(value)) {
          inPromise = true;
          value = await value;
        }
        return result(value, params);
      } catch (error) {
        if (error instanceof CdpError) throw error;
        return {
          result: objects.wrap(error, { group: params.objectGroup }),
          exceptionDetails: details(
            error,
            params.objectGroup,
            params.generatePreview,
            inPromise ? 'Uncaught (in promise)' : 'Uncaught'
          ),
        };
      }
    },
    compileScript(params: Protocol.Runtime.CompileScriptRequest): Protocol.Runtime.CompileScriptResponse {
      try {
        new Function(params.expression);
        return {};
      } catch (error) {
        return { exceptionDetails: details(error, undefined, false) };
      }
    },
    getProperties: (params: Protocol.Runtime.GetPropertiesRequest) => objects.getProperties(params),
    releaseObject: (params: Protocol.Runtime.ReleaseObjectRequest) => objects.release(params.objectId),
    releaseObjectGroup: (params: Protocol.Runtime.ReleaseObjectGroupRequest) =>
      objects.releaseGroup(params.objectGroup),
    discardConsoleEntries: () => {
      state.consoleCalls.length = 0;
      objects.releaseGroup('console');
    },
    getIsolateId: () => ({ id: uniqueId.split('.')[0] }),
    globalLexicalScopeNames: () => ({ names: [] }),
    runIfWaitingForDebugger() {
      const { resume } = state;
      state.resume = undefined;
      resume?.();
    },
    setAsyncCallStackDepth: () => ({}),
  });

  session.register('Network', {
    enable() {
      if (network) return;
      network = true;
      const emit = (rec: Parameters<typeof requestEvents>[0]) => {
        if (!network) return;
        let done = sent.get(rec.id);
        if (!done) sent.set(rec.id, (done = new Set()));
        for (const [method, params] of requestEvents(rec, done, state.url, scriptIdOf)) session.emit(method, params);
      };
      // Like the page's agent, the requests made before the client came (docs/design.md, "Probe").
      state.network?.requests.forEach(emit);
      const off = state.network?.onRequest(emit);
      if (off) offs.push(off);
    },
    disable() {
      network = false;
      sent.clear();
    },
    getResponseBody(params: Protocol.Network.GetResponseBodyRequest): Protocol.Network.GetResponseBodyResponse {
      const rec = state.network?.requests.find(r => r.id === params.requestId);
      if (!rec?.body) throw new CdpError('No resource with given identifier found');
      return rec.body;
    },
    getRequestPostData(params: Protocol.Network.GetRequestPostDataRequest) {
      const rec = state.network?.requests.find(r => r.id === params.requestId);
      if (rec?.postData === undefined) throw new CdpError('No post data available for the request');
      return { postData: rec.postData };
    },
    setAttachDebugStack: () => ({}),
    ...networkSettingsHandlers(settings, () => {
      state.network?.settings.set(session, settings);
      state.applyUserAgent();
    }),
  });

  session.register('Log', {
    enable: () => ({}),
    disable: () => ({}),
    clear: () => ({}),
    startViolationsReport: () => {
      throw new CdpError('Violations are not supported for this target');
    },
    stopViolationsReport: () => ({}),
  });
  let debuggerOn = false;
  const parsed = (script: WorkerScript) => {
    if (!debuggerOn) return;
    session.emit('Debugger.scriptParsed', {
      scriptId: scriptIdOf(script.url),
      url: script.url,
      startLine: 0,
      startColumn: 0,
      // Unknown until the source is loaded; the frontend reads the real extent from the source.
      endLine: 0,
      endColumn: 0,
      executionContextId: CONTEXT_ID,
      hash: '',
      buildId: '',
      isModule: script.isModule,
      scriptLanguage: 'JavaScript',
    } satisfies Protocol.Debugger.ScriptParsedEvent);
  };
  session.register('Debugger', {
    enable() {
      if (!debuggerOn) {
        debuggerOn = true;
        state.scripts.list.forEach(parsed);
        offs.push(state.scripts.onScript(parsed));
      }
      return { debuggerId: `${uniqueId}.debugger` };
    },
    disable() {
      debuggerOn = false;
    },
    async getScriptSource(params: Protocol.Debugger.GetScriptSourceRequest) {
      const url = [...scriptIds].find(([, id]) => id === params.scriptId)?.[0];
      const source = url === undefined ? undefined : state.scripts.source(url);
      if (!source) throw new CdpError(`No script for id: ${params.scriptId}`);
      return { scriptSource: await source };
    },
    setPauseOnExceptions: () => ({}),
    setAsyncCallStackDepth: () => ({}),
    setBlackboxPatterns: () => ({}),
    setBlackboxExecutionContexts: () => ({}),
    setBreakpointsActive: () => ({}),
    setSkipAllPauses: () => ({}),
  });
  session.register('Profiler', { enable: () => ({}), disable: () => ({}) });
  session.register('Target', { setAutoAttach: () => ({}) });
  session.register('Emulation', {
    setEmulatedMedia: () => {
      throw new CdpError(PAGES_ONLY);
    },
    setEmulatedVisionDeficiency: () => {
      throw new CdpError(PAGES_ONLY);
    },
  });

  return () => {
    runtime = false;
    network = false;
    offs.forEach(off => off());
    objects.reset();
    if (state.network?.settings.delete(session)) state.applyUserAgent();
  };
}
