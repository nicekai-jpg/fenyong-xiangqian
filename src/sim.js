// ============================================================================
// sim.js —— 游戏模拟层（纯数据，无 DOM）：玩家物理 / 吃 / 喷 / 对手 AI / 障碍 / Boss
// 负责人：模拟模块。对外 API 见 docs/ARCH.md，不要改函数签名：
//   createWorld(level) / updateSim(game, input, dt) / comboMult(n) / bossActive(game)
// 主循环约定：updateSim(game, input, fixedDt) 只修改 game/world，通过 game.events 抛事件。
// 依赖：config.js（全局手感数值）/ levels.js（内容数据）/ util.js（纯函数）。
// 本文件新增的模拟专用参数统一收在下方 TUNING（不散落魔法数，报告给 Lead 便于收敛）。
// ============================================================================
import { PHYS, RIVAL, SCORE, WATER, VIEW, RATINGS, CAM } from './config.js';
import { clamp, mulberry32, dist } from './util.js';
import { FOODS } from './levels.js';

const TAU = Math.PI * 2;

/** 模拟层专用手感 / 公平性参数（config.js 之外的补充，集中此处） */
const TUNING = {
  /* —— 玩家手感 —— */
  sprayBurst: 170,          // 起喷瞬间叠加的速度冲量 px/s（喷射的“起步冲击”）
  sprayBurstBulk: 0.35,     // 体型对起喷冲量的加成
  sprayBurstWindow: 0.16,   // 起喷强化推力持续时间（秒）
  sprayBurstThrust: 1.35,   // 强化期的喷射推力倍率
  coastTime: 0.34,          // 松手后低阻力滑行时长（保留惯性，不要一松手就刹死）
  coastDragMul: 0.5,        // 滑行期阻力倍率（越小越滑）
  bulkGainScale: 0.85,      // 体型成长倍率（配合 bulkDecay 让体型有涨有落）
  bulkDecay: 0.015,         // 体型自然消化速度 /s
  eatRadiusScale: 1.06,     // 吃判定半径（略大于身体，吃得爽）
  eatMagnet: 110,           // 食物吸附范围
  eatMagnetSpeed: 260,      // 吸附速度 px/s
  hitStun: 0.1,             // 受击失控时间（顿帧手感的逻辑侧）
  stunControl: 0.45,        // 受击期间操控衰减
  /* —— 连吃 —— */
  comboWindowBase: PHYS.COMBO_WINDOW, // 起始连吃窗口
  comboWindowShrink: 0.055, // 每多连一层窗口缩短（连得越高越难续）
  comboWindowMin: 0.9,      // 窗口下限
  comboCap: 30,             // 连击计数上限（倍率在 18 连时已封顶 ×3）
  comboBreakFlavorAt: 10,   // 断连播报的最低连击数
  /* —— 障碍公平性 —— */
  hazardHitScale: 0.92,     // 障碍判定半径 = 视觉半径 × 该系数（判定比画面略小，更宽容）
  filterDrain: 15,          // 净化网每秒抽走粪能
  filterDrag: 2.2,          // 净化网减速（exp 阻尼系数）
  trashDrag: 2.8,           // 垃圾减速
  eelWarn: 0.7,             // 电鳗扑咬预警时间（秒）
  eelWarnLock: 0.24,        // 预警最后这段时间不再追踪，留出闪避窗口
  eelLungeSpeed: 560,       // 扑咬速度
  eelLungeTime: 0.42,       // 扑咬持续时间
  eelRecover: 0.85,         // 扑咬后硬直
  eelDetectX: 430,          // 扑咬触发距离（前）
  eelDetectY: 300,          // 扑咬触发距离（纵向）
  eelCooldown: 2.4,         // 两次扑咬冷却
  spawnGapX: 170,           // 障碍生成的最小水平间距（避免堵死整条水道）
  spawnGapY: 120,           // 障碍生成的最小纵向间距
  spawnTries: 14,
  /* —— Boss —— */
  bossTrackLambda: 2.2,     // Boss 纵向跟随玩家的阻尼（跟得上玩家上下移动，嘴才打得到）
  bossTrackSpeed: 320,      // Boss 纵向最大移动速度
  bossBob: 50,              // Boss 纵向摆动幅度
  bossMouthStandoff: 180,   // Boss 战最小对峙距离（气场/水压把玩家挡在嘴外，避免贴脸挨秒）
  bossSuckPull: 520,        // 吸气吸力（px/s^2，玩家反向游动可对抗）
  bossSuckBulk: 0.25,       // 体型越大受吸力影响越大
  bossSuckPullY: 0.5,       // 吸力纵向分量
  bossSuckRamp: 0.4,        // 吸力渐入时间
  bossSuckFuelDrain: 7,     // 贴近嘴部时被抽走的粪能 /s
  bossSuckFoodInterval: 2.0,// 吸气阶段掉食物的间隔
  bossRainFoodInterval: 0.42,// 落食阶段掉食物的间隔
  bossJetSpeed: 450,        // 冲水弹速度（可躲）
  bossJetRadius: 15,
  bossJetDmg: 9,            // 冲水弹伤害
  bossJetWindup: 0.5,       // 每发冲水弹的预警时间（预警开始时锁定方向，之后可走位躲）
  bossJetInterval: 1.3,     // 两发之间的间隔
  bossJetLife: 2.6,
  bossJetSpread: 0.14,      // 瞄准角度随机偏移
  bossBiteRange: 210,       // 吸气时：玩家离嘴小于这个水平距离会被“咬”（可躲）
  bossBiteWarn: 0.45,       // 咬之前的预警时间
  bossBiteInterval: 1.35,   // 两次咬的间隔
  bossBiteDmg: 12,          // 被咬伤害
  bossMouthOpenMin: 0.55,   // 嘴张开到该程度喷射才造成伤害（闭着嘴喷不进去）
  bossHitCone: 0.24,        // 命中锥：|dy| <= 嘴半径 + dx*该系数
  bossWeakMul: 2.4,         // 命中嘴巴弱点的伤害倍率（打 Boss 要爽，别磨血）
  bossNoHitToastCd: 4,      // “闭嘴喷不进”提示冷却
  bossScore: 3000,          // 击杀 Boss 奖励分
  /* —— 对手 AI —— */
  rivalSkillSpread: 0.07,   // 同关对手之间的水平差异
  rivalRubberMax: 0.5,      // 落后玩家时最高速度补偿（1 + 该值）
  rivalRubberRange: 900,    // 补偿满额所需的落后距离
  rivalLeadEase: 0.92,      // 领先玩家较多时的收油
  rivalSprintTime: 0.9,     // 冲刺持续
  rivalSprintCd: 1.8,       // 冲刺冷却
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
  const water = level.water ?? WATER;
  const bounds = { top: water.top, bottom: water.bottom };
  const world = {
    level,
    length: level.length,
    finishX: level.length - 260,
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

  world.player = {
    x: PHYS.PLAYER_X0,
    y: (bounds.top + bounds.bottom) / 2 + 40,
    vx: 0, vy: 0,
    r: PHYS.PLAYER_R,
    fuel: PHYS.FUEL_START,
    bulk: 0,
    hp: PHYS.HP_MAX,
    inv: 0,
    spraying: false,
    sprayFxT: 0,
    sprayBurstT: 0,
    coastT: 0,
    stun: 0,
    totalEaten: 0,
    combo: 0,
    comboTimer: 0,
    overdrive: 0,
    hitFlash: 0,
    lastHitSrc: null,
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
        world.hazards.push(createEel(spot.x, spot.y, rng, i));
      } else if (hz.type === 'filter') {
        const r = rng.range(52, 74);
        world.hazards.push({
          id: `filter-${i}`, type: 'filter', x: spot.x, y: spot.y, r,
          hitR: r * TUNING.hazardHitScale,
          dmg: 0, drain: TUNING.filterDrain, phase: rng.range(0, TAU),
          sway: 10, baseY: spot.y,
        });
      } else if (hz.type === 'trash') {
        const r = rng.range(24, 34);
        world.hazards.push({
          id: `trash-${i}`, type: 'trash', x: spot.x, y: spot.y, r,
          hitR: r * TUNING.hazardHitScale,
          dmg: 0, slow: TUNING.trashDrag, phase: rng.range(0, TAU), baseY: spot.y,
        });
      } else {
        const r = rng.range(38, 58);
        world.hazards.push({
          id: `rock-${i}`, type: 'rock', x: spot.x, y: spot.y, r,
          hitR: r * TUNING.hazardHitScale,
          dmg: 1, phase: rng.range(0, TAU),
        });
      }
    }
  }

  // 食物：沿赛道洒点 + 三三两两的“串”让连吃更爽
  const step = 104;
  for (let x = 520; x < level.length - 620; x += step * (0.75 + rng() * 0.9)) {
    const cluster = 1 + (rng() < 0.28 ? rng.int(1, 3) : 0);
    for (let c = 0; c < cluster; c++) {
      const def = pickWeightedRng(rng, level.foodTable, (e) => e.weight);
      const food = FOODS[def.type];
      if (!food) continue;
      const fx = x + rng.range(-46, 46) + c * 46;
      const fr = food.r * rng.range(0.92, 1.1);
      const fy = pickFoodY(rng, world, fx, fr);
      if (fy == null) continue; // 实在找不到不压障碍的位置就少撒一颗
      world.foods.push({
        id: `${def.type}-${x.toFixed(0)}-${c}`,
        type: food.id,
        def: food,
        x: fx, y: fy, r: fr,
        bob: rng.range(0, TAU),
        eaten: false,
      });
    }
  }

  // 对手：同一关里也有水平差异
  const names = level.rivalNames ?? [];
  const palette = ['#6ff3ff', '#ff7ac8', '#b7ff6a', '#a98bff'];
  names.forEach((name, i) => {
    const baseSkill = level.rivalSkill ?? 0.9;
    const skill = clamp(baseSkill + (rng() * 2 - 1) * TUNING.rivalSkillSpread, 0.55, 1.2);
    world.rivals.push({
      name,
      x: PHYS.PLAYER_X0 - 40 - i * 90,
      y: (bounds.top + bounds.bottom) / 2 + (i % 2 ? -80 : 80),
      vx: 0, vy: 0,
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
      avgVx: 320,
      name,
    });
  });

  return world;
}

