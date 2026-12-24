# Using omreq

All examples are TypeScript (ESM). CommonJS works the same way through
`require('omreq')`.

- [Client lifecycle](#client-lifecycle)
- [Making requests](#making-requests)
- [Reading responses](#reading-responses)
- [Request bodies](#request-bodies)
- [Streaming](#streaming)
- [Timeouts and cancellation](#timeouts-and-cancellation)
- [Redirects](#redirects)
- [Cookies](#cookies)
- [Attempt limits](#attempt-limits)
- [Request diagnostics](#request-diagnostics)
- [Errors](#errors)
- [Proxies](#proxies)
- [DNS overrides](#dns-overrides)
- [HTTP/3](#http3)
- [Limits and statistics](#limits-and-statistics)
- [Connection lifecycle](#connection-lifecycle)
- [TLS and certificates](#tls-and-certificates)
- [Profiles](#profiles)
- [Bun standalone executables and worker threads](#bun-standalone-executables-and-worker-threads)

## Client lifecycle

`createClient()` is synchronous and lazy: the native module loads and the transport
starts on the first request. One client owns its connection pool, TLS session cache,
cookie jar and admission queues, so create one per configuration and reuse it. By
default it presents itself as the newest bundled Chrome; see [Profiles](#profiles).

```ts
import { createClient } from 'omreq';

const client = createClient({
  baseUrl: 'https://api.example.com/v1/',
  headers: { 'user-agent': 'my-app/1.0', accept: 'application/json' },
});

try {
  // ... requests ...
} finally {
  await client.close(); // cancels active and queued work, waits for native cleanup
}
```

`await using` closes the client automatically:

```ts
await using client = createClient();
```

`close()` cancels whatever is still running. A graceful close refuses new requests but
lets admitted ones, including their response bodies, finish first; `timeoutMs` bounds the
wait, after which the rest is cancelled:

```ts
await client.close({ graceful: true, timeoutMs: 10_000 });
```

## Making requests

```ts
const res = await client.get('users/42'); // resolved against baseUrl
const created = await client.post('users', { json: { name: 'Ada' } });
await client.put('users/42', { json: { name: 'Ada Lovelace' } });
await client.patch('users/42', { json: { active: false } });
await client.delete('users/42');
await client.head('users/42');
await client.options('users');

// Arbitrary methods
await client.request('https://example.com/resource', { method: 'PROPFIND' });
```

Query parameters replace only the named keys and keep the rest of the URL query:

```ts
await client.get('search?lang=en', {
  searchParams: [
    ['q', 'rust http'],
    ['page', '2'],
  ],
});
```

Headers can be a plain object, name/value pairs, `Headers` or `Map`. By default
(`headersMode: 'merge'`), request headers override matching names while keeping the
order of inherited profile/client headers, and `null` removes an inherited header:

```ts
await client.get('report.csv', {
  headers: { accept: 'text/csv', 'user-agent': null },
});
```

To control the exact HTTP/2 and HTTP/3 wire header order per request without inheriting
the profile's navigation headers (`upgrade-insecure-requests`, `sec-fetch-user`,
`priority`) or losing `verification: 'bundled-verified'`, pass `headersMode: 'replace'`
with an ordered `[name, value][]` array (also supported on `createClient` to replace
`profile.headers` for the whole client):

```ts
await client.post('https://example.com/api/items', {
  headersMode: 'replace',
  decompress: true,
  headers: [
    ['sec-ch-ua-platform', '"Windows"'],
    ['user-agent', 'Mozilla/5.0 ...'],
    ['accept', '*/*'],
    ['content-type', 'application/json'],
    ['origin', 'https://example.com'],
    ['sec-fetch-site', 'same-origin'],
    ['sec-fetch-mode', 'cors'],
    ['sec-fetch-dest', 'empty'],
    ['referer', 'https://example.com/app'],
    ['accept-encoding', 'gzip, deflate, br, zstd'],
    ['accept-language', 'en-US,en;q=0.9'],
    ['priority', 'u=1, i'],
  ],
  json: { name: 'Ada' },
});
```

## Reading responses

HTTP error statuses do not throw. Check `ok` or `status`:

```ts
const res = await client.get('users/42');
if (!res.ok) {
  await res.dispose();
  throw new Error(`HTTP ${res.status}`);
}
console.log(res.httpVersion, res.url, res.headers.get('content-type'));
const user = await res.json(); // unknown
```

Every response body has exactly one owner and must be consumed or disposed. A response
holds its operation slot until the body ends, so an unread body blocks capacity.

```ts
await using res = await client.get('large.bin'); // disposed at the end of the scope
const bytes = await res.bytes({ maxBytes: 10 * 1024 * 1024 });
```

| Method | Result |
| --- | --- |
| `res.text({ encoding, fatal, maxBytes })` | `string` (honours `Content-Type` `charset=`, falls back to UTF-8) |
| `res.bytes({ maxBytes })` | `Uint8Array` |
| `res.json()` | `unknown` |
| `res.json(schema)` | the schema's output type |
| `for await (const chunk of res.body)` | `Uint8Array` chunks |
| `res.body.toWebStream()` | `ReadableStream<Uint8Array>` |
| `res.dispose()` | releases an unread body |

`res.json(schema)` accepts any [Standard Schema v1](https://standardschema.dev)
validator (Zod, Valibot, ArkType, …):

```ts
import { z } from 'zod';

const User = z.object({ id: z.number(), name: z.string() });
const user = await (await client.get('users/42')).json(User); // { id: number; name: string }
```

Headers:

```ts
res.headers.get('cache-control'); // repeated fields joined with ", "
res.headers.getSetCookie(); // every Set-Cookie value
res.headers.getAll('link');
for (const [name, value] of res.headers) console.log(name, value);
```

Compressed bodies (gzip, deflate, br, zstd) are decoded automatically. Then
`res.decoded` is `true`, `res.headers` omits `content-encoding`/`content-length`, and
`res.originalHeaders` keeps them. Disable with `decompress: false`, or by sending your
own `accept-encoding` while leaving `decompress` unset. Passing `decompress: true`
explicitly (on the request or the client) always decodes the response even when
`accept-encoding` is set explicitly (for example to control wire header order with
`headersMode: 'replace'`).

Up to two supported content codings are undone in reverse order. An unknown
coding or a chain of three or more leaves the original bytes and headers intact
with `decoded: false`. Concatenated gzip members are read through the last
member. Truncated or corrupt gzip fails with `ERR_DECODE`. A streaming reader
may receive data before the integrity check at the end fails. Both readers
enforce `maxResponseBytes` on encoded and decoded data. A full read also
enforces its `maxBytes` budget. Exceeding a limit raises `ERR_RESOURCE_LIMIT`.

## Request bodies

```ts
// JSON (sets content-type: application/json)
await client.post('items', { json: { id: 1, tags: ['a', 'b'] } });

// URL-encoded form
await client.post('login', {
  form: [
    ['user', 'ada'],
    ['remember', '1'],
  ],
});

// Strings, bytes, Blob
await client.post('raw', { body: 'plain text' });
await client.post('raw', { body: new Uint8Array([1, 2, 3]) });
await client.post('upload', { body: new Blob([fileBytes], { type: 'image/png' }) });

// Multipart
const form = new FormData();
form.append('title', 'Report');
form.append('file', new Blob([pdfBytes], { type: 'application/pdf' }), 'report.pdf');
await client.post('documents', { body: form });
```

Strings, bytes, JSON, forms, Blob and FormData can be replayed when a redirect keeps
the body. Remove the automatic content type with `headers: { 'content-type': null }`.

## Streaming

Upload from an async iterable or a web `ReadableStream`. The producer is pulled on
demand, so memory stays bounded:

```ts
import { createReadStream } from 'node:fs';

await client.put('backups/db.dump', {
  body: createReadStream('./db.dump'), // AsyncIterable<Uint8Array>
  headers: { 'content-type': 'application/octet-stream' },
});

async function* lines() {
  for (let i = 0; i < 1000; i++) yield new TextEncoder().encode(`line ${i}\n`);
}
await client.post('ingest', { body: lines() });
```

Do not mutate a chunk after yielding it. A streamed (one-shot) body cannot be replayed
on a redirect that keeps the body; that fails with `ERR_BODY_NOT_REPLAYABLE`.

Download incrementally:

```ts
import { createWriteStream } from 'node:fs';
import { Writable } from 'node:stream';

await using res = await client.get('https://example.com/video.mp4');
await res.body.toWebStream().pipeTo(Writable.toWeb(createWriteStream('./video.mp4')));
```

```ts
await using res = await client.get('events.ndjson');
let total = 0;
for await (const chunk of res.body) total += chunk.byteLength;
```

## Timeouts and cancellation

Timeouts are set per client and overridden per request. Values are milliseconds.

| Timeout | Default | Bounds |
| --- | ---: | --- |
| `connectMs` (client) | 10 000 | TCP connect and TLS handshake |
| `timeouts.queueMs` | 10 000 | waiting for an admission slot |
| `timeouts.headersMs` | 30 000 | until response headers arrive |
| `timeouts.uploadIdleMs` | 30 000 | between upload chunks |
| `timeouts.bodyIdleMs` | 30 000 | between response body chunks |
| `timeouts.consumerIdleMs` | 60 000 | your code not reading an open body (`null` disables) |
| `timeouts.totalMs` | `null` | the whole operation, including the body |

`headersMs` starts when the request is dispatched, so it includes connecting; `connectMs`
separately bounds every TCP and TLS connect.

```ts
const client = createClient({ connectMs: 5_000, timeouts: { headersMs: 10_000 } });
await client.get('slow', { timeouts: { totalMs: 2_000 } });
```

Any `AbortSignal` cancels a request at any stage, including while the body is read:

```ts
const controller = new AbortController();
setTimeout(() => controller.abort(), 1_000);
await client.get('stream', { signal: controller.signal });

await client.get('report', { signal: AbortSignal.timeout(5_000) });
```

## Redirects

```ts
createClient({ redirect: 'follow', maxRedirects: 5 }); // default: follow, 10 hops
await client.get('old-url', { redirect: 'manual' }); // returns the 3xx response
await client.get('old-url', { redirect: 'error' }); // rejects on a redirect

const res = await client.get('http://example.com/');
for (const hop of res.redirects)
  console.log(hop.status, hop.fromUrl, '→', hop.toUrl, hop.methodBefore, hop.methodAfter);
```

- HTTPS → HTTP downgrades are refused unless `allowInsecureRedirects: true`.
- A cross-origin hop removes `authorization`, an explicit `cookie`, `referer` and any
  names in `sensitiveHeaders` for the rest of the chain.
- 301/302 after POST and 303 switch to GET and drop the body, as browsers do.
- Raw non-UTF-8 bytes in a redirect path or query retain their original octets.
  For example, a single byte `E9` becomes `%E9`. Valid UTF-8 `é` becomes
  `%C3%A9`. Existing percent escapes stay intact.

## Cookies

Each client has an isolated, in-memory RFC 6265bis cookie jar with public-suffix rules.
Disable it with `cookies: false`.

```ts
const client = createClient();
await client.post('https://example.com/login', { form: [['user', 'ada']] });
await client.get('https://example.com/account'); // sends the session cookie

await client.cookies.setCookie('theme=dark; Path=/; Secure', 'https://example.com');
const cookies = await client.cookies.getCookies('https://example.com/');

// Persist and restore the entire jar (e.g. in SQLite) across clients:
const snapshot = await client.cookies.exportAll();
await otherClient.cookies.importCookies(snapshot);

await client.cookies.clear();
```

`exportAll()` returns every non-expired `CookieRecord` across all domains in creation
order. `importCookies(records)` validates every record atomically (skipping already-expired
records) before inserting them. Automatic jar cookies are placed in Chrome's wire position
(after `accept-language` and before `priority` on HTTP/2 and HTTP/3, and in `Cookie`'s
canonical slot on HTTP/1). An explicit `cookie` request header overrides jar values for
that request.

JSON snapshots preserve the original name and value bytes. A cookie received
with non-UTF-8 bytes carries `encoding: 'latin1'`. Keep that optional field
when saving the snapshot. Older records without the field use UTF-8. An expired
import leaves a newer cookie intact. A live `Set-Cookie` with `Max-Age=0` still
deletes its matching cookie. Names cannot contain `=` or `;`. Values may contain
`=` but cannot contain `;`. Invalid input rejects the whole import.

**Compatibility change.** Cookie names starting with `__Http-` now require
`Secure` and `HttpOnly`. `__Host-Http-` also requires `Path=/` and no nonempty
`Domain`. Prefix checks ignore ASCII case. A rejected response cookie is
discarded, while an invalid manual write or import raises `ERR_INVALID_COOKIE`.

## Attempt limits

Both limits apply to one operation, including all redirect hops and HTTP/3
fallback. Set either on the client or override it on a request. Each accepts
integers from 0 to 2,147,483,647. Omitting a limit preserves the ordinary
address, timeout and delivery rules.

```ts
const client = createClient({ maxConnectAttempts: 3, maxExtraHttpAttempts: 0 });
const response = await client.get('https://example.com/', { diagnostics: true });
await response.bytes();
// Allow a pooled connection only.
const next = await client.get('https://example.com/', { maxConnectAttempts: 0 });
await next.bytes();
await client.close();
```

- `maxConnectAttempts` counts each new TCP or QUIC address attempt, including
  parallel candidates and failed connections. Reusing a connection is free.
  A shared connection attempt is charged to the initiating operation. This is
  independent of `maxConnections`, which limits simultaneous pool use.
- `maxExtraHttpAttempts: 0` prevents another HTTP submission on the same hop.
  Switching to TCP before the first HTTP submission is still allowed. Each
  followed redirect gets its own first submission. Raising this limit never
  authorizes an unsafe replay or causes more retries than the normal policy.
- A budget that blocks progress yields `ERR_ATTEMPT_LIMIT` with phase `connect`
  or `headers`. A previous submission may already have reached the server.
  The delivery policy still returns `ERR_DELIVERY_UNKNOWN` on an ambiguous
  non-idempotent write. Inspect the result before trying again.

## Request diagnostics

Set `diagnostics: true` on the client or a request. A request can override the
client with `false`. Collection is off by default.

```ts
import { createClient, isOmreqError } from 'omreq';

await using client = createClient({ diagnostics: true });
try {
  const response = await client.get('https://example.com/');
  console.log(response.diagnostics);
  await response.bytes();
} catch (error) {
  if (isOmreqError(error)) console.log(error.diagnostics);
  throw error;
}
```

The frozen `RequestDiagnostics` snapshot covers one native operation, including
redirects. It contains no URL, IP address, headers, cookies, body or error text.
Only the snapshot has that guarantee. Treat the response, error and its cause
as private. Failures before native execution, such as invalid options or a
pre-aborted signal, can have no snapshot.

| Field | Meaning |
| --- | --- |
| `connectionAttempts` | `tcpAttempts + quicAttempts`. Each address tried counts, even when attempts overlap or another connection wins the pool race. |
| `httpAttempts`, `protocols` | Local submissions in order (`http1`, `http2`, `http3`), counted at header serialization or the first HTTP/3 HEADERS write. A submission does not prove the server received or processed the request. |
| `redirects`, `extraHttpAttempts` | Redirects followed and repeat submissions on the same hop. A new redirect hop has its own first submission. |
| `fallbackReasons` | Ordered reasons for taking TCP when HTTP/3 was considered. Local pressure (`h3-capacity`), exhausted dial budget (`h3-connect-limit`), connection failure (`h3-connect-failed`), temporary backoff (`h3-backoff`), no stream (`h3-not-sent`), explicit rejection (`h3-rejected`) or replay of an idempotent request (`h3-idempotent`). |
| `timings.queueMs` | Time spent waiting for native operation admission, summed across hops. |
| `timings.tcpConnectMs`, `timings.quicConnectMs` | Sums for successful new handshakes. TCP stops before TLS. QUIC includes HTTP/3 setup. Missing when no matching handshake completed, including ordinary reuse. |
| `timings.firstSendMs`, `timings.headersMs` | Elapsed time from native open to first submission and final response headers. Absent until the event occurs. |
| `timings.elapsedMs` | Native open to response handoff or failure. Includes inline reads. Later streamed reads and decoding retain the same snapshot. |

Timings are in milliseconds. Overlapping work and elapsed milestones cannot
be added together. A shared handshake belongs to its initiating operation.

## Errors

Network, protocol, limit and usage failures reject with an `OmreqError`:

```ts
import { isOmreqError } from 'omreq';

try {
  await client.get('https://unreachable.invalid/');
} catch (error) {
  if (isOmreqError(error)) console.log(error.code, error.phase, error.message);
  else throw error;
}
```

`phase` is one of `configuration`, `native-load`, `initialization`, `queue`,
`connect`, `proxy`, `tls`, `upload`, `headers`, `body`, `decode`, `schema`,
`shutdown`. Common codes:

| Code | Meaning |
| --- | --- |
| `ERR_TIMEOUT` | a timeout fired (`phase` says which stage) |
| `ERR_ABORTED` | the request's `AbortSignal` fired |
| `ERR_DNS`, `ERR_CONNECT`, `ERR_TLS` | name resolution, TCP or TLS failure |
| `ERR_PROXY` | proxy connection, tunnel or authentication failure |
| `ERR_HTTP_PROTOCOL` | malformed or reset HTTP exchange |
| `ERR_DELIVERY_UNKNOWN` | HTTP/3 lost the connection after a non-idempotent request may have reached the server. Check the outcome before retrying. |
| `ERR_ATTEMPT_LIMIT` | A new connection attempt or repeat HTTP submission would exceed an explicit [attempt limit](#attempt-limits). |
| `ERR_QUEUE_FULL` | `maxQueuedOperations` reached |
| `ERR_RESOURCE_LIMIT` | a byte or header limit was exceeded |
| `ERR_REDIRECT_LIMIT`, `ERR_REDIRECT_DISALLOWED` | redirect policy |
| `ERR_BODY_USED`, `ERR_BODY_DISPOSED` | the body already has an owner |
| `ERR_BODY_NOT_REPLAYABLE` | a one-shot upload cannot follow a redirect |
| `ERR_UPLOAD_SOURCE` | upload stream failed or produced invalid chunks |
| `ERR_DECODE` | corrupt compressed body or text decoding failure |
| `ERR_JSON_PARSE`, `ERR_SCHEMA_VALIDATION` | `json()` / `json(schema)` failed (`cause` holds schema `issues`) |
| `ERR_INVALID_COOKIE` | malformed or oversized `Set-Cookie` input |
| `ERR_PROFILE_INVALID`, `ERR_PROFILE_UNSUPPORTED`, `ERR_PROFILE_UNKNOWN` | profile validation, engine capability or lookup failure |
| `ERR_CLIENT_CLOSED` | the client was closed |
| `ERR_INVALID_ARGUMENT` | a bad option or input |

## Proxies

```ts
// One proxy for everything; credentials may be embedded (percent-encode special characters)
createClient({ proxy: 'http://user:pass@proxy.example.com:8080' });

// SOCKS: socks5h and socks4a resolve the target name at the proxy
createClient({ proxy: 'socks5h://127.0.0.1:1080' });

// Per target scheme, with direct connections for some hosts
createClient({
  proxy: {
    http: 'http://proxy-a:3128',
    https: 'http://proxy-b:3128',
    noProxy: ['localhost', '.internal.example', '10.0.0.0/8'],
  },
});

// HTTP_PROXY, HTTPS_PROXY, ALL_PROXY and NO_PROXY (or lowercase), read once
createClient({ proxy: 'env' });
```

| Proxy URL scheme | Behavior |
| --- | --- |
| `http://` | plain HTTP is forwarded; HTTPS goes through a CONNECT tunnel |
| `https://` | the same, with TLS to the proxy |
| `socks5://`, `socks4://` | target name resolved locally |
| `socks5h://`, `socks4a://` | target name resolved by the proxy |

`noProxy` entries are host names (matching subdomains), IP addresses or CIDR ranges;
`'*'` disables the proxy. Without a `proxy` option the client always connects directly and
ignores proxy environment variables. HTTPS targets are tunnelled, so the TLS fingerprint
and certificate verification stay end-to-end. Proxy failures reject with `ERR_PROXY`
(phase `proxy`); when the proxy rejects or requires credentials (a CONNECT `407` or a SOCKS5
authentication failure) the message starts with `Proxy authentication failed`. Failing
to resolve the proxy's own host name, or a timeout reaching it, reports `ERR_DNS` or
`ERR_TIMEOUT` instead, the same for HTTP and SOCKS proxies.

## DNS overrides

Concurrent system address lookups for the same name share work within one
client. TCP and QUIC apply their own ports to the shared result. The client
keeps no additional address cache. DNS HTTPS service records have separate
in-flight lookups and retain their existing per-client expiry policy.
Cancelling one waiter leaves the others running. Separate clients, including
clients with different pins, never share pending work.

`resolve` pins host names to addresses, like curl's `--resolve`. The port, `Host` header
and TLS server name still come from the URL. Each pin accepts 1–32 addresses.
HTTP/3 tries them in order and shares one connection deadline across address
resolution and all attempts. For unpinned hosts it considers up to 32 DNS results.
Strict HTTP/3 stops dialing when the request is cancelled. An automatic discovery
handshake already in progress can finish for other callers.

```ts
const client = createClient({
  resolve: {
    'api.example.com': '203.0.113.10',
    'cdn.example.com': ['2001:db8::1', '203.0.113.11'],
  },
});
```

## HTTP/3

Chrome profiles also describe Chrome's HTTP/3 connection: the QUIC Initial packets, transport
parameters, HTTP/3 SETTINGS and QPACK header encoding. As in Chrome, a client switches to
HTTP/3 when the server offers it:

- after a response carries `Alt-Svc: h3=":443"`, later requests to that origin use QUIC;
- before the first request to a host on port 443, a DNS HTTPS record (RFC 9460) that lists
  `h3` is enough. System name servers are read from `/etc/resolv.conf` on macOS/Linux and
  from active adapters via `GetAdaptersAddresses` on Windows.

```ts
const res = await client.get('https://www.example.com/');
console.log(res.httpVersion); // '3' when the origin offers HTTP/3, else '2' or '1.1'
console.log(client.getStats().http3Connections);
```

**Compatibility change in 0.4.0.** A connection loss before response headers no
longer implies the server rejected the request. For example, the server may have
created an order even though the connection closed before it could reply.

| HTTP/3 outcome | Automatic mode |
| --- | --- |
| QUIC handshake fails or exceeds the smaller of `connectMs` and 3 seconds | Use TCP before sending the request body. |
| The peer explicitly refuses processing with `H3_REQUEST_REJECTED` | Allow TCP fallback for a replayable request, including `POST`. |
| Connection lost after dispatch, before any response data | Allow fallback for an idempotent method with a replayable body. For `POST`, `PATCH` or an unknown method, reject with `ERR_DELIVERY_UNKNOWN`. |
| Response started, deadline expired, operation cancelled or client closed | Stop without another submission. |

Bytes, strings, Blob and FormData can be rebuilt. An async iterable or stream is
never restarted after dispatch. An `Idempotency-Key` header alone does not change
the policy. After `ERR_DELIVERY_UNKNOWN` check the operation's result with the
server. The error does not establish whether it ran. TCP fallback shares the
original headers and total deadlines. Failed QUIC establishment and a replay
over TCP put the origin on TCP for five minutes.

HTTP/3 needs direct UDP, so a client with a `proxy` always uses TCP. `http3: false`
turns it off:

```ts
createClient({ http3: false }); // TCP only: HTTP/2 or HTTP/1.1 via ALPN
```

To require HTTP/3 for every HTTPS request, with no TCP fallback, set the profile's
`httpVersion` to `'3'`. A failed handshake then rejects the request; plain `http://` URLs and
proxies are rejected.

```ts
import { createClient, defineProfile, getProfile } from 'omreq';

const base = structuredClone(getProfile('chrome'));
const h3 = createClient({
  profile: defineProfile({
    ...base,
    id: 'local/chrome-h3',
    transport: { ...base.transport, httpVersion: '3' },
  }),
});
```

## Limits and statistics

All limits are enforced natively and can be tuned per client:

```ts
const client = createClient({
  maxActiveOperations: 64, // in-flight requests
  maxQueuedOperations: 256, // waiting for a slot
  maxActivePerOrigin: 32,
  maxConnections: 256, // independent limits for TCP and HTTP/3
  maxConnectionsPerOrigin: 32,
  maxBufferedResponseBytes: 64 * 1024 * 1024, // one full read
  maxAggregateBufferedResponseBytes: 128 * 1024 * 1024, // all full reads together
});

await client.get('huge', { maxResponseBytes: 100 * 1024 * 1024 }); // bounds streaming too
```

Admission is fair across origins (round-robin) and FIFO within one origin.

`maxConnections` caps TCP sockets and, separately, HTTP/3 UDP sockets per client.
For example, a limit of `1` allows one TCP socket and one QUIC socket at the
same time. `maxConnectionsPerOrigin` applies to TCP. HTTP/3 multiplexes requests
to the same origin and endpoint. Active requests, including unread response
bodies, keep their slot until completion or disposal. Close or consume a response
before waiting on another origin when using a small limit in strict HTTP/3 mode.

When all HTTP/3 slots are busy, automatic mode may select TCP before sending
the request. This does not mark the origin as broken. Strict `httpVersion: '3'`
waits for capacity within the request deadlines and honors cancellation.
Idle eviction never interrupts a reservation. A draining QUIC endpoint still
counts toward the socket limit even after it stops accepting requests.

```ts
const stats = client.getStats();
console.log(stats.activeOperations, stats.queuedOperations, stats.connections);
console.log(stats.http3Connections); // open QUIC connections
console.log(stats.origins); // per-origin active and waiting counts
console.log(client.getInfo()); // profile, engine build, state
```

## Connection lifecycle

Pooled TCP connections expire after 30 seconds of idleness by default. Configure the pool
idle timeout or opt into HTTP/2 PING keep-alive frames on the client:

```ts
const client = createClient({
  idleConnectionTimeoutMs: 15_000, // or null to disable idle expiration
  http2KeepAliveIntervalMs: 30_000, // disabled by default to preserve Chrome wire traffic
  http2KeepAliveTimeoutMs: 10_000,
  http2KeepAliveWhileIdle: true,
});

// Close all idle pooled TCP and HTTP/3 connections without affecting in-flight requests
// or closing the client (for example after rotating an upstream proxy session):
await client.evictIdleConnections();
```

`http2KeepAliveIntervalMs` is disabled by default so idle connections do not emit periodic
HTTP/2 PING frames that differ from Chrome's wire behavior.

## TLS and certificates

Certificates and hostnames are always verified. Trust an extra CA (for example a
private or test CA) with `ca`, a PEM string:

```ts
import { readFileSync } from 'node:fs';

const client = createClient({ ca: readFileSync('./internal-ca.pem', 'utf8') });
```

`trustStore: 'bundled'` (default) uses the bundled Mozilla roots; `'chromium'` uses the
Chromium root store. Chrome profiles also name Chrome's root store anchors in the TLS
handshake (Trust Anchor IDs), and servers may answer with a chain that ends at one of them,
so those named Chromium roots are trusted as well.

## Profiles

A profile describes how the client looks on the wire: TLS versions, cipher suites,
groups and extensions, HTTP/2 settings and pseudo-header order, HTTP/1 header casing and
default headers. Pick a bundled one by name:

```ts
createClient(); // 'chrome': the newest bundled Chrome (Chrome 159 on Windows)
createClient({ profile: 'chrome-win' }); // newest Windows Chrome ('chrome159-win')
createClient({ profile: 'chrome-macos' }); // newest macOS Chrome ('chrome158')
createClient({ profile: 'chrome159-win' }); // an exact version and platform
createClient({ profile: 'neutral' }); // no browser emulation
```

The Chrome profiles send Chrome's navigation headers. For API traffic, override the
ones that should differ:

```ts
const api = createClient({
  headers: { accept: 'application/json', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' },
});
```

Or define your own — see [profiles.md](profiles.md):

```ts
import { createClient, defineProfile } from 'omreq';

const profile = defineProfile({
  schemaVersion: 1,
  id: 'local/my-client',
  revision: 1,
  target: { family: 'custom', platform: 'generic' },
  defaults: 'omreq-transport-v1',
  requires: [],
  transport: { httpVersion: 'auto', tls: { minVersion: '1.2', maxVersion: '1.3' } },
  headers: [['user-agent', 'MyClient/1']],
});

const client = createClient({ profile });
```

## Bun standalone executables and worker threads

**`bun build --compile` (including `--aot`).** The native loader uses platform-branched
static `require()` calls so `bun build --compile` and `bun build --compile --aot` embed
the installed `@omreq/<platform>` addon automatically without failing on uninstalled
optional packages for other operating systems:

```bash
bun build --compile --aot --outfile=app ./src/index.ts
```

For cross-compilation (`--target=bun-linux-x64`, `--target=bun-darwin-arm64`,
`--target=bun-windows-x64`) or explicit native addon paths, use the official
`omreq/bun-plugin` subpath:

```ts
import { omreqBunPlugin } from 'omreq/bun-plugin';

await Bun.build({
  entrypoints: ['./src/index.ts'],
  compile: { target: 'bun-windows-x64', outfile: './app.exe' },
  plugins: [omreqBunPlugin({ target: 'win32-x64', nativePath: './omreq.node' })],
});
```

**`worker_threads`.** `createClient()` works in both Node.js and Bun `worker_threads`; each
worker thread owns its own clients and shares the native completion runtime safely.
