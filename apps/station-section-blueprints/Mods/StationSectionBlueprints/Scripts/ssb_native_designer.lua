local native = require("ssb_native")

local M = {}

local STATION_FRAME_TYPE = 0
local DEFAULT_OBJECT_FLAGS

local function is_cdo(object)
    if not native.is_valid(object) then
        return true
    end
    local full_name = native.full_name(object)
    if full_name:find("Default__", 1, true) then
        return true
    end
    DEFAULT_OBJECT_FLAGS = DEFAULT_OBJECT_FLAGS
        or (EObjectFlags.RF_ClassDefaultObject | EObjectFlags.RF_ArchetypeObject)
    local ok, flagged = pcall(function()
        return object:HasAnyFlags(DEFAULT_OBJECT_FLAGS)
    end)
    return not ok or flagged == true
end

local function is_live(object)
    return native.is_valid(object) and not is_cdo(object)
end

local function ensure_station(designer)
    local ok, frame_type = pcall(function()
        return designer:GetBlueprintType()
    end)
    if not ok then
        return nil, "blueprint_type_unavailable"
    end
    if frame_type ~= STATION_FRAME_TYPE then
        return nil, "station_only"
    end
    return true
end

local function valid_utf8(text)
    local index = 1
    while index <= #text do
        local first = text:byte(index)
        if first < 0x80 then
            index = index + 1
        else
            local count, minimum, codepoint
            if first >= 0xC2 and first <= 0xDF then
                count, minimum, codepoint = 2, 0x80, first - 0xC0
            elseif first >= 0xE0 and first <= 0xEF then
                count, minimum, codepoint = 3, 0x800, first - 0xE0
            elseif first >= 0xF0 and first <= 0xF4 then
                count, minimum, codepoint = 4, 0x10000, first - 0xF0
            else
                return false
            end
            if index + count - 1 > #text then return false end
            for offset = 1, count - 1 do
                local byte = text:byte(index + offset)
                if not byte or byte < 0x80 or byte > 0xBF then return false end
                codepoint = codepoint * 0x40 + byte - 0x80
            end
            if codepoint < minimum or codepoint > 0x10FFFF
                or (codepoint >= 0xD800 and codepoint <= 0xDFFF) then
                return false
            end
            index = index + count
        end
    end
    return true
end

local function valid_slot(slot)
    if type(slot) ~= "string" or #slot == 0 or #slot > 180 then
        return false
    end
    if slot:find("\\", 1, true) or slot:find("..", 1, true)
        or slot:find("//", 1, true) or slot:sub(1, 1) == "/"
        or slot:sub(-1) == "/" or slot:find('[<>:"|?*]') then
        return false
    end
    for index = 1, #slot do
        local byte = slot:byte(index)
        if byte < 32 or byte == 127 then return false end
    end
    return valid_utf8(slot)
end

local function gameplay_statics()
    local class = native.find_type("/Script/Engine.GameplayStatics")
    if not class then
        return nil
    end
    return class:GetCDO()
end

local CONTROLLER_CLASSES = {
    "BP_PlayerController_C",
    "BP_DesignerController_C",
}

local function inspect_controller_candidates(visitor)
    if type(FindAllOf) == "function" then
        local seen = {}
        for _, class_name in ipairs(CONTROLLER_CLASSES) do
            local ok, objects = pcall(FindAllOf, class_name)
            if ok and type(objects) == "table" then
                for _, controller in ipairs(objects) do
                    if native.is_valid(controller) then
                        local addr_ok, address = pcall(function()
                            return controller:GetAddress()
                        end)
                        local key = addr_ok and address or controller
                        if not seen[key] then
                            seen[key] = true
                            visitor(controller)
                        end
                    end
                end
            end
        end
        return true
    end
    if type(ForEachUObject) == "function" then
        ForEachUObject(visitor)
        return true
    end
    return false
end

function M.find_session()
    local sessions = {}
    local session_error
    inspect_controller_candidates(function(controller)
        local controller_class = native.class_name(controller)
        if controller_class ~= "BP_PlayerController_C" and controller_class ~= "BP_DesignerController_C" then
            return
        end
        if is_cdo(controller) then
            return
        end
        local pawn_ok, pawn = pcall(function()
            return controller.Pawn
        end)
        if not pawn_ok or not is_live(pawn) or native.class_name(pawn) ~= "BP_DesignerPawn_C" then
            return
        end
        local component_ok, component = pcall(function()
            return pawn.BPC_Designer
        end)
        if not component_ok or not is_live(component) then
            session_error = "invalid_designer_component"
            return
        end
        local designer_ok, designer = pcall(function()
            return component.Designer
        end)
        if not designer_ok or not is_live(designer) then
            session_error = "invalid_session_designer"
            return
        end
        local owner_ok, owner = pcall(function()
            return designer.Controller
        end)
        if not owner_ok or not is_live(owner) or owner:GetAddress() ~= controller:GetAddress() then
            session_error = "designer_controller_mismatch"
            return
        end
        local hud_ok, hud = pcall(function()
            return pawn.DesignerHUD
        end)
        local live_hud = hud_ok and is_live(hud) and hud or nil
        -- In Main Sequence, WBP_DesignerHUD_C is persistent on GameInstance and Collapsed while in world mode.
        -- Guard against stale/inactive DesignerPawn references unless HUD is actually visible (or mock has no GetVisibility).
        if live_hud then
            local ok_vis, vis = pcall(function() return live_hud:GetVisibility() end)
            if ok_vis and (vis == 1 or vis == 2) then
                return
            end
        end
        sessions[#sessions + 1] = {
            controller = controller,
            pawn = pawn,
            component = component,
            designer = designer,
            hud = live_hud,
        }
    end)
    -- Standalone Designer fallback: locate visible WBP_DesignerHUD_C (held persistently on GameInstance)
    -- or live BP_DesignerPawn_C whose DesignerHUD is visible in viewport.
    if #sessions == 0 and type(FindAllOf) == "function" then
        local function hud_is_visible(hud)
            if not is_live(hud) then return false end
            local ok_vp, in_vp = pcall(function() return hud:IsInViewport() end)
            local ok_vis, vis = pcall(function() return hud:GetVisibility() end)
            return ok_vp and in_vp == true and ok_vis and vis ~= 1 and vis ~= 2
        end

        local ok_huds, huds = pcall(FindAllOf, "WBP_DesignerHUD_C")
        local active_hud = nil
        if ok_huds and type(huds) == "table" then
            for _, h in ipairs(huds) do
                if hud_is_visible(h) then
                    active_hud = h
                    break
                end
            end
        end

        if active_hud then
            local ok_owner, ctrl = pcall(function() return active_hud:GetOwningPlayer() end)
            local pawn = nil
            if ok_owner and is_live(ctrl) then
                local ok_p, p = pcall(function() return ctrl.Pawn end)
                if ok_p and is_live(p) and native.class_name(p) == "BP_DesignerPawn_C" then
                    pawn = p
                end
            end
            if not pawn then
                local ok_pawns, pawns = pcall(FindAllOf, "BP_DesignerPawn_C")
                if ok_pawns and type(pawns) == "table" then
                    for _, p in ipairs(pawns) do
                        if is_live(p) then
                            pawn = p
                            break
                        end
                    end
                end
            end
            if pawn then
                local comp_ok, comp = pcall(function() return pawn.BPC_Designer end)
                local des_ok, des = pcall(function() return comp_ok and is_live(comp) and comp.Designer or nil end)
                if des_ok and is_live(des) then
                    if not (ok_owner and is_live(ctrl)) then
                        local c_ok, c = pcall(function() return des.Controller end)
                        if c_ok and is_live(c) then ctrl = c end
                    end
                    if not is_live(ctrl) then
                        local c_ok, c = pcall(function() return pawn:GetController() end)
                        if c_ok and is_live(c) then ctrl = c end
                    end
                    if is_live(ctrl) then
                        sessions[#sessions + 1] = {
                            controller = ctrl,
                            pawn = pawn,
                            component = comp,
                            designer = des,
                            hud = active_hud,
                        }
                    end
                end
            end
        end
    end
    if #sessions > 1 then
        return nil, "multiple_designer_sessions"
    end
    if #sessions == 0 then
        return nil, session_error or "no_designer_session"
    end
    return sessions[1]
