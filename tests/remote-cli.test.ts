// The remote server's command line, devtools-anywhere-remote: its options reach the server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WAIT_LIMIT } from '../packages/devtools-anywhere/test-support/until.ts';

const FRONTENDS = fileURLToPath(new URL('e2e/frontends/', import.meta.url));

const CLI = fileURLToPath(new URL('../packages/remote-server/dist/cli.js', import.meta.url));

/**
 * Runs the CLI with `args` until it has printed the script tag (or exits), and returns its output
 * (stderr included). `meanwhile` runs, with the output so far, before the server is stopped.
 */
function run(args: string[], meanwhile?: (out: string) => Promise<void>): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args]);
    let out = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`timed out: ${out}`));
    }, WAIT_LIMIT);
    const done = () => {
      clearTimeout(timer);
      child.kill();
      resolve(out);
    };
    child.stderr.on('data', chunk => (out += String(chunk)));
    child.stdout.on('data', chunk => {
      out += String(chunk);
      if (!out.includes('</script>')) return;
      if (!meanwhile) return done();
      meanwhile(out).then(done, (error: unknown) => {
        clearTimeout(timer);
        child.kill();
        reject(error);
      });
    });
    child.on('exit', done);
  });
}

test('--id-in-query makes pages connect with the target in the query', async () => {
  const out = await run(['--port', '0', '--host', '127.0.0.1', '--no-token', '--id-in-query']);
  assert.match(out, /<script src="[^"]*probe\.iife\.js" data-remote data-id-in-query><\/script>/);
});

test('without it, pages connect by path', async () => {
  const out = await run(['--port', '0', '--host', '127.0.0.1', '--no-token']);
  assert.match(out, /probe\.iife\.js" data-remote><\/script>/);
});

test('--help lists --id-in-query', async () => {
  assert.match(await run(['--help']), /--id-in-query/);
});

test('--devtools-frontend-path serves that entry page and its directory', async () => {
  const args = ['--port', '0', '--host', '127.0.0.1', '--no-token'];
  await run([...args, '--devtools-frontend-path', `${FRONTENDS}fake-frontend.html`], async out => {
    const url = /Inspect pages at (\S+)/.exec(out)?.[1];
    assert.ok(url, out);
    const res = await fetch(new URL('front_end/fake-frontend.html', url));
    assert.equal(res.status, 200);
  });
});

test('--devtools-frontend-path refuses a directory', async () => {
  const out = await run(['--port', '0', '--host', '127.0.0.1', '--devtools-frontend-path', `${FRONTENDS}frontend-dir`]);
  assert.match(out, /not a file/);
  assert.doesNotMatch(out, /<\/script>/);
});
