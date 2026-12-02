use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::OnceLock;

const CATALOG_JSON: &str = include_str!("../data/catalog.json");

#[derive(Debug, Clone, Deserialize)]
pub struct CatalogConnector {
    #[serde(rename = "type")]
    pub conn_type: String,
    pub gx: i32,
    pub gy: i32,
    #[serde(rename = "floorOffset")]
    pub floor_offset: i32,
    pub rotation: u8,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CatalogBlockBoundsM {
    #[serde(rename = "minX")]
    pub min_x: f64,
    #[serde(rename = "minY")]
    pub min_y: f64,
    #[serde(rename = "minZ")]
    pub min_z: f64,
    #[serde(rename = "maxX")]
    pub max_x: f64,
    #[serde(rename = "maxY")]
    pub max_y: f64,
    #[serde(rename = "maxZ")]
    pub max_z: f64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CatalogDoorway {
    pub side: String,
    pub start: f64,
    pub end: f64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CatalogFloorSurface {
    #[serde(rename = "floorOffset")]
    pub floor_offset: i32,
    pub shape: String,
    #[serde(rename = "minX")]
    pub min_x: f64,
    #[serde(rename = "maxX")]
    pub max_x: f64,
    #[serde(rename = "minY")]
    pub min_y: f64,
    #[serde(rename = "maxY")]
    pub max_y: f64,
    #[serde(rename = "holeMinX")]
    pub hole_min_x: Option<f64>,
    #[serde(rename = "holeMaxX")]
    pub hole_max_x: Option<f64>,
    #[serde(rename = "holeMinY")]
    pub hole_min_y: Option<f64>,
    #[serde(rename = "holeMaxY")]
    pub hole_max_y: Option<f64>,
    #[serde(default)]
    pub doorways: Vec<CatalogDoorway>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CatalogModule {
    pub id: String,
    #[serde(rename = "sizeUnits")]
    pub size_units: [i32; 3],
    #[serde(rename = "blockBoundsM")]
    pub block_bounds_m: Option<CatalogBlockBoundsM>,
    pub connectors: Vec<CatalogConnector>,
    #[serde(default, rename = "hasFactoryFloor")]
    pub has_factory_floor: bool,
    #[serde(default)]
    pub floors: Vec<CatalogFloorSurface>,
    #[serde(rename = "sourceAsset")]
    pub source_asset: String,
}

/// Class-level actor pivot offset `(dux, duy, z_shift)` in native 4m GridLocation / Height units,
/// derived directly from `blockBoundsM` & `sizeUnits` (matching `geometry.ts::getModuleOriginOffsetM`).
/// - Asymmetric XY modules (e.g. `BPO_Dock_2`, `BPO_ShipyardCore_02`): `ox = minX + sizeUnits[0] * 8` => `dux = -(ox / 4)`.
/// - Ceiling-hung Z modules (e.g. `BPO_StationArmour_01B`, `maxZ <= 0.05 && minZ < -0.5`): `z_shift = +2` (1 floor = +8m).
pub fn module_native_pivot_offset(module_type: &str) -> (i32, i32, i32) {
    let Some(def) = catalog().modules_by_id.get(module_type) else {
        return (0, 0, 0);
    };
    let Some(b) = &def.block_bounds_m else {
        return (0, 0, 0);
    };
    let raw_ox = b.min_x + (def.size_units[0] as f64) * 8.0;
    let raw_oy = b.min_y + (def.size_units[1] as f64) * 8.0;
    let ox = if raw_ox.abs() < 0.5 {
        0.0
    } else {
        (raw_ox * 2.0).round() / 2.0
    };
    let oy = if raw_oy.abs() < 0.5 {
        0.0
    } else {
        (raw_oy * 2.0).round() / 2.0
    };
    let dux = (-ox / 4.0).round() as i32;
    let duy = (-oy / 4.0).round() as i32;
    let z_shift = if b.max_z <= 0.05 && b.min_z < -0.5 {
        2
    } else {
        0
    };
    (dux, duy, z_shift)
}

#[derive(Debug, Clone, Deserialize)]
pub struct CatalogPort {
    #[allow(dead_code)]
    pub index: i32,
    #[allow(dead_code)]
    pub role: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CatalogBuildable {
    pub id: String,
    #[serde(rename = "objectClass")]
    pub object_class: String,
    pub kind: String,
    pub tier: i32,
    pub size: [i32; 2],
    pub ports: Vec<CatalogPort>,
    #[serde(rename = "maxLength")]
    pub max_length: Option<i32>,
    #[serde(rename = "buildableAsset")]
    pub buildable_asset: Option<String>,
    #[serde(rename = "dataAsset")]
    pub data_asset: Option<String>,
    #[serde(rename = "sourceAsset")]
    pub source_asset: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CatalogItem {
    pub id: String,
    #[serde(default, rename = "nativeName")]
    pub native_name: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CatalogRecipeIo {
    #[serde(rename = "itemId")]
    pub item_id: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CatalogRecipe {
    pub id: String,
    #[serde(default, rename = "nativeName")]
    pub native_name: Option<String>,
    pub inputs: Vec<CatalogRecipeIo>,
    pub outputs: Vec<CatalogRecipeIo>,
}

#[derive(Debug, Clone, Deserialize, Default)]
struct RawCatalogGame {
    #[serde(default, rename = "buildId")]
    build_id: String,
    #[serde(default, rename = "compatibleBuildIds")]
    compatible_build_ids: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct CatalogIdMigrations {
    #[serde(default)]
    pub items: HashMap<String, String>,
    #[serde(default)]
    pub recipes: HashMap<String, String>,
    #[serde(default)]
    pub buildables: HashMap<String, String>,
    #[serde(default)]
    pub modules: HashMap<String, String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
struct RawCatalogCompat {
    #[serde(default, rename = "idMigrations")]
    id_migrations: CatalogIdMigrations,
}

#[derive(Debug, Clone, Deserialize)]
struct RawCatalog {
    #[serde(default)]
    game: RawCatalogGame,
    #[serde(default)]
    compat: RawCatalogCompat,
    #[serde(rename = "stationModules")]
    station_modules: Vec<CatalogModule>,
    buildables: Vec<CatalogBuildable>,
    #[serde(default)]
    items: Vec<CatalogItem>,
    recipes: Vec<CatalogRecipe>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MachineConfigKind {
    None,
    Assembler,
    Container,
    Splitter,
    Balancer,
    Underground,
    Teleporter,
}

#[derive(Debug, Clone)]
pub struct DefaultMachineTemplate {
    pub class_path: &'static str,
    pub rel_x: i32,
    pub rel_y: i32,
    pub rel_height: i32,
    pub rel_rotation: i32,
    pub default_config: &'static [u8],
}

pub struct CatalogIndex {
    pub build_id: String,
    pub compatible_build_ids: Vec<String>,
    pub id_migrations: CatalogIdMigrations,
    pub modules_by_id: HashMap<String, CatalogModule>,
    pub module_id_by_class_name: HashMap<String, String>,
    pub buildables_by_id: HashMap<String, CatalogBuildable>,
    pub buildable_id_by_class_name: HashMap<String, String>,
    pub recipe_native_to_canonical: HashMap<String, String>,
    pub recipe_canonical_to_native: HashMap<String, String>,
    pub item_native_to_canonical: HashMap<String, String>,
    pub item_canonical_to_native: HashMap<String, String>,
}

static CATALOG_INDEX: OnceLock<CatalogIndex> = OnceLock::new();

pub fn catalog() -> &'static CatalogIndex {
    CATALOG_INDEX.get_or_init(build_catalog_index)
}

fn build_catalog_index() -> CatalogIndex {
    let raw: RawCatalog =
        serde_json::from_str(CATALOG_JSON).expect("embedded catalog.json must be valid");

    let mut modules_by_id = HashMap::new();
    let mut module_id_by_class_name = HashMap::new();
    for m in raw.station_modules {
        let cls_c = format!("{}_C", m.id);
        module_id_by_class_name.insert(cls_c, m.id.clone());
        module_id_by_class_name.insert(m.id.clone(), m.id.clone());
        modules_by_id.insert(m.id.clone(), m);
    }

    let mut buildables_by_id = HashMap::new();
    let mut buildable_id_by_class_name = HashMap::new();
    for b in raw.buildables {
        let cls_c = format!("{}_C", b.object_class);
        buildable_id_by_class_name.insert(cls_c, b.id.clone());
        buildable_id_by_class_name.insert(b.object_class.clone(), b.id.clone());
        buildables_by_id.insert(b.id.clone(), b);
    }

    // Native recipe & item mappings are driven directly by unified `packages/ms-game-data`
    // projections (`[reachable, unreachable-ea] x [automated]` + all registered `DAT_ItemRegistry` items).
    let mut recipe_native_to_canonical = HashMap::new();
    let mut recipe_canonical_to_native = HashMap::new();
    let mut item_native_to_canonical = HashMap::new();
    let mut item_canonical_to_native = HashMap::new();

    for it in &raw.items {
        let native = it.native_name.clone().unwrap_or_else(|| {
            it.id
                .strip_prefix("ITEM_")
                .or_else(|| it.id.strip_prefix("DAT_"))
                .unwrap_or(&it.id)
                .to_ascii_lowercase()
        });
        item_native_to_canonical.insert(native.to_ascii_lowercase(), it.id.clone());
        item_canonical_to_native.insert(it.id.clone(), native);
    }

    for r in &raw.recipes {
        let native = r.native_name.clone().unwrap_or_else(|| {
            r.id.strip_prefix("REC_")
                .unwrap_or(&r.id)
                .to_ascii_lowercase()
        });
        recipe_native_to_canonical.insert(native.to_ascii_lowercase(), r.id.clone());
        recipe_canonical_to_native.insert(r.id.clone(), native);

        for io in r.inputs.iter().chain(r.outputs.iter()) {
            if !item_canonical_to_native.contains_key(&io.item_id) {
                let default_item_native = io
                    .item_id
                    .strip_prefix("ITEM_")
                    .or_else(|| io.item_id.strip_prefix("DAT_"))
                    .unwrap_or(&io.item_id)
                    .to_ascii_lowercase();
                item_native_to_canonical
                    .entry(default_item_native.clone())
                    .or_insert_with(|| io.item_id.clone());
                item_canonical_to_native
                    .entry(io.item_id.clone())
                    .or_insert(default_item_native);
            }
        }
    }

    CatalogIndex {
        build_id: raw.game.build_id,
        compatible_build_ids: raw.game.compatible_build_ids,
        id_migrations: raw.compat.id_migrations,
        modules_by_id,
        module_id_by_class_name,
        buildables_by_id,
        buildable_id_by_class_name,
        recipe_native_to_canonical,
        recipe_canonical_to_native,
        item_native_to_canonical,
        item_canonical_to_native,
    }
}

fn resolve_migration<'a>(table: &'a HashMap<String, String>, id: &'a str) -> &'a str {
    let mut current = id;
    for _ in 0..8 {
        match table.get(current) {
            Some(next) if next != current => current = next.as_str(),
            _ => break,
        }
    }
    current
}

pub fn is_compatible_build_id(build_id: &str) -> bool {
    let cat = catalog();
    build_id == cat.build_id || cat.compatible_build_ids.iter().any(|b| b == build_id)
}

pub fn resolve_compat_module_id<'a>(id: &'a str) -> &'a str {
    resolve_migration(&catalog().id_migrations.modules, id)
}

pub fn resolve_compat_buildable_id<'a>(id: &'a str) -> &'a str {
    resolve_migration(&catalog().id_migrations.buildables, id)
}

pub fn resolve_compat_recipe_id<'a>(id: &'a str) -> &'a str {
    resolve_migration(&catalog().id_migrations.recipes, id)
}

pub fn resolve_compat_item_id<'a>(id: &'a str) -> &'a str {
    resolve_migration(&catalog().id_migrations.items, id)
}

pub fn extract_class_short_name(class_path: &str) -> &str {
    class_path.rsplit('.').next().unwrap_or(class_path)
}

pub fn module_class_path(module_id: &str) -> String {
    let resolved = resolve_compat_module_id(module_id);
    if let Some(def) = catalog().modules_by_id.get(resolved) {
        format!("{}.{}_C", def.source_asset, def.id)
    } else {
        format!("/Game/Blueprints/BuildingBlocks/{resolved}.{resolved}_C")
    }
}

pub fn buildable_class_path(buildable_id: &str) -> String {
    let resolved = resolve_compat_buildable_id(buildable_id);
    if let Some(def) = catalog().buildables_by_id.get(resolved) {
        let obj = &def.object_class;
        match resolved {
            "DAT_Chair" | "DAT_CoffeeTable" | "DAT_Plant_01" => {
                format!("/Game/Blueprints/Decorations/{obj}.{obj}_C")
            }
            _ => format!("/Game/Blueprints/Machines/{obj}.{obj}_C"),
        }
    } else {
        format!("/Game/Blueprints/Machines/{resolved}.{resolved}_C")
    }
}

pub fn machine_config_kind(buildable_id: &str) -> MachineConfigKind {
    let resolved = resolve_compat_buildable_id(buildable_id);
    match catalog()
        .buildables_by_id
        .get(resolved)
        .map(|b| b.kind.as_str())
    {
        Some("crafter") => MachineConfigKind::Assembler,
        Some("container") => MachineConfigKind::Container,
        Some("splitter") => MachineConfigKind::Splitter,
        Some("balancer") => MachineConfigKind::Balancer,
        Some("underground") => MachineConfigKind::Underground,
        Some("teleporter") => MachineConfigKind::Teleporter,
        _ => MachineConfigKind::None,
    }
}

pub fn recipe_native_to_canonical(native: &str) -> String {
    let trimmed = native.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Some(found) = catalog()
        .recipe_native_to_canonical
        .get(&trimmed.to_ascii_lowercase())
    {
        return found.clone();
    }
    trimmed.to_owned()
}

pub fn recipe_canonical_to_native(canonical: &str) -> String {
    let trimmed = canonical.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let resolved = resolve_compat_recipe_id(trimmed);
    if let Some(found) = catalog().recipe_canonical_to_native.get(resolved) {
        return found.clone();
    }
    resolved
        .strip_prefix("REC_")
        .unwrap_or(resolved)
        .to_ascii_lowercase()
}

pub fn item_native_to_canonical(native: &str) -> String {
    let trimmed = native.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Some(found) = catalog()
        .item_native_to_canonical
        .get(&trimmed.to_ascii_lowercase())
    {
        return found.clone();
    }
    trimmed.to_owned()
}

pub fn item_canonical_to_native(canonical: &str) -> String {
    let trimmed = canonical.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let resolved = resolve_compat_item_id(trimmed);
    if let Some(found) = catalog().item_canonical_to_native.get(resolved) {
        return found.clone();
    }
    resolved
        .strip_prefix("ITEM_")
        .or_else(|| resolved.strip_prefix("DAT_"))
        .unwrap_or(resolved)
        .to_ascii_lowercase()
}

const EMPTY_ELEVATOR_CONFIG: &[u8] = &[1, 0, 0, 0, 0, 0, 255, 0, 0, 0, 0];
const EMPTY_MINING_CONFIG: &[u8] = &[1, 0, 0, 0, 0, 0];
const EMPTY_SHIPYARD_DOCK_CONFIG: &[u8] = &[1, 0, 0, 0, 0, 0, 0, 0, 0, 0];
// StationBlockDock CDO has 2 empty FDockFilter slots (each: i32(0) empty FString + u32(0) bLoading)
const EMPTY_STATION_DOCK_CONFIG: &[u8] = &[
    1, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
];
// IndustrialDock CDO has 8 empty FDockFilter slots
const EMPTY_INDUSTRIAL_DOCK_CONFIG: &[u8] = &[
    1, 0, 0, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
];
// DeepSpaceObservatoryMachine inherits AssemblerObject with 2 ports ([1, 1])
const EMPTY_OBSERVATORY_CONFIG: &[u8] = &[1, 0, 0, 0, 0, 0, 2, 0, 0, 0, 1, 1];

pub fn dock_filter_slot_count(class_path: &str) -> usize {
    if class_path.contains("IndustrialDock") {
        8
    } else if class_path.contains("StationBlockDock") {
        2
    } else {
        0
    }
}

pub fn default_machines_for_module(module_id: &str) -> &'static [DefaultMachineTemplate] {
    match module_id {
        "BPO_ElevatorBlock_03" => &[DefaultMachineTemplate {
            class_path: "/Game/Blueprints/Machines/BPO_Elevator_02.BPO_Elevator_02_C",
            rel_x: 0,
            rel_y: 0,
            rel_height: 0,
            rel_rotation: 0,
            default_config: EMPTY_ELEVATOR_CONFIG,
        }],
        "BPO_ElevatorBlock_02A" => &[
            DefaultMachineTemplate {
                class_path: "/Game/Blueprints/Machines/BPO_Elevator.BPO_Elevator_C",
                rel_x: -18,
                rel_y: 0,
                rel_height: 0,
                rel_rotation: 0,
                default_config: EMPTY_ELEVATOR_CONFIG,
            },
            DefaultMachineTemplate {
                class_path: "/Game/Blueprints/Machines/BPO_Elevator.BPO_Elevator_C",
                rel_x: 0,
                rel_y: -18,
                rel_height: 0,
                rel_rotation: 1,
                default_config: EMPTY_ELEVATOR_CONFIG,
            },
            DefaultMachineTemplate {
                class_path: "/Game/Blueprints/Machines/BPO_Elevator.BPO_Elevator_C",
                rel_x: 18,
                rel_y: 0,
                rel_height: 0,
                rel_rotation: 2,
                default_config: EMPTY_ELEVATOR_CONFIG,
            },
            DefaultMachineTemplate {
                class_path: "/Game/Blueprints/Machines/BPO_Elevator.BPO_Elevator_C",
                rel_x: 0,
                rel_y: 18,
                rel_height: 0,
                rel_rotation: 3,
                default_config: EMPTY_ELEVATOR_CONFIG,
            },
            DefaultMachineTemplate {
                class_path: "/Game/Blueprints/Machines/BPO_ElevatorFiller.BPO_ElevatorFiller_C",
                rel_x: -18,
                rel_y: 0,
                rel_height: 16,
                rel_rotation: 0,
                default_config: &[],
            },
            DefaultMachineTemplate {
                class_path: "/Game/Blueprints/Machines/BPO_ElevatorFiller.BPO_ElevatorFiller_C",
                rel_x: 0,
                rel_y: -18,
                rel_height: 16,
                rel_rotation: 1,
                default_config: &[],
            },
            DefaultMachineTemplate {
                class_path: "/Game/Blueprints/Machines/BPO_ElevatorFiller.BPO_ElevatorFiller_C",
                rel_x: 18,
                rel_y: 0,
                rel_height: 16,
                rel_rotation: 2,
                default_config: &[],
            },
            DefaultMachineTemplate {
                class_path: "/Game/Blueprints/Machines/BPO_ElevatorFiller.BPO_ElevatorFiller_C",
                rel_x: 0,
                rel_y: 18,
                rel_height: 16,
                rel_rotation: 3,
                default_config: &[],
            },
        ],
        "BPO_StationTurretBlock_01" => &[
            DefaultMachineTemplate {
                class_path: "/Game/Blueprints/Machines/Weapons/BPO_StationTurret_01.BPO_StationTurret_01_C",
                rel_x: 0,
                rel_y: 0,
                rel_height: 12,
                rel_rotation: 0,
                default_config: &[],
            },
            DefaultMachineTemplate {
                class_path: "/Game/Blueprints/Machines/Weapons/BPO_StationTurret_01B.BPO_StationTurret_01B_C",
                rel_x: 0,
                rel_y: 0,
                rel_height: -8,
                rel_rotation: 0,
                default_config: &[],
            },
        ],
        "BPO_Dock" => &[DefaultMachineTemplate {
            class_path: "/Game/Blueprints/Machines/Docks/BPO_StationBlockDock.BPO_StationBlockDock_C",
            rel_x: 16,
            rel_y: 0,
            rel_height: 0,
            rel_rotation: 2,
            default_config: EMPTY_STATION_DOCK_CONFIG,
        }],
        "BPO_Dock_2" => &[DefaultMachineTemplate {
            class_path: "/Game/Blueprints/Machines/Docks/BPO_IndustrialDock.BPO_IndustrialDock_C",
            rel_x: 64,
            rel_y: 0,
            rel_height: 0,
            rel_rotation: 2,
            default_config: EMPTY_INDUSTRIAL_DOCK_CONFIG,
        }],
        "BPO_MiningDroneBayBlock" => &[DefaultMachineTemplate {
            class_path: "/Game/Blueprints/Machines/BPO_MiningDroneBay.BPO_MiningDroneBay_C",
            rel_x: 0,
            rel_y: 0,
            rel_height: 0,
            rel_rotation: 0,
            default_config: EMPTY_MINING_CONFIG,
        }],
        "BPO_MiningDroneBayBlock_2" => &[DefaultMachineTemplate {
            class_path: "/Game/Blueprints/Machines/BPO_MiningDroneBay_2.BPO_MiningDroneBay_2_C",
            rel_x: 0,
            rel_y: 0,
            rel_height: 0,
            rel_rotation: 0,
            default_config: EMPTY_MINING_CONFIG,
        }],
        "BPO_SolarPanelBlock" => &[DefaultMachineTemplate {
            class_path: "/Game/Blueprints/Machines/BPO_SolarPanel.BPO_SolarPanel_C",
            rel_x: 0,
            rel_y: 0,
            rel_height: 0,
            rel_rotation: 0,
            default_config: &[],
        }],
        "BPO_SolarPanelBlock_02" => &[DefaultMachineTemplate {
            class_path: "/Game/Blueprints/Machines/BPO_SolarPanel_02.BPO_SolarPanel_02_C",
            rel_x: 0,
            rel_y: 0,
            rel_height: 0,
            rel_rotation: 0,
            default_config: &[],
        }],
        "BPO_SolarPanelBlock_03" => &[DefaultMachineTemplate {
            class_path: "/Game/Blueprints/Machines/BPO_SolarPanel_03.BPO_SolarPanel_03_C",
            rel_x: 0,
            rel_y: 0,
            rel_height: 0,
            rel_rotation: 0,
            default_config: &[],
        }],
        "BPO_DeepSpaceObservatory" => &[DefaultMachineTemplate {
            class_path: "/Game/Blueprints/Machines/BPO_DeepSpaceObservatoryMachine.BPO_DeepSpaceObservatoryMachine_C",
            rel_x: -32,
            rel_y: 0,
            rel_height: 0,
            rel_rotation: 0,
            default_config: EMPTY_OBSERVATORY_CONFIG,
        }],
        "BPO_ShipyardCore" => &[DefaultMachineTemplate {
            class_path: "/Game/Blueprints/Machines/Docks/BPO_ShipyardBlockDock.BPO_ShipyardBlockDock_C",
            rel_x: 16,
            rel_y: 0,
            rel_height: 0,
            rel_rotation: 2,
            default_config: EMPTY_SHIPYARD_DOCK_CONFIG,
        }],
        "BPO_ShipyardCore_02" => &[DefaultMachineTemplate {
            class_path: "/Game/Blueprints/Machines/Docks/BPO_ShipyardBlockDock_02.BPO_ShipyardBlockDock_02_C",
            rel_x: 32,
            rel_y: 0,
            rel_height: 0,
            rel_rotation: 2,
            default_config: EMPTY_SHIPYARD_DOCK_CONFIG,
        }],
        _ => &[],
    }
}