end

function M.find_designer()
    local session, session_error = M.find_session()
    if not session then
        return nil, session_error
    end
    return session.designer
end

local function is_instance_of(object, class_path)
    if not native.is_valid(object) then
        return false
    end
    local short_expected = tostring(class_path):match("([^.]+)$")
    if short_expected and native.class_name(object) == short_expected then
        return true
    end
    local cls = native.find_type(class_path)
    if cls then
        local ok, result = pcall(function()
            return object:IsA(cls)
        end)
        if ok and type(result) == "boolean" then
            return result
        end
    end
    local ok_str, result_str = pcall(function()
        return object:IsA(class_path)
    end)
    if ok_str and type(result_str) == "boolean" then
        return result_str
    end
    -- In unit-test mocks without IsA, treat as compatible if method is absent.
    local ok_has, fn = pcall(function() return object.IsA end)
    if not ok_has or fn == nil then
        return true
    end
    return false
end

local function read_block_object(block)
    if not is_live(block) then return nil end
    local ok, id, cls, transform, palette_id = pcall(function()
        return block.ID, block:GetClass(), block.GridTransform, block.PaletteID
    end)
    if not ok or type(id) ~= "number" or not native.is_valid(cls) or transform == nil then
        return nil
    end
    local ok_t, gx, gy, height, rot = pcall(function()
        return transform.GridLocation.X, transform.GridLocation.Y, transform.Height, transform.GridRotation
    end)
    if not ok_t or type(gx) ~= "number" or type(gy) ~= "number" or type(height) ~= "number" or type(rot) ~= "number" then
        return nil
    end
    return {
        id = id,
        class_name = native.short_name(cls),
        gx = gx,
        gy = gy,
        height = height,
        rot = rot % 4,
        palette_id = type(palette_id) == "number" and palette_id or 0,
    }
end

local function read_blueprint_entry(entry)
    if type(entry) ~= "table" and type(entry) ~= "userdata" then return nil end
    local ok, id, cls, transform, palette_id = pcall(function()
        return entry.BlockID, entry.Class, entry.Transform, entry.PaletteID
    end)
    if not ok or type(id) ~= "number" or not native.is_valid(cls) or transform == nil then
        return nil
    end
    local ok_t, gx, gy, height, rot = pcall(function()
        return transform.GridLocation.X, transform.GridLocation.Y, transform.Height, transform.GridRotation
    end)
    if not ok_t or type(gx) ~= "number" or type(gy) ~= "number" or type(height) ~= "number" or type(rot) ~= "number" then
        return nil
    end
    return {
        id = id,
        class_name = native.short_name(cls),
        gx = gx,
        gy = gy,
        height = height,
        rot = rot % 4,
        palette_id = type(palette_id) == "number" and palette_id or 0,
    }
end

