# Station Section Blueprints

《主星序 Main Sequence》空间站局部蓝图 Mod（UE4SS Lua + `ms-blueprint-codec` 共享编解码核心），在原生空间站规划界面内支持 `Shift + 左键` 多选、含室内机台双协议保存（自动剔除跨模块边缘建筑并明文报告）、目标块悬浮快贴 + `H` 锁定微调，以及退出规划后的两阶段原生室内机台搭建。

## 版本与 UE4SS 兼容说明（重要）

- **游戏 Build `26885430` 及以上（当前 Steam 最新版）**：必须安装 **UE4SS `4.0.0`**（官方 RE-UE4SS 4.0.0 发布版）；旧版 `3.0.1-beta` 注入 Build `26885430` 后会在数秒内触发访问违例崩溃。
- **UE4SS 4.0.0 启动稳定性**：`ssb_native_designer.lua::find_session` 与 `ssb_machine_paste.lua` 均优先采用定向 `FindAllOf` 查找（不再在游戏启动阶段执行全量 `ForEachUObject` 回调），避免 UE4SS 4.0.0 GameThread 访问违例。
- **历史游戏 Build `26639889`**：兼容 UE4SS `3.0.1-beta`；当前内置目录数据（`ssb_catalog_data.lua` / `catalog-26639889.json`）基于 Build `26639889` 生成。

## 克隆后一键启动调试（兼 Agent 自助分发指引）

前置条件：已按 [INSTALL.md](INSTALL.md) 放入与游戏版本匹配的 **UE4SS `4.0.0`**、PowerShell 7 (`pwsh`) 与 Rust 工具链（`cargo`，首次自动编译 `ms-blueprint-codec.exe`）。

```powershell
git clone https://github.com/iotaxw/main-sequence-workshop.git
cd main-sequence-workshop

# 1. 自动编译 ms-blueprint-codec.exe + 从 test-blueprints/ 播种全套 5 份测试蓝图 + 开启调试沙盒快捷键(F9)并免改游戏目录拉起游戏：
pwsh -NoProfile -File apps/station-section-blueprints/scripts/start-debug.ps1 -SeedTestBlueprints -EnableDebugSandbox
```

