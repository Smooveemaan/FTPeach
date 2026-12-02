import { afterEach, describe, expect, test, vi } from 'vitest';
import { installConsoleForwarding } from '../../../src/platform/consoleForwarding.ts';

describe('installConsoleForwarding', () => {
  const originalError = console.error;
  const originalWarn = console.warn;

  afterEach(() => {
    console.error = originalError;
    console.warn = originalWarn;
    vi.restoreAllMocks();
  });

  test('forwards console.error, console.warn, window error and unhandledrejection, and restores everything on teardown', () => {
    const nativeError = vi.fn();
    const nativeWarn = vi.fn();
    console.error = nativeError;
    console.warn = nativeWarn;

    const sent: Array<{ command: string; args: Record<string, unknown> }> = [];
    const invoke = vi.fn(async (command: string, args: Record<string, unknown>) => {
      sent.push({ command, args });
    });

    const uninstall = installConsoleForwarding(invoke);

    console.warn('disk almost full', 95);
    console.error('upload failed');
    expect(nativeWarn).toHaveBeenCalledWith('disk almost full', 95);
    expect(nativeError).toHaveBeenCalledWith('upload failed');

    const runtimeErr = new Error('boom');
    runtimeErr.stack = 'Error: boom';
    window.dispatchEvent(new ErrorEvent('error', { error: runtimeErr, message: 'fallback' }));
    window.dispatchEvent(new ErrorEvent('error', { message: 'script load failed' }));

    const rejection = new Event('unhandledrejection') as PromiseRejectionEvent;
    Object.defineProperty(rejection, 'reason', { value: 'network dropped' });
    window.dispatchEvent(rejection);

    expect(sent).toEqual([
      {
        command: 'plugin:log|log',
        args: { level: 4, message: 'disk almost full 95', location: 'console' },
      },
      {
        command: 'plugin:log|log',
        args: { level: 5, message: 'upload failed', location: 'console' },
      },
      {
        command: 'plugin:log|log',
        args: { level: 5, message: 'Error: boom', location: 'console' },
      },
      {
        command: 'plugin:log|log',
        args: { level: 5, message: 'script load failed', location: 'console' },
      },
      {
        command: 'plugin:log|log',
        args: { level: 5, message: 'Unhandled rejection: network dropped', location: 'console' },
      },
    ]);

    uninstall();
    expect(console.error).toBe(nativeError);
    expect(console.warn).toBe(nativeWarn);

    const beforeCount = sent.length;
    console.error('after teardown');
    console.warn('after teardown');
    window.dispatchEvent(new ErrorEvent('error', { message: 'ignored' }));
    window.dispatchEvent(rejection);
    expect(sent).toHaveLength(beforeCount);
  });

  test('guards against re-entrant loops and swallows failing invoke calls', () => {
    console.error = vi.fn();
    console.warn = vi.fn();

    let calls = 0;
    const invoke = vi.fn(() => {
      calls += 1;
      // Simulate an IPC layer that logs back to console.error and rejects.
      console.error('nested failure from invoke');
      return Promise.reject(new Error('ipc unavailable'));
    });

    const uninstall = installConsoleForwarding(invoke);
    try {
      expect(() => console.error('outer failure')).not.toThrow();
      expect(calls).toBe(1);
    } finally {
      uninstall();
    }
  });
});
