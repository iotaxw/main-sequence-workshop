import React, { useMemo, useState } from 'react';
import { formatBeltTopologySummary, getBeltNodeTopology } from '../core/belt-topology';
import {
  CATALOG_ITEMS,
  getBuildableDef,
  getBuildableName,
  getItemIconUrl,
  getItemName,
  getItemShortCode,
  getModuleDef,
  getModuleName,
  getRecipeDef,
  getRecipeName,
  getRecipesForCrafter,
  MINEABLE_CATALOG_ITEMS,
  REACHABLE_CATALOG_ITEMS,
} from '../core/catalog';
import { matchesBuildingSelectFilter, type ModuleConfigPatch } from '../core/commands';
import {
  findBuildingsInsideModule,
  getBuildingSizeCells,
  getBuildingSpatialIndex,
  getModuleSpatialIndex,
  getModuleWorldDockPorts,
  getToggleablePorts,
  isPortToggleable,
  rotateSide,
  rotateVec2,
} from '../core/geometry';
import { formatFloorTag, type Lang, useI18n } from '../core/i18n';
import type {
  BlueprintDocument,
  MachinePortDef,
  PlacedBuilding,
  PlacedModule,
  RecipeDef,
  SelectionState,
} from '../core/types';

export interface BuildingConfigPatch {
  recipeId?: string | null;
  label?: string | null;
  disabledPorts?: number[];
  undergroundMode?: 'in' | 'out';
  priorityIn?: number | null;
  priorityOut?: number | null;
  portFilters?: Record<number, string> | null;
  filterItems?: string[] | null;
}

interface InspectorPanelProps {
  doc: BlueprintDocument;
  selection: SelectionState;
  onUpdateBuilding: (ids: string[], patch: BuildingConfigPatch) => void;
  onUpdateModuleConfig: (id: string, patch: ModuleConfigPatch) => void;
  onRefineSelection: (next: SelectionState) => void;
  onSelectSameInModule: (buildingId: string) => void;
  onCopySelection: () => void;
  onCutSelection: () => void;
  onSaveSelectionAsBlueprint: () => void;
  onRotateSelection: () => void;
  onMirrorSelection: (vertical?: boolean) => void;
  onDeleteSelection: () => void;
  onClearSelection: () => void;
}

const SIDE_ZH: Record<'N' | 'E' | 'S' | 'W', string> = { N: '北', E: '东', S: '南', W: '西' };

function recipeDur(r: RecipeDef): number {
  return r.durationSeconds && r.durationSeconds > 0 ? r.durationSeconds : 1;
}

function itemQty(entry: { quantity?: number }): number {
  return entry.quantity ?? 1;
}

function fmtNum(v: number): string {
  if (Math.abs(v - Math.round(v)) < 0.015) return String(Math.round(v));
  if (v >= 100) return v.toFixed(0);
  if (v >= 10) return v.toFixed(1).replace(/\.0$/, '');
  return v.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
}

function fmtRate(perSec: number, unit: 'min' | 'sec'): string {
  const val = unit === 'min' ? perSec * 60 : perSec;
  return `${fmtNum(val)}/${unit === 'min' ? 'm' : 's'}`;
}

function fmtPowerMW(kw: number): string {
  const mw = kw / 1000;
  return `${fmtNum(mw)} MW`;
}

const ItemIcon: React.FC<{
  itemId: string;
  size?: number;
  className?: string;
  title?: string;
}> = ({ itemId, size = 20, className = '', title }) => {
  const url = getItemIconUrl(itemId);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  if (url && failedUrl !== url) {
    return (
      <img
        src={url}
        alt=""
        width={size}
        height={size}
        decoding="async"
        className={`item-icon-img ${className}`}
        title={title}
        onError={() => setFailedUrl(url)}
      />
    );
  }
  return (
    <span
      className={`item-icon-mono ${className}`}
      style={{ width: size, height: size, fontSize: Math.max(8, Math.round(size * 0.36)) }}
      title={title}
    >
      {getItemShortCode(itemId).slice(0, 3)}
    </span>
  );
};

const RecipeFormulaCard: React.FC<{
  recipe: RecipeDef;
  count?: number;
  unitPowerKW?: number;
  rateUnit: 'min' | 'sec';
  onToggleRateUnit: () => void;
  onClear?: () => void;
  lang: Lang;
}> = ({ recipe, count = 1, unitPowerKW, rateUnit, onToggleRateUnit, onClear, lang }) => {
  const dur = recipeDur(recipe);
  const mainOut = recipe.outputs[0];
  const totalOutPerSec = mainOut ? (itemQty(mainOut) / dur) * count : 0;
  const totalPowerKW = unitPowerKW ? unitPowerKW * count : 0;
  const mk3Belts = totalOutPerSec / 3.0;

  return (
    <div className="recipe-active-card">
      <div className="recipe-active-head">
        {mainOut && <ItemIcon itemId={mainOut.itemId} size={22} />}
        <span className="recipe-active-title">
          {count > 1 ? `${count}× ` : ''}
          {getRecipeName(recipe, lang)}
        </span>
        <span className="recipe-cycle-pill" title={lang === 'en' ? 'Cycle duration' : '单次执行时间'}>
          {fmtNum(dur)}s
        </span>
        {onClear && (
          <button
            type="button"
            className="lib-mini-btn"
            onClick={onClear}
            title={lang === 'en' ? 'Clear recipe' : '清除配方'}
          >
            ×
          </button>
        )}
      </div>

      <div className="recipe-formula-row">
        <div className="recipe-formula-side">
          {recipe.inputs.map((inp) => {
            const q = itemQty(inp);
            return (
              <span
                key={inp.itemId}
                className="recipe-io-chip"
                title={`${getItemName(inp.itemId, lang)} ×${q} · ${fmtRate((q / dur) * count, rateUnit)}`}
              >
                <ItemIcon itemId={inp.itemId} size={18} />
                <span className="recipe-io-qty">×{fmtNum(q)}</span>
              </span>
            );
          })}
        </div>
        <span className="recipe-formula-arrow" aria-hidden="true">→</span>
        <div className="recipe-formula-side">
          {recipe.outputs.map((out) => {
            const q = itemQty(out);
            return (
              <span
                key={out.itemId}
                className="recipe-io-chip out"
                title={`${getItemName(out.itemId, lang)} ×${q} · ${fmtRate((q / dur) * count, rateUnit)}`}
              >
                <ItemIcon itemId={out.itemId} size={18} />
                <span className="recipe-io-qty">×{fmtNum(q)}</span>
              </span>
            );
          })}
        </div>
      </div>

      <div className="recipe-rate-bar">
        <button
          type="button"
          className="recipe-rate-toggle"
          onClick={onToggleRateUnit}
          title={lang === 'en' ? 'Click to toggle /m and /s' : '点击切换 每分钟 / 每秒'}
        >
          {recipe.inputs.map((inp) => fmtRate((itemQty(inp) / dur) * count, rateUnit)).join(' + ')} →{' '}
          <strong>{recipe.outputs.map((out) => fmtRate((itemQty(out) / dur) * count, rateUnit)).join(' + ')}</strong>
        </button>
        <span className="recipe-rate-meta">
          {count > 1 && mainOut ? `≈${fmtNum(mk3Belts)} Mk.3` : ''}
          {totalPowerKW > 0 ? `${count > 1 && mainOut ? ' · ' : ''}${fmtPowerMW(totalPowerKW)}` : ''}
        </span>
      </div>
    </div>
  );
};

