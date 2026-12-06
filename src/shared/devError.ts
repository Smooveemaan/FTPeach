export type DevErrorTarget = 'app' | 'pane-a' | 'pane-b' | 'sites' | 'settings';

interface DevErrorPayload {
  target?: unknown;
  message?: unknown;
}

type DevErrorListener = (payload: { target: string; message: string }) => void;

let listeners: Set<DevErrorListener> | undefined;

/**
 * Subscribes a UI surface to simulated errors sent by `npm run dev:error`.
 * Compiles down to a no-op in production builds (`import.meta.env.DEV === false`).
 */
export function subscribeDevError(
  target: DevErrorTarget,
  onMessage: (message: string) => void,
): () => void {
  if (!import.meta.env.DEV || !import.meta.hot) return () => {};
  if (!listeners) {
    listeners = new Set();
    import.meta.hot.on('ftpeach:dev-error', (payload: DevErrorPayload) => {
      if (typeof payload.target !== 'string' || typeof payload.message !== 'string') return;
      const event = { target: payload.target, message: payload.message };
      for (const listener of listeners ?? []) listener(event);
    });
  }
  const listener: DevErrorListener = (payload) => {
    if (payload.target === 'clear') {
      onMessage('');
    } else if (payload.target === target || payload.target === 'all') {
      onMessage(payload.message);
    }
  };
  listeners.add(listener);
  return () => {
    listeners?.delete(listener);
  };
}
