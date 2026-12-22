// The worker's console calls, as V8 reports them in a worker's session: the same rules as the
// page's probe (probe/index.ts, hookConsole; core/probe-view.ts, consoleEntry), in the worker.
import type { ConsoleCall } from './session';
import { hideIn } from './hide';

const TYPES: Record<string, ConsoleCall['type']> = {
  warn: 'warning',
  group: 'startGroup',
  groupCollapsed: 'startGroupCollapsed',
  groupEnd: 'endGroup',
};
const NAMES =
  'log debug info error warn dir dirxml table trace group groupCollapsed groupEnd clear assert count countReset time timeLog timeEnd';

/**
 * Hooks `console`'s methods; `add` gets each call V8 reports: calls without arguments only for the
 * methods that log their own name, failed asserts, counters and timers with their label, and their
 * misuses as warnings. `guard` runs the recording, so that an error of ours is not the page's.
 */
export function hookConsole(console: Console, add: (call: ConsoleCall) => void, guard: (f: () => void) => void) {
  const counts: Record<string, number> = {};
  const timers: Record<string, number> = {};
  for (const name of NAMES.split(' ')) {
    const native: unknown = Reflect.get(console, name);
    if (typeof native !== 'function') continue;
    Reflect.set(
      console,
      name,
      hideIn(native, {
        apply(target, self, args: unknown[]) {
          guard(() => {
            const call = entry(name, args, counts, timers);
            if (call) add({ ...call, timestamp: Date.now(), stack: new Error().stack });
          });
          return Reflect.apply(target, self, args);
        },
      })
    );
  }
}

function entry(
  name: string,
  args: unknown[],
  counts: Record<string, number>,
  timers: Record<string, number>
): Pick<ConsoleCall, 'type' | 'args'> | undefined {
  const now = performance.now();
  const warn = (text: string) => ({ type: 'warning' as const, args: [text] });
  if (/^(count|time)/.test(name)) {
    const [value = 'default', ...rest] = args;
    const label = String(value);
    const elapsed = (start: number) => `${label}: ${now - start} ms`;
    switch (name) {
      case 'count':
        counts[label] = (counts[label] ?? 0) + 1;
        return { type: 'count', args: [`${label}: ${counts[label]}`] };
      case 'countReset':
        if (!(label in counts)) return warn(`Count for '${label}' does not exist`);
        counts[label] = 0;
        return undefined;
      case 'time':
        if (label in timers) return warn(`Timer '${label}' already exists`);
        timers[label] = now;
        return undefined;
      default: {
        const start = timers[label];
        if (start === undefined) return warn(`Timer '${label}' does not exist`);
        if (name === 'timeLog') return { type: 'log', args: [elapsed(start), ...rest] };
        delete timers[label];
        return { type: 'timeEnd', args: [elapsed(start)] };
      }
    }
  }
  if (name === 'assert') {
    if (args[0]) return undefined;
    const rest = args.slice(1);
    return { type: 'assert', args: rest.length ? rest : ['console.assert'] };
  }
  // V8 drops calls without arguments, but for the methods that log their own name.
  if (!args.length && !/^(group|trace|clear)/.test(name)) return undefined;
  const type = TYPES[name] ?? (name as ConsoleCall['type']);
  return { type, args: args.length || name === 'clear' ? args : [`console.${name}`] };
}