const RecipeIconGrid: React.FC<{
  recipes: RecipeDef[];
  selectedRecipeId: string | null;
  onSelect: (recipeId: string) => void;
  lang: Lang;
  query: string;
  onQueryChange: (q: string) => void;
}> = ({ recipes, selectedRecipeId, onSelect, lang, query, onQueryChange }) => {
  const [hovered, setHovered] = useState<RecipeDef | null>(null);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return recipes;
    return recipes.filter(
      (r) =>
        r.nameZh.toLowerCase().includes(q) ||
        getRecipeName(r, 'en').toLowerCase().includes(q) ||
        r.shortCode.toLowerCase().includes(q) ||
        r.outputs.some((o) => getItemName(o.itemId, lang).toLowerCase().includes(q))
    );
  }, [recipes, query, lang]);

  return (
    <div className="recipe-grid-wrap">
      {recipes.length > 6 && (
        <input
          id="recipe-filter"
          name="recipeFilter"
          type="text"
          className="cad-input compact"
          placeholder={lang === 'en' ? `Filter ${recipes.length} recipes...` : `筛选 ${recipes.length} 个配方...`}
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
        />
      )}
      <div className="recipe-icon-grid" onMouseLeave={() => setHovered(null)}>
        {filtered.map((r) => {
          const outId = r.outputs[0]?.itemId ?? r.id;
          const isSelected = selectedRecipeId === r.id;
          const isUnreachable = r.availability === 'unreachable-ea';
          const isAlt = /Alt\d*$/i.test(r.id);
          return (
            <button
              key={r.id}
              type="button"
              className={`recipe-icon-tile ${isSelected ? 'selected' : ''} ${isUnreachable ? 'unreachable' : ''}`}
              onClick={() => onSelect(r.id)}
              onMouseEnter={() => setHovered(r)}
              title={`${getRecipeName(r, lang)} (${fmtNum(recipeDur(r))}s)`}
              aria-label={getRecipeName(r, lang)}
            >
              <ItemIcon itemId={outId} size={26} />
              {isAlt && <span className="tile-alt-tag" aria-hidden="true">A</span>}
              {isUnreachable && <span className="tile-na-dot" aria-hidden="true" />}
            </button>
          );
        })}
      </div>
      {hovered && (
        <div className="recipe-hover-bar">
          <span className="recipe-hover-name">{getRecipeName(hovered, lang)}</span>
          <span className="recipe-hover-io">
            {hovered.inputs.map((i) => `${getItemName(i.itemId, lang)}×${fmtNum(itemQty(i))}`).join(' + ')} →{' '}
            {hovered.outputs.map((o) => `×${fmtNum(itemQty(o))}`).join('+')} · {fmtNum(recipeDur(hovered))}s
          </span>
        </div>
      )}
    </div>
  );
};

function getPortDisplayLabel(
  kind: string,
  port: MachinePortDef,
  rotation: 0 | 1 | 2 | 3,
  lang: Lang
): string {
  const worldSide = rotateSide(port.side, rotation);
  const sideLabel = lang === 'en' ? worldSide : SIDE_ZH[worldSide];
  if (kind === 'splitter') {
    const rel =
      lang === 'en'
        ? port.side === 'W'
          ? 'In'
          : port.side === 'E'
            ? 'Fwd'
            : port.side === 'N'
              ? 'L'
              : 'R'
        : port.side === 'W'
          ? '输入'
          : port.side === 'E'
            ? '直出'
            : port.side === 'N'
              ? '左出'
              : '右出';
    return `${rel}(${sideLabel})`;
  }
  if (kind === 'balancer') {
    const lane = lang === 'en' ? (port.hy < 0 ? 'L' : 'R') : port.hy < 0 ? '左道' : '右道';
    const role = lang === 'en' ? (port.role === 'in' ? 'In' : 'Out') : port.role === 'in' ? '入' : '出';
    return `${lane}${role}(${sideLabel})`;
  }
  return `#${port.index + 1}(${sideLabel})`;
}

