// Starts the real application for a desktop end-to-end test: the packaged
// smoke build (production frontend, `FTPEACH_SMOKE_TEST` unset, so it runs as
// the ordinary application), a throwaway profile, and Playwright attached to
// its WebView2 over the Chrome DevTools Protocol.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, connect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { chromium, test as base, type Browser, type Page } from '@playwright/test';
import { confirmationsShown } from './windows.ts';

const root = path.resolve(import.meta.dirname, '../..');
export const APP_PATH =
  process.env.FTPEACH_E2E_APP ?? path.join(root, '.tools', 'smoke-target', 'debug', 'FTPeach.exe');

const HELD_BACK = 'desktop tests: held back';
/** Held-back lines a test read through `heldBack`. */
const expectedHeld = new Set<string>();

const PORT_PROBE_TIMEOUT_MS = 1_000;
const PROCESS_CMD_TIMEOUT_MS = 10_000;
const CDP_CONNECT_TIMEOUT_MS = 30_000;
const MAIN_WINDOW_TIMEOUT_MS = 30_000;

export interface RunningApp {
  /** The main window of the current run; `relaunch` replaces it. */
  page: Page;
  /** A folder of this run's own, for local files the test prepares. */
  workDir: string;
  /** The profile's `%APPDATA%\FTPeach`, where settings.json and tabs.json live; a portable copy's `data`. */
  dataDir: string;
  /** The profile's local application data: Open with copies, recovered edits; a portable copy's `data\local`. */
  localDir: string;
  /** The throwaway profile in place of the Windows one, with `Roaming` and `Local` in it; the next start uses the one set here. */
  profileDir: string;
  /** The program the next start runs: a test that moves a portable copy points it at the new place. */
  exe: string;
  /** Where a save dialog saves: the test build answers it with this folder. */
  savedDir: string;
  /** How the test build answers the next Choose folder dialogs and key or certificate pickers: that path, or `null` to cancel. */
  pick: (_picked: string | null) => void;
  /** The next window the application opens besides the main one, a security confirmation, once it is on screen. */
  otherWindow: () => Promise<Page>;
  /** Whether the application process is still alive. */
  running: () => boolean;
  /** The application's process id. */
  pid: () => number;
  /** The application's own log so far. */
  log: () => string;
  /**
   * What the test build held back from opening outside FTPeach so far (a
   * program, Explorer); the ones read here are expected and no longer fail the test.
   */
  heldBack: () => string[];
  /** Ends the process at once, as a crash or Task Manager would. */
  kill: () => Promise<void>;
  /** Quits through File > Quit and waits for the process to exit. */
  quit: () => Promise<void>;
  /**
   * Starts the application again on the same profile and work folder, once
   * the last run has exited (a quit through the window, or `kill`).
   */
  relaunch: () => Promise<void>;
  /** Stops the application, removes its profile and returns its log. */
  close: () => Promise<string>;
  /**
   * Lets go of the DevTools connection until `reattach`. While attached,
   * Playwright keeps DevTools' network log on, and that keeps a few kilobytes
   * of every request in the renderer, every IPC call included.
   */
  detach: () => Promise<void>;
  /** Attaches again after `detach`; `page` is the main window anew. */
  reattach: () => Promise<void>;
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

export function portOpen(port: number, timeoutMs = PORT_PROBE_TIMEOUT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (open: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };
    const socket = connect(port, '127.0.0.1');
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

async function waitFor<T>(what: string, probe: () => Promise<T | undefined>, seconds: number) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Timed out after ${seconds} s waiting for ${what}`);
}

function runPowerShell(
  command: string,
  timeoutMs = PROCESS_CMD_TIMEOUT_MS,
): { stdout: string; error?: string } {
  const result = spawnSync('powershell', ['-NoProfile', '-Command', command], {
    encoding: 'utf8',
    timeout: timeoutMs,
  });
  const code = (result.error as { code?: string } | undefined)?.code;
  if (code === 'ETIMEDOUT') {
    return { stdout: result.stdout ?? '', error: `timed out after ${timeoutMs / 1000} s` };
  }
  if (result.error) {
    return { stdout: result.stdout ?? '', error: result.error.message };
  }
  if (result.status !== 0) {
    const detail = (result.stderr ?? '').trim() || `exit code ${result.status}`;
    return { stdout: result.stdout ?? '', error: detail };
  }
  return { stdout: result.stdout ?? '' };
}

/**
 * What a failed launch left to go on: whether
 * the process is alive, what WebView2 was started with, and the app's log.
 */
function diagnose(child: ChildProcess, profile: string, output: string[] = []): string {
  const webviewProbe = runPowerShell(
    'Get-CimInstance Win32_OperatingSystem | Format-List FreePhysicalMemory,TotalVisibleMemorySize; Get-Process | Sort-Object CPU -Descending | Select-Object -First 8 | ForEach-Object { "top pid=$($_.Id) name=$($_.ProcessName) cpu=$([math]::Round($_.CPU,1))s ws=$([math]::Round($_.WorkingSet64/1MB,0))MB" }; Get-CimInstance Win32_Process -Filter "name=\'msedgewebview2.exe\'" | ForEach-Object { "pid=$($_.ProcessId) parent=$($_.ParentProcessId) $($_.CommandLine)" }',
  );
  const webviews = webviewProbe.error
    ? `(${webviewProbe.error})`
    : webviewProbe.stdout.trim() || '(none)';
  const stdio = output.join('').trim();
  return [
    `app process: ${child.exitCode === null ? 'running' : `exited with ${child.exitCode}`}`,
    ...(stdio ? [`app output:\n${stdio}`] : []),
    `WebView2 processes:\n${webviews}`,
    appLogs(profile, 4000),
  ].join('\n');
}

/** The tail of each of the application's own log files in the profile, or beside a portable copy. */
function appLogs(base: string, tail: number): string {
  if (!existsSync(base)) return '';
  return (readdirSync(base, { recursive: true }) as string[])
    .filter((file) => /ftpeach[^\\/]*\.log$/i.test(file))
    .map((file) => `--- ${file}\n${readFileSync(path.join(base, file), 'utf8').slice(-tail)}`)
    .join('\n');
}

function stop(child: ChildProcess) {
  if (child.pid && child.exitCode === null) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      timeout: PROCESS_CMD_TIMEOUT_MS,
    });
  }
}

interface ProcessInfo {
  pid: number;
  parentPid: number;
  name: string;
  commandLine: string;
}

interface ProcessQueryResult {
  processes: ProcessInfo[];
  error?: string;
}

/** Processes whose command line references any of `markers` (case-insensitive). */
function queryProcesses(markers: string[], imageName?: string): ProcessQueryResult {
  const needles = [...new Set(markers.filter(Boolean))];
  if (needles.length === 0) return { processes: [] };
  const encoded = Buffer.from(JSON.stringify(needles), 'utf8').toString('base64');
  const filter = imageName ? ` -Filter "name='${imageName}'"` : '';
  const script = [
    `$needles = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${encoded}')) | ConvertFrom-Json`,
    `Get-CimInstance Win32_Process${filter} | Where-Object {`,
    '  $cmd = $_.CommandLine',
    '  if (-not $cmd) { return $false }',
    '  foreach ($n in $needles) { if ($cmd.IndexOf($n, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true } }',
    '  return $false',
    '} | ForEach-Object { "$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.Name)`t$($_.CommandLine)" }',
  ].join('\n');
  const { stdout, error } = runPowerShell(script);
  if (error) return { processes: [], error };
  if (!stdout) return { processes: [] };
  const processes = stdout
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [pid = '0', parentPid = '0', name = '', ...rest] = line.split('\t');
      return { pid: Number(pid), parentPid: Number(parentPid), name, commandLine: rest.join('\t') };
    })
    .filter((info) => Number.isFinite(info.pid) && info.pid > 0 && info.pid !== process.pid);
  return { processes };
}

