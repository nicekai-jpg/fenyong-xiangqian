// ============================================================================
// sim.js —— 《粪涌向前》DEEP SEA DELUGE · 3D 追尾版模拟层（纯数据，无 DOM）
//
// 坐标系统（见 docs/ARCH.md §1）：
//   x = 前进方向（0 → level.length）
//   y = 垂直方向，向下为正（TUNNEL.TOP=150 隧道顶 .. TUNNEL.BOTTOM=830 隧道底）
//   z = 左右方向（TUNNEL.Z_MIN=-340 左墙 .. TUNNEL.Z_MAX=340 右墙）
//   W / axisY=-1 → y 变小（往上）；S → y 变大（往下）
//
// 对外 API（契约，不要改签名）：
//   createWorld(level) / updateSim(game, input, dt) / comboMult(n) / bossActive(game)
// updateSim 只修改 game/world，通过 game.events 抛事件；input = { axisX, axisY, spray }。
// 依赖：config.js（TUNNEL / PHYS / RIVAL / SCORE / RATINGS）、levels.js、util.js。
// 3D 版新增的模拟专用参数统一收在下方 TUNING（报告给 Lead 便于收敛）。
// ============================================================================
import { PHYS, RIVAL, SCORE, TUNNEL, RATINGS } from './config.js';
import { clamp, damp, mulberry32 } from './util.js';
import { FOODS } from './levels.js';

const TAU = Math.PI * 2;

/** 3D 欧氏距离 */
function d3(ax, ay, az, bx, by, bz) {
  const dx = bx - ax, dy = by - ay, dz = bz - az;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}
/** 横截面（y/z）距离 */
function lat2(ay, az, by, bz) {
  const dy = by - ay, dz = bz - az;
  return Math.sqrt(dy * dy + dz * dz);
}

/** 模拟层专用手感 / 公平性参数（config.js 之外的补充，集中此处） */
const TUNING = {
  /* —— 玩家手感 —— */
  cruiseLambda: 3.2,        // 低于巡航速度时向 CRUISE_MAX 收敛的阻尼
  sprayFuelMul: 1.0,        // 喷射耗油倍率（3D 吃食更密、喷射更持久，需要收紧经济）
  sprayTopEff: 0.34,        // 喷射目标速度 = 本泳姿巡航 + (SPRAY_MAX-本泳姿巡航) × 该值（推重比决定顶速）
  sprayTopBulk: 0.10,       // 体型对喷射目标速度的加成（吃饱了喷得更快）
  sprayOverDrag: 28.0,       // 超过喷射目标速度后的回落阻尼（保留一点爆发超额）
  bulkThrustScale: 0.40,    // 体型对喷射加速度的加成倍率（config 的 BULK_THRUST 偏猛）
  sprayMaxBulk: 0.15,       // 体型对喷射硬上限的加成
  sprayBurst: 260,          // 起喷瞬间的前进冲量 px/s
  sprayBurstBulk: 0.35,     // 体型对起喷冲量的加成
  sprayBurstWindow: 0.14,   // 起喷强化推力持续时间（秒）
  sprayBurstRest: 0.55,     // 距上次停喷至少这么久，才给“起喷冲量”（防止高频点喷刷速度）
  sprayBurstThrust: 1.3,    // 强化期的喷射推力倍率
  stunControl: 0.45,        // 受击期间操控衰减
  hitStun: 0.1,             // 受击失控时间
  hitKnock: 220,            // 受击 3D 击退速度 px/s
  bulkGainScale: 0.85,      // 体型成长倍率
  bulkDecay: 0.015,         // 体型自然消化速度 /s
  eatMagnet: 170,           // 食物吸附范围（3D；3 轴对齐比 2D 难，吸附要宽容）
  eatMagnetSpeed: 700,      // 吸附速度 px/s（高速掠过时也拉得回来）
  /* —— 连吃 —— */
  comboWindowBase: PHYS.COMBO_WINDOW,
  comboWindowShrink: 0.055,
  comboWindowMin: 0.9,
  comboCap: 30,
  comboBreakFlavorAt: 10,
  /* —— 障碍公平性 —— */
  hazardHitScale: PHYS.HIT_RADIUS3, // 障碍判定半径 = 视觉半径 × 该系数
  filterDrain: 15,          // 净化网每秒抽走粪能
  filterDrag: 2.2,          // 净化网减速（exp 阻尼系数）
  trashDrag: 2.8,           // 垃圾减速
  eelWarn: 0.7,             // 电鳗扑咬预警时间（秒）
  eelWarnLock: 0.24,        // 预警最后这段时间不再追踪，留出闪避窗口
  eelLungeSpeed: 560,       // 扑咬速度
  eelLungeTime: 0.42,       // 扑咬持续时间
  eelRecover: 0.85,         // 扑咬后硬直
  eelDetectX: 430,          // 扑咬触发距离（前）
  eelDetectLat: 300,        // 扑咬触发距离（y/z 横截面合成）
  eelCooldown: 2.4,         // 两次扑咬冷却
  eelAmpZ: 46,              // 电鳗巡逻 z 摆幅
  spawnGapX: 170,           // 障碍生成的最小前进间距
  spawnGapLat: 150,         // 障碍生成的最小横截面间距
  spawnTries: 16,
  /* —— Boss —— */
  bossTrackLambda: 2.2,     // Boss 跟随玩家的阻尼（y/z）
  bossTrackSpeedY: 320,     // Boss 纵向最大移动速度
  bossTrackSpeedZ: 300,     // Boss 横向最大移动速度
  bossBobY: 50,             // Boss 纵向摆动幅度
  bossBobZ: 60,             // Boss 横向摆动幅度
  bossMouthStandoff: 180,   // Boss 战最小对峙距离
  bossSuckPull: 380,        // 吸气拉扯速度（px/s，玩家可反向游对抗）
  bossSuckBulk: 0.25,       // 体型越大受吸力影响越大
  bossSuckRamp: 0.4,        // 吸力渐入时间
  bossSuckFuelDrain: 7,     // 贴近嘴部时被抽走的粪能 /s
  bossSuckFoodInterval: 2.0,// 吸气阶段掉食物的间隔
  bossRainFoodInterval: 0.5,// 落食阶段掉食物的间隔
  bossFoodZSpread: 260,     // Boss 掉食的横向散布
  bossJetSpeed: 450,        // 冲水弹速度（可躲）
  bossJetRadius: 15,
  bossJetDmg: 8,            // 冲水弹伤害
  bossJetWindup: 0.5,       // 每发冲水弹的预警时间（预警开始时锁定方向）
  bossJetInterval: 1.3,     // 两发之间的间隔
  bossJetLife: 2.6,
  bossJetSpread: 0.12,      // 瞄准角度随机偏移
  bossBiteRange: 210,       // 吸气时：玩家离嘴小于这个水平距离会被“咬”
  bossBiteWarn: 0.45,       // 咬之前的预警时间
  bossBiteInterval: 2.2,    // 两次咬的间隔
  bossBiteDmg: 10,          // 被咬伤害
  bossBiteLat: 16,          // 咬的横截面容差附加
  bossMouthOpenMin: 0.55,   // 嘴张开到该程度喷射才造成伤害
  bossHitCone: 0.24,        // 命中锥：横截面误差 <= 嘴半径 + dx*该系数
  bossWeakMul: 1.8,         // 命中嘴巴弱点的伤害倍率
  bossNoHitToastCd: 4,
  bossScore: 3000,
  /* —— 对手 AI —— */
  rivalSkillSpread: 0.07,   // 同关对手之间的水平差异
  rivalCruiseK: 0.68,       // 巡航速度 = RIVAL.MAX_VX × 该值
  rivalRubberMax: 0.42,     // 落后玩家时最高速度补偿
  rivalRubberRange: 900,    // 补偿满额所需的落后距离
  rivalLeadEase: 0.9,       // 领先玩家较多时的收油
  rivalLat: 520,            // 横向最大速度
  rivalVert: 480,           // 纵向最大速度
  rivalDampLambda: 6,       // 横/纵向响应
  rivalSeekBand: 150,       // 追食物时误差归一化距离
  rivalSprintTime: 0.9,     // 冲刺持续
  rivalSprintCd: 2.0,       // 冲刺冷却
  rivalSprintMul: 1.3,      // 冲刺速度倍率
  rivalStuckTime: 1.3,      // 判定卡死的时间
  rivalUnstickTime: 0.9,    // 脱困持续时间
  rivalProjectSpeed: 520,   // 结算时为未完成对手推算完赛时间的兜底速度
  /* —— 统计 —— */
  literRate: 3.2,           // 喷射升数统计（升/秒）
};

/* ========================================================================== */
/* 世界构建                                                                    */
/* ========================================================================== */

