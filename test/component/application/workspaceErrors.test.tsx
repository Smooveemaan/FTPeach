import { useEffect, useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import Workspace from '../../../src/app/Workspace.tsx';
import type { WorkspaceProps } from '../../../src/app/Workspace.tsx';
import ErrorBoundary from '../../../src/components/ErrorBoundary.tsx';
import type { LogEntry } from '../../../src/shared/logEntry.ts';

let emitLiveLog: ((_entry: LogEntry) => void) | null = null;

vi.mock('../../../src/i18n/index.ts', () => ({ default: { t: (key: string) => key } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../../../src/features/transfers/ui.ts', () => ({
  TransferQueue: () => {
    if (failure === 'queue') throw new Error('queue render failed');
    return <Counter name="queue" />;
  },
}));
vi.mock('../../../src/features/logs/ui.ts', () => ({
  LogPanel: ({ lines }: { lines: readonly LogEntry[] }) => {
    if (failure === 'log') throw new Error('log render failed');
    return (
      <>
        <Counter name="log" />
        <span data-testid="log-count">{lines.length}</span>
      </>
    );
  },
}));
vi.mock('../../../src/features/logs/index.ts', () => ({
  useLogLines: (enabled: boolean) => {
    const [lines, setLines] = useState<readonly LogEntry[]>([]);
    useEffect(() => {
      if (!enabled) return undefined;
      emitLiveLog = (entry) => setLines((previous) => [...previous, entry]);
      return () => {
        emitLiveLog = null;
      };
    }, [enabled]);
    return { lines, clear: () => setLines([]) };
  },
}));
vi.mock('../../../src/app/StatusBar.tsx', () => ({ default: () => <span>status bar</span> }));

let failure: 'a' | 'b' | 'queue' | 'log' | null = null;
// React deliberately rethrows render failures through the window in development.
// Suppress only these injected failures, leaving unexpected test errors visible.
function handleExpectedError(event: ErrorEvent) {
  if (
    /^(a render failed|b render failed|queue render failed|log render failed|root failure)$/.test(
      event.message,
    )
  ) {
    event.preventDefault();
  }
}
beforeEach(() => window.addEventListener('error', handleExpectedError));
function Counter({ name }: { name: string }) {
  const [count, setCount] = useState(0);
  return (
    <button onClick={() => setCount(count + 1)}>
      {name}: {count}
    </button>
  );
}

function props(narrow = false): WorkspaceProps {
  const noop = () => {};
  return {
    effectivePaneOrientation: 'horizontal',
    showLocalPane: true,
    showRemotePane: true,
    panesRef: { current: null },
    splitRatio: 0.5,
    resizing: false,
    startResize: noop,
    resetSplitRatio: noop,
    renderPane: (id) => {
      if (failure === id) throw new Error(`${id} render failed`);
      return <Counter name={id} />;
    },
    dragMove: {
      startDrag: noop,
      cancelDrag: noop,
      ghostRef: { current: null },
      dragInfo: null,
      dropMenu: null,
      closeDropMenu: noop,
    },
    statusBar: {
      status: 'idle',
      paneOrientation: 'horizontal',
      leftCount: 0,
      rightCount: 0,
      leftSelectedCount: 0,
      rightSelectedCount: 0,
      syncBrowsing: false,
      connectionVisualState: 'idle',
      hasActiveTransfers: false,
      activeTransfersCount: 0,
      hasPausedTransfers: false,
    },
    transferLogSection: {
      windowNarrow: narrow,
      showTransferQueue: true,
      logEnabled: true,
      resizingSection: null,
      startSectionResize: () => noop,
      resetSectionHeight: () => noop,
      transferLogRef: { current: null },
      transferQueueHeight: 200,
      logPanelHeight: 200,
      transferManuallyResized: false,
      logManuallyResized: false,
      transferLogSplitRatio: 0.5,
      resizingTransferLog: false,
      startTransferLogResize: noop,
      resetTransferLogSplitRatio: noop,
      transfersEmpty: false,
      transfer: {
        onRetry: noop,
        onPause: noop,
        onStop: noop,
        onClearCompleted: noop,
        connectionLabels: new Map(),
        columnWidths: {},
        onColumnWidthsChange: noop,
        columnOrder: [],
        onColumnOrderChange: noop,
      },
      log: {
        activeConnectionIds: new Set(),
        connectionLabels: new Map(),
        showTimestamps: false,
        formatTime: { time: String, dateTime: String },
      },
    },
  };
}

afterEach(() => {
  window.removeEventListener('error', handleExpectedError);
  failure = null;
  emitLiveLog = null;
  vi.restoreAllMocks();
});

describe('workspace render failures', () => {
  test.each(['a', 'b', 'queue', 'log'] as const)(
    'isolates %s and retries without resetting siblings',
    async (zone) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const workspace = props();
      const view = render(
        <ErrorBoundary>
          <Workspace {...workspace} />
        </ErrorBoundary>,
      );
      await screen.findByRole('button', { name: 'log: 0' });
      const siblings = ['a', 'b', 'queue', 'log'].filter((name) => name !== zone);
      for (const name of siblings)
        fireEvent.click(screen.getByRole('button', { name: `${name}: 0` }));
      failure = zone;
      view.rerender(
        <ErrorBoundary>
          <Workspace {...workspace} />
        </ErrorBoundary>,
      );
      expect(screen.getAllByRole('alert')).toHaveLength(1);
      expect(screen.queryByRole('button', { name: 'errorBoundary.reload' })).toBeNull();
      for (const name of siblings) {
        fireEvent.click(screen.getByRole('button', { name: `${name}: 1` }));
        expect(screen.getByRole('button', { name: `${name}: 2` })).toBeTruthy();
      }
      failure = null;
      fireEvent.click(screen.getByRole('button', { name: 'paneMenu.refresh' }));
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.getByRole('button', { name: `${zone}: 0` })).toBeTruthy();
      for (const name of siblings)
        expect(screen.getByRole('button', { name: `${name}: 2` })).toBeTruthy();
    },
  );

  test.each(['queue', 'log'] as const)('isolates %s in narrow layout as well', async (zone) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    failure = zone;
    render(<Workspace {...props(true)} />);
    expect(await screen.findByRole('alert')).toBeTruthy();
    for (const name of ['a', 'b', 'queue', 'log'].filter((item) => item !== zone)) {
      fireEvent.click(await screen.findByRole('button', { name: `${name}: 0` }));
      expect(screen.getByRole('button', { name: `${name}: 1` })).toBeTruthy();
    }
  });

  test('retains the root fallback for failures outside local zones', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    function Broken(): never {
      throw new Error('root failure');
    }
    render(
      <ErrorBoundary>
        <Broken />
      </ErrorBoundary>,
    );
    expect(screen.getByRole('button', { name: 'errorBoundary.reload' })).toBeTruthy();
  });
});

