import {
  type CookieRecord,
  createClient,
  type ErrorPhase,
  type HeadersMode,
  type HttpVersion,
  type RequestDiagnostics,
  type StandardSchemaV1,
} from '../packages/omreq/dist/index.js';
import {
  type NativeTarget,
  type OmreqBunPlugin,
  omreqBunPlugin,
} from '../packages/omreq/dist/bun-plugin.js';
const schema: StandardSchemaV1<unknown, { id: number }> = {
  '~standard': {
    version: 1,
    vendor: 'type-test',
    validate: () => ({ value: { id: 1 } }),
  },
};
async function checkPublicTypes() {
  const client = createClient();
  const observed = createClient({ diagnostics: true });
  createClient({ maxConnectAttempts: 1, maxExtraHttpAttempts: 0 });
  await client.get('https://example.invalid', { maxConnectAttempts: 0 });
  // @ts-expect-error Attempt limits are numeric.
  createClient({ maxExtraHttpAttempts: '0' });
  const info: RequestDiagnostics | undefined = (await observed.get('https://example.invalid', { diagnostics: false })).diagnostics;
  // @ts-expect-error Diagnostics are immutable.
  if (info) info.protocols.push('http1');
  // @ts-expect-error Timing snapshots are immutable.
  if (info) info.timings.queueMs = 0;
  // @ts-expect-error Diagnostics must be a boolean.
  createClient({ diagnostics: 'verbose' });
  const limits = client.getStats();
  const active: number = limits.activeOperations;
  const connections: number | null = limits.connections;
  void active; void connections;
  // @ts-expect-error Stats snapshots are immutable.
  limits.origins.push({});
  createClient({ maxActivePerOrigin: 4, maxAggregateBufferedResponseBytes: 1024 });
  createClient({ cookies: false });
  await client.post('https://example.invalid', { body: new FormData() });
  await client.post('https://example.invalid', { body: new Blob(['streamed']) });
  await client.cookies.setCookie('name=value; Secure', 'https://example.invalid');
  const records = await client.cookies.getCookies(new URL('https://example.invalid'));
  const expiry: number | null | undefined = records[0]?.expiresAt;
  void expiry;
  // @ts-expect-error Cookie snapshots are immutable.
  records.push({});
  // @ts-expect-error Cookie records are immutable.
  if (records[0]) records[0].value = 'changed';
  const response = await client.get('https://example.invalid');
  const transformed: { id: number } = await response.json(schema);
  void transformed;
  const exactOptionalSchema: {
    readonly '~standard': {
      readonly version: 1;
      readonly vendor: string;
      readonly validate: (v: unknown) => { readonly value: { ok: boolean } };
      readonly types?: { readonly input: unknown; readonly output: { ok: boolean } } | undefined;
    };
  } = {
    '~standard': { version: 1, vendor: 'zod-like', validate: () => ({ value: { ok: true } }) },
  };
  const exactResult: { ok: boolean } = await response.json(exactOptionalSchema);
  void exactResult;
  const noTypesSchema = {
    '~standard': { version: 1 as const, vendor: 'minimal', validate: (v: unknown) => ({ value: v }) },
  };
  const noTypesResult = await response.json(noTypesSchema);
  // Output falls back to unknown (not never) when `types` is omitted.
  const isNotNever: unknown = noTypesResult;
  void isNotNever;
  // @ts-expect-error Output without `types` is unknown, not assignable to number.
  const wrongNoTypes: number = noTypesResult;
  void wrongNoTypes;
  const phase: ErrorPhase = 'headers';
  void phase;
  const redirected = await client.get('https://example.invalid', {
    redirect: 'manual',
    sensitiveHeaders: ['x-api-key'] as const,
    maxRedirects: 3,
  });
  const previousMethod: string | undefined = redirected.redirects[0]?.methodBefore;
  void previousMethod;
  // @ts-expect-error Redirect history is immutable.
  redirected.redirects.push({});
  // @ts-expect-error Individual history records are immutable.
  if (redirected.redirects[0]) redirected.redirects[0].status = 200;
  // @ts-expect-error Redirect policy is a finite set.
  createClient({ redirect: 'automatic' });
  // @ts-expect-error Unvalidated JSON remains unknown.
  const invalid: { id: number } = await response.json();
  void invalid;
  // @ts-expect-error Convenience methods own their method.
  await client.get('https://example.invalid', { method: 'POST' });
  await client.get('https://example.invalid', { headers: new Headers({ authorization: 'x' }) });
  await client.get('https://example.invalid', { headers: new Map([['x-id', ['1', '2']]]) });
  createClient({ headers: new Map([['x-remove', null]]) });
  createClient({ decompress: false });
  await client.get('https://example.invalid', { decompress: true });
  const wasDecoded: boolean = response.decoded;
  const setCookies: readonly string[] = response.headers.getSetCookie();
  void wasDecoded; void setCookies;
  // @ts-expect-error decompress is a boolean.
  createClient({ decompress: 'gzip' });
  const version: HttpVersion = response.httpVersion;
  void version;
  const http3: typeof response.httpVersion = '3';
  void http3;
  // @ts-expect-error HTTP/1.2 does not exist.
  const unsupported: typeof response.httpVersion = '1.2';
  void unsupported;

  // headersMode, profiles, cookie export/import, idle lifecycle, bun-plugin
  const mode: HeadersMode = 'replace';
  const configured = createClient({
    profile: 'chrome159-win',
    headersMode: mode,
    headers: [['user-agent', 'Custom/1']],
    decompress: true,
    idleConnectionTimeoutMs: null,
    http2KeepAliveIntervalMs: 15_000,
    http2KeepAliveTimeoutMs: 5_000,
    http2KeepAliveWhileIdle: true,
  });
  createClient({ profile: 'chrome-win' });
  createClient({ profile: 'chrome-macos' });
  await configured.post('https://example.invalid', {
    headersMode: 'replace',
    headers: [
      ['accept', '*/*'],
      ['accept-encoding', 'gzip, deflate, br, zstd'],
    ],
    decompress: true,
  });
  const exported: readonly CookieRecord[] = await configured.cookies.exportAll();
  const encoding: 'latin1' | undefined = exported[0]?.encoding;
  void encoding;
  await configured.cookies.importCookies(exported);
  await configured.evictIdleConnections();
  // @ts-expect-error headersMode must be 'merge' or 'replace'.
  createClient({ headersMode: 'override' });
  // @ts-expect-error http2KeepAliveWhileIdle is a boolean.
  createClient({ http2KeepAliveWhileIdle: 1 });
  const target: NativeTarget = 'win32-x64';
  const plugin: OmreqBunPlugin = omreqBunPlugin({ target, nativePath: './omreq.node' });
  void plugin;
}
void checkPublicTypes;