export function createWorld(level) {
  const rng = mulberry32(level.seed ?? 12345);
  const bounds = {
    top: TUNNEL.TOP,
    bottom: TUNNEL.BOTTOM,
    zMin: TUNNEL.Z_MIN,
    zMax: TUNNEL.Z_MAX,
  };
  const world = {
    level,
    length: level.length,
    finishX: Math.max(1000, level.length - 260),
    surfaceY: level.surfaceY ?? TUNNEL.SURFACE,
    sprint: !!level.sprint,
    sprintTime: level.sprintTime ?? 60,
    tutorial: !!level.tutorial,
    bounds,
    rng,
    foods: [],
    hazards: [],
    rivals: [],
    boss: level.boss ? createBoss(level.boss) : null,
    player: null,
    elapsed: 0,
    finished: false,
    raceOver: false,
    eatenCount: 0,
  };

  const midY = (bounds.top + bounds.bottom) / 2;

  // 会暂停的拷问：每道题一个坑位（进度比例），答掉标 done，冲过标 missed。
  // 存在 world 上而不是按 quizAsked 顺序推进：关掉重开、冲刺高速跨段都不会错位。
  // 冲刺一局 60 秒，前 40 秒随手就能冲到 40% 开外：坑位压到中后段，别让窗口白白跨过去
  const qo = world.sprint ? { n: QUIZ_PER_SPRINT, from: 0.1, to: 0.62, tutorial: false }
    : world.tutorial ? { n: QUIZ_PER_TUTORIAL, from: 0.86, to: 0.86, tutorial: true }
      : { n: QUIZ_PER_LEVEL, from: 0.2, to: 0.86, tutorial: false };
  // 比例与状态分开放：一个存「第几道在全程的百分之几」，一个存 pending/done/missed
  world.quizSlotRatio = Array.from({ length: qo.n }, (_, i) => qo.tutorial
    ? qo.from
    : qo.from + ((i + 0.5) / qo.n) * (qo.to - qo.from));
  world.quizSlotState = world.quizSlotRatio.map(() => 'pending');
  if (world.quizAsked === undefined) world.quizAsked = 0;
  if (world.quizEnterAsked === undefined) world.quizEnterAsked = 0;

  world.player = {
    x: PHYS.PLAYER_X0,
    y: (level.surfaceY ?? TUNNEL.SURFACE) + 90,
    z: 0,
    vx: 0, vy: 0, vz: 0,
    r: PHYS.PLAYER_R,
    fuel: PHYS.FUEL_START,
    bulk: 0,
    hp: PHYS.HP_MAX,
    inv: 0,
    spraying: false,
    sprayFxT: 0,
    sprayBurstT: 0,
    sprayRest: 1,
    stun: 0,
    totalEaten: 0,
    combo: 0,
    comboTimer: 0,
    overdrive: 0,
    hitFlash: 0,
    lastHitSrc: null,
    briefWear: 0,
    briefLost: false,
    briefTear: 0,
    poopTint: null,
    poopTint2: null,
    poopThin: 0,
    poopT: 0,
    filth: 0,
    oxygen: TUNNEL.OXYGEN_MAX,
    oxygenLow: false,
    breathe: false,
    breathT: 0,
    name: '你',
  };

  // 先撒障碍（食物要避开障碍，避免“食物挂在礁石里”的不公平摆位）
  const hazardMaxX = level.boss ? level.boss.triggerX - 420 : level.length - 800;
  for (const hz of level.hazardTable) {
    const span = Math.max(1200, hazardMaxX - 900);
    // density = 每像素期望个数；×0.3 让赛道“有障碍但不至于堵死”
    const count = Math.max(1, Math.round(span * hz.density * 0.3));
    for (let i = 0; i < count; i++) {
      const spot = pickHazardSpot(rng, world, 900, hazardMaxX, bounds);
      if (hz.type === 'eel') {
        world.hazards.push(createEel(spot.x, spot.y, spot.z, rng, i));
      } else if (hz.type === 'filter') {
        const r = rng.range(52, 74);
        world.hazards.push({
          id: `filter-${i}`, type: 'filter', x: spot.x, y: spot.y, z: spot.z, r,
          hitR: r * TUNING.hazardHitScale,
          dmg: 0, drain: TUNING.filterDrain, phase: rng.range(0, TAU),
          sway: 10, baseY: spot.y, baseZ: spot.z,
        });
      } else if (hz.type === 'trash') {
        const r = rng.range(24, 34);
        world.hazards.push({
          id: `trash-${i}`, type: 'trash', x: spot.x, y: spot.y, z: spot.z, r,
          hitR: r * TUNING.hazardHitScale,
          dmg: 0, slow: TUNING.trashDrag, phase: rng.range(0, TAU),
          baseY: spot.y, baseZ: spot.z,
        });
      } else if (hz.type === 'rat') {
        const r = rng.range(14, 20);
        world.hazards.push({
          id: `rat-${i}`, type: 'rat', x: spot.x, y: spot.y, z: spot.z, r,
          hitR: r * 1.2, dmg: 6, vx: -rng.range(120, 220), vy: rng.range(-30, 30),
          phase: rng.range(0, TAU), baseY: spot.y, alive: true,
        });
      } else if (hz.type === 'pipejet') {
        world.hazards.push({
          id: `pipe-${i}`, type: 'pipejet', x: spot.x, y: spot.y, z: spot.z,
          r: 34, hitR: 40, dmg: 10, alive: true, life: 0, cool: rng.range(0, 2.4),
          jetT: 0, phase: rng.range(0, TAU), baseY: spot.y, baseZ: spot.z,
          dirZ: rng() < 0.5 ? 1 : -1,
        });
      } else if (hz.type === 'manhole') {
        world.hazards.push({
          id: `manhole-${i}`, type: 'manhole', x: spot.x, y: spot.y, z: spot.z,
          r: rng.range(52, 70), hitR: 60, dmg: 12, alive: true,
          vx: 0, vy: rng.range(140, 240), phase: rng.range(0, TAU), baseY: spot.y,
        });
      } else if (hz.type === 'mine') {
        const r = rng.range(40, 54);
        world.hazards.push({
          id: `mine-${i}`, type: 'mine', x: spot.x, y: spot.y, z: spot.z, r,
          hitR: r * TUNING.hazardHitScale, dmg: 26, alive: true,
          phase: rng.range(0, TAU), baseY: spot.y,
        });
      } else if (hz.type === 'gate') {
        const r = rng.range(64, 86);
        world.hazards.push({
          id: `gate-${i}`, type: 'gate', x: spot.x, y: spot.y, z: spot.z, r,
          hitR: r * TUNING.hazardHitScale, dmg: 18,
          phase: rng.range(0, TAU), baseY: spot.y,
          amp: rng.range(120, 210), speed: rng.range(1.1, 1.9),
        });
      } else {
        const r = rng.range(38, 58);
        world.hazards.push({
          id: `rock-${i}`, type: 'rock', x: spot.x, y: spot.y, z: spot.z, r,
          hitR: r * TUNING.hazardHitScale,
          dmg: 1, phase: rng.range(0, TAU),
        });
      }
    }
  }

  // 水流带（顺流 +1 / 逆流 -1）
  world.currents = [];
  if (level.sprint) {
    for (let i = 0; i < (level.currentCount ?? 5); i++) {
      const cx = 3000 + i * (level.currentEvery ?? 9000) + rng.range(-300, 300);
      const dir = i % 3 === 2 ? -1 : 1;
      world.currents.push({
        id: `current-${i}`, x: cx, y: clamp(rng.range(bounds.top + 200, bounds.bottom - 200), bounds.top + 200, bounds.bottom - 200),
        z: rng.range(-120, 120), r: 260, dir, strength: dir > 0 ? 420 : 320,
      });
    }
  }

  // 冲刺加速带
  world.boosts = [];
  if (level.sprint && level.boostEvery) {
    for (let i = 0; i < (level.boostCount ?? 12); i++) {
      const bx = 2200 + i * level.boostEvery + rng.range(-200, 200);
      const by = clamp(rng.range(bounds.top + 120, bounds.bottom - 120), bounds.top + 120, bounds.bottom - 120);
      world.boosts.push({
        id: `boost-${i}`, type: 'boost', x: bx, y: by, z: rng.range(-160, 160),
        r: 190, used: false, phase: rng.range(0, TAU),
      });
    }
  }

  // 食物：沿赛道洒点 + 三三两两的“串”让连吃更爽；每串围绕一个 3D 有效中心
  const step = 104;
  let foodIdx = 0;
  for (let x = 520; x < level.length - 620; x += step * (0.75 + rng() * 0.9)) {
    const cluster = 1 + (rng() < 0.28 ? rng.int(1, 3) : 0);
    const center = pickFoodSpot(rng, world, x, 34);
    if (!center) continue;
    for (let c = 0; c < cluster; c++) {
      const def = pickWeightedRng(rng, level.foodTable, (e) => e.weight);
      const food = FOODS[def.type];
      if (!food) continue;
      const fx = x + rng.range(-46, 46) + c * 46;
      const fr = food.r * rng.range(0.92, 1.1);
      // 约 36% 的食物飘在水面上（好换气、好抢），其余在水下
      const onSurface = rng() < 0.36;
      let fy = onSurface
        ? world.surfaceY + rng.range(4, 46)
        : clamp(center.y + rng.range(-80, 80), bounds.top + 80, bounds.bottom - 80);
      let fz = clamp(center.z + rng.range(-80, 80), bounds.zMin + 60, bounds.zMax - 60);
      if (!onSurface && !isFoodSpotClear(world, fx, fy, fz, fr)) {
        fy = center.y;
        fz = center.z;
      }
      world.foods.push({
        id: `${def.type}-${foodIdx++}`,
        type: food.id,
        def: food,
        x: fx, y: fy, z: fz, r: fr,
        bob: rng.range(0, TAU),
        surface: onSurface,
        eaten: false,
      });
    }
  }

  // 对手：同一关里也有水平差异，横向错开出生
  const names = level.rivalNames ?? [];
  const palette = ['#6ff3ff', '#ff7ac8', '#b7ff6a', '#a98bff'];
  names.forEach((name, i) => {
    const baseSkill = level.rivalSkill ?? 0.9;
    const skill = clamp(baseSkill + (rng() * 2 - 1) * TUNING.rivalSkillSpread, 0.55, 1.2);
    world.rivals.push({
      name,
      x: PHYS.PLAYER_X0 - 40 - i * 90,
      y: midY + (i % 2 ? -80 : 80),
      z: (i % 2 ? 140 : -140) + rng.range(-40, 40),
      vx: 0, vy: 0, vz: 0,
      r: PHYS.PLAYER_R * 0.94,
      fuel: 70,
      bulk: 0,
      totalEaten: 0,
      skill,
      color: palette[i % palette.length],
      spraying: false,
      sprayFxT: 0,
      finishTime: null,
      finishProjected: false,
      target: null,
      think: 0,
      inv: 0,
      sprintT: 0, sprintCd: 0,
      checkT: 0, lastX: PHYS.PLAYER_X0, stuckT: 0, unstickT: 0,
      side: i % 2 === 0 ? 1 : -1,
      avgVx: 320,
    });
  });

  return world;
}

function pickHazardSpot(rng, world, minX, maxX, bounds) {
  let spot = { x: minX, y: (bounds.top + bounds.bottom) / 2, z: 0 };
  for (let attempt = 0; attempt < TUNING.spawnTries; attempt++) {
    spot = {
      x: rng.range(minX, maxX),
      y: rng.range(bounds.top + 90, bounds.bottom - 90),
      z: rng.range(bounds.zMin + 90, bounds.zMax - 90),
    };
    let ok = true;
    for (const h of world.hazards) {
      const dx = Math.abs(h.x - spot.x);
      const lat = lat2(h.y, h.z ?? 0, spot.y, spot.z);
      if (dx < TUNING.spawnGapX && lat < TUNING.spawnGapLat) { ok = false; break; }
    }
    if (ok) break;
  }
  return spot;
}

function isFoodSpotClear(world, x, y, z, r) {
  for (const h of world.hazards) {
    if (h.type === 'eel' || h.type === 'jet') continue; // 会动的先不管
    const rr = (h.hitR ?? h.r) + r + 16;
    if (d3(x, y, z, h.x, h.y, h.z ?? 0) < rr) return false;
  }
  return true;
}

function pickFoodSpot(rng, world, x, r) {
  const b = world.bounds;
  for (let attempt = 0; attempt < 10; attempt++) {
    const y = rng.range(b.top + 90, b.bottom - 90);
    const z = rng.range(b.zMin + 70, b.zMax - 70);
    if (isFoodSpotClear(world, x, y, z, r)) return { y, z };
  }
  return null;
}

function createEel(x, y, z, rng, i) {
  return {
    id: `eel-${i}`,
    type: 'eel',
    x, y, z, baseY: y, baseZ: z,
    r: 30,
    hitR: 30 * TUNING.hazardHitScale,
    dmg: 1, slow: 1,
    vx: rng.range(40, 110) * (rng() < 0.5 ? 1 : -1),
    vy: 0, vz: 0,
    amp: rng.range(20, 50),
    ampZ: rng.range(20, TUNING.eelAmpZ),
    phase: rng.range(0, TAU),
    range: rng.range(260, 520),
    homeX: x,
    aggro: 0,
    state: 'patrol',      // patrol | warn | lunge | recover
    warnT: 0, warnDur: 0, lungeT: 0, recoverT: 0,
    cool: rng.range(0, TUNING.eelCooldown),
    targetX: x, targetY: y, targetZ: z,
    dir: 0,
  };
}

function createBoss(def) {
  const z = def.z ?? 0;
  return {
    def,
    name: def.name,
    enName: def.enName,
    x: def.x,
    y: def.y,
    z,
    hp: def.hpMax,
    hpMax: def.hpMax,
    active: false,
    dead: false,
    phase: 'idle',
    phaseT: 0,
    cycle: 0,
    dropT: 0.5,
    foodT: 0.8,
    jetT: 0,
    jetCharging: false,
    hitFxT: 0,
    hurtT: 0,
    mouthOpen: 0.4,
    suck: 0,
    biteCd: 0,
    biteWarn: 0,
    biteFlash: 0,
    jetAimX: 0,
    jetAimY: 0,
    jetAimZ: 0,
    mouth: {
      x: def.x + def.mouth.dx,
      y: def.y + def.mouth.dy,
      z: z + (def.mouth.dz ?? 0),
      r: def.mouth.r,
    },
  };
}

/* ========================================================================== */
/* 主更新                                                                      */
/* ========================================================================== */

/* ------------------------------ 进化词条（三选一） ------------------------------ */
export const UPGRADES = [
  { id: 'jet',    name: '窜天炮', icon: '🚀', max: 3, desc: '喷射推力 +18% / 级' },
  { id: 'glide',  name: '滑水',   icon: '🌊', max: 3, desc: '巡航速度 +8% / 级' },
  { id: 'tank',   name: '大粪量', icon: '🛢', max: 2, desc: '喷射耗粪 -25% / 级' },
  { id: 'gut',    name: '大胃王', icon: '🍽', max: 2, desc: '吃食物得分 +20% / 级' },
  { id: 'lungs',  name: '铁肺',   icon: '🫁', max: 2, desc: '氧气上限 +25、回氧 +30% / 级' },
  { id: 'magnet', name: '磁铁鼻', icon: '🧲', max: 1, desc: '附近食物自动被吸过来' },
  { id: 'armor',  name: '防溅皮', icon: '🛡', max: 2, desc: '受击伤害 -30% / 级' },
  // 这两张不吃三选一，只能靠拷问答出来（见 quiz.js 的 BOONS / HEXES）
  { id: 'paper',  name: '纸多名堂', icon: '🧻', max: 2, desc: '擦屁股没含糊：喷射耗粪 -20% / 次', quiz: true },
  { id: 'stuffed', name: '塞满了',  icon: '💩', max: 1, desc: '自产自销：巡航速度 +10%', quiz: true },
];
const UPGRADE_MAP = Object.fromEntries(UPGRADES.map((u) => [u.id, u]));

function upCount(game, id) {
  return (game.upgrades && game.upgrades[id]) || 0;
}

