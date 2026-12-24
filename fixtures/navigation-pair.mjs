// Keep browser identity, delivery topology and byte equality independent.
// A first navigation on two different connections cannot prove reuse.
export const paths = ['/probe', '/probe?reuse=1'];

export function browserIdentity(
  product,
  platform = process.platform,
  architecture = process.arch,
  productName,
) {
  // Both binaries can identify themselves as "Chrome/<version>" over CDP.
  let family = product?.startsWith('Chrome/') ? 'chrome' : 'unknown';
  if (/\bChrome for Testing\b/i.test(productName)) family = 'chrome-for-testing';
  else if (/^Chromium\b/i.test(productName)) family = 'chromium';
  return {
    family,
    ...(productName && { productName }),
    version: product?.split('/')[1] ?? null,
    platform: { win32: 'windows', darwin: 'macos' }[platform] ?? platform,
    architecture,
  };
}

export function matchesTarget(target, browser) {
  return ['family', 'version', 'platform', 'architecture'].every(
    (key) => typeof target[key] === 'string' && target[key] === browser?.[key],
  );
}

export function navigationPair(requests) {
  const observed = requests.filter(({ path }) => paths.includes(path));
  const ids = paths.map((path) => observed.find((r) => r.path === path)?.connection ?? null);
  let kind = ids[0] === ids[1] ? 'reused' : 'split';
  if (ids.includes(null)) kind = 'missing';
  else if (observed.length !== paths.length || observed[0].path !== paths[0]) kind = 'ambiguous';
  return { kind, ids, observed: observed.map(({ path, connection }) => ({ path, connection })) };
}

export function classifyPair({ target, browser, topology, protocol, match }) {
  const complete = ['chrome', 'omreq'].every((side) => {
    const kind = topology[side].kind;
    return kind === 'reused' || (protocol === 'http1' && kind === 'split');
  });
  const comparison =
    !complete || typeof match !== 'boolean' ? 'incomplete' : match ? 'matched' : 'mismatch';
  const status = browser && !matchesTarget(target, browser) ? 'different_browser' : comparison;
  return { status: browser ? status : 'incomplete', comparison };
}

// Replace only the ephemeral loopback port in the two Host lines. Everything
// else, including the header spelling, whitespace and line endings, is evidence.
export function canonicalHttp1(bytes, url) {
  const host = new URL(url).host;
  const line = `\r\nHost: ${host}\r\n`;
  const requests = bytes.toString('latin1').split('\r\n\r\n');
  if (requests.length !== 3 || requests.pop() !== '')
    throw Error('Expected two complete HTTP/1 requests');
  return requests
    .map((raw, i) => {
      if (!raw.startsWith(`GET ${paths[i]} HTTP/1.1\r\n`))
        throw Error('Unexpected HTTP/1 request line');
      const request = `${raw}\r\n\r\n`;
      if (!request.includes(line)) throw Error('Missing fixture Host');
      return request.replace(line, '\r\nHost: localhost:PORT\r\n');
    })
    .join('');
}

// SETTINGS ACK can move within the prefix. Only a complete, empty ACK on
// stream zero may be moved out of the byte comparison. Retain its count.
export function http2Prefix(raw, count) {
  const bytes = Buffer.concat(raw);
  const parts = [bytes.subarray(0, 24)];
  let offset = 24,
    acks = 0;
  while (offset + 9 <= bytes.length) {
    const size = bytes.readUIntBE(offset, 3) + 9;
    if (offset + size > bytes.length) break;
    const frame = bytes.subarray(offset, offset + size);
    offset += size;
    if (frame.equals(Buffer.from('000000040100000000', 'hex'))) acks++;
    else parts.push(frame);
    if (frame[3] === 1) count--;
    if (!count && (frame[3] === 1 || frame[3] === 9) && frame[4] & 4) {
      return { bytes: Buffer.concat(parts), acks };
    }
  }
  return null;
}

export function compareHttp2(connections, topology, count) {
  const [a, b] = ['chrome', 'omreq'].map((side) => {
    const pair = topology[side];
    if (count === 2 && pair.kind !== 'reused') return null;
    const record = connections.find((c) => c.index === pair.ids[0] && c.label === side);
    return record ? http2Prefix(record.raw, count) : null;
  });
  return a && b
    ? { match: a.bytes.equals(b.bytes) && a.acks === b.acks, comparedBytes: a.bytes.length }
    : {};
}
