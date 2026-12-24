// A same-origin laboratory adapter for loopback Fetch comparisons. It is
// intentionally outside the npm entry point. See README.md for the scope.
import { createClient } from '../../packages/omreq/dist/index.mjs';
import { observedRequest } from './diagnostics.mjs';

const redirectCodes = new Set([301, 302, 303, 307, 308]);
const bodyFields = ['content-encoding', 'content-language', 'content-location', 'content-type'];
const managed = [
  'host',
  'cookie',
  'cookie2',
  'origin',
  'referer',
  'connection',
  'proxy-authorization',
  'content-length',
  'transfer-encoding',
  'upgrade',
];
const maxBytes = 1024 * 1024;

function local(url, origin) {
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    !['127.0.0.1', '[::1]'].includes(url.hostname) ||
    (origin && url.origin !== origin) ||
    url.username ||
    url.password
  )
    throw new TypeError('The page experiment requires one loopback origin');
  url.hash = '';
  return url;
}

async function snapshot(request) {
  if (!request.body) return undefined;
  const reader = request.body.getReader();
  const parts = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) {
        await reader.cancel();
        throw new RangeError('Request exceeds the 1 MiB experiment limit');
      }
      parts.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(parts, length);
}

function decorate(response, url, type, redirected) {
  const clone = response.clone.bind(response);
  Object.defineProperties(response, {
    url: { value: url },
    type: { value: type },
    redirected: { value: redirected },
    clone: { value: () => decorate(clone(), url, type, redirected) },
  });
  return response;
}

export function createPageFetch({ pageURL, ca } = {}) {
  if (!pageURL) throw new TypeError('An explicit pageURL is required');
  const page = local(new URL(pageURL));
  const options = {
    ca,
    http3: false,
    maxBufferedResponseBytes: maxBytes,
  };
  const session = createClient(options);
  const anonymous = createClient({ ...options, cookies: false });
  async function pageFetch(input, init) {
    // Bun 1.5 can report "include" after constructing a Request with
    // credentials: "omit" and discard its referrer policy. Do not infer
    // permission to send cookies from a lossy Request object.
    if (
      process.versions.bun &&
      input instanceof Request &&
      (init?.credentials === undefined || init.referrerPolicy === undefined)
    )
      throw new TypeError(
        'Pass credentials and referrerPolicy explicitly for Request inputs on Bun',
      );
    if (init?.body?.getReader) throw new TypeError('Streaming uploads are outside this experiment');
    const request = new Request(input instanceof Request ? input : new URL(input, page), init);
    request.signal.throwIfAborted();
    let url = local(new URL(request.url), page.origin);
    if ((init?.mode ?? request.mode) === 'no-cors')
      throw new TypeError('no-cors is outside this experiment');
    const credentials = init?.credentials ?? request.credentials;
    if (!['same-origin', 'include', 'omit'].includes(credentials))
      throw new TypeError('Invalid credentials');
    const client = credentials === 'omit' ? anonymous : session;
    const headers = new Headers(request.headers);
    for (const name of managed) headers.delete(name);
    if (!headers.has('accept')) headers.set('accept', '*/*');
    const policy = init?.referrerPolicy ?? request.referrerPolicy;
    if (policy !== 'no-referrer' && init?.referrer !== '')
      headers.set(
        'referer',
        ['origin', 'strict-origin'].includes(policy) ? `${page.origin}/` : page.href,
      );
    let method = request.method;
    let body = await snapshot(request);
    for (let hops = 0; ; hops++) {
      request.signal.throwIfAborted();
      if (method === 'GET' || method === 'HEAD') headers.delete('origin');
      else headers.set('origin', page.origin);
      let reply;
      try {
        reply = await observedRequest(client, url, {
          method,
          headers,
          headersMode: 'replace',
          body,
          redirect: 'manual',
          signal: request.signal,
          maxResponseBytes: maxBytes,
        });
      } catch (cause) {
        request.signal.throwIfAborted();
        throw new TypeError('Request failed', { cause });
      }
      if (redirectCodes.has(reply.status)) {
        const locations = reply.originalHeaders.getAll('location');
        // Chrome on the loopback fixture exposes a 3xx with an empty
        // Location. Retain that observation separately from the WPT oracle.
        if (request.redirect === 'manual' || locations.length > 1 || locations[0]?.trim()) {
          await reply.dispose();
          if (request.redirect === 'error') throw new TypeError('Redirect disallowed');
          if (request.redirect === 'manual')
            return decorate(Response.error(), url.href, 'opaqueredirect', false);
          if (hops >= 20 || locations.length !== 1)
            throw new TypeError('Redirect limit or invalid location');
          // Check every destination *before* a request, including redirects
          // that keep a body. Never send a request outside the page origin.
          try {
            url = local(new URL(locations[0], url), page.origin);
          } catch (cause) {
            throw new TypeError('Invalid or out-of-context redirect', { cause });
          }
          if (
            ((reply.status === 301 || reply.status === 302) && method === 'POST') ||
            (reply.status === 303 && method !== 'GET' && method !== 'HEAD')
          ) {
            method = 'GET';
            body = undefined;
            for (const name of bodyFields) headers.delete(name);
          }
          continue;
        }
      }
      try {
        const fields = new Headers();
        for (const [name, value] of reply.headers) {
          if (!['set-cookie', 'set-cookie2'].includes(name.toLowerCase()))
            fields.append(name, value);
        }
        const empty = method === 'HEAD' || [204, 205, 304].includes(reply.status);
        const bytes = empty ? null : await reply.bytes();
        return decorate(
          new Response(bytes, { status: reply.status, headers: fields }),
          url.href,
          'basic',
          hops > 0,
        );
      } finally {
        await reply.dispose();
      }
    }
  }
  return {
    fetch: pageFetch,
    async close() {
      await Promise.all([session.close(), anonymous.close()]);
    },
  };
}