/** 拷问换来的霉头（本局有效）：walk 背对走 / blurry 糊眼漏氧 / clumsy 湿手打滑 */
const HEXES = {
  walk:   { name: '跟倒着走路一样', icon: '🚶', desc: '喷射推力 -15%' },
  blurry: { name: '糊眼',           icon: '💦', desc: '氧气消耗 +25%、回氧 -20%' },
  clumsy: { name: '湿手打滑',       icon: '🫠', desc: '上下方向速度 -20%' },
};
function hexOn(game, id) {
  return !!(game && game.hexes && game.hexes[id]);
}

/** HUD / 结算用：这一局身上挂着的加成和霉头 */
export function quizLoadout(game) {
  const out = { boons: [], hexes: [] };
  for (const u of UPGRADES) {
    if (u.quiz && upCount(game, u.id) > 0) out.boons.push({ id: u.id, name: u.name, icon: u.icon, level: upCount(game, u.id) });
  }
  for (const id of Object.keys(HEXES)) if (hexOn(game, id)) out.hexes.push({ id, ...HEXES[id] });
  return out;
}

/** 随机抽 3 个还没满级的词条 */
export function rollUpgradeChoices(game) {
  const owned = game.upgrades || {};
  const pool = UPGRADES.filter((u) => (owned[u.id] || 0) < u.max);
  for (let i = pool.length - 1; i > 0; i--) {
    const j = (Math.random() * (i + 1)) | 0;
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, 3);
}

/** 选一个词条（本局永久叠加） */
export function pickUpgrade(game, id) {
  if (!UPGRADE_MAP[id]) return null;
  game.upgrades = game.upgrades || {};
  const cur = game.upgrades[id] || 0;
  if (cur >= UPGRADE_MAP[id].max) return null;
  game.upgrades[id] = cur + 1;
  game.events.push({ type: 'upgrade', id, level: game.upgrades[id], name: UPGRADE_MAP[id].name });
  return game.upgrades[id];
}

/* ------------------------------ 下水道拷问 ------------------------------ */
/*
 * 战役模式专属（冲刺模式不弹）。到进度点触发，弹窗期间 sim 冻结，
 * 玩家二选一后由 applyQuizChoice 把结果写回 game.events。
 * 题库与出题规则在 quiz.js，这里只负责「什么时候弹 / 怎么结算」。
 */

/** 每张图最多问几道（按关卡内进度平均分布） */
export const QUIZ_PER_LEVEL = 3;

/** 60 秒冲刺一局时间短，问少了不中断节奏，问多了只剩打扰 */
export const QUIZ_PER_SPRINT = 2;

/** 教学关要一步步带人学操作，只在快冲线时问一次当彩蛋 */
export const QUIZ_PER_TUTORIAL = 1;

/** 每个进度点触发窗口有多宽（占全程比例）：冲刺一帧就能冲过去，窗口要够宽 */
const QUIZ_BAND = 0.035;

/** 途中拷问：按住喷射累计这么久（秒），水里伸出一张嘴边游边问 */
export const QUIZ_ENTER_HOLD = 2.2;
/** 途中拷问的答题时限（秒，按游戏时间；答题期间游戏不暂停） */
export const QUIZ_ENTER_TIME = 7;

/** 本关的拷问配额（冲刺少一道，教程只问一次） */
export function quizQuota(game) {
  const w = game?.world;
  if (!w) return QUIZ_PER_LEVEL;
  if (w.tutorial) return QUIZ_PER_TUTORIAL;
  if (w.sprint) return QUIZ_PER_SPRINT;
  return QUIZ_PER_LEVEL;
}

/** 本局总共会冒出几张嘴：进度点那几张（会暂停）+ 途中杜甫那几张（不暂停） */
export function quizTotal(game) {
  const w = game?.world;
  if (!w || w.tutorial) return quizQuota(game);   // 教程关不插嘴，别打乱教学节奏
  return quizQuota(game) + quizEnterQuota(game);
}

/** 途中拷问配额：关卡越长越容易撞上（每 ~18% 进度拿一张，最多 3 张） */
export function quizEnterQuota(game) {
  const w = game?.world;
  if (!w || w.tutorial) return 0;
  const byLength = Math.floor((w.finishX || 26000) / 5000);
  if (w.sprint) return Math.min(2, byLength);
  return Math.min(3, byLength);
}

/** 会暂停的拷问：每道题一个坑位，状态 pending / done / missed */
function quizSlots(game) {
  const w = game?.world;
  return (w && Array.isArray(w.quizSlotState)) ? w.quizSlotState : [];
}

/** 第 i 道拷问在全程的百分之几 */
function quizSlotRatio(game, i) {
  const w = game?.world;
  // 教程关有一步步的引导要跟，前面插嘴会打乱节奏：只在最后一段（冲线前）问
  if (w && w.tutorial) return 0.86;
  const r = w && w.quizSlotRatio ? w.quizSlotRatio[i] : undefined;
  return r ?? (i + 0.5) / quizQuota(game);
}

/** 头一道还没处理的拷问坑位；没有则 -1 */
function quizNextIndex(game) {
  const w = game?.world;
  if (!w) return -1;
  if (!Number.isInteger(w.quizAsked)) w.quizAsked = 0;
  return quizSlots(game).indexOf('pending');
}

/** 进度是否已进入第 i 个拷问点（教程允许整段提前，别让它一帧被冲过去） */
export function quizReached(game, i) {
  const w = game?.world;
  if (!w || !(w.finishX > 0)) return false;
  if (w.tutorial) return w.player.x >= quizSlotRatio(game, i) * w.finishX;
  return w.player.x >= quizSlotRatio(game, i) * w.finishX - w.finishX * QUIZ_BAND;
}

/** 坑位自己的窗口已经过去了（问到了没轮到它） */
function quizSlotPassed(game, i) {
  const w = game.world;
  return w.player.x >= quizSlotRatio(game, i) * w.finishX + w.finishX * QUIZ_BAND;
}

/**
 * 坑位结算（每帧、判位之前跑一次）：
 *   排在「上一个被抛出的坑位」前面的 pending：已经甩在身后 → missed，不回头补问；
 *   排在后面的 pending：留着，等它自己的窗口到了再问。
 */
function settleQuizSlots(game) {
  const w = game.world;
  if (!w || game.flags.quiz !== false || game.dead || w.tutorial) return;
  const slots = quizSlots(game);
  let called = slots.lastIndexOf('called');
  for (let i = 0; i < slots.length; i++) {
    if (called >= 0 && i > called) break;
    if (slots[i] === 'pending' && quizSlotPassed(game, i)) slots[i] = 'missed';
  }
}

/** 由 main.js 调：当前该问的是第几个拷问点，没有则 -1 */
export function nextQuizIndex(game) {
  const i = quizNextIndex(game);
  if (i < 0 || !quizReached(game, i)) return -1;
  return i;
}

/** 本关已经问过几道（HUD 显示） */
export function quizAskedCount(game) {
  return game?.world?.quizAsked || 0;
}

/** 玩家答完：把结果结算进玩家状态，并广播 quizResult 事件 */
export function applyQuizChoice(game, question, choice, opts) {
  const w = game.world;
  if (!w || !question) return null;
  const p = w.player;
  // 途中题没写到某一边的结果时，走「不认」那一档兜底：保证每条路都有结果
  const res = (question.yes || question.no)
    ? (choice === 'yes' ? question.yes : question.no)
    : (question.res?.[choice] || question.res?.no || question.res?.yes || null);
  if (!res) return null;

  const gains = { fuel: 0, hp: 0, filth: 0, score: 0 };
  const before = { fuel: p.fuel, hp: p.hp };

  if (res.fuel > 0) gains.fuel = Math.min(res.fuel, PHYS.FUEL_MAX - p.fuel);
  if (res.fuel < 0) gains.fuel = Math.max(res.fuel, -p.fuel);
  p.fuel = clamp(p.fuel + (res.fuel || 0), 0, PHYS.FUEL_MAX);
  gains.fuel = p.fuel - before.fuel;

  if (res.hp < 0 && p.hp + res.hp <= 0) {
    // 拷问不直接打死人：最少留 1 血
    gains.hp = 1 - p.hp;
  } else {
    gains.hp = (res.hp || 0) > 0
      ? Math.min(res.hp, PHYS.HP_MAX - p.hp)
      : Math.max(res.hp || 0, -p.hp + 1);
  }
  p.hp = clamp(p.hp + (res.hp || 0), 1, PHYS.HP_MAX);
  if (p.hp < before.hp) p.hitFlash = 1;

  gains.filth = res.filth || 0;

  // 拷问换来的「词条」：题目结果里带 boon / hex 的，答了就挂上本局不撤
  // （三选一抽不到的加成、也躲不掉的霉头，全在题库里写）
  if (res.boon) {
    const max = (UPGRADE_MAP[res.boon] && UPGRADE_MAP[res.boon].max) || 1;
    game.upgrades = game.upgrades || {};
    game.upgrades[res.boon] = Math.min(max, (game.upgrades[res.boon] || 0) + 1);
    gains.boon = res.boon;
    gains.boonName = UPGRADE_MAP[res.boon] ? UPGRADE_MAP[res.boon].name : res.boon;
  }
  if (res.hex) {
    game.hexes = game.hexes || {};
    game.hexes[res.hex] = 1;
    gains.hex = res.hex;
    gains.hexName = HEXES[res.hex] ? HEXES[res.hex].name : res.hex;
  }

  // 拷问记账：答了几道、认了几次、赖了几次、净赚/净亏多少（结算页要用）
  if (!game.stats.quiz) game.stats.quiz = { asked: 0, yes: 0, no: 0, net: 0, worst: null };
  const qs = game.stats.quiz;
  qs.asked += 1;
  if (choice === 'yes') qs.yes += 1; else qs.no += 1;
  const net = gains.fuel + gains.hp - gains.filth;
  qs.net += net;
  if (!qs.worst || net < qs.worst.net) {
    qs.worst = { qid: question.id, tag: question.tag || '', net };
  }

  // opts.silent：层叠追问的第一层——记账但不占拷问次数、不额外加分，
  // 免得一关「问 3 道」变成「问 6 道」
  if (!opts?.silent) {
    w.quizAsked = (w.quizAsked || 0) + 1;
    // 途中题（enter）改的是自己的账，不动进度坑位；会暂停的那几道答掉就把 called 标成 done
    if (question.pool !== 'enter') {
      const slots = quizSlots(game);
      const k = slots.indexOf('called');
      if (k >= 0) slots[k] = 'done';
    }
    const bonus = 120;
    game.score += bonus;
    gains.score = bonus;
  }
  game.events.push({
    type: 'quizResult',
    qid: question.id,
    choice,
    res: gains,
    splash: !!res.splash,
    text: res.text || '',
    silent: !!opts?.silent,
    x: p.x, y: p.y, z: p.z,
  });
  return gains;
}

/* 泳姿手感修正（由 main.js 写入 game.settings.stroke；纯 sim 运行时默认 free） */
const STROKE_MUL = {
  free:   { cruise: 1.05, lat: 1.00, vert: 1.00, spray: 1.00 },
  breast: { cruise: 0.93, lat: 1.20, vert: 1.15, spray: 0.98 },
  fly:    { cruise: 1.02, lat: 0.90, vert: 0.92, spray: 1.16 },
  back:   { cruise: 1.12, lat: 0.95, vert: 0.90, spray: 0.95 },
  dog:    { cruise: 0.90, lat: 1.15, vert: 1.12, spray: 1.04 },
};

