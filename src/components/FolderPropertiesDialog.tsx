import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  CommandResult,
  EventSubscription,
  FolderStats,
  FolderStatsProgress,
  FolderStatsResult,
} from '../platform/ipcContracts.ts';
import type { FriendlyErrorInput } from '../shared/errorMessages.ts';
import { commandResultError, friendlyError } from '../shared/errorMessages.ts';
import { formatBytes } from '../shared/format.ts';
import type { FolderPropertiesTarget } from '../shared/paneContracts.ts';
import Modal from './Modal.tsx';

export interface FolderStatsApi {
  countLocal: (requestId: string, localPath: string) => Promise<FolderStatsResult>;
  cancelLocal: (requestId: string) => Promise<CommandResult>;
  countRemote: (
    requestId: string,
    connectionId: string,
    remotePath: string,
  ) => Promise<FolderStatsResult>;
  cancelRemote: (requestId: string) => Promise<CommandResult>;
  onProgress: EventSubscription<FolderStatsProgress>;
}

interface FolderPropertiesDialogProps {
  target: FolderPropertiesTarget;
  formatDate: (value: string | number | null | undefined) => string;
  statsApi: FolderStatsApi;
  onStatsResolved?: ((target: FolderPropertiesTarget, stats: FolderStats) => void) | undefined;
  onClose: () => void;
}

type CountPhase = 'counting' | 'done' | 'cancelled' | 'error';

const EMPTY_STATS: FolderStats = {
  folders: 0,
  files: 0,
  totalBytes: 0,
  skippedLinks: 0,
  skippedUnreadable: 0,
  truncated: false,
};

function formatInteger(value: number, language: string): string {
  try {
    return value.toLocaleString(language);
  } catch {
    return value.toLocaleString('en');
  }
}

