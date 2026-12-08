import { render } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { useAppEffects } from '../../../src/app/useAppEffects.ts';
import type { SettingsState } from '../../../src/features/settings/index.ts';

let systemThemeListener: ((_theme: 'dark' | 'light') => void) | null = null;

vi.mock('../../../src/platform/systemTheme.ts', () => ({
  observeSystemTheme: vi.fn((apply: (_theme: 'dark' | 'light') => void) => {
    systemThemeListener = apply;
    apply('dark');
    return () => {
      systemThemeListener = null;
    };
  }),
}));

vi.mock('../../../src/platform/windowFrame.ts', () => ({
  applyWindowTheme: vi.fn(),
}));

vi.mock('../../../src/features/terminal/index.ts', () => ({
  terminalStore: {
    updateTheme: vi.fn(),
    setFontSize: vi.fn(),
  },
}));

vi.mock('../../../src/i18n/index.ts', () => ({
  changeLanguage: vi.fn(() => Promise.resolve()),
}));

vi.mock('../../../src/platform/interfaceScale.ts', () => ({
  applyInterfaceScale: vi.fn(() => Promise.resolve()),
}));

vi.mock('../../../src/platform/api/index.ts', () => ({
  api: {
    app: {
      doubleClickTime: vi.fn(() => Promise.resolve(null)),
      systemHourCycle: vi.fn(() => Promise.resolve(null)),
    },
    settings: {
      onExtendedLoggingExpired: vi.fn(() => () => {}),
    },
    vault: {
      touchActivity: vi.fn(),
    },
  },
}));

vi.mock('../../../src/app/vaultAutoLock.ts', () => ({
  installVaultActivityReporting: vi.fn(() => () => {}),
}));

const BASE_INTERFACE: SettingsState['interface'] = {
  theme: 'system',
  colorScheme: 'peach',
  language: 'en',
  interfaceScale: 100,
  fileListScale: 100,
  terminalFontSize: 12,
  dateFormat: 'iso',
  defaultLocalPath: '',
  coloredTabs: true,
  minimizeToTray: false,
  closeToTray: false,
  showMenuBarIcon: true,
};

function Harness({
  interfaceSettings,
  settingsLoaded,
}: {
  interfaceSettings: SettingsState['interface'];
  settingsLoaded: boolean;
}) {
  useAppEffects({ interface: interfaceSettings, settingsLoaded });
  return null;
}

describe('useAppEffects appearance animation', () => {
  afterEach(() => {
    systemThemeListener = null;
    const root = document.documentElement;
    delete root.dataset.theme;
    delete root.dataset.colorScheme;
    delete root.dataset.appearanceSwitching;
    delete root.dataset.appearanceTransitioning;
    Reflect.deleteProperty(document, 'startViewTransition');
    vi.unstubAllGlobals();
  });

  test('keeps startup hydration instant in system mode, then animates automatic OS theme changes', () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({ matches: false })),
    );
    Object.defineProperty(document, 'startViewTransition', {
      configurable: true,
      value: vi.fn((callback: () => void) => {
        callback();
        return {
          ready: Promise.resolve(),
          updateCallbackDone: Promise.resolve(),
          finished: new Promise<void>(() => {}),
          skipTransition: vi.fn(),
        };
      }),
    });

    const { rerender } = render(
      <Harness interfaceSettings={{ ...BASE_INTERFACE, theme: 'dark' }} settingsLoaded={false} />,
    );
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(document.documentElement.dataset.appearanceTransitioning).toBeUndefined();

    // Hydrating saved theme: "system" commits immediately without animating.
    rerender(<Harness interfaceSettings={BASE_INTERFACE} settingsLoaded={true} />);
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(document.documentElement.dataset.appearanceTransitioning).toBeUndefined();

    // Subsequent OS-driven change (Windows / macOS / Linux) animates smoothly.
    systemThemeListener?.('light');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(document.documentElement.dataset.appearanceTransitioning).toBe('');
  });
});