export function updateSim(game, input, dt) {
  const w = game.world;
  if (!w || w.finished || game.dead) return;
  // 帧率无关：所有运动都用 dt 积分（固定步长 1/60 时最稳，但不依赖它）。
  input = input || {};
  if (!game.stats) game.stats = {};
  if (!game.flags) game.flags = { bossIntro: false, bossDown: false, quiz: false };
  if (game.flags.quiz === undefined) game.flags.quiz = false;
  game.player = w.player; // 保持 game.player 与 world.player 同引用

  w.elapsed += dt;
  game.time += dt;
  if (w.sprint && game.time >= w.sprintTime) {
    w.finished = true;
    finishRun(game, 'sprint');
    return;
  }

  const ix = clamp(Number.isFinite(input.axisX) ? input.axisX : 0, -1, 1);
  const iy = clamp(Number.isFinite(input.axisY) ? input.axisY : 0, -1, 1);
  const wantSpray = !!input.spray;

  if (w.boss) {
    updateBoss(game, dt);
    if (w.finished) return; // Boss 被打死：本帧已产出 bossDown + result
  }
  updateFallingFoods(game, dt);
  updatePlayer(game, { axisX: ix, axisY: iy, spray: wantSpray }, dt);
  if (game.dead) {
    updateCameraTarget(game, dt);
    sanitize(game);
    return;
  }
  updateRivals(game, dt);
  updateHazards(game, dt);
  updateCombo(game, dt);
  cleanupFoods(game);
  updateCameraTarget(game, dt);

  sanitize(game);

  game.progress = clamp(w.player.x / w.finishX, 0, 1);

  // 下水道拷问：所有模式都会问（战役 / 冲刺 / 教程），到一个进度点就挂起，
  // main.js 看到 flags.quiz 就跳 quiz 场景。冲刺模式配额少一道。
  if (!game.noQuiz && !w.finished && !game.dead && !game.flags.quiz) {
    // 1) 先把「已经甩在身后的坑位」结算掉（只针对更早的、还没被抛出的那些）
    settleQuizSlots(game);
    const mouthOpen = game._quizEnter && game._quizEnter.live;
    // 2) 再问下一个还没处理的坑位
    const qi = mouthOpen ? -1 : quizNextIndex(game);   // 嘴正说着：压住，等它说完/答完再顶上来
    if (qi >= 0 && quizReached(game, qi)) {
      // 先占坑再抛标志：main.js 可能不立刻答（切场景/脚本没接），别每帧重复抛
      quizSlots(game)[qi] = 'called';
      game.flags.quiz = qi;
      game.events.push({ type: 'quizCall', index: qi, x: w.player.x, y: w.player.y, z: w.player.z });
    }
  }

  // 完赛判定
  if (!w.raceOver && w.player.x >= w.finishX) {
    w.finished = true;
    finishRun(game, 'finish');
  }
}

/* ------------------------------ 玩家 ------------------------------ */

function updatePlayer(game, input, dt) {
  const w = game.world, p = w.player, b = w.bounds, boss = w.boss;

  // —— 0) 计时器与体型 ——
  p.inv = Math.max(0, p.inv - dt);
  p.hitFlash = Math.max(0, p.hitFlash - dt * 3);
  p.overdrive = Math.max(0, p.overdrive - dt);
  p.stun = Math.max(0, (p.stun ?? 0) - dt);
  p.bulk = Math.max(0, p.bulk - TUNING.bulkDecay * dt); // 消化：体型会缓慢消退
  p.r = PHYS.PLAYER_R * (1 + PHYS.BULK_RADIUS * p.bulk);

  // —— 途中拷问：边游边被问，游戏不暂停，倒计时照走 ——
  // 触发时机不看进度点（那是会暂停的拷问），只认「你正死死按住喷射」：
  // 按住越久，水里那张越忍不住开嘴。键盘玩家和鼠标玩家都吃得到。
  p.enterHold = p.spraying ? (p.enterHold ?? 0) + dt : 0;
  const qe = game._quizEnter;
  if (qe && qe.live) {
    qe.t -= dt;
    if (qe.t <= 0) {
      // 游得太投入、没顾上答：算你没交代，不罚不奖，嘴自己闭上
      qe.live = false;
      qe.t = 0;
      w.quizExpired = (w.quizExpired ?? 0) + 1;
      game.events.push({ type: 'quizTimeout', id: qe.id });
    }
  } else if (qe) {
    game._quizEnter = null;
  }
  const enterReady = !game.noQuiz && !game._quizEnter && !w.finished && !game.dead && !game.flags.quiz
    && (!game.scene || game.scene === 'play')   // 暂停/结算/会暂停的拷问里别开新窗
    && !game.flags.quiz                         // 进度点那张正等着弹：别再开口，免得玩家在答题页里被蒙 7 秒
    && (w.quizEnterAsked ?? 0) < quizEnterQuota(game);
  if (enterReady && p.enterHold >= QUIZ_ENTER_HOLD) {
    p.enterHold = 0;                     // 用掉了这次憋气，接着按住要重新攒
    w.quizEnterAsked = (w.quizEnterAsked ?? 0) + 1;
    game._quizEnter = { live: true, t: QUIZ_ENTER_TIME, id: `${w.quizEnterAsked}-${Math.round(p.x)}` };
    game.events.push({ type: 'quizEnterCall', index: w.quizEnterAsked - 1, x: p.x, y: p.y, z: p.z });
  }

  // —— 氧气 / 换气：贴着水面才能换气，潜太深会耗氧 ——
  if (p.poopT > 0) {
    p.poopT = Math.max(0, p.poopT - dt);
    if (p.poopT === 0) { p.poopTint = null; p.poopTint2 = null; p.poopThin = 0; }
  }
  // 裤衩子磨损：喷得越久、体型越大，裤衩子越快被喷烂
  if (p.spraying) {
    const rate = 0.045 + (p.bulk || 0) * 0.05;
    const before = p.briefWear ?? 0;
    p.briefWear = Math.min(1, before + rate * dt);
    if (before < 0.5 && p.briefWear >= 0.5) game.events.push({ type: 'briefTear', stage: 1, x: p.x, y: p.y, z: p.z });
    else if (before < 0.8 && p.briefWear >= 0.8) game.events.push({ type: 'briefTear', stage: 2, x: p.x, y: p.y, z: p.z });
    if (p.briefWear >= 1 && !p.briefLost) {
      p.briefLost = true;
      game.events.push({ type: 'briefLost', x: p.x, y: p.y, z: p.z });
    }
    game.stats.briefWear = Math.max(game.stats.briefWear ?? 0, p.briefWear);
  }
  // 词条「磁铁鼻」：常驻小范围吸附
  if (upCount(game, 'magnet') > 0) {
    for (const f of w.foods) {
      if (f.eaten) continue;
      const dx = p.x - f.x, dy = p.y - f.y, dz = p.z - f.z;
      const dd = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (dd < 900 && dd > 1) {
        const pull = Math.min(1, dt * 2.8) * (1 - dd / 900);
        f.x += dx * pull * 1.4;
        f.y += dy * pull;
        f.z += dz * pull;
      }
    }
  }
  const surfaceY = w.surfaceY ?? TUNNEL.SURFACE;
  const nearSurface = p.y < surfaceY + TUNNEL.OXYGEN_NEAR;
  const wasLow = p.oxygenLow;
  const o2Max = TUNNEL.OXYGEN_MAX + 25 * upCount(game, 'lungs');
  if (nearSurface) {
    p.oxygen = Math.min(o2Max, p.oxygen + TUNNEL.OXYGEN_REFILL * (1 + 0.3 * upCount(game, 'lungs')) * (hexOn(game, 'blurry') ? 0.8 : 1) * dt);
    p.breathe = true;
    p.breathT += dt;
    if (p.breathT >= 1.7) {
      p.breathT = 0;
      game.events.push({ type: 'breath', x: p.x, y: p.y, z: p.z });
    }
  } else {
    p.breathe = false;
    p.breathT = 0;
    // 拷问换来的「糊眼」：眼睛被蒙着，越潜越慌，氧气漏得快
    p.oxygen = Math.max(0, p.oxygen - TUNNEL.OXYGEN_DRAIN * (hexOn(game, 'blurry') ? 1.25 : 1) * dt);
  }
  if (p.oxygen > o2Max) p.oxygen = o2Max;
  p.oxygenLow = p.oxygen < 25;
  if (p.oxygenLow && !wasLow) {
    game.events.push({ type: 'flavor', text: '氧气不足！快浮上去换气（水面有氧气条）' });
  }
  if (p.oxygen <= 0) {
    p.hp = Math.max(0, p.hp - TUNNEL.DROWN_DPS * dt);
    if (p.hp <= 0 && !game.dead) {
      game.dead = true;
      game.events.push({ type: 'death', x: p.x, y: p.y, z: p.z });
    }
  }

  // v4.0 冲刺：喷得越久屏幕越脏；松手慢慢褪；上浮换气擦屏
  if (w.sprint) {
    const before = p.filth ?? 0;
    if (p.spraying) p.filth = Math.min(1, before + 0.18 * dt);
    else p.filth = Math.max(0, before - 0.03 * dt);
    if (p.breathe) p.filth = Math.max(0, p.filth - 0.65 * dt);
    game.stats.filthMax = Math.max(game.stats.filthMax ?? 0, p.filth);
    game.stats.maxVx = Math.max(game.stats.maxVx ?? 0, p.vx);
  }

  const bulk = p.bulk;
  const control = p.stun > 0 ? TUNING.stunControl : 1;
  const ix = clamp((input.axisX ?? 0) * control, -1, 1);
  const iy = clamp((input.axisY ?? 0) * control, -1, 1);

  const sk = STROKE_MUL[game.settings?.stroke] || STROKE_MUL.free;
  // 拷问换来的「塞满了」：一路自产自销，巡航更快
  const cruiseBase = PHYS.CRUISE_MAX * sk.cruise * (1 + 0.08 * upCount(game, 'glide')) * (1 + 0.10 * upCount(game, 'stuffed'));

  // —— 1) 左右（z）/ 上下（y）：速度目标 + 阻尼，跟手 ——
  const latMax = PHYS.LAT_MAX * sk.lat * (1 - PHYS.BULK_LAT * bulk);
  // 拷问换来的「湿手打滑」：上下方向更钝
  const vertMax = PHYS.VERT_MAX * sk.vert * (1 - PHYS.BULK_VERT * bulk) * (hexOn(game, 'clumsy') ? 0.8 : 1);
  p.vz = damp(p.vz, ix * latMax, PHYS.LAT_LAMBDA, dt);
  p.vy = damp(p.vy, iy * vertMax, PHYS.VERT_LAMBDA, dt);

  // —— 2) 自动向前巡航 + 喷射加速 ——
  p.sprayRest = (p.sprayRest ?? 1) + dt;
  const od = p.overdrive > 0 ? 1.25 : 1;
  const canSpray = !!input.spray && p.fuel > PHYS.SPRAY_MIN_FUEL;
  if (canSpray) {
    if (!p.spraying) {
      p.spraying = true;
      // 只有“真正停顿后”再起喷才给冲量：否则连点空格能靠高频起喷刷速度
      const burstOk = (p.sprayRest ?? 1) >= TUNING.sprayBurstRest;
      p.sprayBurstT = burstOk ? TUNING.sprayBurstWindow : 0;
      if (burstOk) p.vx += TUNING.sprayBurst * sk.spray * (1 + TUNING.sprayBurstBulk * bulk);
      p.sprayRest = 0;
      game.events.push({ type: 'sprayStart', x: p.x, y: p.y, z: p.z });
    }
    const burst = p.sprayBurstT > 0 ? TUNING.sprayBurstThrust : 1;
    p.sprayBurstT = Math.max(0, (p.sprayBurstT ?? 0) - dt);
    p.vx += PHYS.SPRAY_ACC3 * (1 + 0.18 * upCount(game, 'jet')) * (hexOn(game, 'walk') ? 0.85 : 1) * (1 + PHYS.BULK_THRUST * bulk * TUNING.bulkThrustScale) * od * burst * dt;
    // 喷射顶速由“推重比”决定：持续喷射会稳定在 sprayTarget 附近，
    // 而不是一路顶到 SPRAY_MAX（否则 3D 关卡 20 秒就冲完了）。
    // 体型越大 / 超载时目标更高，短时间仍能摸到 SPRAY_MAX 的爆发感。
    // 基数用「本泳姿的巡航」而不是基准巡航：否则蛙泳/狗刨巡航慢，一喷反而比自由泳还快，
    // 几种泳姿的手感就被抹平了（差异只剩让分那一小段）。
    const sprayTarget = cruiseBase
      + (PHYS.SPRAY_MAX - cruiseBase) * sk.spray
        * (TUNING.sprayTopEff + TUNING.sprayTopBulk * bulk)
        * (p.overdrive > 0 ? 1.18 : 1);
    if (p.vx > sprayTarget) {
      p.vx += (sprayTarget - p.vx) * (1 - Math.exp(-TUNING.sprayOverDrag * dt));
    }
    const sprayMax = PHYS.SPRAY_MAX * (1 + TUNING.sprayMaxBulk * bulk) * od;
    p.vx = Math.min(p.vx, sprayMax);
    // 拷问换来的「纸多名堂」：擦得干净的人，喷起来也省
    const paperSave = Math.max(0.5, 1 - 0.2 * upCount(game, 'paper'));
    p.fuel = Math.max(0, p.fuel - PHYS.SPRAY_FUEL * TUNING.sprayFuelMul * Math.max(0.35, 1 - 0.25 * upCount(game, 'tank')) * paperSave * dt);
    // 喷射升数统计归模拟层（纯 sim 运行也有数据）
    game.stats.sprayLiters = (game.stats.sprayLiters ?? 0) + TUNING.literRate * dt;

    p.sprayFxT -= dt;
    if (p.sprayFxT <= 0) {
      p.sprayFxT = PHYS.SPRAY_FX_CD;
      game.events.push({
        type: 'spray',
        x: p.x - p.r * 0.85, y: p.y + p.r * 0.3, z: p.z,
        vx: p.vx, vy: p.vy, vz: p.vz,
        bulk, overdrive: p.overdrive > 0,
      });
    }
  } else {
    if (p.spraying) {
      p.spraying = false;
      p.sprayBurstT = 0;
      p.sprayRest = 0;
      game.events.push({ type: 'sprayEnd', x: p.x, y: p.y, z: p.z });
    }
    // 松开喷射：高于巡航则阻尼回落，低于巡航则缓加速
    if (p.vx > cruiseBase) {
      p.vx += (cruiseBase - p.vx) * (1 - Math.exp(-PHYS.SPRAY_DRAG3 * dt));
    } else {
      p.vx += (cruiseBase - p.vx) * (1 - Math.exp(-TUNING.cruiseLambda * dt));
    }
  }

  // —— 3) Boss 吸气：把玩家往嘴部 (x,y,z) 拉（可反向游对抗，体型越大越吃力）——
  let suckVx = 0, suckVy = 0, suckVz = 0;
  if (boss && boss.active && !boss.dead && boss.phase === 'suck') {
    const m = boss.mouth;
    const dx = m.x - p.x, dy = m.y - p.y, dz = m.z - p.z;
    const dd = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
    const ramp = clamp(boss.phaseT / TUNING.bossSuckRamp, 0, 1);
    const pull = TUNING.bossSuckPull * ramp * (1 + TUNING.bossSuckBulk * bulk);
    suckVx = (dx / dd) * pull;
    suckVy = (dy / dd) * pull;
    suckVz = (dz / dd) * pull;
    if (dd < m.r * 2.4) p.fuel = Math.max(0, p.fuel - TUNING.bossSuckFuelDrain * dt);
  }

  // —— 4) 积分 ——
  p.x += (p.vx + suckVx) * dt;
  p.y += (p.vy + suckVy) * dt;
  p.z += (p.vz + suckVz) * dt;

  // —— 5) 隧道边界（软反弹，不卡死）——
  if (p.y < b.top + p.r) { p.y = b.top + p.r; p.vy = Math.abs(p.vy) * PHYS.BOUND_BOUNCE; }
  if (p.y > b.bottom - p.r) { p.y = b.bottom - p.r; p.vy = -Math.abs(p.vy) * PHYS.BOUND_BOUNCE; }
  if (p.z < b.zMin + p.r) { p.z = b.zMin + p.r; p.vz = Math.abs(p.vz) * PHYS.BOUND_BOUNCE; }
  if (p.z > b.zMax - p.r) { p.z = b.zMax - p.r; p.vz = -Math.abs(p.vz) * PHYS.BOUND_BOUNCE; }
  if (p.x < 120) { p.x = 120; p.vx = Math.max(0, p.vx); }

  // —— 6) 吃（3D：x/y/z 都要对上）——
  const eatR = p.r * PHYS.EAT_RADIUS3;
  for (let i = w.foods.length - 1; i >= 0; i--) {
    const f = w.foods[i];
    if (f.eaten) { w.foods.splice(i, 1); continue; }
    // 轻微吸附，减少“差一点没吃到”的憋屈
    if (!f.falling && f.x > p.x - f.r && d3(p.x, p.y, p.z, f.x, f.y, f.z) < TUNING.eatMagnet + f.r) {
      const dd = d3(p.x, p.y, p.z, f.x, f.y, f.z) || 1;
      const stepLen = Math.min(TUNING.eatMagnetSpeed * dt, dd);
      f.x += ((p.x - f.x) / dd) * stepLen;
      f.y += ((p.y - f.y) / dd) * stepLen;
      f.z += ((p.z - f.z) / dd) * stepLen;
    }
    if (d3(p.x, p.y, p.z, f.x, f.y, f.z) < eatR + f.r * 0.85) {
      f.eaten = true;
      eatFood(game, p, f);
      w.foods.splice(i, 1);
    }
  }

  // —— 7) 障碍碰撞（净化网/垃圾是环境减速，礁石/电鳗/冲水弹才掉血）——
  for (const h of w.hazards) {
    if (h.type === 'mine' && h.alive === false) continue;
    if ((h.type === 'rat' || h.type === 'manhole') && h.alive === false) continue;
    if (h.type === 'pipejet' && h.jetT <= 0) continue;
    const hr = h.hitR ?? h.r;
    const dd = d3(p.x, p.y, p.z, h.x, h.y, h.z ?? 0);
    if (h.type === 'filter' || h.type === 'trash') {
      if (dd < p.r + hr) {
        const k = Math.exp(-(h.type === 'filter' ? TUNING.filterDrag : TUNING.trashDrag) * dt);
        p.vx *= k;
        p.vy *= k;
        p.vz *= k;
        if (h.type === 'filter') p.fuel = Math.max(0, p.fuel - TUNING.filterDrain * dt);
      }
      continue;
    }
    if (p.inv > 0) continue;
    if (dd < p.r + hr) {
      const heavy = h.type === 'mine' || h.type === 'gate';
      if (h.type === 'rat' || h.type === 'manhole' || h.type === 'pipejet') {
        // 老鼠/井盖/水柱：撞了掉速（不重罚但打断节奏）
        p.vx *= 0.55;
        p.vy += (h.type === 'manhole' ? 120 : 60);
        game.events.push({ type: 'slam', x: p.x, y: p.y, z: p.z });
        if (p.inv <= 0) hurtPlayer(game, h.dmg ?? 8, h);
        if (h.type === 'rat' || h.type === 'manhole') h.alive = false;
        if (game.dead) return;
        continue;
      }
      if (w.sprint) {
        // 冲刺模式：撞上就是重罚——掉速 + 眩晕，盲区瞎冲必吃瘪
        p.vx *= heavy ? 0.2 : 0.32;
        p.vy *= 0.4;
        p.vz *= 0.4;
        p.stun = Math.max(p.stun ?? 0, 0.55);
        game.events.push({ type: heavy ? 'mineBoom' : 'slam', x: p.x, y: p.y, z: p.z });
        hurtPlayer(game, (heavy ? (h.dmg || 20) : PHYS.HIT_DMG) * (h.type === 'mine' ? 1.0 : 1.6), h);
        if (h.type === 'mine') { h.alive = false; h.hit = true; h.exploded = true; }
      } else {
        hurtPlayer(game, h.type === 'jet' ? (h.dmg || TUNING.bossJetDmg) : PHYS.HIT_DMG, h);
      }
      if (game.dead) return;
    }
  }

  // —— 7.4) 水流带：顺流加速 / 逆流减速
  if (w.currents) {
    for (const cu of w.currents) {
      if (Math.abs(p.x - cu.x) > cu.r) continue;
      if (lat2(p.y, p.z, cu.y, cu.z) > cu.r * 1.3) continue;
      p.vx += cu.dir * cu.strength * dt;
    }
  }

  // —— 7.5) 加速带：穿过直接加速 + 回一点粪能
  if (w.boosts) {
    for (const b of w.boosts) {
      if (b.used) continue;
      if (Math.abs(p.x - b.x) > b.r * 0.9) continue;
      if (lat2(p.y, p.z, b.y, b.z) > b.r * 1.15) continue;
      b.used = true;
      p.vx += 420;
      p.fuel = Math.min(PHYS.FUEL_MAX, p.fuel + 12);
      game.events.push({ type: 'boost', x: b.x, y: b.y, z: b.z });
      game.score += 200;
    }
  }

  // —— 8) Boss 硬挡 + 喷射伤害（只有喷进张开的嘴才算，dx/dy/dz 都要对齐）——
  if (boss && boss.active && !boss.dead) {
    const m = boss.mouth;
    const standoff = TUNING.bossMouthStandoff;
    if (p.x > m.x - standoff) { p.x = m.x - standoff; p.vx = Math.min(p.vx, 0) * 0.25; }

    if (p.spraying) {
      const dx = m.x - p.x;
      const lat = lat2(p.y, p.z, m.y, m.z);
      const inRange = dx > 0 && dx <= boss.def.hitRange;
      const aimed = lat <= m.r + dx * TUNING.bossHitCone;
      if (inRange && aimed) {
        if (boss.mouthOpen >= TUNING.bossMouthOpenMin) {
          const dmg = boss.def.damagePerSec * dt
            * (p.overdrive > 0 ? 1.3 : 1)
            * TUNING.bossWeakMul;
          boss.hp = Math.max(0, boss.hp - dmg);
          boss.hurtT = 0.12;
          boss.hitFxT = (boss.hitFxT ?? 0) - dt;
          if (boss.hitFxT <= 0) {
            boss.hitFxT = 0.08;
            game.events.push({ type: 'bossHit', x: m.x, y: m.y, z: m.z, hp: boss.hp, hpMax: boss.hpMax });
          }
        } else if (game.time - (p.lastBossToast ?? -99) > TUNING.bossNoHitToastCd) {
          p.lastBossToast = game.time;
          game.events.push({ type: 'flavor', text: '它闭着嘴！等张嘴再喷进去' });
        }
      }
    }
  }

  // —— 9) 消化 ——
  p.fuel = clamp(p.fuel - PHYS.FUEL_DECAY * dt, 0, PHYS.FUEL_MAX);
}

