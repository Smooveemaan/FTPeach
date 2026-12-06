import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildTerminalTheme } from '../../../src/features/terminal/index.ts';

function relativeLuminance(hex: string): number {
  const digits = hex.replace('#', '');
  const [r, g, b] = [
    Number.parseInt(digits.slice(0, 2), 16),
    Number.parseInt(digits.slice(2, 4), 16),
    Number.parseInt(digits.slice(4, 6), 16),
  ].map((channel) => {
    const srgb = channel / 255;
    return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

describe('buildTerminalTheme', () => {
  it('derives chrome colors and rgba selection from CSS variables without color-mix', () => {
    const darkVars: Record<string, string> = {
      '--bg-base': '#101010',
      '--bg-panel': '#181818',
      '--bg-raised': '#222222',
      '--text-primary': '#f0f0f0',
      '--text-secondary': '#cccccc',
      '--text-faint': '#777777',
      '--accent-primary': '#ff9966',
      '--accent-primary-border': 'color-mix(in srgb, #ff9966 26%, transparent)',
    };
    const dark = buildTerminalTheme((name) => darkVars[name] ?? '', false);
    assert.equal(dark.background, '#101010');
    assert.equal(dark.foreground, '#f0f0f0');
    assert.equal(dark.cursor, '#ff9966');
    assert.equal(dark.cursorAccent, '#101010');
    assert.equal(dark.black, '#222222');
    assert.equal(dark.white, '#cccccc');
    assert.equal(dark.brightWhite, '#f0f0f0');
    assert.equal(dark.selectionBackground, 'rgba(255, 153, 102, 0.32)');
    assert.equal(dark.selectionInactiveBackground, 'rgba(255, 153, 102, 0.16)');

    const lightVars: Record<string, string> = {
      '--bg-base': '#f2f0ed',
      '--bg-panel': '#faf9f7',
      '--bg-raised': '#e2ded8',
      '--text-primary': '#27231f',
      '--text-secondary': '#5e5750',
      '--text-faint': '#6d665e',
      '--accent-primary': '#ff9966',
    };
    const light = buildTerminalTheme((name) => lightVars[name] ?? '', true);
    assert.equal(light.black, '#27231f');
    assert.equal(light.white, '#e2ded8');
    assert.equal(light.brightWhite, '#faf9f7');
    assert.equal(light.selectionBackground, 'rgba(255, 153, 102, 0.35)');
    assert.equal(light.selectionInactiveBackground, 'rgba(255, 153, 102, 0.18)');
  });

  it('uses distinct light and dark fallbacks with high black/white TUI contrast', () => {
    const dark = buildTerminalTheme(() => '', false);
    const light = buildTerminalTheme(() => '', true);
    assert.notEqual(dark.background, light.background);
    assert.notEqual(dark.foreground, light.foreground);
    assert.notEqual(dark.blue, light.blue);
    assert.notEqual(dark.brightBlue, light.brightBlue);
    assert.equal(light.black, light.foreground);
    assert.notEqual(light.black, light.brightWhite);
    assert.notEqual(light.black, light.white);
    assert.ok(contrastRatio(light.black, light.brightWhite) >= 7);
    assert.ok(contrastRatio(light.black, light.white) >= 4.5);
    assert.ok(contrastRatio(dark.black, dark.brightWhite) >= 7);
    assert.ok(contrastRatio(dark.black, dark.white) >= 4.5);
  });

  it('applies canonical ANSI-16 palettes for community color schemes', () => {
    const baseDark = buildTerminalTheme(() => '', false, 'peach');
    const draculaDark = buildTerminalTheme(() => '', false, 'dracula');
    const catppuccinDark = buildTerminalTheme(() => '', false, 'catppuccin');
    const catppuccinLight = buildTerminalTheme(() => '', true, 'catppuccin');
    const nordDark = buildTerminalTheme(() => '', false, 'nord');
    const solarizedDark = buildTerminalTheme(() => '', false, 'solarized');

    assert.equal(draculaDark.blue, '#bd93f9');
    assert.equal(catppuccinDark.blue, '#89b4fa');
    assert.equal(catppuccinLight.blue, '#1e66f5');
    assert.equal(nordDark.blue, '#81a1c1');
    assert.equal(solarizedDark.blue, '#268bd2');
    assert.notEqual(baseDark.blue, draculaDark.blue);
  });
});
