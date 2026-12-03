import rawCatalog from '../data/catalog.json';
import type { Lang } from './i18n';
import type { BuildableDef, CatalogItemDef, GameCatalog, RecipeDef, StationModuleDef } from './types';

export const CATALOG: GameCatalog = rawCatalog as unknown as GameCatalog;

export type CompatIdKind = 'items' | 'recipes' | 'buildables' | 'modules';

export function isCompatibleBuildId(buildId: string): boolean {
  if (buildId === CATALOG.game.buildId) return true;
  return CATALOG.game.compatibleBuildIds?.includes(buildId) ?? false;
}

export function resolveCompatId(kind: CompatIdKind, id: string): string {
  const table = CATALOG.compat?.idMigrations?.[kind];
  if (!table) return id;
  let current = id;
  const visited = new Set<string>([current]);
  while (Object.prototype.hasOwnProperty.call(table, current)) {
    const next = table[current];
    if (!next || visited.has(next)) break;
    visited.add(next);
    current = next;
  }
  return current;
}

const moduleMap = new Map<string, StationModuleDef>();
for (const m of CATALOG.stationModules) {
  m.domain = 'station';
  moduleMap.set(m.id, m);
}
for (const m of CATALOG.shipModules ?? []) {
  m.domain = 'ship';
  moduleMap.set(m.id, m);
}

export const SHIP_MODULES: StationModuleDef[] = CATALOG.shipModules ?? [];

export function getModuleMirrorId(id: string): string | null {
  return moduleMap.get(id)?.mirrorId ?? null;
}

/**
 * Modules with 4-fold (90°) rotational symmetry in functional layout & CAD footprint.
 * Rotating these changes neither connectivity nor meaningful orientation, so rotation
 * controls are omitted across both desktop and mobile UI regardless of Free Rotate.
 */
export const ROTATION_SYMMETRIC_MODULE_IDS = new Set<string>([
  // Ship 1x1 4-fold symmetric modules
  'BPO_Body_01',
  'BPO_Frame_01',
  'BPO_MissileLauncherBlock_01',
  'BPO_LadderBlock',
  // Station 4-fold symmetric modules
  'BPO_Station_01',
  'BPO_Station_02A',
  'BPO_Station_02',
  'BPO_Station_03',
  'BPO_ElevatorBlock_03',
  'BPO_ElevatorBlock_02A',
  'BPO_StationArmour_01',
  'BPO_StationArmour_01B',
]);

export function isModuleRotationSymmetric(id: string): boolean {
  return ROTATION_SYMMETRIC_MODULE_IDS.has(id);
}

export function canModuleRotate(id: string, freeRotate = false): boolean {
  if (ROTATION_SYMMETRIC_MODULE_IDS.has(id)) return false;
  if (freeRotate) return true;
  const def = moduleMap.get(id);
  if (!def) return true;
  return def.canRotate !== false;
}

const buildableMap = new Map<string, BuildableDef>();
for (const b of CATALOG.buildables) {
  buildableMap.set(b.id, b);
}

