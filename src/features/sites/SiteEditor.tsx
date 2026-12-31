import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type {
  ChangeEvent,
  ChangeEventHandler,
  CSSProperties,
  Dispatch,
  InputHTMLAttributes,
  KeyboardEvent as ReactKeyboardEvent,
  ReactNode,
  RefObject,
  SetStateAction,
} from 'react';
import PasswordInput from '../../components/PasswordInput.tsx';
import SelectMenu from '../../components/SelectMenu.tsx';
import { ProtocolSelect } from '../connections/index.ts';
import Icon from '../../components/Icon.tsx';
import type { IconName } from '../../components/Icon.tsx';
import { SITE_COLORS, SITE_ENCODINGS, SITE_ICONS, SITE_ICON_LABEL_KEYS } from './siteMeta.ts';
import { useMenuPosition } from '../../hooks/useMenuPosition.ts';
import { DEFAULT_PORTS } from '../../shared/siteContracts.ts';
import type { ManagedSite, SiteProtocol } from '../../shared/siteContracts.ts';
import { MAX_SITE_CONNECTIONS } from '../../platform/ipcContracts.ts';
import { isValidConnectionLimit, PENDING_FOLDER_ID } from './siteForm.ts';
import type { SiteForm, SiteFormErrorField, SiteFormErrors } from './siteForm.ts';
import { normalizeFolderName, orderedFolderOptions } from './siteManagerModel.ts';
import type { Translate } from '../../shared/translate.ts';
import useDismissableOverlay from '../../hooks/useDismissableOverlay.ts';
import { handler } from '../../shared/asyncFailure.ts';
import { animateHeightReveal } from '../../shared/motion.ts';

type AppearanceMenu = 'icon' | 'color';
const APPEARANCE_GRID_COLUMNS = 6;
export type SiteTextField = {
  [Key in keyof SiteForm]: SiteForm[Key] extends string ? Key : never;
}[keyof SiteForm];
type SecretField = 'password' | 'keyPassphrase';
type SecretPresenceField = 'hasPassword' | 'hasKeyPassphrase';
type SecretRemovalField = 'removePassword' | 'removeKeyPassphrase';

function fileBaseName(filePath: string): string {
  const trimmed = filePath.replace(/[\\/]+$/, '');
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return (idx >= 0 ? trimmed.slice(idx + 1) : trimmed) || filePath;
}

/** Opens an appearance grid scrolled just far enough to show the chosen item,
 * plus the grid's end padding so rounding cannot clip the item's border.
 * Module-level so the ref stays stable and re-renders keep the user's scroll. */
function revealCheckedItem(grid: HTMLDivElement | null) {
  const item = grid?.querySelector<HTMLElement>('[aria-checked="true"]');
  if (!grid || !item) return;
  const slack = parseFloat(getComputedStyle(grid).paddingBlockEnd) || 0;
  const bottom =
    item.getBoundingClientRect().bottom - grid.getBoundingClientRect().top + grid.scrollTop;
  grid.scrollTop = Math.max(0, bottom + slack - grid.clientHeight);
  item.focus({ preventScroll: true });
}

function handleAppearanceGridKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
  const items = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
  );
  if (items.length === 0) return;
  const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
  const start = currentIndex >= 0 ? currentIndex : 0;
  const rtl = getComputedStyle(event.currentTarget).direction === 'rtl';
  const horizontalStep = rtl ? -1 : 1;
  let nextIndex: number | null = null;
  if (event.key === 'ArrowRight') nextIndex = start + horizontalStep;
  else if (event.key === 'ArrowLeft') nextIndex = start - horizontalStep;
  else if (event.key === 'ArrowDown') nextIndex = start + APPEARANCE_GRID_COLUMNS;
  else if (event.key === 'ArrowUp') nextIndex = start - APPEARANCE_GRID_COLUMNS;
  else if (event.key === 'Home') nextIndex = 0;
  else if (event.key === 'End') nextIndex = items.length - 1;
  if (nextIndex === null) return;
  event.preventDefault();
  const clamped = Math.max(0, Math.min(items.length - 1, nextIndex));
  items[clamped]?.focus();
}

interface SiteEditorProps {
  formId?: string | undefined;
  isNew?: boolean;
  onSubmit?: (() => void) | undefined;
  form: SiteForm;
  folders: readonly ManagedSite[];
  pendingFolderName: string;
  onPendingFolderChange: (name: string) => void;
  inlineFolderDraft: string;
  onInlineFolderDraftChange: (name: string) => void;
  fieldErrors: SiteFormErrors;
  focusFieldSignal: { field: SiteFormErrorField; seq: number } | null;
  onClearFieldError: (field: SiteFormErrorField) => void;
  setForm: Dispatch<SetStateAction<SiteForm>>;
  onField: (name: SiteTextField) => ChangeEventHandler<HTMLInputElement>;
  onProtocolChange: (protocol: SiteProtocol) => void;
  onChooseKeyFile: () => void | Promise<void>;
  onClearKeyFile?: (() => void) | undefined;
  onChooseCaCertFile: () => void | Promise<void>;
  onChooseLocalPath: () => void | Promise<void>;
  onRevealSecret: (field: SecretField) => boolean | Promise<boolean>;
  onClearSecret: (field: SecretField) => void;
  onSecretDraftChange?: () => void;
  secretsChanged: (field: SecretField) => boolean;
  rsaKeySelected: boolean;
  autoFocusName?: boolean;
  passwordRef: RefObject<HTMLInputElement | null>;
  keyPassphraseRef: RefObject<HTMLInputElement | null>;
  t: Translate;
}