const queryWebviewsUsing = (markers: string[]) => queryProcesses(markers, 'msedgewebview2.exe');

function killPids(pids: number[]) {
  for (const pid of pids) {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      timeout: PROCESS_CMD_TIMEOUT_MS,
    });
  }
}

function captureOutput(child: ChildProcess, limit = 16_000): string[] {
  const chunks: string[] = [];
  let length = 0;
  const append = (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    chunks.push(text);
    length += text.length;
    while (length > limit && chunks.length > 1) {
      length -= chunks.shift()!.length;
    }
  };
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);
  return chunks;
}

/** One process of the application, attached over DevTools. */
interface Run {
  child: ChildProcess;
  cdpPort: number;
  browser?: Browser;
  webviewDir?: string;
  ended?: boolean;
}

type PhaseTimings = Record<string, number>;

async function timed<T>(timings: PhaseTimings, phase: string, run: () => Promise<T>): Promise<T> {
  const started = performance.now();
  try {
    return await run();
  } finally {
    timings[phase] = (timings[phase] ?? 0) + performance.now() - started;
  }
}

/** Whether `tasklist /FO CSV /NH` output contains a running `app.exe` or `FTPeach.exe`. */
export function hasRunningAppProcess(tasklistCsv: string): boolean {
  return /^"(?:app|FTPeach)\.exe",/im.test(tasklistCsv);
}