function eatFood(game, p, f) {
  const def = f.def;
  p.totalEaten++;
  p.bulk = Math.min(PHYS.BULK_MAX, p.bulk + (def.bulk ?? PHYS.EAT_BULK) * TUNING.bulkGainScale);
  p.fuel = Math.min(PHYS.FUEL_MAX, p.fuel + def.fuel * PHYS.FUEL_EAT_SCALE);

  const special = def.special ?? null;
  // 吃啥拉啥：食物颜色/稀稠会带进屎里（渲染层读取 player.poopTint 等）
  p.poopTint = def.color;
  p.poopTint2 = def.color2 ?? def.color;
  const bulkDef = def.bulk ?? 0.02;
  const thinBySpecial = special === 'overdrive' ? 1 : special === 'power' ? 0.75 : 0;
  const thinByBulk = bulkDef < 0.02 ? 0.45 : bulkDef > 0.05 ? -0.25 : 0;
  p.poopThin = Math.max(-1, Math.min(1, thinBySpecial + thinByBulk));
  p.poopT = 9;

  // 特殊食物
  if (special === 'heal') p.hp = Math.min(PHYS.HP_MAX, p.hp + 14);
  else if (special === 'power') p.fuel = PHYS.FUEL_MAX;
  else if (special === 'overdrive') { p.overdrive = Math.max(p.overdrive, 3.2); p.fuel = PHYS.FUEL_MAX; }

  p.combo = Math.min(TUNING.comboCap, p.combo + 1);
  p.comboTimer = comboWindowFor(p.combo);
  game.stats.maxCombo = Math.max(game.stats.maxCombo ?? 0, p.combo);
  const mult = comboMult(p.combo);
  const gain = Math.round(def.points * mult * (1 + 0.2 * upCount(game, 'gut')));
  game.score += gain;
  game.world.eatenCount++;
  game.stats.eaten = (game.stats.eaten ?? 0) + 1;
  game.stats.foodsByType = game.stats.foodsByType ?? {};
  game.stats.foodsByType[def.id] = (game.stats.foodsByType[def.id] ?? 0) + 1;

  game.events.push({
    type: 'eat',
    x: f.x, y: f.y, z: f.z,
    food: def,
    combo: p.combo,
    gain, mult,
    special,
    hp: p.hp,
    bulk: p.bulk,
  });
  if (p.combo >= 5 && p.combo % 5 === 0) {
    game.events.push({ type: 'combo', x: f.x, y: f.y - 40, z: f.z, n: p.combo });
  }
  if (p.combo === 12) game.events.push({ type: 'flavor', text: '十二连吃！肠道在欢呼' });
}

