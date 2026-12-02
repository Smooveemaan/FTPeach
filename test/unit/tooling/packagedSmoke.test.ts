import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  saveSmokeFailureLog,
  smokeAppPath,
  smokeProfileEnvironment,
} from '../../../scripts/packaged-smoke/harness.ts';

test('the smoke harness launches the executable name of each desktop platform', () => {
  for (const platform of ['linux', 'darwin'] as const) {
    assert.equal(path.basename(smokeAppPath(platform)), 'FTPeach');
  }
  assert.equal(path.basename(smokeAppPath('win32')), 'FTPeach.exe');
});

test('Unix smoke data is isolated through HOME and the XDG folders', () => {
  const profile = path.join(path.sep, 'tmp', 'smoke-profile');
  assert.deepEqual(smokeProfileEnvironment(profile, 'linux'), {
    HOME: profile,
    LOCALAPPDATA: profile,
    XDG_CONFIG_HOME: path.join(profile, 'config'),
    XDG_DATA_HOME: path.join(profile, 'data'),
    XDG_CACHE_HOME: path.join(profile, 'cache'),
    XDG_STATE_HOME: path.join(profile, 'state'),
  });
  assert.deepEqual(smokeProfileEnvironment(profile, 'darwin'), {
    HOME: profile,
    LOCALAPPDATA: profile,
    XDG_CONFIG_HOME: path.join(profile, 'config'),
    XDG_DATA_HOME: path.join(profile, 'data'),
    XDG_CACHE_HOME: path.join(profile, 'cache'),
    XDG_STATE_HOME: path.join(profile, 'state'),
  });
});

test('Windows keeps its existing profile and WebView2 isolation', () => {
  const profile = path.join('C:', 'smoke-profile');
  assert.deepEqual(smokeProfileEnvironment(profile, 'win32'), {
    APPDATA: profile,
    LOCALAPPDATA: profile,
    WEBVIEW2_USER_DATA_FOLDER: path.join(profile, 'webview2'),
  });
  assert.deepEqual(smokeProfileEnvironment(profile, 'win32', true), {
    APPDATA: profile,
    LOCALAPPDATA: profile,
  });
});

test('saveSmokeFailureLog copies ftpeach-app.log before cleanup and returns null when absent', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ftpeach-smoke-log-test-'));
  const dest = path.join(root, 'out');
  try {
    assert.equal(saveSmokeFailureLog(path.join(root, 'empty'), true, dest), null);
    const logDir = path.join(root, 'run', 'program', 'data', 'logs');
    mkdirSync(logDir, { recursive: true });
    writeFileSync(path.join(logDir, 'ftpeach-app.log'), 'shutdown flush line\n');
    const saved = saveSmokeFailureLog(path.join(root, 'run'), true, dest);
    assert.ok(saved && saved.startsWith(dest) && saved.endsWith('-ftpeach-app.log'));
    assert.equal(readFileSync(saved, 'utf8'), 'shutdown flush line\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
