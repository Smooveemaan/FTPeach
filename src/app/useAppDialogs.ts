import { useCallback, useMemo, useReducer, useRef } from 'react';
import type { ConfirmDefaultFocus } from '../components/ConfirmDialog.tsx';
import type { MenuItem } from '../components/MenuItems.tsx';
import type {
  ConflictFileDetails,
  FileEntry,
  FolderPropertiesTarget,
  NameConflictDecision,
  NameConflictKind,
  NameConflictPromptOptions,
  PaneId,
} from '../shared/paneContracts.ts';
import type { SettingsCategoryId } from '../features/settings/index.ts';
import type { SiteForm, SiteManagerKind } from '../features/sites/index.ts';

export interface SiteManagerDialogRequest {
  kind: SiteManagerKind;
  paneId?: PaneId | undefined;
}

interface ConfirmState {
  title: string;
  message: string;
  onConfirm: () => unknown;
  onCancel?: (() => unknown) | undefined;
  confirmLabel: string;
  danger?: boolean | undefined;
  defaultFocus?: ConfirmDefaultFocus | undefined;
}
interface NameConflictState {
  id: number;
  name: string;
  remaining: number;
  kind: NameConflictKind;
  allowMerge: boolean;
  remainingIncludesFolders: boolean;
  source?: ConflictFileDetails | undefined;
  destination?: ConflictFileDetails | undefined;
  resumableBytes?: number | undefined;
  uncertainTimestamp?: boolean | undefined;
  onDecision: (decision: NameConflictDecision) => unknown;
}
export interface MoveToTarget {
  id: PaneId;
  names: string[];
  folders: string[];
}
export interface ChmodTarget {
  id: PaneId;
  entry: FileEntry;
  mode: string;
}
export interface DriveMenu {
  id: PaneId;
  x: number;
  y: number;
  aboveY?: number | undefined;
  items: MenuItem[];
}
export interface DialogState {
  showSettings: boolean | SettingsCategoryId;
  showAbout: boolean;
  showSaveSite: SiteForm | false;
  siteManagerDialog: SiteManagerDialogRequest | null;
  showExportSettings: boolean;
  showImportSettings: boolean;
  newFolderTarget: PaneId | null;
  newFileTarget: PaneId | null;
  moveToTarget: MoveToTarget | null;
  chmodTarget: ChmodTarget | null;
  folderPropertiesTarget: FolderPropertiesTarget | null;
  driveMenu: DriveMenu | null;
  confirmState: ConfirmState | null;
  nameConflict: NameConflictState | null;
  vaultUnlockRetries: Array<() => unknown>;
}
type DialogValue<K extends keyof DialogState> =
  DialogState[K] | ((previous: DialogState[K]) => DialogState[K]);
type DialogAction = {
  [K in keyof DialogState]: { type: 'set'; name: K; value: DialogValue<K> };
}[keyof DialogState];
type DialogSetters = {
  [K in keyof DialogState as `set${Capitalize<string & K>}`]: (value: DialogValue<K>) => void;
};

export const INITIAL_DIALOG_STATE: DialogState = {
  showSettings: false,
  showAbout: false,
  showSaveSite: false,
  siteManagerDialog: null,
  showExportSettings: false,
  showImportSettings: false,
  newFolderTarget: null,
  newFileTarget: null,
  moveToTarget: null,
  chmodTarget: null,
  folderPropertiesTarget: null,
  driveMenu: null,
  confirmState: null,
  nameConflict: null,
  vaultUnlockRetries: [],
};

/**
 * Whether a dialog covers the window. Global shortcuts wait while one does: a
 * command would act on panes the user cannot reach, or open another dialog
 * underneath this one. The drive menu is a menu and closes on the next key.
 */
export function anyDialogOpen(state: DialogState): boolean {
  return (Object.keys(INITIAL_DIALOG_STATE) as (keyof DialogState)[]).some((name) => {
    const value = state[name];
    return name !== 'driveMenu' && (Array.isArray(value) ? value.length > 0 : !!value);
  });
}