/**
 * Starts the application on a prepared profile, or with `null` on the
 * profile of the account running the test, as an installed copy runs. `run`
 * is filled in as soon as the process exists, so a failed start can still be
 * stopped.
 */
async function start(
  exe: string,
  profile: string | null,
  workDir: string,
  savedDir: string,
  pickFile: string,
  realDialogs: boolean,
  run: Partial<Run>,
  timings: PhaseTimings = {},
  extraEnv: Record<string, string> = {},
): Promise<Page> {
  // The application is single-instance: a running copy would take the launch
  // over and the test would drive the wrong profile.
  const running = spawnSync('tasklist', ['/FO', 'CSV', '/NH'], {
    encoding: 'utf8',
    timeout: PROCESS_CMD_TIMEOUT_MS,
  });
  if (hasRunningAppProcess(running.stdout ?? '')) {
    throw new Error('Close every running FTPeach first: the application is single-instance');
  }
  const cdpPort = await freePort();
  const portable = existsSync(path.join(path.dirname(exe), 'FTPeach.portable'));
  // The smoke build runs its self-test whenever this variable exists, even empty.
  const env = { ...process.env };
  delete env.FTPEACH_SMOKE_TEST;
  const tempDir = path.join(path.dirname(savedDir), 'temp');
  mkdirSync(tempDir, { recursive: true });
  const webviewDir = portable
    ? path.join(path.dirname(exe), 'data', 'webview')
    : profile
      ? path.join(profile, 'Local', 'webview2')
      : undefined;
  const spawnedAt = performance.now();
  const child = spawn(exe, [], {
    cwd: workDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...env,
      ...extraEnv,
      TEMP: tempDir,
      TMP: tempDir,
      TMPDIR: tempDir,
      ...(profile && {
        APPDATA: path.join(profile, 'Roaming'),
        LOCALAPPDATA: path.join(profile, 'Local'),
      }),
      // Tauri finds its WebView2 profile through the Windows known-folder API,
      // not LOCALAPPDATA: without this the run shares the real user's profile.
      // A portable copy names its own, which this variable would override.
      ...(profile &&
        !portable && { WEBVIEW2_USER_DATA_FOLDER: path.join(profile, 'Local', 'webview2') }),
      // The test build listens for DevTools on this port (runtime/startup.rs);
      // WebView2 ignores WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS on some runners.
      FTPEACH_E2E_CDP_PORT: String(cdpPort),
      // No one can answer a native save dialog in a run; the test build saves here.
      // Nor a Choose folder dialog or a file picker: the test build picks what
      // this file names. The native tests answer the real dialogs instead.
      ...(realDialogs ? {} : { FTPEACH_E2E_SAVE_DIR: savedDir, FTPEACH_E2E_PICK_FILE: pickFile }),
    },
  });
  const output = captureOutput(child);
  timings.processSpawnMs = (timings.processSpawnMs ?? 0) + performance.now() - spawnedAt;
  Object.assign(run, { child, cdpPort, webviewDir, ended: false });
  try {
    await timed(timings, 'debuggingPortMs', () =>
      waitFor(
        'the debugging port',
        async () => {
          if (child.exitCode !== null) {
            throw new Error(
              `The app exited with code ${child.exitCode} before opening the debugging port`,
            );
          }
          return (await portOpen(cdpPort)) || undefined;
        },
        60,
      ),
    );
    await timed(timings, 'cdpConnectMs', async () => {
      run.browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`, {
        timeout: CDP_CONNECT_TIMEOUT_MS,
        // Native notification tests need the window's real focus, not CDP focus emulation.
        noDefaults: process.env.FTPEACH_NATIVE_SCREEN === '1',
      });
    });
    return await timed(timings, 'mainWindowMs', () =>
      mainWindow(run.browser!, startLanguage(exe, profile)),
    );
  } catch (error) {
    const logs = profile
      ? path.dirname(profile)
      : portable
        ? path.dirname(exe)
        : path.join(process.env.APPDATA!, 'FTPeach');
    throw new Error(
      `${(error as Error).message}\nLaunch: pid=${child.pid}, port=${cdpPort}, profile=${profile ?? logs}\nBrowser version: ${run.browser?.version() ?? '(not connected)'}\nStartup timings: ${JSON.stringify(timings)}\n${diagnose(child, logs, output)}`,
      { cause: error },
    );
  }
}

/**
 * The language a start shows, from the settings it reads: a portable copy's
 * beside the program, else the profile's (the account's own for `null`).
 */
function startLanguage(exe: string, profile: string | null): string {
  const portable = existsSync(path.join(path.dirname(exe), 'FTPeach.portable'));
  const dataDir = portable
    ? path.join(path.dirname(exe), 'data')
    : path.join(profile ? path.join(profile, 'Roaming') : process.env.APPDATA!, 'FTPeach');
  try {
    return (
      JSON.parse(readFileSync(path.join(dataDir, 'settings.json'), 'utf8')).data.language ?? 'en'
    );
  } catch {
    return 'en';
  }
}

/**
 * The main window once its page has loaded: the remote pane's buttons are
 * there, and `lang` names the language, set only once its text has loaded.
 * Whatever the language, the English names of the first frame never count.
 */
async function mainWindow(browser: Browser, language = 'en'): Promise<Page> {
  const page = await waitFor('the main window', async () => browser.contexts()[0]?.pages()[0], 30);
  await page
    .locator(`html[lang="${language}"] .pane[data-side=b] button[aria-label]`)
    .first()
    .waitFor({ timeout: MAIN_WINDOW_TIMEOUT_MS });
  return page;
}

/** A program started outside `launchApp`, on the profile of the account running the test. */
export interface StartedProgram {
  page: Page;
  cdpPort: number;
  pid: () => number;
  running: () => boolean;
  /** Waits for the process to end by itself. */
  exited: () => Promise<void>;
  /** Ends the process at once, if it still runs. */
  kill: () => Promise<void>;
}

const tempFolders: string[] = [];
process.on('exit', () => {
  for (const folder of tempFolders) {
    try {
      rmSync(folder, { recursive: true, force: true });
    } catch (error) {
      console.warn(`Could not remove the test folder ${folder}: ${String(error)}`);
    }
  }
});

/** A new folder in the temporary folder, removed when the test process ends. */
export function tempFolder(prefix: string): string {
  const folder = mkdtempSync(path.join(tmpdir(), prefix));
  tempFolders.push(folder);
  return folder;
}

/**
 * Starts `exe`, an installed FTPeach or a portable copy built for the tests,
 * on the profile of the account running the test, as people run it. The
 * installer tests (install.vm.ts) do this on a throwaway machine only.
 */
export async function startProgram(exe: string): Promise<StartedProgram> {
  const workDir = tempFolder('ftpeach-program-');
  const run: Partial<Run> = {};
  const exited = async () => {
    await waitFor('the program to exit', async () => run.child!.exitCode !== null || undefined, 60);
  };
  try {
    const page = await start(exe, null, workDir, workDir, path.join(workDir, 'pick'), false, run);
    return {
      page,
      cdpPort: run.cdpPort!,
      pid: () => run.child!.pid!,
      running: () => run.child!.exitCode === null,
      exited,
      kill: async () => {
        await run.browser?.close().catch(() => {});
        stop(run.child!);
        await exited();
      },
    };
  } catch (error) {
    if (run.child) stop(run.child);
    throw error;
  }
}

/**
 * The main window of whatever FTPeach listens on `cdpPort` now: the program a
 * portable update starts in place of the old one inherits its variables, the
 * debugging port too.
 */
export async function attach(cdpPort: number): Promise<Page> {
  await waitFor('the debugging port', async () => (await portOpen(cdpPort)) || undefined, 60);
  return mainWindow(
    await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`, {
      timeout: CDP_CONNECT_TIMEOUT_MS,
    }),
  );
}

