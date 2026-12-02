import type React from 'react';
import { useLayoutEffect, useRef, useState } from 'react';
import type { ListImperativeAPI } from 'react-window';

export type VirtualListHandle = ListImperativeAPI;

export interface VirtualizedFileListModel {
  viewportRef: React.RefObject<HTMLDivElement | null>;
  rowProbeRef: React.RefObject<HTMLDivElement | null>;
  listRef: React.RefObject<VirtualListHandle | null>;
  viewportSize: { width: number; height: number };
  rowHeight: number;
}

export default function useVirtualizedFileList(isVirtualized: boolean): VirtualizedFileListModel {
  const viewportRef = useRef<HTMLDivElement>(null);
  const rowProbeRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<VirtualListHandle>(null);
  const [viewportSize, setViewportSize] = useState({ width: 0, height: 0 });
  const [rowHeight, setRowHeight] = useState(28);

  useLayoutEffect(() => {
    const probe = rowProbeRef.current;
    if (!probe) return;
    const measure = () => {
      const dpr = window.devicePixelRatio || 1;
      const h = Math.round(probe.getBoundingClientRect().height * dpr) / dpr;
      if (h > 0) setRowHeight((prev) => (Math.abs(prev - h) > 0.5 ? h : prev));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(probe);
    return () => ro.disconnect();
  }, []);

  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const update = (width: number, height: number) => {
      setViewportSize((prev) =>
        prev.width === width && prev.height === height ? prev : { width, height },
      );
    };
    // Measure synchronously before paint so react-window never mounts a 0×0
    // scroll container while waiting for the first ResizeObserver callback.
    const rect = el.getBoundingClientRect();
    update(rect.width, rect.height);
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      update(entry.contentRect.width, entry.contentRect.height);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [isVirtualized]);

  return { viewportRef, rowProbeRef, listRef, viewportSize, rowHeight };
}
