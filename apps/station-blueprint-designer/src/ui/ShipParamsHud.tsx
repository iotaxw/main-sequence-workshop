import React, { useState } from 'react';
import { useI18n } from '../core/i18n';
import type { ShipPowerBucket, ShipStatsReport } from '../core/ship-stats';

interface ShipParamsHudProps {
  stats: ShipStatsReport;
  mobile?: boolean;
  mobileOpen?: boolean;
  onMobileClose?: () => void;
}

function fmtNum(v: number): string {
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}

const ROLE_LABELS: Record<ShipPowerBucket['role'], { zh: string; en: string }> = {
  thruster: { zh: '推进器', en: 'Thrusters' },
  shield: { zh: '护盾', en: 'Shields' },
  weapon: { zh: '武器', en: 'Weapons' },
  mining: { zh: '采矿', en: 'Mining' },
  workstation: { zh: '工作站', en: 'Workstation' },
  other: { zh: '其它', en: 'Other' },
};

interface SystemRowItem {
  key: string;
  label: string;
  value: string;
  title?: string;
}

/**
 * Compact always-on Ship Parameters HUD (replaces Check panel & Inspector sidebar in Ship mode).
 * Displays verified Mass / Thrust / Hull / Speed (+Boost) / Acceleration / Warp Tier,
 * itemized Power generation vs operating-range consumption table, and clean categorized system inventory.
 */