function pickHazardSpot(rng, world, minX, maxX, bounds) {
  let spot = { x: minX, y: (bounds.top + bounds.bottom) / 2 };
  for (let attempt = 0; attempt < TUNING.spawnTries; attempt++) {
    spot = { x: rng.range(minX, maxX), y: rng.range(bounds.top + 80, bounds.bottom - 80) };
    let ok = true;
    for (const h of world.hazards) {
      if (Math.abs(h.x - spot.x) < TUNING.spawnGapX && Math.abs(h.y - spot.y) < TUNING.spawnGapY) {
        ok = false;
        break;
      }
    }
    if (ok) break;
  }
  return spot;
}

function pickFoodY(rng, world, x, r) {
  let y = (world.bounds.top + world.bounds.bottom) / 2;
  for (let attempt = 0; attempt < 6; attempt++) {
    y = rng.range(world.bounds.top + 90, world.bounds.bottom - 90);
    let ok = true;
    for (const h of world.hazards) {
      if (h.type === 'eel' || h.type === 'jet') continue; // 会动的先不管
      const rr = h.r * TUNING.hazardHitScale + r + 16;
      const dx = h.x - x, dy = h.y - y;
      if (dx * dx + dy * dy < rr * rr) { ok = false; break; }
    }
    if (ok) return y;
  }
  return null;
}

