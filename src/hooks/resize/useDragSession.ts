import { useEffect } from 'react';
import { getInterfaceScale } from '../../platform/interfaceScale.ts';

export interface DragMove {
  event: MouseEvent;
  clientX: number;
  clientY: number;
  scale: number;
}

interface DragHandlers {
  onMove: (move: DragMove) => void;
  onEnd: () => void;
}

interface DragSessionOptions {
  active: boolean;
  cursor: string;
  createHandlers: () => DragHandlers;
  dependencies: readonly unknown[];
}

export function useDragSession({
  active,
  cursor,
  createHandlers,
  dependencies,
}: DragSessionOptions): void {
  useEffect(() => {
    if (!active) return undefined;
    const handlers = createHandlers();
    const previousCursor = document.body.style.cursor;
    const previousUserSelect = document.body.style.userSelect;
    document.body.style.cursor = cursor;
    document.body.style.userSelect = 'none';
    document.body.classList.add('resize-active');

    let ended = false;
    const onMove = (event: MouseEvent) => {
      if (ended) return;
      const scale = getInterfaceScale();
      handlers.onMove({
        event,
        clientX: event.clientX / scale,
        clientY: event.clientY / scale,
        scale,
      });
    };
    const onEnd = () => {
      if (ended) return;
      ended = true;
      handlers.onEnd();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onEnd();
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onEnd);
    window.addEventListener('blur', onEnd);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousUserSelect;
      document.body.classList.remove('resize-active');
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onEnd);
      window.removeEventListener('blur', onEnd);
      document.removeEventListener('keydown', onKeyDown, true);
    };
    // The caller controls the drag snapshot explicitly. In particular, resize
    // hooks intentionally keep selected values stale for one drag session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, cursor, ...dependencies]);
}
