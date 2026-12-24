export function distribution(values) {
  if (!values.length || values.some((v) => !Number.isFinite(v)))
    throw Error('Expected finite samples');
  const sorted = [...values].sort((a, b) => a - b);
  const at = (fraction) => sorted[Math.ceil(sorted.length * fraction) - 1];
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Object.fromEntries(
    Object.entries({ min: sorted[0], median, p95: at(0.95), max: sorted.at(-1) }).map(([k, n]) => [
      k,
      Number(n.toFixed(3)),
    ]),
  );
}

export function verifyRun(counts, protocol, mode, n) {
  if (n <= 0 || counts[protocol] !== n || counts.h1 + counts.h2 !== n)
    throw Error(
      `Protocol or count mismatch: expected ${n} ${protocol}, received ${JSON.stringify(counts)}`,
    );
  if (mode === 'equal' && counts.wrongHeaders !== 0)
    throw Error(`Unequal application headers: ${JSON.stringify(counts)}`);
}