/**
 * Launches the application on a throwaway profile holding `settings` and the
 * `store` files (name to data, or to the raw text or bytes of a file that is
 * not a plain store). `onStart` runs on the main window of every run. A `portable`
 * copy is the program copied into a folder of its own beside the
 * `FTPeach.portable` marker, with the store files in `data` there. With
 * `realDialogs` it shows the real file dialogs, which the native tests answer.
 * `onPhaseEnd` runs on the main window just before a test ends a run itself
 * (`quit`, `kill`), while the window can still give up its trace.
 */
export async function launchApp(
  settings: Record<string, unknown> = {},
  store: Record<string, unknown> = {},
  onStart: (_page: Page) => Promise<void> = async () => {},
  portable = false,
  realDialogs = false,
  onPhaseEnd: (_page: Page) => Promise<void> = async () => {},
  timings: PhaseTimings = {},
  extraEnv: Record<string, string> = {},
): Promise<RunningApp> {
  if (!existsSync(APP_PATH)) {
    throw new Error(`${APP_PATH} is missing; run npm run build:packaged-smoke first`);
  }
  const profileStarted = performance.now();
  const base = mkdtempSync(path.join(tmpdir(), 'ftpeach-e2e-'));
  const profile = path.join(base, 'profile');
  const workDir = path.join(base, 'work');
  const savedDir = path.join(base, 'saved');
  const pickFile = path.join(base, 'pick.txt');
  const program = path.join(base, 'program');
  const exe = portable ? path.join(program, 'FTPeach.exe') : APP_PATH;
  if (portable) {
    mkdirSync(program);
    copyFileSync(APP_PATH, exe);
    writeFileSync(path.join(program, 'FTPeach.portable'), '');
  }
  const dataDir = portable ? path.join(program, 'data') : path.join(profile, 'Roaming', 'FTPeach');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(path.join(profile, 'Roaming'), { recursive: true });
  mkdirSync(path.join(profile, 'Local'), { recursive: true });
  mkdirSync(workDir);
  mkdirSync(savedDir);
  // An explicit language, so the run reads the same on any Windows display
  // language; everything else starts from the defaults unless the test says.
  // The window sits off screen and unfocused, where a finished transfer would
  // pop a Windows notification, so those are off.
  // Other store files, such as sites.json, are what a user saved earlier.
  const files = {
    'settings.json': { language: 'en', notifyOnTransferComplete: false, ...settings },
    ...store,
  };
  for (const [name, data] of Object.entries(files)) {
    writeFileSync(
      path.join(dataDir, name),
      typeof data === 'string' || Buffer.isBuffer(data)
        ? data
        : JSON.stringify({ schemaVersion: 1, data }),
    );
  }
  timings.profileSetupMs = performance.now() - profileStarted;

  let run: Partial<Run> = {};
  /**
   * Waits for the process, its debugging port and its WebView2 processes to
   * be gone, killing them if `force`. WebView2's storage and crashpad helpers
   * can outlive `FTPeach.exe` and its DevTools port, holding `EBWebView` open
   * across a relaunch or profile cleanup.
   */
  const closeBrowser = async (browser: Browser | undefined) => {
    if (!browser) return;
    await Promise.race([
      browser.close().catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 5_000)),
    ]);
  };
  const end = async (force: boolean, waitForWebviews = true) => {
    if (run.ended) return;
    const { child, cdpPort, browser, webviewDir } = run;
    if (force) {
      await closeBrowser(browser);
      delete run.browser;
      if (child) stop(child);
    }
    if (child) {
      await waitFor('the app to exit', async () => child.exitCode !== null || undefined, 30);
    }
    if (!force) {
      await closeBrowser(browser);
      delete run.browser;
    }
    child?.stdout?.destroy();
    child?.stderr?.destroy();
    const markers = [...(webviewDir ? [webviewDir] : []), ...(force ? [base] : [])];
    const killLingeringWebviews = async () => {
      if (markers.length === 0) return;
      const { processes: lingering } = queryWebviewsUsing(markers);
      if (lingering.length > 0) {
        killPids(lingering.map((info) => info.pid));
        await waitFor(
          'WebView2 processes to exit',
          async () => {
            const query = queryWebviewsUsing(markers);
            return !query.error && query.processes.length === 0 ? true : undefined;
          },
          15,
        );
      }
    };
    if (force && waitForWebviews) {
      await killLingeringWebviews();
    } else if (force && cdpPort && (await portOpen(cdpPort))) {
      // A detached WebView2 helper outlived taskkill /T and is still holding the debugging port.
      await killLingeringWebviews();
    }
    if (cdpPort) {
      await waitFor('the app to close', async () => !(await portOpen(cdpPort)) || undefined, 30);
    }
    if (!force && waitForWebviews && markers.length > 0) {
      try {
        await waitFor(
          'WebView2 processes to release the profile',
          async () => {
            const query = queryWebviewsUsing(markers);
            return !query.error && query.processes.length === 0 ? true : undefined;
          },
          15,
        );
      } catch {
        await killLingeringWebviews();
      }
    }
    run.ended = true;
  };
  const close = async (waitForWebviews = false) => {
    await end(true, waitForWebviews);
    const logs = appLogs(base, 200_000);
    const markers = [...(run.webviewDir ? [run.webviewDir] : []), base];
    // WebView2 lets go of its profile a moment after the process ends.
    let failure: unknown;
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        rmSync(base, { recursive: true, force: true });
        return logs;
      } catch (error) {
        failure = error;
        if (attempt === 2 || attempt === 8 || attempt === 14) {
          const { processes: lingering } = queryWebviewsUsing(markers);
          if (lingering.length > 0) killPids(lingering.map((info) => info.pid));
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    const holderQuery = queryProcesses(markers);
    const holders = holderQuery.error
      ? `(process query failed: ${holderQuery.error})`
      : holderQuery.processes
          .map(
            (info) => `pid=${info.pid} parent=${info.parentPid} ${info.name} ${info.commandLine}`,
          )
          .join('\n');
    // A profile left behind is a leak into the next run, never a pass.
    throw new Error(
      `Could not remove the test profile ${base}; its logs are still there${holders ? `\nProcesses still referencing the profile:\n${holders}` : ''}`,
      { cause: failure },
    );
  };
  const app: RunningApp = {
    page: undefined as unknown as Page,
    workDir,
    dataDir,
    localDir: portable
      ? path.join(dataDir, 'local')
      : path.join(profile, 'Local', 'com.smooveemaan.ftpeach'),
    profileDir: profile,
    exe,
    savedDir,
    pick: (picked) => writeFileSync(pickFile, picked ?? ''),
    otherWindow: async () => {
      const other = await waitFor(
        'another window',
        async () =>
          run
            .browser!.contexts()
            .flatMap((context) => context.pages())
            .find((page) => page !== app.page),
        30,
      );
      await confirmationsShown(run.child!.pid!);
      return other;
    },
    running: () => run.child?.exitCode === null,
    pid: () => run.child!.pid!,
    log: () => appLogs(base, 200_000),
    heldBack: () =>
      app
        .log()
        .split('\n')
        .filter((line) => line.includes(HELD_BACK))
        .map((line) => {
          expectedHeld.add(line);
          return line.replace(/.*held back opening (.*) outside FTPeach.*/, '$1');
        }),
    kill: async () => {
      await onPhaseEnd(app.page).catch(() => {});
      await end(true);
    },
    quit: async () => {
      await onPhaseEnd(app.page).catch(() => {});
      const { page } = app;
      await page.getByRole('menubar').getByRole('menuitem', { name: 'File', exact: true }).click();
      await page.getByRole('menuitem', { name: /^Quit( |$)/ }).click();
      await end(false);
    },
    relaunch: async () => {
      await end(false);
      run = {};
      app.page = await start(
        app.exe,
        app.profileDir,
        workDir,
        savedDir,
        pickFile,
        realDialogs,
        run,
        timings,
        extraEnv,
      );
      await onStart(app.page);
    },
    close: () => close(false),
    detach: async () => {
      await run.browser?.close();
      delete run.browser;
    },
    reattach: async () => {
      run.browser = await chromium.connectOverCDP(`http://127.0.0.1:${run.cdpPort}`, {
        timeout: CDP_CONNECT_TIMEOUT_MS,
      });
      app.page = await mainWindow(run.browser);
    },
  };
  try {
    app.page = await start(
      exe,
      profile,
      workDir,
      savedDir,
      pickFile,
      realDialogs,
      run,
      timings,
      extraEnv,
    );
    await onStart(app.page);
    return app;
  } catch (error) {
    // The start failing is the news; a profile it leaves is secondary.
    // Explicitly kill any WebView2 helpers from the failed start even if they
    // have not locked the profile directory yet, so a retry starts clean.
    await close(true).catch(() => {});
    throw error;
  }
}

