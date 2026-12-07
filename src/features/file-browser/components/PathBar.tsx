import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import ContextMenu from '../../../components/ContextMenu.tsx';
import FolderList from '../../../components/FolderList.tsx';
import Icon from '../../../components/Icon.tsx';
import type { IconName } from '../../../components/Icon.tsx';
import { useRovingTabIndex } from '../../../hooks/useRovingTabIndex.ts';
import type { PaneKind } from '../panes/paneModel.ts';

const PATH_BUTTONS = ':scope > button:not([hidden]), :scope > .crumb-drive > button';

export interface PathCrumb {
  path: string;
  label: ReactNode;
  icon?: IconName;
}

interface PathBarProps {
  kind: PaneKind;
  dragOverPath?: string | null | undefined;
  crumbs: readonly PathCrumb[];
  onCrumbClick: (path: string) => void;
  onDriveMenuOpen?: ((event: ReactMouseEvent<HTMLElement>) => void) | undefined;
  driveMenuOpen?: boolean | undefined;
  onPathSubmit?: ((path: string) => void) | undefined;
}

export default function PathBar({
  kind,
  dragOverPath,
  crumbs,
  onCrumbClick,
  onDriveMenuOpen,
  driveMenuOpen = false,
  onPathSubmit,
}: PathBarProps) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const [tailStart, setTailStart] = useState(1);
  const [hiddenMenu, setHiddenMenu] = useState<{ x: number; y: number; aboveY: number } | null>(
    null,
  );
  const containerRef = useRef<HTMLElement>(null);
  const editTriggerRef = useRef<HTMLButtonElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);
  const roving = useRovingTabIndex(containerRef, PATH_BUTTONS, !editing);
  const fullPath = crumbs.at(-1)?.path ?? '';
  const pathKey = useMemo(() => crumbs.map((crumb) => crumb.path).join(' '), [crumbs]);

  useLayoutEffect(() => {
    const container = containerRef.current;
    const measure = measureRef.current;
    if (!container || !measure || editing) return undefined;
    const recompute = () => {
      const count = crumbs.length;
      if (count <= 1) {
        setTailStart(1);
        return;
      }
      const children = Array.from(measure.children);
      // The measuring row is rendered from the same crumbs, so every index
      // below exists; treating a missing one as zero keeps a mid-render
      // measurement from throwing instead of just folding one crumb early.
      const widthOf = (index: number) => children[index]?.getBoundingClientRect().width ?? 0;
      const at = (widths: readonly number[], index: number) => widths[index] ?? 0;
      const crumbWidths: number[] = [];
      const separatorWidths: number[] = [];
      let childIndex = 0;
      crumbWidths[0] = widthOf(childIndex++);
      for (let index = 1; index < count; index += 1) {
        separatorWidths[index] = widthOf(childIndex++);
        crumbWidths[index] = widthOf(childIndex++);
      }
      const ellipsisWidth = widthOf(childIndex);
      const styles = getComputedStyle(container);
      const gap = parseFloat(styles.columnGap || styles.gap) || 0;
      const available =
        container.clientWidth - parseFloat(styles.paddingLeft) - parseFloat(styles.paddingRight);
      const unit = (index: number) => 2 * gap + at(separatorWidths, index) + at(crumbWidths, index);
      const suffixWidths: number[] = new Array<number>(count);
      suffixWidths[count - 1] = unit(count - 1);
      for (let index = count - 2; index >= 1; index -= 1) {
        suffixWidths[index] = at(suffixWidths, index + 1) + unit(index);
      }
      if (at(crumbWidths, 0) + at(suffixWidths, 1) <= available) {
        setTailStart(1);
        return;
      }
      const ellipsisUnit = 2 * gap + at(separatorWidths, 1) + ellipsisWidth;
      let nextTailStart = count - 1;
      for (let index = 2; index < count; index += 1) {
        if (at(crumbWidths, 0) + ellipsisUnit + at(suffixWidths, index) <= available) {
          nextTailStart = index;
          break;
        }
      }
      setTailStart(nextTailStart);
    };
    recompute();
    const observer = new ResizeObserver(recompute);
    observer.observe(container);
    return () => observer.disconnect();
  }, [crumbs, editing, pathKey]);

  const startEditing = () => {
    if (!onPathSubmit || editing) return;
    setValue(fullPath);
    setEditing(true);
  };
  const commit = () => {
    // Explorer's "Copy as path" wraps the path in quotes.
    const nextValue = value
      .trim()
      .replace(/^"(.*)"$/, '$1')
      .trim();
    // The field goes away; the keys go on to the list it opened, as in Explorer.
    containerRef.current?.closest<HTMLElement>('.pane')?.focus();
    setEditing(false);
    if (nextValue) onPathSubmit?.(nextValue);
  };
  const cancel = () => {
    // Return focus to the edit-path trigger once the field unmounts.
    flushSync(() => setEditing(false));
    editTriggerRef.current?.focus();
  };
  const renderCrumb = (crumb: PathCrumb, index: number, measured = false) => {
    const isDriveCrumb = index === 0 && kind === 'local' && Boolean(onDriveMenuOpen);
    const isCurrent = index === crumbs.length - 1;
    const iconLabel = crumb.icon && typeof crumb.label === 'string' ? crumb.label : undefined;
    const content = crumb.icon ? <Icon name={crumb.icon} size={13} /> : <bdi>{crumb.label}</bdi>;
    const dragClass = !measured && dragOverPath === crumb.path ? 'drag-target' : '';
    return (
      <React.Fragment key={crumb.path}>
        {index > 0 && (
          <span className="sep" aria-hidden="true">
            /
          </span>
        )}
        {measured ? (
          <span className={`crumb ${isDriveCrumb ? 'crumb-drive' : ''}`}>
            {isDriveCrumb ? (
              <>
                <span className="crumb-drive-label">{content}</span>
                <span className="crumb-drive-chev" aria-hidden="true">
                  <Icon name="chevronDown" size={11} />
                </span>
              </>
            ) : (
              content
            )}
          </span>
        ) : isDriveCrumb ? (
          <span
            className={`crumb crumb-drive ${dragClass}`}
            data-drop-path={crumb.path}
            onClick={(event) => {
              event.stopPropagation();
              onCrumbClick(crumb.path);
            }}
          >
            <button
              type="button"
              className="crumb-drive-label"
              aria-label={iconLabel}
              aria-current={isCurrent ? 'location' : undefined}
              data-tooltip={crumb.icon ? crumb.label : undefined}
              onClick={(event) => {
                event.stopPropagation();
                onCrumbClick(crumb.path);
              }}
            >
              {content}
            </button>
            <button
              type="button"
              className={`crumb-drive-chev ${driveMenuOpen ? 'open' : ''}`}
              aria-haspopup="menu"
              aria-expanded={driveMenuOpen}
              aria-label={t('filePane.changeDriveTooltip')}
              data-tooltip={t('filePane.changeDriveTooltip')}
              onMouseDown={(event) => {
                if (driveMenuOpen) event.stopPropagation();
              }}
              onClick={(event) => {
                event.stopPropagation();
                onDriveMenuOpen!(event);
              }}
            >
              <Icon name="chevronDown" size={11} />
            </button>
          </span>
        ) : (
          <button
            type="button"
            className={`crumb ${dragClass}`}
            data-drop-path={crumb.path}
            aria-label={iconLabel}
            aria-current={isCurrent ? 'location' : undefined}
            data-tooltip={crumb.icon ? crumb.label : undefined}
            onClick={(event) => {
              event.stopPropagation();
              onCrumbClick(crumb.path);
            }}
          >
            {content}
          </button>
        )}
      </React.Fragment>
    );
  };

  return (
    <>
      <nav
        className="pane-path"
        ref={containerRef}
        aria-label={t('filePane.pathAriaLabel')}
        onClick={startEditing}
        onFocusCapture={roving.onFocusCapture}
        onKeyDown={roving.onKeyDown}
      >
        {editing ? (
          <input
            className="path-input"
            autoFocus
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="off"
            aria-label={t('filePane.editPathAriaLabel')}
            value={value}
            onClick={(event) => event.stopPropagation()}
            onFocus={(event) => event.target.select()}
            onChange={(event) => setValue(event.target.value)}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === 'Enter') commit();
              if (event.key === 'Escape') cancel();
            }}
            onBlur={() => setEditing(false)}
          />
        ) : (
          <>
            {crumbs.map((crumb, index) => {
              if (index > 0 && index < tailStart) return null;
              return (
                <React.Fragment key={crumb.path}>
                  {index === tailStart && tailStart > 1 && (
                    <>
                      <span className="sep" aria-hidden="true">
                        /
                      </span>
                      <button
                        type="button"
                        className={`crumb crumb-ellipsis ${hiddenMenu ? 'open' : ''}`}
                        aria-haspopup="menu"
                        aria-expanded={hiddenMenu !== null}
                        aria-label={t('filePane.hiddenFoldersAriaLabel')}
                        data-tooltip={t('filePane.hiddenFoldersAriaLabel')}
                        onMouseDown={(event) => {
                          if (hiddenMenu) event.stopPropagation();
                        }}
                        onClick={(event) => {
                          event.stopPropagation();
                          const rect = event.currentTarget.getBoundingClientRect();
                          const rtl = document.documentElement.dir === 'rtl';
                          setHiddenMenu((open) =>
                            open
                              ? null
                              : {
                                  x: rtl ? rect.right : rect.left,
                                  y: rect.bottom,
                                  aboveY: rect.top,
                                },
                          );
                        }}
                      >
                        …
                      </button>
                    </>
                  )}
                  {renderCrumb(crumb, index)}
                </React.Fragment>
              );
            })}
          </>
        )}
        {onPathSubmit && (
          <button
            ref={editTriggerRef}
            type="button"
            className="pane-path-edit-trigger"
            hidden={editing}
            aria-label={t('filePane.editPathAriaLabel')}
            onClick={(event) => {
              event.stopPropagation();
              startEditing();
            }}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return;
              event.preventDefault();
              event.stopPropagation();
              startEditing();
            }}
          />
        )}
        <div className="pane-path pane-path-measure" ref={measureRef} aria-hidden="true">
          {crumbs.map((crumb, index) => renderCrumb(crumb, index, true))}
          <span className="crumb crumb-ellipsis">…</span>
        </div>
      </nav>
      {/* Outside the bar, whose click and Enter would turn it into the path field. */}
      {hiddenMenu && (
        <ContextMenu
          {...hiddenMenu}
          className="path-hidden-menu"
          onClose={() => setHiddenMenu(null)}
        >
          {/* The folders the bar has no room for, nearest first, as in Explorer. */}
          <FolderList
            folders={crumbs
              .slice(1, tailStart)
              .reverse()
              .map((crumb) => ({ key: crumb.path, label: crumb.label }))}
            onChoose={(path) => {
              setHiddenMenu(null);
              onCrumbClick(path);
            }}
          />
        </ContextMenu>
      )}
    </>
  );
}