export const comboMult = (n) => Math.min(SCORE.COMBO_MAX, 1 + SCORE.COMBO_STEP * Math.max(0, n - 1));

function comboWindowFor(n) {
  return Math.max(TUNING.comboWindowMin, TUNING.comboWindowBase - TUNING.comboWindowShrink * Math.max(0, n - 1));
}

function updateCombo(game, dt) {
  const p = game.world.player;
  if (p.combo <= 0) return;
  p.comboTimer = Math.max(0, p.comboTimer - dt);
  if (p.comboTimer <= 0) {
    // 断连反馈：高连击才有提示，避免刷屏
    if (p.combo >= TUNING.comboBreakFlavorAt) {
      game.events.push({ type: 'flavor', text: `连吃 ${p.combo} 断了，肠道在抗议` });
    }
    game.stats.comboBreaks = (game.stats.comboBreaks ?? 0) + 1;
    p.combo = 0;
    p.comboTimer = 0;
  }
}

export function hurtPlayer(game, dmg, src) {
  dmg = dmg * Math.max(0.2, 1 - 0.3 * upCount(game, 'armor'));
  const p = game.world.player;
  if (p.inv > 0 || game.dead) return;
  p.hp = Math.max(0, p.hp - dmg);
  p.inv = PHYS.INV_TIME;
  p.hitFlash = 1;
  p.stun = TUNING.hitStun;
  p.lastHitSrc = src?.type ?? 'hit';
  game.stats.hits = (game.stats.hits ?? 0) + 1;
  // 3D 小幅击退，撞了要有反馈（无敌时间保证不会被连到死）
  if (src && Number.isFinite(src.x)) {
    const dx = p.x - src.x;
    const dy = p.y - (src.y ?? p.y);
    const dz = p.z - (src.z ?? p.z);
    const dd = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
    const k = TUNING.hitKnock;
    p.vx += (dx / dd) * k * 0.4;
    p.vy += (dy / dd) * k;
    p.vz += (dz / dd) * k;
  }
  game.events.push({ type: 'hurt', x: p.x, y: p.y, z: p.z, dmg, src: p.lastHitSrc, hp: p.hp });
  if (p.hp <= 0) {
    game.dead = true;
    p.spraying = false;
    game.events.push({ type: 'death', x: p.x, y: p.y, z: p.z });
  }
}

/* ------------------------------ 对手 AI（3D） ------------------------------ */

function updateRivals(game, dt) {
  const w = game.world, p = w.player, b = w.bounds;
  const midY = (b.top + b.bottom) / 2;
  for (const r of w.rivals) {
    if (r.finishTime != null) { r.x += 260 * dt; continue; }

    // Boss 战：下水道被 Boss 堵死，所有对手都被困在它面前（谁先过 Boss 谁赢）
    if (w.boss && w.boss.active && !w.boss.dead) {
      const limit = w.boss.mouth.x - 300;
      if (r.x > limit) { r.x = limit; r.vx = Math.min(r.vx, 0) * 0.5; }
    }

    // 找食物（会抢：更愿意去抢玩家身边的那口）
    r.think -= dt;
    if (r.think <= 0 || !r.target || r.target.eaten || r.target.x < r.x - 80) {
      r.think = 0.2 + 0.08 * (1 - r.skill);
      r.target = rivalPickFood(game, r);
    }

    const t = r.target;
    let dyDir = 0, dzDir = 0;
    if (t) {
      dyDir = clamp((t.y - r.y) / TUNING.rivalSeekBand, -1, 1);
      dzDir = clamp((t.z - r.z) / TUNING.rivalSeekBand, -1, 1);
    } else {
      dyDir = clamp((midY - r.y) / 320, -1, 1);
      dzDir = clamp(-r.z / 320, -1, 1);
    }

    // 躲障碍（3D）
    let threat = null, threatD = Infinity;
    for (const h of w.hazards) {
      const dx = h.x - r.x;
      if (dx < -30 || dx > 380) continue;
      const lat = lat2(r.y, r.z, h.y, h.z ?? 0);
      if (lat > r.r + (h.hitR ?? h.r) + 70) continue;
      const d = dx + lat * 0.8;
      if (d < threatD) { threatD = d; threat = h; }
    }
    if (threat && r.unstickT <= 0) {
      const hy = threat.y - r.y, hz = (threat.z ?? 0) - r.z;
      const hl = Math.sqrt(hy * hy + hz * hz);
      if (hl > 1) { dyDir = -hy / hl; dzDir = -hz / hl; }
      else { dyDir = r.side; dzDir = -r.side; }
    }

    // 和玩家平齐时往同一条水道靠，看起来像在抢道
    if (r.skill > 0.9 && Math.abs(p.x - r.x) < 260) {
      dyDir += clamp((p.y - r.y) / 200, -1, 1) * 0.3;
      dzDir += clamp((p.z - r.z) / 200, -1, 1) * 0.25;
    }

    // 卡死检测：一段时间没前进就强制脱困
    r.checkT -= dt;
    if (r.checkT <= 0) {
      r.checkT = 0.7;
      const moved = r.x - (r.lastX ?? r.x);
      r.lastX = r.x;
      r.stuckT = moved < 26 ? (r.stuckT ?? 0) + 0.7 : 0;
    }
    if (r.stuckT > TUNING.rivalStuckTime) { r.unstickT = TUNING.rivalUnstickTime; r.stuckT = 0; }
    r.unstickT = Math.max(0, r.unstickT - dt);
    if (r.unstickT > 0) { dyDir = 0; dzDir = 0; }

    // 橡皮筋：落后就追、领先就收，保证完赛时间贴近玩家
    const gap = p.x - r.x;
    let band = 1;
    if (gap > 100) band = 1 + Math.min(TUNING.rivalRubberMax, (gap / TUNING.rivalRubberRange) * TUNING.rivalRubberMax);
    else if (gap < -320) band = TUNING.rivalLeadEase;

    // 冲刺（喷射）：直道 / 落后时来一发
    r.sprintCd = Math.max(0, r.sprintCd - dt);
    if (!threat && r.unstickT <= 0 && r.fuel > 34 && r.sprintCd <= 0 && (gap > 0 || !t)) {
      r.sprintT = TUNING.rivalSprintTime;
      r.sprintCd = TUNING.rivalSprintCd;
    }
    const sprinting = r.sprintT > 0;
    if (sprinting) {
      r.sprintT -= dt;
      r.fuel = Math.max(0, r.fuel - RIVAL.SPRAY_FUEL * dt);
      r.spraying = true;
      r.sprayFxT -= dt;
      if (r.sprayFxT <= 0) {
        r.sprayFxT = 0.09;
        game.events.push({ type: 'rivalSpray', x: r.x - r.r * 0.6, y: r.y, z: r.z, color: r.color, vx: r.vx });
      }
    } else {
      r.spraying = false;
      r.fuel = clamp(r.fuel - 0.7 * dt, 0, RIVAL.FUEL_MAX);
    }

    // 前进速度：向目标速度靠拢（加速/减速都有上限）
    let targetV = RIVAL.MAX_VX * TUNING.rivalCruiseK * r.skill * band;
    if (sprinting) targetV *= TUNING.rivalSprintMul;
    if (r.unstickT > 0) targetV = Math.max(targetV, RIVAL.MAX_VX * 0.9);
    const step = (targetV > r.vx ? RIVAL.ACC : RIVAL.ACC * 1.6) * dt;
    r.vx += clamp(targetV - r.vx, -step, step);
    r.vx = clamp(r.vx, 0, RIVAL.MAX_VX * 1.5);

    // 横/纵向：速度目标 + 阻尼
    const latK = TUNING.rivalLat * (0.85 + r.skill * 0.15);
    const vertK = TUNING.rivalVert * (0.85 + r.skill * 0.15);
    r.vz = damp(r.vz, clamp(dzDir, -1, 1) * latK, TUNING.rivalDampLambda, dt);
    r.vy = damp(r.vy, clamp(dyDir, -1, 1) * vertK, TUNING.rivalDampLambda, dt);

    // 积分（禁止倒游，避免被边界或障碍顶回去卡死）
    const prevX = r.x;
    r.x += r.vx * dt;
    r.y += r.vy * dt;
    r.z += r.vz * dt;
    const inst = (r.x - prevX) / dt;
    r.avgVx = (r.avgVx ?? Math.max(300, inst)) * 0.985 + inst * 0.015;

    r.r = PHYS.PLAYER_R * 0.94 * (1 + 0.22 * r.bulk);
    if (r.x < 120) r.x = 120;
    if (r.y < b.top + r.r) { r.y = b.top + r.r; r.vy = Math.abs(r.vy) * 0.5; }
    if (r.y > b.bottom - r.r) { r.y = b.bottom - r.r; r.vy = -Math.abs(r.vy) * 0.5; }
    if (r.z < b.zMin + r.r) { r.z = b.zMin + r.r; r.vz = Math.abs(r.vz) * 0.5; }
    if (r.z > b.zMax - r.r) { r.z = b.zMax - r.r; r.vz = -Math.abs(r.vz) * 0.5; }
    r.fuel = clamp(r.fuel, 0, RIVAL.FUEL_MAX);

    // 对手吃食物（真的会抢玩家的食）
    for (let i = w.foods.length - 1; i >= 0; i--) {
      const f = w.foods[i];
      if (f.eaten) { w.foods.splice(i, 1); continue; }
      if (d3(r.x, r.y, r.z, f.x, f.y, f.z) < r.r * RIVAL.EAT_RADIUS_K + f.r * 0.75) {
        f.eaten = true;
        r.fuel = Math.min(RIVAL.FUEL_MAX, r.fuel + f.def.fuel);
        r.bulk = Math.min(1, r.bulk + (f.def.bulk ?? PHYS.EAT_BULK) * 0.6);
        r.totalEaten++;
        w.foods.splice(i, 1);
        game.events.push({ type: 'rivalEat', x: f.x, y: f.y, z: f.z, rival: r, food: f.def });
      }
    }

    // 完赛
    if (r.x >= w.finishX) {
      r.finishTime = game.time;
      r.x = w.finishX + 120;
      game.events.push({ type: 'rivalFinish', rival: r, time: game.time, x: r.x, y: r.y, z: r.z });
    }
  }
}

function rivalPickFood(game, r) {
  const w = game.world, p = w.player;
  let best = null, bestD = Infinity;
  for (const f of w.foods) {
    if (f.eaten) continue;
    const dx = f.x - r.x;
    if (dx < 20 || dx > RIVAL.SIGHT) continue;
    // 会抢食：靠近玩家的食物加权（更愿意去抢那口）
    const contest = Math.abs(f.x - p.x) < 260 && lat2(f.y, f.z, p.y, p.z) < 200 ? 90 : 0;
    const d = dx + lat2(f.y, f.z, r.y, r.z) * 1.6 - contest;
    if (d < bestD) { bestD = d; best = f; }
  }
  return best;
}

/* ------------------------------ 障碍 ------------------------------ */

function updateHazards(game, dt) {
  const w = game.world, p = w.player, b = w.bounds;
  for (let i = w.hazards.length - 1; i >= 0; i--) {
    const h = w.hazards[i];
    h.phase = (h.phase ?? 0) + dt;
    if (h.type === 'eel') {
      updateEel(h, p, b, dt);
    } else if (h.type === 'filter') {
      h.y = h.baseY + Math.sin(h.phase * 1.1) * h.sway;
      h.z = h.baseZ + Math.sin(h.phase * 0.8 + 0.7) * h.sway * 1.4;
    } else if (h.type === 'trash') {
      h.y = h.baseY + Math.sin(h.phase * 1.6) * 8;
      h.z = h.baseZ + Math.sin(h.phase * 1.3 + 0.4) * 10;
    } else if (h.type === 'rat') {
      h.x += (h.vx ?? -160) * dt;
      h.y += (h.vy ?? 0) * dt + Math.sin(h.phase * 3 + h.x * 0.01) * 20 * dt;
      h.phase += dt;
      if (h.x < p.x - 1400 || h.x < -400) h.alive = false;
    } else if (h.type === 'pipejet') {
      h.cool -= dt;
      if (h.jetT > 0) {
        h.jetT -= dt;
        h.life = h.jetT;
        if (h.jetT <= 0) h.cool = 2.2 + Math.random() * 1.4;
      } else if (h.cool <= 0) {
        h.jetT = 0.7 + Math.random() * 0.5;
        h.life = h.jetT;
      }
    } else if (h.type === 'manhole') {
      h.y += (h.vy ?? 180) * dt;
      h.x += (h.vx ?? -60) * dt;
      if (h.y > b.bottom + 200 || h.x < p.x - 1400) h.alive = false;
    } else if (h.type === 'gate') {
      h.y = h.baseY + Math.sin(h.phase * h.speed) * h.amp;
    } else if (h.type === 'mine') {
      h.y = h.baseY + Math.sin(h.phase * 0.9) * 6;
    } else if (h.type === 'jet') {
      h.x += h.vx * dt;
      h.y += h.vy * dt;
      h.z += (h.vz ?? 0) * dt;
      h.life -= dt;
      if (h.life <= 0 || h.x < -400 || h.y < b.top - 300 || h.y > b.bottom + 300
        || (h.z ?? 0) < b.zMin - 400 || (h.z ?? 0) > b.zMax + 400) {
        w.hazards.splice(i, 1);
      }
    }
  }
}

