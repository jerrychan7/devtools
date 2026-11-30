// Static server for the playground and the tests. Serves the repository root.
//
//   node playground/server.ts [port]
//
// Any request accepts `?delay=<ms>`. `/api/echo` returns the request as JSON (with its headers
// given `?headers`), and `/ws/echo` is a WebSocket endpoint that sends every message back.
import http from 'node:http';
import crypto from 'node:crypto';
import type { Duplex } from 'node:stream';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.avif': 'image/avif',
  '.wasm': 'application/wasm',
  '.pdf': 'application/pdf',
};

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Encodes one unmasked, unfragmented frame (server to client). */
function wsFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  const header = length < 126 ? Buffer.alloc(2) : length < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
  header[0] = 0x80 | opcode;
  if (length < 126) header[1] = length;
  else if (length < 65536) {
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

/** Minimal RFC 6455 echo: text and binary messages are sent back, close is answered. */
function wsEcho(req: http.IncomingMessage, socket: Duplex) {
  const key = req.headers['sec-websocket-key'];
  if (typeof key !== 'string') {
    socket.destroy();
    return;
  }
  const accept = crypto
    .createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');
  const protocol = String(req.headers['sec-websocket-protocol'] ?? '')
    .split(',')[0]
    ?.trim();
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n` +
      (protocol ? `Sec-WebSocket-Protocol: ${protocol}\r\n` : '') +
      '\r\n'
  );
  let buffer = Buffer.alloc(0);
  // A fragmented message (Chrome sends Blobs that way) is echoed once complete.
  let message: { opcode: number; parts: Buffer[] } | null = null;
  socket.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    // Client frames are always masked.
    for (;;) {
      if (buffer.length < 2) return;
      const b0 = buffer.readUInt8(0);
      const b1 = buffer.readUInt8(1);
      let length = b1 & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      if (buffer.length < offset + 4 + length) return;
      const mask = buffer.subarray(offset, offset + 4);
      const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
      for (let i = 0; i < payload.length; i++) payload.writeUInt8(payload.readUInt8(i) ^ mask.readUInt8(i % 4), i);
      buffer = buffer.subarray(offset + 4 + length);
      const opcode = b0 & 0x0f;
      if (opcode === 1 || opcode === 2) message = { opcode, parts: [] };
      if (opcode <= 2 && message) {
        message.parts.push(payload);
        if (b0 & 0x80) {
          socket.write(wsFrame(message.opcode, Buffer.concat(message.parts)));
          message = null;
        }
      } else if (opcode === 9) socket.write(wsFrame(10, payload));
      else if (opcode === 8) {
        socket.end(wsFrame(8, payload));
        return;
      }
    }
  });
  socket.on('error', () => socket.destroy());
}

/** Starts the server; resolves with its base URL. Port 0 picks a free port. */
export interface PlaygroundServer {
  url: string;
  close(): void;
}

export function startServer(port = 0): Promise<PlaygroundServer> {
  const handle: http.RequestListener = async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const delay = Number(url.searchParams.get('delay')) || 0;
    if (delay) await sleep(delay);

    if (url.pathname === '/') {
      res.writeHead(302, { location: '/playground/' }).end();
      return;
    }

    if (url.pathname === '/api/echo') {
      let body = '';
      try {
        for await (const chunk of req) body += chunk;
      } catch {
        // The client went away mid-request (e.g. a navigation aborted it): nothing to answer.
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'x-echo': '1' });
      const echoed = { method: req.method, query: Object.fromEntries(url.searchParams), body };
      // `?headers`: the request's headers too, as the server got them.
      res.end(JSON.stringify(url.searchParams.has('headers') ? { ...echoed, headers: req.headers } : echoed));
      return;
    }

    let pathname: string;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      // Malformed percent-encoding (e.g. /%E0%A4).
      res.writeHead(400).end();
      return;
    }
    const file = path.join(root, pathname);
    // A bare prefix check would let /..%2fdevtools-x/ reach a sibling directory.
    const rel = path.relative(root, file);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      res.writeHead(403).end();
      return;
    }
    try {
      const stat = await fs.stat(file);
      const target = stat.isDirectory() ? path.join(file, 'index.html') : file;
      const data = await fs.readFile(target);
      res.writeHead(200, {
        'content-type': types[path.extname(target)] || 'application/octet-stream',
        // ?cacheable lets the HTTP cache keep it, for readers of cached copies.
        'cache-control': url.searchParams.has('cacheable') ? 'max-age=3600' : 'no-store',
        // Lets devtools-anywhere-service-worker.js control the whole site from its dist directory.
        ...(target.endsWith('-service-worker.js') ? { 'service-worker-allowed': '/' } : {}),
        // Style sheets are readable from other origins (the tests load them cross-origin).
        // ?nocors leaves the header out, for a sheet a page script cannot read.
        ...(target.endsWith('.css') && !url.searchParams.has('nocors') ? { 'access-control-allow-origin': '*' } : {}),
      });
      // ?split=<text> sends the file in two chunks, cut right after the first <text>, to test
      // readers of streamed responses.
      const split = url.searchParams.get('split');
      const at = split ? data.indexOf(split) : -1;
      if (split && at >= 0) {
        res.write(data.subarray(0, at + split.length));
        await sleep(200);
        res.end(data.subarray(at + split.length));
      } else res.end(data);
    } catch {
      res.writeHead(404).end('not found');
    }
  };
  const upgrade = (req: http.IncomingMessage, socket: Duplex) => {
    if (new URL(req.url ?? '/', 'http://localhost').pathname === '/ws/echo') wsEcho(req, socket);
    else socket.destroy();
  };
  const create = () => {
    const server = http.createServer(handle);
    server.on('upgrade', upgrade);
    return server;
  };
  return port === 0 ? listenOnLoopback(port, create) : listenOnAll(port, create);
}

/** Listens on every address at a given port: other devices on the network reach the server too. */
async function listenOnAll(port: number, create: () => http.Server): Promise<PlaygroundServer> {
  const server = create();
  // No host: Node binds '::' and falls back to 0.0.0.0 on a machine without IPv6.
  const error = await listen(server, port);
  if (error) throw new Error(`the server cannot listen on port ${port}: ${error}`);
  return { url: `http://localhost:${port}`, close: () => server.close() };
}

/** Listens on `host` (every address if omitted) and `port`; resolves with the error code if that fails. */
function listen(server: http.Server, port: number, host?: string): Promise<string | null> {
  return new Promise(resolve => {
    const onError = (e: NodeJS.ErrnoException) => resolve(e.code ?? 'error');
    server.once('error', onError);
    // Later errors are not swallowed by this listener once listening.
    server.listen(port, host, () => {
      server.off('error', onError);
      resolve(null);
    });
  });
}

/**
 * For a free port (the tests): listens on both loopback addresses, 127.0.0.1 and ::1, at one port: the pages reach the server
 * as localhost and as 127.0.0.1. Not on the wildcard address: macOS lets another process bind
 * 127.0.0.1 at a port a wildcard socket holds, and that process then gets every connection to
 * 127.0.0.1 there. Tests running side by side do just that (each Chrome's DevTools port is a free
 * port on 127.0.0.1), and a page's requests to 127.0.0.1 went to a server that never answered.
 * Bound to the addresses themselves, the port is the server's alone.
 */
async function listenOnLoopback(port: number, create: () => http.Server): Promise<PlaygroundServer> {
  for (let attempt = 0; ; attempt++) {
    const v4 = create();
    const v4Error = await listen(v4, port, '127.0.0.1');
    if (v4Error) throw new Error(`the server cannot listen on 127.0.0.1:${port}: ${v4Error}`);
    const address = v4.address();
    const actual = typeof address === 'object' && address ? address.port : port;
    const v6 = create();
    const v6Error = await listen(v6, actual, '::1');
    // A free port on 127.0.0.1 may be taken on ::1: another one, when the port was ours to pick.
    if (v6Error === 'EADDRINUSE' && port === 0 && attempt < 10) {
      v4.close();
      continue;
    }
    // Without IPv6, localhost is 127.0.0.1 alone.
    if (v6Error && v6Error !== 'EADDRNOTAVAIL' && v6Error !== 'EAFNOSUPPORT') {
      v4.close();
      throw new Error(`the server cannot listen on [::1]:${actual}: ${v6Error}`);
    }
    return {
      url: `http://localhost:${actual}`,
      close: () => {
        v4.close();
        if (!v6Error) v6.close();
      },
    };
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { url } = await startServer(Number(process.argv[2]) || 8788);
  console.log(`${url}/playground/`);
}
