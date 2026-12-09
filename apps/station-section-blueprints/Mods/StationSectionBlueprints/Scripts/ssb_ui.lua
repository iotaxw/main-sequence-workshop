local native = require("ssb_native")
local designer_native = require("ssb_native_designer")
local blueprint_library = require("ssb_library")
local docking = require("ssb_docking")
local machine_paste = require("ssb_machine_paste")
local theme = require("ssb_ui_theme")
local toast = require("ssb_toast")

local M = {}

local DRAWER_WIDTH = 390
local DRAWER_HEIGHT = 540
local DRAWER_SCROLL_HEIGHT = 396

local runtime = _G.__StationSectionBlueprintsUIRuntime
if not runtime then
    runtime = { actions = {}, keybind_registered = false, machine_reports = {}, key_queue = {}, deferred_tasks = {} }
    _G.__StationSectionBlueprintsUIRuntime = runtime
else
    runtime.key_queue = runtime.key_queue or {}
    runtime.deferred_tasks = runtime.deferred_tasks or {}
end

local ERROR_MESSAGES = {
    empty_selection = "请先 Shift+左键选择积木",
    empty_native_clipboard = "原生剪贴板没有可保存的积木",
    empty_section_clipboard = "局部剪贴板为空，请先多选积木并按 Ctrl+C / Ctrl+X",
    invalid_name = "请输入有效的蓝图名称",
    invalid_folder = "文件夹路径无效",
    missing_folder = "目标文件夹不存在",
    folder_exists = "目标文件夹已存在",
    folder_not_empty = "只能删除空文件夹",
    folder_cycle = "不能把文件夹移动到自身内部",
    missing_blueprint = "蓝图不存在或已被移除",
    native_save_failed = "游戏未能保存蓝图",
    native_load_failed = "游戏未能读取蓝图",
    native_delete_failed = "游戏未能删除蓝图文件",
    clipboard_reload_failed = "原生剪贴板未能装入蓝图",
    empty_blueprint = "蓝图中没有积木",
    placement_already_active = "请先使用原版确认或取消当前放置预览",
    blueprint_stats_mismatch = "蓝图负载与索引统计不一致，已停止粘贴",
    clipboard_artifact_mismatch = "剪贴板 .sav 与 JSON 模块数量不一致，请重新 Ctrl+C 复制",
    preview_count_mismatch = "旋转后预览积木数量校验失败，已自动回滚",
    station_only = "局部蓝图仅支持空间站设计模式",
    blueprint_type_unavailable = "无法确认当前原生设计器类型",
}

local function log(message)
    print("[StationSectionBlueprints UI] " .. tostring(message) .. "\n")
end

local function trace(message)
    if os.getenv("SSB_DEV_COMMAND_FILE") then
        log("trace " .. tostring(message))
    end
end

local function from_text(value)
    return theme.from_text(value)
end

local function set_text(widget, value)
    return theme.set_text(widget, value)
end

local function visibility(widget, visible, mode)
    theme.set_visibility(widget, visible, mode)
end

local function set_status(state, value, tone, toast_title, toast_tag)
    if state and native.is_valid(state.status) then
        set_text(state.status, value)
        if tone then
            theme.set_text_color(state.status, theme.tone_color(tone))
        else
            theme.set_text_color(state.status, theme.PALETTE.text_secondary)
        end
    end
    log(value)
    if toast_title then
        toast.show(toast_title, value, tone or "info", 3.5, toast_tag)
    end
end

local function error_message(err)
    local key = tostring(err):match("^([^:]+)") or tostring(err)
    return ERROR_MESSAGES[key] or ("操作失败：" .. tostring(err))
end

-- Pure-Lua GameThread deadline queue (drained by main.lua's single sequential tick loop,
-- eliminating competing ExecuteWithDelay -> ExecuteInGameThread threads that corrupt UE4SS 4.0.0 Lua refs).
local function enqueue_deferred(delay_ms, fn)
    if type(fn) ~= "function" then return end
    if type(ExecuteWithDelay) == "function" and type(ExecuteInGameThread) == "function" then
        runtime.deferred_tasks[#runtime.deferred_tasks + 1] = {
            due_at = os.clock() + ((tonumber(delay_ms) or 0) / 1000.0),
            fn = fn,
        }
    else
        fn()
    end
end

-- Restores Slate keyboard focus to the game viewport (safe 0-arg UFunction on Default__WidgetBlueprintLibrary)
-- so WASD camera and designer controls are never left trapped after closing a drawer or starting paste preview.
local function restore_game_viewport_focus()
    if type(StaticFindObject) ~= "function" then return end
    pcall(function()
        local wbl = native.find_type("/Script/UMG.Default__WidgetBlueprintLibrary")
        if native.is_valid(wbl) then
            wbl:SetFocusToGameViewport()
        end
    end)
end

local function dispatch_action(address, action)
    log("button press accepted once")
    enqueue_deferred(1, function()
        if runtime.actions[address] ~= action or action.state.detached then
            return
        end
        local ok_action, action_error = xpcall(action.callback, debug.traceback)
        if not ok_action then
            set_status(action.state, "界面操作失败：" .. tostring(action_error), "error", "界面操作异常", "ssb_ui_error")
        end
    end)
end

local function find_actor_index(actors, target_addr)
    for i, a in ipairs(actors) do
        if native.is_valid(a) then
            local ok_a, addr = pcall(function() return a:GetAddress() end)
            if ok_a and addr == target_addr then return i end
        end
    end
    return nil
end