function updateEel(h, p, b, dt) {
  h.cool = Math.max(0, (h.cool ?? 0) - dt);
  switch (h.state) {
    case 'patrol': {
      h.x += h.vx * dt;
      if (Math.abs(h.x - h.homeX) > h.range) h.vx *= -1;
      h.y = h.baseY + Math.sin(h.phase * 2.2) * h.amp;
      h.z = h.baseZ + Math.sin(h.phase * 1.7 + 1.3) * h.ampZ;
      h.aggro = 0;
      const dx = p.x - h.x;
      const lat = lat2(p.y, p.z, h.y, h.z);
      if (h.cool <= 0 && dx > -80 && dx < TUNING.eelDetectX && lat < TUNING.eelDetectLat) {
        h.state = 'warn';
        h.warnDur = TUNING.eelWarn;
        h.warnT = TUNING.eelWarn;
        h.targetX = p.x;
        h.targetY = p.y;
        h.targetZ = p.z;
      }
      break;
    }
    case 'warn': {
      // 预警：先追着玩家蓄力，最后 eelWarnLock 秒锁定（给玩家闪避窗口）
      h.warnT -= dt;
      if (h.warnT > TUNING.eelWarnLock) { h.targetX = p.x; h.targetY = p.y; h.targetZ = p.z; }
      h.aggro = 1 - h.warnT / h.warnDur;
      if (h.warnT <= 0) {
        const dx = h.targetX - h.x, dy = h.targetY - h.y, dz = h.targetZ - h.z;
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
        h.vx = (dx / d) * TUNING.eelLungeSpeed;
        h.vy = (dy / d) * TUNING.eelLungeSpeed;
        h.vz = (dz / d) * TUNING.eelLungeSpeed;
        h.dir = Math.atan2(dy, dx);
        h.state = 'lunge';
        h.lungeT = TUNING.eelLungeTime;
        h.aggro = 1;
      }
      break;
    }
    case 'lunge': {
      h.lungeT -= dt;
      h.x += h.vx * dt;
      h.y += h.vy * dt;
      h.z += h.vz * dt;
      h.aggro = 1;
      if (h.y < b.top + h.r) { h.y = b.top + h.r; h.vy = Math.abs(h.vy) * 0.5; }
      if (h.y > b.bottom - h.r) { h.y = b.bottom - h.r; h.vy = -Math.abs(h.vy) * 0.5; }
      if (h.z < b.zMin + h.r) { h.z = b.zMin + h.r; h.vz = Math.abs(h.vz) * 0.5; }
      if (h.z > b.zMax - h.r) { h.z = b.zMax - h.r; h.vz = -Math.abs(h.vz) * 0.5; }
      if (h.lungeT <= 0) {
        h.state = 'recover';
        h.recoverT = TUNING.eelRecover;
        h.vx *= 0.15;
        h.vy *= 0.15;
        h.vz *= 0.15;
      }
      break;
    }
    case 'recover': {
      h.recoverT -= dt;
      h.aggro = Math.max(0, h.recoverT / TUNING.eelRecover * 0.5);
      h.x += h.vx * dt;
      h.y += h.vy * dt;
      h.z += h.vz * dt;
      // 慢慢游回巡逻区
      h.y += clamp(h.baseY - h.y, -60 * dt, 60 * dt);
      h.z += clamp(h.baseZ - h.z, -60 * dt, 60 * dt);
      h.x += clamp(h.homeX - h.x, -70 * dt, 70 * dt);
      if (h.recoverT <= 0) {
        h.state = 'patrol';
        h.cool = TUNING.eelCooldown;
        h.vx = (h.homeX >= h.x ? 1 : -1) * 70;
      }
      break;
    }
    default:
      h.state = 'patrol';
      break;
  }
}

/* ------------------------------ 掉落食物 ------------------------------ */

function updateFallingFoods(game, dt) {
  const w = game.world, b = w.bounds;
  for (const f of w.foods) {
    if (!f.falling) continue;
    f.vy += 620 * dt;
    f.x += f.vx * dt;
    f.y += f.vy * dt;
    f.z = clamp(f.z + (f.vz ?? 0) * dt, b.zMin + 20, b.zMax - 20);
    if (f.y > b.bottom - f.r) {
      f.y = b.bottom - f.r;
      f.falling = false;
      f.vy = 0;
      f.vx = 0;
      f.vz = 0;
    }
    if (f.y < b.top + f.r) { f.y = b.top + f.r; f.vy = Math.abs(f.vy) * 0.4; }
  }
}

/* ------------------------------ Boss ------------------------------ */

function updateBoss(game, dt) {
  const w = game.world, boss = w.boss, p = w.player;
  boss.hurtT = Math.max(0, boss.hurtT - dt);
  boss.biteFlash = Math.max(0, (boss.biteFlash ?? 0) - dt);
  if (boss.dead) { boss.suck = 0; boss.mouthOpen = 0; return; }

  if (!boss.active) {
    if (p.x >= boss.def.triggerX) {
      boss.active = true;
      boss.phase = 'idle';
      boss.phaseT = 0;
      boss.dropT = 0.5;
      boss.foodT = 0.8;
      boss.jetT = 0;
      boss.jetCharging = false;
      // 出场时先对齐玩家所在横向，避免玩家一进来就“根本对不上嘴”
      boss.z = clamp(p.z, w.bounds.zMin + 100, w.bounds.zMax - 100);
      boss.mouth.x = boss.x + boss.def.mouth.dx;
      boss.mouth.y = boss.y + boss.def.mouth.dy;
      boss.mouth.z = boss.z + (boss.def.mouth.dz ?? 0);
      game.flags.bossIntro = true;
      game.events.push({ type: 'bossIntro', boss });
      // Boss 没死之前到不了终点
      w.finishX = boss.x + 1400;
    }
    return;
  }

  updateBossMotion(game, dt);
  boss.mouth.x = boss.x + boss.def.mouth.dx;
  boss.mouth.y = boss.y + boss.def.mouth.dy;
  boss.mouth.z = boss.z + (boss.def.mouth.dz ?? 0);

  const pt = boss.def.phaseTime;
  boss.phaseT += dt;

  switch (boss.phase) {
    case 'idle': {
      boss.suck = Math.max(0, boss.suck - dt * 2);
      boss.mouthOpen = 0.5 + Math.sin(w.elapsed * 3.1) * 0.22; // 0.28..0.72，有闭合窗口
      boss.jetCharging = false;
      if (boss.phaseT > pt.idle) bossEnterPhase(game, 'suck');
      break;
    }
    case 'suck': {
      boss.mouthOpen = 1;
      boss.suck = clamp(boss.phaseT / TUNING.bossSuckRamp, 0, 1);
      boss.foodT -= dt;
      if (boss.foodT <= 0) {
        boss.foodT = TUNING.bossSuckFoodInterval;
        bossDropFood(game, w.rng.range(-220, 220)); // 吸的时候也掉食物给玩家续能
      }
      // 嘴部咬人：短预警（biteWarn 0→1）后判定，玩家往旁边躲就能闪开
      boss.biteCd -= dt;
      if (boss.biteWarn > 0) {
        boss.biteWarn -= dt;
        if (boss.biteWarn <= 0) {
          boss.biteWarn = 0;
          boss.biteFlash = 0.25;
          boss.biteCd = TUNING.bossBiteInterval;
          const m = boss.mouth;
          if (p.x > m.x - TUNING.bossBiteRange
            && lat2(p.y, p.z, m.y, m.z) < m.r + p.r + TUNING.bossBiteLat) {
            hurtPlayer(game, TUNING.bossBiteDmg, { type: 'boss', x: m.x, y: m.y, z: m.z });
          }
        }
      } else if (boss.biteCd <= 0) {
        boss.biteWarn = TUNING.bossBiteWarn;
      }
      if (boss.phaseT > pt.suck) bossEnterPhase(game, 'rain');
      break;
    }
    case 'rain': {
      boss.suck = Math.max(0, boss.suck - dt * 4);
      boss.mouthOpen = 0.78 + Math.sin(w.elapsed * 4) * 0.08;
      boss.dropT -= dt;
      if (boss.dropT <= 0) {
        boss.dropT = TUNING.bossRainFoodInterval;
        bossDropFood(game, w.rng.range(-320, 320));
      }
      if (boss.phaseT > pt.rain) bossEnterPhase(game, 'jets');
      break;
    }
    case 'jets': {
      boss.suck = 0;
      boss.mouthOpen = boss.jetCharging ? 1 : 0.86;
      boss.jetT -= dt;
      if (boss.jetT <= 0) {
        if (!boss.jetCharging) {
          boss.jetCharging = true;
          boss.jetT = TUNING.bossJetWindup;  // 先蓄力预警
          // 预警开始的瞬间锁定 3D 方向：之后走位就能躲
          boss.jetAimX = p.x;
          boss.jetAimY = p.y;
          boss.jetAimZ = p.z;
        } else {
          boss.jetCharging = false;
          boss.jetT = TUNING.bossJetInterval;
          fireBossJet(game);
        }
      }
      if (boss.phaseT > pt.jets) {
        boss.jetCharging = false;
        boss.jetT = 0;
        bossEnterPhase(game, 'idle');
      }
      break;
    }
    default:
      boss.phase = 'idle';
      boss.phaseT = 0;
      break;
  }

  // 死亡：进入 bossDown 并立刻结算
  if (boss.hp <= 0 && !boss.dead) {
    boss.dead = true;
    boss.phase = 'dead';
    boss.mouthOpen = 0;
    boss.suck = 0;
    for (let i = w.hazards.length - 1; i >= 0; i--) if (w.hazards[i].type === 'jet') w.hazards.splice(i, 1);
    game.score += TUNING.bossScore;
    game.events.push({ type: 'bossDown', boss });
    game.flags.bossDown = true;
    finishRun(game, 'boss');
  }
}

/** Boss 跟随玩家的 3D 位置（否则玩家躲在边角时永远打不到嘴） */
function updateBossMotion(game, dt) {
  const w = game.world, boss = w.boss, p = w.player, b = w.bounds;
  const bobY = Math.sin(w.elapsed * 1.3) * TUNING.bossBobY;
  const bobZ = Math.sin(w.elapsed * 0.9 + 1.7) * TUNING.bossBobZ;
  const minY = b.top + 50, maxY = b.bottom - 70;
  const minZ = b.zMin + 80, maxZ = b.zMax - 80;

  const targetY = clamp(p.y - boss.def.mouth.dy + bobY, minY, maxY);
  const k = 1 - Math.exp(-TUNING.bossTrackLambda * dt);
  let ny = boss.y + (targetY - boss.y) * k;
  const stepY = TUNING.bossTrackSpeedY * dt;
  ny = clamp(ny, boss.y - stepY, boss.y + stepY);
  boss.y = clamp(ny, minY, maxY);

  const targetZ = clamp(p.z - (boss.def.mouth.dz ?? 0) + bobZ, minZ, maxZ);
  let nz = boss.z + (targetZ - boss.z) * k;
  const stepZ = TUNING.bossTrackSpeedZ * dt;
  nz = clamp(nz, boss.z - stepZ, boss.z + stepZ);
  boss.z = clamp(nz, minZ, maxZ);
}

function bossEnterPhase(game, phase) {
  const boss = game.world.boss;
  boss.phase = phase;
  boss.phaseT = 0;
  if (phase === 'suck') {
    boss.cycle++;
    boss.foodT = 0.7;
    boss.biteCd = 0.9;      // 先吸你一会儿再咬，给反应时间
    boss.biteWarn = 0;
  } else if (phase === 'rain') {
    boss.dropT = 0.25;
  } else if (phase === 'jets') {
    boss.jetT = TUNING.bossJetWindup * 0.7;
    boss.jetCharging = false;
  }
  game.events.push({ type: 'bossPhase', phase });
}

