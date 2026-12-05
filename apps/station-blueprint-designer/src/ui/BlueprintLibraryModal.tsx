import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../core/i18n';
import { type BlueprintLibraryDriver, countLibraryFiles } from '../core/library';
import type {
  BlueprintCategory,
  BlueprintDocument,
  LibraryFileEntry,
  LibraryFolderEntry,
  LibraryNode,
} from '../core/types';
import type { CadThemeId } from '../renderer/theme';
import { BlueprintThumbnail } from './BlueprintThumbnail';
import { NewBlueprintMenu } from './NewBlueprintMenu';

interface BlueprintLibraryModalProps {
  open: boolean;
  mobile?: boolean;
  onClose: () => void;
  driver: BlueprintLibraryDriver;
  fsSupported: boolean;
  tree: LibraryNode[];
  expandedFolders: Record<string, true>;
  onToggleFolderExpanded: (path: string) => void;
  refreshing?: boolean;
  theme: CadThemeId;
  activeSourcePath: string | null;
  stampingPath: string | null;
  onMountLocalFolder: () => void;
  onOpenGitHubConnect: () => void;
  onRefresh: () => void;
  onNewBlueprint: (category?: BlueprintCategory) => void;
  onCreateFolder: (parentFolder: string) => void;
  onImportJsonFile: (file: File) => void;
  onStampFromLibrary: (file: LibraryFileEntry) => void;
  onOpenFromLibrary: (file: LibraryFileEntry) => void;
  onExportFromLibrary: (file: LibraryFileEntry) => void;
  onExportSavFromLibrary: (file: LibraryFileEntry) => void;
  onDeleteEntry: (path: string, isFolder: boolean) => void;
  onMoveFile: (fromPath: string, targetFolder: string) => void;
}

