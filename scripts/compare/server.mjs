import http from 'node:http';
import http2 from 'node:http2';
import { controlHeaders, credentials } from './local.mjs';

const { key, cert, ca } = credentials();
const expected = [
  null,
  Object.entries(controlHeaders(false)),
  Object.entries(controlHeaders(true)),
];
const empty = () => ({ h1: 0, h2: 0, wrongHeaders: 0, headerNames: null });
let counts = empty();
let connections = 0;
const active = new WeakSet();

const SMALL = Buffer.from('OK');
const BIN = Buffer.alloc(1048576, 0x62);

function handler(req, res) {
  if (req.url === '/stats') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ connections, ...counts }));
    counts = empty();
    return;
  }
  const h2 = req.httpVersionMajor === 2;
  const socket = h2 ? req.stream.session.socket : req.socket;
  if (!active.has(socket)) {
    active.add(socket);
    connections++;
  }
  counts[h2 ? 'h2' : 'h1']++;
  const fields = expected[req.httpVersionMajor];
  counts.headerNames ??= Object.keys(req.headers);
  if (
    req.rawHeaders.length !== 2 * (fields.length + (h2 ? 4 : 1)) ||
    fields.some(([k, v]) => req.headers[k] !== v)
  )
    counts.wrongHeaders++;
  const u = new URL(req.url, 'http://x');
  if (req.method === 'GET' && u.pathname === '/small') {
    res.writeHead(200, {
      'content-type': 'text/plain; charset=utf-8',
      'content-length': SMALL.length,
    });
    return res.end(SMALL);
  }
  if (req.method === 'GET' && u.pathname === '/binary') {
    const len = Number(u.searchParams.get('len') ?? 4096);
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': len });
    return res.end(BIN.subarray(0, len));
  }
  if (req.method === 'POST' && u.pathname === '/echo-len') {
    const want = Number(u.searchParams.get('len'));
    let got = 0;
    req.on('data', (c) => (got += c.length));
    req.on('end', () => {
      res.writeHead(got === want ? 204 : 400);
      res.end();
    });
    return;
  }
  res.writeHead(404);
  res.end();
}
const plain = http.createServer({ keepAlive: true, keepAliveTimeout: 60000 }, handler);
plain.keepAliveTimeout = 60000;

const secure = http2.createSecureServer(
  { cert, key, allowHTTP1: false, settings: { maxConcurrentStreams: 1000 } },
  handler,
);

await new Promise((r) => plain.listen(0, '127.0.0.1', r));
await new Promise((r) => secure.listen(0, '127.0.0.1', r));
process.stdout.write(
  `${JSON.stringify({ plain: `http://127.0.0.1:${plain.address().port}`, tls: `https://127.0.0.1:${secure.address().port}`, ca })}\n`,
);