/**
 * Every file and folder under a run's folder (work, saved, profile, a portable
 * program) with its size, and the SHA-256 of files up to a megabyte outside
 * WebView2's own data.
 */
export function inventory(root: string): string {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const full = path.join(entry.parentPath, entry.name);
      const relative = path.relative(root, full);
      if (entry.isDirectory()) return `${relative}\\`;
      try {
        const size = statSync(full).size;
        const hash =
          size <= 1 << 20 && !relative.includes('EBWebView')
            ? createHash('sha256').update(readFileSync(full)).digest('hex')
            : '';
        return `${relative} ${size} ${hash}`.trimEnd();
      } catch (error) {
        return `${relative} unreadable: ${(error as Error).message}`;
      }
    })
    .sort()
    .join('\n');
}

/**
 * Whether to record Playwright traces for this attempt. In CI with retries,
 * only retries pay the CDP screenshot/snapshot overhead; local runs and
 * single-attempt CI projects still trace. `FTPEACH_E2E_TRACE=1|0` overrides.
 */
export function shouldTrace(
  retry: number,
  retries: number,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (env.FTPEACH_E2E_TRACE === '1') return true;
  if (env.FTPEACH_E2E_TRACE === '0') return false;
  return Boolean(env.CI) && retries > 0 ? retry > 0 : true;
}