function createEel(x, y, rng, i) {
  return {
    id: `eel-${i}`,
    type: 'eel',
    x, y, baseY: y,
    r: 30,
    hitR: 30 * TUNING.hazardHitScale,
    dmg: 1, slow: 1,
    vx: rng.range(40, 110) * (rng() < 0.5 ? 1 : -1),
    vy: 0,
    amp: rng.range(20, 50),
    phase: rng.range(0, TAU),
    range: rng.range(260, 520),
    homeX: x,
    aggro: 0,
    state: 'patrol',      // patrol | warn | lunge | recover
    warnT: 0, warnDur: 0, lungeT: 0, recoverT: 0,
    cool: rng.range(0, TUNING.eelCooldown),
    targetX: x, targetY: y,
    dir: 0,
  };
}

function createBoss(def) {
  return {
    def,
    name: def.name,
    enName: def.enName,
    x: def.x,
    y: def.y,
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
    mouth: { x: def.x + def.mouth.dx, y: def.y + def.mouth.dy, r: def.mouth.r },
  };
}

/* ========================================================================== */
/* 主更新                                                                      */
/* ========================================================================== */

export function updateSim(game, input, dt) {
  const w = game.world;
  if (!w || w.finished || game.dead) return;
  // 帧率无关：所有运动都用 dt 积分；本函数假定 dt 固定 1/60，但实现不依赖它。
  input = input || {};
  game.player = w.player; // 保持 game.player 与 world.player 同引用

  w.elapsed += dt;
  game.time += dt;

  const ix = clamp(Number.isFinite(input.axisX) ? input.axisX : 0, -1, 1);
  const iy = clamp(Number.isFinite(input.axisY) ? input.axisY : 0, -1, 1);
  const wantSpray = !!input.spray;

  if (w.boss) {
    updateBoss(game, dt);
    if (w.finished) return; // Boss 被打死：本帧已产出 bossDown + result
  }
  updatePlayer(game, { x: ix, y: iy, spray: wantSpray }, dt);
  updateRivals(game, dt);
  updateHazards(game, dt);
  updateCombo(game, dt);
  updateCameraTarget(game, dt);

  sanitize(game);

  game.progress = clamp(w.player.x / w.finishX, 0, 1);

  // 完赛判定
  if (!w.raceOver && w.player.x >= w.finishX) {
    w.finished = true;
    finishRun(game, 'finish');
  }
}

/* ------------------------------ 玩家 ------------------------------ */

