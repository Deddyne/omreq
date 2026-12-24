import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { browserIdentity } from './navigation-pair.mjs';

/** Canonical Chrome HTTP/1.1 header order and casing across navigation, reload, form POST, and CORS fetch. */
export const CHROME_HTTP1_HEADER_ORDER = [
  'Host',
  'Connection',
  'Content-Length',
  'Pragma',
  'Cache-Control',
  'sec-ch-ua',
  'sec-ch-ua-mobile',
  'sec-ch-ua-platform',
  'sec-ch-ua-platform-version',
  'sec-ch-ua-arch',
  'sec-ch-ua-bitness',
  'sec-ch-ua-full-version',
  'sec-ch-ua-full-version-list',
  'sec-ch-ua-model',
  'sec-ch-ua-wow64',
  'Upgrade-Insecure-Requests',
  'Content-Type',
  'User-Agent',
  'Origin',
  'Accept',
  'Sec-Purpose',
  'Sec-Fetch-Site',
  'Sec-Fetch-Mode',
  'Sec-Fetch-User',
  'Sec-Fetch-Dest',
  'Sec-Fetch-Storage-Access',
  'Referer',
  'Accept-Encoding',
  'Accept-Language',
  'Cookie',
];

export function chromeExecutable(override = process.env.CHROME_PATH) {
  if (override) {
    if (!existsSync(override)) throw Error('CHROME_PATH does not point to an installed browser');
    return override;
  }
  if (process.platform === 'darwin')
    return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (process.platform === 'win32') {
    const candidates = [
      join(
        process.env.PROGRAMFILES ?? 'C:\\Program Files',
        'Google\\Chrome\\Application\\chrome.exe',
      ),
      join(
        process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)',
        'Google\\Chrome\\Application\\chrome.exe',
      ),
      ...(process.env.LOCALAPPDATA
        ? [join(process.env.LOCALAPPDATA, 'Google\\Chrome\\Application\\chrome.exe')]
        : []),
    ];
    const found = candidates.find((p) => existsSync(p));
    if (found) return found;
  }
  throw Error(`No supported Chrome binary found on ${process.platform}`);
}

export function installedChromeIdentity(exe = chromeExecutable()) {
  let version, productName;
  if (process.platform === 'darwin') {
    const plist = join(dirname(exe), '..', 'Info');
    const read = (key) =>
      execFileSync('defaults', ['read', plist, key], { encoding: 'utf8' }).trim();
    version = read('CFBundleShortVersionString');
    productName = read('CFBundleName');
  } else if (process.platform === 'win32') {
    const metadata = JSON.parse(
      execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-Item -LiteralPath '${exe.replaceAll("'", "''")}').VersionInfo | Select-Object ProductVersion,ProductName | ConvertTo-Json -Compress`,
        ],
        { encoding: 'utf8' },
      ),
    );
    version = metadata.ProductVersion;
    productName = metadata.ProductName;
  } else throw Error(`Reading installed Chrome version is unsupported on ${process.platform}`);
  if (!productName || !/^\d+\.\d+\.\d+\.\d+$/.test(version))
    throw Error('Missing browser product name or version');
  return browserIdentity(`Chrome/${version}`, process.platform, process.arch, productName);
}

