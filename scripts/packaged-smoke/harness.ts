import { spawn } from 'node:child_process';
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
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(scriptDirectory, '..', '..');

/** The debug executable produced by `npm run build:packaged-smoke`. */
export function smokeAppPath(platform = process.platform) {
  return path.join(
    REPO_ROOT,
    '.tools',
    'smoke-target',
    'debug',
    platform === 'win32' ? 'FTPeach.exe' : 'FTPeach',
  );
}

const APP_PATH = smokeAppPath();

/** Environment that keeps the smoke profile out of the user's real folders. */
export function smokeProfileEnvironment(
  profile: string,
  platform = process.platform,
  portable = false,
) {
  if (platform !== 'win32') {
    return {
      HOME: profile,
      // The smoke edit-recovery override reads LOCALAPPDATA on every OS.
      LOCALAPPDATA: profile,
      XDG_CONFIG_HOME: path.join(profile, 'config'),
      XDG_DATA_HOME: path.join(profile, 'data'),
      XDG_CACHE_HOME: path.join(profile, 'cache'),
      XDG_STATE_HOME: path.join(profile, 'state'),
    };
  }
  return {
    APPDATA: profile,
    LOCALAPPDATA: profile,
    // An installed copy's WebView2 profile would otherwise go to the real
    // one; a portable copy names its own, which this would override.
    ...(portable ? {} : { WEBVIEW2_USER_DATA_FOLDER: path.join(profile, 'webview2') }),
  };
}

/**
 * Copies `ftpeach-app.log` out of `isolatedRoot` before cleanup deletes the
 * temporary run folder, so a smoke failure leaves its backend log behind.
 */
export function saveSmokeFailureLog(
  isolatedRoot: string,
  portable: boolean,
  destinationDir = path.join(REPO_ROOT, 'test-results', 'packaged-smoke'),
): string | null {
  try {
    const found = findAppLog(isolatedRoot);
    if (!found) return null;
    mkdirSync(destinationDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const mode = portable ? 'portable' : 'installed';
    const target = path.join(destinationDir, `packaged-smoke-${mode}-${stamp}-ftpeach-app.log`);
    copyFileSync(found, target);
    return target;
  } catch {
    return null;
  }
}

function findAppLog(root: string): string | null {
  if (!existsSync(root)) return null;
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isFile() && entry.name === 'ftpeach-app.log') return full;
    if (entry.isDirectory()) {
      const nested = findAppLog(full);
      if (nested) return nested;
    }
  }
  return null;
}

/** What a portable copy must have put beside the program by the time it exits. */
const PORTABLE_DATA = ['settings.json', 'tabs.json', 'local', 'webview'];

/**
 * The real profile folders, as this process sees them. Tauri and WebView2 find
 * theirs through the Windows known-folder API, which the APPDATA and
 * LOCALAPPDATA given to the smoke run do not change.
 */
const REAL_PROFILE = [process.env.APPDATA, process.env.LOCALAPPDATA].filter(
  (folder): folder is string => Boolean(folder),
);

/**
 * Every entry of the real profile folders named after FTPeach, with each
 * file's size and time, so a portable run that wrote there shows.
 */
function realProfileTraces(): string[] {
  return REAL_PROFILE.flatMap((root) =>
    readdirSync(root)
      .filter((name) => /ftpeach|smooveemaan/i.test(name))
      .flatMap((name) => {
        const top = path.join(root, name);
        const entries = statSync(top).isDirectory()
          ? (readdirSync(top, { recursive: true }) as string[]).map((entry) =>
              path.join(top, entry),
            )
          : [];
        return [top, ...entries].map((entry) => {
          try {
            const { size, mtimeMs } = statSync(entry);
            return `${entry} ${size} ${mtimeMs}`;
          } catch {
            return `${entry} gone`;
          }
        });
      }),
  );
}

/**
 * Runs the smoke build with an isolated profile. With `portable`, the build is
 * copied into a folder of its own with the `FTPeach.portable` marker; its data
 * must then land in `data` beside it and the profile must stay empty.
 */
export async function runPackagedSmoke({ portable = false, timeoutMs = 30_000 } = {}) {
  const isolatedRoot = mkdtempSync(path.join(tmpdir(), 'ftpeach-smoke-'));
  const profile = path.join(isolatedRoot, 'profile');
  const program = path.join(isolatedRoot, 'program');
  mkdirSync(profile);
  let appPath = APP_PATH;
  if (portable) {
    mkdirSync(program);
    appPath = path.join(program, 'FTPeach.exe');
    copyFileSync(APP_PATH, appPath);
    writeFileSync(path.join(program, 'FTPeach.portable'), '');
  }
  const resultPath = path.join(isolatedRoot, 'result.txt');
  const tracesBefore = portable ? realProfileTraces() : [];
  const child = spawn(appPath, [], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      ...smokeProfileEnvironment(profile, process.platform, portable),
      FTPEACH_SMOKE_TEST: '1',
      FTPEACH_SMOKE_RESULT: resultPath,
    },
    stdio: process.env.TAURI_DRIVER_DEBUG ? 'inherit' : 'ignore',
  });

  try {
    const deadline = Date.now() + timeoutMs;
    let lastPhase = 'process-started';
    let successReported = false;
    while (Date.now() < deadline) {
      if (existsSync(resultPath)) {
        const result = readFileSync(resultPath, 'utf8');
        if (result) {
          lastPhase = result;
          if (result === 'ok') successReported = true;
          if (['setup-started', 'window-built', 'backend-ready'].includes(result)) {
            await new Promise((resolve) => setTimeout(resolve, 100));
            continue;
          }
          if (!successReported) throw new Error(result);
        }
      }
      if (child.exitCode !== null) {
        if (successReported && child.exitCode === 0) {
          if (portable) assertPortableData(program, profile, tracesBefore);
          return;
        }
        throw new Error(`FTPeach smoke process exited early with code ${child.exitCode}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(
      `packaged smoke test timed out after ${timeoutMs} ms (last phase: ${lastPhase})`,
    );
  } catch (error) {
    if (child.exitCode === null) child.kill();
    const saved = saveSmokeFailureLog(isolatedRoot, portable);
    if (saved) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`${message} (saved app log: ${saved})`, { cause: error });
    }
    throw error;
  } finally {
    if (child.exitCode === null) child.kill();
    await removeWhenReleased(isolatedRoot);
  }
}

/**
 * WebView2 holds its profile for a moment after the process is gone. The
 * waiting is done here because `rmSync` does not retry the EPERM that gives,
 * whatever `maxRetries` says.
 */
async function removeWhenReleased(directory: string) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      rmSync(directory, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === 50) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

function assertPortableData(program: string, profile: string, tracesBefore: string[]) {
  const data = path.join(program, 'data');
  const missing = PORTABLE_DATA.filter((name) => !existsSync(path.join(data, name)));
  if (missing.length > 0) {
    throw new Error(`the portable copy did not store ${missing.join(', ')} in ${data}`);
  }
  const leaked = readdirSync(profile);
  if (leaked.length > 0) {
    throw new Error(`the portable copy wrote to the Windows profile: ${leaked.join(', ')}`);
  }
  const before = new Set(tracesBefore);
  const changed = realProfileTraces().filter((trace) => !before.has(trace));
  if (changed.length > 0) {
    throw new Error(
      `the portable copy wrote to the real Windows profile:\n${changed.slice(0, 20).join('\n')}`,
    );
  }
}