export function dialogReducer(state: DialogState, action: DialogAction): DialogState {
  const value =
    typeof action.value === 'function'
      ? (action.value as (previous: DialogState[keyof DialogState]) => unknown)(state[action.name])
      : action.value;
  return { ...state, [action.name]: value };
}

export interface ConfirmRequestOptions {
  title: string;
  confirmLabel: string;
  danger?: boolean | undefined;
  defaultFocus?: ConfirmDefaultFocus | undefined;
  onCancel?: (() => unknown) | undefined;
}

export interface AppDialogs extends DialogState, DialogSetters {
  requestConfirm: (
    message: string,
    onConfirm: () => unknown,
    options: ConfirmRequestOptions,
  ) => void;
  requestNameConflict: (
    name: string,
    remaining: number,
    onDecision: (decision: NameConflictDecision) => unknown,
    options?: NameConflictPromptOptions,
  ) => void;
}

export function useAppDialogs(): AppDialogs {
  const pendingCancel = useRef<(() => unknown) | undefined>(undefined);
  const pendingNameConflict = useRef<((decision: NameConflictDecision) => unknown) | undefined>(
    undefined,
  );
  const nextNameConflictId = useRef(0);
  const [state, dispatch] = useReducer(dialogReducer, INITIAL_DIALOG_STATE);
  const setters = useMemo<DialogSetters>(
    () =>
      Object.fromEntries(
        Object.keys(INITIAL_DIALOG_STATE).map((name) => [
          `set${name.slice(0, 1).toUpperCase()}${name.slice(1)}`,
          (value: unknown) => {
            if (name === 'confirmState' && value === null) pendingCancel.current = undefined;
            if (name === 'nameConflict' && value === null) pendingNameConflict.current = undefined;
            dispatch({ type: 'set', name, value } as DialogAction);
          },
        ]),
      ) as DialogSetters,
    [],
  );
  const requestConfirm = useCallback(
    (
      message: string,
      onConfirm: () => unknown,
      { title, confirmLabel, danger, defaultFocus, onCancel }: ConfirmRequestOptions,
    ) => {
      const previousCancel = pendingCancel.current;
      pendingCancel.current = undefined;
      previousCancel?.();
      let settled = false;
      const cancel = () => {
        if (settled) return undefined;
        settled = true;
        if (pendingCancel.current === cancel) pendingCancel.current = undefined;
        return onCancel?.();
      };
      const confirm = () => {
        if (settled) return undefined;
        settled = true;
        if (pendingCancel.current === cancel) pendingCancel.current = undefined;
        return onConfirm();
      };
      pendingCancel.current = cancel;
      dispatch({
        type: 'set',
        name: 'confirmState',
        value: {
          title,
          message,
          onConfirm: confirm,
          onCancel: cancel,
          confirmLabel,
          danger,
          defaultFocus,
        },
      });
    },
    [],
  );
  const requestNameConflict = useCallback(
    (
      name: string,
      remaining: number,
      onDecision: (decision: NameConflictDecision) => unknown,
      options?: NameConflictPromptOptions,
    ) => {
      const previousDecision = pendingNameConflict.current;
      pendingNameConflict.current = undefined;
      previousDecision?.({ action: 'skip' });
      let settled = false;
      const decide = (decision: NameConflictDecision) => {
        if (settled) return undefined;
        settled = true;
        if (pendingNameConflict.current === decide) pendingNameConflict.current = undefined;
        return onDecision(decision);
      };
      pendingNameConflict.current = decide;
      nextNameConflictId.current += 1;
      dispatch({
        type: 'set',
        name: 'nameConflict',
        value: {
          id: nextNameConflictId.current,
          name,
          remaining,
          kind: options?.kind ?? 'file',
          allowMerge: options?.allowMerge ?? true,
          remainingIncludesFolders: Boolean(options?.remainingIncludesFolders),
          source: options?.source,
          destination: options?.destination,
          resumableBytes: options?.resumableBytes,
          uncertainTimestamp: options?.uncertainTimestamp,
          onDecision: decide,
        },
      });
    },
    [],
  );

  return { ...state, ...setters, requestConfirm, requestNameConflict };
}