export async function launchReferenceChrome({
  spki,
  headless = true,
  language = 'en-US,en',
  extraArgs = [],
} = {}) {
  const exe = chromeExecutable();
  const installed = ['win32', 'darwin'].includes(process.platform)
    ? installedChromeIdentity(exe)
    : undefined;
  const dir = await mkdtemp(join(tmpdir(), 'omreq-reference-cdp-'));
  const windows = process.platform === 'win32';
  const args = [
    ...(headless
      ? ['--headless=new']
      : ['--no-startup-window', '--window-position=-10000,-10000', '--window-size=800,600']),
    `--accept-lang=${language}`,
    '--lang=en-US',
    windows ? '--remote-debugging-port=0' : '--remote-debugging-pipe',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    ...(spki ? [`--ignore-certificate-errors-spki-list=${spki}`] : []),
    `--user-data-dir=${dir}`,
    ...extraArgs,
    'about:blank',
  ];
  const child = spawn(
    exe,
    args,
    windows
      ? { stdio: ['ignore', 'ignore', 'pipe'] }
      : { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], detached: true },
  );
  let sequence = 0;
  const pending = new Map();
  const waiters = [];
  const rejectAll = (error) => {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    pending.clear();
  };
  child.on('error', rejectAll);
  child.on('exit', () => rejectAll(Error('Reference Chrome exited')));
  const dispatch = (message) => {
    if (message.id) {
      const request = pending.get(message.id);
      if (request) {
        clearTimeout(request.timer);
        pending.delete(message.id);
        if (message.error) request.reject(Error(JSON.stringify(message.error)));
        else request.resolve(message.result);
      }
    } else
      for (const waiter of [...waiters])
        if (
          (waiter.method === '*' || waiter.method === message.method) &&
          waiter.sessionId === message.sessionId
        ) {
          const done = waiter.resolve(message.params, message.method) !== false;
          if (done) {
            const idx = waiters.indexOf(waiter);
            if (idx >= 0) waiters.splice(idx, 1);
            clearTimeout(waiter.timer);
          }
        }
  };
  let ws;
  let writeRaw;
  if (windows) {
    const wsUrl = await new Promise((resolve, reject) => {
      let stderr = '';
      const timer = setTimeout(() => reject(Error(`CDP startup deadline: ${stderr}`)), 15000);
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(Error(`Reference Chrome exited before DevTools listened (${code}): ${stderr}`));
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
        const match = stderr.match(/DevTools listening on (ws:\/\/\S+)/);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
    });
    ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('CDP WebSocket open deadline')), 15000);
      ws.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(Error('CDP WebSocket connection failed'));
      };
    });
    ws.onmessage = (event) => dispatch(JSON.parse(String(event.data)));
    writeRaw = (payload) => ws.send(payload);
  } else {
    let buffered = Buffer.alloc(0);
    child.stdio[4].on('data', (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.includes(0)) {
        const end = buffered.indexOf(0);
        const message = JSON.parse(buffered.subarray(0, end).toString());
        buffered = buffered.subarray(end + 1);
        dispatch(message);
      }
    });
    writeRaw = (payload) => child.stdio[3].write(`${payload}\0`);
  }
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Error(`CDP deadline: ${method}`));
      }, 15000);
      pending.set(id, { resolve, reject, timer });
      writeRaw(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  const waitForNavigation = (url, sessionId) =>
    new Promise((resolve, reject) => {
      let navigated = false;
      const entry = {
        method: '*',
        sessionId,
        resolve(params, method) {
          if (method === 'Page.frameNavigated' && params?.frame?.url === url) {
            navigated = true;
            return false;
          }
          if (method === 'Page.loadEventFired' && navigated) {
            resolve();
            return true;
          }
          return false;
        },
        reject,
        timer: undefined,
      };
      entry.timer = setTimeout(() => {
        const i = waiters.indexOf(entry);
        if (i >= 0) waiters.splice(i, 1);
        reject(Error(`CDP navigation deadline: ${url}`));
      }, 15000);
      waiters.push(entry);
    });
  const version = await send('Browser.getVersion');
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  await send('Page.enable', {}, sessionId);
  return {
    version,
    identity: browserIdentity(
      version.product,
      process.platform,
      process.arch,
      installed?.productName,
    ),
    async navigate(url) {
      const loaded = waitForNavigation(url, sessionId);
      const result = await send('Page.navigate', { url }, sessionId);
      if (result.errorText) throw Error(result.errorText);
      await loaded;
    },
    async close() {
      try {
        await send('Browser.close');
      } catch {}
      try {
        ws?.close();
      } catch {}
      if (windows) {
        if (child.exitCode === null)
          await Promise.race([once(child, 'exit'), new Promise((r) => setTimeout(r, 1500))]);
        if (child.exitCode === null && child.pid) {
          try {
            execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
          } catch {}
        }
      } else {
        try {
          process.kill(-child.pid, 'SIGTERM');
        } catch {}
        if (child.exitCode === null)
          await Promise.race([once(child, 'exit'), new Promise((r) => setTimeout(r, 1000))]);
      }
      rejectAll(Error('Reference Chrome closed'));
      for (const waiter of waiters) clearTimeout(waiter.timer);
      try {
        await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
      } catch {}
    },
  };
}