### Agent 跨机自助配置清单
1. **核对 UE4SS 版本**：确认 `<游戏>\Windows\MainSequence\Binaries\Win64\ue4ss\` 为 **UE4SS `4.0.0`**（如为旧版 `3.0.1-beta` 在 Build `26885430`+ 上会秒崩）。
2. **一键编译并播种测试蓝图**：运行上述 `start-debug.ps1 -SeedTestBlueprints -EnableDebugSandbox`（若只需编译与播种不启动游戏，加 `-BuildOnly`）。仓库内 [test-blueprints/](test-blueprints/README.md) 已直接附带全部 5 份原创合成测试蓝图（Canonical JSON v2），脚本会自动将其编码并安装到：
   - 原版整站设计：`%LOCALAPPDATA%\MainSequence\Saved\SaveGames\Designs\局部蓝图测试母站.sav`
   - 局部蓝图库：`%LOCALAPPDATA%\MainSequence\Saved\SaveGames\StationSectionBlueprints\`（含 `基础对接/` 与 `异形与多层/` 共 4 套局部蓝图与校验过的 `index.ssb`）
3. **如何免材料进入测试（两种真实可用路径）**：
   - 《主星序 Main Sequence》当前抢先体验版的「新游戏」菜单里**没有**内置创造模式勾选框，且公开仓库遵循隐私与存档边界不提交玩家世界存档（`*_M.sav` / `*_S.sav`）。
   - **路径 A（实机世界完整测两阶段：壳体 + 退出后建室内机台，推荐）**：带 `-EnableDebugSandbox` 启动后，加载任意已有存档或新建一个普通存档进入世界，按 **`F9`** 调用游戏原生 `DMSPlayerController:SetCreativeMode(true/false)` 切换创造模式、按 **`F10`** 调用 `SetCreativeUnlockAllResearch()` 解锁全部科技，右上角会弹出带平滑倒计时进度条（TTL）的原生深蓝科幻风格提示卡并回读真实状态（该辅助模块 `ssb_debug_sandbox.lua` 仅在显式开启调试参数时加载，**绝不进入发布包**），随后走进空间站控制台进规划器载入 **`局部蓝图测试母站`** 即可完整实测全部 5 类场景与两阶段室内机台搭建！
   - **路径 B（纯规划器内交互快速试玩）**：直接在游戏主菜单点击原版 **「设计器 / Designer」** 按钮，即可零门槛免费载入 **`局部蓝图测试母站`** 并测试 `Shift+左键` 多选、含机器保存（跨边界剔除报告）、目标块悬浮快贴、`Tab`/`R`/`H` 锁定微调与 4 套局部蓝图预览（注：独立设计器内无真实世界空间站，不触发退出后的第二阶段室内机台搭建）。
4. **零侵入热重载调试**：启动脚本通过 `UE4SS_MODS_PATHS` 挂载本仓库的 `apps/station-section-blueprints/Mods`，**不修改游戏安装目录**；修改 `Mods/StationSectionBlueprints/Scripts/*.lua` 后在 UE4SS 控制台按 `Ctrl+R` 即可热重载，日志位于 `<游戏Win64目录>\ue4ss\UE4SS.log`。
5. **自定义路径或仅打包**：可显式传 `-GameExe "<路径>"` 或设 `$env:MAIN_SEQUENCE_EXE`；仅编译并打发布 zip：
   ```powershell
   pwsh -NoProfile -File apps/station-section-blueprints/scripts/start-debug.ps1 -BuildOnly -Package
   ```

## 核心操作与快捷键

- **无缝多选与 `Ctrl+C` / `Ctrl+X` / `Ctrl+V`**：在原生规划界面内无需切专用模式，随时 **`Shift + 左键`** 幂等加选、**`Alt + 左键`** 反选移除、普通左键单选或点空白清空；按 **`Ctrl+C`** 复制选中局部（自动带室内机台）并**立即进入手持蓝图虚影预览**，按 **`Ctrl+X`** 在确认全部移除原积木后立即进入手持预览，按 **`Ctrl+V`** 再次从剪贴板取出预览；也可点顶栏「保存局部蓝图」命名存入局部蓝图库（双写 Canonical JSON v2 与原生 `.sav`，自动剔除跨边界建筑并报告数量）。
- **固定 `height=0` 锚点 + 独立微调 + 真多块 90° 旋转**：蓝图虚影固定在 Designer 本地 `height=0` 基准平面随鼠标 16m 网格平滑平移，完全与 `WASD` 移动镜头解耦；**锁定前后**都可随时用 **方向键（`↑`/`↓`/`←`/`→`）** 沿相机朝向微调 ±16m、用 **`[` / `]`**（或 `PageDown`/`PageUp`）升降 ±1 层（±8m）、用 **`R`** 通过 `ms-blueprint-codec` 重载真 90° 旋转虚影（彻底绕过原版 `UDesigner::Rotate` 仅支持单块的限制；含室内机台时禁用镜像 `F` 保护端口手性）。
- **原生 `Confirm` 前置硬拦截防重叠**：挂载单例 `Designer:Confirm` 钩子，无论是左键还是 `Enter` 确认，只要与宿主空间站模块发生 3D AABB 重叠（或宿主占位未完整读取 / 含未知模块），都在原生 C++ 落盘前自动取消并恢复虚影，零重叠落盘。
- **`H` 锁定自由观察 3D 视角**：按 `H` 或鼠标中键冻结鼠标基准点，即可自由旋转/平移 3D 视角检查多层阳台与接口对齐，同时继续用方向键、`[`/`]`、`R` 微调，按 `Enter` 或左键确认、再按 `H` 解锁。
- **退出自动两阶段室内机台搭建**：壳体确认并点击「应用更改」退出规划界面后，自动等待空间站实体就绪并分批通过原生 `AddBuildCommand` 与强类型 `AddInputCommand` 还原室内机台及配方、禁用端口、地下带长度、分流器优先级与过滤槽、容器物流过滤与真实数量、传送器标签、非零调色板（完全服从原生生存材料与科技校验，零作弊；若实体暂未就绪则保留底部「开始搭建」确认条）。

## 当前实测状态

- **自动化验证**：50/50 Lua 行为单测 + 18/18 `luac -p` 语法检查 + 16/16 Rust 编解码测试全部通过。
- **Build `26885430` + UE4SS `4.0.0` 加固**：
  - 修复无缝多选（纯 UE4SS `RegisterKeyBind(Shift/Alt+左键)` 替代崩溃的 `IsInputKeyDown(FKey)`，并通过 `BP_DesignerPawn.ViewTarget` + `USceneComponent:GetOwner()` 精准解包悬停 `BuildingBlock`）、`Ctrl+C`/`Ctrl+X` 即刻手持虚影、多块 `R` 旋转重载与失败自动回滚；
  - 统一由 `main.lua` 单顺序 GameThread 循环驱动按键队列、延迟任务与 Toast 进度条（消除多处 `ExecuteWithDelay -> ExecuteInGameThread` 并发竞态导致的 `Ref was not function` 闪退），并在 `ms-blueprint-codec.exe` 退出前自动把 OS 焦点还给祖先 `MainSequence` 窗口（同步调用 `SetFocusToGameViewport`），彻底避免 `Ctrl+C` / `R` 后镜头与快捷键失焦；
  - 挂载单例 `UpdatePreview` / `Confirm` / `GetBlueprintForSaving` 钩子（避免 UE4SS 4.0.0 重复注/解钩子导致 `0x18` 崩溃），并在错误路径强制清空临时 `GreyscaleValues` / `Blocks`；
  - 二进制核验并修复 `MachinePortInput:TogglePortEnabled`、容器物流过滤真实 `Amount`、以及 `Assembler` 顶层 `disabled_ports` 保留；
  - 完整真机交互与全类建筑配置回读（见 `test-blueprints/README.md`）持续按地毯式清单核验中。

## 安装、单元测试与打包

安装和卸载见 [INSTALL.md](INSTALL.md)。

```powershell
# 运行 Lua 自动化单测（需要 lua 5.4）
cd apps/station-section-blueprints
lua tests/run_tests.lua

# 生成独立发布包（需已编译 ms-blueprint-codec.exe）
pwsh -NoProfile -File scripts/package.ps1 -Version 0.2.0
```

原创代码与文档采用根目录 [MIT License](../../LICENSE)，游戏及其原生内容不在 MIT 授权范围内，详见 [NOTICE](../../NOTICE) 与 [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt)。
