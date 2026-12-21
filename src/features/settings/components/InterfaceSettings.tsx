import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import LanguageSelect from '../../../components/LanguageSelect.tsx';
import DateFormatSelect, {
  DATE_FORMAT_OPTIONS,
  TimeFormatSelect,
} from '../../../components/DateFormatSelect.tsx';
import Icon from '../../../components/Icon.tsx';
import type { SupportedLanguage } from '../../../i18n/index.ts';
import SelectMenu from '../../../components/SelectMenu.tsx';
import { COLOR_SCHEMES } from '../../../shared/appearance.ts';
import {
  FILE_LIST_SCALE_DEFAULT,
  FILE_LIST_SCALE_OPTIONS,
  TERMINAL_FONT_SIZE_DEFAULT,
  TERMINAL_FONT_SIZE_OPTIONS,
} from '../../../shared/contentZoom.ts';
import SegmentedControl from './SegmentedControl.tsx';
import StepSlider from './StepSlider.tsx';
import { handler } from '../../../shared/asyncFailure.ts';
import { hostPlatform } from '../../../platform/os.ts';

const INTERFACE_SCALE_OPTIONS = [80, 90, 100, 110, 120, 130, 140, 150] as const;
const INTERFACE_SCALE_DEFAULT = 100;

interface InterfaceSettingsProps {
  colorSchemeValue: string;
  setColorSchemeValue: (value: string) => void;
  themeValue: string;
  setThemeValue: (value: string) => void;
  languageValue: SupportedLanguage;
  setLanguageValue: (value: SupportedLanguage) => void;
  interfaceScaleValue: number;
  setInterfaceScaleValue: (value: number) => void;
  fileListScaleValue: number;
  setFileListScaleValue: (value: number) => void;
  terminalFontSizeValue: number;
  setTerminalFontSizeValue: (value: number) => void;
  dateFormatValue: string;
  setDateFormatValue: (value: string) => void;
  defaultLocalPathValue: string;
  setDefaultLocalPathValue: (value: string) => void;
  showHiddenFilesValue: boolean;
  setShowHiddenFilesValue: (value: boolean) => void;
  foldersFirstValue: boolean;
  setFoldersFirstValue: (value: boolean) => void;
  coloredTabsValue: boolean;
  setColoredTabsValue: (value: boolean) => void;
  minimizeToTrayValue: boolean;
  setMinimizeToTrayValue: (value: boolean) => void;
  closeToTrayValue: boolean;
  setCloseToTrayValue: (value: boolean) => void;
  showMenuBarIconValue: boolean;
  setShowMenuBarIconValue: (value: boolean) => void;
  /** Native directory picker. Injected so this section stays presentational. */
  selectDirectory: () => Promise<string | null>;
}

