// Launches a built FTPeach several times and reads, over WebView2's DevTools
// port, when the main window painted and when the local file pane rendered its
// initial listing. `#root` starts empty, so first-contentful-paint is React's
// first frame. Times are from spawn.
//
//   npm run build:tauri
//   npm run benchmark:cold-start -- [path\to\FTPeach.exe] [runs]
//
// Close every running FTPeach first: the single-instance plugin hands a second
// launch to the running one, and no window of ours ever appears.
import { execFileSync, spawn } from 'node:child_process';
import path from 'node:path';

const [
  exe = path.join(
    process.env.LOCALAPPDATA ?? '',
    'FTPeachBuild',
    'target',
    'release',
    'FTPeach.exe',
  ),
  runs = '6',
] = process.argv.slice(2);
const port = 9333;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Target = { type: string; url: string; webSocketDebuggerUrl: string };
type Probe = {
  origin: number;
  attachedAt: number;
  rowsOnAttach: number;
  domInteractive: number;
  fcp: number;
  paneReady: number | null;
  rows: number;
  buttons: number;
};

async function mainWindowTarget(deadline: number): Promise<Target> {
  while (Date.now() < deadline) {
    try {
      const targets = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as Target[];
      const page = targets.find(
        (target) => target.type === 'page' && !target.url.includes('security-confirmation'),
      );
      if (page) return page;
    } catch {
      // The DevTools port is not listening yet.
    }
    await sleep(20);
  }
  throw new Error('No main window appeared. Is FTPeach already running?');
}

function evaluate(url: string, expression: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.onopen = () =>
      socket.send(
        JSON.stringify({
          id: 1,
          method: 'Runtime.evaluate',
          params: { expression, awaitPromise: true, returnByValue: true },
        }),
      );
    socket.onmessage = (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id !== 1) return;
      socket.close();
      if (message.error || message.result?.exceptionDetails) {
        reject(new Error(JSON.stringify(message.error ?? message.result.exceptionDetails)));
      } else resolve(message.result.result.value);
    };
    socket.onerror = () => reject(new Error('DevTools connection failed'));
  });
}

const probe = `new Promise((resolve) => {
  const attachedAt = performance.now();
  const connectedRows = () =>
    document.querySelectorAll('.pane:not([data-disconnected]) .row[role="option"]').length;
  const rowsOnAttach = connectedRows();
  let fcpStart = null;
  let paneReady = null;
  let done = false;

  const finish = () => {
    if (done) return;
    done = true;
    observer.disconnect();
    clearTimeout(paneTimeout);
    const nav = performance.getEntriesByType('navigation')[0];
    resolve({
      origin: performance.timeOrigin,
      attachedAt,
      rowsOnAttach,
      domInteractive: nav ? nav.domInteractive : 0,
      fcp: fcpStart ?? 0,
      paneReady,
      rows: connectedRows(),
      buttons: document.querySelectorAll('button').length,
    });
  };

  const checkPane = () => {
    if (paneReady !== null) return;
    if (connectedRows() > 0) {
      requestAnimationFrame(() => {
        if (paneReady === null) paneReady = performance.now();
        if (fcpStart !== null) finish();
      });
    }
  };

  const observer = new MutationObserver(() => checkPane());
  observer.observe(document.documentElement, { childList: true, subtree: true });

  const paneTimeout = setTimeout(() => {
    if (fcpStart !== null) finish();
  }, 10000);

  const readFcp = () => {
    const fcp = performance.getEntriesByName('first-contentful-paint')[0];
    if (!fcp) return setTimeout(readFcp, 25);
    fcpStart = fcp.startTime;
    checkPane();
    if (paneReady !== null) finish();
  };

  readFcp();
})`;

async function measure(url: string): Promise<Probe> {
  // The target is listed before its document exists, and the first document
  // is replaced by the app's; retry until a context answers.
  for (let attempt = 0; ; attempt += 1) {
    try {
      return (await evaluate(url, probe)) as Probe;
    } catch (error) {
      if (attempt > 100) throw error;
      await sleep(25);
    }
  }
}

function summarize(values: number[]): string {
  const sorted = [...values].sort((a, b) => a - b);
  return `${sorted[0]}-${sorted.at(-1)} ms, median ${sorted[Math.floor(sorted.length / 2)]} ms`;
}

const samples: Array<{
  navigation: number;
  attached: number;
  domInteractive: number;
  paint: number;
  paneReady: number | null;
}> = [];

for (let run = 1; run <= Number(runs); run += 1) {
  const spawned = Date.now();
  const child = spawn(exe, [], {
    env: {
      ...process.env,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
    },
    stdio: 'ignore',
  });
  try {
    const result = await measure(
      (await mainWindowTarget(Date.now() + 30_000)).webSocketDebuggerUrl,
    );
    const sample = {
      navigation: Math.round(result.origin - spawned),
      attached: Math.round(result.origin + result.attachedAt - spawned),
      domInteractive: Math.round(result.origin + result.domInteractive - spawned),
      paint: Math.round(result.origin + result.fcp - spawned),
      paneReady:
        result.paneReady === null ? null : Math.round(result.origin + result.paneReady - spawned),
    };
    samples.push(sample);
    const lateTag = result.rowsOnAttach > 0 ? ' [LATE ATTACH]' : '';
    const paneText =
      sample.paneReady === null
        ? 'pane n/a (0 rows)'
        : `local pane ${sample.paneReady} ms (+${sample.paneReady - sample.paint} ms, ${result.rows} rows)${lateTag}`;
    console.log(
      `run ${run}: nav ${sample.navigation} ms, attach ${sample.attached} ms, dom ${sample.domInteractive} ms, paint ${sample.paint} ms (${result.buttons} btns), ${paneText}`,
    );
  } finally {
    execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    await sleep(2000);
  }
}

console.log(`navigation:     ${summarize(samples.map((s) => s.navigation))}`);
console.log(`domInteractive: ${summarize(samples.map((s) => s.domInteractive))}`);
console.log(`first paint:    ${summarize(samples.map((s) => s.paint))}`);
const paneValues = samples.map((s) => s.paneReady).filter((v): v is number => v !== null);
if (paneValues.length > 0) {
  console.log(`local pane:     ${summarize(paneValues)}`);
  console.log(
    `pane - paint:   ${summarize(
      samples
        .filter((s): s is typeof s & { paneReady: number } => s.paneReady !== null)
        .map((s) => s.paneReady - s.paint),
    )}`,
  );
}
