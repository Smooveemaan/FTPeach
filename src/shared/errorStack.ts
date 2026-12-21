export interface ErrorStackAction {
  id: string;
  label: string;
  icon?: 'retry' | undefined;
  onClick: () => void;
  tooltip?: string | undefined;
}

export interface ErrorStackItem {
  id: number;
  text: string;
  /** Epoch milliseconds when the error occurred, shown beside the message. */
  timestamp?: number | undefined;
  actions?: readonly ErrorStackAction[] | undefined;
}

export const MAX_ERROR_STACK = 10;

let nextErrorStackId = 0;

/**
 * Prepends `text` onto a bounded error stack (newest first).
 * Empty text clears the stack; repeating the current top message is a no-op;
 * repeating an older message lifts it back to the top with a fresh id.
 */
export function pushErrorItem(
  stack: readonly ErrorStackItem[],
  text: string,
  maxItems = MAX_ERROR_STACK,
  timestamp = Date.now(),
): ErrorStackItem[] {
  if (!text) return [];
  if (stack[0]?.text === text) return stack as ErrorStackItem[];
  return [
    { id: ++nextErrorStackId, text, timestamp },
    ...stack.filter((item) => item.text !== text),
  ].slice(0, maxItems);
}

/** Removes one item by `id`, or clears the entire stack when `id` is omitted. */
export function dismissErrorItem(stack: readonly ErrorStackItem[], id?: number): ErrorStackItem[] {
  if (id === undefined) return [];
  return stack.filter((item) => item.id !== id);
}
