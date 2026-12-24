import { installedChromeIdentity } from '../fixtures/chrome.mjs';
import { browserIdentity, matchesTarget } from '../fixtures/navigation-pair.mjs';
import { chromeProfiles, readProfileText } from './profile-catalog.mjs';

let browser = browserIdentity();
try {
  browser = installedChromeIdentity();
} catch {
  /* Chrome is optional on CI runners. */
}
const entry = chromeProfiles().find((item) =>
  matchesTarget(JSON.parse(readProfileText(item)).target, browser),
);
if (entry) console.log(`match=true\nprofile=${entry.name}`);
else
  console.log(
    `match=false\nnote=No exact profile for runner ${browser.family} ${browser.version ?? 'unavailable'} (${browser.platform} ${browser.architecture})`,
  );