test('live log updates inside TransferLogSection do not re-render sibling file panes', async () => {
  const renderPane = vi.fn((id: 'a' | 'b') => <Counter name={id} />);
  const workspace = { ...props(), renderPane };
  render(<Workspace {...workspace} />);
  await screen.findByTestId('log-count');
  expect(renderPane).toHaveBeenCalledTimes(2);
  renderPane.mockClear();

  act(() => {
    emitLiveLog?.({ seq: 1, line: '220 Ready', kind: 'status', ts: 1, connectionId: 'c1' });
    emitLiveLog?.({ seq: 2, line: 'USER anonymous', kind: 'cmd', ts: 2, connectionId: 'c1' });
  });

  expect(screen.getByTestId('log-count').textContent).toBe('2');
  expect(renderPane).not.toHaveBeenCalled();
});

test.each([false, true])('layout reset clears Transfers local state in narrow=%s', (narrow) => {
  const workspace = props(narrow);
  const view = render(<Workspace {...workspace} />);
  fireEvent.click(screen.getByRole('button', { name: 'queue: 0' }));
  fireEvent.click(screen.getByRole('button', { name: 'a: 0' }));
  view.rerender(
    <Workspace
      {...workspace}
      transferLogSection={{
        ...workspace.transferLogSection,
        transfer: { ...workspace.transferLogSection.transfer, layoutVersion: 1 },
      }}
    />,
  );
  expect(screen.getByRole('button', { name: 'queue: 0' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'a: 1' })).toBeTruthy();
  view.unmount();
});
