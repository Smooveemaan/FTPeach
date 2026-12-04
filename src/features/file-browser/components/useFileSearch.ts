import type { MutableRefObject, RefObject } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';

export interface FileSearchHandle {
  focus: () => void;
  toggle: () => void;
}
interface FileSearchOptions {
  currentPath: string;
  externalRef?: MutableRefObject<FileSearchHandle | null> | null | undefined;
  value?: string | undefined;
  onChange?: ((value: string) => void) | undefined;
}

export interface FileSearchModel {
  text: string;
  setText: (value: string) => void;
  open: boolean;
  setOpen: (open: boolean) => void;
  inputRef: RefObject<HTMLInputElement | null>;
  close: () => void;
}

export default function useFileSearch({
  currentPath,
  externalRef,
  value,
  onChange,
}: FileSearchOptions): FileSearchModel {
  const [localText, setLocalText] = useState('');
  const controlled = value !== undefined && onChange !== undefined;
  const text = controlled ? value : localText;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const setText = useCallback(
    (next: string) => {
      if (controlled) onChangeRef.current?.(next);
      else setLocalText(next);
    },
    [controlled],
  );
  const [open, setOpen] = useState(() => Boolean(value));
  const inputRef = useRef<HTMLInputElement>(null);
  const close = useCallback(() => {
    setOpen(false);
    setText('');
    inputRef.current?.blur();
  }, [setText]);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  useEffect(() => {
    if (!externalRef) return;
    externalRef.current = {
      focus: () => setOpen(true),
      toggle: () => (open ? close() : setOpen(true)),
    };
  }, [externalRef, open, close]);

  const previousPathRef = useRef(currentPath);
  useEffect(() => {
    if (previousPathRef.current === currentPath) return;
    previousPathRef.current = currentPath;
    setText('');
  }, [currentPath, setText]);

  return { text, setText, open, setOpen, inputRef, close };
}
