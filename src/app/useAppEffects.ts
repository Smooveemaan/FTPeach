import { useEffect, useLayoutEffect, useRef } from 'react';
import type { SettingsState } from '../features/settings/index.ts';
import { setDateFormatPreference } from '../features/settings/index.ts';
import { setDoubleClickMs } from '../features/file-browser/index.ts';
import { terminalStore } from '../features/terminal/index.ts';
import { changeLanguage } from '../i18n/index.ts';
import { reportAsyncFailure } from '../shared/asyncFailure.ts';
import { api } from '../platform/api/index.ts';
import { applyInterfaceScale } from '../platform/interfaceScale.ts';
import { applyAppearance } from '../shared/appearance.ts';
import { applyWindowTheme } from '../platform/windowFrame.ts';
import { observeSystemTheme } from '../platform/systemTheme.ts';
import { installVaultActivityReporting } from './vaultAutoLock.ts';

interface AppEffectsOptions {
  interface: SettingsState['interface'];
  settingsLoaded?: boolean;
  onExtendedLoggingExpired?: (() => void) | undefined;
}

export function useAppEffects({
  interface: {
    theme,
    colorScheme,
    language,
    interfaceScale,
    fileListScale,
    terminalFontSize,
    dateFormat,
  },
  settingsLoaded = true,
  onExtendedLoggingExpired,
}: AppEffectsOptions): void {
  const animateAppearanceRef = useRef(false);
  const initialInterfaceScaleRef = useRef<number | null>(
    typeof window !== 'undefined' &&
      typeof window.__FTPEACH_INITIAL_APPEARANCE__?.interfaceScale === 'number'
      ? window.__FTPEACH_INITIAL_APPEARANCE__.interfaceScale
      : null,
  );

  useEffect(() => {
    void api.app.doubleClickTime().then(setDoubleClickMs, reportAsyncFailure);
  }, []);

  useLayoutEffect(() => {
    // Keep both initial mount and the first hydrated settings apply instant;
    // subsequent interactive or automatic OS-driven switches animate smoothly.
    const animateInitial = animateAppearanceRef.current;
    if (settingsLoaded) animateAppearanceRef.current = true;
    let firstApply = true;
    const applyResolvedTheme = (resolved: string) => {
      const animate = firstApply ? animateInitial : animateAppearanceRef.current;
      firstApply = false;
      applyAppearance(
        resolved,
        colorScheme,
        () => {
          applyWindowTheme(theme);
          terminalStore.updateTheme();
        },
        animate,
      );
    };
    if (theme === 'system') return observeSystemTheme(applyResolvedTheme);
    applyResolvedTheme(theme);
    return undefined;
  }, [theme, colorScheme, settingsLoaded]);

  useEffect(() => {
    // The latest language wins inside changeLanguage, which also sets the
    // document's lang and dir with it; a locale that fails to load keeps the
    // current one and says why.
    changeLanguage(language).catch(reportAsyncFailure);
  }, [language]);

  useEffect(() => {
    if (initialInterfaceScaleRef.current !== null) {
      const initial = initialInterfaceScaleRef.current;
      initialInterfaceScaleRef.current = null;
      if (initial === interfaceScale) return;
    }
    void applyInterfaceScale(interfaceScale).catch(reportAsyncFailure);
  }, [interfaceScale]);

  useEffect(() => {
    document.documentElement.style.setProperty('--file-list-scale', String(fileListScale / 100));
  }, [fileListScale]);

  useEffect(() => {
    terminalStore.setFontSize(terminalFontSize);
  }, [terminalFontSize]);

  useEffect(() => {
    setDateFormatPreference(dateFormat);
    if (dateFormat !== 'locale') return;
    let cancelled = false;
    void api.app.systemHourCycle().then((hourCycle) => {
      if (!cancelled) setDateFormatPreference(dateFormat, hourCycle);
    });
    return () => {
      cancelled = true;
    };
  }, [dateFormat]);

  useEffect(() => {
    // The backend owns the idle timeout and locks on a Windows session lock
    // or a hidden window, whatever this window is doing; this only tells it
    // when the user was last seen.
    return installVaultActivityReporting({ vault: api.vault });
  }, []);

  useEffect(() => {
    if (!onExtendedLoggingExpired) return undefined;
    return api.settings.onExtendedLoggingExpired(() => {
      onExtendedLoggingExpired();
    });
  }, [onExtendedLoggingExpired]);
}
