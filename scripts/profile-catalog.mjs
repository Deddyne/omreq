// Bundled Chrome profiles live in profiles/chrome-<major>-<platform>.json, with
// their wire references in fixtures/references/<name>/. Every script and test
// finds them here, so adding a version or platform needs no code changes.
import { existsSync, readdirSync, readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);

/** All bundled Chrome profiles, oldest first (tie-broken by platform). */
export function chromeProfiles() {
  return readdirSync(new URL('profiles/', root))
    .map((file) => /^chrome-(\d+)-([a-z]+)\.json$/.exec(file))
    .filter(Boolean)
    .map(([file, major, platform]) => {
      const suffix = platform === 'macos' ? '' : platform === 'windows' ? '-win' : `-${platform}`;
      const name = `chrome${major}${suffix}`;
      return {
        name,
        major: Number(major),
        platform,
        path: `profiles/${file}`,
        references: `fixtures/references/${name}`,
        qualification: `artifacts/qualification/${name}`,
      };
    })
    .sort((a, b) => a.major - b.major || a.platform.localeCompare(b.platform));
}

/**
 * The newest bundled Chrome overall (`'chrome'` alias), or for a specific
 * platform (`'macos'` → `'chrome-macos'`, `'windows'` → `'chrome-win'`).
 */
export const latestChrome = (platform) =>
  (platform ? chromeProfiles().filter((p) => p.platform === platform) : chromeProfiles()).at(-1);

/**
 * The profile a qualification script works on: `--profile chrome159-win` or
 * OMREQ_PROFILE, otherwise the newest Chrome.
 */
export function selectedProfile(argv = process.argv) {
  const flag = argv.indexOf('--profile');
  const name = flag >= 0 ? argv[flag + 1] : process.env.OMREQ_PROFILE;
  if (argv.includes('--candidate') || process.env.OMREQ_PROFILE_CANDIDATE === '1') {
    const parsed = /^chrome(\d{1,4})(-win)?$/.exec(name);
    if (!parsed) throw Error('Expected --profile chrome<major>[-win] with --candidate');
    const major = Number(parsed[1]),
      platform = parsed[2] ? 'windows' : 'macos';
    const qualification = `artifacts/qualification/${name}-candidate`;
    return {
      name,
      major,
      platform,
      qualification,
      path: `${qualification}/candidate.json`,
      destination: `profiles/chrome-${major}-${platform}.json`,
      references: `fixtures/references/${name}`,
    };
  }
  if (!name) return latestChrome();
  const entry = chromeProfiles().find((p) => p.name === name);
  if (!entry)
    throw Error(
      `Unknown profile ${name}; expected one of ${chromeProfiles()
        .map((p) => p.name)
        .join(', ')}`,
    );
  return entry;
}

export const readProfileText = (entry) => readFileSync(new URL(entry.path, root), 'utf8');
export const hasReferences = (entry) => existsSync(new URL(`${entry.references}/`, root));
export const referenceUrl = (entry, file) => new URL(`${entry.references}/${file}`, root);