/**
 * The test API with `app`: the running application, with a trace of the last
 * run attached and the process and profile gone afterwards, a timed-out test
 * too. `test.use({ appSettings, appStore, appPortable, appRealDialogs })`
 * starts it with those settings and store files in its profile, as a portable
 * copy, or with the real file dialogs (see `launchApp`).
 */
export const test = base.extend<{
  appSettings: Record<string, unknown>;
  appStore: Record<string, unknown>;
  appEnv: Record<string, string>;
  appPortable: boolean;
  appRealDialogs: boolean;
  app: RunningApp;
}>({
  appSettings: [{}, { option: true }],
  appStore: [{}, { option: true }],
  appEnv: [{}, { option: true }],
  appPortable: [false, { option: true }],
  appRealDialogs: [false, { option: true }],
  app: async ({ appSettings, appStore, appEnv, appPortable, appRealDialogs }, use, testInfo) => {
    const timings: PhaseTimings = {};
    const trace = shouldTrace(testInfo.retry, testInfo.project.retries);
    let phase = 0;
    let held: string[];
    try {
      const app = await launchApp(
        appSettings,
        appStore,
        async (page) => {
          testInfo.annotations.push({
            type: 'browser-version',
            description: page.context().browser()!.version(),
          });
          if (trace) {
            await page.context().tracing.start({ screenshots: true, snapshots: true });
          }
        },
        appPortable,
        appRealDialogs,
        async (page) => {
          if (!trace) return;
          await timed(timings, 'tracingStopMs', () =>
            page
              .context()
              .tracing.stop({ path: testInfo.outputPath(`trace-phase-${++phase}.zip`) }),
          );
        },
        timings,
        appEnv,
      );
      try {
        await timed(timings, 'scenarioMs', () => use(app));
      } finally {
        const failed = testInfo.status !== testInfo.expectedStatus;
        let logs = '';
        try {
          if (failed) {
            await testInfo.attach('window', {
              body: await app.page.screenshot({ timeout: 5_000 }).catch(() => Buffer.alloc(0)),
              contentType: 'image/png',
            });
          }
          if (trace) {
            await timed(timings, 'tracingStopMs', () =>
              Promise.race([
                app.page
                  .context()
                  .tracing.stop({ path: testInfo.outputPath('trace.zip') })
                  .catch(() => {}),
                new Promise((resolve) => setTimeout(resolve, 10_000)),
              ]),
            );
          }
          // What the run left on disk, before close removes it.
          if (failed) {
            writeFileSync(
              testInfo.outputPath('files.txt'),
              inventory(path.dirname(app.profileDir)),
            );
            await testInfo.attach('files.txt', { path: testInfo.outputPath('files.txt') });
          }
        } finally {
          try {
            logs = await timed(timings, 'cleanupMs', () => app.close());
          } finally {
            // A file, so the CI artifact of test results carries it too — even if close threw.
            if (failed) {
              const finalLogs = logs || app.log();
              writeFileSync(testInfo.outputPath('app.log'), finalLogs);
              await testInfo.attach('app.log', { path: testInfo.outputPath('app.log') });
            }
          }
        }
        held = logs
          .split('\n')
          .filter((line) => line.includes(HELD_BACK) && !expectedHeld.has(line));
      }
    } finally {
      writeFileSync(
        testInfo.outputPath('timings.json'),
        JSON.stringify({ test: testInfo.title, ...timings }, null, 2),
      );
    }
    // The test build holds back a program, Explorer or Windows' Open with
    // chooser that would come up on the screen; a test that set one off, say
    // by a double click it did not mean, fails.
    if (held.length > 0) {
      throw new Error(`The test opened something outside FTPeach:\n${held.join('\n')}`);
    }
  },
});