export function humanizeGameId(rawId: string): string {
  const bDef = buildableMap.get(rawId);
  if (bDef) return bDef.nameEn;
  const mDef = moduleMap.get(rawId);
  if (mDef) return mDef.nameEn;
  const base = rawId
    .replace(/^(REC_|ITEM_|DAT_|BPO_)/, '')
    .replace(/^MageticCoils$/, 'MagneticCoils')
    .replace(/Alt(\d*)$/, (_m, n) => (n ? ` Alt ${n}` : ' Alt'))
    .replace(/_0?(\d+)$/, ' Mk.$1')
    .replace(/Mk(\d+)$/, ' Mk.$1')
    .replace(/_/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
  return base || rawId;
}

const recipeMap = new Map<string, RecipeDef>();
const recipesByCrafter = new Map<string, RecipeDef[]>();
const itemDefMap = new Map<string, CatalogItemDef>();
const itemNameZhMap = new Map<string, string>();
const itemNameEnMap = new Map<string, string>();
const fuelItemsList: CatalogItemDef[] = [];
const researchItemsByType = new Map<string, CatalogItemDef[]>();

if (Array.isArray(CATALOG.items) && CATALOG.items.length > 0) {
  for (const it of CATALOG.items) {
    itemDefMap.set(it.id, it);
    itemNameZhMap.set(it.id, it.nameZh);
    itemNameEnMap.set(it.id, it.nameEn);
    if (typeof it.fuelMJ === 'number' && it.fuelMJ > 0) {
      fuelItemsList.push(it);
    }
    if (it.researchTypeId) {
      const list = researchItemsByType.get(it.researchTypeId) ?? [];
      list.push(it);
      researchItemsByType.set(it.researchTypeId, list);
    }
  }
  // Prefer HydrogenFuel -> EnrichedFuel -> Graphite -> WaterIce as default fuel ordering
  const FUEL_ORDER: Record<string, number> = {
    ITEM_HydrogenFuel: 0,
    ITEM_EnrichedFuel: 1,
    ITEM_Graphite: 2,
    ITEM_WaterIce: 3,
  };
  fuelItemsList.sort((a, b) => (FUEL_ORDER[a.id] ?? 99) - (FUEL_ORDER[b.id] ?? 99));
}

for (const r of CATALOG.recipes) {
  recipeMap.set(r.id, r);
  const list = recipesByCrafter.get(r.crafterId) ?? [];
  list.push(r);
  recipesByCrafter.set(r.crafterId, list);
  for (const x of [...r.inputs, ...r.outputs]) {
    if (!itemNameZhMap.has(x.itemId)) itemNameZhMap.set(x.itemId, x.nameZh);
    if (!itemNameEnMap.has(x.itemId)) itemNameEnMap.set(x.itemId, humanizeGameId(x.itemId));
  }
}

export interface CatalogItemEntry {
  id: string;
  nameZh: string;
  nameEn: string;
  shortCode?: string;
  availability?: 'reachable' | 'unreachable-ea';
  category?: string;
  tags?: string[];
  nativeOrder?: number;
}

/**
 * Items in `CATALOG.items` that are NOT part of the 90 authorized public PNG icon set
 * (never fire a 404 request; UI & canvas badges render a crisp vector/monogram fallback).
 */
const ITEMS_WITHOUT_PUBLIC_PNG = new Set<string>(['ITEM_RelicCore']);

const itemIconSet = new Set<string>();
if (Array.isArray(CATALOG.items)) {
  for (const it of CATALOG.items) {
    if (!ITEMS_WITHOUT_PUBLIC_PNG.has(it.id)) {
      itemIconSet.add(it.id);
    }
  }
}

export function getItemIconUrl(itemId: string | null | undefined): string | null {
  if (!itemId) return null;
  return itemIconSet.has(itemId) ? `./icons/${itemId}.png` : null;
}

export function getItemShortCode(itemId: string): string {
  const it = CATALOG.items?.find((x) => x.id === itemId);
  if (it?.shortCode) return it.shortCode;
  return humanizeGameId(itemId).slice(0, 3).toUpperCase();
}

export const CATALOG_ITEMS: CatalogItemEntry[] =
  Array.isArray(CATALOG.items) && CATALOG.items.length > 0
    ? CATALOG.items
        .map((it) => ({
          id: it.id,
          nameZh: it.availability === 'unreachable-ea' ? `${it.nameZh} (不可达)` : it.nameZh,
          nameEn: it.availability === 'unreachable-ea' ? `${it.nameEn} (N/A)` : it.nameEn,
          shortCode: it.shortCode,
          availability: it.availability,
          category: it.category,
          tags: it.tags,
          nativeOrder: it.nativeOrder,
        }))
        .sort((a, b) => (a.nativeOrder ?? 9999) - (b.nativeOrder ?? 9999) || a.nameZh.localeCompare(b.nameZh, 'zh-Hans'))
    : Array.from(itemNameZhMap.entries())
        .map(([id, nameZh]) => ({ id, nameZh, nameEn: itemNameEnMap.get(id) ?? humanizeGameId(id) }))
        .sort((a, b) => a.nameZh.localeCompare(b.nameZh, 'zh-Hans'));

/** Native Mining Drone Bay targets (`WBP_MiningDroneBay` filters `ITEM_*` strictly by `Tag == "ore"`). */
export const MINEABLE_CATALOG_ITEMS: CatalogItemEntry[] = CATALOG_ITEMS.filter((it) =>
  it.tags?.includes('ore')
);

/** Raw resources (`category === 'raw'`) including enriched ores & protomatter. */
export const RAW_CATALOG_ITEMS: CatalogItemEntry[] = CATALOG_ITEMS.filter((it) => it.category === 'raw');

/** Reachable in-game items (excludes EA unreachable items unless already present on an imported save). */
export const REACHABLE_CATALOG_ITEMS: CatalogItemEntry[] = CATALOG_ITEMS.filter(
  (it) => it.availability !== 'unreachable-ea'
);

export function getItemNameZh(itemId: string): string {
  return itemNameZhMap.get(itemId) ?? getBuildableDef(itemId)?.nameZh ?? itemId;
}

export function getItemName(itemId: string, lang: Lang): string {
  if (lang === 'en') {
    return itemNameEnMap.get(itemId) ?? getBuildableDef(itemId)?.nameEn ?? humanizeGameId(itemId);
  }
  return getItemNameZh(itemId);
}

export function getRecipeName(recipe: RecipeDef, lang: Lang): string {
  if (lang === 'en') {
    if (recipe.nameEn && !recipe.nameEn.startsWith('REC_')) {
      return recipe.nameEn;
    }
    const base = humanizeGameId(recipe.id);
    return recipe.availability === 'unreachable-ea' ? `${base} (N/A)` : base;
  }
  return recipe.nameZh;
}

export function getModuleName(def: StationModuleDef, lang: Lang): string {
  return lang === 'en' ? def.nameEn : def.nameZh;
}

export function getBuildableName(def: BuildableDef, lang: Lang): string {
  return lang === 'en' ? def.nameEn : def.nameZh;
}

export function getModuleDef(id: string): StationModuleDef | undefined {
  return moduleMap.get(id);
}

export function getBuildableDef(id: string): BuildableDef | undefined {
  return buildableMap.get(id);
}

export function getRecipeDef(id: string): RecipeDef | undefined {
  return recipeMap.get(id);
}

export function getItemDef(id: string): CatalogItemDef | undefined {
  return itemDefMap.get(id);
}

export function getFuelItems(): readonly CatalogItemDef[] {
  return fuelItemsList;
}

export function getResearchItemsForType(researchTypeId?: string | null): readonly CatalogItemDef[] {
  if (!researchTypeId) return [];
  return researchItemsByType.get(researchTypeId) ?? [];
}

export function getRecipesForCrafter(crafterId: string | null): RecipeDef[] {
  if (!crafterId) return [];
  return recipesByCrafter.get(crafterId) ?? [];
}

export const STATION_CATEGORIES = Array.from(
  new Map(CATALOG.stationModules.map((m) => [m.categoryEn, { en: m.categoryEn, zh: m.categoryZh }])).values()
);

export const BUILDABLE_CATEGORIES = Array.from(
  new Map(CATALOG.buildables.map((b) => [b.categoryEn, { en: b.categoryEn, zh: b.categoryZh }])).values()
);

export const HOTBAR_MODULES: string[] = [
  'BPO_Station_02A',
  'BPO_Station_02',
  'BPO_Station_03',
  'BPO_Station_01',
  'BPO_Station_2x1',
  'BPO_StationAdapter_01',
  'BPO_StationCorridor_01',
  'BPO_ElevatorBlock_03',
  'BPO_ElevatorBlock_02A',
];

export const HOTBAR_BUILDINGS: string[] = [
  'DAT_ConveyorBelt',
  'DAT_UndergroundBelt',
  'DAT_Splitter',
  'DAT_BeltBalancer_01',
  'DAT_Container',
  'DAT_Refinery',
  'DAT_Assembler',
  'DAT_AdvancedAssembler',
  'DAT_Supercomputer',
];