export const ShipParamsHud: React.FC<ShipParamsHudProps> = ({
  stats,
  mobile = false,
  mobileOpen = false,
  onMobileClose,
}) => {
  const { isEn, t } = useI18n();
  const [collapsed, setCollapsed] = useState(false);

  if (mobile && !mobileOpen) return null;

  const p = stats.power;
  const sys = stats.systems;
  const isLowPowerCruise = p.status === 'cruise-deficit' || p.status === 'no-power';
  const powerTone = isLowPowerCruise
    ? 'err'
    : p.status === 'peak-warn'
      ? 'warn'
      : p.status === 'surplus'
        ? 'ok'
        : 'idle';

  const powerStatusText =
    p.status === 'no-power'
      ? t('无电源', 'No Power')
      : p.status === 'cruise-deficit'
        ? t('推进亏电 · 限10m/s', 'Low Pwr · 10m/s')
        : p.status === 'peak-warn'
          ? t('峰值亏电', 'Peak Deficit')
          : p.status === 'surplus'
            ? t('充裕', 'Surplus')
            : t('待机', 'Idle');

  // Show both T1 <=100t and T2 <=400t shipyard limits at all times, highlighting the active bracket
  const t1Active = stats.shipyardTier === 't1';
  const t2Active = stats.shipyardTier === 't2';
  const overT2 = stats.shipyardTier === 't2-tech';

  // Categorized functional module inventory (clean two-column structured list, zero bloat)
  const facilityItems: SystemRowItem[] = [];
  if (stats.moduleCount > 0) {
    facilityItems.push({
      key: 'cargo',
      label: t('货舱', 'Cargo'),
      value:
        sys.containerCount > 0
          ? `${sys.cargoSlots}${t('格', '')} ×${sys.cargoStackMultiplier}`
          : `${sys.cargoSlots}${t('格', '')} ×${sys.cargoStackMultiplier}`,
      title: isEn
        ? `Base 24 slots × ${sys.cargoStackMultiplier} stack (${sys.containerCount} container${sys.containerCount === 1 ? '' : 's'}, +${sys.stackBonusPct}%)`
        : `基础 24 格，堆叠倍率 ×${sys.cargoStackMultiplier}（${sys.containerCount} 货舱容器，+${sys.stackBonusPct}%）`,
    });
  }
  if (sys.workstations > 0) {
    facilityItems.push({
      key: 'workstation',
      label: t('工作站', 'Bench'),
      value: `×${sys.workstations}`,
      title: t('含组装/精炼双队列，制造耗电 10.5 MW', 'Assembler & Refinery queues, 10.5 MW when crafting'),
    });
  }
  if (sys.hangars > 0) {
    facilityItems.push({
      key: 'hangar',
      label: t('机库', 'Hangar'),
      value: `×${sys.hangars}`,
    });
  }
  if (sys.scanners > 0) {
    facilityItems.push({
      key: 'scanner',
      label: t('天文扫描', 'Scanner'),
      value: `×${sys.scanners}`,
    });
  }
  if (sys.bioCollectors > 0) {
    facilityItems.push({
      key: 'bio',
      label: t('生物采样', 'BioCol'),
      value: `×${sys.bioCollectors}`,
    });
  }
  if (sys.landingGears > 0) {
    facilityItems.push({
      key: 'gear',
      label: t('起落架', 'Gear'),
      value: `×${sys.landingGears}`,
    });
  }

  const combatUtilityItems: SystemRowItem[] = [];
  if (sys.shieldCount > 0) {
    combatUtilityItems.push({
      key: 'shield',
      label: t('护盾', 'Shield'),
      value: `${sys.shieldCapacity} (×${sys.shieldCount})`,
      title: isEn
        ? `Capacity ${sys.shieldCapacity}, recharge +${fmtNum(sys.shieldRecharge)}/s`
        : `容量 ${sys.shieldCapacity}，回复 +${fmtNum(sys.shieldRecharge)}/s`,
    });
  }
  if (sys.plasmaCannons > 0) {
    combatUtilityItems.push({
      key: 'cannon',
      label: t('等离子炮', 'Cannon'),
      value: `×${sys.plasmaCannons}`,
    });
  }
  if (sys.plasmaLances > 0) {
    combatUtilityItems.push({
      key: 'lance',
      label: t('长枪', 'Lance'),
      value: `×${sys.plasmaLances}`,
    });
  }
  if (sys.missileLaunchers > 0) {
    combatUtilityItems.push({
      key: 'missile',
      label: t('导弹发射', 'Missile'),
      value: `×${sys.missileLaunchers}`,
      title: isEn ? `${sys.missileSilos} missile silos` : `共 ${sys.missileSilos} 个发射井`,
    });
  }
  if (sys.pointDefences > 0) {
    combatUtilityItems.push({
      key: 'pd',
      label: t('点防御', 'PD'),
      value: `×${sys.pointDefences}`,
    });
  }
  if (sys.miningLasers > 0) {
    combatUtilityItems.push({
      key: 'mining',
      label: t('采矿光', 'Mining'),
      value: `×${sys.miningLasers}`,
    });
  }
  if (sys.tractorBeams > 0) {
    const builtInNote =
      sys.builtInTractorBeams > 0
        ? sys.tractorBeams === sys.builtInTractorBeams
          ? t('内置', 'built-in')
          : t('含内置', '+built-in')
        : '';
    combatUtilityItems.push({
      key: 'tractor',
      label: t('牵引束', 'Tractor'),
      value: builtInNote ? `×${sys.tractorBeams}·${builtInNote}` : `×${sys.tractorBeams}`,
      title:
        sys.builtInTractorBeams > 0
          ? t('基础驾驶舱自带 1 台牵引光束器（250m）', 'Cockpit includes 1 built-in Tractor Beam (250m)')
          : undefined,
    });
  }

  const hasNonThrusterDraw = p.peakMaxMW > p.cruiseMaxMW + 1e-6 && p.cruiseMaxMW > 0;
  const effectiveCollapsed = mobile ? false : collapsed;

  const warpDisplay = !stats.warp.hasWarp
    ? '—'
    : stats.warp.interstellar
      ? t('跨星系', 'Interstellar')
      : t('星系', 'System');

  return (
    <aside
      className={`ship-hud ${effectiveCollapsed ? 'collapsed' : ''} ${mobile ? 'mobile-sheet' : ''}`}
      aria-label={t('飞船参数', 'Ship Parameters')}
    >
      <button
        type="button"
        className="ship-hud-head"
        onClick={() => (mobile ? onMobileClose?.() : setCollapsed((v) => !v))}
        aria-expanded={!effectiveCollapsed}
      >
        <span className="ship-hud-title">
          {effectiveCollapsed ? (
            <span className="ship-hud-mini-line">
              <span>{fmtNum(stats.totalWeightT)}t</span>
              <span className="ship-hud-sep">·</span>
              <span>{fmtNum(stats.totalThrustKN)}kN</span>
              <span className="ship-hud-sep">·</span>
              <span>
                {stats.maxSpeedMS > 0 ? `${Math.round(stats.maxSpeedMS)}/${Math.round(stats.boostSpeedMS)}m/s` : '0m/s'}
              </span>
              <span className="ship-hud-sep">·</span>
              <span className={`ship-hud-tone ${powerTone}`}>
                {fmtNum(p.genMW)}/{fmtNum(p.peakMaxMW)}MW
              </span>
            </span>
          ) : (
            <>
              <span>{t('飞船参数', 'Ship Specs')}</span>
              <span className="ship-hud-tiers" title={t('造船厂基础质量上限（每级繁荣 T1+10t / T2+40t）', 'Base Shipyard Mass Limits (+10t/lv T1, +40t/lv T2)')}>
                <span className={`ship-hud-tier ${t1Active ? 'active' : ''}`}>T1≤100t</span>
                <span className={`ship-hud-tier ${t2Active ? 'active' : overT2 ? 'over' : ''}`}>
                  {overT2 ? 'T2>400t' : 'T2≤400t'}
                </span>
              </span>
            </>
          )}
        </span>
        <span className="ship-hud-chevron" aria-hidden="true">
          {mobile ? '×' : effectiveCollapsed ? '▾' : '▴'}
        </span>
      </button>

      {!effectiveCollapsed && (
        <div className="ship-hud-body">
          {/* Section 1: Core Flight Performance (6 balanced metrics: Mass, Thrust, Hull, Speed/Boost, Accel, Warp) */}
          <div className="ship-hud-grid">
            <div className="ship-hud-metric">
              <span className="ship-hud-k">{t('重量', 'Mass')}</span>
              <span className="ship-hud-v">{fmtNum(stats.totalWeightT)} t</span>
            </div>
            <div className="ship-hud-metric">
              <span className="ship-hud-k">{t('推力', 'Thrust')}</span>
              <span className="ship-hud-v">{fmtNum(stats.totalThrustKN)} kN</span>
            </div>
            <div className="ship-hud-metric">
              <span className="ship-hud-k">{t('结构', 'Hull')}</span>
              <span className="ship-hud-v">{fmtNum(stats.totalHull)}</span>
            </div>
            <div
              className="ship-hud-metric"
              title={
                isLowPowerCruise
                  ? t('推进亏电：实际速度钳位 10 m/s 且无法加力', 'Low power: capped at 10 m/s, boost disabled')
                  : t('常规最大速度 / 加力最大速度', 'Normal max speed / Boost max speed')
              }
            >
              <span className="ship-hud-k">{t('速度 / 加力', 'Speed / Boost')}</span>
              <span className="ship-hud-v">
                {stats.maxSpeedMS > 0 ? (
                  <>
                    <span>{Math.round(stats.maxSpeedMS)}</span>
                    <span className="ship-hud-slash">/</span>
                    <span className={isLowPowerCruise ? 'tone-dim' : ''}>{Math.round(stats.boostSpeedMS)}</span>
                    <span className="ship-hud-unit"> m/s</span>
                  </>
                ) : (
                  '—'
                )}
              </span>
            </div>
            <div className="ship-hud-metric">
              <span className="ship-hud-k">{t('加速度', 'Accel')}</span>
              <span className="ship-hud-v">
                {stats.accelMS2 > 0 ? `${fmtNum(stats.accelMS2)} m/s²` : '—'}
              </span>
            </div>
            <div
              className="ship-hud-metric"
              title={
                stats.warp.hasWarp
                  ? t(
                      `星系内曲速固定 ${stats.warp.warpSpeedMS} m/s（无燃料低速 ${stats.warp.slowWarpSpeedMS} m/s）`,
                      `Fixed in-system warp ${stats.warp.warpSpeedMS} m/s (${stats.warp.slowWarpSpeedMS} m/s unfueled)`
                    )
                  : undefined
              }
            >
              <span className="ship-hud-k">{t('曲速', 'Warp')}</span>
              <span className="ship-hud-v">{warpDisplay}</span>
            </div>
          </div>

          {/* Section 2: Power Generation & Operating-Range Consumption Table */}
          <div className="ship-hud-section">
            <div className="ship-hud-sec-head">
              <span>{t('电力与能耗', 'Power')}</span>
              <span className={`ship-hud-badge ${powerTone}`}>{powerStatusText}</span>
            </div>
            <div className="ship-hud-table">
              <div className="ship-hud-row gen">
                <span>
                  {t('发电', 'Gen')}
                  {sys.reactorCount > 0 ? ` · ${t('堆', 'Rx')}×${sys.reactorCount}` : ''}
                </span>
                <span className="mono">+{fmtNum(p.genMW)} MW</span>
              </div>
              {p.buckets.map((b) => (
                <div key={b.role} className="ship-hud-row">
                  <span>
                    {isEn ? ROLE_LABELS[b.role].en : ROLE_LABELS[b.role].zh} ×{b.count}
                  </span>
                  <span className="mono">
                    {fmtNum(b.minMW)}–{fmtNum(b.maxMW)} MW
                  </span>
                </div>
              ))}
              {hasNonThrusterDraw && (
                <div className="ship-hud-row sub-total">
                  <span>{t('巡航满推', 'Full Cruise')}</span>
                  <span className={`mono ship-hud-tone ${p.cruiseMaxMW > p.genMW + 1e-6 ? 'err' : 'ok'}`}>
                    {fmtNum(p.cruiseMaxMW)} MW
                  </span>
                </div>
              )}
              {p.buckets.length > 0 ? (
                <div className="ship-hud-row total">
                  <span>{hasNonThrusterDraw ? t('峰值耗电', 'Peak Draw') : t('总耗电', 'Total Draw')}</span>
                  <span className={`mono ship-hud-tone ${powerTone}`}>
                    0–{fmtNum(p.peakMaxMW)} MW
                  </span>
                </div>
              ) : (
                <div className="ship-hud-row muted">
                  <span>{t('耗电', 'Draw')}</span>
                  <span className="mono">0 MW</span>
                </div>
              )}
            </div>
          </div>

          {/* Section 3: Categorized Functional Module Inventory */}
          {(facilityItems.length > 0 || combatUtilityItems.length > 0) && (
            <div className="ship-hud-section">
              <div className="ship-hud-sec-head">
                <span>{t('功能模块', 'Modules')}</span>
              </div>
              {facilityItems.length > 0 && (
                <div className="ship-hud-sys-group">
                  {combatUtilityItems.length > 0 && (
                    <div className="ship-hud-subhead">{t('设施与货舱', 'Utility')}</div>
                  )}
                  <div className="ship-hud-sys-grid">
                    {facilityItems.map((item) => (
                      <div key={item.key} className="ship-hud-sys-row" title={item.title}>
                        <span className="ship-hud-sys-k">{item.label}</span>
                        <span className="ship-hud-sys-v">{item.value}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {combatUtilityItems.length > 0 && (
                <div className="ship-hud-sys-group">
                  {facilityItems.length > 0 && (
                    <div className="ship-hud-subhead">{t('攻防与作业', 'Combat & Ops')}</div>
                  )}
                  <div className="ship-hud-sys-grid">
                    {combatUtilityItems.map((item) => (
                      <div key={item.key} className="ship-hud-sys-row" title={item.title}>
                        <span className="ship-hud-sys-k">{item.label}</span>
                        <span className="ship-hud-sys-v">{item.value}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Section 4: Hard validation alerts only when triggered */}
          {stats.alerts.length > 0 && (
            <div className="ship-hud-alerts">
              {stats.alerts.map((a) => (
                <span key={a.code} className={`ship-hud-alert ${a.severity}`}>
                  {isEn ? a.en : a.zh}
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </aside>
  );
};