const PortDiagram: React.FC<{
  building: PlacedBuilding;
  lang: Lang;
  onTogglePort?: (portIndex: number) => void;
}> = ({ building, lang, onTogglePort }) => {
  const def = getBuildableDef(building.type);
  if (!def || (!def.configurablePorts && def.kind !== 'balancer')) return null;

  const [w, d] = getBuildingSizeCells(def, building.rotation);
  const disabledSet = new Set(building.disabledPorts ?? []);
  const viewW = Math.max(w, d) + 2.4;
  const pad = viewW / 2;

  return (
    <div className="port-diagram-wrap">
      <svg viewBox={`${-pad} ${-pad} ${viewW} ${viewW}`} className="port-diagram-svg">
        <rect
          x={-w / 2}
          y={-d / 2}
          width={w}
          height={d}
          rx={0.22}
          fill="var(--bg-surface)"
          stroke="var(--border-mid)"
          strokeWidth={0.09}
        />
        <text x={0} y={0.22} textAnchor="middle" fill="var(--text-muted)" fontSize={0.56} fontFamily="monospace">
          {w}×{d}
        </text>

        {def.ports.map((port) => {
          const [rx, ry] = rotateVec2(port.hx * 0.5, port.hy * 0.5, building.rotation);
          const side = rotateSide(port.side, building.rotation);
          const canToggle = isPortToggleable(def, port) && Boolean(onTogglePort);
          const enabled = canToggle ? !disabledSet.has(port.index) : true;
          const isPriority = building.priorityIn === port.index || building.priorityOut === port.index;
          const filterItemId = building.portFilters?.[port.index];
          const isHoriz = side === 'N' || side === 'S';
          const along = Math.min(0.62, Math.max(0.36, viewW * 0.08));
          const thick = Math.min(0.22, Math.max(0.14, viewW * 0.03));
          const rw = isHoriz ? along : thick;
          const rh = isHoriz ? thick : along;
          const ox = side === 'E' ? -thick * 0.28 : side === 'W' ? thick * 0.28 : 0;
          const oy = side === 'N' ? thick * 0.28 : side === 'S' ? -thick * 0.28 : 0;
          const cx = rx + ox;
          const cy = ry + oy;
          const portLabel = getPortDisplayLabel(def.kind, port, building.rotation, lang);
          const strokeCol = !enabled
            ? 'var(--line-disabled)'
            : isPriority
              ? 'var(--line-warn)'
              : canToggle
                ? 'var(--line-active)'
                : 'var(--text-dim)';

          return (
            <g
              key={port.index}
              className={canToggle ? 'port-node' : 'port-node-fixed'}
              onClick={canToggle ? () => onTogglePort?.(port.index) : undefined}
              style={{ cursor: canToggle ? 'pointer' : 'default' }}
            >
              <title>
                {`${portLabel} · ${
                  canToggle
                    ? enabled
                      ? lang === 'en'
                        ? 'Active'
                        : '活跃'
                      : lang === 'en'
                        ? 'Disabled'
                        : '禁用'
                    : lang === 'en'
                      ? 'Fixed'
                      : '固定'
                }${isPriority ? (lang === 'en' ? ' · Priority' : ' · 优先') : ''}${
                  filterItemId ? ` · ${getItemName(filterItemId, lang)}` : ''
                }`}
              </title>
              <rect
                x={cx - rw / 2}
                y={cy - rh / 2}
                width={rw}
                height={rh}
                rx={0.04}
                fill="var(--bg-input)"
                stroke={strokeCol}
                strokeWidth={isPriority ? 0.12 : canToggle ? 0.095 : 0.075}
                strokeDasharray={!canToggle && !isPriority ? '0.12 0.08' : undefined}
              />
              {enabled ? (
                isHoriz ? (
                  <line x1={cx - rw * 0.3} y1={cy} x2={cx + rw * 0.3} y2={cy} stroke={strokeCol} strokeWidth={0.08} />
                ) : (
                  <line x1={cx} y1={cy - rh * 0.3} x2={cx} y2={cy + rh * 0.3} stroke={strokeCol} strokeWidth={0.08} />
                )
              ) : (
                <g stroke="var(--line-disabled)" strokeWidth={0.08}>
                  <line x1={cx - rw * 0.38} y1={cy - rh * 0.38} x2={cx + rw * 0.38} y2={cy + rh * 0.38} />
                  <line x1={cx + rw * 0.38} y1={cy - rh * 0.38} x2={cx - rw * 0.38} y2={cy + rh * 0.38} />
                </g>
              )}
              {filterItemId && enabled && (
                <circle cx={cx} cy={cy} r={Math.min(rw, rh) * 0.34} fill="var(--border-focus)" />
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
};

export const InspectorPanel: React.FC<InspectorPanelProps> = ({
  doc,
  selection,
  onUpdateBuilding,
  onUpdateModuleConfig,
  onRefineSelection,
  onSelectSameInModule,
  onCopySelection,
  onCutSelection,
  onSaveSelectionAsBlueprint,
  onRotateSelection,
  onMirrorSelection,
  onDeleteSelection,
  onClearSelection,
}) => {
  const { lang, isEn, t } = useI18n();
  const [recipeQuery, setRecipeQuery] = useState('');
  const [itemQuery, setItemQuery] = useState('');
  const [rateUnit, setRateUnit] = useState<'min' | 'sec'>('min');

  const toggleRateUnit = () => setRateUnit((u) => (u === 'min' ? 'sec' : 'min'));

  const selectedModules = useMemo(() => {
    const byId = getModuleSpatialIndex(doc.modules).moduleById;
    return selection.moduleIds.map((id) => byId.get(id)).filter((m): m is PlacedModule => Boolean(m));
  }, [doc.modules, selection.moduleIds]);
  const selectedBuildings = useMemo(() => {
    const byId = getBuildingSpatialIndex(doc.buildings).buildingById;
    return selection.buildingIds.map((id) => byId.get(id)).filter((b): b is PlacedBuilding => Boolean(b));
  }, [doc.buildings, selection.buildingIds]);

  const totalSelected = selectedModules.length + selectedBuildings.length;
  if (totalSelected === 0) return null;

  const singleBuilding: PlacedBuilding | null =
    selectedBuildings.length === 1 && selectedModules.length === 0 ? selectedBuildings[0] : null;
  const singleModule: PlacedModule | null =
    selectedModules.length === 1 && selectedBuildings.length === 0 ? selectedModules[0] : null;

  /* ==================== SINGLE BUILDING ==================== */
  if (singleBuilding) {
    const def = getBuildableDef(singleBuilding.type);
    const recipes = def ? getRecipesForCrafter(def.crafterId) : [];
    const currentRecipe = singleBuilding.recipeId ? getRecipeDef(singleBuilding.recipeId) : null;
    const disabledSet = new Set(singleBuilding.disabledPorts ?? []);
    const toggleablePorts = def ? getToggleablePorts(def) : [];
    const activeToggleCount = toggleablePorts.filter((p) => !disabledSet.has(p.index)).length;

    const inputPorts = def ? def.ports.filter((p) => p.role === 'in') : [];
    const outputPorts = def ? def.ports.filter((p) => p.role === 'out') : [];
    const isSplitterOrBalancer = def?.kind === 'splitter' || def?.kind === 'balancer';
    const isContainer = def?.kind === 'container';
    const isProductionMachine = def?.kind === 'crafter' || def?.kind === 'research' || def?.kind === 'reactor';

    const filterableItems = (() => {
      if (!isContainer) return [];
      const presentIds = new Set<string>(singleBuilding.filterItems ?? []);
      const base = CATALOG_ITEMS.filter((it) => it.availability !== 'unreachable-ea' || presentIds.has(it.id));
      const q = itemQuery.trim().toLowerCase();
      if (!q) return base;
      return base.filter(
        (it) =>
          it.nameZh.toLowerCase().includes(q) ||
          it.nameEn.toLowerCase().includes(q) ||
          it.id.toLowerCase().includes(q)
      );
    })();

    const handleTogglePort = (idx: number) => {
      if (!def) return;
      const pDef = def.ports.find((p) => p.index === idx);
      if (!pDef || !isPortToggleable(def, pDef)) return;
      const next = new Set(disabledSet);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      const patch: BuildingConfigPatch = { disabledPorts: Array.from(next) };
      if (next.has(idx)) {
        if (singleBuilding.priorityIn === idx) patch.priorityIn = null;
        if (singleBuilding.priorityOut === idx) patch.priorityOut = null;
      }
      onUpdateBuilding([singleBuilding.id], patch);
    };

    const handleSetPortFilter = (portIdx: number, itemId: string) => {
      const next: Record<number, string> = { ...(singleBuilding.portFilters ?? {}) };
      if (!itemId) delete next[portIdx];
      else next[portIdx] = itemId;
      onUpdateBuilding([singleBuilding.id], { portFilters: Object.keys(next).length > 0 ? next : null });
    };

    const handleToggleContainerFilter = (itemId: string) => {
      const cur = new Set(singleBuilding.filterItems ?? []);
      if (cur.has(itemId)) cur.delete(itemId);
      else cur.add(itemId);
      onUpdateBuilding([singleBuilding.id], { filterItems: Array.from(cur) });
    };

    return (
      <aside className="cad-sidebar right">
        <div className="panel-header">
          <div className="panel-title-wrap">
            <span className="panel-title">{def ? getBuildableName(def, lang) : singleBuilding.type}</span>
          </div>
          <div className="panel-header-right">
            {isProductionMachine && (
              <button
                type="button"
                className="lib-mini-btn"
                onClick={() => onSelectSameInModule(singleBuilding.id)}
                title={t('选中当前舱室内同类机器', 'Select matching machines in this module')}
              >
                {t('同舱同类', 'Same')}
              </button>
            )}
            <button type="button" className="icon-btn" onClick={onClearSelection} title={t('关闭 (Esc)', 'Close (Esc)')}>
              ×
            </button>
          </div>
        </div>

        <div className="inspector-body">
          <div className="inspector-meta-strip">
            <code>
              {def ? `${def.size[0]}×${def.size[1]}` : '?'} · {singleBuilding.rotation * 90}° ·{' '}
              {formatFloorTag(singleBuilding.floor)} ({singleBuilding.x},{singleBuilding.y})
            </code>
            {def?.powerGenKW ? (
              <span className="meta-power gen">+{fmtPowerMW(def.powerGenKW)}</span>
            ) : def?.powerKW ? (
              <span className="meta-power">{fmtPowerMW(def.powerKW)}</span>
            ) : null}
          </div>

          {def?.kind === 'belt' && (
            <div className="inspector-section">
              <div className="inspector-meta-strip">
                <code>{formatBeltTopologySummary(getBeltNodeTopology(doc, singleBuilding), lang)}</code>
              </div>
            </div>
          )}

          {def?.kind === 'underground' && (
            <div className="inspector-section">
              <div className="btn-row">
                <button
                  type="button"
                  className={`cad-btn ${singleBuilding.undergroundMode !== 'out' ? 'accent' : ''}`}
                  onClick={() => onUpdateBuilding([singleBuilding.id], { undergroundMode: 'in' })}
                >
                  {t('入口 (IN)', 'Entry (IN)')}
                </button>
                <button
                  type="button"
                  className={`cad-btn ${singleBuilding.undergroundMode === 'out' ? 'accent' : ''}`}
                  onClick={() => onUpdateBuilding([singleBuilding.id], { undergroundMode: 'out' })}
                >
                  {t('出口 (OUT)', 'Exit (OUT)')}
                </button>
              </div>
            </div>
          )}

          {isSplitterOrBalancer && def && (
            <div className="inspector-section">
              {def.kind === 'balancer' && inputPorts.length >= 2 && (
                <>
                  <div className="section-label">{t('输入优先', 'Input Priority')}</div>
                  <div className="btn-row compact">
                    <button
                      type="button"
                      className={`cad-btn ${singleBuilding.priorityIn === undefined ? 'accent' : ''}`}
                      onClick={() => onUpdateBuilding([singleBuilding.id], { priorityIn: null })}
                    >
                      {t('均衡', 'Even')}
                    </button>
                    {inputPorts.map((p) => (
                      <button
                        key={p.index}
                        type="button"
                        className={`cad-btn ${singleBuilding.priorityIn === p.index ? 'accent' : ''}`}
                        onClick={() =>
                          onUpdateBuilding([singleBuilding.id], {
                            priorityIn: singleBuilding.priorityIn === p.index ? null : p.index,
                          })
                        }
                      >
                        {getPortDisplayLabel(def.kind, p, singleBuilding.rotation, lang)}
                      </button>
                    ))}
                  </div>
                </>
              )}

              {outputPorts.length >= 2 && (
                <>
                  <div className="section-label">{t('输出优先', 'Output Priority')}</div>
                  <div className="btn-row compact">
                    <button
                      type="button"
                      className={`cad-btn ${singleBuilding.priorityOut === undefined ? 'accent' : ''}`}
                      onClick={() => onUpdateBuilding([singleBuilding.id], { priorityOut: null })}
                    >
                      {t('均分', 'Even')}
                    </button>
                    {outputPorts.map((p) => (
                      <button
                        key={p.index}
                        type="button"
                        className={`cad-btn ${singleBuilding.priorityOut === p.index ? 'accent' : ''}`}
                        onClick={() =>
                          onUpdateBuilding([singleBuilding.id], {
                            priorityOut: singleBuilding.priorityOut === p.index ? null : p.index,
                          })
                        }
                      >
                        {getPortDisplayLabel(def.kind, p, singleBuilding.rotation, lang)}
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
          )}

          {isSplitterOrBalancer && def && outputPorts.length > 0 && (
            <div className="inspector-section">
              <div className="section-head">
                <span className="section-label">{t('输出过滤', 'Output Filter')}</span>
                {singleBuilding.portFilters && Object.keys(singleBuilding.portFilters).length > 0 && (
                  <button
                    type="button"
                    className="lib-mini-btn"
                    onClick={() => onUpdateBuilding([singleBuilding.id], { portFilters: null })}
                  >
                    {t('清空', 'Clear')}
                  </button>
                )}
              </div>
              <div className="port-filter-list">
                {outputPorts.map((p) => {
                  const curVal = singleBuilding.portFilters?.[p.index] ?? '';
                  const opts =
                    curVal && !REACHABLE_CATALOG_ITEMS.some((i) => i.id === curVal)
                      ? CATALOG_ITEMS
                      : REACHABLE_CATALOG_ITEMS;
                  return (
                    <label key={p.index} className="port-filter-row">
                      <span className="port-filter-tag">
                        {getPortDisplayLabel(def.kind, p, singleBuilding.rotation, lang)}
                      </span>
                      <select
                        className="cad-input port-filter-select"
                        value={curVal}
                        onChange={(e) => handleSetPortFilter(p.index, e.target.value)}
                      >
                        <option value="">{t('不限', 'Any')}</option>
                        {opts.map((it) => (
                          <option key={it.id} value={it.id}>
                            {isEn ? it.nameEn : it.nameZh}
                          </option>
                        ))}
                      </select>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          {recipes.length > 0 && (
            <div className="inspector-section">
              {currentRecipe && (
                <RecipeFormulaCard
                  recipe={currentRecipe}
                  unitPowerKW={def?.powerKW}
                  rateUnit={rateUnit}
                  onToggleRateUnit={toggleRateUnit}
                  onClear={() => onUpdateBuilding([singleBuilding.id], { recipeId: null })}
                  lang={lang}
                />
              )}
              <RecipeIconGrid
                recipes={recipes}
                selectedRecipeId={singleBuilding.recipeId ?? null}
                onSelect={(rid) => onUpdateBuilding([singleBuilding.id], { recipeId: rid })}
                lang={lang}
                query={recipeQuery}
                onQueryChange={setRecipeQuery}
              />
            </div>
          )}

          {isContainer && (
            <div className="inspector-section">
              <div className="section-head">
                <span className="section-label">
                  {t(`过滤 (${singleBuilding.filterItems?.length ?? 0})`, `Filters (${singleBuilding.filterItems?.length ?? 0})`)}
                </span>
                {singleBuilding.filterItems && singleBuilding.filterItems.length > 0 && (
                  <button
                    type="button"
                    className="lib-mini-btn"
                    onClick={() => onUpdateBuilding([singleBuilding.id], { filterItems: null })}
                  >
                    {t('清空', 'Clear')}
                  </button>
                )}
              </div>
              {singleBuilding.filterItems && singleBuilding.filterItems.length > 0 && (
                <div className="filter-chip-row">
                  {singleBuilding.filterItems.map((itemId) => (
                    <button
                      key={itemId}
                      type="button"
                      className="filter-chip"
                      onClick={() => handleToggleContainerFilter(itemId)}
                    >
                      <ItemIcon itemId={itemId} size={14} />
                      {getItemName(itemId, lang)} ×
                    </button>
                  ))}
                </div>
              )}
              <input
                id="container-item-filter"
                name="containerItemFilter"
                type="text"
                className="cad-input compact"
                placeholder={t('筛选物品...', 'Filter items...')}
                value={itemQuery}
                onChange={(e) => setItemQuery(e.target.value)}
              />
              <div className="recipe-icon-grid">
                {filterableItems.slice(0, 40).map((it) => {
                  const active = singleBuilding.filterItems?.includes(it.id) ?? false;
                  return (
                    <button
                      key={it.id}
                      type="button"
                      className={`recipe-icon-tile ${active ? 'selected' : ''}`}
                      onClick={() => handleToggleContainerFilter(it.id)}
                      title={isEn ? it.nameEn : it.nameZh}
                    >
                      <ItemIcon itemId={it.id} size={26} />
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {def && toggleablePorts.length > 0 && (
            <div className="inspector-section">
              <div className="section-head">
                <span className="section-label">
                  {t('接口', 'Ports')} ({activeToggleCount}/{toggleablePorts.length})
                </span>
                <div className="btn-row compact">
                  <button
                    type="button"
                    className="lib-mini-btn"
                    onClick={() => onUpdateBuilding([singleBuilding.id], { disabledPorts: [] })}
                  >
                    {t('全开', 'All')}
                  </button>
                  <button
                    type="button"
                    className="lib-mini-btn"
                    onClick={() =>
                      onUpdateBuilding([singleBuilding.id], {
                        disabledPorts: toggleablePorts.map((p) => p.index),
                        priorityOut: null,
                      })
                    }
                  >
                    {t('全关', 'Off')}
                  </button>
                </div>
              </div>
              <PortDiagram building={singleBuilding} lang={lang} onTogglePort={handleTogglePort} />
            </div>
          )}

          {def?.kind === 'balancer' && (
            <div className="inspector-section">
              <PortDiagram building={singleBuilding} lang={lang} />
            </div>
          )}

          <div className="inspector-note-row">
            <input
              id="building-label"
              name="buildingLabel"
              type="text"
              className="cad-input compact"
              placeholder={def?.kind === 'sign' ? t('路牌文字...', 'Sign text...') : t('添加备注...', 'Add note...')}
              value={singleBuilding.label ?? ''}
              onChange={(e) => onUpdateBuilding([singleBuilding.id], { label: e.target.value })}
            />
          </div>
        </div>

        <div className="inspector-footer">
          <button type="button" className="cad-btn" onClick={onRotateSelection} title="R">{t('旋转', 'Rotate')}</button>
          <button type="button" className="cad-btn" onClick={(e) => onMirrorSelection(e.shiftKey)} title="F / Shift+F">{t('镜像', 'Mirror')}</button>
          <button type="button" className="cad-btn" onClick={onCutSelection} title="Ctrl+X">{t('搬移', 'Move')}</button>
          <button type="button" className="cad-btn" onClick={onCopySelection} title="Ctrl+C">{t('复制', 'Copy')}</button>
          <button type="button" className="cad-btn danger" onClick={onDeleteSelection} title="Del">{t('删除', 'Delete')}</button>
        </div>
      </aside>
    );
  }

  /* ==================== SINGLE MODULE ==================== */
  if (singleModule) {
    const def = getModuleDef(singleModule.type);
    const insideCount = findBuildingsInsideModule(doc, singleModule).length;
    const dockPortsWorld = def ? getModuleWorldDockPorts(singleModule, def) : [];
    // Native Filters[0..N-1] run Y-descending (+Y -> -Y) because the built-in Dock machine has GridRotation=2.
    // Reversing for UI display presents ports strictly left-to-right when facing the dock ports & dock module (-Y -> +Y),
    // while continuing to read/write exact native `portIndex` values for lossless .sav round-trips.
    const dockPortsDisplay = [...dockPortsWorld].reverse();
    const hasDockName =
      dockPortsWorld.length > 0 || singleModule.type.startsWith('BPO_ShipyardCore');
    const isMiningBay = singleModule.type.startsWith('BPO_MiningDroneBay');
    const obsRecipes =
      singleModule.type === 'BPO_DeepSpaceObservatory'
        ? getRecipesForCrafter('CRAFT_DeepSpaceObservatory')
        : [];
    const curObsRecipe = singleModule.recipeId ? getRecipeDef(singleModule.recipeId) : null;

    // Native mineable resources (`WBP_MiningDroneBay` filters strictly by `Tag == "ore"`), keeping any legacy value visible
    const miningOptions =
      singleModule.miningItem && !MINEABLE_CATALOG_ITEMS.some((it) => it.id === singleModule.miningItem)
        ? [
            ...MINEABLE_CATALOG_ITEMS,
            ...(CATALOG_ITEMS.find((it) => it.id === singleModule.miningItem)
              ? [CATALOG_ITEMS.find((it) => it.id === singleModule.miningItem)!]
              : []),
          ]
        : MINEABLE_CATALOG_ITEMS;

    const updateDockSlot = (portIndex: number, nextItemId: string, nextMode?: 'unload' | 'load') => {
      const existing = (singleModule.dockPorts ?? []).filter((p) => p.portIndex !== portIndex);
      const cur = singleModule.dockPorts?.find((p) => p.portIndex === portIndex);
      const resolvedMode = nextMode ?? cur?.mode ?? 'unload';
      if (nextItemId || resolvedMode === 'load') {
        existing.push({
          portIndex,
          itemId: nextItemId,
          mode: resolvedMode,
        });
      }
      onUpdateModuleConfig(singleModule.id, { dockPorts: existing });
    };

    return (
      <aside className="cad-sidebar right">
        <div className="panel-header">
          <div className="panel-title-wrap">
            <span className="panel-title">{def ? getModuleName(def, lang) : singleModule.type}</span>
          </div>
          <button type="button" className="icon-btn" onClick={onClearSelection}>×</button>
        </div>
        <div className="inspector-body">
          <div className="inspector-meta-strip">
            <code>
              {def ? `${def.sizeUnits[0]}×${def.sizeUnits[1]}×${def.sizeUnits[2]}F` : '?'} ·{' '}
              {formatFloorTag(singleModule.floor)} ({singleModule.gx},{singleModule.gy})
              {insideCount > 0 ? ` · ${insideCount}${isEn ? 'B' : '建'}` : ''}
            </code>
          </div>

          {hasDockName && (
            <div className="inspector-section">
              <input
                id="module-dock-name"
                name="moduleDockName"
                type="text"
                className="cad-input compact"
                placeholder={t('泊位名称...', 'Dock name...')}
                value={singleModule.dockName ?? ''}
                onChange={(e) => onUpdateModuleConfig(singleModule.id, { dockName: e.target.value })}
              />
            </div>
          )}

          {dockPortsWorld.length > 0 && (
            <div className="inspector-section">
              <div className="section-head">
                <span
                  className="section-label"
                  title={t('面向港口与接口从左到右排列', 'Ordered left-to-right facing dock ports')}
                >
                  {t('装卸口 · 左→右', 'Dock Ports · L→R')} ({singleModule.dockPorts?.length ?? 0}/{dockPortsWorld.length})
                </span>
                {singleModule.dockPorts && singleModule.dockPorts.length > 0 && (
                  <button
                    type="button"
                    className="lib-mini-btn"
                    onClick={() => onUpdateModuleConfig(singleModule.id, { dockPorts: [] })}
                  >
                    {t('清空', 'Clear')}
                  </button>
                )}
              </div>
              <div className="port-filter-list">
                {dockPortsDisplay.map((wp, displayIdx) => {
                  const curItem = wp.itemId ?? '';
                  const curMode = wp.mode ?? 'unload';
                  const opts =
                    curItem && !REACHABLE_CATALOG_ITEMS.some((i) => i.id === curItem)
                      ? CATALOG_ITEMS
                      : REACHABLE_CATALOG_ITEMS;
                  const half = dockPortsDisplay.length / 2;
                  const bankTag =
                    displayIdx < half
                      ? `${t('左', 'L')}${displayIdx + 1}`
                      : `${t('右', 'R')}${displayIdx - half + 1}`;
                  return (
                    <div key={wp.portIndex} className="dock-port-row">
                      <span
                        className="dock-port-tag"
                        title={`${bankTag} · ${t('原生槽', 'Native')} #${wp.portIndex} (${wp.portX},${wp.portY}) -> (${wp.adjX},${wp.adjY})`}
                      >
                        {bankTag} #{wp.portIndex}
                      </span>
                      <button
                        type="button"
                        className={`cad-btn dock-mode-btn ${curMode === 'load' ? 'accent' : ''}`}
                        onClick={() =>
                          updateDockSlot(wp.portIndex, curItem, curMode === 'load' ? 'unload' : 'load')
                        }
                      >
                        {curMode === 'load' ? t('装', 'Load') : t('卸', 'Unload')}
                      </button>
                      <select
                        className="cad-input port-filter-select"
                        value={curItem}
                        onChange={(e) => updateDockSlot(wp.portIndex, e.target.value, curMode)}
                      >
                        <option value="">{t('未配', 'None')}</option>
                        {opts.map((it) => (
                          <option key={it.id} value={it.id}>
                            {isEn ? it.nameEn : it.nameZh}
                          </option>
                        ))}
                      </select>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {isMiningBay && (
            <div className="inspector-section">
              <div className="section-head">
                <span className="section-label">
                  {t('采集资源', 'Mining Resource')}
                  {singleModule.miningItem ? ` · ${getItemName(singleModule.miningItem, lang)}` : ''}
                </span>
                {singleModule.miningItem && (
                  <button
                    type="button"
                    className="lib-mini-btn"
                    onClick={() => onUpdateModuleConfig(singleModule.id, { miningItem: null })}
                  >
                    {t('清除', 'Clear')}
                  </button>
                )}
              </div>
              <div className="recipe-icon-grid">
                {miningOptions.map((it) => {
                  const active = singleModule.miningItem === it.id;
                  return (
                    <button
                      key={it.id}
                      type="button"
                      className={`recipe-icon-tile ${active ? 'selected' : ''}`}
                      onClick={() =>
                        onUpdateModuleConfig(singleModule.id, { miningItem: active ? null : it.id })
                      }
                      title={isEn ? it.nameEn : it.nameZh}
                      aria-label={isEn ? it.nameEn : it.nameZh}
                    >
                      <ItemIcon itemId={it.id} size={26} />
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {obsRecipes.length > 0 && (
            <div className="inspector-section">
              {curObsRecipe && (
                <RecipeFormulaCard
                  recipe={curObsRecipe}
                  unitPowerKW={def?.powerKW}
                  rateUnit={rateUnit}
                  onToggleRateUnit={toggleRateUnit}
                  onClear={() => onUpdateModuleConfig(singleModule.id, { recipeId: null })}
                  lang={lang}
                />
              )}
              <RecipeIconGrid
                recipes={obsRecipes}
                selectedRecipeId={singleModule.recipeId ?? null}
                onSelect={(rid) => onUpdateModuleConfig(singleModule.id, { recipeId: rid })}
                lang={lang}
                query={recipeQuery}
                onQueryChange={setRecipeQuery}
              />
            </div>
          )}

          <div className="inspector-note-row">
            <input
              id="module-label"
              name="moduleLabel"
              type="text"
              className="cad-input compact"
              placeholder={t('添加备注...', 'Add note...')}
              value={singleModule.label ?? ''}
              onChange={(e) => onUpdateModuleConfig(singleModule.id, { label: e.target.value })}
            />
          </div>
        </div>
        <div className="inspector-footer">
          <button type="button" className="cad-btn" onClick={onRotateSelection} title="R">{t('旋转', 'Rotate')}</button>
          <button type="button" className="cad-btn" onClick={(e) => onMirrorSelection(e.shiftKey)} title="F / Shift+F">{t('镜像', 'Mirror')}</button>
          <button type="button" className="cad-btn" onClick={onCutSelection} title="Ctrl+X">{t('搬移', 'Move')}</button>
          <button type="button" className="cad-btn" onClick={onCopySelection} title="Ctrl+C">{t('复制', 'Copy')}</button>
          <button type="button" className="cad-btn" onClick={onSaveSelectionAsBlueprint} title="Ctrl+S">{t('存蓝图', 'Save')}</button>
          <button type="button" className="cad-btn danger" onClick={onDeleteSelection} title="Del">{t('删除', 'Delete')}</button>
        </div>
      </aside>
    );
  }

  /* ==================== MULTI SELECTION (PRODUCTION AGGREGATE CARD) ==================== */
  const machineBlds: PlacedBuilding[] = [];
  const logisticsBlds: PlacedBuilding[] = [];
  const containerBlds: PlacedBuilding[] = [];
  for (const b of selectedBuildings) {
    const d = getBuildableDef(b.type);
    if (!d) continue;
    if (matchesBuildingSelectFilter(d, 'machines')) machineBlds.push(b);
    else if (d.kind === 'container') containerBlds.push(b);
    else if (matchesBuildingSelectFilter(d, 'logistics')) logisticsBlds.push(b);
  }

  const crafterBlds = machineBlds.filter((b) => getBuildableDef(b.type)?.crafterId);
  const distinctCrafterIds = new Set(crafterBlds.map((b) => getBuildableDef(b.type)!.crafterId!));
  const sharedCrafterId =
    crafterBlds.length > 0 && distinctCrafterIds.size === 1 && machineBlds.length === crafterBlds.length
      ? Array.from(distinctCrafterIds)[0]
      : null;
  const sharedCrafterDef = sharedCrafterId ? getBuildableDef(crafterBlds[0].type) : null;
  const sharedRecipes = sharedCrafterId ? getRecipesForCrafter(sharedCrafterId) : [];

  // Aggregate production machines by recipeId
  interface RecipeAggregateGroup {
    key: string;
    recipe: RecipeDef | null;
    typeId: string;
    buildingIds: string[];
    totalPowerKW: number;
  }
  const aggMap = new Map<string, RecipeAggregateGroup>();
  let totalMachinePowerKW = 0;
  let totalMachineGenKW = 0;
  for (const b of machineBlds) {
    const d = getBuildableDef(b.type);
    if (!d) continue;
    if (d.powerKW) totalMachinePowerKW += d.powerKW;
    if (d.powerGenKW) totalMachineGenKW += d.powerGenKW;
    if (!d.crafterId) continue;
    const rec = b.recipeId ? getRecipeDef(b.recipeId) ?? null : null;
    const key = `${b.type}||${rec?.id ?? '__none__'}`;
    let grp = aggMap.get(key);
    if (!grp) {
      grp = { key, recipe: rec, typeId: b.type, buildingIds: [], totalPowerKW: 0 };
      aggMap.set(key, grp);
    }
    grp.buildingIds.push(b.id);
    grp.totalPowerKW += d.powerKW ?? 0;
  }
  const recipeGroups = Array.from(aggMap.values()).sort((a, b) => b.buildingIds.length - a.buildingIds.length);
  const uniformRecipeGroup =
    recipeGroups.length === 1 && recipeGroups[0].recipe && selectedBuildings.length === recipeGroups[0].buildingIds.length
      ? recipeGroups[0]
      : null;
  const sharedSelectedRecipeId =
    sharedCrafterId && recipeGroups.length === 1 && recipeGroups[0].recipe ? recipeGroups[0].recipe.id : null;

  const floors = new Set<number>([
    ...selectedModules.map((m) => m.floor),
    ...selectedBuildings.map((b) => b.floor),
  ]);
  const floorLabel = Array.from(floors).sort((a, b) => a - b).map(formatFloorTag).join(', ');

  return (
    <aside className="cad-sidebar right">
      <div className="panel-header">
        <div className="panel-title-wrap">
          <span className="panel-title">
            {uniformRecipeGroup && sharedCrafterDef
              ? `${uniformRecipeGroup.buildingIds.length}× ${getBuildableName(sharedCrafterDef, lang)}`
              : t(`已选 ${totalSelected} 项`, `${totalSelected} Selected`)}
          </span>
        </div>
        <button type="button" className="icon-btn" onClick={onClearSelection}>×</button>
      </div>
      <div className="inspector-body">
        <div className="inspector-meta-strip">
          <code>
            {selectedModules.length > 0 ? `${selectedModules.length}${isEn ? 'M' : '模'} · ` : ''}
            {selectedBuildings.length > 0 ? `${selectedBuildings.length}${isEn ? 'B' : '建'} · ` : ''}
            {floorLabel || '-'}
          </code>
          {totalMachineGenKW > 0 && <span className="meta-power gen">+{fmtPowerMW(totalMachineGenKW)}</span>}
          {totalMachinePowerKW > 0 && <span className="meta-power">{fmtPowerMW(totalMachinePowerKW)}</span>}
        </div>

        {/* One-click selection category refinement chips (isolate machines from belts instantly!) */}
        {selectedBuildings.length > 0 && (machineBlds.length > 0 || logisticsBlds.length > 0 || containerBlds.length > 0) && (
          <div className="sel-refine-row">
            {machineBlds.length > 0 && machineBlds.length < totalSelected && (
              <button
                type="button"
                className="sel-refine-chip accent"
                onClick={() => onRefineSelection({ moduleIds: [], buildingIds: machineBlds.map((b) => b.id) })}
              >
                {t(`仅机器 ${machineBlds.length}`, `Machines ${machineBlds.length}`)}
              </button>
            )}
            {logisticsBlds.length > 0 && logisticsBlds.length < totalSelected && (
              <button
                type="button"
                className="sel-refine-chip"
                onClick={() => onRefineSelection({ moduleIds: [], buildingIds: logisticsBlds.map((b) => b.id) })}
              >
                {t(`仅物流 ${logisticsBlds.length}`, `Logistics ${logisticsBlds.length}`)}
              </button>
            )}
            {containerBlds.length > 0 && containerBlds.length < totalSelected && (
              <button
                type="button"
                className="sel-refine-chip"
                onClick={() => onRefineSelection({ moduleIds: [], buildingIds: containerBlds.map((b) => b.id) })}
              >
                {t(`仅容器 ${containerBlds.length}`, `Containers ${containerBlds.length}`)}
              </button>
            )}
          </div>
        )}

        {/* Uniform same-recipe machines: single clean aggregated RecipeFormulaCard */}
        {uniformRecipeGroup && uniformRecipeGroup.recipe && (
          <div className="inspector-section">
            <RecipeFormulaCard
              recipe={uniformRecipeGroup.recipe}
              count={uniformRecipeGroup.buildingIds.length}
              unitPowerKW={sharedCrafterDef?.powerKW}
              rateUnit={rateUnit}
              onToggleRateUnit={toggleRateUnit}
              onClear={() => onUpdateBuilding(uniformRecipeGroup.buildingIds, { recipeId: null })}
              lang={lang}
            />
          </div>
        )}

        {/* Mixed production machines: compact clickable per-recipe aggregate rows */}
        {!uniformRecipeGroup && recipeGroups.length > 0 && (
          <div className="inspector-section">
            <div className="section-head">
              <span className="section-label">{t('产能汇总', 'Production')}</span>
              <button type="button" className="lib-mini-btn" onClick={toggleRateUnit}>
                /{rateUnit === 'min' ? 'm' : 's'}
              </button>
            </div>
            <div className="multi-recipe-list">
              {recipeGroups.map((grp) => {
                const rec = grp.recipe;
                const mainOut = rec?.outputs[0];
                const dur = rec ? recipeDur(rec) : 1;
                const outPerSec = mainOut ? (itemQty(mainOut) / dur) * grp.buildingIds.length : 0;
                const bDef = getBuildableDef(grp.typeId);
                return (
                  <button
                    key={grp.key}
                    type="button"
                    className="multi-recipe-row"
                    onClick={() => onRefineSelection({ moduleIds: [], buildingIds: grp.buildingIds })}
                    title={t('点击仅选中该组机器', 'Click to isolate this machine group')}
                  >
                    {mainOut ? (
                      <ItemIcon itemId={mainOut.itemId} size={18} />
                    ) : (
                      <span className="item-icon-mono" style={{ width: 18, height: 18, fontSize: 9 }}>—</span>
                    )}
                    <span className="multi-recipe-name">
                      {rec ? getRecipeName(rec, lang) : `${bDef ? getBuildableName(bDef, lang) : grp.typeId} (${t('未配', 'None')})`}
                    </span>
                    <span className="multi-recipe-cnt">×{grp.buildingIds.length}</span>
                    {mainOut && <span className="multi-recipe-rate">{fmtRate(outPerSec, rateUnit)}</span>}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Batch recipe icon picker when all selected production machines share one crafter class */}
        {sharedCrafterId && sharedRecipes.length > 0 && (
          <div className="inspector-section">
            <RecipeIconGrid
              recipes={sharedRecipes}
              selectedRecipeId={sharedSelectedRecipeId}
              onSelect={(rid) => onUpdateBuilding(crafterBlds.map((b) => b.id), { recipeId: rid })}
              lang={lang}
              query={recipeQuery}
              onQueryChange={setRecipeQuery}
            />
          </div>
        )}

        <div className="inspector-footer">
          <button type="button" className="cad-btn" onClick={onRotateSelection} title="R">{t('旋转', 'Rotate')}</button>
          <button type="button" className="cad-btn" onClick={(e) => onMirrorSelection(e.shiftKey)} title="F / Shift+F">{t('镜像', 'Mirror')}</button>
          <button type="button" className="cad-btn" onClick={onCutSelection} title="Ctrl+X">{t('搬移', 'Move')}</button>
          <button type="button" className="cad-btn" onClick={onCopySelection} title="Ctrl+C">{t('复制', 'Copy')}</button>
          <button type="button" className="cad-btn" onClick={onSaveSelectionAsBlueprint} title="Ctrl+S">{t('存蓝图', 'Save')}</button>
          <button type="button" className="cad-btn danger" onClick={onDeleteSelection} title="Del">{t('删除', 'Delete')}</button>
        </div>
      </div>
    </aside>
  );
};
