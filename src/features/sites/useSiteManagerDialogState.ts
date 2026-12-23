import type { Dispatch, SetStateAction } from 'react';
import { useCallback, useMemo, useReducer } from 'react';
import type { ErrorStackItem } from '../../shared/errorStack.ts';
import { dismissErrorItem, pushErrorItem } from '../../shared/errorStack.ts';
import type { SiteForm } from './siteForm.ts';
import { createSiteForm } from './siteForm.ts';

export interface SiteDeleteTarget {
  kind: 'site' | 'folder';
  id: string;
  name: string;
}

export type PendingSiteDelete = SiteDeleteTarget | SiteDeleteTarget[];

export interface SiteManagerDialogState {
  editingId: string | null;
  form: SiteForm;
  error: string;
  errors: ErrorStackItem[];
  saving: boolean;
  pendingDelete: PendingSiteDelete | null;
  addingFolder: boolean;
  addingFolderParentId: string | null;
  newFolderName: string;
  renamingFolderId: string | null;
  renameFolderName: string;
  renamingSiteId: string | null;
  renameSiteName: string;
}

type SiteManagerDialogAction =
  | { type: 'patch'; value: Partial<SiteManagerDialogState> }
  | { type: 'set'; key: keyof SiteManagerDialogState; value: unknown }
  | { type: 'dismissError'; id?: number | undefined };

type SiteManagerSetters = {
  [Key in Exclude<keyof SiteManagerDialogState, 'errors'> as `set${Capitalize<Key>}`]: Dispatch<
    SetStateAction<SiteManagerDialogState[Key]>
  >;
};

const initialState = (form?: SiteForm): SiteManagerDialogState => ({
  editingId: form ? '__new__' : null,
  form: form ? { ...form, password: '', keyPassphrase: '' } : createSiteForm(),
  error: '',
  errors: [],
  saving: false,
  pendingDelete: null,
  addingFolder: false,
  addingFolderParentId: null,
  newFolderName: '',
  renamingFolderId: null,
  renameFolderName: '',
  renamingSiteId: null,
  renameSiteName: '',
});

export function siteManagerDialogReducer(
  state: SiteManagerDialogState,
  action: SiteManagerDialogAction,
): SiteManagerDialogState {
  if (action.type === 'dismissError') {
    const errors = dismissErrorItem(state.errors, action.id);
    return { ...state, errors, error: errors[0]?.text ?? '' };
  }
  if (action.type === 'patch') {
    const next = { ...state, ...action.value };
    if ('error' in action.value && !('errors' in action.value)) {
      next.errors = pushErrorItem(state.errors, action.value.error ?? '');
    }
    return next;
  }
  const value =
    typeof action.value === 'function'
      ? (
          action.value as (
            previous: SiteManagerDialogState[keyof SiteManagerDialogState],
          ) => unknown
        )(state[action.key])
      : action.value;
  if (action.key === 'error') {
    const text = typeof value === 'string' ? value : '';
    const errors = pushErrorItem(state.errors, text);
    return { ...state, error: text, errors };
  }
  return { ...state, [action.key]: value };
}

export interface SiteManagerDialogModel extends SiteManagerDialogState, SiteManagerSetters {
  patch: (value: Partial<SiteManagerDialogState>) => void;
  dismissError: (id?: number) => void;
}

export function useSiteManagerDialogState(initialForm?: SiteForm): SiteManagerDialogModel {
  const [state, dispatch] = useReducer(siteManagerDialogReducer, initialForm, initialState);
  const set = useCallback(
    <Key extends keyof SiteManagerDialogState>(key: Key) =>
      (value: SetStateAction<SiteManagerDialogState[Key]>) =>
        dispatch({ type: 'set', key, value }),
    [],
  );
  const patch = useCallback(
    (value: Partial<SiteManagerDialogState>) => dispatch({ type: 'patch', value }),
    [],
  );
  const dismissError = useCallback((id?: number) => dispatch({ type: 'dismissError', id }), []);
  const setters = useMemo(
    () => ({
      setAddingFolder: set('addingFolder'),
      setAddingFolderParentId: set('addingFolderParentId'),
      setEditingId: set('editingId'),
      setError: set('error'),
      setForm: set('form'),
      setNewFolderName: set('newFolderName'),
      setPendingDelete: set('pendingDelete'),
      setRenameFolderName: set('renameFolderName'),
      setRenamingFolderId: set('renamingFolderId'),
      setRenameSiteName: set('renameSiteName'),
      setRenamingSiteId: set('renamingSiteId'),
      setSaving: set('saving'),
    }),
    [set],
  );

  return {
    ...state,
    patch,
    dismissError,
    ...setters,
  };
}