export default function InterfaceSettings({
  colorSchemeValue,
  setColorSchemeValue,
  themeValue,
  setThemeValue,
  languageValue,
  setLanguageValue,
  interfaceScaleValue,
  setInterfaceScaleValue,
  fileListScaleValue,
  setFileListScaleValue,
  terminalFontSizeValue,
  setTerminalFontSizeValue,
  dateFormatValue,
  setDateFormatValue,
  defaultLocalPathValue,
  setDefaultLocalPathValue,
  showHiddenFilesValue,
  setShowHiddenFilesValue,
  foldersFirstValue,
  setFoldersFirstValue,
  coloredTabsValue,
  setColoredTabsValue,
  minimizeToTrayValue,
  setMinimizeToTrayValue,
  closeToTrayValue,
  setCloseToTrayValue,
  showMenuBarIconValue,
  setShowMenuBarIconValue,
  selectDirectory,
}: InterfaceSettingsProps) {
  const { t } = useTranslation();
  const themeLabelId = useId();
  const defaultLocalPathId = useId();
  const isMac = hostPlatform() === 'macos';
  const dateOnlyFormat =
    DATE_FORMAT_OPTIONS.find((option) => dateFormatValue.startsWith(option.value))?.value ||
    'locale';
  const timeOnlyFormat = dateFormatValue.endsWith('hh:mm a') ? 'hh:mm a' : 'HH:mm';
  const usesPresetFormat = dateOnlyFormat === 'locale' || dateOnlyFormat === 'iso';

  const chooseDefaultLocalPath = async () => {
    const selected = await selectDirectory();
    if (selected) setDefaultLocalPathValue(selected);
  };

  return (
    <div className="settings-option-list">
      <div className="settings-option-group">
        <div className="settings-field">
          <span id={themeLabelId}>{t('settings.themeLabel')}</span>
          <SegmentedControl
            labelledBy={themeLabelId}
            value={themeValue}
            onChange={setThemeValue}
            options={[
              { value: 'light', label: t('settings.themeLight') },
              { value: 'dark', label: t('settings.themeDark') },
              { value: 'system', label: t('settings.themeSystem') },
            ]}
          />
        </div>
      </div>
      <div className="settings-option-group">
        <div className="settings-field">
          <span>{t('settings.colorSchemeLabel')}</span>
          <SelectMenu
            fitToOptions
            value={colorSchemeValue}
            onChange={setColorSchemeValue}
            label={t('settings.colorSchemeLabel')}
            options={COLOR_SCHEMES.map((value) => ({
              value,
              label: (
                <span className="color-scheme-option" data-color-scheme={value}>
                  <span className="color-scheme-swatch" aria-hidden="true" />
                  {t(`settings.colorSchemes.${value}`)}
                </span>
              ),
            }))}
            rootClassName="language-select color-scheme-select"
            triggerClassName="language-select-trigger"
            dropdownClassName="language-select-dropdown"
            valueClassName="language-select-value"
            caretClassName="language-select-caret"
          />
        </div>
      </div>
      <div className="settings-option-group">
        <div className="settings-field">
          <span>{t('settings.languageLabel')}</span>
          <LanguageSelect
            value={languageValue}
            onChange={setLanguageValue}
            label={t('settings.languageLabel')}
          />
        </div>
      </div>
      <div className="settings-option-group">
        <StepSlider
          value={interfaceScaleValue}
          options={INTERFACE_SCALE_OPTIONS}
          defaultValue={INTERFACE_SCALE_DEFAULT}
          label={t('settings.interfaceScaleLabel')}
          formatValue={(value) => `${value}%`}
          onChange={setInterfaceScaleValue}
          commitOnRelease
        />
      </div>
      <div className="settings-option-group">
        <StepSlider
          value={fileListScaleValue}
          options={FILE_LIST_SCALE_OPTIONS}
          defaultValue={FILE_LIST_SCALE_DEFAULT}
          label={t('settings.fileListScaleLabel')}
          formatValue={(value) => `${value}%`}
          onChange={setFileListScaleValue}
        />
      </div>
      <div className="settings-option-group">
        <StepSlider
          value={terminalFontSizeValue}
          options={TERMINAL_FONT_SIZE_OPTIONS}
          defaultValue={TERMINAL_FONT_SIZE_DEFAULT}
          label={t('settings.terminalFontSizeLabel')}
          formatValue={(value) => `${value}px`}
          onChange={setTerminalFontSizeValue}
        />
      </div>
      <div className="settings-option-group">
        <div className="settings-field">
          <span>{t('settings.dateFormatLabel')}</span>
          <div className="date-time-format-controls">
            <DateFormatSelect
              value={dateOnlyFormat}
              onChange={(value) =>
                setDateFormatValue(
                  value === 'locale' || value === 'iso' ? value : `${value} ${timeOnlyFormat}`,
                )
              }
              label={t('settings.dateFormatOnlyLabel')}
              localLabel={t('settings.dateFormatLocale')}
              isoLabel={t('settings.dateFormatIso')}
            />
            <TimeFormatSelect
              value={timeOnlyFormat}
              onChange={(value) => setDateFormatValue(`${dateOnlyFormat} ${value}`)}
              label={t('settings.timeFormatLabel')}
              hour24Label={t('settings.timeFormat24Hour')}
              hour12Label={t('settings.timeFormat12Hour')}
              disabled={usesPresetFormat}
            />
          </div>
        </div>
      </div>
      <div className="settings-option-group">
        <div className="settings-field">
          <label htmlFor={defaultLocalPathId}>{t('settings.defaultLocalPathLabel')}</label>
          <div className="saved-secret-control">
            <input
              id={defaultLocalPathId}
              type="text"
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="off"
              value={defaultLocalPathValue}
              onChange={(e) => setDefaultLocalPathValue(e.target.value)}
            />
            <button
              type="button"
              className="btn btn-icon field-icon-btn"
              aria-label={t('settings.chooseDefaultLocalPath')}
              data-tooltip={t('settings.chooseDefaultLocalPath')}
              onClick={handler(chooseDefaultLocalPath)}
            >
              <Icon name="folder" size={14} />
            </button>
          </div>
        </div>
        <p className="settings-hint">{t('settings.defaultLocalPathHint')}</p>
      </div>
      <div className="settings-option-group">
        <label className="secure-toggle settings-toggle">
          <input
            type="checkbox"
            checked={showHiddenFilesValue}
            onChange={(e) => setShowHiddenFilesValue(e.target.checked)}
          />
          {t('settings.showHiddenFiles')}
        </label>
        <p className="settings-hint">{t('settings.showHiddenFilesHint')}</p>
      </div>
      <div className="settings-option-group">
        <label className="secure-toggle settings-toggle">
          <input
            type="checkbox"
            checked={foldersFirstValue}
            onChange={(e) => setFoldersFirstValue(e.target.checked)}
          />
          {t('settings.foldersFirst')}
        </label>
        <p className="settings-hint">{t('settings.foldersFirstHint')}</p>
      </div>
      <div className="settings-option-group">
        <label className="secure-toggle settings-toggle">
          <input
            type="checkbox"
            checked={coloredTabsValue}
            onChange={(e) => setColoredTabsValue(e.target.checked)}
          />
          {t('settings.coloredTabs')}
        </label>
        <p className="settings-hint">{t('settings.coloredTabsHint')}</p>
      </div>
      {isMac ? (
        <div className="settings-option-group">
          <label className="secure-toggle settings-toggle">
            <input
              type="checkbox"
              checked={showMenuBarIconValue}
              onChange={(e) => setShowMenuBarIconValue(e.target.checked)}
            />
            {t('settings.showMenuBarIcon')}
          </label>
          <p className="settings-hint">{t('settings.showMenuBarIconHint')}</p>
        </div>
      ) : (
        <>
          <div className="settings-option-group">
            <label className="secure-toggle settings-toggle">
              <input
                type="checkbox"
                checked={minimizeToTrayValue}
                onChange={(e) => setMinimizeToTrayValue(e.target.checked)}
              />
              {t('settings.minimizeToTray')}
            </label>
          </div>
          <div className="settings-option-group">
            <label className="secure-toggle settings-toggle">
              <input
                type="checkbox"
                checked={closeToTrayValue}
                onChange={(e) => setCloseToTrayValue(e.target.checked)}
              />
              {t('settings.closeToTray')}
            </label>
          </div>
        </>
      )}
    </div>
  );
}
