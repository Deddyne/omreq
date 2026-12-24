// A manual, handshake-only experiment. Both servers and the Rust harness
// are bound to 127.0.0.1. No HTTP request is constructed by the harness.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import tls from 'node:tls';
import { promisify } from 'node:util';
import { http3WireFixture } from '../../fixtures/http3-wire.mjs';
import { cargoBuild } from '../cargo.mjs';
import { distribution } from '../compare/metrics.mjs';

const fixture = await http3WireFixture();
let tcpApplicationBytes = 0;
let tcpConnections = 0;
const sockets = new Set();
const tcp = tls.createServer(
  { key: fixture.key, cert: fixture.ca, ALPNProtocols: ['h2'] },
  (socket) => {
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      tcpApplicationBytes += chunk.length;
    });
  },
);
tcp.on('connection', (socket) => {
  tcpConnections++;
  sockets.add(socket);
  socket.on('close', () => sockets.delete(socket));
  socket.on('error', () => {});
});
try {
  tcp.listen(0, '127.0.0.1');
  await once(tcp, 'listening');
  const { stdout } = await promisify(execFile)(
    'cargo',
    [
      'test',
      '--locked',
      '-p',
      'omreq-core',
      '--lib',
      'h3::handshake_lab::race_loopback_handshakes',
      '--',
      '--ignored',
      '--exact',
      '--nocapture',
    ],
    {
      env: {
        ...cargoBuild().env,
        OMREQ_LAB_TCP: String(tcp.address().port),
        OMREQ_LAB_UDP: String(fixture.port),
        OMREQ_LAB_CA: fixture.ca,
      },
      timeout: 300000,
    },
  ).catch((error) => {
    // The subprocess environment contains the ephemeral public certificate.
    throw Error(`Handshake lab failed\n${error.stdout}\n${error.stderr}`);
  });
  const line = stdout.split(/\r?\n/).find((line) => line.startsWith('OMREQ_RACE='));
  assert(line, 'Missing handshake results');
  const rows = JSON.parse(line.slice('OMREQ_RACE='.length));
  assert.equal(rows.length, 15);
  await new Promise((resolve) => tcp.close(resolve));
  const quicConnections = fixture.events.filter((e) => e.event === 'connection').length;
  const http3RequestEvents = fixture.events.filter((e) => e.kind === 'request').length;
  const summary = {};
  for (const mode of ['simultaneous', 'quic-first', 'tcp-first']) {
    const sample = rows.filter((r) => r.mode === mode);
    assert.equal(sample.length, 5);
    summary[mode] = {
      tcpWon: sample.filter((r) => r.winner === 'tcp').length,
      quicWon: sample.filter((r) => r.winner === 'quic').length,
      bothStarted: sample.filter((r) => r.startedTcp && r.startedQuic).length,
      elapsedMs: distribution(sample.map((r) => r.elapsedMs)),
    };
  }
  const report = {
    at: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    tcpApplicationBytes,
    http3RequestEvents,
    tcpConnections,
    quicConnections,
    summary,
    rows,
  };
  await mkdir('artifacts/experiments', { recursive: true });
  await writeFile('artifacts/experiments/handshakes.json', `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ ...report, rows: undefined }, null, 2));
  assert(tcpConnections > 0 && quicConnections > 0);
  assert.equal(tcpApplicationBytes, 0);
  assert.equal(http3RequestEvents, 0);
} finally {
  for (const socket of sockets) socket.destroy();
  if (tcp.listening) tcp.close();
  await fixture.close();
}