function bossDropFood(game, offX) {
  const w = game.world, boss = w.boss, p = w.player;
  const types = w.level.foodTable;
  const def = pickWeightedRng(w.rng, types, (e) => e.weight);
  const food = def ? FOODS[def.type] : null;
  if (!food) return;
  const m = boss.mouth;
  const x = clamp(p.x + offX, 380, m.x - 140);
  const z = clamp(m.z + w.rng.range(-TUNING.bossFoodZSpread, TUNING.bossFoodZSpread),
    w.bounds.zMin + 50, w.bounds.zMax - 50);
  const y = Math.max(w.bounds.top + 40, m.y - 130);
  w.foods.push({
    id: `bossfood-${w.elapsed.toFixed(3)}-${(w.rng() * 1e6) | 0}`,
    type: food.id,
    def: food,
    x, y, z, r: food.r,
    bob: w.rng.range(0, TAU),
    eaten: false,
    falling: true,
    vx: w.rng.range(-30, 30),
    vy: w.rng.range(60, 140),
    vz: w.rng.range(-40, 40),
    fromBoss: true,
  });
  game.events.push({ type: 'bossDrop', x, y, z, food });
}

function fireBossJet(game) {
  const w = game.world, boss = w.boss, m = boss.mouth;
  // 用预警开始瞬间锁定的 3D 目标点（玩家在预警期间走位就能躲）
  let ux = boss.jetAimX - m.x;
  let uy = boss.jetAimY - m.y;
  let uz = boss.jetAimZ - m.z;
  const n0 = Math.sqrt(ux * ux + uy * uy + uz * uz) || 1;
  ux /= n0; uy /= n0; uz /= n0;
  uy += w.rng.range(-1, 1) * TUNING.bossJetSpread;
  uz += w.rng.range(-1, 1) * TUNING.bossJetSpread;
  const n1 = Math.sqrt(ux * ux + uy * uy + uz * uz) || 1;
  ux /= n1; uy /= n1; uz /= n1;
  const speed = TUNING.bossJetSpeed;
  w.hazards.push({
    id: `jet-${w.elapsed.toFixed(3)}-${(w.rng() * 1e6) | 0}`,
    type: 'jet',
    x: m.x, y: m.y, z: m.z,
    r: TUNING.bossJetRadius,
    hitR: TUNING.bossJetRadius,
    dmg: TUNING.bossJetDmg,
    vx: ux * speed,
    vy: uy * speed,
    vz: uz * speed,
    phase: 0,
    life: TUNING.bossJetLife,
  });
  game.events.push({
    type: 'toiletJet', x: m.x, y: m.y, z: m.z,
    ang: Math.atan2(uy, Math.hypot(ux, uz)),
    vx: ux * speed, vy: uy * speed, vz: uz * speed,
  });
}

/* ------------------------------ 摄像机目标 ------------------------------ */

function updateCameraTarget(game) {
  const p = game.world.player;
  // 3D 追尾：玩家后方 CAM_BACK、上方 CAM_UP（y 向下为正 ⇒ 减）；横向只跟随 CAM_LAT
  game.camTarget = {
    x: p.x - TUNNEL.CAM_BACK,
    y: p.y - TUNNEL.CAM_UP,
    z: p.z * TUNNEL.CAM_LAT,
  };
}

/* ------------------------------ 结算 ------------------------------ */

function finishRun(game, cause) {
  const w = game.world;
  if (w.raceOver) return;
  w.raceOver = true;
  w.finished = true;
  const level = w.level;
  const time = game.time;

  // 玩家先到终点时，还没完赛的对手按当前平均速度推算完赛时间，
  // 保证排行榜每行都有合理时间（不会整列“未完成”）。
  for (const r of w.rivals) {
    if (r.finishTime == null) {
      const remain = Math.max(0, w.finishX - r.x);
      const speed = Math.max(240, (r.avgVx ?? TUNING.rivalProjectSpeed) * 0.92);
      r.finishTime = time + remain / speed;
      r.finishProjected = true;
    }
  }

  const ratio = level.parTime > 0 ? time / level.parTime : 1;
  let rating = RATINGS.find((rr) => ratio <= rr.min) ?? RATINGS[RATINGS.length - 1];
  if (w.sprint) {
    const d = w.player.x;
    const tgt = level.target ?? 3000;
    const r2 = d / tgt;
    rating = r2 >= 1.15 ? { key: '真·国产3A', label: '马桶之神', color: '#ffd76a' }
      : r2 >= 1.0 ? { key: 'S', label: 'S 级食神', color: '#b7ff6a' }
        : r2 >= 0.8 ? { key: 'A', label: 'A 级选手', color: '#6ff3ff' }
          : { key: 'B', label: 'B 级菜鸟', color: '#a98bff' };
  }

  const rows = [];
  rows.push({ name: '你', isPlayer: true, time, color: '#ffd76a', eaten: w.player.totalEaten });
  for (const r of w.rivals) {
    rows.push({ name: r.name, isPlayer: false, time: r.finishTime ?? Infinity, color: r.color, eaten: r.totalEaten });
  }
  rows.sort((a, b) => {
    if (a.time === b.time) return a.isPlayer ? -1 : 1;
    return a.time - b.time;
  });
  const place = rows.findIndex((r) => r.isPlayer) + 1;

  const timeBonus = Math.max(0, Math.round((level.parTime - time) * SCORE.TIME_BONUS_PER_SEC));
  const total = w.sprint
    ? Math.round(w.player.x / 10 + (game.stats.sprayLiters ?? 0) * 2 + (game.stats.maxVx ?? 0) * 0.2)
    : Math.round(game.score + timeBonus);

  game.result = {
    cause,
    levelId: level.id,
    levelIndex: level.index,
    levelName: level.name,
    time,
    timeBonus,
    score: total,
    baseScore: Math.round(game.score),
    place,
    totalRacers: rows.length,
    rating,
    ranking: rows.map((r, i) => ({
      rank: i + 1,
      name: r.name,
      isPlayer: r.isPlayer,
      timeText: Number.isFinite(r.time) ? `${r.time.toFixed(1)}s` : '未完成',
      eaten: r.eaten,
      color: r.color,
    })),
    stats: {
      eaten: w.player.totalEaten,
      sprayedLiters: Math.round(game.stats.sprayLiters ?? 0),
      maxCombo: game.stats.maxCombo ?? 0,
      hits: game.stats.hits ?? 0,
      foodsByType: game.stats.foodsByType ?? {},
      sprint: w.sprint ? {
        levelId: level.id,
        levelName: level.name,
        target: level.target ?? 3000,
        distance: Math.round(w.player.x),
        maxSpeed: Math.round(game.stats.maxVx ?? w.player.vx ?? 0),
        filthMax: +(game.stats.filthMax ?? w.player.filth ?? 0).toFixed(2),
      } : null,
      brief: {
        wear: +(w.player.briefWear ?? 0).toFixed(3),
        lost: !!w.player.briefLost,
        liters: Math.round(game.stats.sprayLiters ?? 0),
      },
      quiz: game.stats.quiz ? {
        asked: game.stats.quiz.asked,
        yes: game.stats.quiz.yes,
        no: game.stats.quiz.no,
        net: Math.round(game.stats.quiz.net),
        worst: game.stats.quiz.worst,
      } : null,
    },
  };
  game.events.push({ type: 'finish', result: game.result });
}

/* ------------------------------ 清理 / 兜底 ------------------------------ */

/** 清掉落在所有选手身后很远的食物（不误删领先/落后对手前方的食物） */
function cleanupFoods(game) {
  const w = game.world;
  let rear = w.player.x;
  for (const r of w.rivals) if (Number.isFinite(r.x) && r.x < rear) rear = r.x;
  const cut = rear - 700;
  for (let i = w.foods.length - 1; i >= 0; i--) {
    const f = w.foods[i];
    if (f.eaten || f.x < cut) w.foods.splice(i, 1);
  }
}

function sanitize(game) {
  const w = game.world, p = w.player, b = w.bounds;
  if (!Number.isFinite(p.x)) p.x = PHYS.PLAYER_X0;
  if (!Number.isFinite(p.y)) p.y = (b.top + b.bottom) / 2;
  if (!Number.isFinite(p.z)) p.z = 0;
  if (!Number.isFinite(p.vx)) p.vx = 0;
  if (!Number.isFinite(p.vy)) p.vy = 0;
  if (!Number.isFinite(p.vz)) p.vz = 0;
  if (!Number.isFinite(p.fuel)) p.fuel = 0;
  if (!Number.isFinite(p.bulk)) p.bulk = 0;
  if (!Number.isFinite(p.hp)) p.hp = 0;
  if (!Number.isFinite(p.oxygen)) p.oxygen = TUNNEL.OXYGEN_MAX;
  if (!Number.isFinite(game.time)) game.time = 0;
  if (!Number.isFinite(game.score)) game.score = 0;
  p.fuel = clamp(p.fuel, 0, PHYS.FUEL_MAX);
  p.bulk = clamp(p.bulk, 0, PHYS.BULK_MAX);
  p.hp = clamp(p.hp, 0, PHYS.HP_MAX);
  p.oxygen = clamp(p.oxygen, 0, TUNNEL.OXYGEN_MAX);
  p.filth = clamp(p.filth ?? 0, 0, 1);
  p.briefWear = clamp(p.briefWear ?? 0, 0, 1);
  p.x = Math.max(120, p.x);
  p.y = clamp(p.y, b.top + p.r, b.bottom - p.r);
  p.z = clamp(p.z, b.zMin + p.r, b.zMax - p.r);

  for (const f of w.foods) {
    if (!Number.isFinite(f.x)) f.x = p.x;
    if (!Number.isFinite(f.y)) f.y = (b.top + b.bottom) / 2;
    if (!Number.isFinite(f.z)) f.z = 0;
  }
  for (const h of w.hazards) {
    if (!Number.isFinite(h.x)) h.x = 0;
    if (!Number.isFinite(h.y)) h.y = (b.top + b.bottom) / 2;
    if (!Number.isFinite(h.z)) h.z = 0;
    if (!Number.isFinite(h.vx)) h.vx = 0;
    if (!Number.isFinite(h.vy)) h.vy = 0;
    if (!Number.isFinite(h.vz)) h.vz = 0;
  }
  for (const r of w.rivals) {
    if (!Number.isFinite(r.x)) r.x = PHYS.PLAYER_X0;
    if (!Number.isFinite(r.y)) r.y = (b.top + b.bottom) / 2;
    if (!Number.isFinite(r.z)) r.z = 0;
    if (!Number.isFinite(r.vx)) r.vx = 0;
    if (!Number.isFinite(r.vy)) r.vy = 0;
    if (!Number.isFinite(r.vz)) r.vz = 0;
    if (!Number.isFinite(r.fuel)) r.fuel = 0;
  }
  if (w.boss) {
    const bo = w.boss;
    if (!Number.isFinite(bo.x)) bo.x = bo.def.x;
    if (!Number.isFinite(bo.y)) bo.y = bo.def.y;
    if (!Number.isFinite(bo.z)) bo.z = 0;
    if (!Number.isFinite(bo.mouth.x)) bo.mouth.x = bo.x + bo.def.mouth.dx;
    if (!Number.isFinite(bo.mouth.y)) bo.mouth.y = bo.y + bo.def.mouth.dy;
    if (!Number.isFinite(bo.mouth.z)) bo.mouth.z = bo.z + (bo.def.mouth.dz ?? 0);
    if (!Number.isFinite(bo.hp)) bo.hp = bo.hpMax;
  }
}

/* ------------------------------ 小工具 ------------------------------ */

/** 用世界种子 rng 的加权随机（保证同一关同一条操作路径完全可复现） */
function pickWeightedRng(rng, items, weightOf) {
  let total = 0;
  for (const it of items) total += Math.max(0, weightOf(it));
  let r = rng() * total;
  for (const it of items) {
    r -= Math.max(0, weightOf(it));
    if (r <= 0) return it;
  }
  return items[items.length - 1];
}

/* ------------------------------ 供渲染/UI 读取 ------------------------------ */

export function bossActive(game) {
  return !!(game.world?.boss?.active && !game.world.boss.dead);
}
