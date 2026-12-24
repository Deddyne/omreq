// VersionHistory reports several concurrent rollouts. Fractions belong to
// different populations and must not be added across fraction groups.
// https://developer.chrome.com/docs/web-platform/versionhistory/reference
import { latestChrome, readProfileText } from './profile-catalog.mjs';

const feeds = { 'macos-arm64': 'mac_arm64', 'windows-x64': 'win64' };

export function activeVersions(releases) {
  const rows = releases
    .filter((r) => !r.serving?.endTime && r.fraction > 0)
    .map((r) => {
      if (!/^\d+\.\d+\.\d+\.\d+$/.test(r.version) || !Number.isFinite(r.fraction) || r.fraction > 1)
        throw Error('Invalid VersionHistory release');
      return {
        version: r.version,
        major: Number(r.version.split('.')[0]),
        fraction: r.fraction,
        group: r.fractionGroup,
      };
    });
  if (!rows.length) throw Error('No live stable Chrome releases');
  return rows.sort(
    (a, b) =>
      b.version.localeCompare(a.version, 'en', { numeric: true }) || b.fraction - a.fraction,
  );
}

export async function chromeReleases(fetchOk) {
  return Promise.all(
    ['macos', 'windows'].map(async (platform) => {
      const profile = latestChrome(platform);
      const { target } = JSON.parse(readProfileText(profile));
      const feed = feeds[`${platform}-${target.architecture}`];
      if (!feed) throw Error(`Missing VersionHistory feed for ${profile.name}`);
      const url = new URL(
        `https://versionhistory.googleapis.com/v1/chrome/platforms/${feed}/channels/stable/versions/all/releases`,
      );
      url.searchParams.set('filter', 'endtime=none');
      url.searchParams.set('pageSize', '100');
      const releases = [];
      for (;;) {
        const page = await (await fetchOk(url.href)).json();
        releases.push(...page.releases);
        if (!page.nextPageToken) break;
        url.searchParams.set('pageToken', page.nextPageToken);
      }
      const active = activeVersions(releases);
      const newMajors = [...new Set(active.map((r) => r.major))].filter((m) => m > profile.major);
      return { platform, feed, profile: profile.name, bundled: target.version, active, newMajors };
    }),
  );
}

export function captureIssues(channels) {
  return channels.flatMap(({ platform, profile, active, newMajors }) =>
    newMajors.map((major) => {
      const { version, fraction } = active.find((r) => r.major === major);
      const os = platform === 'macos' ? 'macOS' : 'Windows';
      const title = `Capture a Chrome ${major} profile for ${os}`;
      // Previous releases created an unqualified title for the macOS task.
      const legacy = platform === 'macos' ? `Capture a Chrome ${major} profile` : title;
      return { title, legacy, os, profile, version, major, fraction };
    }),
  );
}
