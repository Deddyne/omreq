# Loopback measurements

Build the checked-out client with `pnpm build` and run `pnpm check:tools`.
Use the same machine and runtime for both sides of a comparison. Avoid running
other tests during a measurement.

```sh
pnpm bench:local --quick
pnpm bench:local
pnpm bench:phases
```

The quick pass checks the setup. The full run reports JSON on standard output
and progress on standard error. Use `node scripts/compare/run.mjs` for Node or
`bun scripts/compare/run.mjs` for Bun. The origin runs in a separate Node process
in either case. All connections use loopback. HTTP/2 requires TLS and a matching
test certificate signed by a temporary local CA. Only the client process is
given that CA. The harness never installs system certificates.

For a manual CI run, enable `measure_loopback` to save the two Node reports
as `loopback-<target>` on each build runner, including macOS arm64. The job
uses omreq alone with the default sample counts. It leaves other workflow
runs unchanged. Hosted runner performance varies between runs, so use the
results to check the harness and compare controlled measurements locally.

## Controls

| Environment variable | Default | Meaning |
|---|---:|---|
| `SAMPLES` | 5 | Timed rounds per case |
| `DURATION_MS` | 1200 | Minimum duration of each round |
| `WARM_MS` | 300 | Warm-up before timed rounds |
| `CONCURRENCY` | 20 | Requests in flight per client |
| `PHASE_SAMPLES` | 500 | Sequential phase samples after 50 warm-ups |
| `OUT` | stdout | Destination JSON file, in an existing directory |
| `WREQ_JS_PATH` | unset | Installed `wreq-js` package directory |
| `LKREQUEST_JS_PATH` | unset | Installed `lkrequest-js` package directory |

The default run needs no other HTTP clients. For a three-client comparison,
install the desired versions outside the repository and set the two package
paths. For example, in PowerShell with an existing scratch directory:

```powershell
npm install --prefix $scratch --no-save wreq-js@3.3.0 lkrequest-js@0.1.1
$env:WREQ_JS_PATH = Join-Path $scratch 'node_modules/wreq-js'
$env:LKREQUEST_JS_PATH = Join-Path $scratch 'node_modules/lkrequest-js'
$env:OUT = Join-Path $scratch 'results.json'
pnpm bench:local
```

## Reading a report

Each case performs a warm GET of 2 bytes or 4096 bytes over HTTP/1.1 or
TLS HTTP/2. Default mode uses each library's configured profile defaults.
The lkrequest adapter uses `chrome_159`. Equal mode sends identical application
headers, including identity encoding. Connection and priority fields are
protocol-specific. This controls header values without requiring identical
HPACK, ordering or TLS. The server checks the protocol, total requests and
controlled header count and values. The client checks status, body size and
the first and last bytes. Any failed check stops that run. The client order
rotates between rounds.

`rps` summarizes round throughput. `perRunP95Ms` summarizes each round's
95th-percentile request latency through body consumption. See `runs` for
per-round distributions. Medians average the two middle samples for even
counts and p95 uses nearest rank. `processRssMiB` summarizes sampled process
RSS high points (100 ms sampling plus endpoints). The clients share a process,
so treat RSS as a process observation. Use single-client runs to investigate
memory changes. Compare repeated runs on the same machine before drawing
conclusions. The older `wreq-js.mjs`, `extra.mjs` and `churn.mjs` scripts cover
additional historical scenarios with different measurement methods.

`pnpm bench:phases` instruments only its own warmed omreq client and issues
one request at a time. All measurements are in microseconds. `prepare` covers
JavaScript through serialization, `submit` the synchronous native call, `wait`
the interval until its promise settles (including transport, server work
and scheduling), `response` the return to the caller, and `read` the complete
`bytes()` call. The additional 128 KiB case exercises native body reads beyond
the inline threshold. Instrumentation has a cost, so compare these numbers
only within the serial probe.