function updatePlayer(game, input, dt) {
  const w = game.world, p = w.player, b = w.bounds;

  p.inv = Math.max(0, p.inv - dt);
  p.hitFlash = Math.max(0, p.hitFlash - dt * 3);
  p.overdrive = Math.max(0, p.overdrive - dt);
  p.stun = Math.max(0, (p.stun ?? 0) - dt);
  p.bulk = Math.max(0, p.bulk - TUNING.bulkDecay * dt); // 消化：体型会缓慢消退

  const bulk = p.bulk;
  const control = p.stun > 0 ? TUNING.stunControl : 1;
  const ix = input.x * control;
  const iy = input.y * control;
  const swimScale = 1 - PHYS.BULK_SWIM * bulk;
  const dragK = 1 + PHYS.BULK_DRAG * bulk;
  const thrustK = 1 + PHYS.BULK_THRUST * bulk;

  // 1) 基础游动
  p.vx += ix * PHYS.SWIM_ACC * swimScale * dt;
  p.vy += iy * PHYS.SWIM_ACC_Y * swimScale * dt;

  // 2) 喷射：起步有冲量、按住有推力、松手有惯性
  const canSpray = input.spray && p.fuel > PHYS.SPRAY_MIN_FUEL;
  if (canSpray) {
    if (!p.spraying) {
      // 起喷：一次性冲量（体型越大越猛）+ 短暂强化推力
      p.vx += TUNING.sprayBurst * (1 + TUNING.sprayBurstBulk * bulk);
      p.sprayBurstT = TUNING.sprayBurstWindow;
      p.spraying = true;
      game.events.push({ type: 'sprayStart', x: p.x, y: p.y });
    }
    const burst = p.sprayBurstT > 0 ? TUNING.sprayBurstThrust : 1;
    p.sprayBurstT = Math.max(0, (p.sprayBurstT ?? 0) - dt);
    const od = p.overdrive > 0 ? 1.45 : 1;
    p.vx += PHYS.SPRAY_ACC * thrustK * od * burst * dt;
    p.fuel = Math.max(0, p.fuel - PHYS.SPRAY_FUEL * dt);
    // 喷射升数统计归模拟层（纯 sim 运行也有数据）
    game.stats.sprayLiters = (game.stats.sprayLiters ?? 0) + TUNING.literRate * dt;

    p.sprayFxT -= dt;
    if (p.sprayFxT <= 0) {
      p.sprayFxT = PHYS.SPRAY_FX_CD;
      game.events.push({
        type: 'spray',
        x: p.x - p.r * 0.7, y: p.y + p.r * 0.35,
        vx: p.vx, vy: p.vy, bulk, overdrive: p.overdrive > 0,
      });
    }
  } else if (p.spraying) {
    game.events.push({ type: 'sprayEnd', x: p.x, y: p.y });
    p.spraying = false;
    p.sprayBurstT = 0;
    p.coastT = TUNING.coastTime; // 松手滑行
  }
  p.coastT = Math.max(0, (p.coastT ?? 0) - dt);

  // 3) Boss 吸气：可对抗，但体型越大越吃力
  const boss = w.boss;
  if (boss && boss.active && !boss.dead && boss.phase === 'suck') {
    const m = boss.mouth;
    const dx = m.x - p.x, dy = m.y - p.y;
    const d = Math.hypot(dx, dy) || 1;
    const ramp = clamp(boss.phaseT / TUNING.bossSuckRamp, 0, 1);
    const pull = TUNING.bossSuckPull * ramp * (1 + TUNING.bossSuckBulk * bulk);
    p.vx += (dx / d) * pull * dt;
    p.vy += (dy / d) * pull * TUNING.bossSuckPullY * dt;
    if (d < m.r * 2.4) p.fuel = Math.max(0, p.fuel - TUNING.bossSuckFuelDrain * dt);
  }

  // 4) 阻尼（滑行期阻力更小，保留喷射惯性）
  const dragMul = p.coastT > 0 ? TUNING.coastDragMul : 1;
  const drag = Math.exp(-PHYS.DRAG * dragK * dragMul * dt);
  p.vx *= drag;
  p.vy *= drag;

  // 5) 限速：喷射最高速随体型涨，普通游动被体型拖慢
  const odSpeed = p.overdrive > 0 ? 1.25 : 1;
  const sprayMax = PHYS.MAX_VX * (1.35 + PHYS.SPRAY_VX_BONUS * bulk) * odSpeed;
  const swimMax = PHYS.MAX_VX * (1 - PHYS.BULK_DRAG_MUL * bulk);
  const maxX = p.spraying ? sprayMax : swimMax;
  p.vx = clamp(p.vx, -PHYS.MAX_VX * 0.75, maxX);
  p.vy = clamp(p.vy, -PHYS.MAX_VY, PHYS.MAX_VY);

  // 6) 积分 + 碰撞半径
  p.x += p.vx * dt;
  p.y += p.vy * dt;
  p.r = PHYS.PLAYER_R * (1 + PHYS.BULK_RADIUS * bulk);

  // 7) 边界
  if (p.y < b.top + p.r) { p.y = b.top + p.r; p.vy = Math.abs(p.vy) * PHYS.BOUND_BOUNCE; }
  if (p.y > b.bottom - p.r) { p.y = b.bottom - p.r; p.vy = -Math.abs(p.vy) * PHYS.BOUND_BOUNCE; }
  if (p.x < 120) { p.x = 120; p.vx = Math.max(0, p.vx); }

  // 8) 消化
  p.fuel = clamp(p.fuel - PHYS.FUEL_DECAY * dt, 0, PHYS.FUEL_MAX);

  // 9) 吃
  const eatR = p.r * TUNING.eatRadiusScale;
  for (let i = w.foods.length - 1; i >= 0; i--) {
    const f = w.foods[i];
    if (f.eaten) { w.foods.splice(i, 1); continue; }
    if (f.x < p.x - 700) { w.foods.splice(i, 1); continue; } // 清掉身后的
    // 轻微吸附，减少“差一点没吃到”的憋屈
    if (!f.falling && f.x > p.x && dist(p.x, p.y, f.x, f.y) < TUNING.eatMagnet + f.r) {
      const d = dist(p.x, p.y, f.x, f.y) || 1;
      const stepLen = Math.min(TUNING.eatMagnetSpeed * dt, d);
      f.x += ((p.x - f.x) / d) * stepLen;
      f.y += ((p.y - f.y) / d) * stepLen;
    }
    if (dist(p.x, p.y, f.x, f.y) < eatR + f.r * 0.85) {
      f.eaten = true;
      eatFood(game, p, f);
      w.foods.splice(i, 1);
    }
  }

  // 10) 障碍碰撞（净化网/垃圾是环境减速，礁石/电鳗/冲水弹才掉血）
  for (const h of w.hazards) {
    const hr = h.hitR ?? h.r;
    if (h.type === 'filter' || h.type === 'trash') {
      if (dist(p.x, p.y, h.x, h.y) < p.r + hr) {
        const k = Math.exp(-(h.type === 'filter' ? TUNING.filterDrag : TUNING.trashDrag) * dt);
        p.vx *= k;
        p.vy *= k;
        if (h.type === 'filter') p.fuel = Math.max(0, p.fuel - TUNING.filterDrain * dt);
      }
      continue;
    }
    if (p.inv > 0) continue;
    if (dist(p.x, p.y, h.x, h.y) < p.r + hr) {
      hurtPlayer(game, h.type === 'jet' ? (h.dmg || TUNING.bossJetDmg) : PHYS.HIT_DMG, h);
      if (game.dead) return;
    }
  }

  // 11) Boss 硬挡 + 喷射伤害（只有喷进张开的嘴才算）
  if (boss && boss.active && !boss.dead) {
    const m = boss.mouth;
    const standoff = TUNING.bossMouthStandoff;
    if (p.x > m.x - standoff) { p.x = m.x - standoff; p.vx = Math.min(p.vx, 0) * 0.25; }

    if (p.spraying) {
      const dx = m.x - p.x;
      const ady = Math.abs(m.y - p.y);
      const inRange = dx > 0 && dx <= boss.def.hitRange;
      const aimed = ady <= m.r + dx * TUNING.bossHitCone;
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
            game.events.push({ type: 'bossHit', x: m.x, y: m.y, hp: boss.hp, hpMax: boss.hpMax });
          }
        } else if (game.time - (p.lastBossToast ?? -99) > TUNING.bossNoHitToastCd) {
          p.lastBossToast = game.time;
          game.events.push({ type: 'flavor', text: '它闭着嘴！等张嘴再喷进去' });
        }
      }
    }
  }
}