export default function SiteEditor({
  formId,
  isNew = false,
  onSubmit,
  form,
  folders,
  pendingFolderName,
  onPendingFolderChange,
  inlineFolderDraft,
  onInlineFolderDraftChange,
  fieldErrors,
  focusFieldSignal,
  onClearFieldError,
  setForm,
  onField,
  onProtocolChange,
  onChooseKeyFile,
  onClearKeyFile,
  onChooseCaCertFile,
  onChooseLocalPath,
  onRevealSecret,
  onClearSecret,
  onSecretDraftChange,
  secretsChanged,
  rsaKeySelected,
  autoFocusName = true,
  passwordRef,
  keyPassphraseRef,
  t,
}: SiteEditorProps) {
  const idPrefix = useId();
  const fieldId = (name: string) => `${idPrefix}-${name}`;
  const errorId = (name: SiteFormErrorField) => `${idPrefix}-${name}-error`;

  const [appearanceMenu, setAppearanceMenu] = useState<AppearanceMenu | null>(null);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const restoreFolderFocusRef = useRef<'select' | 'button' | null>(null);
  // A saved secret stays locked until its pencil is pressed, so a stray click
  // can't start overwriting it.
  const [editingSecret, setEditingSecret] = useState<SecretField | null>(null);
  // The inputs are uncontrolled; this only tells the hint whether a new
  // secret has been typed over the saved one.
  const [typedSecrets, setTypedSecrets] = useState<Partial<Record<SecretField, boolean>>>({});
  const [limitConnections, setLimitConnections] = useState(() => form.maxConnections !== '');
  const [initialMaxConnections] = useState(form.maxConnections);
  // Opens by itself only when it holds something other than the defaults.
  const [advancedOpen, setAdvancedOpen] = useState(
    () => !!(form.remotePath || form.encoding || form.maxConnections),
  );
  const appearanceRef = useRef<HTMLDivElement | null>(null);
  const appearancePortalRef = useRef<HTMLDivElement | null>(null);
  const iconTriggerRef = useRef<HTMLButtonElement | null>(null);
  const colorTriggerRef = useRef<HTMLButtonElement | null>(null);
  const folderControlRef = useRef<HTMLDivElement | null>(null);
  const newFolderButtonRef = useRef<HTMLButtonElement | null>(null);
  const caCertButtonRef = useRef<HTMLButtonElement | null>(null);
  const keyFileButtonRef = useRef<HTMLButtonElement | null>(null);
  const advancedRef = useRef<HTMLDetailsElement | null>(null);
  const advancedBodyRef = useRef<HTMLDivElement | null>(null);
  const prevAdvancedOpenRef = useRef(advancedOpen);
  const fieldRefs = useRef<Partial<Record<SiteFormErrorField, HTMLInputElement | null>>>({});

  useLayoutEffect(() => {
    const wasOpen = prevAdvancedOpenRef.current;
    prevAdvancedOpenRef.current = advancedOpen;
    if (!wasOpen && advancedOpen) {
      animateHeightReveal(advancedBodyRef.current, 150);
    }
  }, [advancedOpen]);

  const isWebdav = form.protocol === 'webdav';
  // Only an http:// address can leak the password, so the choice is offered
  // exactly where it exists rather than sitting on every WebDAV bookmark.
  const isCleartextWebdav = isWebdav && /^http:\/\//i.test(form.webdavUrl.trim());
  const isFtp = form.protocol === 'ftp' || form.protocol === 'ftps';
  const isKeyAuth = form.protocol === 'sftp' && form.useKeyAuth;
  const currentColor = SITE_COLORS.find(({ value }) => value === form.color) || SITE_COLORS[0];
  const iconLabel = (name: (typeof SITE_ICONS)[number]) =>
    t(SITE_ICON_LABEL_KEYS[name] || `siteManagerDialog.icons.${name}`);

  const dismissAppearance = useCallback(() => setAppearanceMenu(null), []);
  useDismissableOverlay({
    open: appearanceMenu !== null,
    rootRef: appearanceRef,
    portalRef: appearancePortalRef,
    onDismiss: dismissAppearance,
    restoreFocusRef: appearanceMenu === 'icon' ? iconTriggerRef : colorTriggerRef,
  });

  useEffect(() => {
    if (creatingFolder || !restoreFolderFocusRef.current) return;
    const target = restoreFolderFocusRef.current;
    restoreFolderFocusRef.current = null;
    if (target === 'select') {
      folderControlRef.current
        ?.querySelector<HTMLButtonElement>('.language-select-trigger')
        ?.focus();
    } else {
      newFolderButtonRef.current?.focus();
    }
  }, [creatingFolder]);

  useEffect(() => {
    if (!focusFieldSignal) return;
    if (focusFieldSignal.field === 'maxConnections') {
      if (advancedRef.current) advancedRef.current.open = true;
      setAdvancedOpen(true);
    }
    const target = fieldRefs.current[focusFieldSignal.field];
    target?.focus();
  }, [focusFieldSignal]);

  const menuPos = useMenuPosition(
    appearanceMenu === 'icon' ? iconTriggerRef : colorTriggerRef,
    appearanceMenu !== null,
    {
      count: appearanceMenu === 'icon' ? SITE_ICONS.length : SITE_COLORS.length,
      columns: APPEARANCE_GRID_COLUMNS,
      cell: 30,
      gap: 4,
      padding: 6,
      maxRows: 4,
      scrollbarWidth: 0,
      portalRef: appearancePortalRef,
      onScrollOut: dismissAppearance,
    },
  );
  const toggleAppearanceMenu = (type: AppearanceMenu) => {
    setAppearanceMenu((current) => (current === type ? null : type));
  };

  const startInlineFolder = () => {
    onInlineFolderDraftChange('');
    setCreatingFolder(true);
  };

  const confirmInlineFolder = () => {
    const trimmed = inlineFolderDraft.trim();
    onInlineFolderDraftChange('');
    if (!trimmed) {
      restoreFolderFocusRef.current = 'button';
      setCreatingFolder(false);
      return;
    }
    const existing = folders.find(
      (folder) =>
        (folder.parentId || null) === null &&
        normalizeFolderName(folder.name) === normalizeFolderName(trimmed),
    );
    if (existing) {
      onPendingFolderChange('');
      setForm((current) => ({ ...current, parentId: existing.id }));
    } else {
      onPendingFolderChange(trimmed);
      setForm((current) => ({ ...current, parentId: PENDING_FOLDER_ID }));
    }
    restoreFolderFocusRef.current = 'select';
    setCreatingFolder(false);
  };

  const cancelInlineFolder = () => {
    onInlineFolderDraftChange('');
    restoreFolderFocusRef.current = 'button';
    setCreatingFolder(false);
  };

  const secretRef = (field: SecretField) => (field === 'password' ? passwordRef : keyPassphraseRef);

  const handleSecretInput =
    (field: SecretField, removeField: SecretRemovalField) =>
    (event: ChangeEvent<HTMLInputElement>) => {
      const changed = secretsChanged(field);
      const typed = changed && event.target.value !== '';
      setTypedSecrets((current) =>
        current[field] === typed ? current : { ...current, [field]: typed },
      );
      onSecretDraftChange?.();
      if (!changed) return;
      setForm((current) => (current[removeField] ? { ...current, [removeField]: false } : current));
      // Typing over a removed secret replaces it instead, so the field stays
      // open for the rest of the typing rather than locking after one key.
      setEditingSecret(field);
    };

  const secret = (
    id: string,
    field: SecretField,
    hasField: SecretPresenceField,
    removeField: SecretRemovalField,
    removeLabel: string,
    changeLabel: string,
  ): ReactNode => {
    const saved = form[hasField] && !form[removeField];
    const locked = saved && editingSecret !== field;
    return (
      <div className="saved-secret-field">
        <div className="saved-secret-control">
          <PasswordInput
            id={id}
            autoComplete="new-password"
            aria-label={t(
              field === 'password'
                ? 'connectionBar.fields.password'
                : 'connectionBar.fields.passphrase',
            )}
            placeholder={
              form[removeField]
                ? t('siteManagerDialog.secretWillBeRemoved')
                : form[hasField]
                  ? t('siteManagerDialog.savedSecretPlaceholder')
                  : undefined
            }
            ref={secretRef(field)}
            defaultValue=""
            onChange={handleSecretInput(field, removeField)}
            // View mode (locked) reveals the saved secret; edit mode (!locked)
            // starts clean for typing a replacement, so the eye only toggles
            // what the user types instead of revealing the old secret under the
            // "leave blank to keep" hint.
            protectedSecret={saved && locked}
            onRevealSaved={locked ? () => onRevealSecret(field) : undefined}
            readOnly={locked}
            tabIndex={locked ? -1 : undefined}
          />
          {saved && (
            <button
              type="button"
              className={`btn btn-icon field-icon-btn ${locked ? '' : 'active'}`}
              aria-label={t(changeLabel)}
              aria-pressed={!locked}
              data-tooltip={t(changeLabel)}
              onClick={() => {
                onClearSecret(field);
                onSecretDraftChange?.();
                setTypedSecrets((current) =>
                  current[field] ? { ...current, [field]: false } : current,
                );
                if (locked) {
                  setEditingSecret(field);
                  secretRef(field).current?.focus();
                } else {
                  setEditingSecret(null);
                }
              }}
            >
              <Icon name="pencil" size={14} />
            </button>
          )}
          {saved && (
            <button
              type="button"
              className="btn btn-icon field-icon-btn saved-secret-remove"
              aria-label={t(removeLabel)}
              data-tooltip={t(removeLabel)}
              onClick={() => {
                onClearSecret(field);
                onSecretDraftChange?.();
                setTypedSecrets((current) =>
                  current[field] ? { ...current, [field]: false } : current,
                );
                setEditingSecret((current) => (current === field ? null : current));
                setForm((current) => ({ ...current, [removeField]: true }));
              }}
            >
              <Icon name="trash" size={14} />
            </button>
          )}
        </div>
        {saved && !locked && (
          <span className="saved-secret-hint">
            {t(
              typedSecrets[field]
                ? 'siteManagerDialog.savedSecretReplaceHint'
                : 'siteManagerDialog.savedSecretHint',
            )}
          </span>
        )}
      </div>
    );
  };
  // The checkbox sits in the control column with its label after it, so a long
  // translated label never pushes it off the form's grid.
  const toggle = (
    label: string,
    checked: boolean,
    onChange: (checked: boolean) => void,
    extra?: ReactNode,
  ): ReactNode => (
    <div className="settings-field site-toggle-field">
      <label className="site-toggle">
        <input
          type="checkbox"
          checked={checked}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.preventDefault();
          }}
          onChange={(event) => onChange(event.target.checked)}
        />
        <span>{t(label)}</span>
      </label>
      {extra}
    </div>
  );

  const attachedFile = (
    filePath: string,
    removeLabelKey: string,
    onRemove: () => void,
  ): ReactNode => (
    <div className="site-attached-file">
      <span className="site-attached-file-name" data-tooltip={filePath} dir="auto">
        {fileBaseName(filePath)}
      </span>
      <button
        type="button"
        className="btn btn-icon btn-ghost site-attached-file-clear"
        aria-label={t(removeLabelKey)}
        data-tooltip={t(removeLabelKey)}
        onClick={onRemove}
      >
        <Icon name="x" size={12} />
      </button>
    </div>
  );

  const renderFieldError = (fieldName: SiteFormErrorField): ReactNode => {
    const key = fieldErrors[fieldName];
    if (!key) return null;
    return (
      <p
        className="settings-hint settings-warning site-field-hint"
        id={errorId(fieldName)}
        role="alert"
      >
        {fieldName === 'maxConnections' ? t(key, { max: MAX_SITE_CONNECTIONS }) : t(key)}
      </p>
    );
  };

  const field = (
    label: string,
    name: SiteTextField,
    props: InputHTMLAttributes<HTMLInputElement> = {},
    className = '',
    errorField?: SiteFormErrorField,
  ): ReactNode => {
    const inputId = fieldId(name);
    const hasError = errorField ? Boolean(fieldErrors[errorField]) : false;
    return (
      <>
        <div className={`settings-field ${className}`.trim()}>
          <label htmlFor={inputId}>{t(label)}</label>
          <input
            ref={
              errorField
                ? (element) => {
                    fieldRefs.current[errorField] = element;
                  }
                : undefined
            }
            id={inputId}
            type="text"
            autoComplete="off"
            aria-invalid={hasError || undefined}
            aria-describedby={hasError && errorField ? errorId(errorField) : undefined}
            value={form[name]}
            onChange={onField(name)}
            {...props}
          />
        </div>
        {errorField && renderFieldError(errorField)}
      </>
    );
  };

  const folderOptions = [
    { value: '', label: t('siteManagerDialog.noFolder') },
    ...(pendingFolderName ? [{ value: PENDING_FOLDER_ID, label: pendingFolderName }] : []),
    ...orderedFolderOptions(folders).map((option) => ({ value: option.id, label: option.label })),
  ];

  const secretLocked = (
    hasField: SecretPresenceField,
    removeField: SecretRemovalField,
    f: SecretField,
  ) => form[hasField] && !form[removeField] && editingSecret !== f;

  return (
    <form
      id={formId}
      className="site-edit-form"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit?.();
      }}
    >
      <div className="site-field-group site-identity-section">
        <div className="settings-field site-name-field" ref={appearanceRef}>
          <label htmlFor={fieldId('name')}>{t('siteManagerDialog.fields.name')}</label>
          <div className="site-name-control">
            <input
              ref={(element) => {
                fieldRefs.current.name = element;
              }}
              id={fieldId('name')}
              type="text"
              autoComplete="off"
              autoFocus={autoFocusName}
              aria-invalid={Boolean(fieldErrors.name) || undefined}
              aria-describedby={fieldErrors.name ? errorId('name') : undefined}
              value={form.name}
              onChange={onField('name')}
            />
            <div className="btn-group site-appearance-group">
              <button
                type="button"
                ref={iconTriggerRef}
                className={`btn btn-icon site-appearance-trigger ${appearanceMenu === 'icon' ? 'active' : ''}`}
                aria-label={t('siteManagerDialog.fields.icon')}
                aria-haspopup="menu"
                aria-expanded={appearanceMenu === 'icon'}
                data-tooltip={t('siteManagerDialog.fields.icon')}
                onClick={() => toggleAppearanceMenu('icon')}
              >
                <Icon name={form.icon as IconName} size={15} color={form.color || undefined} />
              </button>
              <button
                type="button"
                ref={colorTriggerRef}
                className={`btn btn-icon site-appearance-trigger ${appearanceMenu === 'color' ? 'active' : ''}`}
                aria-label={t('siteManagerDialog.fields.color')}
                aria-haspopup="menu"
                aria-expanded={appearanceMenu === 'color'}
                data-tooltip={t('siteManagerDialog.fields.color')}
                onClick={() => toggleAppearanceMenu('color')}
              >
                <span
                  className={`site-appearance-color ${currentColor.value ? '' : 'is-default'}`}
                  style={
                    currentColor.value
                      ? ({ '--swatch-color': currentColor.value } as CSSProperties)
                      : undefined
                  }
                />
              </button>
            </div>
          </div>
          {appearanceMenu === 'icon' &&
            menuPos &&
            createPortal(
              <div
                ref={appearancePortalRef}
                className="menu-dropdown menu-portal site-appearance-dropdown site-icon-dropdown"
                style={{ top: menuPos.top, left: menuPos.left }}
              >
                <div
                  className="menu-items"
                  role="menu"
                  ref={revealCheckedItem}
                  onKeyDown={handleAppearanceGridKeyDown}
                >
                  {SITE_ICONS.map((name) => (
                    <button
                      type="button"
                      key={name}
                      role="menuitemradio"
                      aria-checked={form.icon === name}
                      aria-label={iconLabel(name)}
                      className="menu-item"
                      data-tooltip={iconLabel(name)}
                      onClick={() => {
                        setForm((current) => ({ ...current, icon: name }));
                        setAppearanceMenu(null);
                        iconTriggerRef.current?.focus();
                      }}
                    >
                      <span className="menu-item-check">{form.icon === name ? '✓' : ''}</span>
                      <span className="menu-item-icon">
                        <Icon name={name as IconName} size={15} color={form.color || undefined} />
                      </span>
                      <span className="menu-item-label">{iconLabel(name)}</span>
                    </button>
                  ))}
                </div>
              </div>,
              document.body,
            )}
          {appearanceMenu === 'color' &&
            menuPos &&
            createPortal(
              <div
                ref={appearancePortalRef}
                className="menu-dropdown menu-portal site-appearance-dropdown site-color-dropdown"
                style={{ top: menuPos.top, left: menuPos.left }}
              >
                <div
                  className="menu-items"
                  role="menu"
                  ref={revealCheckedItem}
                  onKeyDown={handleAppearanceGridKeyDown}
                >
                  {SITE_COLORS.map(({ key, value }) => (
                    <button
                      type="button"
                      key={key}
                      role="menuitemradio"
                      aria-checked={form.color === value}
                      aria-label={t(`siteManagerDialog.colors.${key}`)}
                      className="menu-item"
                      data-tooltip={t(`siteManagerDialog.colors.${key}`)}
                      onClick={() => {
                        setForm((current) => ({ ...current, color: value }));
                        setAppearanceMenu(null);
                        colorTriggerRef.current?.focus();
                      }}
                    >
                      <span className="menu-item-check">{form.color === value ? '✓' : ''}</span>
                      <span
                        className={`site-appearance-color ${value ? '' : 'is-default'}`}
                        style={value ? ({ '--swatch-color': value } as CSSProperties) : undefined}
                      />
                      <span className="menu-item-label">
                        {t(`siteManagerDialog.colors.${key}`)}
                      </span>
                    </button>
                  ))}
                </div>
              </div>,
              document.body,
            )}
        </div>
        {renderFieldError('name')}
        <div className="settings-field">
          {creatingFolder ? (
            <label htmlFor={fieldId('newFolder')}>{t('siteManagerDialog.fields.folder')}</label>
          ) : (
            <label id={fieldId('folder-label')} htmlFor={fieldId('folder')}>
              {t('siteManagerDialog.fields.folder')}
            </label>
          )}
          <div className="site-folder-control" ref={folderControlRef}>
            {creatingFolder ? (
              <>
                <input
                  id={fieldId('newFolder')}
                  type="text"
                  autoComplete="off"
                  autoFocus
                  placeholder={t('siteManagerDialog.folderNamePlaceholder')}
                  aria-label={t('siteManagerDialog.folderNamePlaceholder')}
                  value={inlineFolderDraft}
                  onChange={(event) => onInlineFolderDraftChange(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      event.stopPropagation();
                      confirmInlineFolder();
                    } else if (event.key === 'Escape') {
                      event.preventDefault();
                      event.stopPropagation();
                      cancelInlineFolder();
                    }
                  }}
                />
                <div className="btn-group">
                  <button
                    type="button"
                    className="btn btn-icon"
                    aria-label={t('common.create')}
                    data-tooltip={t('common.create')}
                    onClick={confirmInlineFolder}
                  >
                    <Icon name="check" size={14} />
                  </button>
                  <button
                    type="button"
                    className="btn btn-icon"
                    aria-label={t('common.cancel')}
                    data-tooltip={t('common.cancel')}
                    onClick={cancelInlineFolder}
                  >
                    <Icon name="x" size={13} />
                  </button>
                </div>
              </>
            ) : (
              <>
                <SelectMenu
                  id={fieldId('folder')}
                  labelledBy={fieldId('folder-label')}
                  label={t('siteManagerDialog.fields.folder')}
                  value={form.parentId ?? ''}
                  onChange={(value) => {
                    if (value !== PENDING_FOLDER_ID && pendingFolderName) {
                      onPendingFolderChange('');
                    }
                    setForm((current) => ({ ...current, parentId: value || null }));
                  }}
                  options={folderOptions}
                  rootClassName="language-select site-folder-select"
                  triggerClassName="language-select-trigger"
                  dropdownClassName="language-select-dropdown site-folder-dropdown"
                  valueClassName="language-select-value"
                  caretClassName="language-select-caret"
                />
                <button
                  type="button"
                  ref={newFolderButtonRef}
                  className="btn btn-icon"
                  aria-label={t('siteManagerDialog.newFolder')}
                  data-tooltip={t('siteManagerDialog.newFolder')}
                  onClick={startInlineFolder}
                >
                  <Icon name="folderPlus" size={14} />
                </button>
              </>
            )}
          </div>
        </div>
      </div>
      {form.kind === 'local' && (
        <div className="site-field-group site-section-divider">
          <div className="settings-field">
            <label htmlFor={fieldId('localPath')}>{t('siteManagerDialog.fields.localPath')}</label>
            <div className="saved-secret-control">
              <input
                ref={(element) => {
                  fieldRefs.current.localPath = element;
                }}
                id={fieldId('localPath')}
                type="text"
                autoComplete="off"
                spellCheck={false}
                autoCapitalize="off"
                aria-invalid={Boolean(fieldErrors.localPath) || undefined}
                aria-describedby={fieldErrors.localPath ? errorId('localPath') : undefined}
                value={form.localPath}
                onChange={onField('localPath')}
              />
              <button
                type="button"
                className="btn btn-icon field-icon-btn"
                aria-label={t('siteManagerDialog.chooseLocalPath')}
                data-tooltip={t('siteManagerDialog.chooseLocalPath')}
                onClick={handler(onChooseLocalPath)}
              >
                <Icon name="folder" size={14} />
              </button>
            </div>
          </div>
          {renderFieldError('localPath')}
        </div>
      )}
      {form.kind !== 'local' && (
        <div className="site-field-group site-connection-fields site-section-divider">
          <div className="settings-field">
            <label id={fieldId('protocol-label')} htmlFor={fieldId('protocol')}>
              {t('siteManagerDialog.fields.protocol')}
            </label>
            <span className="settings-field-protocol">
              <ProtocolSelect
                id={fieldId('protocol')}
                labelledBy={fieldId('protocol-label')}
                value={form.protocol}
                onChange={onProtocolChange}
              />
              {form.protocol === 'ftp' && (
                <span
                  className="protocol-select-insecure"
                  role="img"
                  aria-label={t('protocolSelect.insecureWarning')}
                  data-tooltip={t('protocolSelect.insecureWarning')}
                >
                  <Icon name="triangleAlert" size={13} />
                </span>
              )}
            </span>
          </div>
          {isWebdav ? (
            field(
              'connectionBar.fields.address',
              'webdavUrl',
              { spellCheck: false, autoCapitalize: 'off' },
              '',
              'webdavUrl',
            )
          ) : (
            <>
              <div className="settings-field">
                <label htmlFor={fieldId('host')}>{t('connectionBar.fields.address')}</label>
                <div className="site-address-port-control">
                  <input
                    ref={(element) => {
                      fieldRefs.current.host = element;
                    }}
                    id={fieldId('host')}
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    autoCapitalize="off"
                    aria-invalid={Boolean(fieldErrors.host) || undefined}
                    aria-describedby={fieldErrors.host ? errorId('host') : undefined}
                    // The longest host name DNS allows; the backend refuses more.
                    maxLength={255}
                    value={form.host}
                    onChange={onField('host')}
                  />
                  <label htmlFor={fieldId('port')}>{t('connectionBar.fields.port')}</label>
                  <input
                    ref={(element) => {
                      fieldRefs.current.port = element;
                    }}
                    id={fieldId('port')}
                    type="text"
                    inputMode="numeric"
                    autoComplete="off"
                    spellCheck={false}
                    autoCapitalize="off"
                    className="site-port-input"
                    aria-invalid={Boolean(fieldErrors.port) || undefined}
                    aria-describedby={fieldErrors.port ? errorId('port') : undefined}
                    placeholder={DEFAULT_PORTS[form.protocol]}
                    value={form.port}
                    onChange={onField('port')}
                  />
                </div>
              </div>
              {renderFieldError('host')}
              {renderFieldError('port')}
            </>
          )}
          {field('connectionBar.fields.user', 'user', {
            spellCheck: false,
            autoCapitalize: 'off',
          })}
          {isKeyAuth ? (
            <div className="settings-field site-passphrase-field">
              <label
                htmlFor={
                  secretLocked('hasKeyPassphrase', 'removeKeyPassphrase', 'keyPassphrase')
                    ? undefined
                    : fieldId('keyPassphrase')
                }
              >
                {t('connectionBar.fields.passphrase')}
              </label>
              {secret(
                fieldId('keyPassphrase'),
                'keyPassphrase',
                'hasKeyPassphrase',
                'removeKeyPassphrase',
                'siteManagerDialog.removeSavedPassphrase',
                'siteManagerDialog.changeSavedPassphrase',
              )}
            </div>
          ) : (
            <div className="settings-field">
              <label
                htmlFor={
                  secretLocked('hasPassword', 'removePassword', 'password')
                    ? undefined
                    : fieldId('password')
                }
              >
                {t('connectionBar.fields.password')}
              </label>
              {secret(
                fieldId('password'),
                'password',
                'hasPassword',
                'removePassword',
                'siteManagerDialog.removeSavedPassword',
                'siteManagerDialog.changeSavedPassword',
              )}
            </div>
          )}
        </div>
      )}
      {form.kind !== 'local' &&
        (form.protocol === 'ftps' || isWebdav) &&
        toggle(
          'connectionBar.secureToggle.label',
          !form.allowInvalidCert,
          (checked) => setForm((current) => ({ ...current, allowInvalidCert: !checked })),
          <button
            ref={caCertButtonRef}
            type="button"
            className="btn btn-icon field-icon-btn"
            aria-label={t('siteManagerDialog.fields.caCertFile')}
            data-tooltip={form.caCertPath || t('connectionBar.fields.chooseCaCertFile')}
            disabled={form.allowInvalidCert}
            onClick={handler(onChooseCaCertFile)}
          >
            <Icon name="badgeCheck" size={14} />
          </button>,
        )}
      {form.kind !== 'local' &&
        (form.protocol === 'ftps' || isWebdav) &&
        !form.allowInvalidCert &&
        form.caCertPath &&
        attachedFile(form.caCertPath, 'siteManagerDialog.removeCaCertFile', () => {
          setForm((current) => ({ ...current, caCertPath: '' }));
          caCertButtonRef.current?.focus();
        })}
      {form.kind !== 'local' &&
        isCleartextWebdav &&
        toggle('connectionBar.cleartextToggle.label', form.allowCleartextAuth, (checked) =>
          setForm((current) => ({ ...current, allowCleartextAuth: checked })),
        )}
      {form.kind !== 'local' && isCleartextWebdav && (
        <p className="settings-hint site-field-hint">
          {t('connectionBar.cleartextToggle.tooltip')}
        </p>
      )}
      {form.kind !== 'local' &&
        form.protocol === 'sftp' &&
        toggle(
          'connectionBar.authToggle.label',
          !!form.useKeyAuth,
          (checked) => {
            if (checked) onClearSecret('password');
            setForm((current) => ({ ...current, useKeyAuth: checked }));
          },
          isKeyAuth && (
            <button
              ref={keyFileButtonRef}
              type="button"
              className="btn btn-icon field-icon-btn"
              aria-label={t('siteManagerDialog.fields.keyFile')}
              data-tooltip={form.keyPath || t('connectionBar.fields.chooseKeyFile')}
              onClick={handler(onChooseKeyFile)}
            >
              <Icon name="key" size={14} />
            </button>
          ),
        )}
      {form.kind !== 'local' &&
        isKeyAuth &&
        form.keyPath &&
        attachedFile(form.keyPath, 'siteManagerDialog.removeKeyFile', () => {
          onClearKeyFile?.();
          setForm((current) => ({ ...current, keyPath: '' }));
          keyFileButtonRef.current?.focus();
        })}
      {form.kind !== 'local' && isKeyAuth && rsaKeySelected && (
        <p className="settings-hint site-field-hint" role="status">
          {t('connectionBar.rsaKeyWarning')}
        </p>
      )}
      {form.kind !== 'local' &&
        form.protocol === 'sftp' &&
        toggle('siteManagerDialog.openTerminalOnConnect', !!form.openTerminalOnConnect, (checked) =>
          setForm((current) => ({ ...current, openTerminalOnConnect: checked })),
        )}
      {form.kind !== 'local' && (
        <details
          ref={advancedRef}
          className="site-advanced site-section-divider"
          open={advancedOpen}
          onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}
        >
          <summary>
            <Icon name="chevronDown" size={13} />
            {t('siteManagerDialog.advancedSettings')}
          </summary>
          <div ref={advancedBodyRef} className="site-advanced-body">
            {field('siteManagerDialog.fields.remotePath', 'remotePath', {
              placeholder: t('siteManagerDialog.remotePathPlaceholder'),
              spellCheck: false,
              autoCapitalize: 'off',
            })}
            {isFtp && (
              <>
                <div className="settings-field">
                  <label id={fieldId('encoding-label')} htmlFor={fieldId('encoding')}>
                    {t('siteManagerDialog.fields.encoding')}
                  </label>
                  <SelectMenu
                    id={fieldId('encoding')}
                    labelledBy={fieldId('encoding-label')}
                    label={t('siteManagerDialog.fields.encoding')}
                    value={form.encoding}
                    onChange={(value) => setForm((current) => ({ ...current, encoding: value }))}
                    options={[
                      { value: '', label: t('siteManagerDialog.encodings.utf8') },
                      ...SITE_ENCODINGS.map(({ value, name, script }) => ({
                        value,
                        label: `${t(`siteManagerDialog.encodings.${script}`)} (${name})`,
                      })),
                    ]}
                    rootClassName="language-select site-folder-select site-encoding-select"
                    triggerClassName="language-select-trigger"
                    dropdownClassName="language-select-dropdown site-folder-dropdown site-encoding-dropdown"
                    valueClassName="language-select-value"
                    caretClassName="language-select-caret"
                  />
                </div>
                <p className="settings-hint site-field-hint">
                  {t('siteManagerDialog.encodingHint')}
                </p>
              </>
            )}
            <div className="settings-field">
              <label id={fieldId('maxConnections-label')} htmlFor={fieldId('maxConnections')}>
                {t('siteManagerDialog.fields.maxConnections')}
              </label>
              <div className="site-connection-limit-control">
                <SelectMenu
                  id={fieldId('maxConnections')}
                  labelledBy={fieldId('maxConnections-label')}
                  label={t('siteManagerDialog.fields.maxConnections')}
                  value={limitConnections ? 'limit' : ''}
                  onChange={(value) => {
                    setLimitConnections(!!value);
                    onClearFieldError('maxConnections');
                    setForm((current) => ({
                      ...current,
                      maxConnections: value ? current.maxConnections || '4' : '',
                    }));
                  }}
                  options={[
                    { value: '', label: t('siteManagerDialog.connectionLimit.none') },
                    { value: 'limit', label: t('siteManagerDialog.connectionLimit.limited') },
                  ]}
                  rootClassName="language-select site-folder-select site-encoding-select"
                  triggerClassName="language-select-trigger"
                  dropdownClassName="language-select-dropdown site-folder-dropdown site-encoding-dropdown"
                  valueClassName="language-select-value"
                  caretClassName="language-select-caret"
                />
                {limitConnections && (
                  <input
                    ref={(element) => {
                      fieldRefs.current.maxConnections = element;
                    }}
                    type="number"
                    autoComplete="off"
                    min={2}
                    max={MAX_SITE_CONNECTIONS}
                    step={1}
                    className="site-connection-limit-input"
                    aria-label={t('siteManagerDialog.connectionLimit.count')}
                    aria-describedby={
                      fieldErrors.maxConnections
                        ? `${errorId('maxConnections')} ${fieldId('maxConnections-hint')}`
                        : fieldId('maxConnections-hint')
                    }
                    aria-invalid={
                      Boolean(fieldErrors.maxConnections) ||
                      !isValidConnectionLimit(form.maxConnections)
                    }
                    value={form.maxConnections}
                    onChange={onField('maxConnections')}
                    // An emptied count means no limit, which the select should say.
                    onBlur={() => {
                      if (!form.maxConnections.trim()) setLimitConnections(false);
                    }}
                  />
                )}
              </div>
            </div>
            {renderFieldError('maxConnections')}
            {limitConnections && (
              <p className="settings-hint site-field-hint" id={fieldId('maxConnections-hint')}>
                {t('siteManagerDialog.maxConnectionsHint')}
              </p>
            )}
            {!isNew && form.maxConnections !== initialMaxConnections && (
              <p className="settings-hint site-field-hint site-field-note" role="status">
                {t('siteManagerDialog.maxConnectionsChanged')}
              </p>
            )}
          </div>
        </details>
      )}
      <button type="submit" hidden aria-hidden="true" tabIndex={-1} />
    </form>
  );
}