export default function FolderPropertiesDialog({
  target,
  formatDate,
  statsApi,
  onStatsResolved,
  onClose,
}: FolderPropertiesDialogProps) {
  const { t, i18n } = useTranslation();
  const [phase, setPhase] = useState<CountPhase>('counting');
  const [stats, setStats] = useState<FolderStats>(EMPTY_STATS);
  const [hasProgress, setHasProgress] = useState(false);
  const [error, setError] = useState<FriendlyErrorInput>(null);
  const onStatsResolvedRef = useRef(onStatsResolved);
  onStatsResolvedRef.current = onStatsResolved;

  const requestIdRef = useRef<string | null>(null);
  const settledRef = useRef(false);
  const cancelledByUserRef = useRef(false);

  const cancelRequest = (requestId: string) =>
    target.kind === 'local' ? statsApi.cancelLocal(requestId) : statsApi.cancelRemote(requestId);

  useEffect(() => {
    let active = true;
    settledRef.current = false;
    cancelledByUserRef.current = false;

    if (target.kind === 'remote' && !target.connectionId) {
      settledRef.current = true;
      setError({ code: 'connectionLost' });
      setPhase('error');
      return undefined;
    }

    const requestId = crypto.randomUUID();
    requestIdRef.current = requestId;
    let started = false;
    const isStopped = () => !active || cancelledByUserRef.current;

    const unsubscribe = statsApi.onProgress((progress) => {
      if (isStopped() || progress.requestId !== requestId) return;
      setHasProgress(true);
      setStats((current) => ({
        ...current,
        folders: progress.folders,
        files: progress.files,
        totalBytes: progress.totalBytes,
        skippedLinks: progress.skippedLinks,
        skippedUnreadable: progress.skippedUnreadable,
      }));
    });

    void unsubscribe.ready.then(async () => {
      if (isStopped()) return;
      started = true;
      try {
        const result =
          target.kind === 'local'
            ? await statsApi.countLocal(requestId, target.path)
            : await statsApi.countRemote(requestId, target.connectionId!, target.path);
        if (isStopped()) return;
        settledRef.current = true;
        if (result.ok && result.stats) {
          setStats(result.stats);
          setHasProgress(true);
          setPhase('done');
          onStatsResolvedRef.current?.(target, result.stats);
        } else if (result.errorCode === 'cancelled') {
          setPhase('cancelled');
        } else {
          setError(commandResultError(result));
          setPhase('error');
        }
      } catch (caught: unknown) {
        if (isStopped()) return;
        settledRef.current = true;
        setError(caught instanceof Error ? caught.message : { code: 'internal' });
        setPhase('error');
      }
    });

    return () => {
      active = false;
      unsubscribe();
      if (started && !settledRef.current) {
        settledRef.current = true;
        void cancelRequest(requestId);
      }
    };
    // `target` identity stays fixed per dialog mount (keyed by kind/connectionId/path in AppDialogs).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target.kind, target.connectionId, target.path, statsApi]);

  const handleCancel = () => {
    if (phase !== 'counting') return;
    cancelledByUserRef.current = true;
    settledRef.current = true;
    setPhase('cancelled');
    if (requestIdRef.current) {
      void cancelRequest(requestIdRef.current);
    }
  };

  const showTotals = phase !== 'error' || hasProgress;
  const containsSummary = t('filePane.summaryFoldersAndFiles', {
    folders: t('filePane.summaryFolders', { count: stats.folders }),
    files: t('filePane.summaryFiles', { count: stats.files }),
  });
  const exactBytes =
    stats.totalBytes >= 1024
      ? ` (${formatInteger(stats.totalBytes, i18n.language)} ${t('common.units.byte')})`
      : '';
  const modifiedLabel =
    target.modifiedAt !== undefined && target.modifiedAt !== null && target.modifiedAt !== ''
      ? formatDate(target.modifiedAt)
      : '';
  const hasNotes =
    phase === 'cancelled' ||
    phase === 'error' ||
    stats.skippedLinks > 0 ||
    stats.skippedUnreadable > 0 ||
    stats.truncated;

  return (
    <Modal
      title={t('folderProperties.title')}
      onClose={onClose}
      className="modal-folder-properties"
      footer={
        <button
          type="button"
          className={phase === 'counting' ? 'btn' : 'btn btn-primary'}
          data-action={
            phase === 'counting' ? 'folder-properties-cancel' : 'folder-properties-close'
          }
          onClick={phase === 'counting' ? handleCancel : onClose}
        >
          {phase === 'counting' ? t('common.cancel') : t('common.close')}
        </button>
      }
    >
      <dl className="folder-props-grid">
        <div className="folder-props-group">
          <dt>{t('folderProperties.name')}</dt>
          <dd className="folder-props-mono">
            <bdi>{target.name}</bdi>
          </dd>
          <dt>{t('folderProperties.path')}</dt>
          <dd className="folder-props-mono">
            <bdi>{target.path}</bdi>
          </dd>
          {modifiedLabel && (
            <>
              <dt>{t('folderProperties.modified')}</dt>
              <dd>{modifiedLabel}</dd>
            </>
          )}
          {target.permissions && (
            <>
              <dt>{t('folderProperties.permissions')}</dt>
              <dd className="folder-props-mono">
                <bdi dir="ltr">{target.permissions}</bdi>
              </dd>
            </>
          )}
        </div>
        <div className="folder-props-group folder-props-section">
          <dt>{t('folderProperties.contains')}</dt>
          <dd data-field="contains">{showTotals ? containsSummary : '—'}</dd>
          <dt>{t('folderProperties.totalSize')}</dt>
          <dd data-field="total-size">
            {showTotals ? (
              <>
                {formatBytes(stats.totalBytes)}
                {exactBytes && <span className="folder-props-exact">{exactBytes}</span>}
              </>
            ) : (
              '—'
            )}
          </dd>
        </div>
      </dl>

      {phase === 'counting' && (
        <div className="folder-props-status" role="status" aria-live="polite">
          <span className="folder-props-spinner" aria-hidden="true" />
          <span>{t('folderProperties.counting')}</span>
        </div>
      )}

      {hasNotes && (
        <div className="folder-props-notes">
          {phase === 'error' && (
            <p className="folder-props-error" role="alert">
              {friendlyError(error) || t('errors.internal')}
            </p>
          )}
          {phase === 'cancelled' && <p role="status">{t('folderProperties.cancelled')}</p>}
          {stats.skippedLinks > 0 && (
            <p>{t('folderProperties.skippedLinks', { count: stats.skippedLinks })}</p>
          )}
          {stats.skippedUnreadable > 0 && (
            <p>{t('folderProperties.skippedUnreadable', { count: stats.skippedUnreadable })}</p>
          )}
          {stats.truncated && <p>{t('folderProperties.truncated')}</p>}
        </div>
      )}
    </Modal>
  );
}