function eatFood(game, p, f) {
  const def = f.def;
  p.totalEaten++;
  p.bulk = Math.min(PHYS.BULK_MAX, p.bulk + (def.bulk ?? PHYS.EAT_BULK) * TUNING.bulkGainScale);
  p.fuel = Math.min(PHYS.FUEL_MAX, p.fuel + def.fuel * PHYS.FUEL_EAT_SCALE);

  // 特殊食物
  const special = def.special ?? null;
  if (special === 'heal') p.hp = Math.min(PHYS.HP_MAX, p.hp + 14);
  else if (special === 'power') p.fuel = PHYS.FUEL_MAX;
  else if (special === 'overdrive') { p.overdrive = Math.max(p.overdrive, 3.2); p.fuel = PHYS.FUEL_MAX; }

  p.combo = Math.min(TUNING.comboCap, p.combo + 1);
  p.comboTimer = comboWindowFor(p.combo);
  game.stats.maxCombo = Math.max(game.stats.maxCombo ?? 0, p.combo);
  const mult = comboMult(p.combo);
  const gain = Math.round(def.points * mult);
  game.score += gain;
  game.world.eatenCount++;
  game.stats.eaten = (game.stats.eaten ?? 0) + 1;
  game.stats.foodsByType = game.stats.foodsByType ?? {};
  game.stats.foodsByType[def.id] = (game.stats.foodsByType[def.id] ?? 0) + 1;

  game.events.push({
    type: 'eat',
    x: f.x, y: f.y,
    food: def,
    combo: p.combo,
    gain, mult,
    special,
    hp: p.hp,
    bulk: p.bulk,
  });
  if (p.combo >= 5 && p.combo % 5 === 0) {
    game.events.push({ type: 'combo', x: f.x, y: f.y - 40, n: p.combo });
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

function hurtPlayer(game, dmg, src) {
  const p = game.world.player;
  if (p.inv > 0 || game.dead) return;
  p.hp = Math.max(0, p.hp - dmg);
  p.inv = PHYS.INV_TIME;
  p.hitFlash = 1;
  p.stun = TUNING.hitStun;
  p.lastHitSrc = src?.type ?? 'hit';
  game.stats.hits = (game.stats.hits ?? 0) + 1;
  // 小幅击退，撞了要有反馈（无敌时间保证不会被连到死）
  if (src && Number.isFinite(src.x)) {
    const dx = p.x - src.x, dy = p.y - (src.y ?? p.y);
    const d = Math.hypot(dx, dy) || 1;
    p.vx += (dx / d) * 110;
    p.vy += (dy / d) * 110;
  }
  game.events.push({ type: 'hurt', x: p.x, y: p.y, dmg, src: p.lastHitSrc, hp: p.hp });
  if (p.hp <= 0) {
    game.dead = true;
    p.spraying = false;
    game.events.push({ type: 'death', x: p.x, y: p.y });
  }
}

/* ------------------------------ 对手 AI ------------------------------ */

function updateRivals(game, dt) {
  const w = game.world, p = w.player, b = w.bounds;
  const midY = (b.top + b.bottom) / 2;
  for (const r of w.rivals) {
    if (r.finishTime != null) { r.x += 260 * dt; continue; }

    // Boss 战：下水道被 Boss 堵死，所有水怪都被困在它面前（谁先过 Boss 谁赢）
    if (w.boss && w.boss.active && !w.boss.dead) {
      const limit = w.boss.mouth.x - 300;
      if (r.x > limit) { r.x = limit; r.vx = Math.min(r.vx, 0) * 0.5; }
    }

    // 找食物（会抢：更愿意去抢玩家身边的那口）
    r.think -= dt;
    if (r.think <= 0 || !r.target || r.target.eaten || r.target.x < r.x - 80) {
      r.think = 0.22 + 0.06 * (1 - r.skill);
      r.target = rivalPickFood(game, r);
    }

    const t = r.target;
    let ax = t ? clamp((t.x - r.x) / 220, -1, 1) : 1;
    let ay = t ? clamp((t.y - r.y) / 130, -1, 1) : clamp((midY - r.y) / 240, -1, 1);

    // 躲障碍
    let threat = null, threatD = Infinity;
    for (const h of w.hazards) {
      const dx = h.x - r.x;
      if (dx < -10 || dx > 320) continue;
      const hr = h.hitR ?? h.r;
      if (Math.abs(h.y - r.y) > r.r + hr + 80) continue;
      const d = dx + Math.abs(h.y - r.y) * 0.8;
      if (d < threatD) { threatD = d; threat = h; }
    }
    if (threat && r.unstickT <= 0) {
      ay = threat.y > r.y ? -1 : 1;
      if (threatD < 190) ax = Math.min(ax, 0.35);
    }

    // 卡位：和玩家平齐时往同一条水道靠，看起来像在抢道
    if (r.skill > 0.9 && Math.abs(p.x - r.x) < 220) {
      ay += clamp((p.y - r.y) / 160, -1, 1) * 0.35;
    }

    // 橡皮筋：落后就追、领先就收，保证完赛时间贴近玩家
    const gap = p.x - r.x;
    let band = 1;
    if (gap > 100) band = 1 + Math.min(TUNING.rivalRubberMax, (gap / TUNING.rivalRubberRange) * TUNING.rivalRubberMax);
    else if (gap < -320) band = TUNING.rivalLeadEase;
    const skill = r.skill;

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
    if (r.unstickT > 0) { ax = 1; ay = 0; }

    r.vx += ax * RIVAL.ACC * skill * band * dt;
    r.vy += ay * RIVAL.ACC_Y * skill * dt;

    // 冲刺（喷射）：直道 / 落后时来一发
    r.sprintCd = Math.max(0, r.sprintCd - dt);
    if (!threat && r.unstickT <= 0 && r.fuel > 34 && r.sprintCd <= 0 && (gap > 0 || !t)) {
      r.sprintT = TUNING.rivalSprintTime;
      r.sprintCd = TUNING.rivalSprintCd;
    }
    if (r.sprintT > 0) {
      r.sprintT -= dt;
      r.vx += RIVAL.SPRAY_ACC * skill * band * dt;
      r.fuel = Math.max(0, r.fuel - RIVAL.SPRAY_FUEL * dt);
      r.spraying = true;
      r.sprayFxT -= dt;
      if (r.sprayFxT <= 0) {
        r.sprayFxT = 0.09;
        game.events.push({ type: 'rivalSpray', x: r.x - r.r * 0.6, y: r.y, color: r.color, vx: r.vx });
      }
    } else {
      r.spraying = false;
    }

    // 积分（禁止倒游，避免被边界或障碍顶回去卡死）
    const drag = Math.exp(-RIVAL.DRAG * dt);
    r.vx *= drag;
    r.vy *= drag;
    r.vx = clamp(r.vx, -40, RIVAL.MAX_VX * band);
    r.vy = clamp(r.vy, -RIVAL.MAX_VY, RIVAL.MAX_VY);
    const prevX = r.x;
    r.x += r.vx * dt;
    r.y += r.vy * dt;
    const inst = (r.x - prevX) / dt;
    r.avgVx = (r.avgVx ?? Math.max(300, inst)) * 0.985 + inst * 0.015;

    r.r = PHYS.PLAYER_R * 0.94 * (1 + 0.22 * r.bulk);
    if (r.y < b.top + r.r) { r.y = b.top + r.r; r.vy = Math.abs(r.vy) * 0.5; }
    if (r.y > b.bottom - r.r) { r.y = b.bottom - r.r; r.vy = -Math.abs(r.vy) * 0.5; }
    r.fuel = clamp(r.fuel - 0.7 * dt, 0, RIVAL.FUEL_MAX);

    // 对手吃食物（真的会抢玩家的食）
    for (let i = w.foods.length - 1; i >= 0; i--) {
      const f = w.foods[i];
      if (f.eaten) { w.foods.splice(i, 1); continue; }
      if (f.x < r.x - 500) { w.foods.splice(i, 1); continue; }
      if (dist(r.x, r.y, f.x, f.y) < r.r * RIVAL.EAT_RADIUS_K + f.r * 0.75) {
        f.eaten = true;
        r.fuel = Math.min(RIVAL.FUEL_MAX, r.fuel + f.def.fuel);
        r.bulk = Math.min(1, r.bulk + (f.def.bulk ?? PHYS.EAT_BULK) * 0.6);
        r.totalEaten++;
        w.foods.splice(i, 1);
        game.events.push({ type: 'rivalEat', x: f.x, y: f.y, rival: r, food: f.def });
      }
    }

    // 完赛
    if (r.x >= w.finishX) {
      r.finishTime = game.time;
      r.x = w.finishX + 120;
      game.events.push({ type: 'rivalFinish', rival: r, time: game.time });
    }
  }
}

function rivalPickFood(game, r) {
  const w = game.world, p = w.player;
  let best = null, bestD = Infinity;
  for (const f of w.foods) {
    const dx = f.x - r.x;
    if (dx < 20 || dx > RIVAL.SIGHT) continue;
    // 会抢食：靠近玩家的食物加权（更愿意去抢那口）
    const contest = Math.abs(f.x - p.x) < 260 && Math.abs(f.y - p.y) < 160 ? 90 : 0;
    let d = dx + Math.abs(f.y - r.y) * 2.0 - contest;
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
    } else if (h.type === 'trash') {
      h.y = h.baseY + Math.sin(h.phase * 1.6) * 8;
    } else if (h.type === 'jet') {
      h.x += h.vx * dt;
      h.y += h.vy * dt;
      h.life -= dt;
      if (h.life <= 0 || h.x < -400 || h.y < b.top - 300 || h.y > b.bottom + 300) {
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
      h.aggro = 0;
      h.dir = Math.atan2(0, h.vx);
      const dx = p.x - h.x, dy = Math.abs(p.y - h.y);
      if (h.cool <= 0 && dx > -80 && dx < TUNING.eelDetectX && dy < TUNING.eelDetectY) {
        h.state = 'warn';
        h.warnDur = TUNING.eelWarn;
        h.warnT = TUNING.eelWarn;
        h.targetX = p.x;
        h.targetY = p.y;
      }
      break;
    }
    case 'warn': {
      // 预警：先追着玩家蓄力，最后 eelWarnLock 秒锁定（给玩家闪避窗口）
      h.warnT -= dt;
      if (h.warnT > TUNING.eelWarnLock) { h.targetX = p.x; h.targetY = p.y; }
      h.aggro = 1 - h.warnT / h.warnDur;
      if (h.warnT <= 0) {
        const dx = h.targetX - h.x, dy = h.targetY - h.y;
        const d = Math.hypot(dx, dy) || 1;
        h.dir = Math.atan2(dy, dx);
        h.vx = (dx / d) * TUNING.eelLungeSpeed;
        h.vy = (dy / d) * TUNING.eelLungeSpeed;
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
      h.aggro = 1;
      if (h.y < b.top + h.r) { h.y = b.top + h.r; h.vy = Math.abs(h.vy) * 0.5; }
      if (h.y > b.bottom - h.r) { h.y = b.bottom - h.r; h.vy = -Math.abs(h.vy) * 0.5; }
      if (h.lungeT <= 0) {
        h.state = 'recover';
        h.recoverT = TUNING.eelRecover;
        h.vx *= 0.15;
        h.vy *= 0.15;
      }
      break;
    }
    case 'recover': {
      h.recoverT -= dt;
      h.aggro = Math.max(0, h.recoverT / TUNING.eelRecover * 0.5);
      h.x += h.vx * dt;
      h.y += h.vy * dt;
      // 慢慢游回巡逻区
      h.y += clamp(h.baseY - h.y, -60 * dt, 60 * dt);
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
      // 嘴部咬人：短预警（biteWarn 0→1）后判定，玩家往后退就能躲开
      boss.biteCd -= dt;
      if (boss.biteWarn > 0) {
        boss.biteWarn -= dt;
        if (boss.biteWarn <= 0) {
          boss.biteWarn = 0;
          boss.biteFlash = 0.25;
          boss.biteCd = TUNING.bossBiteInterval;
          const m = boss.mouth;
          if (p.x > m.x - TUNING.bossBiteRange && Math.abs(p.y - m.y) < m.r + p.r + 16) {
            hurtPlayer(game, TUNING.bossBiteDmg, { type: 'boss', x: m.x, y: m.y });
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
          // 预警开始的瞬间锁定方向：之后走位就能躲（不会“子弹从嘴里直接贴脸”）
          boss.jetAimX = p.x;
          boss.jetAimY = p.y;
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

  // 掉落的食物受重力
  for (const f of w.foods) {
    if (!f.falling) continue;
    f.vy += 620 * dt;
    f.x += f.vx * dt;
    f.y += f.vy * dt;
    if (f.y > w.bounds.bottom - f.r) {
      f.y = w.bounds.bottom - f.r;
      f.falling = false;
      f.vy = 0;
      f.vx = 0;
    }
    if (f.y < w.bounds.top + f.r) { f.y = w.bounds.top + f.r; f.vy = Math.abs(f.vy) * 0.4; }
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

/** Boss 纵向跟随玩家（否则玩家躲在上下边界时永远打不到嘴） */
function updateBossMotion(game, dt) {
  const w = game.world, boss = w.boss, p = w.player, b = w.bounds;
  const bob = Math.sin(w.elapsed * 1.3) * TUNING.bossBob;
  const targetY = p.y - boss.def.mouth.dy + bob;
  // 纵向活动范围要盖住玩家的全部活动范围，否则玩家贴边时永远打不到嘴
  const minY = b.top + 60;
  const maxY = b.bottom - 80;
  const desired = clamp(targetY, minY, maxY);
  const k = 1 - Math.exp(-TUNING.bossTrackLambda * dt);
  const oldY = boss.y;
  let next = oldY + (desired - oldY) * k;
  const maxStep = TUNING.bossTrackSpeed * dt;
  next = clamp(next, oldY - maxStep, oldY + maxStep);
  boss.y = clamp(next, minY, maxY);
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
  const y = Math.max(w.bounds.top + 40, m.y - 130);
  w.foods.push({
    id: `bossfood-${w.elapsed.toFixed(3)}-${(w.rng() * 1e6) | 0}`,
    type: food.id,
    def: food,
    x, y, r: food.r,
    bob: w.rng.range(0, TAU),
    eaten: false,
    falling: true,
    vx: w.rng.range(-30, 30),
    vy: w.rng.range(60, 140),
    fromBoss: true,
  });
  game.events.push({ type: 'bossDrop', x, y, food });
}

function fireBossJet(game) {
  const w = game.world, boss = w.boss, m = boss.mouth;
  // 用预警开始瞬间锁定的目标点（玩家在预警期间走位就能躲）
  const ang = Math.atan2(boss.jetAimY - m.y, boss.jetAimX - m.x)
    + w.rng.range(-TUNING.bossJetSpread, TUNING.bossJetSpread);
  const speed = TUNING.bossJetSpeed;
  w.hazards.push({
    id: `jet-${w.elapsed.toFixed(3)}-${(Math.random() * 1e6) | 0}`,
    type: 'jet',
    x: m.x, y: m.y,
    r: TUNING.bossJetRadius,
    hitR: TUNING.bossJetRadius,
    dmg: TUNING.bossJetDmg,
    vx: Math.cos(ang) * speed,
    vy: Math.sin(ang) * speed,
    phase: 0,
    life: TUNING.bossJetLife,
  });
  game.events.push({ type: 'toiletJet', x: m.x, y: m.y, ang });
}

/* ------------------------------ 摄像机 ------------------------------ */

function updateCameraTarget(game, dt) {
  const w = game.world, p = w.player, boss = w.boss;
  // 前瞻 + 速度方向轻微前瞻，速度越快看得越远
  let targetX = p.x + clamp(p.vx, -400, 900) * 0.14 - VIEW.W * CAM.LOOK_AHEAD;
  let targetY = p.y - VIEW.H * 0.52;
  if (boss && boss.active && !boss.dead) {
    // Boss 战：镜头在玩家和马桶之间取中景，玩家和 Boss 都在画面里
    targetX = (p.x + boss.mouth.x) / 2 - VIEW.W * 0.42;
    targetY = (p.y + boss.mouth.y) / 2 - VIEW.H * 0.5;
  }
  const minX = -80;
  const maxX = Math.max(minX, w.finishX + 700 - VIEW.W);
  game.camTarget = {
    x: clamp(targetX, minX, maxX),
    y: clamp(targetY, -120, w.bounds.bottom - VIEW.H + 260),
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
  const rating = RATINGS.find((rr) => ratio <= rr.min) ?? RATINGS[RATINGS.length - 1];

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
  const total = Math.round(game.score + timeBonus);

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
    },
  };
  game.events.push({ type: 'finish', result: game.result });
}

/* ------------------------------ 兜底：不 NaN ------------------------------ */

function sanitize(game) {
  const w = game.world, p = w.player;
  if (!Number.isFinite(p.x)) p.x = PHYS.PLAYER_X0;
  if (!Number.isFinite(p.y)) p.y = (w.bounds.top + w.bounds.bottom) / 2;
  if (!Number.isFinite(p.vx)) p.vx = 0;
  if (!Number.isFinite(p.vy)) p.vy = 0;
  if (!Number.isFinite(p.fuel)) p.fuel = 0;
  if (!Number.isFinite(p.bulk)) p.bulk = 0;
  if (!Number.isFinite(p.hp)) p.hp = 0;
  if (!Number.isFinite(game.time)) game.time = 0;
  if (!Number.isFinite(game.score)) game.score = 0;
  p.fuel = clamp(p.fuel, 0, PHYS.FUEL_MAX);
  p.bulk = clamp(p.bulk, 0, PHYS.BULK_MAX);
  p.hp = clamp(p.hp, 0, PHYS.HP_MAX);
  p.x = Math.max(120, p.x);
  for (const h of w.hazards) {
    if (!Number.isFinite(h.x)) h.x = 0;
    if (!Number.isFinite(h.y)) h.y = 0;
  }
  for (const r of w.rivals) {
    if (!Number.isFinite(r.x)) r.x = PHYS.PLAYER_X0;
    if (!Number.isFinite(r.y)) r.y = (w.bounds.top + w.bounds.bottom) / 2;
    if (!Number.isFinite(r.vx)) r.vx = 0;
    if (!Number.isFinite(r.vy)) r.vy = 0;
    if (!Number.isFinite(r.fuel)) r.fuel = 0;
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

/* ------------------------------ 小工具（供渲染/UI读取） ------------------------------ */

export function bossActive(game) {
  return !!(game.world?.boss?.active && !game.world.boss.dead);
}
