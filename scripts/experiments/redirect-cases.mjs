// Independent scenarios selected from the pinned WPT files listed in README.md.
// Both Chrome and the two clients use the same test data and loopback server.
const codes = [301, 302, 303, 307, 308];
export function redirectCases() {
  const cases = [];
  const add = (group, status, extra = {}) =>
    cases.push({
      group,
      status,
      method: 'GET',
      redirect: 'follow',
      count: 1,
      ...extra,
    });
  for (const status of codes) {
    if (status !== 308) {
      for (const method of ['GET', 'HEAD', 'POST'])
        add('method', status, { method, body: method === 'POST' ? 'string' : undefined });
    }
    if (status === 303) add('method', status, { method: 'TESTING' });
    if (status === 307) add('method', status, { method: 'POST', body: 'blob' });
    for (const redirect of ['follow', 'manual', 'error']) add('mode', status, { redirect });
    for (const count of [20, 21]) add('count', status, { count });
    for (const redirect of ['follow', 'error']) add('empty', status, { redirect });
    if (status === 302) add('empty', status, { redirect: 'manual' });
    for (const location of ['https://[', 'data:text/plain,redirect'])
      add('location', status, { location });
  }
  return cases;
}

// A projection of the selected WPT assertions. Keep this independent of
// the observed browser result: those two can disagree.
export function meetsExpectation(c, { outcome, requests }) {
  if (c.redirect === 'manual')
    return outcome.status === 0 && outcome.type === 'opaqueredirect' && outcome.endpoint === '0';
  if (c.redirect === 'error' || c.group === 'location' || c.group === 'empty' || c.count > 20)
    return outcome.error === 'TypeError';
  if (outcome.status !== 200 || !outcome.redirected || outcome.endpoint !== String(c.count))
    return false;
  if (c.group !== 'method') return true;
  const end = requests.at(-1);
  const strip = (c.method === 'POST' && c.status !== 307) || c.method === 'TESTING';
  if (end.method !== (strip ? 'GET' : c.method)) return false;
  if (strip) return end.body === '' && Object.keys(end.fields).length === 0;
  return (
    end.body === requests[0].body &&
    end.fields['content-type'] === requests[0].fields['content-type']
  );
}

// This function is also served as a script on the isolated reference page.
// It must not capture Node bindings or per-process state.
export async function exercise(cases, base, request) {
  const results = [];
  for (const [id, c] of cases.entries()) {
    const url = `${base}/${id}/0`;
    const headers =
      c.group === 'method'
        ? {
            'content-language': 'en',
            'content-encoding': 'identity',
            'content-location': 'test',
          }
        : {};
    let body;
    if (c.body === 'string') {
      body = 'payload';
      headers['content-type'] = 'text/plain;charset=UTF-8';
    } else if (c.body === 'blob') {
      body = new Blob(['payload'], { type: 'application/octet-stream' });
      headers['content-type'] = 'application/octet-stream';
    }
    try {
      const r = await request(url, { method: c.method, redirect: c.redirect, body, headers });
      const text = await r.text();
      results.push({
        status: r.status,
        endpoint: new URL(r.url).pathname.split('/').at(-1),
        redirected: r.redirected ?? r.redirects.length > 0,
        type: r.type ?? 'basic',
        ...(c.group === 'empty' ? { location: r.headers.get('location') } : {}),
        text,
      });
    } catch (error) {
      results.push({ error: error.code ?? error.name });
    }
  }
  return results;
}
