import React, { startTransition, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  applyExistingBeltMergeProtection,
  buildBeltStrokeSpecs,
  buildMultiWaypointBeltPath,
  extendBeltStrokeWithTunnels,
  findActivePendingUndergroundEntry,
  getMatchingBeltType,
  getMatchingUndergroundType,
  inferInitialBeltFlipCorner,
  resolveUndergroundExitTarget,
  selectConnectedBeltChain,
  stepBeltEndRotation,
  toggleBeltStrokeTunnel,
  type BeltCellSpec,
  type BeltStrokeTunnel,
  type BeltWaypoint,
} from './core/belt-router';
import { formatBeltTopologySummary, getBeltNodeTopology } from './core/belt-topology';
import { canModuleRotate, getBuildableDef, getItemName, getModuleDef, getRecipeDef, getRecipeName, isModuleRotationSymmetric } from './core/catalog';
import { createStarterBlueprint, deserializeBlueprint, serializeBlueprint } from './core/codec';
import { DEFAULT_LIBRARY_PRESETS } from './core/presets';
import { cycleVariantInGroup, findGroupForEntity, getCanonicalGroupMember, getGroupsForView, getShortLabel } from './core/groups';
import { formatFloorTag, useI18n } from './core/i18n';
import {
  boxSelectEntities,
  type BuildingSelectFilter,
  commitHistory,
  createEmptyBlueprint,
  createHistory,
  deleteSelectionCmd,
  extractSelectionAsBlueprint,
  mirrorBlueprint,
  mirrorBuildingPortConfig,
  mirrorSelectionInPlaceCmd,
  placeBeltRunCmd,
  placeBuildingCmd,
  placeModuleCmd,
  redoHistory,
  rotateBlueprint,
  rotateSelectionInPlaceCmd,
  selectSameMachinesInModule,
  stampBlueprintCmd,
  undoHistory,
  updateBuildingConfigCmd,
  updateModuleConfigCmd,
} from './core/commands';
import {
  clampFocusFloor,
  findBuildingAtCell,
  findModuleAtWorldPoint,
  getBuildingSizeCells,
  getFrameGridSpec,
  getMirroredBuildingRotation,
  getMirroredModuleRotation,
  getModuleBoundsM,
  getModuleSizeUnits,
  getUndergroundMaxSpan,
  normalizeRotation,
} from './core/geometry';
import {
  BlueprintLibraryDriver,
  clearLibraryExpandedFolders,
  clearSavedGitHubConfig,
  clearWorkspaceAutosave,
  countLibraryFiles,
  FileSystemFolderDriver,
  getLibraryScopeKey,
  GitHubPrivateRepoDriver,
  loadLibraryExpandedFolders,
  loadSavedGitHubConfig,
  loadWorkspaceAutosave,
  normalizeRelPath,
  sanitizeFileName,
  saveGitHubConfig,
  saveLibraryExpandedFolders,
  saveWorkspaceAutosave,
  VirtualFolderDriver,
} from './core/library';
import { exportNativeSav, importNativeSav } from './core/native-codec';
import { computeShipStats } from './core/ship-stats';
import { checkBlueprintWorkbench } from './core/workbench-check';
import type {
  ActiveTool,
  BlueprintCategory,
  BlueprintDocument,
  LibraryFileEntry,
  LibraryNode,
  OtherLayerMode,
  Rotation,
  SelectionLayerMode,
  SelectionState,
  ViewMode,
} from './core/types';
import { cycleOtherLayerMode, DEFAULT_OTHER_LAYER_MODE } from './core/visual-optics';
import { PITCH_SNAP_PRESETS } from './renderer/camera-rig';
import { type BoxSelectMode, CadSceneController } from './renderer/scene-controller';
import { CAD_THEMES, type CadThemeId, loadSavedTheme, saveTheme } from './renderer/theme';
import { BlueprintLibraryModal } from './ui/BlueprintLibraryModal';
import { FloorStackRail } from './ui/FloorStackRail';
import { GameInteropMenu } from './ui/GameInteropMenu';
import { HelpDrawer } from './ui/HelpDrawer';
import { InspectorPanel } from './ui/InspectorPanel';
import { ToolActionBar, type KeyHintItem } from './ui/KeyHintBar';
import { LibrarySidebar } from './ui/LibrarySidebar';
import { MobileInspectBar } from './ui/MobileInspectBar';
import { PaletteDock } from './ui/PaletteDock';
import { ShipParamsHud } from './ui/ShipParamsHud';
import { SimulationPanel, type CheckFocusTarget } from './ui/SimulationPanel';
import { useHoverMenu } from './ui/useHoverMenu';
import { useMobileLayout } from './ui/useMobileLayout';

const EMPTY_SELECTION: SelectionState = { moduleIds: [], buildingIds: [] };
type PointerSample = Pick<React.PointerEvent<HTMLDivElement>, 'clientX' | 'clientY'>;

function isTextInputFocused(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

function collectFolderPaths(nodes: LibraryNode[]): string[] {
  const out: string[] = [''];
  const walk = (list: LibraryNode[]) => {
    for (const n of list) {
      if (n.kind === 'folder') {
        out.push(n.path);
        walk(n.children);
      }
    }
  };
  walk(nodes);
  return out;
}

const LiveHudClock: React.FC<{ lastAutosaveAt: number | null; isEn: boolean }> = ({
  lastAutosaveAt,
  isEn,
}) => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const timeText = new Date(now).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const saveTip = lastAutosaveAt
    ? isEn
      ? `System clock · Last autosave: ${new Date(lastAutosaveAt).toLocaleTimeString([], { hour12: false })}`
      : `系统时间 · 最近自动保存：${new Date(lastAutosaveAt).toLocaleTimeString([], { hour12: false })}`
    : isEn
      ? 'System clock'
      : '系统时间';
  return <span title={saveTip}>{timeText}</span>;
};