function collectFilesInFolder(nodes: LibraryNode[], folderPath: string): LibraryFileEntry[] {
  const out: LibraryFileEntry[] = [];
  const walk = (list: LibraryNode[]) => {
    for (const node of list) {
      if (node.kind === 'file') {
        if (!folderPath || node.path.startsWith(`${folderPath}/`)) {
          out.push(node);
        }
      } else {
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return out;
}

function collectFolders(nodes: LibraryNode[]): LibraryFolderEntry[] {
  return nodes.filter((n): n is LibraryFolderEntry => n.kind === 'folder');
}

function findDirectChildren(
  nodes: LibraryNode[],
  folderPath: string
): { folders: LibraryFolderEntry[]; files: LibraryFileEntry[] } {
  let targetList: LibraryNode[] = nodes;
  if (folderPath) {
    const findNode = (list: LibraryNode[]): LibraryNode[] | null => {
      for (const n of list) {
        if (n.kind === 'folder') {
          if (n.path === folderPath) return n.children;
          if (folderPath.startsWith(`${n.path}/`)) {
            const sub = findNode(n.children);
            if (sub) return sub;
          }
        }
      }
      return null;
    };
    targetList = findNode(nodes) ?? [];
  }
  const folders: LibraryFolderEntry[] = [];
  const files: LibraryFileEntry[] = [];
  for (const n of targetList) {
    if (n.kind === 'folder') folders.push(n);
    else files.push(n);
  }
  return { folders, files };
}

function filterTreeByQuery(nodes: LibraryNode[], q: string): LibraryNode[] {
  const out: LibraryNode[] = [];
  for (const n of nodes) {
    if (n.kind === 'file') {
      if (
        n.name.toLowerCase().includes(q) ||
        n.blueprintName.toLowerCase().includes(q) ||
        n.path.toLowerCase().includes(q)
      ) {
        out.push(n);
      }
    } else {
      const folderMatch = n.name.toLowerCase().includes(q) || n.path.toLowerCase().includes(q);
      const filteredChildren = folderMatch ? n.children : filterTreeByQuery(n.children, q);
      if (folderMatch || filteredChildren.length > 0) {
        out.push({ ...n, children: filteredChildren });
      }
    }
  }
  return out;
}

export const BlueprintLibraryModal: React.FC<BlueprintLibraryModalProps> = ({
  open,
  mobile = false,
  onClose,
  driver,
  fsSupported,
  tree,
  expandedFolders,
  onToggleFolderExpanded,
  refreshing = false,
  theme,
  activeSourcePath,
  stampingPath,
  onMountLocalFolder,
  onOpenGitHubConnect,
  onRefresh,
  onNewBlueprint,
  onCreateFolder,
  onImportJsonFile,
  onStampFromLibrary,
  onOpenFromLibrary,
  onExportFromLibrary,
  onExportSavFromLibrary,
  onDeleteEntry,
  onMoveFile,
}) => {
  const { isEn, t } = useI18n();
  const [selectedFolder, setSelectedFolder] = useState<string>('');
  const [mobileView, setMobileView] = useState<'tree' | 'grid'>('tree');
  const [search, setSearch] = useState('');
  const [dragPath, setDragPath] = useState<string | null>(null);
  const [dropFolder, setDropFolder] = useState<string | null>(null);
  const [docCache, setDocCache] = useState<Record<string, BlueprintDocument>>({});
  const [loadingPaths, setLoadingPaths] = useState<Record<string, boolean>>({});
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const driverRef = useRef(driver);

  useEffect(() => {
    if (driverRef.current !== driver) {
      driverRef.current = driver;
      setDocCache({});
      setLoadingPaths({});
      setSelectedFolder('');
    }
  }, [driver]);

  useEffect(() => {
    if (open && !mobile) {
      const id = window.setTimeout(() => searchInputRef.current?.focus(), 40);
      return () => window.clearTimeout(id);
    }
  }, [open, mobile]);

  const totalCount = useMemo(() => countLibraryFiles(tree), [tree]);
  const queryNorm = search.trim().toLowerCase();

  // Mobile drill-down grid uses direct children when not searching (eliminates flat 192-card dump & flat pill strip!)
  const directChildren = useMemo(
    () => findDirectChildren(tree, selectedFolder),
    [tree, selectedFolder]
  );

  const visibleFiles = useMemo(() => {
    if (mobile && mobileView === 'grid' && !queryNorm) {
      return directChildren.files;
    }
    const base = collectFilesInFolder(tree, selectedFolder);
    if (!queryNorm) return base;
    return base.filter(
      (f) =>
        f.name.toLowerCase().includes(queryNorm) ||
        f.blueprintName.toLowerCase().includes(queryNorm) ||
        f.path.toLowerCase().includes(queryNorm)
    );
  }, [tree, selectedFolder, queryNorm, mobile, mobileView, directChildren.files]);

  const filteredTree = useMemo(
    () => (queryNorm ? filterTreeByQuery(tree, queryNorm) : tree),
    [tree, queryNorm]
  );

  const breadcrumbs = useMemo(() => {
    if (!selectedFolder) return [];
    const segs = selectedFolder.split('/').filter(Boolean);
    return segs.map((name, idx) => ({
      name,
      path: segs.slice(0, idx + 1).join('/'),
    }));
  }, [selectedFolder]);

  // Only preload thumbnail docs when grid cards are actually displayed (saves bandwidth & battery on mobile tree!)
  const needsThumbnails = open && (!mobile || mobileView === 'grid');

  useEffect(() => {
    if (!needsThumbnails) return;
    let cancelled = false;
    const keyOf = (f: LibraryFileEntry) => `${f.path}@${f.contentHash ?? f.updatedAt}`;
    const queue = visibleFiles.filter((f) => !docCache[keyOf(f)]);
    if (queue.length === 0) return;

    let cursor = 0;
    const concurrency = driver.mode === 'github-private' ? 3 : 6;

    const worker = async () => {
      while (!cancelled) {
        const idx = cursor++;
        if (idx >= queue.length) break;
        const entry = queue[idx];
        const key = keyOf(entry);
        setLoadingPaths((prev) => ({ ...prev, [key]: true }));
        try {
          const { doc } = await driver.readBlueprint(entry.path);
          if (!cancelled) {
            setDocCache((prev) => ({ ...prev, [key]: doc }));
          }
        } catch {
          // Ignore individual preview read error
        } finally {
          if (!cancelled) {
            setLoadingPaths((prev) => {
              if (!prev[key]) return prev;
              const next = { ...prev };
              delete next[key];
              return next;
            });
          }
        }
      }
    };

    const workers = Array.from({ length: Math.min(concurrency, queue.length) }, () => worker());
    void Promise.all(workers);
    return () => {
      cancelled = true;
    };
  }, [needsThumbnails, visibleFiles, driver, docCache]);

  if (!open) return null;

  const formatFileMeta = (file: LibraryFileEntry, loadedDoc: BlueprintDocument | null): string => {
    const isShipCard = (loadedDoc?.category ?? file.category) === 'ship';
    const modCount = loadedDoc ? loadedDoc.modules.length : file.moduleCount;
    const bldCount = loadedDoc ? loadedDoc.buildings.length : file.buildingCount;
    if (isShipCard) {
      return isEn
        ? `Ship · ${modCount}M${file.totalWeightT ? ` · ${file.totalWeightT}t` : ''}`
        : `飞船 · ${modCount}模${file.totalWeightT ? ` · ${file.totalWeightT}t` : ''}`;
    }
    if (modCount > 0 || bldCount > 0) {
      return isEn ? `${modCount}M · ${bldCount}B` : `${modCount}模 · ${bldCount}建`;
    }
    return '—';
  };

  const renderDesktopFolderTree = (folders: LibraryFolderEntry[], depth: number): React.ReactNode =>
    folders.map((folder) => {
      const subFolders = collectFolders(folder.children);
      const hasSubFolders = subFolders.length > 0;
      const isExpanded = Boolean(expandedFolders[folder.path]);
      const isSelected = selectedFolder === folder.path;
      const isDrop = dropFolder === folder.path;
      const count = countLibraryFiles(folder.children);
      return (
        <div key={`mfolder:${folder.path}`}>
          <div
            className={`bpm-folder-row ${isSelected ? 'active' : ''} ${isDrop ? 'drop-target' : ''}`}
            style={{ paddingLeft: 10 + depth * 14 }}
            onClick={() => setSelectedFolder(folder.path)}
            onDragOver={(e) => {
              e.preventDefault();
              setDropFolder(folder.path);
            }}
            onDragLeave={() => setDropFolder((cur) => (cur === folder.path ? null : cur))}
            onDrop={(e) => {
              e.preventDefault();
              setDropFolder(null);
              if (dragPath) onMoveFile(dragPath, folder.path);
              setDragPath(null);
            }}
          >
            {hasSubFolders ? (
              <button
                type="button"
                className="bpm-folder-caret"
                aria-label={isExpanded ? t('折叠文件夹', 'Collapse folder') : t('展开文件夹', 'Expand folder')}
                aria-expanded={isExpanded}
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleFolderExpanded(folder.path);
                }}
              >
                {isExpanded ? '▾' : '▸'}
              </button>
            ) : (
              <span className="bpm-folder-caret spacer" aria-hidden="true" />
            )}
            <span className="bpm-folder-name" title={folder.path}>
              {folder.name}
            </span>
            <span className="bpm-folder-count">{count}</span>
            <span className="bpm-folder-actions" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                className="lib-mini-btn"
                title={t('新建子目录', 'New Subfolder')}
                onClick={() => onCreateFolder(folder.path)}
              >
                +
              </button>
              <button
                type="button"
                className="lib-mini-btn danger"
                title={t('删除目录', 'Delete Folder')}
                onClick={() => {
                  onDeleteEntry(folder.path, true);
                  if (selectedFolder === folder.path || selectedFolder.startsWith(`${folder.path}/`)) {
                    setSelectedFolder('');
                  }
                }}
              >
                ×
              </button>
            </span>
          </div>
          {hasSubFolders && isExpanded && renderDesktopFolderTree(subFolders, depth + 1)}
        </div>
      );
    });

  // Mobile tree view mirrors desktop LibrarySidebar's clean collapsible hierarchy with touch-friendly rows
  const renderMobileTreeNodes = (nodes: LibraryNode[], depth: number): React.ReactNode =>
    nodes.map((node) => {
      if (node.kind === 'folder') {
        const folder = node as LibraryFolderEntry;
        const isExpanded = Boolean(queryNorm) || Boolean(expandedFolders[folder.path]);
        const count = countLibraryFiles(folder.children);
        return (
          <div key={`mtree-dir:${folder.path}`} className="bpm-mtree-group">
            <div
              className="bpm-mtree-row bpm-mtree-folder"
              style={{ paddingLeft: 12 + depth * 16 }}
              onClick={() => onToggleFolderExpanded(folder.path)}
              aria-expanded={isExpanded}
            >
              <span className="bpm-mtree-caret">{isExpanded ? '▾' : '▸'}</span>
              <span className="bpm-mtree-name">{folder.name}</span>
              <span className="bpm-folder-count">{count}</span>
              <button
                type="button"
                className="bpm-mtree-grid-jump"
                title={t('以缩略图打开此目录', 'Open folder in thumbnail view')}
                aria-label={t('以缩略图打开此目录', 'Open folder in thumbnail view')}
                onClick={(e) => {
                  e.stopPropagation();
                  setSelectedFolder(folder.path);
                  setMobileView('grid');
                }}
              >
                ⊞
              </button>
            </div>
            {isExpanded && (
              <div className="bpm-mtree-children">
                {renderMobileTreeNodes(folder.children, depth + 1)}
              </div>
            )}
          </div>
        );
      }

      const file = node as LibraryFileEntry;
      const isEditing = activeSourcePath === file.path;
      const isShipFile = file.category === 'ship';
      const displayName = file.blueprintName || file.name;
      return (
        <div
          key={`mtree-file:${file.path}`}
          className={`bpm-mtree-row bpm-mtree-file ${isEditing ? 'editing' : ''}`}
          style={{ paddingLeft: 26 + depth * 16 }}
          onClick={() => {
            onOpenFromLibrary(file);
            onClose();
          }}
        >
          <div className="bpm-mtree-file-main">
            <div className="bpm-mtree-file-title">
              {displayName}
              {isEditing && <span className="bpm-mtree-active-tag">{t('当前', 'Active')}</span>}
            </div>
            <div className="bpm-mtree-file-sub">{formatFileMeta(file, null)}</div>
          </div>
          <div className="bpm-mtree-file-actions" onClick={(e) => e.stopPropagation()}>
            {!isShipFile && (
              <button
                type="button"
                className="bpm-card-btn"
                onClick={() => onExportSavFromLibrary(file)}
              >
                .sav
              </button>
            )}
            <button
              type="button"
              className="bpm-card-btn"
              onClick={() => onExportFromLibrary(file)}
            >
              JSON
            </button>
            <button
              type="button"
              className="bpm-card-btn danger"
              aria-label={t('删除', 'Delete')}
              onClick={() => onDeleteEntry(file.path, false)}
            >
              ×
            </button>
          </div>
        </div>
      );
    });

  const parentFolderPath =
    breadcrumbs.length > 1 ? breadcrumbs[breadcrumbs.length - 2].path : '';

  const renderBreadcrumbs = () => (
    <nav className="bpm-breadcrumb" aria-label={t('当前路径', 'Current path')}>
      {selectedFolder && (
        <button
          type="button"
          className="bpm-crumb-back"
          onClick={() => setSelectedFolder(parentFolderPath)}
          title={t('返回上一级', 'Up one level')}
          aria-label={t('返回上一级', 'Up one level')}
        >
          ←
        </button>
      )}
      <button
        type="button"
        className={`bpm-crumb-btn ${selectedFolder === '' ? 'active' : ''}`}
        onClick={() => setSelectedFolder('')}
      >
        {t('全部', 'All')}
      </button>
      {breadcrumbs.map((bc, idx) => {
        const isLast = idx === breadcrumbs.length - 1;
        return (
          <React.Fragment key={bc.path}>
            <span className="bpm-crumb-sep" aria-hidden="true">
              ›
            </span>
            <button
              type="button"
              className={`bpm-crumb-btn ${isLast ? 'active' : ''}`}
              onClick={() => setSelectedFolder(bc.path)}
              title={bc.path}
            >
              {bc.name}
            </button>
          </React.Fragment>
        );
      })}
    </nav>
  );

  return (
    <div className="cad-modal-overlay bpm-overlay" onClick={onClose}>
      <div className="bpm-modal" onClick={(e) => e.stopPropagation()}>
        <div className="panel-header bpm-header">
          <div className="panel-title-wrap">
            <span className="panel-tag">BLUEPRINTS</span>
            <span className="panel-title">{t('蓝图库', 'Library')}</span>
            <span className="bpm-source-pill" title={driver.rootLabel}>
              <span
                className={`status-dot ${
                  driver.mode === 'fs-local' ? 'green' : driver.mode === 'github-private' ? 'amber' : 'blue'
                }`}
              />
              {driver.rootLabel}
            </span>
          </div>

          <div className="bpm-header-actions">
            {fsSupported && (
              <button
                type="button"
                className={`cad-btn ${driver.mode === 'fs-local' ? 'accent' : ''}`}
                onClick={onMountLocalFolder}
              >
                {driver.mode === 'fs-local' ? t('换目录', 'Switch Dir') : t('本地目录', 'Local Dir')}
              </button>
            )}
            <button
              type="button"
              className={`cad-btn ${driver.mode === 'github-private' ? 'accent' : ''}`}
              onClick={onOpenGitHubConnect}
            >
              {driver.mode === 'github-private' ? t('私有云 ✓', 'Cloud ✓') : t('私有云库', 'Private Cloud')}
            </button>
            <button
              type="button"
              className="cad-btn"
              disabled={refreshing}
              aria-busy={refreshing || undefined}
              onClick={onRefresh}
            >
              {refreshing ? t('刷新中...', 'Refreshing...') : t('刷新', 'Refresh')}
            </button>
            <span className="bpm-divider" />
            {mobile ? (
              <button
                type="button"
                className="cad-btn accent"
                onClick={() => {
                  onNewBlueprint('ship');
                  onClose();
                }}
              >
                {t('+ 新建飞船', '+ New Ship')}
              </button>
            ) : (
              <>
                <NewBlueprintMenu
                  label={t('+ 新建 ▾', '+ New ▾')}
                  title={t('新建蓝图', 'New Blueprint')}
                  align="right"
                  onSelectCategory={(cat) => {
                    onNewBlueprint(cat);
                    onClose();
                  }}
                />
                <button type="button" className="cad-btn" onClick={() => onCreateFolder(selectedFolder)}>
                  {t('+ 目录', '+ Folder')}
                </button>
              </>
            )}
            <button
              type="button"
              className="cad-btn"
              onClick={() => importInputRef.current?.click()}
              title={t('导入 .json 或 .sav', 'Import .json or .sav')}
            >
              {t('导入', 'Import')}
            </button>
            <input
              ref={importInputRef}
              type="file"
              accept=".json,.sav,application/json"
              style={{ display: 'none' }}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) {
                  onImportJsonFile(file);
                  onClose();
                }
                e.target.value = '';
              }}
            />
            <button type="button" className="icon-btn" onClick={onClose} title={t('关闭 (Esc)', 'Close (Esc)')}>
              ×
            </button>
          </div>
        </div>

        <div className="bpm-body">
          {!mobile && (
            <aside className="bpm-folders">
              <div
                className={`bpm-folder-row ${selectedFolder === '' ? 'active' : ''} ${dropFolder === '' ? 'drop-target' : ''}`}
                onClick={() => setSelectedFolder('')}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDropFolder('');
                }}
                onDragLeave={() => setDropFolder((cur) => (cur === '' ? null : cur))}
                onDrop={(e) => {
                  e.preventDefault();
                  setDropFolder(null);
                  if (dragPath) onMoveFile(dragPath, '');
                  setDragPath(null);
                }}
              >
                <span className="bpm-folder-name">{t('全部蓝图', 'All Blueprints')}</span>
                <span className="bpm-folder-count">{totalCount}</span>
              </div>
              <div className="bpm-folder-scroll">{renderDesktopFolderTree(collectFolders(tree), 0)}</div>
            </aside>
          )}

          <section className="bpm-content">
            <div className="bpm-toolbar">
              <div className="bpm-toolbar-row">
                <input
                  ref={searchInputRef}
                  type="text"
                  className="cad-input bpm-search"
                  placeholder={t('搜索蓝图或文件夹...', 'Search blueprints or folders...')}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
                {mobile && (
                  <div className="bpm-view-seg" role="tablist" aria-label={t('浏览视图', 'Browse view')}>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={mobileView === 'tree'}
                      className={`bpm-view-btn ${mobileView === 'tree' ? 'active' : ''}`}
                      onClick={() => setMobileView('tree')}
                    >
                      {t('目录树', 'Tree')}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={mobileView === 'grid'}
                      className={`bpm-view-btn ${mobileView === 'grid' ? 'active' : ''}`}
                      onClick={() => setMobileView('grid')}
                    >
                      {t('图库', 'Grid')}
                    </button>
                  </div>
                )}
              </div>

              {mobile ? (
                mobileView === 'grid' ? (
                  renderBreadcrumbs()
                ) : (
                  <span className="bpm-meta-hint">
                    {t('轻点目录展开 · 轻点蓝图打开 · 空间站只读 · 飞船可编辑', 'Tap folder to expand · Tap blueprint to open')} ·{' '}
                    {isEn ? `${totalCount}` : `${totalCount} 份`}
                  </span>
                )
              ) : (
                <div className="bpm-desktop-meta">
                  {renderBreadcrumbs()}
                  <span className="bpm-meta-hint">
                    {t('单击盖章 · 双击打开', 'Click to stamp · Dbl-click to open')} ·{' '}
                    {isEn ? `${visibleFiles.length}` : `${visibleFiles.length} 份`}
                  </span>
                </div>
              )}
            </div>

            {mobile && mobileView === 'tree' ? (
              <div className="bpm-mtree-scroll">
                {filteredTree.length === 0 ? (
                  <div className="bpm-empty">{t('暂无匹配蓝图', 'No matching blueprints')}</div>
                ) : (
                  renderMobileTreeNodes(filteredTree, 0)
                )}
              </div>
            ) : (
              <div className="bpm-grid-scroll">
                {mobile && !queryNorm && directChildren.folders.length > 0 && (
                  <div className="bpm-subfolders">
                    {directChildren.folders.map((folder) => {
                      const count = countLibraryFiles(folder.children);
                      return (
                        <button
                          key={`sub:${folder.path}`}
                          type="button"
                          className="bpm-subfolder-row"
                          onClick={() => setSelectedFolder(folder.path)}
                        >
                          <span className="bpm-subfolder-glyph" aria-hidden="true">
                            ▸
                          </span>
                          <span className="bpm-subfolder-name">{folder.name}</span>
                          <span className="bpm-folder-count">{count}</span>
                          <span className="bpm-subfolder-arrow" aria-hidden="true">
                            ›
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}

                {visibleFiles.length === 0 ? (
                  !(mobile && !queryNorm && directChildren.folders.length > 0) && (
                    <div className="bpm-empty">{t('暂无蓝图', 'No blueprints')}</div>
                  )
                ) : (
                  <div className="bpm-grid">
                    {visibleFiles.map((file) => {
                      const cacheKey = `${file.path}@${file.contentHash ?? file.updatedAt}`;
                      const loadedDoc = docCache[cacheKey] ?? null;
                      const isEditing = activeSourcePath === file.path;
                      const isStamping = stampingPath === file.path;
                      const isShipCard = (loadedDoc?.category ?? file.category) === 'ship';
                      const displayName = file.blueprintName || file.name;
                      return (
                        <div
                          key={file.path}
                          className={`bpm-card ${isEditing ? 'editing' : ''} ${isStamping ? 'stamping' : ''}`}
                          draggable={!mobile}
                          onDragStart={mobile ? undefined : () => setDragPath(file.path)}
                          onDragEnd={
                            mobile
                              ? undefined
                              : () => {
                                  setDragPath(null);
                                  setDropFolder(null);
                                }
                          }
                          onClick={() => {
                            if (mobile) {
                              onOpenFromLibrary(file);
                              onClose();
                            } else {
                              onStampFromLibrary(file);
                              onClose();
                            }
                          }}
                          onDoubleClick={
                            mobile
                              ? undefined
                              : (e) => {
                                  e.stopPropagation();
                                  onOpenFromLibrary(file);
                                  onClose();
                                }
                          }
                        >
                          <div className="bpm-card-thumb">
                            <BlueprintThumbnail
                              doc={loadedDoc}
                              cacheKey={cacheKey}
                              theme={theme}
                              loading={Boolean(loadingPaths[cacheKey])}
                            />
                            {(isEditing || isStamping) && (
                              <span className={`bpm-card-badge ${isStamping ? 'stamping' : 'editing'}`}>
                                {isStamping ? t('盖章中', 'Stamping') : t('当前', 'Active')}
                              </span>
                            )}
                          </div>
                          <div className="bpm-card-footer">
                            <div className="bpm-card-title" title={displayName}>
                              {displayName}
                            </div>
                            <div className="bpm-card-meta">
                              <div className="bpm-card-sub">{formatFileMeta(file, loadedDoc)}</div>
                              <div className="bpm-card-actions" onClick={(e) => e.stopPropagation()}>
                                <button
                                  type="button"
                                  className="bpm-card-btn primary"
                                  onClick={() => {
                                    onOpenFromLibrary(file);
                                    onClose();
                                  }}
                                >
                                  {t('打开', 'Open')}
                                </button>
                                {!isShipCard && (
                                  <button
                                    type="button"
                                    className="bpm-card-btn"
                                    onClick={() => onExportSavFromLibrary(file)}
                                  >
                                    .sav
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="bpm-card-btn"
                                  onClick={() => onExportFromLibrary(file)}
                                >
                                  JSON
                                </button>
                                <button
                                  type="button"
                                  className="bpm-card-btn danger"
                                  aria-label={t('删除', 'Delete')}
                                  onClick={() => onDeleteEntry(file.path, false)}
                                >
                                  ×
                                </button>
                              </div>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
};