local function prune_selection(state)
    local kept = {}
    for _, a in ipairs(state.selection_actors or {}) do
        if native.is_valid(a) then
            kept[#kept + 1] = a
        end
    end
    state.selection_actors = kept
    return kept
end

local function schedule_selection_sync(state, previous_actors)
    local actors = prune_selection(state)
    local prev = previous_actors or {}
    state.selection_sync_gen = (state.selection_sync_gen or 0) + 1
    local gen = state.selection_sync_gen
    enqueue_deferred(15, function()
        if state.detached or state.paste or state.selection_sync_gen ~= gen
            or not native.is_valid(state.designer) then
            return
        end
        designer_native.sync_selection_actors(state.designer, state.selection_actors, state.hud, prev)
    end)
end

local function apply_selection_change(state, mode, actor)
    if not state or state.detached or state.paste or not native.is_valid(state.designer) then return end
    local prev = {}
    local actors = prune_selection(state)
    for i, a in ipairs(actors) do prev[i] = a end

    if mode == "add" then
        if not native.is_valid(actor) or not designer_native.is_block_actor(actor) then return end
        local ok_addr, addr = pcall(function() return actor:GetAddress() end)
        local existing_idx = ok_addr and addr and find_actor_index(actors, addr) or nil
        if not existing_idx then
            actors[#actors + 1] = actor
            state.selection_actors = actors
            schedule_selection_sync(state, prev)
            set_status(state, string.format("已加入选区；当前已选 %d 块（Alt+左键反选 / Ctrl+C 复制 / Ctrl+X 剪切）", #actors),
                "info", "局部多选", "ssb_selection")
        else
            schedule_selection_sync(state, prev)
            set_status(state, string.format("该积木已在选区中；当前已选 %d 块（Alt+左键可移除）", #actors),
                "info", "局部多选", "ssb_selection")
        end
        return
    elseif mode == "remove" then
        if not native.is_valid(actor) or not designer_native.is_block_actor(actor) then return end
        local ok_addr, addr = pcall(function() return actor:GetAddress() end)
        local existing_idx = ok_addr and addr and find_actor_index(actors, addr) or nil
        if existing_idx then
            table.remove(actors, existing_idx)
            state.selection_actors = actors
            schedule_selection_sync(state, prev)
            set_status(state, string.format("已反选移除；当前已选 %d 块", #actors),
                "info", "局部多选", "ssb_selection")
        end
        return
    elseif mode == "toggle" then
        if not native.is_valid(actor) or not designer_native.is_block_actor(actor) then return end
        local ok_addr, addr = pcall(function() return actor:GetAddress() end)
        local existing_idx = ok_addr and addr and find_actor_index(actors, addr) or nil
        local action_label
        if existing_idx then
            table.remove(actors, existing_idx)
            action_label = "已取消"
        else
            actors[#actors + 1] = actor
            action_label = "已选中"
        end
        state.selection_actors = actors
        schedule_selection_sync(state, prev)
        set_status(state, string.format("%s积木；当前已选 %d 块（Ctrl+C 复制 / Ctrl+X 剪切）", action_label, #actors),
            "info", "局部多选", "ssb_selection")
        return
    end

    -- Plain left click (no Shift/Alt): single-select clicked block, or clear selection on empty space.
    if native.is_valid(actor) and designer_native.is_block_actor(actor) then
        state.selection_actors = { actor }
        schedule_selection_sync(state, prev)
        return
    end
    if #prev > 0 then
        state.selection_actors = {}
        schedule_selection_sync(state, prev)
    end
end

local function widget_is_hovered(widget)
    if not native.is_valid(widget) then return false end
    local ok, hovered = pcall(function()
        local ok_sub, sub_btn = pcall(function() return widget.Button end)
        if ok_sub and native.is_valid(sub_btn) then
            return sub_btn:IsHovered()
        end
        return widget:IsHovered()
    end)
    return ok and hovered == true
end

local function is_pointer_over_mod_ui(state)
    if not state or state.detached then return false end
    if state.drawer_open and native.is_valid(state.drawer) then
        local ok_h, over_drawer = pcall(function() return state.drawer:IsHovered() end)
        if ok_h and over_drawer == true then return true end
    end
    if widget_is_hovered(state.save_button) or widget_is_hovered(state.library_button) then
        return true
    end
    return false
end

local function can_modify_world_selection(state)
    if not state or state.detached or state.paste or not native.is_valid(state.designer) then
        return false
    end
    if is_pointer_over_mod_ui(state) then
        return false
    end
    -- Do not interfere while native placement preview or DELETE tool (2) is active.
    local ok_prev, prev_count = pcall(function() return #state.designer.PlacementPreviews end)
    if ok_prev and type(prev_count) == "number" and prev_count > 0 then return false end
    if designer_native.designer_tool_mode(state.designer) == 2 then return false end
    return true
end

local function handle_plain_left_click()
    -- Skip if Shift+Left or Alt+Left fired on this same click!
    if os.clock() - (runtime.last_modifier_click_at or 0) < 0.2 then return end
    local state = runtime.attached
    if not can_modify_world_selection(state) then return end
    local session = designer_native.find_session()
    if not session or session.designer:GetAddress() ~= state.designer:GetAddress() then return end
    local actor = designer_native.hovered_block_actor(session, state.designer)
    apply_selection_change(state, "plain", actor)
end

local function handle_modifier_left_click(state, session, mode)
    if not can_modify_world_selection(state) then return end
    local actor = designer_native.hovered_block_actor(session, state.designer)
    if not actor then
        local p_cls, d_cls = "nil", "nil"
        if session and native.is_valid(session.pawn) then
            local ok_p, pvt = pcall(function() return session.pawn.ViewTarget end)
            if ok_p and native.is_valid(pvt) then p_cls = native.class_name(pvt) end
        end
        if native.is_valid(state.designer) then
            local ok_d, dvt = pcall(function() return state.designer.ViewTarget end)
            if ok_d and native.is_valid(dvt) then d_cls = native.class_name(dvt) end
        end
        log(string.format("modifier click (%s) found no hovered BuildingBlock (pawn.ViewTarget=%s designer.ViewTarget=%s)",
            tostring(mode), p_cls, d_cls))
        return
    end
    apply_selection_change(state, mode, actor)
end

local function dispatch_hovered()
    local hit_ui = false
    -- Snapshot entries before iterating so mutations or GC invalidation never trigger LUA_ERRRUN inside pairs().
    local snapshot = {}
    local stale = {}
    for address, action in pairs(runtime.actions) do
        snapshot[#snapshot + 1] = { address = address, action = action }
    end
    for _, item in ipairs(snapshot) do
        local address, action = item.address, item.action
        local alive_ok, alive = pcall(function()
            return type(action) == "table" and type(action.state) == "table"
                and not action.state.detached and native.is_valid(action.widget)
        end)
        if not alive_ok or not alive then
            stale[#stale + 1] = address
        else
            -- Never gate UE4SS UFunction calls on `type(...) == "function"` (UFunctions are callable userdata).
            local ok, hovered = pcall(function()
                if action.hover_target and native.is_valid(action.hover_target) then
                    return action.hover_target:IsHovered()
                end
                local ok_sub, sub_btn = pcall(function() return action.widget.Button end)
                if ok_sub and native.is_valid(sub_btn) then
                    return sub_btn:IsHovered()
                end
                return action.widget:IsHovered()
            end)
            if not ok then
                if not action.hover_failed then
                    log("native IsHovered failed: " .. tostring(hovered))
                    action.hover_failed = true
                end
            else
                action.hover_failed = false
                if hovered == true then
                    hit_ui = true
                    dispatch_action(address, action)
                end
            end
        end
    end
    for _, address in ipairs(stale) do
        runtime.actions[address] = nil
    end
    if not hit_ui then
        local attached = runtime.attached
        if attached and not attached.detached then
            -- Track native ApplyChangesButton click so finalize_designer_exit knows changes were applied
            -- WITHOUT ever calling Designer:GetBlueprintForSaving on an exited Designer!
            if native.is_valid(attached.hud) then
                local ok_ab, apply_btn = pcall(function() return attached.hud.ApplyChangesButton end)
                if ok_ab and widget_is_hovered(apply_btn) then
                    attached.apply_changes_clicked = true
                    log("native ApplyChangesButton click detected")
                    return
                end
                local ok_eb, exit_btn = pcall(function() return attached.hud.ExitButton end)
                if ok_eb and widget_is_hovered(exit_btn) then
                    attached.apply_changes_clicked = false
                    return
                end
            end
            if attached.paste then
                -- Native /Script/MainSequence.Designer:Confirm pre-hook enforces overlap blocking and captures
                -- exact pre-confirm preview transforms + native ReturnValue; avoid competing click heuristics here.
                return
            end
            -- Ignore residual LMB click from opening the Designer itself during the first 150ms.
            if attached.attached_at and (os.clock() - attached.attached_at) < 0.15 then
                return
            end
            -- Defer plain-click evaluation by 30ms so Shift+Left / Alt+Left (stamped synchronously in
            -- RegisterKeyBind) never get wiped by a concurrent bare-LMB callback.
            enqueue_deferred(30, handle_plain_left_click)
        end
    end
end

local function run_designer_key_on_gamethread(action)
    if action == "lmb" then
        local ok, err = xpcall(dispatch_hovered, debug.traceback)
        if not ok then
            log("left click handler failed: " .. tostring(err))
        end
        return
    end
    if not runtime.on_key then return end
    local ok, err = xpcall(function()
        runtime.on_key(action)
    end, debug.traceback)
    if not ok then
        log("designer key handler failed (" .. tostring(action) .. "): " .. tostring(err))
        if runtime.attached and not runtime.attached.detached then
            set_status(runtime.attached, "快捷键操作异常：" .. tostring(err):match("^[^\r\n]+"), "error", "快捷键异常", "ssb_ui_error")
        end
    end
end

local function dispatch_designer_key(action)
    -- Pure-Lua queue append from Win32Async thread (ZERO ExecuteInGameThread closure allocations!).
    -- Drained every <=33ms on GameThread by main.lua's single sequential tick loop.
    if #runtime.key_queue < 64 then
        runtime.key_queue[#runtime.key_queue + 1] = action
    end
end

local function ensure_keybind()
    if runtime.keybind_registered then return true end
    local ok, err = pcall(RegisterKeyBind, Key.LEFT_MOUSE_BUTTON, function()
        dispatch_designer_key("lmb")
    end)
    if not ok then return nil, err end

    -- Resolve '[' (0xDB) and ']' (0xDD) robustly across UE4SS Key enum variants.
    local key_lbracket = Key.OEM_FOUR or Key.OEM_4 or Key.LEFT_BRACKET or 0xDB
    local key_rbracket = Key.OEM_SIX or Key.OEM_6 or Key.RIGHT_BRACKET or 0xDD
    local mod_shift = ModifierKey and ModifierKey.SHIFT or nil
    local mod_alt = ModifierKey and ModifierKey.ALT or nil
    local mod_ctrl = ModifierKey and (ModifierKey.CONTROL or ModifierKey.CTRL) or nil

    -- Use UE4SS native RegisterKeyBind with ModifierKey.SHIFT / ALT (NEVER call PlayerController:IsInputKeyDown
    -- with an FKey Lua table, which causes a C++ 0x70 Access Violation inside UE4SS 4.0.0 on UE 5.7.4!).
    -- Stamp runtime.last_modifier_click_at synchronously inside the keybind callback so the 30ms-deferred
    -- plain-click handler always yields to Shift+Left / Alt+Left.
    local bindings = {
        { key = Key.H, action = "lock", required = true },
        { key = Key.MIDDLE_MOUSE_BUTTON, action = "lock", required = false },
        { key = Key.R, action = "rotate", required = true },
        { key = Key.F, action = "mirror", required = false },
        { key = Key.UP_ARROW, action = "forward", required = true },
        { key = Key.DOWN_ARROW, action = "backward", required = true },
        { key = Key.LEFT_ARROW, action = "left", required = true },
        { key = Key.RIGHT_ARROW, action = "right", required = true },
        { key = key_lbracket, action = "floor_down", required = true },
        { key = key_rbracket, action = "floor_up", required = true },
        { key = Key.PAGE_UP, action = "floor_up", required = false },
        { key = Key.PAGE_DOWN, action = "floor_down", required = false },
        { key = Key.RETURN, action = "confirm", required = true },
    }
    if type(mod_shift) == "number" then
        bindings[#bindings + 1] = {
            key = Key.LEFT_MOUSE_BUTTON, modifiers = { mod_shift },
            action = "shift_left", required = false, mark_modifier_click = true,
        }
    end
    if type(mod_alt) == "number" then
        bindings[#bindings + 1] = {
            key = Key.LEFT_MOUSE_BUTTON, modifiers = { mod_alt },
            action = "alt_left", required = false, mark_modifier_click = true,
        }
    end
    if type(mod_ctrl) == "number" then
        if type(Key.C) == "number" then
            bindings[#bindings + 1] = { key = Key.C, modifiers = { mod_ctrl }, action = "copy", required = false }
        end
        if type(Key.X) == "number" then
            bindings[#bindings + 1] = { key = Key.X, modifiers = { mod_ctrl }, action = "cut", required = false }
        end
        if type(Key.V) == "number" then
            bindings[#bindings + 1] = { key = Key.V, modifiers = { mod_ctrl }, action = "paste", required = false }
        end
    end

    for _, binding in ipairs(bindings) do
        if type(binding.key) ~= "number" then
            if binding.required then
                return nil, "missing_keybind_code:" .. tostring(binding.action)
            end
        else
            local registered, register_error
            if binding.modifiers then
                local mods_ok = true
                for _, mod_key in ipairs(binding.modifiers) do
                    if type(mod_key) ~= "number" then
                        mods_ok = false
                        if binding.required then
                            return nil, "missing_modifier_code:" .. tostring(binding.action)
                        end
                    end
                end
                if mods_ok then
                    registered, register_error = pcall(RegisterKeyBind, binding.key, binding.modifiers, function()
                        if binding.mark_modifier_click then
                            runtime.last_modifier_click_at = os.clock()
                        end
                        dispatch_designer_key(binding.action)
                    end)
                end
            else
                registered, register_error = pcall(RegisterKeyBind, binding.key, function()
                    dispatch_designer_key(binding.action)
                end)
            end
            if registered == false then
                if binding.required then
                    return nil, register_error
                else
                    log("optional keybind skipped (" .. tostring(binding.action) .. "): " .. tostring(register_error))
                end
            end
        end
    end
    runtime.keybind_registered = true
    return true
end

local function construct(state, path)
    trace("construct start " .. path)
    local widget, err = theme.construct(state.widget_tree or state.hud.WidgetTree, path)
    if not widget then return nil, err end
    trace("construct ok " .. path)
    return widget
end

local function add(state, parent, child, step, padding)
    trace("add start " .. step)
    local slot, err = theme.add_child(parent, child, padding)
    if not slot then return nil, step .. ":" .. tostring(err) end
    trace("add ok " .. step)
    return slot
end

local function mount(state, parent, child, step, padding)
    local slot, err = add(state, parent, child, step, padding)
    if not slot then
        return nil, err
    end
    state.mounted[#state.mounted + 1] = { parent = parent, child = child }
    return slot
end

local function mount_canvas(state, canvas, child, spec, step)
    local slot, err = theme.place_on_canvas(canvas, child, spec)
    if not slot then
        return nil, step .. ":" .. tostring(err)
    end
    state.mounted[#state.mounted + 1] = { parent = canvas, child = child }
    return slot
end

local function register_action(state, widget, callback, hover_target)
    local address = widget:GetAddress()
    local record = { state = state, callback = callback, widget = widget, hover_target = hover_target }
    state.action_records[address] = record
    if state.active then
        runtime.actions[address] = record
    end
    return record
end

local function button(state, caption, callback, opts)
    trace("button create start " .. tostring(caption))
    local merged = {}
    if type(opts) == "table" then
        for k, v in pairs(opts) do merged[k] = v end
    end
    if not merged.reference and native.is_valid(state.clean_button_ref) then
        merged.reference = state.clean_button_ref
    end
    local widget, err = theme.create_button(state.hud, state.owner, caption, merged)
    if not widget then return nil, err end
    trace("button create ok " .. tostring(caption))
    register_action(state, widget, callback)
    return widget
end

local function topbar_button(state, caption, callback)
    trace("topbar button create start " .. tostring(caption))
    local widget, txt_or_err = theme.create_topbar_button(
        state.hud, state.owner, state.widget_tree, state.topbar_button_ref, caption
    )
    if not widget then
        return button(state, caption, callback)
    end
    trace("topbar button create ok " .. tostring(caption))
    register_action(state, widget, callback, widget)
    return widget, txt_or_err
end

local function label(state, value, opts)
    return theme.create_text(state.hud, state.owner, state.widget_tree or state.hud.WidgetTree, value, opts)
end

local function input(state, hint)
    return theme.create_input(state.widget_tree or state.hud.WidgetTree, hint)
end

local Builder = {}
Builder.__index = Builder

function Builder.new(state, prefix)
    return setmetatable({ state = state, prefix = prefix }, Builder)
end

function Builder:fail(step, err)
    if not self.error then
        self.error = self.prefix .. "/" .. tostring(step) .. ":" .. tostring(err)
    end
    return nil
end

function Builder:make(path, step)
    if self.error then return nil end
    local widget, err = construct(self.state, path)
    if not widget then return self:fail(step, err) end
    return widget
end

function Builder:label(value, step, opts)
    if self.error then return nil end
    local widget, err = label(self.state, value, opts)
    if not widget then return self:fail(step, err) end
    return widget
end

function Builder:input(hint, step)
    if self.error then return nil, nil end
    local frame, field_or_err = input(self.state, hint)
    if not frame then return self:fail(step, field_or_err), nil end
    return frame, field_or_err
end

function Builder:button(caption, callback, step, opts)
    if self.error then return nil end
    local widget, err = button(self.state, caption, callback, opts)
    if not widget then return self:fail(step, err) end
    return widget
end

function Builder:divider(step)
    if self.error then return nil end
    local widget, err = theme.create_divider(self.state.widget_tree or self.state.hud.WidgetTree)
    if not widget then return self:fail(step, err) end
    return widget
end

function Builder:add(parent, child, step, padding)
    if self.error then return nil end
    local slot, err = add(self.state, parent, child, self.prefix .. "/" .. step, padding)
    if not slot then return self:fail("add", err) end
    return slot
end

function Builder:finish(widget)
    if self.error then return nil, self.error end
    return widget
end

local function close_drawer(state)
    if not state then return end
    state.drawer_open = false
    state.drawer_mode = nil
    visibility(state.drawer, false)
    visibility(state.save_form, false)
    visibility(state.library_panel, false)
    restore_game_viewport_focus()
end

local function open_drawer(state, mode)
    if not state or not native.is_valid(state.drawer) then
        return nil, "missing_drawer"
    end
    state.drawer_open = true
    state.drawer_mode = mode
    local is_save = mode == "save"
    visibility(state.save_form, is_save)
    visibility(state.library_panel, not is_save)
    if native.is_valid(state.drawer_title) then
        set_text(state.drawer_title, is_save and "保存局部蓝图" or "局部蓝图库")
    end
    visibility(state.drawer, true, theme.VISIBILITY.Visible)
    return true
end

local function parent_folder(folder)
    if folder == "" then return "" end
    return folder:match("^(.*)/[^/]+$") or ""
end

local refresh_library
local start_paste

local function select_blueprint(state, entry)
    state.selected_id = entry.id
    state.confirm_delete = nil
    state.details_manage_open = false
    set_text(state.selected_label, string.format("%s  (%d 积木 / %d 机器)", entry.name, entry.blocks, entry.machines))
    set_text(state.rename_input, entry.name)
    set_text(state.move_input, entry.folder)
    set_text(state.delete_button, "删除蓝图")
    visibility(state.details_manage_section, false)
    visibility(state.details_card, true)
end

local function refresh_details(state)
    local entry = state.selected_id and state.store.library.entries[state.selected_id] or nil
    if not entry then
        state.selected_id = nil
        state.details_manage_open = false
        visibility(state.details_manage_section, false)
        visibility(state.details_card, false)
        return
    end
    set_text(state.selected_label, string.format("%s  (%d 积木 / %d 机器)", entry.name, entry.blocks, entry.machines))
    visibility(state.details_card, true)
end

local function pool_button(state, caption, callback)
    state.list_refresh_index = state.list_refresh_index + 1
    local index = state.list_refresh_index
    local existing = state.list_pool[index]
    if existing and native.is_valid(existing.widget) then
        existing.record.callback = callback
        set_text(existing.widget, caption)
        visibility(existing.widget, true, theme.VISIBILITY.Visible)
        return existing.widget
    end
    local widget, err = button(state, caption, callback)
    if not widget then return nil, err end
    local added, add_error = add(state, state.list_container, widget, "library/list_pool", { 0, 0, 0, 4 })
    if not added then return nil, add_error end
    state.list_pool[index] = {
        widget = widget,
        record = state.action_records[widget:GetAddress()],
    }
    return widget
end

refresh_library = function(state)
    if state.detached or not native.is_valid(state.list_container) then return end
    if not state.store.library.folders[state.current_folder] then
        state.current_folder = ""
        state.selected_id = nil
    end
    local listing, err = state.store_api.list(state.store, state.current_folder)
    if not listing then
        set_status(state, error_message(err), "error", "蓝图库读取失败", "ssb_library")
        return nil, err
    end
    state.list_refresh_index = 0
    set_text(state.folder_label, "当前：" .. (state.current_folder == "" and "根目录" or state.current_folder))
    set_text(state.folder_input, state.current_folder)
    visibility(state.up_button, state.current_folder ~= "", theme.VISIBILITY.Visible)
    visibility(state.folder_tools, state.current_folder ~= "")
    for _, folder in ipairs(listing.folders) do
        local widget, button_error = pool_button(state, "[目录]  " .. folder.name, function()
            state.current_folder = folder.path
            state.selected_id = nil
            state.confirm_delete_folder = nil
            set_text(state.delete_folder_button, "删除空文件夹")
            refresh_library(state)
        end)
        if not widget then return nil, button_error end
    end
    for _, entry in ipairs(listing.blueprints) do
        local caption = string.format("%s  |  %d 积木 / %d 机器", entry.name, entry.blocks, entry.machines)
        local widget, button_error = pool_button(state, caption, function()
            select_blueprint(state, entry)
        end)
        if not widget then return nil, button_error end
    end
    for index = state.list_refresh_index + 1, #state.list_pool do
        local item = state.list_pool[index]
        if item then
            item.record.callback = function() end
            visibility(item.widget, false)
        end
    end
    visibility(state.empty_label, #listing.folders == 0 and #listing.blueprints == 0)
    refresh_details(state)
    return listing
end

local function build_save_form(state)
    local b = Builder.new(state, "save_form")
    local form = b:make(theme.CLASSES.VERTICAL_BOX, "container")
    b:add(form, b:label("Shift+左键加选，Alt+左键反选积木；填好名称后保存", "hint", {
        size = 12, color = theme.PALETTE.text_secondary, wrap = DRAWER_WIDTH - 48,
    }), "hint", { 0, 0, 0, 8 })

    b:add(form, b:label("蓝图名称", "name_caption", {
        size = 12, color = theme.PALETTE.text_muted,
    }), "name_caption", { 0, 0, 0, 2 })
    local name_frame, name_field = b:input("输入蓝图名称", "name")
    state.name_input = name_field
    b:add(form, name_frame, "name", { 0, 0, 0, 8 })

    b:add(form, b:label("所属文件夹（可选）", "folder_caption", {
        size = 12, color = theme.PALETTE.text_muted,
    }), "folder_caption", { 0, 0, 0, 2 })
    local folder_frame, folder_field = b:input("例如：产线/西区；留空为根目录", "folder")
    state.save_folder_input = folder_field
    b:add(form, folder_frame, "folder", { 0, 0, 0, 10 })

    local machine_row = b:make(theme.CLASSES.HORIZONTAL_BOX, "machine_row")
    state.machine_checkbox = b:make(theme.CLASSES.CHECK_BOX, "machine_checkbox")
    if not b.error then
        state.machine_checkbox:SetIsChecked(false)
        state.machine_checkbox:SetIsEnabled(true)
    end
    local cb_slot = b:add(machine_row, state.machine_checkbox, "machine_checkbox", { 0, 0, 8, 0 })
    if cb_slot then pcall(function() cb_slot:SetVerticalAlignment(2) end) end
    local lbl_slot = b:add(machine_row, b:label("包含内部机器（自动剔除跨模块边缘建筑）", "machine_label", {
        size = 12, color = theme.PALETTE.text_primary, wrap = DRAWER_WIDTH - 84,
    }), "machine_label")
    if lbl_slot then pcall(function() lbl_slot:SetVerticalAlignment(2) end) end
    b:add(form, machine_row, "machine_row", { 0, 0, 0, 12 })

    b:add(form, b:button("保存选中积木", function()
        -- Sync accumulated plain multi-selection into native SelectedActors before saving.
        local synced_actors = prune_selection(state)
        if #synced_actors > 0 then
            designer_native.sync_selection_actors(state.designer, synced_actors, state.hud)
        end
        local folder = from_text(state.save_folder_input:GetText())
        if folder ~= "" then
            local normalized, normalize_error = blueprint_library.normalize_folder(folder)
            if not normalized then
                set_status(state, error_message(normalize_error), "warn", "保存失败", "ssb_save")
                return
            end
            folder = normalized
            if not state.store.library.folders[folder] then
                local created, create_error = state.store_api.create_folder(state.store, folder, state.designer)
                if not created then
                    set_status(state, error_message(create_error), "error", "创建文件夹失败", "ssb_save")
                    return
                end
            end
        end
        local entry, report_or_error = state.store_api.save_selection(state.store, state.designer, {
            name = from_text(state.name_input:GetText()),
            folder = folder,
            includes_machines = state.machine_checkbox:IsChecked(),
        })
        if not entry then
            set_status(state, error_message(report_or_error), "warn", "保存失败", "ssb_save")
            return
        end
        state.selection_actors = {}
        state.designer:ResetSelection()
        state.current_folder = entry.folder
        local message = string.format("已保存 %s：%d 积木，%d 机器", entry.name, entry.blocks, entry.machines)
        local report = report_or_error
        if type(report) == "table" then
            local excluded = (report.excluded_cross_boundary or 0) + (report.excluded_unpaired or 0)
            if excluded > 0 then
                message = message .. string.format("；剔除跨边界 %d，未配对地下带 %d",
                    report.excluded_cross_boundary or 0, report.excluded_unpaired or 0)
            end
        end
        set_status(state, message, "success", "局部蓝图已保存", "ssb_save")
        refresh_library(state)
    end, "submit"), "submit", { 0, 0, 0, 4 })
    return b:finish(form)
end

local function build_library_panel(state)
    local b = Builder.new(state, "library")
    local panel = b:make(theme.CLASSES.VERTICAL_BOX, "container")

    -- Compact top navigation bar: breadcrumb on left, Up + Folder Admin toggle on right
    local nav_row = b:make(theme.CLASSES.HORIZONTAL_BOX, "nav_row")
    state.folder_label = b:label("当前：根目录", "folder_label", {
        size = 12, color = theme.PALETTE.tones.info, wrap = DRAWER_WIDTH - 190,
    })
    local nav_lbl_slot = b:add(nav_row, state.folder_label, "folder_label", { 0, 0, 6, 0 })
    if nav_lbl_slot then
        pcall(function() nav_lbl_slot:SetSize({ Value = 1.0, SizeRule = 1 }) end)
        pcall(function() nav_lbl_slot:SetVerticalAlignment(2) end)
    end
    state.up_button = b:button("上级", function()
        state.current_folder = parent_folder(state.current_folder)
        state.selected_id = nil
        state.confirm_delete_folder = nil
        set_text(state.delete_folder_button, "删除空目录")
        refresh_library(state)
    end, "up")
    local up_slot = b:add(nav_row, state.up_button, "up", { 0, 0, 4, 0 })
    if up_slot then pcall(function() up_slot:SetVerticalAlignment(2) end) end

    state.folder_admin_open = false
    local folder_toggle = b:button("管理目录", function()
        state.folder_admin_open = not state.folder_admin_open
        visibility(state.folder_admin_section, state.folder_admin_open)
    end, "folder_toggle")
    local tog_slot = b:add(nav_row, folder_toggle, "folder_toggle")
    if tog_slot then pcall(function() tog_slot:SetVerticalAlignment(2) end) end
    b:add(panel, nav_row, "nav_row", { 0, 0, 0, 8 })

    state.list_container = b:make(theme.CLASSES.VERTICAL_BOX, "list_container")
    b:add(panel, state.list_container, "list_container", { 0, 0, 0, 8 })
    state.empty_label = b:label("此目录暂无蓝图", "empty_label", {
        size = 12, color = theme.PALETTE.text_muted,
    })
    b:add(state.list_container, state.empty_label, "empty_label", { 0, 6, 0, 6 })

    -- Selected blueprint card (clean primary Paste CTA + collapsible edit/delete section)
    local details_panel, details_err = theme.create_framed_panel(state.widget_tree or state.hud.WidgetTree, {
        border_color = theme.PALETTE.border_subtle,
        border_width = 1.0,
        surface_color = theme.PALETTE.surface_alt,
        padding = { 10, 8, 10, 8 },
    })
    if not details_panel then return b:fail("details_card", details_err) end
    state.details_card = details_panel.outer
    state.details = details_panel.body

    state.selected_label = b:label("未选择蓝图", "selected_label", {
        size = 13, color = theme.PALETTE.tones.info, wrap = DRAWER_WIDTH - 68,
    })
    b:add(state.details, state.selected_label, "selected_label", { 0, 0, 0, 8 })

    local action_row = b:make(theme.CLASSES.HORIZONTAL_BOX, "action_row")
    local paste_btn = b:button("粘贴到规划器", function()
        start_paste(state)
    end, "paste")
    local paste_slot = b:add(action_row, paste_btn, "paste", { 0, 0, 6, 0 })
    if paste_slot then pcall(function() paste_slot:SetSize({ Value = 1.0, SizeRule = 1 }) end) end
    state.details_manage_open = false
    local edit_toggle = b:button("编辑 / 删除", function()
        state.details_manage_open = not state.details_manage_open
        visibility(state.details_manage_section, state.details_manage_open)
    end, "edit_toggle")
    b:add(action_row, edit_toggle, "edit_toggle")
    b:add(state.details, action_row, "action_row", { 0, 0, 0, 4 })

    -- Collapsible blueprint rename / move / delete tools (hidden by default for clean browsing)
    state.details_manage_section = b:make(theme.CLASSES.VERTICAL_BOX, "details_manage_section")
    b:add(state.details_manage_section, b:divider("details_div"), "details_div", { 0, 6, 0, 8 })

    local rename_frame, rename_field = b:input("输入蓝图新名称", "rename_input")
    state.rename_input = rename_field
    b:add(state.details_manage_section, rename_frame, "rename_input", { 0, 0, 0, 4 })
    b:add(state.details_manage_section, b:button("重命名蓝图", function()
        local entry, err = state.store_api.rename(state.store, state.selected_id,
            from_text(state.rename_input:GetText()))
        if not entry then
            set_status(state, error_message(err), "warn", "重命名失败", "ssb_library")
            return
        end
        set_status(state, "蓝图已重命名为：" .. entry.name, "success", "蓝图已重命名", "ssb_library")
        refresh_library(state)
    end, "rename"), "rename", { 0, 0, 0, 8 })

    local move_frame, move_field = b:input("目标目录路径（留空移至根目录）", "move_input")
    state.move_input = move_field
    b:add(state.details_manage_section, move_frame, "move_input", { 0, 0, 0, 4 })
    b:add(state.details_manage_section, b:button("移动到目录", function()
        local entry, err = state.store_api.move(state.store, state.selected_id,
            from_text(state.move_input:GetText()))
        if not entry then
            set_status(state, error_message(err), "warn", "移动失败", "ssb_library")
            return
        end
        state.current_folder = entry.folder
        set_status(state, "蓝图已移动", "success", "蓝图已移动", "ssb_library")
        refresh_library(state)
    end, "move"), "move", { 0, 0, 0, 8 })

    state.delete_button = b:button("删除蓝图", function()
        if state.confirm_delete ~= state.selected_id then
            state.confirm_delete = state.selected_id
            set_text(state.delete_button, "再次点击确认永久删除")
            return
        end
        local deleted, err = state.store_api.delete(state.store, state.selected_id)
        if not deleted then
            set_status(state, error_message(err), "error", "删除失败", "ssb_library")
            return
        end
        state.selected_id = nil
        state.confirm_delete = nil
        set_text(state.delete_button, "删除蓝图")
        set_status(state, "蓝图已删除", "warn", "蓝图已删除", "ssb_library")
        refresh_library(state)
    end, "delete")
    b:add(state.details_manage_section, state.delete_button, "delete")
    b:add(state.details, state.details_manage_section, "details_manage_section")
    b:add(panel, state.details_card, "details_card", { 0, 4, 0, 8 })

    -- Collapsible folder management section (folded by default behind "管理目录")
    local admin_panel, admin_err = theme.create_framed_panel(state.widget_tree or state.hud.WidgetTree, {
        border_color = theme.PALETTE.border_subtle,
        border_width = 1.0,
        surface_color = theme.PALETTE.surface_alt,
        padding = { 10, 8, 10, 8 },
    })
    if not admin_panel then return b:fail("folder_admin", admin_err) end
    state.folder_admin_section = admin_panel.outer
    local admin_body = admin_panel.body

    b:add(admin_body, b:label("目录管理", "folder_section", {
        size = 12, color = theme.PALETTE.tones.info,
    }), "folder_section", { 0, 0, 0, 6 })

    local new_folder_frame, new_folder_field = b:input("新目录路径，例如：产线/西区", "new_folder")
    state.new_folder_input = new_folder_field
    b:add(admin_body, new_folder_frame, "new_folder", { 0, 0, 0, 4 })
    b:add(admin_body, b:button("新建目录", function()
        local created, err = state.store_api.create_folder(state.store,
            from_text(state.new_folder_input:GetText()), state.designer)
        if not created then
            set_status(state, error_message(err), "warn", "创建目录失败", "ssb_library")
            return
        end
        state.current_folder = created
        set_status(state, "已创建目录：" .. created, "success", "目录已创建", "ssb_library")
        refresh_library(state)
    end, "create_folder"), "create_folder", { 0, 0, 0, 8 })

    state.folder_tools = b:make(theme.CLASSES.VERTICAL_BOX, "folder_tools")
    local folder_path_frame, folder_path_field = b:input("当前目录的新路径", "folder_path")
    state.folder_input = folder_path_field
    b:add(state.folder_tools, folder_path_frame, "folder_path", { 0, 0, 0, 4 })
    b:add(state.folder_tools, b:button("重命名或移动当前目录", function()
        local updated, err = state.store_api.rename_folder(state.store, state.current_folder,
            from_text(state.folder_input:GetText()))
        if not updated then
            set_status(state, error_message(err), "warn", "整理目录失败", "ssb_library")
            return
        end
        state.current_folder = updated
        state.selected_id = nil
        set_status(state, "已整理目录：" .. updated, "success", "目录已更新", "ssb_library")
        refresh_library(state)
    end, "rename_folder"), "rename_folder", { 0, 0, 0, 4 })
    state.delete_folder_button = b:button("删除空目录", function()
        if state.confirm_delete_folder ~= state.current_folder then
            state.confirm_delete_folder = state.current_folder
            set_text(state.delete_folder_button, "再次点击确认删除空目录")
            return
        end
        local removed, err = state.store_api.remove_folder(state.store, state.current_folder)
        if not removed then
            set_status(state, error_message(err), "warn", "删除目录失败", "ssb_library")
            state.confirm_delete_folder = nil
            set_text(state.delete_folder_button, "删除空目录")
            return
        end
        state.current_folder = parent_folder(state.current_folder)
        state.confirm_delete_folder = nil
        set_text(state.delete_folder_button, "删除空目录")
        set_status(state, "空目录已删除", "warn", "目录已删除", "ssb_library")
        refresh_library(state)
    end, "delete_folder")
    b:add(state.folder_tools, state.delete_folder_button, "delete_folder")
    b:add(admin_body, state.folder_tools, "folder_tools")
    b:add(panel, state.folder_admin_section, "folder_admin_section")
    return b:finish(panel)
end

local function build_drawer(state)
    local b = Builder.new(state, "drawer")
    local card, card_err = theme.create_framed_panel(state.widget_tree, {
        border_color = theme.PALETTE.border_subtle,
        border_width = 1.0,
        surface_color = theme.PALETTE.surface,
        padding = { 0, 0, 0, 0 },
    })
    if not card then return b:fail("frame", card_err) end

    -- Signature Main Sequence 2px amber top accent stripe
    local top_accent = theme.create_divider(state.widget_tree, theme.PALETTE.tones.info, 2.0)
    if top_accent then b:add(card.body, top_accent, "top_accent") end

    -- Header strip matching Main Sequence dark charcoal panels
    local header_bar, header_err = theme.create_border(state.widget_tree, theme.PALETTE.header, { 12, 8, 10, 8 })
    if not header_bar then return b:fail("header_bar", header_err) end
    local header_row = b:make(theme.CLASSES.HORIZONTAL_BOX, "header_row")
    state.drawer_title = b:label("局部蓝图库", "title", {
        size = 15, color = theme.PALETTE.tones.info,
    })
    local title_slot = b:add(header_row, state.drawer_title, "title")
    if title_slot then
        pcall(function() title_slot:SetSize({ Value = 1.0, SizeRule = 1 }) end)
        pcall(function() title_slot:SetVerticalAlignment(2) end)
    end
    local close_btn = b:button("关闭", function()
        close_drawer(state)
    end, "close", { clean = true })
    local close_slot = b:add(header_row, close_btn, "close")
    if close_slot then pcall(function() close_slot:SetVerticalAlignment(2) end) end
    b:add(header_bar, header_row, "header_row")
    b:add(card.body, header_bar, "header_bar")
    b:add(card.body, b:divider("header_div"), "header_div")

    -- Scrollable content area (same WidgetTree as WBP_DesignerHUD_C; zero cross-tree hijacking)
    local scroll_box_wrap = b:make(theme.CLASSES.SIZE_BOX, "scroll_wrap")
    if scroll_box_wrap then
        pcall(function() scroll_box_wrap:SetHeightOverride(DRAWER_SCROLL_HEIGHT) end)
    end
    local scroll_box = b:make(theme.CLASSES.SCROLL_BOX, "scroll_box")
    local content_pad = theme.create_border(state.widget_tree, { R = 0, G = 0, B = 0, A = 0 }, { 12, 10, 12, 10 })
    local content_box = b:make(theme.CLASSES.VERTICAL_BOX, "content_box")
    b:add(content_box, state.save_form, "save_form")
    b:add(content_box, state.library_panel, "library_panel")
    if content_pad then
        b:add(content_pad, content_box, "content_pad")
        b:add(scroll_box, content_pad, "scroll_content")
    else
        b:add(scroll_box, content_box, "scroll_content")
    end
    b:add(scroll_box_wrap, scroll_box, "scroll_box")
    b:add(card.body, scroll_box_wrap, "scroll_wrap")

    -- Footer status bar
    b:add(card.body, b:divider("footer_div"), "footer_div")
    local footer_bar, footer_err = theme.create_border(state.widget_tree, theme.PALETTE.surface_alt, { 12, 6, 12, 8 })
    if not footer_bar then return b:fail("footer_bar", footer_err) end
    b:add(footer_bar, state.status, "status")
    b:add(card.body, footer_bar, "footer_bar")

    return b:finish(card.outer)
end

local function block_map(blocks)
    local result = {}
    for _, block in ipairs(blocks or {}) do
        result[tostring(block.id)] = block
    end
    return result
end

local function count_new_blocks(before_blocks, after_blocks)
    local before = block_map(before_blocks)
    local count = 0
    for _, block in ipairs(after_blocks or {}) do
        if not before[tostring(block.id)] then count = count + 1 end
    end
    return count
end

local function blocks_signature(blocks)
    if type(blocks) ~= "table" then return "missing" end
    local values = {}
    for _, block in ipairs(blocks) do
        values[#values + 1] = table.concat({
            tostring(block.id), tostring(block.class_name), tostring(block.gx), tostring(block.gy),
            tostring(block.height), tostring(block.rot), tostring(block.palette_id),
        }, ":")
    end
    table.sort(values)
    return table.concat(values, "|")
end

local reload_preview_at_current_rotation

local function end_paste(state, cancel_native)
    if not state.paste then return end
    local paste = state.paste
    state.paste = nil
    if paste.confirm_hook then
        local removed, remove_error = designer_native.remove_confirm_hook(paste.confirm_hook)
        if not removed then log("confirm hook cleanup: " .. tostring(remove_error)) end
    end
    if paste.preview_hook then
        local removed, remove_error = designer_native.remove_preview_hook(paste.preview_hook)
        if not removed then log("preview hook cleanup: " .. tostring(remove_error)) end
    end
    if cancel_native and native.is_valid(state.designer) then
        designer_native.cancel_preview(state.designer)
    end
    visibility(state.paste_status_box or state.paste_status, false)
end

local function read_local_parameter(parameter)
    if parameter == nil then return nil end
    local ok, value = pcall(function() return parameter:Get() end)
    return ok and value or nil
end

local function update_paste_overlap_flags(paste, pose)
    local overlaps, _, unknown_count = docking.check_pose_overlap(paste.host_blocks, paste.section_doc, pose)
    paste.pose_overlaps = overlaps == true
    paste.pose_unknown_host = (unknown_count or 0) > 0
    return paste.pose_overlaps, paste.pose_unknown_host
end

local function paste_block_reason(paste)
    if not paste.host_snapshot_complete then
        return "host_snapshot_incomplete"
    end
    local overlaps, unknown_host = update_paste_overlap_flags(paste, paste.controller.pose)
    if unknown_host then
        return "unknown_host_module"
    end
    if overlaps then
        return "overlap_conflict"
    end
    return nil
end

local function paste_block_message(reason)
    if reason == "host_snapshot_incomplete" then
        return "无法完整读取当前空间站占位，已拦截放置以防重叠"
    elseif reason == "unknown_host_module" then
        return "空间站含未知模块类型，无法验证占位安全，已拦截放置"
    end
    return "目标位置与已有模块重叠，已拦截放置，请用方向键或 [/] 挪开"
end

-- Pure-math UpdatePreview resolver: ZERO UObject reflection, ZERO FText/SetText, ZERO nested ProcessEvent!
-- Binary-verified (UDesigner::UpdatePreview @ 0x144329c80): Designer Intersect and PlacementPreviews ALWAYS live
-- in Designer-local origin (0, 0, 0), Yaw=0 (never solar-system Frame.Actor world coordinates).
-- Snaps cleanly to 1600cm (16m) station grid on fixed height=0 + persistent Arrow/[] offsets and checks 3D AABB overlap.
local function preview_resolver(state, _, intersect_val, _)
    local paste = state.paste
    if not paste or paste.reloading_rotation or paste.restoring_after_block then return nil end
    local intersect = read_local_parameter(intersect_val)
    if not intersect then return nil end
    local cursor = {
        gx = (intersect.X or 0) / 1600.0,
        gy = (intersect.Y or 0) / 1600.0,
        floor = 0,
    }
    local pose = paste.controller:update_hover(nil, nil, cursor, nil, false)
    update_paste_overlap_flags(paste, pose)
    return {
        x = pose.dgx * 1600.0,
        y = pose.dgy * 1600.0,
        z = pose.dfloor * 800.0,
        suppress_snapping = true,
    }
end

local function sync_paste_status_text(state)
    if not state or not state.paste or not native.is_valid(state.paste_status) then return end
    local blocked = state.paste.pose_overlaps == true
        or state.paste.pose_unknown_host == true
        or state.paste.host_snapshot_complete == false
    local text = state.paste.controller:status_text(blocked)
    if state.last_paste_status_text ~= text or state.last_paste_overlap ~= blocked then
        state.last_paste_status_text = text
        state.last_paste_overlap = blocked
        set_text(state.paste_status, text)
        theme.set_text_color(state.paste_status,
            blocked and theme.PALETTE.tones.error or theme.PALETTE.text_primary)
    end
end

local function ensure_host_blocks_snapshot(state)
    -- Always take a FRESH host snapshot right before starting a paste (never trust stale caches across native edits!).
    local light = designer_native.snapshot_frame_blocks(state.designer, { allow_save_hook = false })
    if type(light) == "table" and #light > 0 then
        return light, true
    end
    -- Attached Designer where Frame.BuildingBlocks is 0 (or empty standalone): take ONE safe snapshot BEFORE
    -- StartPreviewingClipboard (while #PlacementPreviews == 0). Fail closed if unavailable.
    local full = designer_native.snapshot_frame_blocks(state.designer, { allow_save_hook = true })
    if type(full) == "table" then
        return full, true
    end
    return {}, false
end

local function schedule_restore_after_block(state, session_id)
    enqueue_deferred(20, function()
        if not state or state.detached or not state.paste or state.paste.session_id ~= session_id then
            return
        end
        local reloaded, reload_err = reload_preview_at_current_rotation(state)
        if not state.paste or state.paste.session_id ~= session_id then return end
        state.paste.restoring_after_block = false
        if not reloaded then
            log("blocked confirm preview restore failed: " .. tostring(reload_err))
            end_paste(state, false)
            set_status(state, "重叠拦截已生效，但预览恢复失败，请重新按 Ctrl+V 或从蓝图库粘贴",
                "warn", "重叠已拦截", "ssb_paste_overlap")
            return
        end
        sync_paste_status_text(state)
    end)
end

local function flush_blocked_confirm(state)
    local paste = state and state.paste
    if not paste or not paste.pending_block_reason then return end
    local reason = paste.pending_block_reason
    local session_id = paste.session_id
    paste.pending_block_reason = nil
    set_status(state, paste_block_message(reason), "error", "重叠冲突拦截", "ssb_paste_overlap")
    sync_paste_status_text(state)
    schedule_restore_after_block(state, session_id)
end

local function begin_paste_session(state, before, preview, entry, section_doc, json_path, host_blocks, host_snapshot_complete)
    -- Invalidate any pending delayed selection sync so it cannot run while pasting.
    state.selection_sync_gen = (state.selection_sync_gen or 0) + 1
    runtime.paste_session_seq = (runtime.paste_session_seq or 0) + 1
    local session_id = runtime.paste_session_seq
    local station_id_ok, station_id = pcall(function() return state.designer.Frame and state.designer.Frame.ID or nil end)
    state.paste = {
        session_id = session_id,
        entry = entry,
        section_doc = section_doc,
        json_path = json_path,
        before_blocks = before,
        host_blocks = host_blocks or before or {},
        host_snapshot_complete = host_snapshot_complete ~= false,
        before_stats = designer_native.designer_stats_signature(state.designer),
        last_preview_blocks = designer_native.snapshot_preview_blocks(state.designer),
        last_preview_valid = true,
        pose_overlaps = false,
        pose_unknown_host = false,
        reloading_rotation = false,
        restoring_after_block = false,
        confirmed_via_key = false,
        native_confirm_result = nil,
        native_confirm_blocks = nil,
        controller = docking.new_controller(section_doc or { modules = {}, buildings = {} }, {
            includes_machines = entry.includes_machines,
        }),
        station_id = station_id_ok and station_id or nil,
    }
    update_paste_overlap_flags(state.paste, state.paste.controller.pose)
    local hook, hook_error = designer_native.install_preview_hook(state.designer, function(designer, intersect, hit)
        return preview_resolver(state, designer, intersect, hit)
    end)
    if not hook then
        state.paste = nil
        designer_native.cancel_preview(state.designer)
        set_status(state, "无法接管局部预览：" .. tostring(hook_error), "error", "粘贴失败", "ssb_paste")
        return
    end
    state.paste.preview_hook = hook
    local confirm_hook, confirm_error = designer_native.install_confirm_hook(state.designer, {
        should_block = function()
            local paste = state.paste
            if not paste or paste.session_id ~= session_id then return false end
            if paste.reloading_rotation or paste.restoring_after_block then
                return true, "preview_reloading"
            end
            local reason = paste_block_reason(paste)
            if reason then
                return true, reason
            end
            return false
        end,
        on_blocked = function(reason)
            local paste = state.paste
            if not paste or paste.session_id ~= session_id then return end
            -- Never construct UMG Toast widgets or invoke codec inside a native ProcessEvent pre-hook!
            -- Defer UI feedback & preview restoration to the next GameThread tick (or flush immediately in sync tests).
            paste.restoring_after_block = true
            paste.pending_block_reason = reason or "overlap_conflict"
            if type(ExecuteWithDelay) ~= "function" then
                flush_blocked_confirm(state)
            end
        end,
        on_result = function(confirmed, pre_confirm_blocks)
            local paste = state.paste
            if not paste or paste.session_id ~= session_id then return end
            paste.native_confirm_result = confirmed == true
            if type(pre_confirm_blocks) == "table" and #pre_confirm_blocks > 0 then
                paste.native_confirm_blocks = pre_confirm_blocks
            end
        end,
    })
    if not confirm_hook then
        designer_native.remove_preview_hook(hook)
        state.paste = nil
        designer_native.cancel_preview(state.designer)
        set_status(state, "无法挂载原生确认拦截钩子：" .. tostring(confirm_error), "error", "粘贴失败", "ssb_paste")
        return
    end
    state.paste.confirm_hook = confirm_hook
    state.last_paste_status_text = nil
    state.last_paste_overlap = nil
    close_drawer(state)
    visibility(state.paste_status_box or state.paste_status, true, theme.VISIBILITY.HitTestInvisible)
    sync_paste_status_text(state)
    set_status(state, string.format("局部预览已启动（%d 个积木）；方向键平移，[/]调层，R旋转，H锁定",
        preview.previews), "info", "局部预览已启动", "ssb_paste")
end

start_paste = function(state)
    if state.paste then
        set_status(state, "请先确认或取消当前局部蓝图预览", "warn", "粘贴进行中", "ssb_paste")
        return
    end
    local host_blocks, host_complete = ensure_host_blocks_snapshot(state)
    local before = designer_native.snapshot_frame_blocks(state.designer, { allow_save_hook = false }) or {}
    local preview, entry_or_error, section_doc, json_path = state.store_api.paste(
        state.store, state.designer, state.selected_id
    )
    if not preview then
        set_status(state, error_message(entry_or_error), "warn", "粘贴失败", "ssb_paste")
        return
    end
    begin_paste_session(state, before, preview, entry_or_error, section_doc, json_path, host_blocks, host_complete)
end

local function paste_from_clipboard(state)
    if state.paste then
        set_status(state, "请先确认或取消当前局部蓝图预览", "warn", "粘贴进行中", "ssb_paste")
        return
    end
    if type(state.store_api.paste_clipboard) ~= "function" then
        set_status(state, "剪贴板粘贴接口不可用", "warn")
        return
    end
    -- Main Sequence's native EnhancedInput IA_Paste also binds Ctrl+V and may start a stale native preview
    -- on the same input frame before our ExecuteInGameThread callback runs; cancel it cleanly before taking over.
    local ok_p, native_previews = pcall(function() return #state.designer.PlacementPreviews end)
    if ok_p and type(native_previews) == "number" and native_previews > 0 then
        designer_native.cancel_preview(state.designer)
    end
    local host_blocks, host_complete = ensure_host_blocks_snapshot(state)
    local before = designer_native.snapshot_frame_blocks(state.designer, { allow_save_hook = false }) or {}
    local preview, entry_or_error, section_doc, json_path = state.store_api.paste_clipboard(
        state.store, state.designer
    )
    if not preview then
        set_status(state, error_message(entry_or_error), "warn", "局部粘贴", "ssb_clipboard")
        return
    end
    begin_paste_session(state, before, preview, entry_or_error, section_doc, json_path, host_blocks, host_complete)
end

local function copy_or_cut_selection(state, is_cut)
    if type(state.store_api.copy_selection) ~= "function" then
        set_status(state, "局部复制接口不可用", "warn")
        return
    end
    local designer = state.designer
    -- Invalidate any pending delayed selection sync before reading selection.
    state.selection_sync_gen = (state.selection_sync_gen or 0) + 1
    -- Sync our authoritative seamless multi-selection into native SelectedActors first.
    local synced = prune_selection(state)
    if #synced > 0 then
        designer_native.sync_selection_actors(designer, synced, state.hud)
    else
        local ok_sel, sel_count = pcall(function() return #designer.SelectedActors end)
        if not ok_sel or sel_count == 0 then
            local session = designer_native.find_session()
            local actor = designer_native.hovered_block_actor(session, designer)
            if actor then
                state.selection_actors = { actor }
                designer_native.sync_selection_actors(designer, state.selection_actors, state.hud)
            end
        end
    end
    local has_frame = pcall(function() return native.is_valid(designer.Frame) end) and native.is_valid(designer.Frame)
    local entry, report_or_err = state.store_api.copy_selection(state.store, designer, {
        includes_machines = has_frame,
    })
    if not entry then
        set_status(state, error_message(report_or_err), "warn", is_cut and "局部剪切失败" or "局部复制失败", "ssb_clipboard")
        return
    end
    if is_cut then
        local removed, remove_err = designer_native.remove_selected_blocks(designer)
        if not removed then
            set_status(state, "剪切移除原积木失败（已保留选区且未进入粘贴）：" .. tostring(remove_err),
                "error", "局部剪切失败", "ssb_clipboard")
            return
        end
        state.selection_actors = {}
        state.apply_changes_clicked = false
        set_status(state, string.format("已剪切 %d 积木 / %d 机台，正在进入手持预览",
            entry.blocks, entry.machines), "success", "已剪切局部选区", "ssb_clipboard")
    else
        set_status(state, string.format("已复制 %d 积木 / %d 机台，正在进入手持预览",
            entry.blocks, entry.machines), "success", "已复制局部选区", "ssb_clipboard")
    end
    -- Standard editor ergonomics: Ctrl+C / Ctrl+X immediately enters handheld ghost preview!
    if not state.paste then
        paste_from_clipboard(state)
    end
end

function M.poll(state)
    if not state or state.detached then return end
    local session = designer_native.find_session()
    if not session or not native.is_valid(state.designer)
        or session.designer:GetAddress() ~= state.designer:GetAddress() then
        return
    end
    local paste = state.paste
    if not paste or paste.reloading_rotation or paste.restoring_after_block then return end
    sync_paste_status_text(state)
    local ok, preview_count = pcall(function() return #state.designer.PlacementPreviews end)
    if not ok then return end
    if preview_count > 0 then
        paste.empty_preview_polls = 0
        local snap = designer_native.snapshot_preview_blocks(state.designer)
        if snap and #snap > 0 then
            paste.last_preview_blocks = snap
        end
        local ok_v, valid = pcall(function() return state.designer.bValidPlacement end)
        if ok_v and type(valid) == "boolean" then
            paste.last_preview_valid = valid
        end
        return
    end
    -- Lightweight snapshot only (allow_save_hook = false): NEVER invoke GetBlueprintForSaving inside poll!
    local after = designer_native.snapshot_frame_blocks(state.designer, { allow_save_hook = false })
    if after then state.last_blocks = after end
    local added = after and count_new_blocks(paste.before_blocks, after) or 0
    if paste.native_confirm_result == nil and added == 0 and (paste.empty_preview_polls or 0) < 1 then
        paste.empty_preview_polls = 1
        return
    end
    -- Strict confirmation check: native Confirm() hook ReturnValue is authoritative; never guess from click timestamps.
    local was_confirmed
    if paste.native_confirm_result ~= nil then
        was_confirmed = paste.native_confirm_result == true
    else
        was_confirmed = added > 0
    end
    local confirm_blocks = paste.native_confirm_blocks
    local preview_blocks = paste.last_preview_blocks
    end_paste(state, false)
    if not was_confirmed then
        set_status(state, "局部预览已取消", "warn", "预览已取消", "ssb_paste")
        return
    end
    state.paste_confirmed_count = (state.paste_confirmed_count or 0) + 1
    state.apply_changes_clicked = false

    -- Infer exact rigid transform from committed Frame delta -> pre-confirm live preview snapshot -> last preview snapshot.
    -- NEVER fall back to unverified controller pose when queuing interior machines!
    local transform, infer_error
    if added > 0 then
        transform, infer_error = docking.infer_placed_transform(
            paste.before_blocks, after, paste.section_doc or { modules = {} }
        )
    elseif confirm_blocks and #confirm_blocks > 0 then
        transform, infer_error = docking.infer_placed_transform(
            {}, confirm_blocks, paste.section_doc or { modules = {} }
        )
    elseif preview_blocks and #preview_blocks > 0 then
        transform, infer_error = docking.infer_placed_transform(
            {}, preview_blocks, paste.section_doc or { modules = {} }
        )
    else
        infer_error = "missing_confirmed_preview_snapshot"
    end

    if paste.entry.includes_machines and paste.entry.machines > 0 then
        if not paste.section_doc then
            set_status(state, "壳体已确认，但缺少 Canonical JSON，室内机台未排队", "warn", "壳体已确认", "ssb_paste")
            return
        elseif not transform then
            set_status(state, "壳体已确认，但放置变换无法唯一闭合：" .. tostring(infer_error), "warn", "机台未排队", "ssb_paste")
            return
        elseif type(paste.station_id) ~= "number" or paste.station_id <= 0 then
            set_status(state, "壳体已确认，但空间站 ID 无效（独立设计器不支持室内搭建）", "info", "壳体已确认", "ssb_paste")
            return
        end
        local queued, queue_error = machine_paste.queue_pending_job({
            json_path = paste.json_path,
            transform = transform,
            station_id = paste.station_id,
            machine_count = paste.entry.machines,
            -- Leave creative_mode nil so Stage 2 auto-detects live player.bCreative (strictly false in Survival).
        })
        if not queued then
            set_status(state, "室内机台任务排队失败：" .. tostring(queue_error), "error", "机台排队失败", "ssb_paste")
            return
        end
        set_status(state, string.format("壳体已确认；点「应用更改」退出后将自动搭建 %d 台室内机台",
            paste.entry.machines), "success", "壳体已确认", "ssb_paste")
    else
        set_status(state, "局部蓝图壳体已确认", "success", "壳体已确认", "ssb_paste")
    end
end

local function schedule_auto_machine_build(station_id, attempt)
    attempt = attempt or 1
    if machine_paste.ready_machine_count() <= 0 or runtime.machine_executing then
        return
    end
    if type(ExecuteWithDelay) ~= "function" or type(ExecuteInGameThread) ~= "function" then
        return
    end
    local delay_ms = attempt == 1 and 700 or 250
    enqueue_deferred(delay_ms, function()
        if machine_paste.ready_machine_count() <= 0 or runtime.machine_executing then
            return
        end
        -- Ensure we are back in world mode (Designer exited) and target StationObject is live.
        if designer_native.find_session() then
            return
        end
        local station_ready = true
        if type(station_id) == "number" and station_id > 0
            and type(machine_paste.find_station_live) == "function" then
            station_ready = machine_paste.find_station_live(station_id)
        end
        if station_ready then
            M.confirm_pending_machines()
        elseif attempt >= 20 then
            -- Do NOT consume ready_jobs while StationObject is still absent; leave pending bar visible!
            M.mount_pending_machine_bar(nil)
            toast.show("等待空间站就绪",
                "空间站实体暂未就绪，已保留待建室内机台队列；返回世界后请点击底部「开始搭建」",
                "warn", 5.0, "ssb_machines")
        else
            schedule_auto_machine_build(station_id, attempt + 1)
        end
    end)
end

local function finalize_designer_exit(baseline_sig, designer_ref, apply_clicked, station_id)
    -- NEVER call GetBlueprintForSaving on an exited Designer (dereferences NULL+0x968 in native C++!).
    -- Use allow_save_hook=false (reads Frame.BuildingBlocks when populated) OR explicit ApplyChangesButton detection.
    local after_blocks = nil
    if native.is_valid(designer_ref) then
        after_blocks = designer_native.snapshot_frame_blocks(designer_ref, { allow_save_hook = false })
    end
    local after_sig = blocks_signature(after_blocks)
    local frame_changed = baseline_sig ~= "missing" and after_sig ~= "missing" and baseline_sig ~= after_sig
    if frame_changed or apply_clicked == true then
        local count = machine_paste.commit_pending_jobs()
        log(string.format("designer changes applied (frame_changed=%s apply_clicked=%s); committed %d machine jobs",
            tostring(frame_changed), tostring(apply_clicked == true), count))
        if count > 0 then
            local ready = machine_paste.ready_machine_count()
            toast.show("待建室内机台就绪",
                string.format("已应用更改，即将自动搭建 %d 台室内机台...", ready),
                "info", 4.5, "ssb_machines")
            M.mount_pending_machine_bar(nil)
            schedule_auto_machine_build(station_id, 1)
        end
    else
        local count = machine_paste.discard_pending_jobs()
        log(string.format("designer changes discarded; discarded %d machine jobs", count))
    end
end

function M.on_designer_exit(state)
    if not state or state.exit_processed then return end
    state.exit_processed = true
    end_paste(state, false)
    local baseline_sig = blocks_signature(state.entry_baseline_blocks)
    local designer_ref = state.designer
    local apply_clicked = state.apply_changes_clicked == true
    local station_id = nil
    pcall(function()
        if native.is_valid(designer_ref) and native.is_valid(designer_ref.Frame) then
            station_id = designer_ref.Frame.ID
        end
    end)
    -- Delay 400ms on GameThread so Main Sequence finishes applying the Designer changelist into Frame.BuildingBlocks
    -- and settles back into world mode before auto-starting Stage 2 interior machine construction.
    enqueue_deferred(400, function()
        local ok, err = xpcall(function()
            finalize_designer_exit(baseline_sig, designer_ref, apply_clicked, station_id)
        end, debug.traceback)
        if not ok then
            log("finalize_designer_exit failed: " .. tostring(err))
        end
    end)
end

local function unmount_pending_machine_bar()
    runtime.pending_log_count = nil
    local bar = runtime.pending_bar
    if not bar then return end
    runtime.pending_bar = nil
    bar.state.detached = true
    bar.state.active = false
    for address, record in pairs(bar.state.action_records) do
        if runtime.actions[address] == record then runtime.actions[address] = nil end
    end
    for _, item in ipairs(bar.state.mounted) do
        if native.is_valid(item.parent) and native.is_valid(item.child) then
            pcall(function() item.parent:RemoveChild(item.child) end)
        end
    end
end

local function mount_pending_machine_bar(_)
    local count = machine_paste.ready_machine_count()
    if count == 0 then
        unmount_pending_machine_bar()
        return
    end
    local host = theme.find_active_hud_host({
        exclude_classes = { WBP_DesignerHUD_C = true },
        require_clickable = true,
    })
    if not host then
        if runtime.pending_log_count ~= count then
            runtime.pending_log_count = count
            log(string.format("待建室内机台：%d 台；等待世界 HUD 就绪（或调用 confirm_pending_machines）", count))
        end
        return
    end
    if runtime.pending_bar then
        local ok_same, same = pcall(function()
            return native.is_valid(runtime.pending_bar.host_hud)
                and runtime.pending_bar.host_hud:GetAddress() == host.hud:GetAddress()
                and native.is_valid(runtime.pending_bar.count_label)
        end)
        if ok_same and same then
            set_text(runtime.pending_bar.count_label, string.format("待建室内机台：%d 台", count))
            return
        end
        unmount_pending_machine_bar()
    end
    runtime.pending_log_count = nil
    local bar_state = {
        hud = host.hud,
        widget_tree = host.widget_tree,
        owner = host.owner,
        detached = false,
        active = false,
        mounted = {},
        action_records = {},
    }
    local card = theme.create_framed_panel(host.widget_tree, {
        border_color = theme.PALETTE.tones.info,
        border_width = 1.5,
        surface_color = theme.PALETTE.surface,
        padding = { 16, 10, 16, 10 },
    })
    if not card then return end
    local row = construct(bar_state, theme.CLASSES.HORIZONTAL_BOX)
    if not row then return end
    local count_label = label(bar_state, string.format("待建室内机台：%d 台", count), {
        size = 15, color = theme.PALETTE.text_primary,
    })
    local confirm = button(bar_state, "开始搭建", function() M.confirm_pending_machines() end, { clean = true })
    local dismiss = button(bar_state, "忽略", function() M.dismiss_pending_machines() end, { clean = true })
    if not count_label or not confirm or not dismiss then return end
    local s1 = add(bar_state, row, count_label, "machines/count", { 0, 0, 16, 0 })
    if s1 then pcall(function() s1:SetVerticalAlignment(2) end) end
    local s2 = add(bar_state, row, confirm, "machines/confirm", { 0, 0, 8, 0 })
    if s2 then pcall(function() s2:SetVerticalAlignment(2) end) end
    local s3 = add(bar_state, row, dismiss, "machines/dismiss")
    if s3 then pcall(function() s3:SetVerticalAlignment(2) end) end
    add(bar_state, card.body, row, "machines/row")
    local placed = mount_canvas(bar_state, host.canvas, card.outer, {
        anchors = { Minimum = { X = 0.5, Y = 1.0 }, Maximum = { X = 0.5, Y = 1.0 } },
        alignment = { X = 0.5, Y = 1.0 },
        position = { X = 0.0, Y = -96.0 },
        auto_size = true,
        z_order = 900,
    }, "machines/bar")
    if not placed then return end
    visibility(card.outer, true, theme.VISIBILITY.Visible)
    bar_state.active = true
    for address, record in pairs(bar_state.action_records) do
        runtime.actions[address] = record
    end
    runtime.pending_bar = { state = bar_state, host_hud = host.hud, count_label = count_label }
end

function M.mount_pending_machine_bar(state)
    return mount_pending_machine_bar(state)
end

function M.confirm_pending_machines()
    if runtime.machine_executing then return nil, "machine_job_already_active" end
    local jobs = machine_paste.take_ready_jobs()
    if #jobs == 0 then
        unmount_pending_machine_bar()
        return true
    end
    runtime.machine_executing = true
    runtime.machine_reports = {}
    unmount_pending_machine_bar()
    toast.show("室内机台搭建", string.format("正在执行 %d 组室内机台搭建任务...", #jobs), "info", 3.5, "ssb_machines")
    local index = 1
    local function run_next()
        local job = jobs[index]
        if not job then
            runtime.machine_executing = false
            local built, configured, overlap, missing, errors = 0, 0, 0, 0, 0
            for _, report in ipairs(runtime.machine_reports) do
                built = built + (report.built or 0)
                configured = configured + (report.configured or 0)
                overlap = overlap + (report.skipped_overlap or 0)
                missing = missing + (report.skipped_survival_or_missing or 0)
                errors = errors + (report.config_errors or 0)
            end
            local summary = string.format("建造 %d 台，配置 %d 项，重叠跳过 %d，缺料跳过 %d，错误 %d",
                built, configured, overlap, missing, errors)
            log(string.format("machine jobs complete: built=%d configured=%d overlap=%d missing=%d config_errors=%d",
                built, configured, overlap, missing, errors))
            toast.show("室内机台搭建完成", summary, (errors > 0 or missing > 0) and "warn" or "success", 5.0, "ssb_machines")
            if machine_paste.ready_machine_count() > 0 then
                M.mount_pending_machine_bar(nil)
            end
            return
        end
        index = index + 1
        local started, start_error = machine_paste.execute_job(job, function(progress)
            log(string.format("machine job %d/%d %s", index - 1, #jobs,
                tostring(progress.phase or "progress")))
        end, function(report)
            runtime.machine_reports[#runtime.machine_reports + 1] = report
            run_next()
        end)
        if not started then
            if type(machine_paste.requeue_ready_job) == "function"
                and (tostring(start_error):find("station_not_unique", 1, true)
                    or tostring(start_error):find("player_controller_not_unique", 1, true)) then
                machine_paste.requeue_ready_job(job)
            end
            runtime.machine_reports[#runtime.machine_reports + 1] = {
                built = 0, configured = 0, config_errors = 1, start_error = start_error,
            }
            run_next()
        end
    end
    run_next()
    return true
end

function M.dismiss_pending_machines()
    if runtime.machine_executing then return nil, "machine_job_already_active" end
    local jobs = machine_paste.take_ready_jobs()
    unmount_pending_machine_bar()
    if #jobs > 0 then
        toast.show("室内机台任务", "已忽略待建室内机台队列", "warn", 3.0, "ssb_machines")
    end
    return #jobs
end

local function camera_yaw(session)
    local manager = session.controller.PlayerCameraManager
    if not native.is_valid(manager) then return nil end
    local ok, rotation = pcall(function() return manager:GetCameraRotation() end)
    return ok and rotation.Yaw or nil
end

local function any_text_input_focused(state)
    if not state or not state.drawer_open then return false end
    for _, field in ipairs({
        state.name_input,
        state.save_folder_input,
        state.rename_input,
        state.move_input,
        state.new_folder_input,
        state.folder_input,
    }) do
        if native.is_valid(field) then
            local ok, focused = pcall(function() return field:HasKeyboardFocus() end)
            if ok and focused == true then
                return true
            end
        end
    end
    return false
end

reload_preview_at_current_rotation = function(state)
    local paste = state.paste
    if not paste or type(state.store_api.prepare_rotated_preview) ~= "function" then
        return false, "rotation_reload_unavailable"
    end
    if type(paste.json_path) ~= "string" or paste.json_path == "" then
        return false, "missing_canonical_json"
    end
    paste.reloading_rotation = true
    local preview, err = state.store_api.prepare_rotated_preview(
        state.store, state.designer, paste.json_path, paste.controller.drot
    )
    paste.reloading_rotation = false
    if not preview then
        return false, err
    end
    paste.last_preview_blocks = designer_native.snapshot_preview_blocks(state.designer)
    update_paste_overlap_flags(paste, paste.controller.pose)
    restore_game_viewport_focus()
    return true
end

local function schedule_rotation_reload(state, session_id, rollback_drot)
    -- Defer 20ms so any native single-block UDesigner::Rotate/Mirror on the same keypress finishes first,
    -- then our codec-rotated .sav reload cleanly sets the exact target rotation (zero double-rotate race!).
    enqueue_deferred(20, function()
        if not state or state.detached or not state.paste or state.paste.session_id ~= session_id then
            return
        end
        -- Do NOT resurrect a preview that was already confirmed or cancelled during the 20ms window!
        local ok_p, prev_count = pcall(function() return #state.designer.PlacementPreviews end)
        if not ok_p or type(prev_count) ~= "number" or prev_count <= 0 then
            return
        end
        local reloaded, reload_err = reload_preview_at_current_rotation(state)
        if not state.paste or state.paste.session_id ~= session_id then return end
        if not reloaded then
            log("rotated preview reload failed: " .. tostring(reload_err))
            if type(rollback_drot) == "number" then
                state.paste.controller.drot = rollback_drot
                state.paste.controller.pose.drot = rollback_drot
            end
            update_paste_overlap_flags(state.paste, state.paste.controller.pose)
            set_status(state, error_message(reload_err), "warn", "旋转预览失败", "ssb_paste")
        end
        sync_paste_status_text(state)
    end)
end

runtime.on_key = function(action)
    local session = designer_native.find_session()
    if not session then return end
    local state = runtime.attached
    if not state or state.detached or not native.is_valid(state.designer)
        or state.designer:GetAddress() ~= session.designer:GetAddress() then
        return
    end
    if any_text_input_focused(state) then
        return
    end
    local designer = session.designer
    if action == "shift_left" then
        runtime.last_modifier_click_at = os.clock()
        handle_modifier_left_click(state, session, "add")
        return
    elseif action == "alt_left" then
        runtime.last_modifier_click_at = os.clock()
        handle_modifier_left_click(state, session, "remove")
        return
    elseif action == "copy" then
        copy_or_cut_selection(state, false)
        return
    elseif action == "cut" then
        copy_or_cut_selection(state, true)
        return
    elseif action == "paste" then
        paste_from_clipboard(state)
        return
    end
    local paste = state.paste
    if not paste then return end
    local controller = paste.controller
    if action == "lock" then
        controller:toggle_lock()
        local locked = controller.mode == "locked"
        toast.show("局部预览锁定", locked and "已锁定基准点，可自由转视角；方向键平移 / [/]调层 / R旋转 / Enter确认" or "已解除锁定，鼠标跟随0高度锚点（方向键与[/]仍可直接微调）",
            locked and "info" or "warn", 2.5, "ssb_paste_lock")
    elseif action == "rotate" then
        local prev_drot = controller.drot
        controller:rotate_cw()
        schedule_rotation_reload(state, paste.session_id, prev_drot)
    elseif action == "mirror" then
        if not controller:can_mirror() then
            -- Re-load un-mirrored rotated preview so native Mirror() cannot silently flip single-block machine handedness.
            schedule_rotation_reload(state, paste.session_id, nil)
            set_status(state, "包含室内机台时禁止镜像，以保护端口方向", "warn", "已禁止镜像", "ssb_paste")
            return
        end
    elseif action == "confirm" then
        local reason = paste_block_reason(paste)
        if reason then
            set_status(state, paste_block_message(reason), "error", "重叠冲突拦截", "ssb_paste_overlap")
            sync_paste_status_text(state)
            return
        end
        local confirmed, confirm_error = designer_native.confirm_preview(designer)
        if confirmed then
            paste.confirmed_via_key = true
        else
            set_status(state, "原生确认失败：" .. tostring(confirm_error), "error", "确认失败", "ssb_paste")
        end
    elseif action == "left" or action == "right" or action == "forward" or action == "backward"
        or action == "floor_up" or action == "floor_down" then
        local right = action == "right" and 1 or action == "left" and -1 or 0
        local forward = action == "forward" and 1 or action == "backward" and -1 or 0
        local floor = action == "floor_up" and 1 or action == "floor_down" and -1 or 0
        local yaw = 0
        if right ~= 0 or forward ~= 0 then
            yaw = camera_yaw(session)
            if not yaw then
                set_status(state, "无法读取相机朝向，未执行微调", "warn")
                return
            end
        end
        local _, nudge_error = controller:nudge(right, forward, floor, yaw)
        if nudge_error then
            set_status(state, "微调失败：" .. tostring(nudge_error), "warn", "微调失败", "ssb_paste")
        else
            update_paste_overlap_flags(paste, controller.pose)
        end
    end
    sync_paste_status_text(state)
end

function M.detach(state)
    if not state or state.detached then return true end
    end_paste(state, false)
    state.detached = true
    state.active = false
    if runtime.attached == state then runtime.attached = nil end
    for address, record in pairs(state.action_records or {}) do
        if runtime.actions[address] == record then
            runtime.actions[address] = nil
        end
    end
    for index = #(state.mounted or {}), 1, -1 do
        local item = state.mounted[index]
        if native.is_valid(item.parent) and native.is_valid(item.child) then
            local ok, err = pcall(function()
                item.parent:RemoveChild(item.child)
            end)
            if not ok then log("detach remove failed: " .. tostring(err)) end
        end
    end
    state.mounted = {}
    return true
end

local attaching_state

local function fail_attach(state, err)
    M.detach(state)
    attaching_state = nil
    return nil, err
end

local function attach_internal(hud, designer, store_api, store)
    if not native.is_valid(hud) or not native.is_valid(designer) then
        return nil, "invalid_ui_target"
    end
    if type(store_api) ~= "table" or type(store) ~= "table" or type(store.library) ~= "table" then
        return nil, "invalid_store_contract"
    end
    if not native.is_valid(hud.WidgetTree) or not native.is_valid(hud.SaveOptionsContainer) then
        return nil, "missing_native_designer_widgets"
    end
    local canvas = theme.find_canvas_in_hud(hud)
    if not canvas then
        return nil, "missing_native_hud_canvas"
    end
    local owner_ok, owner = pcall(function() return hud:GetOwningPlayer() end)
    if not owner_ok or not native.is_valid(owner) then return nil, "missing_owning_player" end
    -- Lightweight baseline only (allow_save_hook = false): never trigger GetBlueprintForSaving on HUD attach.
    local baseline = designer_native.snapshot_frame_blocks(designer, { allow_save_hook = false })

    local state = {
        hud = hud,
        canvas = canvas,
        widget_tree = hud.WidgetTree,
        designer = designer,
        owner = owner,
        store_api = store_api,
        store = store,
        current_folder = "",
        active = false,
        attached_at = os.clock(),
        drawer_open = false,
        drawer_mode = nil,
        selection_actors = {},
        apply_changes_clicked = false,
        paste_confirmed_count = 0,
        topbar_button_ref = theme.find_topbar_button_ref(hud, hud.SaveOptionsContainer),
        clean_button_ref = theme.find_clean_button_ref(hud),
        mounted = {},
        action_records = {},
        list_pool = {},
        list_refresh_index = 0,
        entry_baseline_blocks = baseline,
        last_blocks = baseline or {},
    }
    log("native button refs: topbar=" .. tostring(state.topbar_button_ref and native.class_name(state.topbar_button_ref) or "nil")
        .. " clean=" .. tostring(state.clean_button_ref and native.class_name(state.clean_button_ref) or "nil"))
    attaching_state = state

    local save_form, save_form_error = build_save_form(state)
    if not save_form then return fail_attach(state, save_form_error) end
    state.save_form = save_form

    local library_panel, library_error = build_library_panel(state)
    if not library_panel then return fail_attach(state, library_error) end
    state.library_panel = library_panel

    state.status = label(state, "就绪：Shift+左键多选保存，或在蓝图库中选择粘贴", {
        size = 12, color = theme.PALETTE.text_secondary, wrap = DRAWER_WIDTH - 28,
    })
    if not state.status then return fail_attach(state, "status_label_failed") end

    local drawer, drawer_error = build_drawer(state)
    if not drawer then return fail_attach(state, drawer_error) end
    state.drawer = drawer

    local drawer_slot, drawer_mount_error = mount_canvas(state, canvas, drawer, {
        anchors = { Minimum = { X = 1.0, Y = 0.5 }, Maximum = { X = 1.0, Y = 0.5 } },
        alignment = { X = 1.0, Y = 0.5 },
        position = { X = -96.0, Y = 16.0 },
        size = { X = DRAWER_WIDTH, Y = DRAWER_HEIGHT },
        auto_size = false,
        z_order = 850,
    }, "mount/drawer")
    if not drawer_slot then return fail_attach(state, drawer_mount_error) end

    state.save_button = topbar_button(state, "保存局部蓝图", function()
        if state.drawer_open and state.drawer_mode == "save" then
            close_drawer(state)
            return
        end
        local count = #prune_selection(state)
        set_text(state.save_folder_input, state.current_folder)
        open_drawer(state, "save")
        set_status(state, string.format("当前已选 %d 块；Shift+左键加选，Alt+左键反选，Ctrl+C/X 即刻手持预览", count),
            "info", "保存局部蓝图", "ssb_selection")
    end)
    if not state.save_button then return fail_attach(state, "save_entry_button_failed") end

    state.library_button = topbar_button(state, "局部蓝图库", function()
        if state.drawer_open and state.drawer_mode == "library" then
            close_drawer(state)
            return
        end
        local refreshed, refresh_error = refresh_library(state)
        if not refreshed then
            set_status(state, error_message(refresh_error), "error", "蓝图库刷新失败", "ssb_library")
        end
        open_drawer(state, "library")
    end)
    if not state.library_button then return fail_attach(state, "library_entry_button_failed") end

    local ref_slot = nil
    if native.is_valid(state.topbar_button_ref) then
        local ok_rs, rs = pcall(function() return state.topbar_button_ref.Slot end)
        if ok_rs and native.is_valid(rs) then ref_slot = rs end
    end

    local save_slot, mount_error = mount(state, hud.SaveOptionsContainer, state.save_button, "mount/save_entry", { 0, 0, 0, 0 })
    if not save_slot then return fail_attach(state, mount_error) end
    theme.copy_slot_layout(save_slot, ref_slot)

    local lib_slot, lib_mount_error = mount(state, hud.SaveOptionsContainer, state.library_button, "mount/library_entry", { 0, 0, 0, 0 })
    if not lib_slot then return fail_attach(state, lib_mount_error) end
    theme.copy_slot_layout(lib_slot, ref_slot)

    -- Bottom-center paste status chip mounted on hud.Canvas (never clipped by topbar, sits cleanly above stats bar)
    local paste_card = theme.create_framed_panel(state.widget_tree, {
        border_color = theme.PALETTE.tones.info,
        border_width = 1.0,
        surface_color = theme.PALETTE.surface,
        padding = { 14, 6, 14, 6 },
    })
    state.paste_status = label(state, "局部蓝图粘贴", {
        size = 12, color = theme.PALETTE.text_primary,
    })
    if not state.paste_status then return fail_attach(state, "paste_status_failed") end
    local mounted
    if paste_card and theme.add_child(paste_card.body, state.paste_status) then
        state.paste_status_box = paste_card.outer
    else
        state.paste_status_box = state.paste_status
    end
    mounted, mount_error = mount_canvas(state, canvas, state.paste_status_box, {
        anchors = { Minimum = { X = 0.5, Y = 1.0 }, Maximum = { X = 0.5, Y = 1.0 } },
        alignment = { X = 0.5, Y = 1.0 },
        position = { X = 0.0, Y = -92.0 },
        auto_size = true,
        z_order = 860,
    }, "mount/paste_status")
    if not mounted then return fail_attach(state, mount_error) end

    visibility(state.paste_status_box, false)
    close_drawer(state)
    visibility(state.details_card, false)
    visibility(state.details_manage_section, false)
    visibility(state.folder_admin_section, false)

    local refreshed, refresh_error = refresh_library(state)
    if not refreshed then return fail_attach(state, refresh_error) end

    state.active = true
    for address, record in pairs(state.action_records) do
        runtime.actions[address] = record
    end

    local bound, bind_error = ensure_keybind()
    if not bound then return fail_attach(state, bind_error) end

    attaching_state = nil
    runtime.attached = state
    return state
end

function M.attach(hud, designer, store_api, store)
    local ok, state, err = pcall(attach_internal, hud, designer, store_api, store)
    if not ok then
        if attaching_state then
            M.detach(attaching_state)
            attaching_state = nil
        end
        return nil, state
    end
    attaching_state = nil
    return state, err
end

function M.has_pending_work()
    return #(runtime.key_queue or {}) > 0
        or #(runtime.deferred_tasks or {}) > 0
        or (runtime.attached and not runtime.attached.detached and runtime.attached.paste ~= nil)
end

function M.tick_gamethread()
    -- 1. Drain keybind actions queued by Win32Async without touching ExecuteInGameThread from background threads.
    local keys = runtime.key_queue
    if keys and #keys > 0 then
        runtime.key_queue = {}
        for _, action in ipairs(keys) do
            run_designer_key_on_gamethread(action)
        end
    end
    -- 2. Flush any overlap-blocked Confirm UI feedback & preview restore outside native ProcessEvent.
    if runtime.attached and not runtime.attached.detached then
        flush_blocked_confirm(runtime.attached)
    end
    -- 3. Drain pure-Lua deferred GameThread tasks whose deadline has arrived.
    local tasks = runtime.deferred_tasks
    if tasks and #tasks > 0 then
        local now = os.clock()
        local remaining = {}
        local due = {}
        for _, task in ipairs(tasks) do
            if task.due_at <= now then
                due[#due + 1] = task.fn
            else
                remaining[#remaining + 1] = task
            end
        end
        runtime.deferred_tasks = remaining
        for _, fn in ipairs(due) do
            local ok, err = xpcall(fn, debug.traceback)
            if not ok then
                log("deferred task failed: " .. tostring(err))
            end
        end
    end
end

function M.dispatch_hovered()
    dispatch_hovered()
end

return M
