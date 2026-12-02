import { vi } from 'vitest';

export interface TextMetricsSpy {
  measureText: ReturnType<typeof vi.fn<(_text: string) => TextMetrics>>;
  restore: () => void;
}

/**
 * Installs a deterministic 2D canvas `measureText` implementation in jsdom so
 * column-width calculations can assert exact pixel math against font/text.
 */
export function withTextMetrics(
  measure: (_text: string, _font: string, _letterSpacing: string) => number = (text) =>
    text.length * 10,
): TextMetricsSpy {
  const state = { font: '', letterSpacing: '0px' };
  const measureText = vi.fn(
    (text: string) => ({ width: measure(text, state.font, state.letterSpacing) }) as TextMetrics,
  );
  const context = {
    get font() {
      return state.font;
    },
    set font(value: string) {
      state.font = value;
    },
    get letterSpacing() {
      return state.letterSpacing;
    },
    set letterSpacing(value: string) {
      state.letterSpacing = value;
    },
    measureText,
  } as unknown as CanvasRenderingContext2D;
  const spy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context);
  return {
    measureText,
    restore: () => spy.mockRestore(),
  };
}
