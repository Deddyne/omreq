# Local transport experiments

Run `pnpm build` and `pnpm check:tools` first. These scripts are workspace
experiments. None are exported by the npm package. Neither command changes a
bundled profile or the Chrome reference captures.

## Fetch and redirects

`pnpm lab:fetch` runs the same 60 cases on Node and Bun. Each run launches
a disposable instance of the installed Chrome, starts a local TLS HTTP/2
server and uses the server's ephemeral certificate for this run. The server
records method, test body bytes, request body headers, connection, protocol
and the presence of the expected page origin and referrer. The reports are
`artifacts/experiments/redirects-{node,bun}.json`.

The cases are independent implementations of selected assertions from
[Web Platform Tests at 9d0d0984](https://github.com/web-platform-tests/wpt/tree/9d0d0984abf180c02278efbafcf68a5be0b24a98/fetch/api/redirect).
They run offline with fixed synthetic payloads. They do not run the upstream
testharness or establish browser conformance.

| Source | Cases | Checks |
| --- | ---: | --- |
| [redirect-method](https://github.com/web-platform-tests/wpt/blob/9d0d0984abf180c02278efbafcf68a5be0b24a98/fetch/api/redirect/redirect-method.any.js) | 14 | GET, HEAD, POST with a string or Blob, and a custom method. Check body and header handling when the method changes. |
| [redirect-mode](https://github.com/web-platform-tests/wpt/blob/9d0d0984abf180c02278efbafcf68a5be0b24a98/fetch/api/redirect/redirect-mode.any.js) | 15 | Same-origin follow, manual and error across five redirect statuses. |
| [redirect-count](https://github.com/web-platform-tests/wpt/blob/9d0d0984abf180c02278efbafcf68a5be0b24a98/fetch/api/redirect/redirect-count.any.js) | 10 | Chains of 20 and 21 redirects. |
| [redirect-empty-location](https://github.com/web-platform-tests/wpt/blob/9d0d0984abf180c02278efbafcf68a5be0b24a98/fetch/api/redirect/redirect-empty-location.any.js) | 11 | Empty Location with follow and error, plus manual 302. |
| [redirect-location](https://github.com/web-platform-tests/wpt/blob/9d0d0984abf180c02278efbafcf68a5be0b24a98/fetch/api/redirect/redirect-location.any.js) | 10 | Malformed URL and data URL with follow. |

`direct` compares omreq with the real browser. It checks submissions, methods,
test payload, body headers, returned status, redirect metadata and result
text. The report retains exact error codes and treats an expected redirect
rejection as equivalent to a Fetch TypeError. `adapter` also checks Origin and
Referer against the explicit page. Connection IDs describe each run and
are never required to match across clients.

The low-level API exposes manual 3xx responses and caps redirects at 10.
The [Fetch redirect algorithm](https://fetch.spec.whatwg.org/#http-redirect-fetch)
uses a different cap. Both differences remain visible. `chromeVsWpt` and
`adapterVsWpt` independently evaluate the listed expectations. On Chrome
159.0.8154.113 for Windows, follow and error exposed the 3xx response for an
empty Location. The selected WPT cases expect a rejection. The adapter follows
the measured Chrome result in that case. A missing capture always fails the run.

`createPageFetch({pageURL, ca})` accepts a single HTTP(S) loopback origin
(`127.0.0.1` or `[::1]`). Every redirect is checked before sending. The helper
uses a separate cookie-free client for `credentials: 'omit'`. With a Request
object on Bun, supply `credentials` and `referrerPolicy` explicitly. Bun 1.5
lost those settings in the controlled constructor test. Bodies are buffered
up to 1 MiB. The experiment has no cross-origin support, CORS engine, browser
storage, service workers, HTTP cache or streaming upload contract. Response
metadata is a JavaScript projection for the selected cases.

## Diagnostics channel

The [Node diagnostics channel](https://nodejs.org/api/diagnostics_channel.html)
wrapper publishes one `omreq:request` record per observed native response or
failure when subscribed. A manual redirect chain has one record per hop.
The record contains an outcome and numeric or enumerated diagnostics. There
is no request URL, raw error, token, header, body or callback argument.
Unsubscribe after use. Subscriber callbacks run synchronously and must not throw.

```js
import { observedRequest, requestChannel } from './scripts/experiments/diagnostics.mjs';

const record = ({ outcome, diagnostics }) => console.log(outcome, diagnostics.httpAttempts);
requestChannel.subscribe(record);
try {
  const response = await observedRequest(client, localUrl);
  await response.bytes();
} finally {
  requestChannel.unsubscribe(record);
}
```

## Connection setup

`pnpm lab:handshakes` launches isolated TCP/TLS and QUIC servers, then runs
a test-only Rust harness. It records five runs per schedule with simultaneous
starts, a 50 ms head start for QUIC, and a 50 ms head start for TCP. The first
ready connection wins and the other future is cancelled. TCP stops at TLS
with h2 negotiated. QUIC includes the client's HTTP/3 control stream setup.
The TCP probe uses the test connector. These are different readiness points
and loopback timings cannot predict internet performance.

Neither branch owns a request body. The servers assert zero TCP application
bytes and zero HTTP/3 request stream events. HTTP/3 control frames are
expected. The report is `artifacts/experiments/handshakes.json`. Production
requests still use the sequential fallback policy.