local function read_array_items(array_obj, max_count)
    local items = {}
    if array_obj == nil then return nil end
    local ok_fe = pcall(function()
        array_obj:ForEach(function(_, elem)
            if #items >= max_count then return true end
            local ok_get, val = pcall(function()
                if type(elem) == "userdata" then
                    local g_ok, inner = pcall(function() return elem:Get() end)
                    if g_ok and inner ~= nil then return inner end
                end
                return elem
            end)
            if ok_get and val ~= nil then
                items[#items + 1] = val
            end
        end)
    end)
    if ok_fe then return items end
    local ok_len, count = pcall(function() return #array_obj end)
    if not ok_len or type(count) ~= "number" then return nil end
    local limit = math.min(count, max_count)
    for index = 1, limit do
        local ok_at, raw = pcall(function() return array_obj[index] end)
        if ok_at and raw ~= nil then
            local val = raw
            if type(raw) == "userdata" then
                local g_ok, inner = pcall(function() return raw:Get() end)
                if g_ok and inner ~= nil then val = inner end
            end
            items[#items + 1] = val
        end
    end
    return items
end

local function empty_temporary_blueprint_return(blueprint)
    -- Called strictly inside post-hook on GetBlueprintForSaving's temporary by-value ReturnValue
    -- AFTER reading/saving its data, so UE4SS 4.0.0's GetNonTrivialLocal marshals 0-byte arrays and never crashes.
    pcall(function()
        if blueprint.Screenshot and blueprint.Screenshot.GreyscaleValues then
            blueprint.Screenshot.GreyscaleValues:Empty()
        end
    end)
    for _, field in ipairs({ "Blocks", "Connectors", "Machines", "ColourPalettes" }) do
        pcall(function()
            local arr = blueprint[field]
            if arr ~= nil then arr:Empty() end
        end)
    end
end

local function normalize_block_class(name)
    if type(name) ~= "string" then return "" end
    local s = name:gsub("_C$", "")
    s = s:gsub("^BPO_", ""):gsub("^BP_", "")
    return s
end

local function world_to_grid_local(origin, rot, world)
    local yaw = math.rad(rot and (rot.Yaw or 0) or 0)
    local pitch = math.rad(rot and (rot.Pitch or 0) or 0)
    local roll = math.rad(rot and (rot.Roll or 0) or 0)
    local sp, cp = math.sin(pitch), math.cos(pitch)
    local sy, cy = math.sin(yaw), math.cos(yaw)
    local sr, cr = math.sin(roll), math.cos(roll)
    local dx = (world.X or 0) - (origin.X or 0)
    local dy = (world.Y or 0) - (origin.Y or 0)
    local dz = (world.Z or 0) - (origin.Z or 0)
    local x = cp * cy * dx + cp * sy * dy + sp * dz
    local y = (cy * sp * sr - sy * cr) * dx + (sy * sp * sr + cy * cr) * dy - cp * sr * dz
    local z = -(cy * sp * cr + sy * sr) * dx - (sy * sp * cr - cy * sr) * dy + cp * cr * dz
    return { gx = x / 400.0, gy = y / 400.0, height = z / 400.0 }
end

local function is_active_designer_session(designer)
    if not is_live(designer) then return false end
    -- In live UE4SS runtime (where FindAllOf exists), require an active visible Designer session matching this exact
    -- Designer instance. Calling GetBlueprintForSaving on a persistent Designer after exit dereferences NULL+0x968!
    if type(FindAllOf) ~= "function" then
        return true
    end
    local session = M.find_session()
    if not session or not is_live(session.designer) then
        return false
    end
    local ok_a, target_addr = pcall(function() return designer:GetAddress() end)
    local ok_b, active_addr = pcall(function() return session.designer:GetAddress() end)
    return ok_a and ok_b and target_addr ~= nil and target_addr == active_addr
end

local function get_singleton_hooks()
    local reg = _G.__SSB_SingletonHooks
    if not reg then
        reg = {}
        _G.__SSB_SingletonHooks = reg
    end
    return reg
end

local function ensure_save_hook_singleton()
    if type(RegisterHook) ~= "function" then
        return nil, "blueprint_hook_registration_failed"
    end
    local hook_path = "/Script/MainSequence.Designer:GetBlueprintForSaving"
    local getter = native.find_type(hook_path)
    if not getter or native.full_name(getter) ~= "Function " .. hook_path then
        return nil, "blueprint_getter_unavailable"
    end
    local reg = get_singleton_hooks()
    local slot = reg.save
    -- Register ONCE per RegisterHook identity (never repeatedly RegisterHook/UnregisterHook in UE4SS 4.0.0,
    -- which corrupts Lua callback registry refs and causes "Ref was not function" / 0x18 crashes).
    if slot and slot.register_fn == RegisterHook then
        return slot
    end
    slot = {
        register_fn = RegisterHook,
        path = hook_path,
        active = false,
        handler = nil,
    }
    local function pre_noop() end
    local function post_dispatch(self, return_param, include_machines)
        if not slot.active or type(slot.handler) ~= "function" then
            return
        end
        slot.handler(self, return_param, include_machines)
    end
    -- Pin callback closures on the persistent singleton slot so Lua GC never collects them.
    slot.pre_fn = pre_noop
    slot.post_fn = post_dispatch
    local reg_ok, pre_id, post_id = pcall(RegisterHook, hook_path, pre_noop, post_dispatch)
    if not reg_ok or type(pre_id) ~= "number" or type(post_id) ~= "number" then
        return nil, "blueprint_hook_registration_failed"
    end
    slot.pre_id = pre_id
    slot.post_id = post_id
    reg.save = slot
    return slot
end

local function capture_blocks_via_safe_hook(designer)
    if type(RegisterHook) ~= "function" then
        return nil
    end
    if not is_active_designer_session(designer) then
        return nil
    end
    local ok_p_field, previews_arr = pcall(function() return designer.PlacementPreviews end)
    if ok_p_field and previews_arr ~= nil then
        local ok_prev, preview_count = pcall(function() return #previews_arr end)
        if not ok_prev or type(preview_count) ~= "number" or preview_count > 0 then
            return nil
        end
    end
    local slot = ensure_save_hook_singleton()
    if not slot then
        return nil
    end
    local captured = nil
    local triggered = false
    slot.handler = function(self, return_param, _)
        if triggered then return end
        local bp_ok, bp = pcall(function() return return_param:Get() end)
        local ok_t, target = pcall(function() return self:Get() end)
        if not ok_t or not is_live(target) or target:GetAddress() ~= designer:GetAddress() then
            return
        end
        triggered = true
        pcall(function()
            if not bp_ok or bp == nil then return end
            local raw_entries = read_array_items(bp.Blocks, 65536)
            local list = {}
            if raw_entries then
                for _, entry in ipairs(raw_entries) do
                    local parsed = read_blueprint_entry(entry)
                    if parsed then list[#list + 1] = parsed end
                end
            end
            captured = list
        end)
        -- Unconditional finally cleanup: ALWAYS empty temporary return arrays even on error paths!
        if bp_ok and bp ~= nil then
            empty_temporary_blueprint_return(bp)
        end
    end
    slot.active = true
    pcall(function() designer:GetBlueprintForSaving(false) end)
    slot.active = false
    slot.handler = nil
    return captured
end

-- Reads live station blocks (committed + pending) safely without triggering UE4SS 4.0.0's GreyscaleValues crash:
-- 1) Frame.BuildingBlocks when populated;
-- 2) UnattachedBlueprint.Blocks for standalone Designer;
-- 3) One-shot post-hook on GetBlueprintForSaving(false) (ONLY when options.allow_save_hook ~= false AND
--    Designer is in an active visible session with #PlacementPreviews == 0).
function M.snapshot_frame_blocks(designer, options)
    options = options or {}
    if not is_live(designer) then
        return nil, "invalid_designer"
    end
    local station, station_error = ensure_station(designer)
    if not station then
        return nil, station_error
    end

    -- 1. Live attached station frame: BuildingFrame.BuildingBlocks (if non-empty)
    local ok_frame, frame = pcall(function() return designer.Frame end)
    if ok_frame and is_live(frame) then
        local ok_arr, blocks_arr = pcall(function() return frame.BuildingBlocks end)
        if ok_arr and blocks_arr ~= nil then
            local raw_items = read_array_items(blocks_arr, 65536)
            if raw_items and #raw_items > 0 then
                local result = {}
                for _, block in ipairs(raw_items) do
                    local parsed = read_block_object(block)
                    if parsed then
                        result[#result + 1] = parsed
                    end
                end
                if #result > 0 then
                    return result
                end
            end
        end
    end

    -- 2. Standalone Designer: Designer.UnattachedBlueprint.Blocks (lazy StructProperty userdata, never touches Screenshot)
    local ok_unattached, unattached_blocks = pcall(function()
        return designer.UnattachedBlueprint and designer.UnattachedBlueprint.Blocks
    end)
    if ok_unattached and unattached_blocks ~= nil then
        local raw_entries = read_array_items(unattached_blocks, 65536)
        if raw_entries and #raw_entries > 0 then
            local result = {}
            for _, entry in ipairs(raw_entries) do
                local parsed = read_blueprint_entry(entry)
                if parsed then
                    result[#result + 1] = parsed
                end
            end
            if #result > 0 then
                return result
            end
        end
    end

    -- 3. Attached Designer (where Frame.BuildingBlocks is 0 in-game): safe post-hook snapshot with emptied return copy
    if options.allow_save_hook ~= false then
        local hook_blocks = capture_blocks_via_safe_hook(designer)
        if type(hook_blocks) == "table" then
            return hook_blocks
        end
        -- On an attached station where Frame.BuildingBlocks was empty and live RegisterHook is available,
        -- failing capture_blocks_via_safe_hook means we CANNOT prove the station is empty — fail closed!
        if ok_frame and is_live(frame) and type(RegisterHook) == "function" then
            return nil, "host_snapshot_hook_failed"
        end
    end

    -- Empty canvas fallback (standalone empty UnattachedBlueprint, or lightweight allow_save_hook=false query)
    if (ok_frame and is_live(frame)) or (ok_unattached and unattached_blocks ~= nil) then
        return {}
    end
    return nil, "frame_blocks_unavailable"
end

function M.is_block_actor(actor)
    if not is_live(actor) then return false end
    if is_instance_of(actor, "/Script/MainSequence.BuildingBlock") then
        return true
    end
    local ok_cls, block_class = pcall(function() return actor.BlockClass end)
    if ok_cls and native.is_valid(block_class) then
        return true
    end
    return false
end

-- 4-tier resilient block ID resolution (works for committed, pending, and standalone Designer actors):
-- Tier 1: actor:GetSimulationObject() if valid
-- Tier 2: Direct Actor pointer match inside Frame.BuildingBlocks
-- Tier 3: Match (BlockClass / BP_ class, actor.GridTransform) against snapshot_frame_blocks
-- Tier 4: Match actor:K2_GetActorLocation() converted to station grid coords against snapshot_frame_blocks
function M.block_id_for_actor(designer, actor, cached_blocks)
    if not native.is_valid(designer) or not native.is_valid(actor) then
        return nil, "invalid_designer_or_actor"
    end
    if is_cdo(designer) or is_cdo(actor) then
        return nil, "default_object_rejected"
    end
    if not M.is_block_actor(actor) then
        return nil, "not_building_block_actor"
    end
    local station, station_error = ensure_station(designer)
    if not station then
        return nil, station_error
    end

    local ok_addr, actor_addr = pcall(function() return actor:GetAddress() end)
    local ok_frame, frame = pcall(function() return designer.Frame end)
    local live_frame = ok_frame and is_live(frame) and frame or nil

    -- Tier 1: actor:GetSimulationObject() when populated
    local ok_sim, simulation = pcall(function() return actor:GetSimulationObject() end)
    if ok_sim and is_live(simulation) and is_instance_of(simulation, "/Script/MainSequence.BuildingBlockObject") then
        local ok_id, id = pcall(function() return simulation.ID end)
        if ok_id and type(id) == "number" and id > 0 and id % 1 == 0 then
            if not live_frame then
                return id
            end
            local ok_sf, sim_frame = pcall(function() return simulation:GetFrame() end)
            if ok_sf and is_live(sim_frame) and sim_frame:GetAddress() == live_frame:GetAddress() then
                return id
            end
        end
    end

    -- Tier 2: Direct Actor address match on Frame.BuildingBlocks (when populated)
    if live_frame and ok_addr and actor_addr then
        local ok_arr, blocks_arr = pcall(function() return live_frame.BuildingBlocks end)
        if ok_arr and blocks_arr ~= nil then
            local raw_items = read_array_items(blocks_arr, 65536)
            if raw_items then
                for _, block in ipairs(raw_items) do
                    if is_live(block) then
                        local ok_ba, ba = pcall(function() return block.Actor end)
                        if ok_ba and is_live(ba) then
                            local ok_ba_addr, ba_addr = pcall(function() return ba:GetAddress() end)
                            if ok_ba_addr and ba_addr == actor_addr then
                                local ok_id, id = pcall(function() return block.ID end)
                                if ok_id and type(id) == "number" and id > 0 and id % 1 == 0 then
                                    return id
                                end
                            end
                        end
                    end
                end
            end
        end
    end

    local blocks = cached_blocks or M.snapshot_frame_blocks(designer)
    if not blocks or #blocks == 0 then
        return nil, "block_id_unavailable"
    end

    local want_norm_cls = ""
    local ok_cls, block_class = pcall(function() return actor.BlockClass end)
    if ok_cls and native.is_valid(block_class) then
        want_norm_cls = normalize_block_class(native.short_name(block_class))
    else
        want_norm_cls = normalize_block_class(native.class_name(actor))
    end

    -- Tier 3: Match actor.GridTransform against snapshot_frame_blocks (normalized BP_/BPO_ class, then exact coord fallback)
    local ok_gt, gt = pcall(function() return actor.GridTransform end)
    if ok_gt and gt ~= nil then
        local ok_coords, ax, ay, ah, arot = pcall(function()
            return gt.GridLocation.X, gt.GridLocation.Y, gt.Height, gt.GridRotation
        end)
        if ok_coords and type(ax) == "number" and type(ay) == "number" and type(ah) == "number" and type(arot) == "number" then
            local want_rot = arot % 4
            local exact_id, coord_id = nil, nil
            local exact_cnt, coord_cnt = 0, 0
            for _, entry in ipairs(blocks) do
                if entry.gx == ax and entry.gy == ay and entry.height == ah and (entry.rot % 4) == want_rot then
                    coord_id = entry.id
                    coord_cnt = coord_cnt + 1
                    if want_norm_cls ~= "" and normalize_block_class(entry.class_name) == want_norm_cls then
                        exact_id = entry.id
                        exact_cnt = exact_cnt + 1
                    end
                end
            end
            if exact_cnt == 1 then return exact_id end
            if coord_cnt == 1 then return coord_id end
        end
    end

    -- Tier 4: Compute grid coordinates directly from K2_GetActorLocation() (immune to opaque GridTransform struct!)
    -- Try Designer-local (0,0,0) origin first (verified from UDesigner::UpdatePreview), then Frame.Actor transform.
    local ok_loc, loc = pcall(function() return actor:K2_GetActorLocation() end)
    if ok_loc and loc ~= nil then
        local ok_xyz, wx, wy, wz = pcall(function() return loc.X, loc.Y, loc.Z end)
        if ok_xyz and type(wx) == "number" and type(wy) == "number" and type(wz) == "number" then
            local transforms = {
                { origin = { X = 0, Y = 0, Z = 0 }, rotation = { Yaw = 0, Pitch = 0, Roll = 0 } },
            }
            local frame_tf = M.frame_actor_transform(designer)
            if frame_tf and not frame_tf.standalone then
                transforms[#transforms + 1] = frame_tf
            end
            for _, tf in ipairs(transforms) do
                local g = world_to_grid_local(tf.origin, tf.rotation, { X = wx, Y = wy, Z = wz })
                local best_id, best_dist = nil, 0.75
                for _, entry in ipairs(blocks) do
                    local cls_ok = want_norm_cls == "" or normalize_block_class(entry.class_name) == want_norm_cls
                    if cls_ok then
                        local dx = entry.gx - g.gx
                        local dy = entry.gy - g.gy
                        local dh = entry.height - g.height
                        local dist = math.sqrt(dx * dx + dy * dy + dh * dh)
                        if dist < best_dist then
                            best_dist = dist
                            best_id = entry.id
                        end
                    end
                end
                if best_id then return best_id end
            end
        end
    end

    return nil, "block_id_unavailable"
end

function M.snapshot_preview_blocks(designer)
    if not is_live(designer) then return nil end
    local ok_arr, previews = pcall(function() return designer.PlacementPreviews end)
    if not ok_arr or previews == nil then return nil end
    local items = read_array_items(previews, 4096)
    if not items or #items == 0 then return {} end
    local result = {}
    for index, preview in ipairs(items) do
        local preview_actor = nil
        local ok_pa, pa = pcall(function() return preview.Actor end)
        if ok_pa and is_live(pa) then
            preview_actor = pa
        elseif is_live(preview) then
            preview_actor = preview
        end

        local cls_name = nil
        local ok_cls, cls = pcall(function() return preview.Class end)
        if ok_cls and native.is_valid(cls) then
            cls_name = native.short_name(cls)
        end
        if not cls_name then
            local ok_bcls, bcls = pcall(function() return preview.BlockClass end)
            if ok_bcls and native.is_valid(bcls) then
                cls_name = native.short_name(bcls)
            end
        end
        if not cls_name and preview_actor then
            cls_name = native.class_name(preview_actor)
        end

        local gx, gy, h, rot = nil, nil, nil, nil
        -- Prefer Designer-local Actor world transform when available (always reflects live CursorGridTransform offset!),
        -- otherwise fall back to preview.GridTransform + designer.CursorGridTransform.
        if preview_actor then
            local ok_loc, loc, arot = pcall(function()
                return preview_actor:K2_GetActorLocation(), preview_actor:K2_GetActorRotation()
            end)
            if ok_loc and loc ~= nil and arot ~= nil then
                local ok_xyz, wx, wy, wz, wyaw = pcall(function()
                    return loc.X, loc.Y, loc.Z, arot.Yaw
                end)
                if ok_xyz and type(wx) == "number" and type(wy) == "number" and type(wz) == "number" and type(wyaw) == "number" then
                    gx = math.floor(wx / 400.0 + 0.5)
                    gy = math.floor(wy / 400.0 + 0.5)
                    h = math.floor(wz / 400.0 + 0.5)
                    rot = math.floor(((wyaw % 360) + 45) / 90) % 4
                end
            end
        end

        if gx == nil then
            local ok_gt, gt = pcall(function() return preview.GridTransform end)
            if ok_gt and gt ~= nil then
                local ok_t, tx, ty, th, trot = pcall(function()
                    return gt.GridLocation.X, gt.GridLocation.Y, gt.Height, gt.GridRotation
                end)
                if ok_t and type(tx) == "number" and type(ty) == "number" and type(th) == "number" and type(trot) == "number" then
                    local cx, cy, ch = 0, 0, 0
                    if #items > 1 then
                        local ok_c, cgt = pcall(function() return designer.CursorGridTransform end)
                        if ok_c and cgt ~= nil then
                            local ok_cc, cgx, cgy, cgh = pcall(function()
                                return cgt.GridLocation.X, cgt.GridLocation.Y, cgt.Height
                            end)
                            if ok_cc and type(cgx) == "number" and type(cgy) == "number" and type(cgh) == "number" then
                                cx, cy, ch = cgx, cgy, cgh
                            end
                        end
                    end
                    gx, gy, h, rot = tx + cx, ty + cy, th + ch, trot % 4
                end
            end
        end

        if cls_name and type(gx) == "number" and type(gy) == "number" and type(h) == "number" and type(rot) == "number" then
            result[#result + 1] = {
                id = -index,
                class_name = cls_name,
                gx = gx,
                gy = gy,
                height = h,
                rot = rot % 4,
                palette_id = 0,
            }
        end
    end
    return result
end

-- Reads Designer's lightweight BlueprintStats / FrameBlueprintCost signature to detect pending edits
-- before Apply Changes commits them to Frame.BuildingBlocks (zero GetBlueprintForSaving calls).
function M.designer_stats_signature(designer)
    if not is_live(designer) then return nil end
    local parts = {}
    local ok_stats, stats = pcall(function() return designer.BlueprintStats end)
    if ok_stats and stats ~= nil then
        for _, field in ipairs({ "Mass", "Hull", "TotalBlocks", "BlockCount", "MachineCount", "Weight", "Volume" }) do
            local ok_f, val = pcall(function() return stats[field] end)
            if ok_f and (type(val) == "number" or type(val) == "boolean") then
                parts[#parts + 1] = field .. "=" .. tostring(val)
            end
        end
    end
    local ok_cost, cost = pcall(function() return designer.FrameBlueprintCost end)
    if ok_cost and cost ~= nil then
        local ok_len, len = pcall(function() return #cost end)
        if ok_len and type(len) == "number" then
            parts[#parts + 1] = "costLen=" .. tostring(len)
        end
    end
    if #parts == 0 then return nil end
    return table.concat(parts, "|")
end

-- Synchronizes an authoritative Lua selection list back into native Designer.SelectedActors AND
-- updates each BuildingBlock's native SetMultiSelected(true/false) highlight so every selected block lights up.
-- Does NOT force SetDesignerTool(SELECT), allowing seamless Shift/Alt multi-select in normal DEFAULT mode.
function M.sync_selection_actors(designer, actors, _, deselected_actors)
    if not is_live(designer) then return nil, "invalid_designer" end
    local live_actors = {}
    local seen = {}
    for _, actor in ipairs(actors or {}) do
        if is_live(actor) then
            local ok_a, addr = pcall(function() return actor:GetAddress() end)
            if ok_a and addr and not seen[addr] then
                seen[addr] = true
                live_actors[#live_actors + 1] = actor
            end
        end
    end
    for _, old in ipairs(deselected_actors or {}) do
        if is_live(old) then
            local ok_a, addr = pcall(function() return old:GetAddress() end)
            if not (ok_a and addr and seen[addr]) then
                pcall(function() old:SetMultiSelected(false) end)
                pcall(function() old:SetSelected(false) end)
            end
        end
    end
    pcall(function() designer:ResetSelection() end)
    local applied = 0
    for _, actor in ipairs(live_actors) do
        local ok = pcall(function() designer:AddBlockToSelection(actor) end)
        pcall(function() actor:SetMultiSelected(true) end)
        if ok then applied = applied + 1 end
    end
    return live_actors, applied
end

local function try_resolve_block_actor(candidate)
    if not is_live(candidate) then return nil end
    if M.is_block_actor(candidate) then
        return candidate
    end
    -- Designer.ViewTarget is USceneComponent* (ExteriorComponent/InteriorComponent of a BuildingBlock);
    -- unwrap via ActorComponent:GetOwner() to recover the owning BuildingBlock actor.
    local ok_owner, owner = pcall(function() return candidate:GetOwner() end)
    if ok_owner and is_live(owner) and M.is_block_actor(owner) then
        return owner
    end
    return nil
end

-- Resolves the currently hovered BuildingBlock actor safely without calling IsInputKeyDown or FKey structs:
-- 1) BP_DesignerPawn.ViewTarget (Blueprint BuildingBlock ref set from LineTraceSingle HitActor)
-- 2) Designer.ViewTarget (USceneComponent* whose GetOwner() is the BuildingBlock, or direct block actor)
function M.hovered_block_actor(session, designer)
    if type(session) == "table" and is_live(session.pawn) then
        local ok_p, pawn_vt = pcall(function() return session.pawn.ViewTarget end)
        if ok_p and pawn_vt ~= nil then
            local resolved = try_resolve_block_actor(pawn_vt)
            if resolved then return resolved end
        end
    end
    local target_designer = designer or (type(session) == "table" and session.designer) or nil
    if is_live(target_designer) then
        local ok_d, des_vt = pcall(function() return target_designer.ViewTarget end)
        if ok_d and des_vt ~= nil then
            local resolved = try_resolve_block_actor(des_vt)
            if resolved then return resolved end
        end
    end
    return nil
end

function M.designer_tool_mode(designer)
    if not is_live(designer) then return nil end
    local ok_prop, prop_tool = pcall(function() return designer.DesignerTool end)
    if ok_prop and type(prop_tool) == "number" then
        return prop_tool
    end
    local ok_fn, fn_tool = pcall(function() return designer:GetDesignerTool() end)
    if ok_fn and type(fn_tool) == "number" then
        return fn_tool
    end
    return nil
end

function M.selected_block_ids(designer)
    if not native.is_valid(designer) then
        return nil, "invalid_designer"
    end
    local selected = designer.SelectedActors
    local count = #selected
    if count > 64 then
        return nil, "selection_limit_exceeded"
    end
    local cached_blocks = nil
    local snapshot_attempted = false
    local ids, seen = {}, {}
    for index = 1, count do
        local actor = selected[index]
        local id, id_error = M.block_id_for_actor(designer, actor, cached_blocks or {})
        if not id and not snapshot_attempted then
            snapshot_attempted = true
            cached_blocks = M.snapshot_frame_blocks(designer)
            if cached_blocks and #cached_blocks > 0 then
                id, id_error = M.block_id_for_actor(designer, actor, cached_blocks)
            end
        end
        if not id then
            return nil, id_error
        end
        if seen[id] then
            return nil, "duplicate_selected_block:" .. tostring(id)
        end
        seen[id] = true
        ids[#ids + 1] = id
    end
    return ids
end

function M.add_block_to_selection(designer, actor)
    local id, id_error = M.block_id_for_actor(designer, actor)
    if not id then
        return nil, id_error
    end
    local before = #designer.SelectedActors
    designer:AddBlockToSelection(actor)
    if #designer.SelectedActors ~= before + 1 then
        return nil, "selection_not_added:" .. tostring(id)
    end
    if designer.SelectedActors[before + 1]:GetAddress() ~= actor:GetAddress() then
        return nil, "selection_actor_mismatch:" .. tostring(id)
    end
    return id
end

function M.toggle_block_in_selection(designer, actor)
    local id, id_error = M.block_id_for_actor(designer, actor)
    if not id then
        return nil, id_error
    end
    local selected = designer.SelectedActors
    local count = #selected
    if count > 65536 then
        return nil, "selection_limit_exceeded"
    end
    local actor_address = actor:GetAddress()
    local selected_index
    local seen = {}
    for index = 1, count do
        local current = selected[index]
        if not is_live(current) then
            return nil, "invalid_selected_actor"
        end
        local address = current:GetAddress()
        if seen[address] then
            return nil, "duplicate_selected_actor"
        end
        seen[address] = true
        if address == actor_address then
            selected_index = index
        end
    end
    if not selected_index then
        local added, add_error = M.add_block_to_selection(designer, actor)
        if not added then
            return nil, add_error
        end
        return { action = "added", id = id, count = #designer.SelectedActors }
    end

    local remaining = {}
    for index = 1, count do
        if index ~= selected_index then
            local current = selected[index]
            local valid_id, valid_error = M.block_id_for_actor(designer, current)
            if not valid_id then
                return nil, valid_error
            end
            remaining[#remaining + 1] = current
        end
    end
    designer:ResetSelection()
    for _, current in ipairs(remaining) do
        local added, add_error = M.add_block_to_selection(designer, current)
        if not added then
            return nil, add_error
        end
    end
    return { action = "removed", id = id, count = #designer.SelectedActors }
end

function M.activate_select_tool(designer, hud)
    if not native.is_valid(designer) then
        return nil, "invalid_designer"
    end
    if is_cdo(designer) then
        return nil, "default_object_rejected"
    end
    local ok_tool, current_tool = pcall(function() return designer:GetDesignerTool() end)
    if ok_tool and current_tool == 1 then
        return true
    end
    -- Direct verified UFunction on /Script/MainSequence.Designer (Build 26885430 probe): SetDesignerTool(1 = SELECT).
    local ok_set = pcall(function()
        designer:SetDesignerTool(1)
    end)
    if ok_set then
        local ok_check, after_tool = pcall(function() return designer:GetDesignerTool() end)
        if ok_check and after_tool == 1 then
            return true
        end
    end
    -- Fallback to HUD SelectToolButton event if SetDesignerTool did not stick.
    if not native.is_valid(hud) or is_cdo(hud) then
        return nil, "select_tool_activation_failed"
    end
    local event_name = "BndEvt__WBP_DesignerHUD_SelectToolButton_K2Node_ComponentBoundEvent_14_OnButtonPressedEvent__DelegateSignature"
    local event
    hud:GetClass():ForEachFunction(function(fn)
        if fn:GetFName():ToString() == event_name then
            event = fn
        end
    end)
    if not event then
        return nil, "select_tool_event_unavailable"
    end
    local parameters = 0
    event:ForEachProperty(function()
        parameters = parameters + 1
        if parameters > 8 then return true end
    end)
    if parameters ~= 0 then
        return nil, "select_tool_event_signature_mismatch"
    end
    hud[event_name](hud)
    if designer:GetDesignerTool() ~= 1 then
        return nil, "select_tool_activation_failed"
    end
    return true
end

function M.remove_selected_blocks(designer)
    if not is_live(designer) then
        return nil, "invalid_designer"
    end
    local selected = designer.SelectedActors
    local actors = read_array_items(selected, 256)
    if not actors or #actors == 0 then
        return nil, "empty_selection"
    end
    local expected = 0
    local removed = 0
    for _, actor in ipairs(actors) do
        if is_live(actor) then
            expected = expected + 1
            local ok = pcall(function()
                designer:RemoveBlock(actor)
            end)
            if ok then
                removed = removed + 1
            end
        end
    end
    if expected == 0 or removed == 0 then
        return nil, "remove_selected_failed:0/" .. tostring(expected)
    end
    if removed < expected then
        return nil, "remove_selected_partial:" .. tostring(removed) .. "/" .. tostring(expected)
    end
    pcall(function() designer:ResetSelection() end)
    return removed
end

local function capture_blueprint(designer, include_machines, consume)
    if not is_live(designer) then
        return nil, "invalid_designer"
    end
    if not is_active_designer_session(designer) then
        return nil, "designer_session_inactive"
    end
    local expected = include_machines == true
    local station, station_error = ensure_station(designer)
    if not station then
        return nil, station_error
    end
    if #designer.PlacementPreviews > 0 then
        return nil, "placement_already_active"
    end

    local slot, slot_err = ensure_save_hook_singleton()
    if not slot then
        return nil, slot_err
    end

    local triggered = false
    local capture_error
    local captured_counts
    local captured_value
    slot.handler = function(self, return_param, include_machines)
        if triggered then
            capture_error = "duplicate_blueprint_capture"
            return
        end
        triggered = true
        local bp_ok, blueprint = pcall(function() return return_param:Get() end)
        local ok, err = xpcall(function()
            if include_machines:Get() ~= expected then
                error("unexpected_machine_flag", 0)
            end
            local target = self:Get()
            if not native.is_valid(target) or target:GetAddress() ~= designer:GetAddress() then
                error("capture_target_mismatch", 0)
            end
            if target:HasAnyFlags(EObjectFlags.RF_ClassDefaultObject | EObjectFlags.RF_ArchetypeObject) then
                error("default_capture_target_rejected", 0)
            end
            if not bp_ok or type(blueprint) ~= "userdata" then
                error("native_blueprint_not_struct", 0)
            end
            local counts = { #blueprint.Blocks, #blueprint.Connectors, #blueprint.Machines }
            if counts[1] == 0 or counts[1] > 65536 or counts[2] > 65536 or counts[3] > 65536 then
                error("native_blueprint_count_out_of_bounds", 0)
            end
            captured_value = consume(target, blueprint)
            captured_counts = counts
        end, function(value)
            return type(value) == "string" and value or "native_blueprint_capture_failed"
        end)
        -- Unconditional finally cleanup: ALWAYS empty temporary return arrays even on error paths!
        if bp_ok and blueprint ~= nil then
            empty_temporary_blueprint_return(blueprint)
        end
        if not ok then
            capture_error = err
        end
    end

    slot.active = true
    local called, call_error = pcall(function()
        designer:GetBlueprintForSaving(expected)
    end)
    slot.active = false
    slot.handler = nil
    if not called then
        return nil, "blueprint_getter_failed:" .. tostring(call_error)
    end
    if capture_error then
        return nil, capture_error
    end
    if not triggered or not captured_counts then
        return nil, "blueprint_not_captured"
    end
    return captured_value, captured_counts
end

function M.copy_blueprint_to_clipboard(designer)
    local clipboard, counts_or_error = capture_blueprint(designer, false, function(target, blueprint)
        target:SetClipboard(blueprint)
        return target.Clipboard
    end)
    if not clipboard then
        return nil, counts_or_error
    end
    if #clipboard.Blocks ~= counts_or_error[1]
        or #clipboard.Connectors ~= counts_or_error[2]
        or #clipboard.Machines ~= counts_or_error[3] then
        return nil, "clipboard_reload_failed"
    end
    return clipboard
end

function M.copy_blueprint_to_save_game(designer, include_machines)
    local save_game, counts_or_error = capture_blueprint(designer, include_machines == true, function(target, blueprint)
        local created, create_error = M.create_save_game(target, blueprint, false)
        if not created then
            error(create_error, 0)
        end
        return created
    end)
    if not save_game then
        return nil, counts_or_error
    end
    if not native.is_valid(save_game) then
        return nil, "save_game_capture_failed"
    end
    local blueprint = save_game.Blueprint
    if #blueprint.Blocks ~= counts_or_error[1]
        or #blueprint.Connectors ~= counts_or_error[2]
        or #blueprint.Machines ~= counts_or_error[3] then
        return nil, "save_game_blueprint_mismatch"
    end
    return save_game
end

function M.is_valid_slot(slot)
    return valid_slot(slot)
end

function M.copy_selection(designer)
    if not native.is_valid(designer) then
        return nil, "invalid_designer"
    end
    local station, station_error = ensure_station(designer)
    if not station then
        return nil, station_error
    end
    if #designer.SelectedActors == 0 then
        return nil, "empty_selection"
    end
    designer:CopySelectionToClipboard()
    local blueprint = designer.Clipboard
    if #blueprint.Blocks == 0 then
        return nil, "empty_native_clipboard"
    end
    return blueprint
end

function M.create_save_game(designer, blueprint, persistent)
    if not native.is_valid(designer) then
        return nil, "invalid_designer"
    end
    local class = native.find_type("/Script/MainSequence.DesignSaveGame")
    if not class then
        return nil, "missing_design_save_game"
    end
    local flags = EObjectFlags.RF_Public | EObjectFlags.RF_Standalone
    if persistent == true then
        flags = flags | EObjectFlags.RF_MarkAsRootSet
    end
    local save_game = StaticConstructObject(class, designer, 0, flags)
    if not native.is_valid(save_game) then
        return nil, "save_game_construction_failed"
    end
    save_game.Blueprint = blueprint
    return save_game
end

function M.save_to_slot(save_game, slot)
    if not native.is_valid(save_game) then
        return nil, "invalid_save_game"
    end
    if not valid_slot(slot) then
        return nil, "invalid_slot"
    end
    local statics = gameplay_statics()
    if not statics then
        return nil, "missing_gameplay_statics"
    end
    local ok, saved = pcall(function()
        return statics:SaveGameToSlot(save_game, slot, 0)
    end)
    if not ok or not saved then
        return nil, "native_save_failed"
    end
    return true
end

function M.load_from_slot(slot)
    if not valid_slot(slot) then
        return nil, "invalid_slot"
    end
    local statics = gameplay_statics()
    if not statics then
        return nil, "missing_gameplay_statics"
    end
    local ok, save_game = pcall(function()
        return statics:LoadGameFromSlot(slot, 0)
    end)
    if not ok or not native.is_valid(save_game) then
        return nil, "native_load_failed"
    end
    if native.class_name(save_game) ~= "DesignSaveGame" then
        return nil, "unexpected_save_game_type"
    end
    return { blueprint = save_game.Blueprint, owner = save_game }
end

function M.delete_slot(slot)
    if not valid_slot(slot) then
        return nil, "invalid_slot"
    end
    local statics = gameplay_statics()
    if not statics then
        return nil, "missing_gameplay_statics"
    end
    local ok, deleted = pcall(function()
        if not statics:DoesSaveGameExist(slot, 0) then
            return true
        end
        return statics:DeleteGameInSlot(slot, 0)
    end)
    if not ok or not deleted then
        return nil, "native_delete_failed"
    end
    return true
end

function M.ensure_directory(designer, root)
    if not native.is_valid(designer) then
        return nil, "invalid_designer"
    end
    local save_game, construction_error = M.create_save_game(designer, designer.Clipboard, false)
    if not save_game then
        return nil, construction_error
    end
    local slot = root .. "/items/.bootstrap"
    local saved, save_error = M.save_to_slot(save_game, slot)
    if not saved then
        return nil, save_error
    end
    local deleted, delete_error = M.delete_slot(slot)
    if not deleted then
        return nil, "bootstrap_cleanup_failed:" .. tostring(delete_error)
    end
    return true
end

function M.game_build()
    local statics = gameplay_statics()
    if not statics then
        return "unverified"
    end
    local ok, version = pcall(function()
        return statics:GetGameVersion()
    end)
    if ok and type(version) == "string" and version ~= "" then
        return version
    end
    return "unverified"
end

function M.start_clipboard_preview(designer, blueprint)
    if not is_live(designer) then
        return nil, "invalid_designer"
    end
    local station, station_error = ensure_station(designer)
    if not station then
        return nil, station_error
    end
    if #blueprint.Blocks == 0 then
        return nil, "empty_blueprint"
    end
    if #designer.PlacementPreviews > 0 then
        return nil, "placement_already_active"
    end
    designer:SetClipboard(blueprint)
    if #designer.Clipboard.Blocks ~= #blueprint.Blocks then
        return nil, "clipboard_reload_failed"
    end
    designer:StartPreviewingClipboard()
    return {
        previews = #designer.PlacementPreviews,
        valid = designer.bValidPlacement,
        connected = designer.bPlacementConnected,
    }
end

local function vector_components(value)
    local ok, components = pcall(function()
        return { X = value.X, Y = value.Y, Z = value.Z }
    end)
    if not ok then return nil end
    for _, component in pairs(components) do
        if type(component) ~= "number" or component ~= component
            or component == math.huge or component == -math.huge then
            return nil
        end
    end
    return components
end

function M.frame_actor_transform(designer)
    if not is_live(designer) then
        return nil, "invalid_designer"
    end
    local ok, frame, actor = pcall(function()
        return designer.Frame, designer.Frame and designer.Frame.Actor or nil
    end)
    if not ok or not is_live(frame) or not is_live(actor) then
        -- Standalone Designer (Main Menu -> Designer) operates in world-aligned origin (0,0,0), Yaw=0.
        return {
            origin = { X = 0, Y = 0, Z = 0 },
            rotation = { Yaw = 0, Pitch = 0, Roll = 0 },
            standalone = true,
        }
    end
    local read_ok, location, rotation = pcall(function()
        return actor:K2_GetActorLocation(), actor:K2_GetActorRotation()
    end)
    if not read_ok then
        return nil, "frame_actor_transform_unavailable"
    end
    local origin = vector_components(location)
    local yaw, pitch, roll = rotation.Yaw, rotation.Pitch, rotation.Roll
    if not origin or type(yaw) ~= "number" or type(pitch) ~= "number" or type(roll) ~= "number" then
        return nil, "frame_actor_transform_invalid"
    end
    return {
        origin = origin,
        rotation = { Yaw = yaw, Pitch = pitch, Roll = roll },
    }
end

local function restore_preview_snapping(handle)
    if handle.snapping_changed and is_live(handle.designer) then
        local ok, err = pcall(function()
            handle.designer:SetSnapping(handle.original_snapping)
        end)
        if not ok then
            handle.last_error = "restore_snapping_failed:" .. tostring(err)
        end
    end
    handle.snapping_changed = false
end

function M.reload_clipboard_preview(designer, blueprint, expected_count)
    if not is_live(designer) then
        return nil, "invalid_designer"
    end
    local station, station_error = ensure_station(designer)
    if not station then
        return nil, station_error
    end
    local bp_blocks = #blueprint.Blocks
    if bp_blocks == 0 then
        return nil, "empty_blueprint"
    end
    pcall(function() designer:Cancel() end)
    designer:SetClipboard(blueprint)
    if #designer.Clipboard.Blocks ~= bp_blocks then
        return nil, "clipboard_reload_failed"
    end
    designer:StartPreviewingClipboard()
    local previews = #designer.PlacementPreviews
    local want = expected_count or bp_blocks
    if previews ~= want then
        pcall(function() designer:Cancel() end)
        return nil, "preview_count_mismatch:" .. tostring(previews) .. "/" .. tostring(want)
    end
    return {
        previews = previews,
        valid = designer.bValidPlacement,
        connected = designer.bPlacementConnected,
    }
end

local function ensure_confirm_hook_singleton()
    if type(RegisterHook) ~= "function" then
        return nil, "confirm_hook_registration_failed"
    end
    local path = "/Script/MainSequence.Designer:Confirm"
    local getter = native.find_type(path)
    if not getter or native.full_name(getter) ~= "Function " .. path then
        return nil, "confirm_function_unavailable"
    end
    local reg = get_singleton_hooks()
    local slot = reg.confirm
    if slot and slot.register_fn == RegisterHook then
        return slot
    end
    slot = {
        register_fn = RegisterHook,
        path = path,
        active_handle = nil,
    }
    local function pre_confirm(self)
        local handle = slot.active_handle
        if not handle or not handle.active then return end
        local designer = handle.designer
        local target_ok, matches = pcall(function()
            return self:Get():GetAddress() == designer:GetAddress()
        end)
        if not target_ok or not matches then return end
        if not is_live(designer) then
            handle.active = false
            return
        end
        handle.blocked_this_call = false
        handle.pre_confirm_blocks = nil
        -- Check overlap / snapshot safety BEFORE native C++ UDesigner::Confirm executes!
        if type(handle.should_block) == "function" then
            local ok_blk, blocked, reason = pcall(handle.should_block, designer)
            if not ok_blk or blocked == true then
                handle.blocked_this_call = true
                -- Binary-verified (UDesigner::Confirm @ 0x144325e96): Cancel() empties PlacementPreviews,
                -- causing C++ Confirm to jump straight to return false with ZERO blocks placed!
                pcall(function() designer:Cancel() end)
                if type(handle.on_blocked) == "function" then
                    pcall(handle.on_blocked, reason or "overlap_blocked")
                end
                return
            end
        end
        -- Snapshot exact live preview transforms RIGHT BEFORE native Confirm clears PlacementPreviews!
        handle.pre_confirm_blocks = M.snapshot_preview_blocks(designer)
    end
    local function post_confirm(self, return_param)
        local handle = slot.active_handle
        if not handle or not handle.active then return end
        local designer = handle.designer
        local target_ok, matches = pcall(function()
            return self:Get():GetAddress() == designer:GetAddress()
        end)
        if not target_ok or not matches then return end
        if handle.blocked_this_call then
            handle.blocked_this_call = false
            return
        end
        local ok_ret, ret = pcall(function()
            return return_param and return_param:Get()
        end)
        local confirmed = ok_ret and ret == true
        local snapshot = handle.pre_confirm_blocks
        handle.pre_confirm_blocks = nil
        if type(handle.on_result) == "function" then
            pcall(handle.on_result, confirmed, snapshot)
        end
    end
    slot.pre_fn = pre_confirm
    slot.post_fn = post_confirm
    local registered, pre_id, post_id = pcall(RegisterHook, path, pre_confirm, post_confirm)
    if not registered or type(pre_id) ~= "number" or type(post_id) ~= "number" then
        return nil, "confirm_hook_registration_failed"
    end
    slot.pre_id = pre_id
    slot.post_id = post_id
    reg.confirm = slot
    return slot
end

function M.remove_confirm_hook(handle)
    if type(handle) ~= "table" or handle.removed then
        return true
    end
    handle.active = false
    handle.removed = true
    local reg = get_singleton_hooks()
    if reg.confirm and reg.confirm.active_handle == handle then
        reg.confirm.active_handle = nil
    end
    return true
end

function M.install_confirm_hook(designer, callbacks)
    if not is_live(designer) then
        return nil, "invalid_designer"
    end
    callbacks = callbacks or {}
    local slot, slot_err = ensure_confirm_hook_singleton()
    if not slot then
        return nil, slot_err
    end
    if slot.active_handle and not slot.active_handle.removed then
        M.remove_confirm_hook(slot.active_handle)
    end
    local handle = {
        designer = designer,
        path = slot.path,
        active = true,
        removed = false,
        should_block = callbacks.should_block,
        on_blocked = callbacks.on_blocked,
        on_result = callbacks.on_result,
        blocked_this_call = false,
        pre_confirm_blocks = nil,
        pre_id = slot.pre_id,
        post_id = slot.post_id,
    }
    slot.active_handle = handle
    return handle
end

local function ensure_preview_hook_singleton()
    if type(RegisterHook) ~= "function" then
        return nil, "preview_hook_registration_failed"
    end
    local path = "/Script/MainSequence.Designer:UpdatePreview"
    local getter = native.find_type(path)
    if not getter or native.full_name(getter) ~= "Function " .. path then
        return nil, "preview_function_unavailable"
    end
    local reg = get_singleton_hooks()
    local slot = reg.preview
    -- Register ONCE per RegisterHook identity (never repeatedly RegisterHook/UnregisterHook on UpdatePreview,
    -- which corrupts UE4SS 4.0.0 Lua callback refs and causes AV at 0x18).
    if slot and slot.register_fn == RegisterHook then
        return slot
    end
    slot = {
        register_fn = RegisterHook,
        path = path,
        active_handle = nil,
    }
    local function pre_dispatch(self, intersect_val, hit_val)
        local handle = slot.active_handle
        if not handle or not handle.active then return end
        local designer = handle.designer
        local target_ok, matches = pcall(function()
            return self:Get():GetAddress() == designer:GetAddress()
        end)
        if not target_ok or not matches then return end
        if not is_live(designer) then
            handle.active = false
            return
        end
        local ok, result = xpcall(function()
            return handle.resolver(designer, intersect_val, hit_val)
        end, debug.traceback)
        if not ok or type(result) ~= "table" then
            handle.last_error = "preview_resolver_failed:" .. tostring(result)
            restore_preview_snapping(handle)
            return
        end
        if result.suppress_snapping == true and handle.original_snapping then
            if not handle.snapping_changed then
                local snapped, snap_error = pcall(function()
                    designer:SetSnapping(false)
                end)
                if not snapped then
                    handle.last_error = "disable_snapping_failed:" .. tostring(snap_error)
                    return
                end
                handle.snapping_changed = true
            end
        elseif handle.snapping_changed then
            restore_preview_snapping(handle)
        end
        local written, write_error = pcall(function()
            local intersect = intersect_val:Get()
            intersect.X = result.x
            intersect.Y = result.y
            intersect.Z = result.z
        end)
        if not written then
            handle.last_error = "preview_intersect_write_failed:" .. tostring(write_error)
            restore_preview_snapping(handle)
        end
    end
    local function post_noop() end
    slot.pre_fn = pre_dispatch
    slot.post_fn = post_noop
    local registered, pre_id, post_id = pcall(RegisterHook, path, pre_dispatch, post_noop)
    if not registered or type(pre_id) ~= "number" or type(post_id) ~= "number" then
        return nil, "preview_hook_registration_failed"
    end
    slot.pre_id = pre_id
    slot.post_id = post_id
    reg.preview = slot
    return slot
end

function M.remove_preview_hook(handle)
    if type(handle) ~= "table" or handle.removed then
        return true
    end
    handle.active = false
    handle.removed = true
    restore_preview_snapping(handle)
    local reg = get_singleton_hooks()
    if reg.preview and reg.preview.active_handle == handle then
        reg.preview.active_handle = nil
    end
    return not handle.last_error, handle.last_error
end

function M.install_preview_hook(designer, resolver)
    if not is_live(designer) then
        return nil, "invalid_designer"
    end
    if type(resolver) ~= "function" then
        return nil, "invalid_preview_resolver"
    end
    local slot, slot_err = ensure_preview_hook_singleton()
    if not slot then
        return nil, slot_err
    end
    local snapping_ok, original_snapping = pcall(function()
        return designer.bSnapping
    end)
    if not snapping_ok or type(original_snapping) ~= "boolean" then
        return nil, "preview_snapping_unavailable"
    end
    if slot.active_handle and not slot.active_handle.removed then
        M.remove_preview_hook(slot.active_handle)
    end
    local handle = {
        designer = designer,
        path = slot.path,
        resolver = resolver,
        active = true,
        removed = false,
        original_snapping = original_snapping,
        snapping_changed = false,
        pre_id = slot.pre_id,
        post_id = slot.post_id,
    }
    slot.active_handle = handle
    return handle
end

local function preview_action(designer, method)
    if not is_live(designer) then
        return nil, "invalid_designer"
    end
    local ok, err = pcall(function()
        designer[method](designer)
    end)
    if not ok then
        return nil, method .. "_failed:" .. tostring(err)
    end
    return true
end

function M.confirm_preview(designer)
    if not is_live(designer) then
        return nil, "invalid_designer"
    end
    local ok, result = pcall(function()
        return designer:Confirm()
    end)
    if not ok then
        return nil, "Confirm_failed:" .. tostring(result)
    end
    if result == false then
        return false, "confirm_rejected"
    end
    return true
end

function M.cancel_preview(designer)
    return preview_action(designer, "Cancel")
end

return M
