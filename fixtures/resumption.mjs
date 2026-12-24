import { matchesTarget } from './navigation-pair.mjs';

export const resumptionPaths = Array.from({ length: 6 }, (_, i) => `/probe?connection=${i}`);

// Only connections that served a navigation are relevant. A browser may also
// establish speculative connections. Each probe response closes its connection.
export function resumptionConnections({ connections, requests, tlsVersion }) {
  if (!Array.isArray(connections) || !Array.isArray(requests)) return null;
  const byId = new Map(connections.map((c) => [c.index, c]));
  if (byId.size !== connections.length) return null;
  const used = new Set();
  const result = { chrome: [], node: [], bun: [] };
  for (const request of requests) {
    if (!resumptionPaths.includes(request.path)) continue;
    const c = byId.get(request.connection);
    if (!c || !Object.hasOwn(result, c.label) || used.has(c.index)) return null;
    if (c.tlsVersion !== tlsVersion || typeof c.sessionReused !== 'boolean') return null;
    const group = result[c.label];
    if (request.path !== resumptionPaths[group.length]) return null;
    used.add(c.index);
    group.push(c);
  }
  for (const group of Object.values(result)) {
    if (
      group.length !== resumptionPaths.length ||
      new Set(group.map((c) => c.sessionReused)).size !== 2
    )
      return null;
  }
  return result;
}

// Compare fresh and resumed handshakes by kind. Matching TLS structure is
// independent of the connection numbers on which a session was resumed.
export function classifyResumption(report, target, runId) {
  if (!runId || report?.runId !== runId || !Array.isArray(report.scenarios)) return 'incomplete';
  const scenarios = report.scenarios;
  if (scenarios.some((s) => s.browser && !matchesTarget(target, s.browser)))
    return 'different_browser';
  const versions = ['TLSv1.2', 'TLSv1.3'];
  if (scenarios.length !== versions.length) return 'incomplete';
  const checks = [];
  for (const [i, s] of scenarios.entries()) {
    if (!s.browser || s.tlsVersion !== versions[i] || !resumptionConnections(s))
      return 'incomplete';
    for (const label of ['node', 'bun']) {
      const c = s.comparisons?.[label];
      checks.push(c?.freshMatch, c?.resumedMatch, c?.allConnectionsMatch);
    }
  }
  if (checks.some((v) => typeof v !== 'boolean')) return 'incomplete';
  return checks.every(Boolean) ? 'matched' : 'mismatch';
}