export const App: React.FC = () => {
  const { lang, isEn, toggleLang, t } = useI18n();
  const { isMobile } = useMobileLayout();
  const [mobileCamMode, setMobileCamMode] = useState<'pan' | 'orbit'>('pan');
  const [mobileSpecsOpen, setMobileSpecsOpen] = useState(false);
  const mobileImportRef = useRef<HTMLInputElement | null>(null);
  const initialSession = useMemo(() => {
    const recovered = loadWorkspaceAutosave();
    if (recovered) return recovered;
    const pubTemplate = DEFAULT_LIBRARY_PRESETS.find((p) => !p.isPrivate);
    if (pubTemplate) {
      return { savedAt: 0, sourcePath: pubTemplate.path, doc: pubTemplate.doc };
    }
    return { savedAt: 0, sourcePath: null, doc: createStarterBlueprint() };
  }, []);

  const [history, setHistory] = useState(() => createHistory(initialSession.doc));
  const doc = history.present;
  const [activeSourcePath, setActiveSourcePath] = useState<string | null>(initialSession.sourcePath);
  const [dirty, setDirty] = useState(false);
  const [lastAutosaveAt, setLastAutosaveAt] = useState<number | null>(initialSession.savedAt || null);

  const [viewMode, setViewMode] = useState<ViewMode>('station');
  const [theme, setTheme] = useState<CadThemeId>(() => loadSavedTheme());
  const [focusFloor, setFocusFloor] = useState(0);
  const [otherLayerMode, setOtherLayerMode] = useState<OtherLayerMode>(DEFAULT_OTHER_LAYER_MODE);
  const [snapEnabled, setSnapEnabled] = useState(true);
  const [shipFreeRotate, setShipFreeRotate] = useState(false);
  const [selectionLayerMode, setSelectionLayerMode] = useState<SelectionLayerMode>('focus');
  const [boxSelectFilter, setBoxSelectFilter] = useState<BuildingSelectFilter>('all');
  const [selection, setSelection] = useState<SelectionState>(EMPTY_SELECTION);
  const [activeTool, setActiveTool] = useState<ActiveTool>({ kind: 'select' });

  useEffect(() => {
    if (viewMode !== 'building' || activeTool.kind !== 'select') {
      setBoxSelectFilter('all');
    }
  }, [viewMode, activeTool.kind]);
  const [lastGroupMember, setLastGroupMember] = useState<Record<string, string>>({});
  const [lastMirrorVariant, setLastMirrorVariant] = useState<Record<string, string>>({});
  const [lastEntityRotation, setLastEntityRotation] = useState<Record<string, Rotation>>({});
  const [stampingLibPath, setStampingLibPath] = useState<string | null>(null);
  const [clipboardBp, setClipboardBp] = useState<BlueprintDocument | null>(null);

  const [libraryOpen, setLibraryOpen] = useState(true);
  const [libraryModalOpen, setLibraryModalOpen] = useState(false);
  const {
    open: prefsMenuOpen,
    setOpen: setPrefsMenuOpen,
    toggle: togglePrefsMenu,
    wrapRef: prefsMenuRef,
    containerProps: prefsMenuContainerProps,
    onTriggerClick: onPrefsTriggerClick,
  } = useHoverMenu();
  const [cleanView, setCleanView] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [simOpen, setSimOpen] = useState(false);
  const [showIoSpots, setShowIoSpots] = useState(false);
  const [activeSimIssueId, setActiveSimIssueId] = useState<string | null>(null);
  const [driver, setDriver] = useState<BlueprintLibraryDriver>(() => {
    const savedGh = loadSavedGitHubConfig();
    return savedGh ? new GitHubPrivateRepoDriver(savedGh) : new VirtualFolderDriver();
  });
  const [libraryTree, setLibraryTree] = useState<LibraryNode[]>([]);
  const [libraryRefreshing, setLibraryRefreshing] = useState(false);
  const libraryScopeKey = getLibraryScopeKey(driver.mode, driver.rootLabel);
  const [expandedFolders, setExpandedFolders] = useState<Record<string, true>>(() =>
    loadLibraryExpandedFolders(getLibraryScopeKey(driver.mode, driver.rootLabel))
  );
  const prevLibraryScopeRef = useRef(libraryScopeKey);
  useEffect(() => {
    if (prevLibraryScopeRef.current !== libraryScopeKey) {
      prevLibraryScopeRef.current = libraryScopeKey;
      setExpandedFolders(loadLibraryExpandedFolders(libraryScopeKey));
    }
  }, [libraryScopeKey]);
  const toggleLibraryFolderExpanded = useCallback(
    (path: string) => {
      const norm = normalizeRelPath(path);
      if (!norm) return;
      setExpandedFolders((prev) => {
        const next: Record<string, true> = { ...prev };
        if (next[norm]) {
          delete next[norm];
        } else {
          next[norm] = true;
        }
        saveLibraryExpandedFolders(libraryScopeKey, next);
        return next;
      });
    },
    [libraryScopeKey]
  );
  const [ghModal, setGhModal] = useState<{
    repoSlug: string;
    branch: string;
    basePath: string;
    token: string;
    busy: boolean;
    error: string | null;
  } | null>(null);

  const simReport = useMemo(
    () => (simOpen && doc.category !== 'ship' ? checkBlueprintWorkbench(doc, lang) : null),
    [doc, simOpen, lang]
  );
  const simOverlayIssues = useMemo(() => {
    if (!simReport) return undefined;
    const markers: Array<{
      floor: number;
      x: number;
      y: number;
      severity: 'error' | 'warn';
      code?: string;
      active?: boolean;
    }> = simReport.faults.map((i) => ({
      floor: i.floor,
      x: i.x,
      y: i.y,
      severity: i.severity,
      code: i.code,
      active: i.id === activeSimIssueId,
    }));
    if (showIoSpots) {
      for (const s of simReport.ioSpots) {
        markers.push({
          floor: s.floor,
          x: s.x,
          y: s.y,
          severity: 'warn',
          code: s.direction === 'in' ? 'external-input-needed' : 'blueprint-output',
          active: s.id === activeSimIssueId,
        });
      }
    }
    return markers;
  }, [simReport, activeSimIssueId, showIoSpots]);

  const cursorWorldRef = useRef<{ x: number; y: number } | null>(null);
  const pendingPointerRef = useRef<PointerSample | null>(null);
  const processedPointerWorldRef = useRef<{ x: number; y: number } | null>(null);
  const hudCoordRef = useRef<HTMLSpanElement | null>(null);
  const hudGridRef = useRef<HTMLSpanElement | null>(null);
  const hudCamRef = useRef<HTMLSpanElement | null>(null);
  const boxBadgeRef = useRef<HTMLDivElement | null>(null);
  const hoverTipRef = useRef<HTMLDivElement | null>(null);
  const hoverTitleRef = useRef<HTMLDivElement | null>(null);
  const hoverSubRef = useRef<HTMLDivElement | null>(null);
  const hoverNoteRef = useRef<HTMLDivElement | null>(null);
  const lastHoverTipKeyRef = useRef<string>('');
  const lastHudCellRef = useRef<string>('');
  const [beltPreview, setBeltPreview] = useState<BeltCellSpec[]>([]);
  const beltPreviewRef = useRef<BeltCellSpec[]>([]);
  const [beltSessionMode, setBeltSessionMode] = useState<'plan' | 'stroke' | null>(null);
  const [beltHudFlags, setBeltHudFlags] = useState<{ tunnel: boolean; reverse: boolean }>({
    tunnel: false,
    reverse: false,
  });
  const beltSessionRef = useRef<{
    mode: 'plan' | 'stroke';
    floor: number;
    waypoints: BeltWaypoint[];
    flipCorner: boolean;
    planTunnel: boolean;
    strokeCells: Array<[number, number]>;
    strokeTunnels: BeltStrokeTunnel[];
    reverse: boolean;
    endRotation: Rotation | null;
    lastCursorCell: [number, number];
  } | null>(null);
  const [forceReplaceHeld, setForceReplaceHeld] = useState(false);
  const [toast, setToast] = useState<{ id: number; text: string; kind: 'info' | 'warn' | 'error' } | null>(null);

  const hideHoverTip = useCallback(() => {
    const el = hoverTipRef.current;
    if (el && el.style.display !== 'none') {
      el.style.display = 'none';
      lastHoverTipKeyRef.current = '';
    }
  }, []);

  const updateHoverTip = useCallback(
    (world: { x: number; y: number } | null, clientX: number, clientY: number) => {
      const el = hoverTipRef.current;
      if (!el) return;
      const {
        doc: curDoc,
        viewMode: vm,
        focusFloor: fl,
        activeTool: tool,
        simReport: curSim,
        showIoSpots: curShowIo,
        lang: curLang,
      } = stateRef.current;
      if (!world || tool.kind !== 'select' || dragRef.current.kind !== 'none') {
        hideHoverTip();
        return;
      }

      const unitM = getFrameGridSpec(curDoc.category).unitM;
      const cx = Math.floor(world.x);
      const cy = Math.floor(world.y);
      const gx = Math.floor(world.x / unitM);
      const gy = Math.floor(world.y / unitM);
      const simTag = curSim ? `${curSim.errorCount}:${curSim.warnCount}:${curShowIo ? 1 : 0}` : '0';
      const key = vm === 'building' ? `b:${curLang}:${fl}:${cx},${cy}:${simTag}` : `m:${curLang}:${fl}:${gx},${gy}`;

      const tipW = 264;
      const tipH = 74;
      const tx = clientX + 16 + tipW > window.innerWidth ? Math.max(8, clientX - tipW - 12) : clientX + 16;
      const ty = clientY + 18 + tipH > window.innerHeight ? Math.max(8, clientY - tipH - 10) : clientY + 18;

      if (key === lastHoverTipKeyRef.current) {
        if (el.style.display !== 'none') {
          el.style.transform = `translate3d(${Math.round(tx)}px, ${Math.round(ty)}px, 0)`;
        }
        return;
      }
      lastHoverTipKeyRef.current = key;

      if (vm === 'building') {
        const hit = findBuildingAtCell(curDoc, cx, cy, fl);
        if (!hit) {
          el.style.display = 'none';
          return;
        }
        const def = getBuildableDef(hit.type);
        const titleParts: string[] = [getShortLabel(hit.type, curLang === 'en' ? def?.nameEn : def?.nameZh, curLang)];
        if (def?.kind === 'underground') {
          titleParts.push(hit.undergroundMode === 'out' ? 'OUT' : 'IN');
        }
        if (hit.recipeId) {
          const rec = getRecipeDef(hit.recipeId);
          if (rec) titleParts.push(`· ${getRecipeName(rec, curLang)}`);
        }
        if (hit.label) titleParts.push(`[${hit.label}]`);

        let subText = '';
        let noteText = '';
        let tone: 'normal' | 'warn' | 'error' = 'normal';

        if (curSim) {
          const cellInfo = curSim.getCellItem(fl, cx, cy);
          if (cellInfo) {
            if (cellInfo.items.length > 0) {
              const names =
                cellInfo.items
                  .slice(0, 2)
                  .map((itemId) => getItemName(itemId, curLang))
                  .join(' + ') + (cellInfo.items.length > 2 ? '…' : '');
              subText = `${names} · Mk.${cellInfo.tier} (${cellInfo.capacity}/s)`;
              if (cellInfo.mixed) tone = 'warn';
            } else {
              subText =
                curLang === 'en'
                  ? `Empty · Mk.${cellInfo.tier} (${cellInfo.capacity}/s)`
                  : `空带 · Mk.${cellInfo.tier} (${cellInfo.capacity}/s)`;
            }
          }
          const fault = curSim.faults.find(
            (i) => i.floor === fl && ((i.x === cx && i.y === cy) || i.buildingId === hit.id)
          );
          if (fault) {
            noteText = fault.message;
            tone = fault.severity === 'error' ? 'error' : 'warn';
          } else if (curShowIo) {
            const spot = curSim.ioSpots.find(
              (s) => s.floor === fl && ((s.x === cx && s.y === cy) || s.buildingId === hit.id)
            );
            if (spot) noteText = spot.message;
          }
        }

        if (!subText && def) {
          const specs: string[] = [];
          const [bw, bd] = getBuildingSizeCells(def, hit.rotation);
          if (bw > 1 || bd > 1) {
            specs.push(`${bw}×${bd}`);
          }
          if (def.kind === 'belt') {
            specs.push(formatBeltTopologySummary(getBeltNodeTopology(curDoc, hit), curLang));
          }
          if (def.kind === 'belt' || def.kind === 'underground' || def.kind === 'splitter' || def.kind === 'balancer') {
            const spd = def.tier === 3 ? 3 : def.tier === 2 ? 2 : 1;
            specs.push(`Mk.${def.tier} · ${spd}/s`);
          }
          if (def.powerKW && def.powerKW > 0) specs.push(`${+(def.powerKW / 1000).toFixed(1)} MW`);
          if (hit.portFilters && Object.keys(hit.portFilters).length > 0) {
            const firstItem = Object.values(hit.portFilters)[0];
            specs.push(`${curLang === 'en' ? 'Filter' : '过滤'} ${getItemName(firstItem, curLang)}`);
          } else if (hit.filterItems && hit.filterItems.length > 0) {
            specs.push(curLang === 'en' ? `${hit.filterItems.length} filters` : `过滤 ${hit.filterItems.length}项`);
          }
          subText = specs.join(' · ');
        }

        if (hoverTitleRef.current) hoverTitleRef.current.textContent = titleParts.join(' ');
        if (hoverSubRef.current) {
          hoverSubRef.current.textContent = subText;
          hoverSubRef.current.style.display = subText ? 'block' : 'none';
        }
        if (hoverNoteRef.current) {
          hoverNoteRef.current.textContent = noteText;
          hoverNoteRef.current.style.display = noteText ? 'block' : 'none';
        }
        el.dataset.tone = tone;
        el.style.display = 'flex';
        el.style.transform = `translate3d(${Math.round(tx)}px, ${Math.round(ty)}px, 0)`;
        return;
      }

      // Station View hover inspection (O(1) spatial lookup)
      const hitMod = findModuleAtWorldPoint(curDoc, world.x, world.y, fl);
      if (!hitMod) {
        el.style.display = 'none';
        return;
      }
      const mDef = getModuleDef(hitMod.type);
      const titleParts: string[] = [getShortLabel(hitMod.type, curLang === 'en' ? mDef?.nameEn : mDef?.nameZh, curLang)];
      if (hitMod.recipeId) {
        const rec = getRecipeDef(hitMod.recipeId);
        if (rec) titleParts.push(`· ${getRecipeName(rec, curLang)}`);
      }
      if (hitMod.label) titleParts.push(`[${hitMod.label}]`);

      const subParts: string[] = [];
      if (mDef) {
        const [wu, du, hu] = getModuleSizeUnits(mDef, hitMod.rotation);
        subParts.push(`${wu}×${du}${hu > 1 ? (curLang === 'en' ? `×${hu}F` : `×${hu}层`) : ''}`);
        subParts.push(formatFloorTag(hitMod.floor));
        if (mDef.powerGenKW && mDef.powerGenKW > 0) subParts.push(`+${+(mDef.powerGenKW / 1000).toFixed(1)} MW`);
        else if (mDef.powerKW && mDef.powerKW > 0) subParts.push(`-${+(mDef.powerKW / 1000).toFixed(1)} MW`);
      }

      if (hoverTitleRef.current) hoverTitleRef.current.textContent = titleParts.join(' ');
      if (hoverSubRef.current) {
        hoverSubRef.current.textContent = subParts.join(' · ');
        hoverSubRef.current.style.display = subParts.length > 0 ? 'block' : 'none';
      }
      if (hoverNoteRef.current) {
        hoverNoteRef.current.textContent = '';
        hoverNoteRef.current.style.display = 'none';
      }
      el.dataset.tone = 'normal';
      el.style.display = 'flex';
      el.style.transform = `translate3d(${Math.round(tx)}px, ${Math.round(ty)}px, 0)`;
    },
    [hideHoverTip]
  );

  useEffect(() => {
    if (activeTool.kind !== 'select') hideHoverTip();
  }, [activeTool.kind, hideHoverTip]);

  const updateBoxBadge = useCallback(
    (
      visible: boolean,
      clientX = 0,
      clientY = 0,
      text = '',
      mode: BoxSelectMode = 'replace'
    ) => {
      const el = boxBadgeRef.current;
      if (!el) return;
      if (!visible) {
        el.style.display = 'none';
        return;
      }
      el.style.display = 'inline-flex';
      el.style.transform = `translate3d(${Math.round(clientX + 16)}px, ${Math.round(clientY + 16)}px, 0)`;
      el.dataset.mode = mode;
      el.textContent = text;
    },
    []
  );

  const updateLiveCursor = useCallback((world: { x: number; y: number } | null) => {
    cursorWorldRef.current = world;
    if (stateRef.current.cleanView) {
      sceneRef.current?.setCursorWorld(null);
      return;
    }
    sceneRef.current?.setCursorWorld(world);
    const cellKey = world ? `${Math.floor(world.x)},${Math.floor(world.y)}` : 'null';
    if (cellKey !== lastHudCellRef.current) {
      lastHudCellRef.current = cellKey;
      if (hudCoordRef.current) {
        hudCoordRef.current.textContent = world
          ? `X ${Math.floor(world.x)}  Y ${Math.floor(world.y)}`
          : 'X --  Y --';
      }
      if (hudGridRef.current) {
        const unitM = getFrameGridSpec(stateRef.current.doc.category).unitM;
        hudGridRef.current.textContent = world
          ? `G(${Math.floor(world.x / unitM)},${Math.floor(world.y / unitM)})`
          : 'G(-,-)';
      }
    }
  }, []);

  const [saveDialog, setSaveDialog] = useState<{
    mode: 'workspace' | 'selection';
    docToSave: BlueprintDocument;
    folder: string;
    name: string;
  } | null>(null);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const viewportRectRef = useRef<{ left: number; top: number; width: number; height: number } | null>(null);
  const sceneRef = useRef<CadSceneController | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const toastIdRef = useRef(0);
  const libraryRefreshReqRef = useRef(0);
  const manualRefreshReqRef = useRef(0);

  const stateRef = useRef({
    doc,
    viewMode,
    focusFloor,
    otherLayerMode,
    cleanView,
    shipFreeRotate,
    selection,
    selectionLayerMode,
    boxSelectFilter,
    activeTool,
    lastGroupMember,
    lastMirrorVariant,
    lastEntityRotation,
    clipboardBp,
    simReport,
    showIoSpots,
    activeSimIssueId,
    lang,
    isMobile,
    mobileCamMode,
  });
  stateRef.current = {
    doc,
    viewMode,
    focusFloor,
    otherLayerMode,
    cleanView,
    shipFreeRotate,
    selection,
    selectionLayerMode,
    boxSelectFilter,
    activeTool,
    lastGroupMember,
    lastMirrorVariant,
    lastEntityRotation,
    clipboardBp,
    simReport,
    showIoSpots,
    activeSimIssueId,
    lang,
    isMobile,
    mobileCamMode,
  };

  const touchRef = useRef<{
    pointers: Map<number, { x: number; y: number }>;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    moved: boolean;
    hadMultiTouch: boolean;
    pinchDist: number;
    pinchMidX: number;
    pinchMidY: number;
    pinchAngle: number;
    pinchRotateActive: boolean;
    pinchStartAngle: number;
  }>({
    pointers: new Map(),
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    moved: false,
    hadMultiTouch: false,
    pinchDist: 0,
    pinchMidX: 0,
    pinchMidY: 0,
    pinchAngle: 0,
    pinchRotateActive: false,
    pinchStartAngle: 0,
  });

  const dragRef = useRef<{
    kind: 'none' | 'orbit' | 'pan' | 'clean-orbit' | 'box-select' | 'box-demolish' | 'shift-place-or-box' | 'demolish';
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    moved: boolean;
    startWorld: { x: number; y: number } | null;
    boxModifier: BoxSelectMode;
    liveSelection: SelectionState | null;
    sweepCommitted: boolean;
    sweepModCount: number;
    sweepBldCount: number;
  }>({
    kind: 'none',
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    moved: false,
    startWorld: null,
    boxModifier: 'replace',
    liveSelection: null,
    sweepCommitted: false,
    sweepModCount: 0,
    sweepBldCount: 0,
  });

  const setBeltPreviewSync = useCallback((specs: BeltCellSpec[]) => {
    beltPreviewRef.current = specs;
    setBeltPreview(specs);
  }, []);

  const syncBeltHudFlags = useCallback(() => {
    const s = beltSessionRef.current;
    if (!s) {
      setBeltHudFlags((prev) => (prev.tunnel || prev.reverse ? { tunnel: false, reverse: false } : prev));
      return;
    }
    const tunnel =
      s.mode === 'plan'
        ? s.planTunnel
        : s.strokeTunnels.length > 0 && s.strokeTunnels[s.strokeTunnels.length - 1].outIndex === null;
    const reverse = s.reverse;
    setBeltHudFlags((prev) => (prev.tunnel === tunnel && prev.reverse === reverse ? prev : { tunnel, reverse }));
  }, []);

  const clearBeltSession = useCallback(() => {
    if (beltSessionRef.current !== null) {
      beltSessionRef.current = null;
      setBeltSessionMode(null);
    }
    setBeltHudFlags((prev) => (prev.tunnel || prev.reverse ? { tunnel: false, reverse: false } : prev));
    if (beltPreviewRef.current.length > 0) {
      beltPreviewRef.current = [];
      setBeltPreview([]);
    }
  }, []);

  const computeBeltSessionSpecs = useCallback(
    (targetCell?: [number, number]): BeltCellSpec[] => {
      const session = beltSessionRef.current;
      if (!session) return [];
      const tool = stateRef.current.activeTool;
      const fallback = tool.kind === 'place-building' ? tool.rotation : 0;
      const ugMaxSpan =
        tool.kind === 'place-building'
          ? getUndergroundMaxSpan(getBuildableDef(getMatchingUndergroundType(tool.buildingType) ?? 'DAT_UndergroundBelt'))
          : 7;
      const endCell = targetCell ?? session.lastCursorCell;
      const rawSpecs =
        session.mode === 'plan'
          ? buildMultiWaypointBeltPath(
              stateRef.current.doc,
              session.floor,
              session.waypoints,
              endCell,
              {
                currentFlipCorner: session.flipCorner,
                reverse: session.reverse,
                fallbackRotation: fallback,
                tunnelObstacles: session.planTunnel,
                endRotation: session.endRotation,
                maxLength: ugMaxSpan,
              }
            )
          : buildBeltStrokeSpecs(
              session.strokeCells,
              session.strokeTunnels,
              fallback,
              session.reverse,
              session.endRotation
            );
      return applyExistingBeltMergeProtection(
        stateRef.current.doc,
        session.floor,
        rawSpecs,
        session.endRotation !== null
      );
    },
    []
  );

  const refreshBeltSessionPreview = useCallback(
    (targetCell?: [number, number]) => {
      const specs = computeBeltSessionSpecs(targetCell);
      setBeltPreviewSync(specs);
      syncBeltHudFlags();
      return specs;
    },
    [computeBeltSessionSpecs, setBeltPreviewSync, syncBeltHudFlags]
  );

  useEffect(() => {
    const isBeltTool =
      activeTool.kind === 'place-building' && getBuildableDef(activeTool.buildingType)?.kind === 'belt';
    if (!isBeltTool || viewMode !== 'building') {
      clearBeltSession();
    } else if (beltSessionRef.current && beltSessionRef.current.floor !== focusFloor) {
      clearBeltSession();
    }
  }, [activeTool, viewMode, focusFloor, clearBeltSession]);

  // Auto-converge underground exit placement back to clean IN state whenever the pending entry
  // disappears (e.g. Ctrl+Z undo), floor changes (Q/E), or entry becomes paired externally.
  useEffect(() => {
    if (activeTool.kind !== 'place-building') return;
    const def = getBuildableDef(activeTool.buildingType);
    if (!def || def.kind !== 'underground') return;
    if (activeTool.undergroundMode !== 'out' && !activeTool.pendingUndergroundInId) return;
    const activeEntry = findActivePendingUndergroundEntry(doc, activeTool, focusFloor);
    if (!activeEntry) {
      setActiveTool((cur) => {
        if (cur.kind !== 'place-building' || cur.buildingType !== activeTool.buildingType) return cur;
        if (cur.undergroundMode === 'in' && !cur.pendingUndergroundInId && !cur.pendingUndergroundUndoOnCancel) {
          return cur;
        }
        return {
          ...cur,
          undergroundMode: 'in',
          pendingUndergroundInId: undefined,
          pendingUndergroundUndoOnCancel: undefined,
        };
      });
    }
  }, [activeTool, doc, focusFloor]);

  const spaceHeldRef = useRef(false);
  const spaceUsedForPanRef = useRef(false);
  const spaceShiftRef = useRef(false);

  const showToast = useCallback((text: string, kind: 'info' | 'warn' | 'error' = 'info') => {
    const id = ++toastIdRef.current;
    setToast({ id, text, kind });
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2600);
  }, []);

  const enterCleanView = useCallback(() => {
    setPrefsMenuOpen(false);
    setLibraryModalOpen(false);
    setHelpOpen(false);
    hideHoverTip();
    updateBoxBadge(false);
    pendingPointerRef.current = null;
    sceneRef.current?.setCursorWorld(null);
    setCleanView(true);
    showToast(
      stateRef.current.lang === 'en'
        ? 'Clean View · Drag to orbit / pan · Click or Esc to exit'
        : '无 UI 预览 · 拖拽旋转/平移 · 点按画布或 Esc 退出'
    );
  }, [hideHoverTip, showToast, updateBoxBadge]);

  const exitCleanView = useCallback(() => {
    setCleanView(false);
  }, []);

  const commitDoc = useCallback((next: BlueprintDocument) => {
    setHistory((h) => commitHistory(h, next));
    setDirty(true);
  }, []);

  const refreshLibrary = useCallback(
    async (targetDriver?: BlueprintLibraryDriver, notify = false) => {
      const drv = targetDriver ?? driver;
      const reqId = ++libraryRefreshReqRef.current;
      if (notify) {
        manualRefreshReqRef.current = reqId;
        setLibraryRefreshing(true);
      }
      try {
        const nodes = await drv.listTree();
        if (reqId !== libraryRefreshReqRef.current) return;
        setLibraryTree(nodes);
        if (notify) {
          const count = countLibraryFiles(nodes);
          const isEn = stateRef.current.lang === 'en';
          if (drv.mode === 'github-private') {
            showToast(
              isEn
                ? `Private cloud refreshed (${count} blueprints)`
                : `已刷新私有云蓝图库（共 ${count} 份蓝图）`
            );
          } else if (drv.mode === 'fs-local') {
            showToast(
              isEn
                ? `Local folder refreshed (${count} blueprints)`
                : `已刷新本地目录（共 ${count} 份蓝图）`
            );
          } else {
            showToast(
              isEn
                ? `Library refreshed (${count} blueprints)`
                : `已刷新蓝图库（共 ${count} 份蓝图）`
            );
          }
        }
      } catch (err) {
        if (reqId !== libraryRefreshReqRef.current) return;
        const detail = err instanceof Error ? err.message : String(err);
        showToast(
          stateRef.current.lang === 'en' ? `Failed to refresh library: ${detail}` : `读取目录失败：${detail}`,
          'error'
        );
      } finally {
        if (notify && reqId === manualRefreshReqRef.current) {
          setLibraryRefreshing(false);
        }
      }
    },
    [driver, showToast]
  );

  useEffect(() => {
    void refreshLibrary(driver);
  }, [driver, refreshLibrary]);

  useEffect(() => {
    let idleId: number | null = null;
    let timer: number | null = null;
    const isHugeDirty = dirty && doc.buildings.length > 5000;
    const scheduleSave = (delayMs: number) => {
      timer = window.setTimeout(() => {
        timer = null;
        // Never interrupt an active drag (orbit / pan / box-select / sweep-demolish) with synchronous localStorage write!
        if (dragRef.current.kind !== 'none') {
          scheduleSave(1500);
          return;
        }
        const runSave = () => {
          idleId = null;
          if (dragRef.current.kind !== 'none') {
            scheduleSave(1500);
            return;
          }
          try {
            const ts = saveWorkspaceAutosave(doc, activeSourcePath, dirty);
            setLastAutosaveAt(ts);
          } catch {
            // Ignore storage quota errors without claiming file saved
          }
        };
        const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number })
          .requestIdleCallback;
        if (typeof ric === 'function') {
          idleId = ric(runSave, { timeout: 2000 });
        } else {
          runSave();
        }
      }, delayMs);
    };
    scheduleSave(isHugeDirty ? 3500 : 1800);
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      if (idleId !== null) {
        const cic = (window as unknown as { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback;
        if (typeof cic === 'function') cic(idleId);
      }
    };
  }, [doc, activeSourcePath, dirty]);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const ctrl = new CadSceneController(el, {
      onAutoViewModeChange: (nextMode) => {
        startTransition(() => {
          setViewMode(nextMode);
          setActiveTool((prev) => {
            if (nextMode === 'station' && prev.kind === 'place-building') return { kind: 'select' };
            if (nextMode === 'building' && prev.kind === 'place-module') return { kind: 'select' };
            return prev;
          });
        });
      },
      onTelemetryChange: (info) => {
        if (hudCamRef.current) {
          hudCamRef.current.textContent = `${info.yawDeg}°/${info.pitchDeg}° · ${info.distance}m`;
        }
      },
    });
    sceneRef.current = ctrl;

    const updateViewportRect = () => {
      const rect = el.getBoundingClientRect();
      viewportRectRef.current = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
    };
    updateViewportRect();
    const ro = new ResizeObserver(() => {
      updateViewportRect();
      ctrl.resize();
    });
    ro.observe(el);
    window.addEventListener('resize', updateViewportRect);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', updateViewportRect);
      viewportRectRef.current = null;
      ctrl.dispose();
      sceneRef.current = null;
    };
  }, []);

  useEffect(() => {
    document.documentElement.style.colorScheme = theme === 'stealth-cad' ? 'only light' : 'dark';
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  useEffect(() => {
    sceneRef.current?.syncState({
      doc,
      theme,
      viewMode,
      focusFloor,
      otherLayerMode,
      selection: cleanView ? EMPTY_SELECTION : selection,
      selectionLayerMode,
      activeTool: cleanView ? { kind: 'select' } : activeTool,
      cursorWorld: cleanView ? null : cursorWorldRef.current,
      beltPreview: cleanView ? [] : beltPreview,
      boxSelectRect: null,
      forceReplaceHeld: cleanView ? false : forceReplaceHeld,
      simulationIssues: cleanView ? undefined : simOverlayIssues,
    });
  }, [
    doc,
    theme,
    viewMode,
    focusFloor,
    otherLayerMode,
    cleanView,
    selection,
    selectionLayerMode,
    activeTool,
    beltPreview,
    forceReplaceHeld,
    simOverlayIssues,
  ]);

  const switchViewMode = useCallback((nextMode: ViewMode, focusCenter?: [number, number]) => {
    if (stateRef.current.doc.category === 'ship' && nextMode === 'building') {
      return;
    }
    setViewMode(nextMode);
    sceneRef.current?.rig.setViewMode(nextMode, true);
    if (focusCenter) {
      sceneRef.current?.rig.focusPoint(focusCenter[0], focusCenter[1]);
    }
    setActiveTool((prev) => {
      if (nextMode === 'station' && prev.kind === 'place-building') return { kind: 'select' };
      if (nextMode === 'building' && prev.kind === 'place-module') return { kind: 'select' };
      return prev;
    });
  }, []);

  const fitAllStation = useCallback(() => {
    const rig = sceneRef.current?.rig;
    if (!rig) return;
    const curDoc = stateRef.current.doc;
    if (curDoc.modules.length === 0) {
      if (curDoc.category === 'ship') {
        rig.focusPoint(4, 4, 42);
      } else {
        rig.focusPoint(16, 16, 76);
      }
      return;
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const m of curDoc.modules) {
      const def = getModuleDef(m.type);
      if (!def) continue;
      const [x0, y0, x1, y1] = getModuleBoundsM(m, def);
      minX = Math.min(minX, x0);
      minY = Math.min(minY, y0);
      maxX = Math.max(maxX, x1);
      maxY = Math.max(maxY, y1);
    }
    rig.fitBounds(minX, minY, maxX, maxY);
  }, []);

  const focusSelection = useCallback(() => {
    const rig = sceneRef.current?.rig;
    const { doc: curDoc, selection: sel } = stateRef.current;
    if (!rig) return;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const mid of sel.moduleIds) {
      const m = curDoc.modules.find((x) => x.id === mid);
      const def = m ? getModuleDef(m.type) : undefined;
      if (!m || !def) continue;
      const [x0, y0, x1, y1] = getModuleBoundsM(m, def);
      minX = Math.min(minX, x0);
      minY = Math.min(minY, y0);
      maxX = Math.max(maxX, x1);
      maxY = Math.max(maxY, y1);
    }
    for (const bid of sel.buildingIds) {
      const b = curDoc.buildings.find((x) => x.id === bid);
      const def = b ? getBuildableDef(b.type) : undefined;
      if (!b || !def) continue;
      const [w, d] = getBuildingSizeCells(def, b.rotation);
      minX = Math.min(minX, b.x);
      minY = Math.min(minY, b.y);
      maxX = Math.max(maxX, b.x + w);
      maxY = Math.max(maxY, b.y + d);
    }
    if (Number.isFinite(minX)) {
      rig.fitBounds(minX - 4, minY - 4, maxX + 4, maxY + 4);
    } else {
      fitAllStation();
    }
  }, [fitAllStation]);

  const requestDeleteSelection = useCallback(
    (sel: SelectionState) => {
      const curDoc = stateRef.current.doc;
      if (sel.moduleIds.length === 0 && sel.buildingIds.length === 0) return;

      const res = deleteSelectionCmd(curDoc, sel, { cascadeBuildingsInModules: true });
      if (!res.changed) return;

      const removedMods = curDoc.modules.length - res.doc.modules.length;
      const removedBlds = curDoc.buildings.length - res.doc.buildings.length;
      commitDoc(res.doc);
      setSelection(EMPTY_SELECTION);

      if (removedMods > 0 && removedBlds > 0) {
        showToast(`已拆除 ${removedMods} 个模块及内部 ${removedBlds} 台建筑（Ctrl+Z 撤销）`);
      } else if (removedMods > 0) {
        showToast(`已拆除 ${removedMods} 个模块（Ctrl+Z 撤销）`);
      } else if (removedBlds > 1) {
        showToast(`已拆除 ${removedBlds} 台建筑（Ctrl+Z 撤销）`);
      }
    },
    [commitDoc, showToast]
  );

  const copySelectionToGhost = useCallback(
    (cut: boolean) => {
      const { doc: curDoc, selection: sel } = stateRef.current;
      const bp = extractSelectionAsBlueprint(curDoc, sel, '剪贴板蓝图');
      if (!bp) {
        showToast('请先选中模块或建筑再复制', 'warn');
        return;
      }
      setClipboardBp(bp);
      setStampingLibPath(null);
      setActiveTool({
        kind: 'stamp-blueprint',
        blueprint: bp,
        name: bp.name,
        rotation: 0,
        floorOffset: 0,
        fromCut: cut,
      });
      if (cut) {
        const del = deleteSelectionCmd(curDoc, sel, { cascadeBuildingsInModules: true });
        if (del.changed) {
          commitDoc(del.doc);
          setSelection(EMPTY_SELECTION);
        }
      }
    },
    [commitDoc, showToast]
  );

  const openSaveDialog = useCallback(
    (preferSelection: boolean) => {
      const { doc: curDoc, selection: sel } = stateRef.current;
      const hasSel = sel.moduleIds.length > 0 || sel.buildingIds.length > 0;
      if (preferSelection && hasSel) {
        const sub = extractSelectionAsBlueprint(curDoc, sel, '新选区蓝图');
        if (sub) {
          setSaveDialog({
            mode: 'selection',
            docToSave: sub,
            folder: '产线子蓝图',
            name: sub.name,
          });
          return;
        }
      }
      const existingParts = activeSourcePath ? activeSourcePath.split('/') : [];
      const defaultName =
        curDoc.name ||
        (existingParts.length ? existingParts[existingParts.length - 1].replace(/\.json$/i, '') : '未命名空间站');
      const defaultFolder = existingParts.length > 1 ? existingParts.slice(0, -1).join('/') : '整站方案';
      setSaveDialog({
        mode: 'workspace',
        docToSave: curDoc,
        folder: defaultFolder,
        name: defaultName,
      });
    },
    [activeSourcePath]
  );

  const executeSaveDialog = useCallback(async () => {
    if (!saveDialog) return;
    const cleanName = saveDialog.name.trim() || '未命名蓝图';
    const fileName = sanitizeFileName(cleanName);
    const relPath = saveDialog.folder ? normalizeRelPath(`${saveDialog.folder}/${fileName}`) : fileName;
    const finalDoc: BlueprintDocument = { ...saveDialog.docToSave, name: cleanName };
    try {
      await driver.writeBlueprint(relPath, finalDoc);
      if (saveDialog.mode === 'workspace') {
        setHistory((h) => ({ ...h, present: finalDoc }));
        setActiveSourcePath(relPath);
        setDirty(false);
      }
      setSaveDialog(null);
      await refreshLibrary();
      showToast(`已保存到 ${relPath}`);
    } catch (err) {
      showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  }, [saveDialog, driver, refreshLibrary, showToast]);

  const discardPendingUndergroundEntry = useCallback((): boolean => {
    const { activeTool: tool, doc: curDoc, focusFloor: fl } = stateRef.current;
    const pending = findActivePendingUndergroundEntry(curDoc, tool, fl);
    if (!pending) return false;
    if (tool.kind === 'place-building' && tool.pendingUndergroundUndoOnCancel) {
      setHistory((h) => {
        const lastPast = h.past[h.past.length - 1];
        if (lastPast && !lastPast.buildings.some((b) => b.id === pending.id)) {
          return undoHistory(h);
        }
        const del = deleteSelectionCmd(h.present, { moduleIds: [], buildingIds: [pending.id] });
        return del.changed ? { ...h, present: del.doc } : h;
      });
    }
    return true;
  }, []);

  const selectEntityTool = useCallback(
    (
      entityId: string,
      opts?: {
        rotation?: Rotation;
        explicitVariant?: boolean;
        undergroundMode?: 'in' | 'out';
        recipeId?: string;
        label?: string;
        disabledPorts?: number[];
        priorityIn?: number;
        priorityOut?: number;
        portFilters?: Record<number, string>;
        filterItems?: string[];
      }
    ) => {
      setStampingLibPath(null);
      clearBeltSession();
      discardPendingUndergroundEntry();
      const docCat = stateRef.current.doc.category ?? 'station';
      const canonical = getCanonicalGroupMember(entityId, docCat);
      const resolvedId = opts?.explicitVariant
        ? entityId
        : stateRef.current.lastMirrorVariant[canonical] ?? entityId;

      const modDef = getModuleDef(resolvedId);
      if (modDef) {
        const grp = findGroupForEntity('station', resolvedId, docCat);
        if (grp) setLastGroupMember((prev) => ({ ...prev, [grp.id]: resolvedId }));
        if (opts?.explicitVariant || resolvedId !== canonical) {
          setLastMirrorVariant((prev) => ({ ...prev, [canonical]: resolvedId }));
        }
        const lockOrient =
          isModuleRotationSymmetric(resolvedId) ||
          (docCat === 'ship' && !stateRef.current.shipFreeRotate && modDef.canRotate === false);
        const savedRot = stateRef.current.lastEntityRotation[canonical] ?? 0;
        const nextRot: Rotation = lockOrient ? 0 : opts?.rotation ?? savedRot;
        if (opts?.rotation !== undefined && !lockOrient) {
          setLastEntityRotation((prev) => ({ ...prev, [canonical]: nextRot }));
        }
        setActiveTool({
          kind: 'place-module',
          moduleType: resolvedId,
          rotation: nextRot,
          ...(opts?.label ? { label: opts.label } : {}),
        });
        return;
      }
      const bldDef = getBuildableDef(resolvedId);
      if (bldDef) {
        const grp = findGroupForEntity('building', resolvedId);
        if (grp) setLastGroupMember((prev) => ({ ...prev, [grp.id]: resolvedId }));
        const savedRot = stateRef.current.lastEntityRotation[resolvedId] ?? 0;
        const nextRot: Rotation = opts?.rotation ?? savedRot;
        if (opts?.rotation !== undefined) {
          setLastEntityRotation((prev) => ({ ...prev, [resolvedId]: nextRot }));
        }
        // Paired factory-game underground placement always starts cleanly with Entry (IN)
        setActiveTool({
          kind: 'place-building',
          buildingType: resolvedId,
          rotation: nextRot,
          undergroundMode: bldDef.kind === 'underground' ? 'in' : undefined,
          pendingUndergroundInId: undefined,
          pendingUndergroundUndoOnCancel: undefined,
          ...(opts?.recipeId ? { recipeId: opts.recipeId } : {}),
          ...(opts?.label ? { label: opts.label } : {}),
          ...(opts?.disabledPorts && opts.disabledPorts.length > 0
            ? { disabledPorts: [...opts.disabledPorts] }
            : {}),
          ...(opts?.priorityIn !== undefined ? { priorityIn: opts.priorityIn } : {}),
          ...(opts?.priorityOut !== undefined ? { priorityOut: opts.priorityOut } : {}),
          ...(opts?.portFilters && Object.keys(opts.portFilters).length > 0
            ? { portFilters: { ...opts.portFilters } }
            : {}),
          ...(opts?.filterItems && opts.filterItems.length > 0
            ? { filterItems: [...opts.filterItems] }
            : {}),
        });
      }
    },
    [clearBeltSession, discardPendingUndergroundEntry]
  );

  const applyMirrorAction = useCallback(
    (vertical = false) => {
      const axis = sceneRef.current?.rig.getScreenMirrorAxis(vertical) ?? (vertical ? 'y' : 'x');
      const { activeTool: tool, doc: curDoc, selection: sel } = stateRef.current;

      if (tool.kind === 'stamp-blueprint') {
        setActiveTool({ ...tool, blueprint: mirrorBlueprint(tool.blueprint, axis) });
        return;
      }

      if (tool.kind === 'place-module') {
        const def = getModuleDef(tool.moduleType);
        // Native MirrorClass swap (covers all 11 ship mirror pairs & station armour top/bottom!)
        if (def?.mirrorId) {
          selectEntityTool(def.mirrorId, { rotation: tool.rotation, label: tool.label, explicitVariant: true });
          return;
        }
        if (tool.moduleType === 'BPO_StationArmour_01' || tool.moduleType === 'BPO_StationArmour_01B') {
          const flipped =
            tool.moduleType === 'BPO_StationArmour_01' ? 'BPO_StationArmour_01B' : 'BPO_StationArmour_01';
          selectEntityTool(flipped, { rotation: tool.rotation, label: tool.label, explicitVariant: true });
          return;
        }
        // In ship mode, only blocks with native MirrorClass pairs support mirroring
        if (curDoc.category === 'ship') {
          return;
        }
        const nextRot = getMirroredModuleRotation(def, tool.rotation, axis);
        if (nextRot !== tool.rotation) {
          const canonical = getCanonicalGroupMember(tool.moduleType, curDoc.category ?? 'station');
          setLastEntityRotation((prev) => ({ ...prev, [canonical]: nextRot }));
          setActiveTool({ ...tool, rotation: nextRot });
        }
        return;
      }

      if (tool.kind === 'place-building') {
        const def = getBuildableDef(tool.buildingType);
        const nextRot = getMirroredBuildingRotation(def, tool.rotation, axis);
        const remapped = mirrorBuildingPortConfig(def, tool.rotation, nextRot, axis, {
          disabledPorts: tool.disabledPorts,
          priorityIn: tool.priorityIn,
          priorityOut: tool.priorityOut,
          portFilters: tool.portFilters,
        });
        setLastEntityRotation((prev) => ({ ...prev, [tool.buildingType]: nextRot }));
        if (def?.kind === 'underground') {
          const pending = findActivePendingUndergroundEntry(curDoc, tool, stateRef.current.focusFloor);
          if (pending && tool.pendingUndergroundUndoOnCancel) {
            setHistory((h) => ({
              ...h,
              present: {
                ...h.present,
                buildings: h.present.buildings.map((b) =>
                  b.id === pending.id ? { ...b, rotation: nextRot } : b
                ),
              },
            }));
            setActiveTool({ ...tool, rotation: nextRot });
            return;
          }
          setActiveTool({
            ...tool,
            rotation: nextRot,
            undergroundMode: 'in',
            pendingUndergroundInId: undefined,
            pendingUndergroundUndoOnCancel: undefined,
          });
          return;
        }
        setActiveTool({
          ...tool,
          rotation: nextRot,
          disabledPorts: remapped.disabledPorts,
          priorityIn: remapped.priorityIn,
          priorityOut: remapped.priorityOut,
          portFilters: remapped.portFilters,
        });
        return;
      }

      if (sel.moduleIds.length > 0 || sel.buildingIds.length > 0) {
        const res = mirrorSelectionInPlaceCmd(curDoc, sel, axis);
        if (res.changed) {
          commitDoc(res.doc);
        } else if (res.message) {
          showToast(
            t(
              `无法原地镜像：${res.message}（可先 Ctrl+X 剪切后按 F 镜像）`,
              `Cannot mirror in place: ${res.message} (use Ctrl+X then F)`
            ),
            'warn'
          );
        }
      }
    },
    [commitDoc, selectEntityTool, showToast, t]
  );

  const applyRotateAction = useCallback(
    (delta: 1 | -1 = 1) => {
      const { activeTool: tool, doc: curDoc, shipFreeRotate: freeRot, selection: curSel } = stateRef.current;
      if (tool.kind === 'place-module') {
        if (isModuleRotationSymmetric(tool.moduleType)) {
          return;
        }
        if (curDoc.category === 'ship' && !canModuleRotate(tool.moduleType, freeRot)) {
          showToast(
            t(
              '原版锁定朝向（可在「视角」开启自由旋转）',
              'Orientation locked (enable Free Rotate in View)'
            ),
            'info'
          );
          return;
        }
        const nextRot = normalizeRotation(tool.rotation + delta);
        const canonical = getCanonicalGroupMember(tool.moduleType, curDoc.category ?? 'station');
        setLastEntityRotation((prev) => ({ ...prev, [canonical]: nextRot }));
        setActiveTool({ ...tool, rotation: nextRot });
      } else if (tool.kind === 'place-building') {
        const nextRot = normalizeRotation(tool.rotation + delta);
        setLastEntityRotation((prev) => ({ ...prev, [tool.buildingType]: nextRot }));
        const def = getBuildableDef(tool.buildingType);
        if (def?.kind === 'underground') {
          const pending = findActivePendingUndergroundEntry(curDoc, tool, stateRef.current.focusFloor);
          if (pending && tool.pendingUndergroundUndoOnCancel) {
            setHistory((h) => ({
              ...h,
              present: {
                ...h.present,
                buildings: h.present.buildings.map((b) =>
                  b.id === pending.id ? { ...b, rotation: nextRot } : b
                ),
              },
            }));
            setActiveTool({ ...tool, rotation: nextRot });
            return;
          }
          setActiveTool({
            ...tool,
            rotation: nextRot,
            undergroundMode: 'in',
            pendingUndergroundInId: undefined,
            pendingUndergroundUndoOnCancel: undefined,
          });
          return;
        }
        setActiveTool({ ...tool, rotation: nextRot });
      } else if (tool.kind === 'stamp-blueprint') {
        setActiveTool({
          ...tool,
          blueprint: rotateBlueprint(tool.blueprint, delta),
          rotation: normalizeRotation(tool.rotation + delta),
        });
      } else {
        if (curSel.moduleIds.length > 0 && curSel.buildingIds.length === 0) {
          const allSym = curSel.moduleIds.every((mid) => {
            const m = curDoc.modules.find((x) => x.id === mid);
            return m ? isModuleRotationSymmetric(m.type) : true;
          });
          if (allSym) return;
        }
        if (curDoc.category === 'ship' && !freeRot && curSel.moduleIds.length > 0) {
          const hasLocked = curSel.moduleIds.some((mid) => {
            const m = curDoc.modules.find((x) => x.id === mid);
            return m ? !isModuleRotationSymmetric(m.type) && !canModuleRotate(m.type, false) : false;
          });
          if (hasLocked) {
            showToast(
              t(
                '选区含原版锁定朝向部件（可在「视角」开启自由旋转）',
                'Selection includes orientation-locked blocks (enable Free Rotate in View)'
              ),
              'info'
            );
            return;
          }
        }
        const res = rotateSelectionInPlaceCmd(curDoc, curSel, delta);
        if (res.changed) commitDoc(res.doc);
      }
    },
    [commitDoc, showToast, t]
  );

  // Enforce mobile invariant: station blueprints are strictly read-only on mobile; ship mode stays editable.
  useEffect(() => {
    if (isMobile && doc.category !== 'ship') {
      clearBeltSession();
      setStampingLibPath(null);
      setActiveTool((cur) => (cur.kind === 'select' ? cur : { kind: 'select' }));
      setMobileSpecsOpen(false);
    }
    if (doc.category === 'ship') {
      setSimOpen(false);
    }
  }, [isMobile, doc.category, clearBeltSession]);

  const pipetteAtWorld = useCallback(
    (world: { x: number; y: number }) => {
      const { doc: curDoc, viewMode: vm, focusFloor: fl } = stateRef.current;
      if (vm === 'station') {
        const m = findModuleAtWorldPoint(curDoc, world.x, world.y, fl);
        if (!m) return;
        selectEntityTool(m.type, { rotation: m.rotation, label: m.label, explicitVariant: true });
      } else {
        const b = findBuildingAtCell(curDoc, Math.floor(world.x), Math.floor(world.y), fl);
        if (!b) return;
        selectEntityTool(b.type, {
          rotation: b.rotation,
          undergroundMode: b.undergroundMode,
          recipeId: b.recipeId,
          label: b.label,
          disabledPorts: b.disabledPorts ? [...b.disabledPorts] : undefined,
          priorityIn: b.priorityIn,
          priorityOut: b.priorityOut,
          portFilters: b.portFilters ? { ...b.portFilters } : undefined,
          filterItems: b.filterItems ? [...b.filterItems] : undefined,
        });
      }
    },
    [selectEntityTool]
  );

  const handleCancelAction = useCallback(() => {
    if (beltSessionRef.current) {
      clearBeltSession();
      return;
    }
    const { activeTool: tool, selection: sel, doc: curDoc, focusFloor: fl } = stateRef.current;
    // Two-step underground cancel: first RMB/Esc cancels the pending exit (undoing the half-placed entry)
    // and stays in Underground Entry (IN) mode; second RMB/Esc exits the tool cleanly.
    if (tool.kind === 'place-building' && findActivePendingUndergroundEntry(curDoc, tool, fl)) {
      discardPendingUndergroundEntry();
      setActiveTool({
        ...tool,
        undergroundMode: 'in',
        pendingUndergroundInId: undefined,
        pendingUndergroundUndoOnCancel: undefined,
      });
      return;
    }
    if (tool.kind !== 'select') {
      setActiveTool({ kind: 'select' });
      setStampingLibPath(null);
      clearBeltSession();
      return;
    }
    if (sel.moduleIds.length > 0 || sel.buildingIds.length > 0) {
      setSelection(EMPTY_SELECTION);
    }
  }, [clearBeltSession, discardPendingUndergroundEntry]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Shift') setForceReplaceHeld(true);

      // Universal Esc close (works even while focused in search / text inputs!)
      if (e.key === 'Escape') {
        e.preventDefault();
        if (stateRef.current.cleanView) {
          exitCleanView();
          return;
        }
        if (beltSessionRef.current) {
          clearBeltSession();
          return;
        }
        if (dragRef.current.kind === 'box-select' || dragRef.current.kind === 'box-demolish' || dragRef.current.kind === 'shift-place-or-box') {
          dragRef.current.kind = 'none';
          dragRef.current.moved = false;
          dragRef.current.liveSelection = null;
          pendingPointerRef.current = null;
          sceneRef.current?.setLiveBoxSelect(null);
          updateBoxBadge(false);
          return;
        }
        if (ghModal && !ghModal.busy) { setGhModal(null); return; }
        if (saveDialog) { setSaveDialog(null); return; }
        if (helpOpen) { setHelpOpen(false); return; }
        if (libraryModalOpen) { setLibraryModalOpen(false); return; }
        if (prefsMenuOpen) { setPrefsMenuOpen(false); return; }
        const { activeTool: curTool, selection: curSel } = stateRef.current;
        if (curTool.kind !== 'select' || curSel.moduleIds.length > 0 || curSel.buildingIds.length > 0) {
          handleCancelAction();
          return;
        }
        if (simOpen) {
          setSimOpen(false);
          setActiveSimIssueId(null);
        }
        return;
      }

      if (isTextInputFocused(e.target)) return;

      if (e.code === 'Space' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        if (!e.repeat) {
          spaceHeldRef.current = true;
          spaceUsedForPanRef.current = false;
          spaceShiftRef.current = e.shiftKey;
        }
        return;
      }

      if (
        ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code) &&
        !e.ctrlKey &&
        !e.metaKey
      ) {
        sceneRef.current?.setKeyDown(e.code, true);
        return;
      }

      const mod = e.ctrlKey || e.metaKey;
      const lower = e.key.toLowerCase();

      if (stateRef.current.cleanView) {
        if (lower === 'h') {
          e.preventDefault();
          exitCleanView();
        } else if (lower === 'e') {
          e.preventDefault();
          setFocusFloor((f) => clampFocusFloor(f + 1));
        } else if (lower === 'q') {
          e.preventDefault();
          setFocusFloor((f) => clampFocusFloor(f - 1));
        } else if (lower === 'v') {
          e.preventDefault();
          setOtherLayerMode(cycleOtherLayerMode);
        }
        return;
      }

      if (mod) {
        if (lower === 'z' && !e.shiftKey) {
          e.preventDefault();
          setHistory((h) => undoHistory(h));
          return;
        }
        if ((lower === 'z' && e.shiftKey) || lower === 'y') {
          e.preventDefault();
          setHistory((h) => redoHistory(h));
          return;
        }
        if (lower === 'c') {
          e.preventDefault();
          copySelectionToGhost(false);
          return;
        }
        if (lower === 'x') {
          e.preventDefault();
          copySelectionToGhost(true);
          return;
        }
        if (lower === 'v') {
          e.preventDefault();
          const cb = stateRef.current.clipboardBp;
          if (cb) {
            setActiveTool({ kind: 'stamp-blueprint', blueprint: cb, name: cb.name, rotation: 0, floorOffset: 0 });
            setStampingLibPath(null);
          }
          return;
        }
        if (lower === 's') {
          e.preventDefault();
          openSaveDialog(true);
          return;
        }
        return;
      }

      if (lower === 'l') {
        e.preventDefault();
        setLibraryModalOpen((o) => !o);
        return;
      }
      if (e.code === 'Backquote') {
        e.preventDefault();
        if (stateRef.current.doc.category === 'ship') return;
        switchViewMode(stateRef.current.viewMode === 'station' ? 'building' : 'station');
        return;
      }
      if (e.key === 'Tab') {
        e.preventDefault();
        const { activeTool: tool, viewMode: vm, doc: curDoc } = stateRef.current;
        const docCat = curDoc.category ?? 'station';
        const delta: 1 | -1 = e.shiftKey ? -1 : 1;
        if (tool.kind === 'place-module' && (vm === 'station' || docCat === 'ship')) {
          const next = cycleVariantInGroup('station', tool.moduleType, delta, docCat);
          if (next) selectEntityTool(next);
          return;
        }
        if (tool.kind === 'place-building' && vm === 'building' && docCat !== 'ship') {
          const next = cycleVariantInGroup('building', tool.buildingType, delta, 'station');
          if (next) selectEntityTool(next);
          return;
        }
        if (docCat !== 'ship') {
          switchViewMode(vm === 'station' ? 'building' : 'station');
        }
        return;
      }
      if (e.key === 'F1' || e.key === '?') {
        e.preventDefault();
        setHelpOpen((o) => !o);
        return;
      }
      if (lower === 'e') {
        e.preventDefault();
        setFocusFloor((f) => clampFocusFloor(f + 1));
        return;
      }
      if (lower === 'q') {
        e.preventDefault();
        setFocusFloor((f) => clampFocusFloor(f - 1));
        return;
      }
      if (lower === 'v') {
        e.preventDefault();
        setOtherLayerMode(cycleOtherLayerMode);
        return;
      }
      if (lower === 'g') {
        e.preventDefault();
        setSnapEnabled((s) => {
          const next = !s;
          sceneRef.current?.rig.setSnapEnabled(next);
          return next;
        });
        return;
      }
      if (lower === 'h') {
        e.preventDefault();
        enterCleanView();
        return;
      }
      if (lower === 'b') {
        e.preventDefault();
        setSelectionLayerMode((m) => (m === 'focus' ? 'visible' : m === 'visible' ? 'all' : 'focus'));
        return;
      }
      if (lower === 'f' || lower === 'm') {
        e.preventDefault();
        const session = beltSessionRef.current;
        if (session) {
          if (lower === 'f' && session.mode === 'plan') {
            session.flipCorner = !session.flipCorner;
            refreshBeltSessionPreview();
          }
          return;
        }
        applyMirrorAction(e.shiftKey);
        return;
      }
      if (lower === 'x') {
        e.preventDefault();
        discardPendingUndergroundEntry();
        setActiveTool((t) => (t.kind === 'demolish' ? { kind: 'select' } : { kind: 'demolish' }));
        return;
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        const session = beltSessionRef.current;
        if (session) {
          if (e.key === 'Delete') {
            clearBeltSession();
            return;
          }
          if (session.mode === 'plan') {
            if (session.waypoints.length > 1) {
              session.waypoints.pop();
              session.flipCorner = session.waypoints[session.waypoints.length - 1].flipCorner;
              session.endRotation = null;
              refreshBeltSessionPreview();
            } else {
              clearBeltSession();
            }
            return;
          }
          if (session.strokeCells.length > 1) {
            session.strokeCells = session.strokeCells.slice(0, -1);
            const len = session.strokeCells.length;
            session.strokeTunnels = session.strokeTunnels
              .filter((tn) => tn.inIndex < len)
              .map((tn) => (tn.outIndex !== null && tn.outIndex >= len ? { inIndex: tn.inIndex, outIndex: null } : tn));
            session.endRotation = null;
            refreshBeltSessionPreview();
          } else {
            clearBeltSession();
          }
          return;
        }
        requestDeleteSelection(stateRef.current.selection);
        return;
      }
      if (lower === 'r') {
        e.preventDefault();
        const delta: 1 | -1 = e.shiftKey ? -1 : 1;
        const session = beltSessionRef.current;
        if (session) {
          const tool = stateRef.current.activeTool;
          const fallback = tool.kind === 'place-building' ? tool.rotation : 0;
          const curSpecs = beltPreviewRef.current;
          const curLast = curSpecs.length > 0 ? curSpecs[curSpecs.length - 1] : undefined;
          if (curLast?.kind === 'underground-in' || curLast?.kind === 'underground-out') {
            return;
          }
          const baseRot = curLast?.rotation ?? session.endRotation ?? fallback;
          session.endRotation = stepBeltEndRotation(curSpecs, baseRot, delta);
          refreshBeltSessionPreview();
          return;
        }
        applyRotateAction(delta);
        return;
      }
      if (e.key === 'Alt' && beltSessionRef.current) {
        e.preventDefault();
        beltSessionRef.current.reverse = !beltSessionRef.current.reverse;
        refreshBeltSessionPreview();
        return;
      }
      if (lower === 't') {
        const session = beltSessionRef.current;
        if (session?.mode === 'stroke') {
          e.preventDefault();
          const res = toggleBeltStrokeTunnel(session.strokeCells, session.strokeTunnels);
          session.strokeTunnels = res.tunnels;
          refreshBeltSessionPreview();
          return;
        }
        if (session?.mode === 'plan') {
          e.preventDefault();
          session.planTunnel = !session.planTunnel;
          refreshBeltSessionPreview();
          return;
        }
        const tool = stateRef.current.activeTool;
        if (tool.kind === 'place-building') {
          const ugId = getMatchingUndergroundType(tool.buildingType);
          if (ugId) {
            e.preventDefault();
            selectEntityTool(ugId, { rotation: tool.rotation, undergroundMode: 'in' });
            return;
          }
          const beltId = getMatchingBeltType(tool.buildingType);
          if (beltId) {
            e.preventDefault();
            selectEntityTool(beltId, { rotation: tool.rotation });
            return;
          }
        }
      }
      if (lower === 'o') {
        e.preventDefault();
        const sel = stateRef.current.selection;
        if (sel.buildingIds.length === 1) {
          const chain = selectConnectedBeltChain(stateRef.current.doc, sel.buildingIds[0]);
          setSelection({ moduleIds: [], buildingIds: chain });
          showToast(`已选中整条连通传送带（共 ${chain.length} 节）`);
        }
        return;
      }
      if (lower === 'c') {
        e.preventDefault();
        if (cursorWorldRef.current) pipetteAtWorld(cursorWorldRef.current);
        return;
      }

      if (/^[1-9]$/.test(e.key)) {
        const slot = Number(e.key);
        const { viewMode: vm, activeTool: tool, lastGroupMember: mem, doc: curDoc } = stateRef.current;
        const docCat = curDoc.category ?? 'station';
        const group = getGroupsForView(vm, docCat).find((g) => g.slot === slot);
        if (!group) return;
        const curId =
          (vm === 'station' || docCat === 'ship') && tool.kind === 'place-module'
            ? tool.moduleType
            : vm === 'building' && tool.kind === 'place-building'
              ? tool.buildingType
              : null;
        const curDef = curId ? getModuleDef(curId) : undefined;
        const inGroup = Boolean(
          curId && (group.members.includes(curId) || (curDef?.mirrorId && group.members.includes(curDef.mirrorId)))
        );
        if (curId && inGroup && group.members.length > 1) {
          const next = cycleVariantInGroup(vm, curId, e.shiftKey ? -1 : 1, docCat);
          if (next) selectEntityTool(next);
        } else {
          const target = mem[group.id] ?? group.members[0];
          if (target) selectEntityTool(target);
        }
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') {
        const wasHeld = spaceHeldRef.current;
        const usedForPan = spaceUsedForPanRef.current;
        const withShift = spaceShiftRef.current || e.shiftKey;
        spaceHeldRef.current = false;
        spaceUsedForPanRef.current = false;
        spaceShiftRef.current = false;
        if (
          wasHeld &&
          !usedForPan &&
          !isTextInputFocused(e.target) &&
          !ghModal &&
          !saveDialog &&
          !helpOpen &&
          !libraryModalOpen
        ) {
          if (stateRef.current.cleanView || !withShift) {
            fitAllStation();
          } else {
            focusSelection();
          }
        }
      }
      if (e.key === 'Shift') setForceReplaceHeld(false);
      sceneRef.current?.setKeyDown(e.code, false);
    };

    const onBlur = () => {
      spaceHeldRef.current = false;
      spaceUsedForPanRef.current = false;
      spaceShiftRef.current = false;
      setForceReplaceHeld(false);
      pendingPointerRef.current = null;
      dragRef.current.kind = 'none';
      dragRef.current.moved = false;
      sceneRef.current?.clearKeys();
      sceneRef.current?.setCameraDragging(false);
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [
    applyMirrorAction,
    applyRotateAction,
    clearBeltSession,
    commitDoc,
    copySelectionToGhost,
    discardPendingUndergroundEntry,
    enterCleanView,
    exitCleanView,
    fitAllStation,
    focusSelection,
    ghModal,
    handleCancelAction,
    helpOpen,
    lang,
    libraryModalOpen,
    openSaveDialog,
    pipetteAtWorld,
    prefsMenuOpen,
    refreshBeltSessionPreview,
    requestDeleteSelection,
    saveDialog,
    selectEntityTool,
    showToast,
    simOpen,
    switchViewMode,
    t,
    updateBoxBadge,
  ]);

  const clientToWorld = useCallback((clientX: number, clientY: number): { x: number; y: number } | null => {
    const ctrl = sceneRef.current;
    const rect = viewportRectRef.current;
    if (!ctrl || !rect || rect.width <= 0 || rect.height <= 0) return null;
    const ndcX = ((clientX - rect.left) / rect.width) * 2 - 1;
    const ndcY = -((clientY - rect.top) / rect.height) * 2 + 1;
    const hit = ctrl.rig.intersectFocusPlane(ndcX, ndcY);
    return hit ? { x: hit.x, y: hit.z } : null;
  }, []);

  const handleMobileTap = (clientX: number, clientY: number) => {
    if (stateRef.current.cleanView) {
      exitCleanView();
      return;
    }
    const world = clientToWorld(clientX, clientY);
    updateLiveCursor(null);
    if (!world) return;

    const { doc: curDoc, viewMode: vm, focusFloor: fl, activeTool: tool, simReport: curSim, showIoSpots: curShowIo } =
      stateRef.current;

    // 1. Station blueprint on mobile: strictly read-only tap-to-inspect
    if (curDoc.category !== 'ship') {
      const cellX = Math.floor(world.x);
      const cellY = Math.floor(world.y);
      const clickedBld = findBuildingAtCell(curDoc, cellX, cellY, fl);

      if (curSim) {
        const faultHits = curSim.faults.filter(
          (i) =>
            i.floor === fl &&
            ((i.x === cellX && i.y === cellY) || (clickedBld !== null && i.buildingId === clickedBld.id))
        );
        const ioHits = curShowIo
          ? curSim.ioSpots.filter(
              (s) =>
                s.floor === fl &&
                ((s.x === cellX && s.y === cellY) || (clickedBld !== null && s.buildingId === clickedBld.id))
            )
          : [];
        const hits = [
          ...faultHits.map((f) => ({ id: f.id, message: f.message, kind: f.severity as 'error' | 'warn' })),
          ...ioHits.map((s) => ({ id: s.id, message: s.message, kind: 'info' as const })),
        ];
        if (hits.length > 0) {
          const curIdx = hits.findIndex((i) => i.id === stateRef.current.activeSimIssueId);
          const picked = hits[(curIdx + 1) % hits.length];
          setActiveSimIssueId(picked.id);
          showToast(picked.message, picked.kind);
        } else {
          setActiveSimIssueId(null);
        }
      }

      if (vm === 'building') {
        setSelection(clickedBld ? { moduleIds: [], buildingIds: [clickedBld.id] } : EMPTY_SELECTION);
      } else {
        const m = findModuleAtWorldPoint(curDoc, world.x, world.y, fl);
        setSelection(m ? { moduleIds: [m.id], buildingIds: [] } : EMPTY_SELECTION);
      }
      return;
    }

    // 2. Ship blueprint on mobile: coarse-grid direct tap placement / selection / erase
    if (tool.kind === 'demolish') {
      const m = findModuleAtWorldPoint(curDoc, world.x, world.y, fl);
      if (m) {
        const res = deleteSelectionCmd(curDoc, { moduleIds: [m.id], buildingIds: [] });
        if (res.changed) {
          commitDoc(res.doc);
          setSelection(EMPTY_SELECTION);
        }
      }
      return;
    }

    if (tool.kind === 'place-module') {
      const existing = findModuleAtWorldPoint(curDoc, world.x, world.y, fl);
      if (existing) {
        // Tapping an occupied ship block selects it for quick Rotate / Mirror / Delete without accidental overwrite
        setSelection({ moduleIds: [existing.id], buildingIds: [] });
        return;
      }
      if (stateRef.current.selection.moduleIds.length > 0) {
        // First tap on empty space while inspecting a block clears selection instead of placing unexpectedly
        setSelection(EMPTY_SELECTION);
        return;
      }
      const unitM = getFrameGridSpec(curDoc.category).unitM;
      const gx = Math.floor(world.x / unitM);
      const gy = Math.floor(world.y / unitM);
      const res = placeModuleCmd(curDoc, {
        type: tool.moduleType,
        gx,
        gy,
        floor: fl,
        rotation: tool.rotation,
        ...(tool.label ? { label: tool.label } : {}),
      });
      if (res.changed) {
        commitDoc(res.doc);
        setSelection(EMPTY_SELECTION);
      } else if (res.message) {
        showToast(res.message, 'warn');
      }
      return;
    }

    const hitMod = findModuleAtWorldPoint(curDoc, world.x, world.y, fl);
    setSelection(hitMod ? { moduleIds: [hitMod.id], buildingIds: [] } : EMPTY_SELECTION);
  };

  const placeBuildingAtWorld = useCallback(
    (
      curDoc: BlueprintDocument,
      fl: number,
      tool: Extract<ActiveTool, { kind: 'place-building' }>,
      world: { x: number; y: number },
      allowForceReplace: boolean
    ) => {
      const def = getBuildableDef(tool.buildingType);
      if (!def) return;

      if (def.kind === 'underground') {
        const pendingEntry = findActivePendingUndergroundEntry(curDoc, tool, fl);
        if (pendingEntry) {
          // Step 2: place paired EXIT (OUT) aligned along entry's forward ray (1..maxSpan)
          const target = resolveUndergroundExitTarget(pendingEntry, def, world);
          if (!target.validDirection) {
            showToast(
              t(
                `请在入口前方 1–${target.maxSpan} 格放置出口（右键 / Esc 取消入口）`,
                `Place exit 1–${target.maxSpan} tiles ahead of entry (RMB / Esc to cancel)`
              ),
              'warn'
            );
            return;
          }
          const res = placeBuildingCmd(
            curDoc,
            {
              type: tool.buildingType,
              x: target.x,
              y: target.y,
              floor: fl,
              rotation: pendingEntry.rotation,
              undergroundMode: 'out',
              undergroundPartnerId: pendingEntry.id,
            },
            { allowBeltReplace: true, allowForceReplace }
          );
          if (res.changed) {
            if (tool.pendingUndergroundUndoOnCancel) {
              // Merge step 1 (IN) + step 2 (OUT) into ONE atomic undo step so Ctrl+Z never leaves an orphan half-tunnel
              setHistory((h) => ({ ...h, present: res.doc }));
              setDirty(true);
            } else {
              commitDoc(res.doc);
            }
            setActiveTool({
              ...tool,
              rotation: pendingEntry.rotation,
              undergroundMode: 'in',
              pendingUndergroundInId: undefined,
              pendingUndergroundUndoOnCancel: undefined,
            });
          } else if (res.message) {
            showToast(res.message, 'warn');
          }
          return;
        }

        // Step 1: place ENTRY (IN) — or resume pairing if clicking an existing unpaired same-type IN
        const bx = Math.floor(world.x);
        const by = Math.floor(world.y);
        if (!allowForceReplace) {
          const existing = findBuildingAtCell(curDoc, bx, by, fl);
          if (
            existing &&
            existing.type === tool.buildingType &&
            existing.undergroundMode !== 'out' &&
            (!existing.undergroundPartnerId ||
              !curDoc.buildings.some((b) => b.id === existing.undergroundPartnerId))
          ) {
            setLastEntityRotation((prev) => ({ ...prev, [tool.buildingType]: existing.rotation }));
            setActiveTool({
              ...tool,
              rotation: existing.rotation,
              undergroundMode: 'out',
              pendingUndergroundInId: existing.id,
              pendingUndergroundUndoOnCancel: false,
            });
            return;
          }
        }

        const res = placeBuildingCmd(
          curDoc,
          {
            type: tool.buildingType,
            x: bx,
            y: by,
            floor: fl,
            rotation: tool.rotation,
            undergroundMode: 'in',
          },
          { allowBeltReplace: true, allowForceReplace, deferUndergroundPairing: true }
        );
        if (res.changed) {
          commitDoc(res.doc);
          setActiveTool({
            ...tool,
            undergroundMode: 'out',
            pendingUndergroundInId: res.addedBuildingIds?.[0],
            pendingUndergroundUndoOnCancel: true,
          });
        } else if (res.message) {
          showToast(res.message, 'warn');
        }
        return;
      }

      const [w, d] = getBuildingSizeCells(def, tool.rotation);
      const bx = Math.floor(world.x - w / 2 + 0.5);
      const by = Math.floor(world.y - d / 2 + 0.5);
      const res = placeBuildingCmd(
        curDoc,
        {
          type: tool.buildingType,
          x: bx,
          y: by,
          floor: fl,
          rotation: tool.rotation,
          ...(tool.recipeId ? { recipeId: tool.recipeId } : {}),
          ...(tool.label ? { label: tool.label } : {}),
          ...(tool.disabledPorts && tool.disabledPorts.length > 0 ? { disabledPorts: [...tool.disabledPorts] } : {}),
          ...(tool.priorityIn !== undefined ? { priorityIn: tool.priorityIn } : {}),
          ...(tool.priorityOut !== undefined ? { priorityOut: tool.priorityOut } : {}),
          ...(tool.portFilters && Object.keys(tool.portFilters).length > 0 ? { portFilters: { ...tool.portFilters } } : {}),
          ...(tool.filterItems && tool.filterItems.length > 0 ? { filterItems: [...tool.filterItems] } : {}),
        },
        { allowForceReplace }
      );
      if (res.changed) {
        commitDoc(res.doc);
      } else if (res.message) {
        showToast(res.message, 'warn');
      }
    },
    [commitDoc, showToast, t]
  );

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    hideHoverTip();

    // Multi-touch & mobile viewport unified touch state machine (Pan / Pinch / Twist + Tap)
    if (e.pointerType === 'touch' || (stateRef.current.isMobile && e.button === 0)) {
      pendingPointerRef.current = null;
      const tr = touchRef.current;
      tr.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (tr.pointers.size === 1) {
        tr.startX = e.clientX;
        tr.startY = e.clientY;
        tr.lastX = e.clientX;
        tr.lastY = e.clientY;
        tr.moved = false;
        tr.hadMultiTouch = false;
        tr.pinchRotateActive = false;
      } else if (tr.pointers.size === 2) {
        const pts = Array.from(tr.pointers.values());
        tr.hadMultiTouch = true;
        tr.moved = true;
        tr.pinchDist = Math.max(1, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
        tr.pinchMidX = (pts[0].x + pts[1].x) * 0.5;
        tr.pinchMidY = (pts[0].y + pts[1].y) * 0.5;
        const ang = Math.atan2(pts[1].y - pts[0].y, pts[1].x - pts[0].x);
        tr.pinchAngle = ang;
        tr.pinchStartAngle = ang;
        tr.pinchRotateActive = false;
        sceneRef.current?.setCameraDragging(true);
      }
      return;
    }

    if (stateRef.current.cleanView) {
      pendingPointerRef.current = null;
      if (e.button === 1 || (e.button === 0 && spaceHeldRef.current)) {
        if (e.button === 0 && spaceHeldRef.current) spaceUsedForPanRef.current = true;
        sceneRef.current?.setCameraDragging(true);
        dragRef.current = {
          ...dragRef.current,
          kind: 'pan',
          startX: e.clientX,
          startY: e.clientY,
          lastX: e.clientX,
          lastY: e.clientY,
          moved: false,
          startWorld: null,
        };
      } else if (e.button === 0 || e.button === 2) {
        sceneRef.current?.setCameraDragging(true);
        dragRef.current = {
          ...dragRef.current,
          kind: 'clean-orbit',
          startX: e.clientX,
          startY: e.clientY,
          lastX: e.clientX,
          lastY: e.clientY,
          moved: false,
          startWorld: null,
        };
      }
      return;
    }

    if (e.button === 2) {
      pendingPointerRef.current = null;
      sceneRef.current?.setCameraDragging(true);
      dragRef.current = {
        ...dragRef.current,
        kind: 'orbit',
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
        moved: false,
      };
      return;
    }

    if (e.button === 1 || (e.button === 0 && spaceHeldRef.current)) {
      if (e.button === 0 && spaceHeldRef.current) spaceUsedForPanRef.current = true;
      pendingPointerRef.current = null;
      sceneRef.current?.setCameraDragging(true);
      dragRef.current = {
        ...dragRef.current,
        kind: 'pan',
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
        moved: false,
        startWorld: null,
      };
      return;
    }

    const world = flushPendingPointer(e);
    if (e.button !== 0 || !world) return;
    const { doc: curDoc, viewMode: vm, focusFloor: fl, activeTool: tool } = stateRef.current;

    if (tool.kind === 'demolish') {
      if (e.shiftKey) {
        dragRef.current = {
          ...dragRef.current,
          kind: 'box-demolish',
          startX: e.clientX,
          startY: e.clientY,
          lastX: e.clientX,
          lastY: e.clientY,
          moved: false,
          startWorld: world,
          boxModifier: 'demolish',
          liveSelection: null,
          sweepCommitted: false,
          sweepModCount: 0,
          sweepBldCount: 0,
        };
        return;
      }
      dragRef.current = {
        ...dragRef.current,
        kind: 'demolish',
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
        moved: false,
        sweepCommitted: false,
        sweepModCount: 0,
        sweepBldCount: 0,
      };
      if (vm === 'building') {
        const b = findBuildingAtCell(curDoc, Math.floor(world.x), Math.floor(world.y), fl);
        if (b) {
          const res = deleteSelectionCmd(curDoc, { moduleIds: [], buildingIds: [b.id] });
          if (res.changed) {
            stateRef.current.doc = res.doc;
            commitDoc(res.doc);
            dragRef.current.sweepCommitted = true;
            dragRef.current.sweepBldCount = 1;
          }
        }
      } else {
        const m = findModuleAtWorldPoint(curDoc, world.x, world.y, fl);
        if (m) {
          const res = deleteSelectionCmd(curDoc, { moduleIds: [m.id], buildingIds: [] }, { cascadeBuildingsInModules: true });
          if (res.changed) {
            const rmBlds = curDoc.buildings.length - res.doc.buildings.length;
            stateRef.current.doc = res.doc;
            commitDoc(res.doc);
            dragRef.current.sweepCommitted = true;
            dragRef.current.sweepModCount = 1;
            dragRef.current.sweepBldCount = rmBlds;
          }
        }
      }
      return;
    }

    if (tool.kind === 'place-module') {
      if (e.shiftKey) {
        dragRef.current = {
          ...dragRef.current,
          kind: 'shift-place-or-box',
          startX: e.clientX,
          startY: e.clientY,
          lastX: e.clientX,
          lastY: e.clientY,
          moved: false,
          startWorld: world,
          boxModifier: 'replace',
          liveSelection: null,
        };
        return;
      }
      const unitM = getFrameGridSpec(curDoc.category).unitM;
      const gx = Math.floor(world.x / unitM);
      const gy = Math.floor(world.y / unitM);
      const res = placeModuleCmd(curDoc, {
        type: tool.moduleType,
        gx,
        gy,
        floor: fl,
        rotation: tool.rotation,
        ...(tool.label ? { label: tool.label } : {}),
      });
      if (res.changed) commitDoc(res.doc);
      else if (res.message) showToast(res.message, 'warn');
      return;
    }

    if (tool.kind === 'place-building') {
      const def = getBuildableDef(tool.buildingType);
      if (!def) return;
      if (def.kind === 'belt') {
        const cell: [number, number] = [Math.floor(world.x), Math.floor(world.y)];
        const existing = beltSessionRef.current;
        if (existing) {
          // Second click: commit entire planned/freehand belt path atomically!
          existing.lastCursorCell = cell;
          if (existing.mode === 'stroke') {
            const ugMaxSpan = getUndergroundMaxSpan(
              getBuildableDef(getMatchingUndergroundType(tool.buildingType) ?? 'DAT_UndergroundBelt')
            );
            const ext = extendBeltStrokeWithTunnels(existing.strokeCells, existing.strokeTunnels, cell, ugMaxSpan);
            existing.strokeCells = ext.cells;
            existing.strokeTunnels = ext.tunnels;
          }
          const finalSpecs = computeBeltSessionSpecs(cell);
          if (finalSpecs.length > 0) {
            const res = placeBeltRunCmd(curDoc, tool.buildingType, fl, finalSpecs);
            if (res.changed) commitDoc(res.doc);
          }
          clearBeltSession();
          return;
        }
        // First click: start click-to-click routing (default = L-plan with waypoints; Shift+click = freehand stroke)
        const mode: 'plan' | 'stroke' = e.shiftKey ? 'stroke' : 'plan';
        const initialFlip = mode === 'plan' ? (inferInitialBeltFlipCorner(curDoc, fl, cell) ?? false) : false;
        beltSessionRef.current = {
          mode,
          floor: fl,
          waypoints: [{ cell, flipCorner: initialFlip }],
          flipCorner: initialFlip,
          planTunnel: false,
          strokeCells: [cell],
          strokeTunnels: [],
          reverse: e.altKey,
          endRotation: null,
          lastCursorCell: cell,
        };
        setBeltSessionMode(mode);
        refreshBeltSessionPreview(cell);
        return;
      }

      if (e.shiftKey) {
        dragRef.current = {
          ...dragRef.current,
          kind: 'shift-place-or-box',
          startX: e.clientX,
          startY: e.clientY,
          lastX: e.clientX,
          lastY: e.clientY,
          moved: false,
          startWorld: world,
          boxModifier: 'replace',
          liveSelection: null,
        };
        return;
      }

      placeBuildingAtWorld(curDoc, fl, tool, world, false);
      return;
    }

    if (tool.kind === 'stamp-blueprint') {
      const res = stampBlueprintCmd(
        curDoc,
        tool.blueprint,
        { x: Math.floor(world.x), y: Math.floor(world.y), floor: fl + tool.floorOffset },
        { forceReplace: e.shiftKey }
      );
      if (res.changed) {
        commitDoc(res.doc);
        if (tool.fromCut) {
          setActiveTool({ kind: 'select' });
          setStampingLibPath(null);
        }
      } else if (res.message) {
        showToast(res.message, 'warn');
      }
      return;
    }

    dragRef.current = {
      ...dragRef.current,
      kind: 'box-select',
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      moved: false,
      startWorld: world,
      boxModifier: e.shiftKey ? 'add' : e.altKey ? 'sub' : 'replace',
      liveSelection: null,
    };
  };

  const processPointerMove = (e: PointerSample) => {
    const world = stateRef.current.cleanView ? null : clientToWorld(e.clientX, e.clientY);
    processedPointerWorldRef.current = world;
    if (world) updateLiveCursor(world);

    const d = dragRef.current;
    if (d.kind === 'none') {
      if (stateRef.current.cleanView) return;
      const session = beltSessionRef.current;
      if (session && world) {
        hideHoverTip();
        const cell: [number, number] = [Math.floor(world.x), Math.floor(world.y)];
        if (cell[0] !== session.lastCursorCell[0] || cell[1] !== session.lastCursorCell[1]) {
          session.lastCursorCell = cell;
          session.endRotation = null;
          if (session.mode === 'stroke') {
            const curTool = stateRef.current.activeTool;
            const ugMaxSpan =
              curTool.kind === 'place-building'
                ? getUndergroundMaxSpan(
                    getBuildableDef(getMatchingUndergroundType(curTool.buildingType) ?? 'DAT_UndergroundBelt')
                  )
                : 7;
            const ext = extendBeltStrokeWithTunnels(session.strokeCells, session.strokeTunnels, cell, ugMaxSpan);
            if (ext.cells !== session.strokeCells || ext.tunnels !== session.strokeTunnels) {
              session.strokeCells = ext.cells;
              session.strokeTunnels = ext.tunnels;
              refreshBeltSessionPreview(cell);
            }
          } else {
            refreshBeltSessionPreview(cell);
          }
        }
        return;
      }
      updateHoverTip(world, e.clientX, e.clientY);
      return;
    }
    hideHoverTip();

    const dx = e.clientX - d.lastX;
    const dy = e.clientY - d.lastY;
    d.lastX = e.clientX;
    d.lastY = e.clientY;
    if (!d.moved && Math.hypot(e.clientX - d.startX, e.clientY - d.startY) >= 5) {
      d.moved = true;
    }

    if (d.kind === 'orbit' || d.kind === 'clean-orbit') {
      sceneRef.current?.rig.orbitByPixels(dx, dy);
      return;
    }
    if (d.kind === 'pan') {
      const h = viewportRectRef.current?.height || 600;
      sceneRef.current?.rig.panByScreenDelta(dx, dy, h);
      return;
    }
    if (!world) return;

    // Shapez 2 ergonomics: Shift+drag from a build tool smoothly transitions into real-time area select!
    if (d.kind === 'shift-place-or-box' && d.moved) {
      d.kind = 'box-select';
      d.boxModifier = 'replace';
    }

    if ((d.kind === 'box-select' || d.kind === 'box-demolish') && d.moved && d.startWorld) {
      const rect = {
        minX: Math.min(d.startWorld.x, world.x),
        minY: Math.min(d.startWorld.y, world.y),
        maxX: Math.max(d.startWorld.x, world.x),
        maxY: Math.max(d.startWorld.y, world.y),
      };
      const { doc: curDoc, viewMode: vm, focusFloor: fl, selection: prevSel, otherLayerMode: olm, selectionLayerMode: slm, boxSelectFilter: bsf } =
        stateRef.current;
      const hitSel = boxSelectEntities(curDoc, rect, {
        viewMode: vm,
        focusFloor: fl,
        otherLayerMode: olm,
        layerMode: slm,
        buildingFilter: d.kind === 'box-demolish' || vm !== 'building' ? 'all' : bsf,
      });

      let effectiveSel: SelectionState;
      if (d.kind === 'box-demolish') {
        effectiveSel = hitSel;
      } else if (d.boxModifier === 'add') {
        effectiveSel = {
          moduleIds: Array.from(new Set([...prevSel.moduleIds, ...hitSel.moduleIds])),
          buildingIds: Array.from(new Set([...prevSel.buildingIds, ...hitSel.buildingIds])),
        };
      } else if (d.boxModifier === 'sub') {
        const rmM = new Set(hitSel.moduleIds);
        const rmB = new Set(hitSel.buildingIds);
        effectiveSel = {
          moduleIds: prevSel.moduleIds.filter((id) => !rmM.has(id)),
          buildingIds: prevSel.buildingIds.filter((id) => !rmB.has(id)),
        };
      } else {
        effectiveSel = hitSel;
      }

      d.liveSelection = effectiveSel;
      sceneRef.current?.setLiveBoxSelect(rect, d.boxModifier, effectiveSel);

      const mCnt = effectiveSel.moduleIds.length;
      const bCnt = effectiveSel.buildingIds.length;
      const countText =
        mCnt > 0 && bCnt > 0
          ? `${mCnt} 模 · ${bCnt} 建`
          : mCnt > 0
            ? `${mCnt} 模`
            : `${bCnt} 建`;
      const prefix =
        d.kind === 'box-demolish'
          ? '框选拆除'
          : d.boxModifier === 'add'
            ? '加选'
            : d.boxModifier === 'sub'
              ? '减选'
              : '框选';
      updateBoxBadge(true, e.clientX, e.clientY, `${prefix} ${countText}`, d.boxModifier);
      return;
    }

    if (d.kind === 'demolish') {
      const { doc: curDoc, viewMode: vm, focusFloor: fl } = stateRef.current;
      let res: ReturnType<typeof deleteSelectionCmd> | null = null;
      if (vm === 'building') {
        const b = findBuildingAtCell(curDoc, Math.floor(world.x), Math.floor(world.y), fl);
        if (b) res = deleteSelectionCmd(curDoc, { moduleIds: [], buildingIds: [b.id] });
      } else {
        const m = findModuleAtWorldPoint(curDoc, world.x, world.y, fl);
        if (m) res = deleteSelectionCmd(curDoc, { moduleIds: [m.id], buildingIds: [] }, { cascadeBuildingsInModules: true });
      }
      if (res && res.changed) {
        const rmMods = curDoc.modules.length - res.doc.modules.length;
        const rmBlds = curDoc.buildings.length - res.doc.buildings.length;
        stateRef.current.doc = res.doc;
        if (!d.sweepCommitted) {
          commitDoc(res.doc);
          d.sweepCommitted = true;
        } else {
          // Batch entire continuous sweep stroke into ONE atomic Ctrl+Z undo step!
          setHistory((h) => ({ ...h, present: res!.doc }));
          setDirty(true);
        }
        d.sweepModCount += rmMods;
        d.sweepBldCount += rmBlds;
      }
    }
  };

  const flushPendingPointer = (sample?: PointerSample): { x: number; y: number } | null => {
    if (sample) pendingPointerRef.current = { clientX: sample.clientX, clientY: sample.clientY };
    const pending = pendingPointerRef.current;
    if (!pending) return null;
    pendingPointerRef.current = null;
    processPointerMove(pending);
    return processedPointerWorldRef.current;
  };

  useEffect(() => {
    const ctrl = sceneRef.current;
    if (!ctrl) return;
    ctrl.setBeforeRender(() => {
      flushPendingPointer();
    });
    return () => ctrl.setBeforeRender(null);
  });

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const tr = touchRef.current;
    if (tr.pointers.has(e.pointerId)) {
      tr.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const ctrl = sceneRef.current;
      const rect = viewportRectRef.current;
      const h = rect?.height || 600;

      if (tr.pointers.size >= 2 && ctrl) {
        const pts = Array.from(tr.pointers.values());
        const dist = Math.max(1, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
        const midX = (pts[0].x + pts[1].x) * 0.5;
        const midY = (pts[0].y + pts[1].y) * 0.5;
        const ang = Math.atan2(pts[1].y - pts[0].y, pts[1].x - pts[0].x);

        const panDx = midX - tr.pinchMidX;
        const panDy = midY - tr.pinchMidY;
        if (Math.abs(panDx) > 0.1 || Math.abs(panDy) > 0.1) {
          ctrl.rig.panByScreenDelta(panDx, panDy, h);
        }

        const scaleRatio = dist / Math.max(1, tr.pinchDist);
        if (Math.abs(scaleRatio - 1) > 0.002) {
          let anchor = null;
          if (rect && rect.width > 0 && rect.height > 0) {
            const ndcX = ((midX - rect.left) / rect.width) * 2 - 1;
            const ndcY = -((midY - rect.top) / rect.height) * 2 + 1;
            anchor = ctrl.rig.intersectFocusPlane(ndcX, ndcY);
          }
          ctrl.rig.zoomByPinch(scaleRatio, anchor);
        }

        let dAng = ang - tr.pinchAngle;
        if (dAng > Math.PI) dAng -= Math.PI * 2;
        if (dAng < -Math.PI) dAng += Math.PI * 2;
        if (!tr.pinchRotateActive) {
          let totalAng = ang - tr.pinchStartAngle;
          if (totalAng > Math.PI) totalAng -= Math.PI * 2;
          if (totalAng < -Math.PI) totalAng += Math.PI * 2;
          if (Math.abs(totalAng) > 0.12) tr.pinchRotateActive = true;
        }
        if (tr.pinchRotateActive && Math.abs(dAng) > 0.001) {
          ctrl.rig.orbitByPixels(-dAng * 140, 0);
        }

        tr.pinchDist = dist;
        tr.pinchMidX = midX;
        tr.pinchMidY = midY;
        tr.pinchAngle = ang;
        return;
      }

      if (tr.pointers.size === 1 && !tr.hadMultiTouch && ctrl) {
        const dx = e.clientX - tr.lastX;
        const dy = e.clientY - tr.lastY;
        tr.lastX = e.clientX;
        tr.lastY = e.clientY;
        if (!tr.moved && Math.hypot(e.clientX - tr.startX, e.clientY - tr.startY) >= 8) {
          tr.moved = true;
          ctrl.setCameraDragging(true);
        }
        if (tr.moved) {
          if (stateRef.current.mobileCamMode === 'orbit' || stateRef.current.cleanView) {
            ctrl.rig.orbitByPixels(dx, dy);
          } else {
            ctrl.rig.panByScreenDelta(dx, dy, h);
          }
        }
      }
      return;
    }

    if (stateRef.current.isMobile) {
      // Avoid ghost/hover cursor artifacts on mobile viewports
      return;
    }

    const d = dragRef.current;
    if (d.kind === 'orbit' || d.kind === 'clean-orbit' || d.kind === 'pan') {
      pendingPointerRef.current = null;
      const dx = e.clientX - d.lastX;
      const dy = e.clientY - d.lastY;
      d.lastX = e.clientX;
      d.lastY = e.clientY;
      if (!d.moved && Math.hypot(e.clientX - d.startX, e.clientY - d.startY) >= 5) d.moved = true;
      if (d.kind === 'pan') {
        const h = viewportRectRef.current?.height || 600;
        sceneRef.current?.rig.panByScreenDelta(dx, dy, h);
      } else {
        sceneRef.current?.rig.orbitByPixels(dx, dy);
      }
      return;
    }

    pendingPointerRef.current = { clientX: e.clientX, clientY: e.clientY };
    if (d.kind === 'demolish') flushPendingPointer();
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const tr = touchRef.current;
    if (tr.pointers.has(e.pointerId)) {
      tr.pointers.delete(e.pointerId);
      if (tr.pointers.size === 1) {
        const rem = Array.from(tr.pointers.values())[0];
        tr.lastX = rem.x;
        tr.lastY = rem.y;
        return;
      }
      if (tr.pointers.size === 0) {
        sceneRef.current?.setCameraDragging(false);
        if (!tr.moved && !tr.hadMultiTouch) {
          handleMobileTap(e.clientX, e.clientY);
        } else if (tr.moved && (stateRef.current.mobileCamMode === 'orbit' || tr.pinchRotateActive || stateRef.current.cleanView)) {
          sceneRef.current?.rig.snapAngles();
        }
        tr.moved = false;
        tr.hadMultiTouch = false;
        tr.pinchRotateActive = false;
      }
      return;
    }

    const d = dragRef.current;
    if (d.kind === 'orbit' || d.kind === 'clean-orbit' || d.kind === 'pan') {
      sceneRef.current?.setCameraDragging(false);
    }
    const world = flushPendingPointer(e);

    if (d.kind === 'clean-orbit') {
      if (!d.moved) {
        exitCleanView();
      } else {
        sceneRef.current?.rig.snapAngles();
      }
    } else if (d.kind === 'orbit') {
      if (!d.moved) {
        handleCancelAction();
      } else {
        sceneRef.current?.rig.snapAngles();
      }
    } else if (d.kind === 'pan' && !d.moved && e.button === 1 && world && !stateRef.current.cleanView) {
      const session = beltSessionRef.current;
      if (session) {
        if (session.mode === 'plan') {
          const cell: [number, number] = [Math.floor(world.x), Math.floor(world.y)];
          const prevWp = session.waypoints[session.waypoints.length - 1];
          if (!prevWp || prevWp.cell[0] !== cell[0] || prevWp.cell[1] !== cell[1]) {
            if (prevWp) prevWp.flipCorner = session.flipCorner;
            session.waypoints.push({ cell, flipCorner: session.flipCorner });
            session.endRotation = null;
            session.lastCursorCell = cell;
            refreshBeltSessionPreview(cell);
          }
        }
      } else {
        pipetteAtWorld(world);
      }
    } else if (d.kind === 'shift-place-or-box' && !d.moved && world) {
      // Short Shift+Click while holding a module or machine -> perform force-replace placement!
      const { doc: curDoc, focusFloor: fl, activeTool: tool } = stateRef.current;
      if (tool.kind === 'place-module') {
        const unitM = getFrameGridSpec(curDoc.category).unitM;
        const gx = Math.floor(world.x / unitM);
        const gy = Math.floor(world.y / unitM);
        const res = placeModuleCmd(curDoc, {
          type: tool.moduleType,
          gx,
          gy,
          floor: fl,
          rotation: tool.rotation,
          ...(tool.label ? { label: tool.label } : {}),
        });
        if (res.changed) commitDoc(res.doc);
        else if (res.message) showToast(res.message, 'warn');
      } else if (tool.kind === 'place-building') {
        placeBuildingAtWorld(curDoc, fl, tool, world, true);
      }
    } else if (d.kind === 'box-demolish') {
      const targetSel = d.liveSelection;
      sceneRef.current?.setLiveBoxSelect(null);
      updateBoxBadge(false);
      if (d.moved && targetSel && (targetSel.moduleIds.length > 0 || targetSel.buildingIds.length > 0)) {
        requestDeleteSelection(targetSel);
      } else if (world) {
        const { doc: curDoc, viewMode: vm, focusFloor: fl } = stateRef.current;
        if (vm === 'building') {
          const b = findBuildingAtCell(curDoc, Math.floor(world.x), Math.floor(world.y), fl);
          if (b) {
            const res = deleteSelectionCmd(curDoc, { moduleIds: [], buildingIds: [b.id] });
            if (res.changed) commitDoc(res.doc);
          }
        } else {
          const m = findModuleAtWorldPoint(curDoc, world.x, world.y, fl);
          if (m) requestDeleteSelection({ moduleIds: [m.id], buildingIds: [] });
        }
      }
    } else if (d.kind === 'box-select') {
      const { doc: curDoc, viewMode: vm, focusFloor: fl, selection: prevSel, otherLayerMode: olm, selectionLayerMode: slm, activeTool: curTool } =
        stateRef.current;
      sceneRef.current?.setLiveBoxSelect(null);
      updateBoxBadge(false);
      if (d.moved && d.startWorld && world) {
        const finalSel =
          d.liveSelection ??
          boxSelectEntities(
            curDoc,
            {
              minX: Math.min(d.startWorld.x, world.x),
              minY: Math.min(d.startWorld.y, world.y),
              maxX: Math.max(d.startWorld.x, world.x),
              maxY: Math.max(d.startWorld.y, world.y),
            },
            {
              viewMode: vm,
              focusFloor: fl,
              otherLayerMode: olm,
              layerMode: slm,
              buildingFilter: vm === 'building' ? stateRef.current.boxSelectFilter : 'all',
            }
          );
        setSelection(finalSel);
        if (curTool.kind !== 'select' && (finalSel.moduleIds.length > 0 || finalSel.buildingIds.length > 0)) {
          setActiveTool({ kind: 'select' });
        }
      } else if (world) {
        const cellX = Math.floor(world.x);
        const cellY = Math.floor(world.y);
        const clickedBld = findBuildingAtCell(curDoc, cellX, cellY, fl);

        // Canvas -> Panel click tracking: clicking any yellow/red marker tracks & scrolls to it in Blueprint Check!
        const curSim = stateRef.current.simReport;
        if (curSim) {
          const faultHits = curSim.faults.filter(
            (i) =>
              i.floor === fl &&
              ((i.x === cellX && i.y === cellY) || (clickedBld !== null && i.buildingId === clickedBld.id))
          );
          const ioHits = stateRef.current.showIoSpots
            ? curSim.ioSpots.filter(
                (s) =>
                  s.floor === fl &&
                  ((s.x === cellX && s.y === cellY) || (clickedBld !== null && s.buildingId === clickedBld.id))
              )
            : [];
          const hits = [
            ...faultHits.map((f) => ({ id: f.id, message: f.message, kind: f.severity as 'error' | 'warn' })),
            ...ioHits.map((s) => ({ id: s.id, message: s.message, kind: 'info' as const })),
          ];
          if (hits.length > 0) {
            const curIdx = hits.findIndex((i) => i.id === stateRef.current.activeSimIssueId);
            const picked = hits[(curIdx + 1) % hits.length];
            setActiveSimIssueId(picked.id);
            showToast(picked.message, picked.kind);
          } else {
            setActiveSimIssueId(null);
          }
        }

        if (vm === 'building') {
          const b = clickedBld;
          if (b) {
            if (e.altKey) {
              setSelection({
                moduleIds: prevSel.moduleIds,
                buildingIds: prevSel.buildingIds.filter((x) => x !== b.id),
              });
            } else if (e.shiftKey) {
              const exists = prevSel.buildingIds.includes(b.id);
              setSelection({
                moduleIds: prevSel.moduleIds,
                buildingIds: exists ? prevSel.buildingIds.filter((x) => x !== b.id) : [...prevSel.buildingIds, b.id],
              });
            } else {
              setSelection({ moduleIds: [], buildingIds: [b.id] });
            }
          } else if (!e.shiftKey && !e.altKey) {
            setSelection(EMPTY_SELECTION);
          }
        } else {
          const m = findModuleAtWorldPoint(curDoc, world.x, world.y, fl);
          if (m) {
            if (e.altKey) {
              setSelection({
                moduleIds: prevSel.moduleIds.filter((x) => x !== m.id),
                buildingIds: prevSel.buildingIds,
              });
            } else if (e.shiftKey) {
              const exists = prevSel.moduleIds.includes(m.id);
              setSelection({
                moduleIds: exists ? prevSel.moduleIds.filter((x) => x !== m.id) : [...prevSel.moduleIds, m.id],
                buildingIds: prevSel.buildingIds,
              });
            } else {
              setSelection({ moduleIds: [m.id], buildingIds: [] });
            }
          } else if (!e.shiftKey && !e.altKey) {
            setSelection(EMPTY_SELECTION);
          }
        }
      }
    } else if (d.kind === 'demolish') {
      if (d.sweepModCount > 0 && d.sweepBldCount > 0) {
        showToast(`已拆除 ${d.sweepModCount} 个模块及内部 ${d.sweepBldCount} 台建筑（Ctrl+Z 撤销）`);
      } else if (d.sweepModCount > 0) {
        showToast(`已拆除 ${d.sweepModCount} 个模块（Ctrl+Z 撤销）`);
      } else if (d.sweepBldCount > 1) {
        showToast(`已扫拆 ${d.sweepBldCount} 台建筑（Ctrl+Z 撤销）`);
      }
    }

    dragRef.current.kind = 'none';
    dragRef.current.moved = false;
    dragRef.current.liveSelection = null;
    dragRef.current.sweepCommitted = false;
    dragRef.current.sweepModCount = 0;
    dragRef.current.sweepBldCount = 0;
    sceneRef.current?.setCameraDragging(false);
  };

  // Native non-passive wheel handler so Shift+Wheel steps floors cleanly without triggering browser scroll!
  const wheelFloorAccumRef = useRef(0);
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const onWheelNative = (e: WheelEvent) => {
      e.preventDefault();
      if (e.shiftKey) {
        const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
        if (delta === 0) return;
        wheelFloorAccumRef.current += delta;
        const threshold = e.deltaMode === 1 ? 1 : 40;
        if (Math.abs(wheelFloorAccumRef.current) >= threshold) {
          const step = wheelFloorAccumRef.current < 0 ? 1 : -1;
          wheelFloorAccumRef.current = 0;
          setFocusFloor((f) => clampFocusFloor(f + step));
        }
        return;
      }
      wheelFloorAccumRef.current = 0;
      const ctrl = sceneRef.current;
      if (!ctrl) return;
      const rect = viewportRectRef.current;
      if (!rect || rect.width <= 0 || rect.height <= 0) return;
      const ndcX = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      const ndcY = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      const hit = ctrl.rig.intersectFocusPlane(ndcX, ndcY);
      ctrl.rig.zoomByWheel(e.deltaY, hit);
    };
    el.addEventListener('wheel', onWheelNative, { passive: false });
    return () => el.removeEventListener('wheel', onWheelNative);
  }, []);

  const handleDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (stateRef.current.cleanView || stateRef.current.activeTool.kind !== 'select') return;
    if (stateRef.current.doc.category === 'ship') return;
    const world = clientToWorld(e.clientX, e.clientY);
    if (!world) return;
    if (stateRef.current.viewMode === 'station') {
      const mod = findModuleAtWorldPoint(stateRef.current.doc, world.x, world.y, stateRef.current.focusFloor);
      if (mod) {
        const def = getModuleDef(mod.type);
        if (def?.hasFactoryFloor) {
          const [x0, y0, x1, y1] = getModuleBoundsM(mod, def);
          switchViewMode('building', [(x0 + x1) / 2, (y0 + y1) / 2]);
        }
      }
    }
  };

  const handleMountLocalFolder = async () => {
    try {
      const fsDrv = await FileSystemFolderDriver.pickDirectory();
      setDriver(fsDrv);
      showToast(`已挂载本地文件夹：${fsDrv.rootLabel}`);
    } catch (err) {
      if ((err as { name?: string })?.name !== 'AbortError') {
        showToast(`挂载失败：${err instanceof Error ? err.message : String(err)}`, 'error');
      }
    }
  };

  const handleStampFromLibrary = async (file: LibraryFileEntry) => {
    try {
      const { doc: loaded } = await driver.readBlueprint(file.path);
      const curCat = stateRef.current.doc.category ?? 'station';
      const targetCat = loaded.category ?? 'station';
      if (curCat !== targetCat) {
        showToast(
          targetCat === 'ship'
            ? t('飞船蓝图不可盖章到空间站画布，请双击「打开」', 'Cannot stamp a ship onto a station; double-click to Open')
            : t('空间站蓝图不可盖章到飞船画布，请双击「打开」', 'Cannot stamp a station onto a ship; double-click to Open'),
          'warn'
        );
        return;
      }
      setStampingLibPath(file.path);
      setActiveTool({
        kind: 'stamp-blueprint',
        blueprint: loaded,
        name: loaded.name || file.name,
        rotation: 0,
        floorOffset: 0,
      });
    } catch (err) {
      showToast(`读取蓝图失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const handleOpenFromLibrary = async (file: LibraryFileEntry) => {
    if (dirty && !window.confirm('当前画布有未保存更改，确定打开新蓝图覆盖当前工作区吗？')) return;
    try {
      const { doc: loaded, warnings } = await driver.readBlueprint(file.path);
      setHistory(createHistory(loaded));
      setActiveSourcePath(file.path);
      setDirty(false);
      setSelection(EMPTY_SELECTION);
      setActiveTool({ kind: 'select' });
      setStampingLibPath(null);
      setOtherLayerMode(DEFAULT_OTHER_LAYER_MODE);
      if (loaded.category === 'ship') {
        setViewMode('station');
        setSimOpen(false);
        setActiveSimIssueId(null);
        sceneRef.current?.rig.setViewMode('station', false);
        sceneRef.current?.rig.setYaw(Math.PI, true);
      } else {
        sceneRef.current?.rig.setYaw(0, true);
      }
      if (warnings.length > 0) {
        showToast(`已打开（提示：${warnings[0]}）`, 'warn');
      }
      window.setTimeout(() => fitAllStation(), 60);
    } catch (err) {
      showToast(`打开失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const handleExportFromLibrary = async (file: LibraryFileEntry) => {
    try {
      const { doc: loaded } = await driver.readBlueprint(file.path);
      const blob = new Blob([serializeBlueprint(loaded)], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = sanitizeFileName(loaded.name || file.name);
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      showToast(`导出失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const handleImportJsonFile = async (file: File) => {
    try {
      const lower = file.name.toLowerCase();
      if (lower.endsWith('.sav')) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const { doc: imported, report } = await importNativeSav(bytes);
        const baseName = sanitizeFileName(imported.name || file.name.replace(/\.sav$/i, ''));
        const targetPath = `导入蓝图/${baseName}`;
        await driver.writeBlueprint(targetPath, imported);
        await refreshLibrary();
        // Immediately open imported .sav station on canvas & frame its center
        setHistory(createHistory(imported));
        setActiveSourcePath(targetPath);
        setDirty(false);
        setSelection(EMPTY_SELECTION);
        setActiveTool({ kind: 'select' });
        const floors = imported.modules.map((m) => m.floor);
        const targetFloor = floors.length ? Math.min(...floors.filter((f) => f >= 0), floors[0]) : 0;
        setFocusFloor(targetFloor);
        if (imported.modules.length > 0) {
          let sumX = 0;
          let sumY = 0;
          let count = 0;
          for (const m of imported.modules) {
            const mDef = getModuleDef(m.type);
            if (mDef) {
              const [minX, minY, maxX, maxY] = getModuleBoundsM(m, mDef);
              sumX += (minX + maxX) * 0.5;
              sumY += (minY + maxY) * 0.5;
            } else {
              const unitM = getFrameGridSpec(imported.category).unitM;
              sumX += m.gx * unitM + unitM * 0.5;
              sumY += m.gy * unitM + unitM * 0.5;
            }
            count++;
          }
          sceneRef.current?.rig.focusPoint(sumX / count, sumY / count, 92);
        }
        showToast(
          `已导入原生 .sav「${imported.name}」（${report.module_count} 站体 · ${report.building_count} 建筑${report.warnings.length ? ` · ${report.warnings.length} 条提示` : ''}）`,
          report.warnings.length ? 'warn' : 'info'
        );
        return;
      }

      const text = await file.text();
      const decoded = deserializeBlueprint(text);
      if (!decoded.ok) {
        showToast(decoded.error, 'error');
        return;
      }
      const targetPath = `导入蓝图/${sanitizeFileName(decoded.doc.name || file.name)}`;
      await driver.writeBlueprint(targetPath, decoded.doc);
      await refreshLibrary();
      showToast(`已导入至 ${targetPath}${decoded.warnings.length ? `（${decoded.warnings[0]}）` : ''}`);
    } catch (err) {
      showToast(`导入失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const openGitHubConnectModal = () => {
    const existing = driver instanceof GitHubPrivateRepoDriver ? driver.config : loadSavedGitHubConfig();
    setGhModal({
      repoSlug: existing ? `${existing.owner}/${existing.repo}` : '',
      branch: existing?.branch || 'main',
      basePath: existing?.basePath || '',
      token: existing?.token || '',
      busy: false,
      error: null,
    });
  };

  const handleConnectGitHubRepo = async () => {
    if (!ghModal) return;
    const parts = ghModal.repoSlug
      .trim()
      .replace(/^https?:\/\/github\.com\//i, '')
      .replace(/\.git$/i, '')
      .split('/')
      .filter(Boolean);
    if (parts.length < 2) {
      setGhModal({ ...ghModal, error: '请填写 owner/repo 格式' });
      return;
    }
    if (!ghModal.token.trim()) {
      setGhModal({ ...ghModal, error: '请填写 Fine-grained PAT' });
      return;
    }
    setGhModal({ ...ghModal, busy: true, error: null });
    const cfg = {
      owner: parts[0],
      repo: parts[1],
      branch: ghModal.branch.trim() || 'main',
      basePath: ghModal.basePath.trim(),
      token: ghModal.token.trim(),
    };
    const nextDriver = new GitHubPrivateRepoDriver(cfg);
    try {
      const nodes = await nextDriver.listTree();
      saveGitHubConfig(cfg);
      setDriver(nextDriver);
      setLibraryTree(nodes);
      setGhModal(null);
      showToast(`已连接 GitHub 私有蓝图库：${cfg.owner}/${cfg.repo}`);
    } catch (err) {
      setGhModal({
        ...ghModal,
        busy: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleDisconnectGitHubRepo = async () => {
    clearSavedGitHubConfig();
    clearWorkspaceAutosave();
    clearLibraryExpandedFolders('github-private:');
    const fallback = new VirtualFolderDriver();
    const pubTemplate = DEFAULT_LIBRARY_PRESETS.find((p) => !p.isPrivate);
    const resetDoc = pubTemplate ? pubTemplate.doc : createStarterBlueprint();
    setDriver(fallback);
    setHistory(createHistory(resetDoc));
    setActiveSourcePath(pubTemplate ? pubTemplate.path : null);
    setDirty(false);
    setSelection(EMPTY_SELECTION);
    setActiveTool({ kind: 'select' });
    setStampingLibPath(null);
    setGhModal(null);
    await refreshLibrary(fallback);
    showToast('已断开私有云库并清除本地 Token 与画布缓存，已切回公开起步模板');
  };

  const handleExportNativeSav = async (mode: 'station' | 'preset' = 'station', targetDoc: BlueprintDocument = doc) => {
    try {
      const { bytes, report } = await exportNativeSav(targetDoc, mode);
      const blob = new Blob([bytes as BlobPart], { type: 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const baseName = sanitizeFileName(targetDoc.name || 'station').replace(/\.json$/i, '');
      const suffix = mode === 'preset' ? '.preset.sav' : '.sav';
      a.download = `${baseName}${suffix}`;
      a.click();
      URL.revokeObjectURL(url);
      showToast(
        mode === 'preset'
          ? `已导出 Mod 局部预设 ${baseName}${suffix}（${report.module_count} 站体 · ${report.native_machine_count} 机器）`
          : `已导出游戏原生 ${baseName}.sav（${report.module_count} 站体 · ${report.native_machine_count} 机器 · ${report.connector_count} 连接口${report.warnings.length ? ` · ${report.warnings.length} 条提示` : ''}）`,
        report.warnings.length ? 'warn' : 'info'
      );
    } catch (err) {
      showToast(`导出原生 .sav 失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const handleExportCanonicalJson = () => {
    const blob = new Blob([serializeBlueprint(doc)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = sanitizeFileName(doc.name || 'blueprint');
    a.click();
    URL.revokeObjectURL(url);
    showToast(`已导出规范蓝图 ${a.download}`);
  };

  const handleExportSavFromLibrary = async (file: LibraryFileEntry) => {
    try {
      const { doc: libDoc } = await driver.readBlueprint(file.path);
      await handleExportNativeSav('station', libDoc);
    } catch (err) {
      showToast(`导出 .sav 失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const handleCreateFolder = async (parentFolder: string) => {
    const name = window.prompt('输入新文件夹名称：', '新建分类');
    if (!name || !name.trim()) return;
    const rel = parentFolder ? `${parentFolder}/${name.trim()}` : name.trim();
    try {
      await driver.createFolder(rel);
      await refreshLibrary();
      showToast(`已创建文件夹：${rel}`);
    } catch (err) {
      showToast(`创建失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const handleDeleteLibEntry = async (relPath: string, isFolder: boolean) => {
    const ok = window.confirm(
      isFolder ? `确定删除文件夹「${relPath}」及其中的全部蓝图吗？` : `确定删除蓝图文件「${relPath}」吗？`
    );
    if (!ok) return;
    try {
      await driver.deleteEntry(relPath);
      if (activeSourcePath === relPath) setActiveSourcePath(null);
      await refreshLibrary();
      showToast(`已删除 ${relPath}`);
    } catch (err) {
      showToast(`删除失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const handleMoveLibFile = async (fromPath: string, targetFolder: string) => {
    const fileName = fromPath.split('/').pop()!;
    const toPath = targetFolder ? `${targetFolder}/${fileName}` : fileName;
    if (normalizeRelPath(fromPath) === normalizeRelPath(toPath)) return;
    try {
      await driver.moveEntry(fromPath, toPath);
      if (activeSourcePath === fromPath) setActiveSourcePath(toPath);
      await refreshLibrary();
      showToast(`已移动至 ${toPath}`);
    } catch (err) {
      showToast(`移动失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const handleNewBlueprint = (category: BlueprintCategory = 'station') => {
    const label = category === 'ship' ? '飞船' : '空间站';
    if (dirty && !window.confirm(`当前画布有未保存更改，确定新建空白${label}吗？`)) return;
    const fresh = createEmptyBlueprint(category === 'ship' ? '新建飞船' : '新建空间站', category);
    setHistory(createHistory(fresh));
    setActiveSourcePath(null);
    setDirty(false);
    setSelection(EMPTY_SELECTION);
    setFocusFloor(0);
    setSimOpen(false);
    setActiveSimIssueId(null);
    setViewMode('station');
    setOtherLayerMode(DEFAULT_OTHER_LAYER_MODE);
    if (category === 'ship') {
      setActiveTool({ kind: 'place-module', moduleType: 'BPO_Cockpit_01', rotation: 0 });
      sceneRef.current?.rig.setViewMode('station', false);
      sceneRef.current?.rig.setYaw(Math.PI, true);
      sceneRef.current?.rig.focusPoint(4, 4, 42);
    } else {
      setActiveTool({ kind: 'place-module', moduleType: 'BPO_Station_02A', rotation: 0 });
      sceneRef.current?.rig.setViewMode('station', true);
      sceneRef.current?.rig.setYaw(0, true);
      sceneRef.current?.rig.focusPoint(16, 16, 76);
    }
  };

  const isShip = doc.category === 'ship';
  const shipStats = useMemo(() => (isShip ? computeShipStats(doc) : null), [isShip, doc]);
  const folderOptions = useMemo(() => collectFolderPaths(libraryTree), [libraryTree]);
  const hasRightPanel = !isShip && (simOpen || selection.moduleIds.length > 0 || selection.buildingIds.length > 0);
  const saveTargetLabel =
    driver.mode === 'github-private'
      ? t('写入私有云库', 'Save to Cloud')
      : driver.mode === 'fs-local'
        ? t('写入本地目录', 'Save Locally')
        : t('写入内置库', 'Save Built-in');

  const toolBannerSpec = useMemo((): {
    mode: string;
    badge?: string;
    tone: 'default' | 'accent' | 'danger';
    hints: KeyHintItem[];
  } | null => {
    if (activeTool.kind === 'select') return null;

    if (activeTool.kind === 'demolish') {
      return {
        mode: t('拆除', 'Erase'),
        tone: 'danger',
        hints: [
          { keys: t('左键', 'LMB'), label: t('点/扫', 'Sweep') },
          { keys: t('Shift+拖', 'Shift+Drag'), label: t('框拆', 'Box') },
          { keys: 'Esc', label: t('退出', 'Exit') },
        ],
      };
    }

    if (activeTool.kind === 'place-module') {
      const def = getModuleDef(activeTool.moduleType);
      const docCat = doc.category ?? 'station';
      const grp = findGroupForEntity('station', activeTool.moduleType, docCat);
      const sym = isModuleRotationSymmetric(activeTool.moduleType);
      const canRot = !sym && (!isShip || shipFreeRotate || def?.canRotate !== false);
      const mirrorPairId =
        def?.mirrorId ??
        (activeTool.moduleType === 'BPO_StationArmour_01'
          ? 'BPO_StationArmour_01B'
          : activeTool.moduleType === 'BPO_StationArmour_01B'
            ? 'BPO_StationArmour_01'
            : undefined);
      const showMirror = !isShip || Boolean(mirrorPairId);
      const mirrorLabel = mirrorPairId
        ? activeTool.moduleType.endsWith('R') && mirrorPairId.endsWith('L')
          ? t('右舷', 'Stbd')
          : activeTool.moduleType.endsWith('L') && mirrorPairId.endsWith('R')
            ? t('左舷', 'Port')
            : /(_B|01B|02B)$/.test(activeTool.moduleType)
              ? t('底挂', 'Bottom')
              : /(_B|01B|02B)$/.test(mirrorPairId)
                ? t('顶挂', 'Top')
                : t('镜像', 'Mirror')
        : t('镜像', 'Mirror');
      return {
        mode: getShortLabel(activeTool.moduleType, isEn ? def?.nameEn : def?.nameZh, lang),
        badge: activeTool.label || undefined,
        tone: 'accent',
        hints: [
          ...(sym
            ? []
            : canRot
              ? [{ keys: 'R', label: t('旋转', 'Rotate') }]
              : [{ keys: 'R', label: t('原版锁向', 'Locked') }]),
          ...(showMirror ? [{ keys: 'F', label: mirrorLabel }] : []),
          { keys: 'Q/E', label: t('切层', 'Floor') },
          ...(grp && grp.members.length > 1 ? [{ keys: 'Tab', label: t('换型', 'Variant') }] : []),
        ],
      };
    }

    if (activeTool.kind === 'place-building') {
      if (beltSessionMode === 'plan') {
        return {
          mode: t('拉带', 'Route'),
          tone: 'accent',
          hints: [
            { keys: t('左键', 'LMB'), label: t('落位', 'Place') },
            { keys: t('中键', 'MMB'), label: t('锚点', 'Anchor') },
            { keys: 'F', label: t('换角', 'Corner') },
            { keys: 'R', label: t('转向', 'Turn') },
            { keys: 'T', label: t('地下', 'Tunnel'), active: beltHudFlags.tunnel },
            { keys: 'Alt', label: t('反向', 'Rev'), active: beltHudFlags.reverse },
            { keys: '⌫', label: t('退步', 'Undo') },
          ],
        };
      }
      if (beltSessionMode === 'stroke') {
        return {
          mode: t('手绘', 'Freehand'),
          tone: 'accent',
          hints: [
            { keys: t('左键', 'LMB'), label: t('落位', 'Place') },
            { keys: 'T', label: t('地下', 'Tunnel'), active: beltHudFlags.tunnel },
            { keys: 'R', label: t('转向', 'Turn') },
            { keys: 'Alt', label: t('反向', 'Rev'), active: beltHudFlags.reverse },
            { keys: '⌫', label: t('退格', 'Undo') },
          ],
        };
      }
      const def = getBuildableDef(activeTool.buildingType);
      const grp = findGroupForEntity('building', activeTool.buildingType);
      const name = getShortLabel(activeTool.buildingType, isEn ? def?.nameEn : def?.nameZh, lang);
      if (def?.kind === 'belt') {
        return {
          mode: name,
          tone: 'accent',
          hints: [
            { keys: t('左键', 'LMB'), label: t('拉带', 'Route') },
            { keys: t('Shift+左', 'Shift+LMB'), label: t('手绘', 'Free') },
            { keys: 'T', label: t('地下', 'Tunnel') },
            { keys: 'Tab', label: t('换型', 'Variant') },
          ],
        };
      }
      if (def?.kind === 'underground') {
        const isPlacingExit = Boolean(findActivePendingUndergroundEntry(doc, activeTool, focusFloor));
        const maxSpan = getUndergroundMaxSpan(def);
        return {
          mode: name,
          badge: isPlacingExit
            ? t(`放出口 OUT · ≤${maxSpan}格`, `Exit OUT · ≤${maxSpan}`)
            : t(`放入口 IN · ≤${maxSpan}格`, `Entry IN · ≤${maxSpan}`),
          tone: 'accent',
          hints: isPlacingExit
            ? [
                { keys: t('左键', 'LMB'), label: t('落出口配对', 'Place Exit') },
                { keys: 'R', label: t('转向', 'Rotate') },
                { keys: t('右键/Esc', 'RMB/Esc'), label: t('取消入口', 'Cancel') },
              ]
            : [
                { keys: t('左键', 'LMB'), label: t('放入口', 'Place Entry') },
                { keys: 'R', label: t('旋转', 'Rotate') },
                { keys: 'T', label: t('地面', 'Belt') },
                { keys: 'Tab', label: t('换型', 'Variant') },
              ],
        };
      }
      const recBadge = activeTool.recipeId
        ? getRecipeDef(activeTool.recipeId)
          ? getRecipeName(getRecipeDef(activeTool.recipeId)!, lang)
          : activeTool.recipeId
        : undefined;
      return {
        mode: name,
        badge: recBadge,
        tone: 'default',
        hints: [
          { keys: 'R', label: t('旋转', 'Rotate') },
          { keys: 'F', label: t('镜像', 'Mirror') },
          ...(grp && grp.members.length > 1 ? [{ keys: 'Tab', label: t('换型', 'Variant') }] : []),
        ],
      };
    }

    return {
      mode: activeTool.fromCut ? t('搬移', 'Move') : t('粘贴', 'Paste'),
      badge: activeTool.name,
      tone: 'accent',
      hints: [
        { keys: 'R', label: t('旋转', 'Rotate') },
        { keys: 'F', label: t('镜像', 'Mirror') },
        { keys: 'Q/E', label: t('切层', 'Floor') },
        ...(!activeTool.fromCut ? [{ keys: 'Shift', label: t('覆盖', 'Overwrite') }] : []),
      ],
    };
  }, [activeTool, beltHudFlags.reverse, beltHudFlags.tunnel, beltSessionMode, doc, focusFloor, isEn, isShip, lang, shipFreeRotate, t]);

  return (
    <div className={`cad-shell ${cleanView ? 'clean-view' : ''} ${isMobile ? 'mobile-mode' : ''}`} data-theme={theme}>
      <header className="cad-topbar" aria-hidden={cleanView || undefined}>
        {isMobile ? (
          <>
            <div className="topbar-group mobile-top-left">
              <button
                type="button"
                className="cad-btn"
                onClick={() => setLibraryModalOpen(true)}
                aria-label={t('蓝图库', 'Blueprint Library')}
              >
                {t('蓝图库', 'Library')}
              </button>
              {isShip ? (
                <button
                  type="button"
                  className="mobile-doc-pill"
                  onClick={() => openSaveDialog(false)}
                  aria-label={t('保存或重命名', 'Save or rename')}
                >
                  <span className={`doc-status-dot ${dirty ? 'dirty' : 'clean'}`} />
                  <span className="mobile-doc-name">{doc.name}</span>
                </button>
              ) : (
                <div className="segmented">
                  <button
                    type="button"
                    className={`seg-btn ${viewMode === 'station' ? 'active' : ''}`}
                    onClick={() => switchViewMode('station')}
                  >
                    {t('空间站', 'Station')}
                  </button>
                  <button
                    type="button"
                    className={`seg-btn ${viewMode === 'building' ? 'active' : ''}`}
                    onClick={() => switchViewMode('building')}
                  >
                    {t('建筑', 'Build')}
                  </button>
                </div>
              )}
            </div>

            <div className="topbar-group right-aligned mobile-top-right">
              {isShip ? (
                <>
                  <button
                    type="button"
                    className="cad-btn mobile-undo-btn"
                    disabled={history.past.length === 0}
                    onClick={() => setHistory((h) => undoHistory(h))}
                    aria-label={t('撤销', 'Undo')}
                  >
                    ↶
                  </button>
                  {shipStats && (
                    <button
                      type="button"
                      className={`cad-btn mobile-specs-btn ${mobileSpecsOpen ? 'accent' : ''}`}
                      onClick={() => setMobileSpecsOpen((v) => !v)}
                    >
                      <span
                        className={`mobile-specs-dot ${
                          shipStats.power.status === 'cruise-deficit' || shipStats.power.status === 'no-power'
                            ? 'err'
                            : shipStats.power.status === 'peak-warn'
                              ? 'warn'
                              : shipStats.power.status === 'surplus'
                                ? 'ok'
                                : 'idle'
                        }`}
                      />
                      <span>
                        {Math.round(shipStats.totalWeightT)}t · {Math.round(shipStats.maxSpeedMS)}m/s
                      </span>
                    </button>
                  )}
                </>
              ) : (
                <button
                  type="button"
                  className={`cad-btn ${simOpen ? (simReport?.passed ? 'sim-ok' : 'sim-err') : ''}`}
                  onClick={() => setSimOpen((v) => !v)}
                >
                  {simOpen
                    ? !simReport?.passed
                      ? t(`体检·${simReport?.errorCount ?? 0}错`, `Chk·${simReport?.errorCount ?? 0}`)
                      : (simReport?.warnCount ?? 0) > 0
                        ? t(`体检·${simReport?.warnCount ?? 0}警`, `Chk·${simReport?.warnCount ?? 0}`)
                        : t('体检·正', 'Chk·OK')
                    : t('体检', 'Check')}
                </button>
              )}

              <div className="interop-anchor" ref={prefsMenuRef}>
                <button
                  type="button"
                  className={`cad-btn ${prefsMenuOpen ? 'accent' : ''}`}
                  onClick={togglePrefsMenu}
                  aria-label={t('菜单与视角', 'Menu & View')}
                  aria-expanded={prefsMenuOpen}
                  aria-haspopup="menu"
                >
                  {t('更多 ▾', 'More ▾')}
                </button>
                {prefsMenuOpen && (
                  <div className="prefs-popover mobile-prefs-popover">
                    <div className="prefs-section">
                      <div className="prefs-title">{t('蓝图', 'Blueprint')}</div>
                      <div className="prefs-row">
                        {isShip && (
                          <button
                            type="button"
                            className="cad-btn accent"
                            onClick={() => {
                              setPrefsMenuOpen(false);
                              openSaveDialog(false);
                            }}
                          >
                            {t('保存', 'Save')}
                          </button>
                        )}
                        <button
                          type="button"
                          className="cad-btn"
                          onClick={() => {
                            setPrefsMenuOpen(false);
                            handleNewBlueprint('ship');
                          }}
                        >
                          {t('+ 飞船', '+ Ship')}
                        </button>
                        <button
                          type="button"
                          className="cad-btn"
                          onClick={() => mobileImportRef.current?.click()}
                        >
                          {t('导入', 'Import')}
                        </button>
                      </div>
                      <div className="prefs-row">
                        <button
                          type="button"
                          className="cad-btn"
                          onClick={() => {
                            setPrefsMenuOpen(false);
                            handleExportCanonicalJson();
                          }}
                        >
                          {t('导出 JSON', 'Export JSON')}
                        </button>
                        {!isShip && (
                          <button
                            type="button"
                            className="cad-btn"
                            onClick={() => {
                              setPrefsMenuOpen(false);
                              void handleExportNativeSav('station');
                            }}
                          >
                            {t('导出 .sav', 'Export .sav')}
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="prefs-section">
                      <div className="prefs-title">{t('视角', 'Camera')}</div>
                      <div className="prefs-row">
                        <button
                          type="button"
                          className={`cad-btn ${snapEnabled ? 'accent' : ''}`}
                          onClick={() => {
                            const next = !snapEnabled;
                            setSnapEnabled(next);
                            sceneRef.current?.rig.setSnapEnabled(next);
                          }}
                        >
                          {snapEnabled ? t('吸附 · 开', 'Snap · On') : t('自由', 'Free')}
                        </button>
                        <button
                          type="button"
                          className="cad-btn"
                          onClick={() => sceneRef.current?.rig.stepYawCardinal(1)}
                        >
                          ↻90°
                        </button>
                        <button
                          type="button"
                          className="cad-btn"
                          onClick={() => {
                            fitAllStation();
                            setPrefsMenuOpen(false);
                          }}
                        >
                          {t('适配', 'Fit')}
                        </button>
                      </div>
                      <div className="pitch-pills prefs-pitch">
                        {PITCH_SNAP_PRESETS.map((p) => (
                          <button
                            key={p.id}
                            type="button"
                            className="mini-pill"
                            onClick={() => sceneRef.current?.rig.setPitchPreset(p.rad)}
                          >
                            {isEn ? p.labelEn.split(' ')[0] : p.label.slice(0, 2)}
                          </button>
                        ))}
                      </div>
                      {isShip && (
                        <button
                          type="button"
                          className={`cad-btn prefs-full ${shipFreeRotate ? 'accent' : ''}`}
                          onClick={() => setShipFreeRotate((v) => !v)}
                        >
                          {shipFreeRotate
                            ? t('飞船自由旋转 · 开', 'Free Rotate · On')
                            : t('飞船自由旋转 · 关（原版）', 'Free Rotate · Off')}
                        </button>
                      )}
                    </div>

                    <div className="prefs-section">
                      <div className="prefs-title">{t('外观与语言', 'Appearance')}</div>
                      <div className="prefs-row">
                        <button
                          type="button"
                          className="cad-btn"
                          onClick={() => {
                            const next: CadThemeId = theme === 'platinum-gold' ? 'stealth-cad' : 'platinum-gold';
                            setTheme(next);
                            saveTheme(next);
                          }}
                        >
                          {isEn ? CAD_THEMES[theme].nameEn : CAD_THEMES[theme].nameZh}
                        </button>
                        <button type="button" className="cad-btn" onClick={toggleLang}>
                          {isEn ? '中文' : 'EN'}
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>

              <input
                ref={mobileImportRef}
                type="file"
                accept=".json,.sav,application/json"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) {
                    setPrefsMenuOpen(false);
                    void handleImportJsonFile(file);
                  }
                  e.target.value = '';
                }}
              />
            </div>
          </>
        ) : (
          <>
          <div className="topbar-group">
            <span className="brand-mark">MS · CAD</span>
            <div className="doc-title-wrap">
              <span
                className={`doc-status-dot ${dirty ? 'dirty' : 'clean'}`}
                title={dirty ? t('未保存', 'Unsaved') : activeSourcePath ? t('已保存', 'Saved') : t('草稿', 'Draft')}
              />
              <input
                id="doc-title"
                name="docTitle"
                type="text"
                className="doc-title-input"
                value={doc.name}
                onChange={(e) => {
                  const name = e.target.value;
                  setHistory((h) => ({ ...h, present: { ...h.present, name } }));
                  setDirty(true);
                }}
                aria-label={t('蓝图名称', 'Blueprint name')}
              />
            </div>
            <button type="button" className="cad-btn" onClick={() => openSaveDialog(false)} title="Ctrl+S">
              {t('保存', 'Save')}
            </button>
          </div>

          <div className="topbar-group topbar-center">
            {isShip ? (
              <span className="topbar-mode-pill" aria-label={t('飞船模式', 'Ship mode')}>
                {t('飞船设计', 'Ship Designer')}
              </span>
            ) : (
              <div className="segmented">
                <button
                  type="button"
                  className={`seg-btn ${viewMode === 'station' ? 'active' : ''}`}
                  onClick={() => switchViewMode('station')}
                  title={t('空间站视野 (` / Tab)', 'Station View (` / Tab)')}
                >
                  {t('空间站', 'Station')}
                </button>
                <button
                  type="button"
                  className={`seg-btn ${viewMode === 'building' ? 'active' : ''}`}
                  onClick={() => switchViewMode('building')}
                  title={t('建筑视野 (` / Tab)', 'Building View (` / Tab)')}
                >
                  {t('建筑', 'Building')}
                </button>
              </div>
            )}
          </div>

          <div className="topbar-group right-aligned">
            {!isShip && (
              <button
                type="button"
                className={`cad-btn ${simOpen ? (simReport?.passed ? 'sim-ok' : 'sim-err') : ''}`}
                onClick={() => setSimOpen((v) => !v)}
              >
                {simOpen
                  ? !simReport?.passed
                    ? t(`体检 · ${simReport?.errorCount ?? 0}错`, `Check · ${simReport?.errorCount ?? 0} Err`)
                    : (simReport?.warnCount ?? 0) > 0
                      ? t(`体检 · ${simReport?.warnCount ?? 0}警`, `Check · ${simReport?.warnCount ?? 0} Warn`)
                      : t('体检 · 正常', 'Check · OK')
                  : t('体检', 'Check')}
              </button>
            )}

            <GameInteropMenu
              docCategory={doc.category}
              onImportFile={(f) => void handleImportJsonFile(f)}
              onExportNativeSav={(mode) => void handleExportNativeSav(mode)}
              onExportCanonicalJson={handleExportCanonicalJson}
            />

            <div className="interop-anchor" ref={prefsMenuRef} {...prefsMenuContainerProps}>
              <button
                type="button"
                className={`cad-btn ${prefsMenuOpen ? 'accent' : ''}`}
                onClick={onPrefsTriggerClick}
                aria-label={t('视角与偏好', 'View & Preferences')}
                aria-expanded={prefsMenuOpen}
                aria-haspopup="menu"
              >
                {t('视角 ▾', 'View ▾')}
              </button>
              {prefsMenuOpen && (
                <div className="prefs-popover">
                  <div className="prefs-section">
                    <div className="prefs-title">{t('相机与吸附', 'Camera')}</div>
                    <div className="prefs-row">
                      <button
                        type="button"
                        className={`cad-btn ${snapEnabled ? 'accent' : ''}`}
                        onClick={() => {
                          const next = !snapEnabled;
                          setSnapEnabled(next);
                          sceneRef.current?.rig.setSnapEnabled(next);
                        }}
                      >
                        {snapEnabled ? t('吸附 · 开 (G)', 'Snap · On (G)') : t('自由 · 关 (G)', 'Free (G)')}
                      </button>
                      <button
                        type="button"
                        className="cad-btn"
                        onClick={() => sceneRef.current?.rig.stepYawCardinal(1)}
                        title={t('旋转 90°', 'Rotate 90°')}
                      >
                        ↻90°
                      </button>
                      <button
                        type="button"
                        className="cad-btn"
                        onClick={() => {
                          fitAllStation();
                          setPrefsMenuOpen(false);
                        }}
                        title="Space"
                      >
                        {t('适配', 'Fit')}
                      </button>
                    </div>
                    <div className="pitch-pills prefs-pitch">
                      {PITCH_SNAP_PRESETS.map((p) => (
                        <button
                          key={p.id}
                          type="button"
                          className="mini-pill"
                          onClick={() => sceneRef.current?.rig.setPitchPreset(p.rad)}
                          title={isEn ? p.labelEn : p.label}
                        >
                          {isEn ? p.labelEn.split(' ')[0] : p.label.slice(0, 2)}
                        </button>
                      ))}
                    </div>
                    <button
                      type="button"
                      className="cad-btn prefs-full"
                      onClick={enterCleanView}
                    >
                      {t('无 UI 预览 (H)', 'Clean View (H)')}
                    </button>
                  </div>

                  <div className="prefs-section">
                    <div className="prefs-title">{t('编辑与框选', 'Edit')}</div>
                    <div className="prefs-row">
                      <button
                        type="button"
                        className="cad-btn"
                        disabled={history.past.length === 0}
                        onClick={() => setHistory((h) => undoHistory(h))}
                      >
                        {t('撤销 (Ctrl+Z)', 'Undo')}
                      </button>
                      <button
                        type="button"
                        className="cad-btn"
                        disabled={history.future.length === 0}
                        onClick={() => setHistory((h) => redoHistory(h))}
                      >
                        {t('重做', 'Redo')}
                      </button>
                    </div>
                    <button
                      type="button"
                      className="cad-btn prefs-full"
                      onClick={() =>
                        setSelectionLayerMode((m) => (m === 'focus' ? 'visible' : m === 'visible' ? 'all' : 'focus'))
                      }
                    >
                      {t('框选层域 (B)：', 'Layer Scope (B): ')}
                      {selectionLayerMode === 'focus'
                        ? t('仅当前层', 'Focus')
                        : selectionLayerMode === 'visible'
                          ? t('可见层', 'Visible')
                          : t('全部', 'All')}
                    </button>
                    {isShip && (
                      <button
                        type="button"
                        className={`cad-btn prefs-full ${shipFreeRotate ? 'accent' : ''}`}
                        onClick={() => setShipFreeRotate((v) => !v)}
                      >
                        {shipFreeRotate
                          ? t('飞船自由旋转 · 开', 'Free Rotate · On')
                          : t('飞船自由旋转 · 关（原版）', 'Free Rotate · Off (Native)')}
                      </button>
                    )}
                  </div>

                  <div className="prefs-section">
                    <div className="prefs-title">{t('外观', 'Theme')}</div>
                    <button
                      type="button"
                      className="cad-btn prefs-full"
                      onClick={() => {
                        const next: CadThemeId = theme === 'platinum-gold' ? 'stealth-cad' : 'platinum-gold';
                        setTheme(next);
                        saveTheme(next);
                      }}
                    >
                      {isEn ? CAD_THEMES[theme].nameEn : CAD_THEMES[theme].nameZh}
                    </button>
                  </div>
                </div>
              )}
            </div>

            <button
              type="button"
              className="cad-btn"
              onClick={toggleLang}
              aria-label={t('切换为 English', 'Switch to 中文')}
            >
              {isEn ? '中' : 'EN'}
            </button>

            <button
              type="button"
              className={`cad-btn icon-pill ${helpOpen ? 'accent' : ''}`}
              onClick={() => setHelpOpen((o) => !o)}
              title={t('快捷键 (F1 / ?)', 'Shortcuts (F1 / ?)')}
            >
              ?
            </button>
          </div>
          </>
        )}
      </header>

      <div className="cad-main">
        {!isMobile && (
          <LibrarySidebar
            open={libraryOpen}
            onToggleOpen={() => setLibraryOpen((o) => !o)}
            onOpenModal={() => setLibraryModalOpen(true)}
            driverMode={driver.mode}
            rootLabel={driver.rootLabel}
            tree={libraryTree}
            expandedFolders={expandedFolders}
            onToggleFolderExpanded={toggleLibraryFolderExpanded}
            activeSourcePath={activeSourcePath}
            stampingPath={stampingLibPath}
            onNewBlueprint={handleNewBlueprint}
            onStampFromLibrary={handleStampFromLibrary}
            onOpenFromLibrary={handleOpenFromLibrary}
          />
        )}

        <div
          ref={viewportRef}
          className={`cad-viewport ${cleanView ? 'tool-clean' : `tool-${activeTool.kind}`}`}
          onContextMenu={(e) => e.preventDefault()}
          onDragOver={(e) => {
            if (!cleanView && e.dataTransfer.types.includes('Files')) {
              e.preventDefault();
            }
          }}
          onDrop={(e) => {
            if (cleanView) return;
            const dropped = e.dataTransfer.files?.[0];
            if (dropped && /\.(sav|json)$/i.test(dropped.name)) {
              e.preventDefault();
              void handleImportJsonFile(dropped);
            }
          }}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={(e) => {
            touchRef.current.pointers.delete(e.pointerId);
            if (touchRef.current.pointers.size === 0) {
              touchRef.current.moved = false;
              touchRef.current.hadMultiTouch = false;
              touchRef.current.pinchRotateActive = false;
            }
            pendingPointerRef.current = null;
            dragRef.current.kind = 'none';
            dragRef.current.moved = false;
            dragRef.current.liveSelection = null;
            sceneRef.current?.setCameraDragging(false);
            sceneRef.current?.setLiveBoxSelect(null);
            updateBoxBadge(false);
          }}
          onPointerLeave={() => {
            pendingPointerRef.current = null;
            processedPointerWorldRef.current = null;
            updateLiveCursor(null);
            hideHoverTip();
          }}
          onDoubleClick={isMobile ? undefined : handleDoubleClick}
        />

        <div className="cad-focal-vignette" aria-hidden="true" />
        <div ref={boxBadgeRef} className="cad-box-badge" style={{ display: 'none' }} />
        <div ref={hoverTipRef} className="cad-hover-tip" style={{ display: 'none' }} aria-hidden="true">
          <div ref={hoverTitleRef} className="cad-hover-tip-title" />
          <div ref={hoverSubRef} className="cad-hover-tip-sub" />
          <div ref={hoverNoteRef} className="cad-hover-tip-note" />
        </div>

        {isMobile && !isShip && (
          <div className="mobile-station-badge" aria-hidden={cleanView || undefined}>
            <span className="mobile-station-name">{doc.name}</span>
            <span className="mobile-ro-tag">{t('只读', 'RO')}</span>
          </div>
        )}

        {!isMobile && (
          <div className={`cad-hud-topright ${hasRightPanel ? 'shifted' : ''}`} aria-live="off" aria-hidden={cleanView || undefined}>
            <div className="hud-row primary">
              <span className="hud-coord" ref={hudCoordRef}>X --  Y --</span>
              <span className="hud-sep">·</span>
              <span className="hud-grid" ref={hudGridRef}>G(-,-)</span>
              <span className="hud-floor">{formatFloorTag(focusFloor)}</span>
            </div>
            <div className="hud-row secondary">
              <span>
                {isShip ? t('飞船', 'Ship') : viewMode === 'station' ? t('空间站', 'Station') : t('建筑', 'Building')}
              </span>
              <span ref={hudCamRef}>0°/64° · 76m</span>
              <span>{snapEnabled ? t('吸附', 'Snap') : t('自由', 'Free')}</span>
              <span>
                {isShip
                  ? isEn
                    ? `${doc.modules.length}M`
                    : `${doc.modules.length}模`
                  : isEn
                    ? `${doc.modules.length}M · ${doc.buildings.length}B`
                    : `${doc.modules.length}模 · ${doc.buildings.length}建`}
              </span>
              <LiveHudClock lastAutosaveAt={lastAutosaveAt} isEn={isEn} />
            </div>
          </div>
        )}

        {isMobile ? (
          <div className="mobile-right-stack" aria-hidden={cleanView || undefined}>
            <FloorStackRail
              doc={doc}
              focusFloor={focusFloor}
              otherLayerMode={otherLayerMode}
              shifted={false}
              onSelectFloor={setFocusFloor}
              onCycleOtherLayerMode={() => setOtherLayerMode(cycleOtherLayerMode)}
            />
            <div className="mobile-cam-rail" aria-label={t('触控视角', 'Touch camera')}>
              <button
                type="button"
                className={`mobile-cam-btn ${mobileCamMode === 'orbit' ? 'active' : ''}`}
                onClick={() => setMobileCamMode((m) => (m === 'pan' ? 'orbit' : 'pan'))}
                aria-label={mobileCamMode === 'orbit' ? t('切换为平移', 'Switch to pan') : t('切换为旋转视角', 'Switch to orbit')}
              >
                {mobileCamMode === 'orbit' ? t('旋', '3D') : t('移', '2D')}
              </button>
              <button
                type="button"
                className="mobile-cam-btn"
                onClick={fitAllStation}
                aria-label={t('居中适配', 'Fit view')}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="12" cy="12" r="5" />
                  <line x1="12" y1="2" x2="12" y2="6" />
                  <line x1="12" y1="18" x2="12" y2="22" />
                  <line x1="2" y1="12" x2="6" y2="12" />
                  <line x1="18" y1="12" x2="22" y2="12" />
                </svg>
              </button>
            </div>
          </div>
        ) : (
          <div className={`cad-right-stack ${hasRightPanel ? 'shifted' : ''}`} aria-hidden={cleanView || undefined}>
            <FloorStackRail
              doc={doc}
              focusFloor={focusFloor}
              otherLayerMode={otherLayerMode}
              shifted={false}
              onSelectFloor={setFocusFloor}
              onCycleOtherLayerMode={() => setOtherLayerMode(cycleOtherLayerMode)}
            />
            <div className="cad-cam-rail" aria-label={t('视角快捷操作', 'Camera actions')}>
              <button
                type="button"
                className="cad-cam-btn"
                onClick={(e) => {
                  if (e.shiftKey) focusSelection();
                  else fitAllStation();
                }}
                title={t('居中适配 (Space) · Shift 聚焦选中', 'Fit view (Space) · Shift focus selection')}
                aria-label={t('居中适配 (Space)', 'Fit view (Space)')}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="12" cy="12" r="5" />
                  <line x1="12" y1="2" x2="12" y2="6" />
                  <line x1="12" y1="18" x2="12" y2="22" />
                  <line x1="2" y1="12" x2="6" y2="12" />
                  <line x1="18" y1="12" x2="22" y2="12" />
                </svg>
              </button>
            </div>
          </div>
        )}

        {isShip && shipStats && (
          <ShipParamsHud
            stats={shipStats}
            mobile={isMobile}
            mobileOpen={mobileSpecsOpen}
            onMobileClose={() => setMobileSpecsOpen(false)}
          />
        )}

        {!isShip && !isMobile && (
          <InspectorPanel
            doc={doc}
            selection={selection}
            onUpdateBuilding={(ids, patch) => {
              const res = updateBuildingConfigCmd(doc, ids, patch);
              if (res.changed) commitDoc(res.doc);
            }}
            onUpdateModuleConfig={(id, patch) => {
              const res = updateModuleConfigCmd(doc, id, patch);
              if (res.changed) commitDoc(res.doc);
            }}
            onRefineSelection={(nextSel) => setSelection(nextSel)}
            onSelectSameInModule={(buildingId) => {
              const ids = selectSameMachinesInModule(doc, buildingId);
              setSelection({ moduleIds: [], buildingIds: ids });
            }}
            onCopySelection={() => copySelectionToGhost(false)}
            onCutSelection={() => copySelectionToGhost(true)}
            onSaveSelectionAsBlueprint={() => openSaveDialog(true)}
            onRotateSelection={() => {
              const res = rotateSelectionInPlaceCmd(doc, selection, 1);
              if (res.changed) commitDoc(res.doc);
            }}
            onMirrorSelection={(vertical) => applyMirrorAction(Boolean(vertical))}
            onDeleteSelection={() => requestDeleteSelection(selection)}
            onClearSelection={() => setSelection(EMPTY_SELECTION)}
          />
        )}

        {!isShip && (
          <SimulationPanel
            open={simOpen}
            report={simReport}
            activeIssueId={activeSimIssueId}
            showIoSpots={showIoSpots}
            onToggleShowIoSpots={() => setShowIoSpots((v) => !v)}
            onClose={() => {
              setSimOpen(false);
              setActiveSimIssueId(null);
            }}
            onFocusTarget={(target: CheckFocusTarget) => {
              setActiveSimIssueId(target.id);
              setFocusFloor(target.floor);
              if (isMobile) setSimOpen(false);
              if (target.moduleId && !target.buildingId) {
                switchViewMode('station', [target.x + 0.5, target.y + 0.5]);
                setSelection({ moduleIds: [target.moduleId], buildingIds: [] });
              } else {
                switchViewMode('building', [target.x + 0.5, target.y + 0.5]);
                if (target.buildingId) {
                  setSelection({ moduleIds: [], buildingIds: [target.buildingId] });
                }
              }
            }}
          />
        )}

        {isMobile ? (
          <div className="mobile-bottom-stack">
            {(!simOpen || isShip) && (
              <MobileInspectBar
                doc={doc}
                selection={selection}
                activeTool={activeTool}
                shipFreeRotate={shipFreeRotate}
                simReport={simReport}
                onRotate={() => applyRotateAction(1)}
                onMirror={() => applyMirrorAction(false)}
                onDeleteSelection={() => {
                  requestDeleteSelection(selection);
                  setSelection(EMPTY_SELECTION);
                }}
                onClearSelection={() => setSelection(EMPTY_SELECTION)}
                onExitTool={() => setActiveTool({ kind: 'select' })}
              />
            )}
            {isShip && (
              <PaletteDock
                viewMode={viewMode}
                docCategory={doc.category}
                shipFreeRotate={shipFreeRotate}
                mobile
                activeTool={activeTool}
                lastGroupMember={lastGroupMember}
                lastMirrorVariant={lastMirrorVariant}
                lastEntityRotation={lastEntityRotation}
                onSelectEntity={(id) => {
                  setSelection(EMPTY_SELECTION);
                  selectEntityTool(id);
                }}
                onSelectTool={(tTool) => {
                  setActiveTool(tTool);
                  setStampingLibPath(null);
                  setSelection(EMPTY_SELECTION);
                }}
              />
            )}
          </div>
        ) : (
          <>
            {toolBannerSpec ? (
              <ToolActionBar
                mode={toolBannerSpec.mode}
                badge={toolBannerSpec.badge}
                tone={toolBannerSpec.tone}
                hints={toolBannerSpec.hints}
              />
            ) : (
              !isShip &&
              viewMode === 'building' &&
              activeTool.kind === 'select' && (
                <div className="cad-select-filter-bar" role="group" aria-label={t('框选过滤', 'Box select filter')}>
                  {(
                    [
                      ['all', t('全部', 'All')],
                      ['machines', t('仅机器', 'Machines')],
                      ['logistics', t('仅物流', 'Logistics')],
                    ] as const
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      className={`cad-sf-pill ${boxSelectFilter === val ? 'active' : ''}`}
                      onClick={() => setBoxSelectFilter(val)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              )
            )}

            <PaletteDock
              viewMode={viewMode}
              docCategory={doc.category}
              shipFreeRotate={shipFreeRotate}
              activeTool={activeTool}
              lastGroupMember={lastGroupMember}
              lastMirrorVariant={lastMirrorVariant}
              lastEntityRotation={lastEntityRotation}
              onSelectEntity={(id) => selectEntityTool(id)}
              onSelectTool={(tTool) => {
                discardPendingUndergroundEntry();
                setActiveTool(tTool);
                setStampingLibPath(null);
              }}
            />
          </>
        )}
      </div>

      <BlueprintLibraryModal
        open={libraryModalOpen}
        mobile={isMobile}
        onClose={() => setLibraryModalOpen(false)}
        driver={driver}
        fsSupported={FileSystemFolderDriver.isSupported()}
        tree={libraryTree}
        expandedFolders={expandedFolders}
        onToggleFolderExpanded={toggleLibraryFolderExpanded}
        refreshing={libraryRefreshing}
        theme={theme}
        activeSourcePath={activeSourcePath}
        stampingPath={stampingLibPath}
        onMountLocalFolder={handleMountLocalFolder}
        onOpenGitHubConnect={openGitHubConnectModal}
        onRefresh={() => void refreshLibrary(undefined, true)}
        onNewBlueprint={handleNewBlueprint}
        onCreateFolder={handleCreateFolder}
        onImportJsonFile={handleImportJsonFile}
        onStampFromLibrary={handleStampFromLibrary}
        onOpenFromLibrary={handleOpenFromLibrary}
        onExportFromLibrary={handleExportFromLibrary}
        onExportSavFromLibrary={(f) => void handleExportSavFromLibrary(f)}
        onDeleteEntry={handleDeleteLibEntry}
        onMoveFile={handleMoveLibFile}
      />

      <HelpDrawer open={helpOpen} onClose={() => setHelpOpen(false)} />

      {ghModal && (
        <div className="cad-modal-overlay" onClick={() => !ghModal.busy && setGhModal(null)}>
          <div className="cad-modal" onClick={(e) => e.stopPropagation()}>
            <div className="panel-header">
              <div className="panel-title-wrap">
                <span className="panel-tag">CLOUD</span>
                <span className="panel-title">{t('GitHub 私有蓝图库', 'GitHub Private Repo')}</span>
              </div>
              <button type="button" className="icon-btn" onClick={() => !ghModal.busy && setGhModal(null)}>×</button>
            </div>
            <div className="modal-body">
              <label className="field-label">
                <span>{t('仓库', 'Repository')}</span>
                <input
                  type="text"
                  className="cad-input"
                  placeholder="owner/repo"
                  value={ghModal.repoSlug}
                  onChange={(e) => setGhModal({ ...ghModal, repoSlug: e.target.value })}
                />
              </label>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.4fr', gap: 8 }}>
                <label className="field-label">
                  <span>{t('分支', 'Branch')}</span>
                  <input
                    type="text"
                    className="cad-input"
                    value={ghModal.branch}
                    onChange={(e) => setGhModal({ ...ghModal, branch: e.target.value })}
                  />
                </label>
                <label className="field-label">
                  <span>{t('子目录', 'Subpath')}</span>
                  <input
                    type="text"
                    className="cad-input"
                    placeholder={t('留空为根目录', 'Empty for root')}
                    value={ghModal.basePath}
                    onChange={(e) => setGhModal({ ...ghModal, basePath: e.target.value })}
                  />
                </label>
              </div>
              <label className="field-label">
                <span>Fine-grained PAT</span>
                <input
                  type="password"
                  className="cad-input"
                  placeholder="github_pat_..."
                  value={ghModal.token}
                  onChange={(e) => setGhModal({ ...ghModal, token: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !ghModal.busy) void handleConnectGitHubRepo();
                  }}
                />
              </label>
              <div className="modal-sub">{t('Token 仅存本机浏览器，断开即清除', 'Stored locally in browser only; cleared on disconnect')}</div>
              {ghModal.error && (
                <div className="modal-sub" style={{ color: 'var(--line-disabled)' }}>
                  {ghModal.error}
                </div>
              )}
            </div>
            <div className="modal-footer">
              {(driver.mode === 'github-private' || loadSavedGitHubConfig()) && (
                <button
                  type="button"
                  className="cad-btn danger"
                  disabled={ghModal.busy}
                  onClick={() => void handleDisconnectGitHubRepo()}
                >
                  {t('断开并清除', 'Disconnect')}
                </button>
              )}
              <button type="button" className="cad-btn" disabled={ghModal.busy} onClick={() => setGhModal(null)}>
                {t('取消', 'Cancel')}
              </button>
              <button
                type="button"
                className="cad-btn accent"
                disabled={ghModal.busy}
                onClick={() => void handleConnectGitHubRepo()}
              >
                {ghModal.busy ? t('连接中...', 'Connecting...') : t('连接', 'Connect')}
              </button>
            </div>
          </div>
        </div>
      )}

      {saveDialog && (
        <div className="cad-modal-overlay" onClick={() => setSaveDialog(null)}>
          <div className="cad-modal" onClick={(e) => e.stopPropagation()}>
            <div className="panel-header">
              <div className="panel-title-wrap">
                <span className="panel-tag">SAVE</span>
                <span className="panel-title">
                  {saveDialog.mode === 'selection' ? t('保存选区蓝图', 'Save Selection') : t('保存蓝图', 'Save Blueprint')}
                </span>
              </div>
              <button type="button" className="icon-btn" onClick={() => setSaveDialog(null)}>×</button>
            </div>
            <div className="modal-body">
              <label className="field-label">
                <span>{t('目录', 'Folder')}</span>
                <select
                  className="cad-input"
                  value={saveDialog.folder}
                  onChange={(e) => setSaveDialog({ ...saveDialog, folder: e.target.value })}
                >
                  {folderOptions.map((f) => (
                    <option key={f || '__root'} value={f}>
                      {f ? `/${f}` : '/'}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field-label">
                <span>{t('名称', 'Name')}</span>
                <input
                  type="text"
                  className="cad-input"
                  autoFocus
                  value={saveDialog.name}
                  onChange={(e) => setSaveDialog({ ...saveDialog, name: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void executeSaveDialog();
                  }}
                />
              </label>
              <div className="modal-sub">
                {isEn
                  ? `${saveDialog.docToSave.modules.length}M · ${saveDialog.docToSave.buildings.length}B`
                  : `${saveDialog.docToSave.modules.length} 模 · ${saveDialog.docToSave.buildings.length} 建`}
              </div>
            </div>
            <div className="modal-footer">
              <button type="button" className="cad-btn" onClick={() => setSaveDialog(null)}>{t('取消', 'Cancel')}</button>
              <button type="button" className="cad-btn accent" onClick={() => void executeSaveDialog()}>
                {saveTargetLabel}
              </button>
            </div>
          </div>
        </div>
      )}

      {toast && (
        <div
          key={toast.id}
          className={`cad-toast ${toast.kind} ${cleanView ? 'clean-view' : ''}`}
          role="status"
          aria-live="polite"
        >
          {toast.text}
        </div>
      )}
    </div>
  );
};
