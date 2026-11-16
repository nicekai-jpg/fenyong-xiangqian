// 模拟层冒烟测试（3D 追尾版）：纯 Node 跑，不需要浏览器。
// 用法：node test/smoke.mjs
import assert from 'node:assert/strict';
import { createWorld, updateSim, hurtPlayer, rollUpgradeChoices, pickUpgrade, UPGRADES } from '../src/sim.js';
import { LEVELS } from '../src/levels.js';
import { PHYS, TUNNEL } from '../src/config.js';

const DT = 1 / 60;
const finite = (v) => Number.isFinite(v);

function makeGame(levelIndex) {
  const level = LEVELS[levelIndex];
  const world = createWorld(level);
  return {
    scene: 'play', sceneT: 0, levelIndex, level, world, player: world.player,
    time: 0, score: 0, progress: 0,
    camTarget: { x: 0, y: 0, z: 0 },
    camera: { x: 0, y: 0, z: 0, shake: 0, zoom: 1 },
    events: [], stats: { eaten: 0, sprayedLiters: 0, maxCombo: 0, hits: 0, foodsByType: {} },
    flags: { bossIntro: false, bossDown: false },
    result: null, dead: false, muted: false, quality: 'high',
  };
}

const KNOWN_EVENTS = new Set(['eat', 'combo', 'spray', 'sprayStart', 'sprayEnd', 'hurt', 'death',
  'rivalSpray', 'rivalEat', 'rivalFinish', 'bossIntro', 'bossPhase', 'bossHit', 'bossDrop',
  'toiletJet', 'bossDown', 'finish', 'flavor', 'breath',
  'upgrade', 'briefTear', 'briefLost']);

/** 3D 笨 bot：横向/纵向追最近的食物，粪能够就喷 */
function botInput(game, spray = true) {
  const p = game.world.player;
  let best = null, bestD = Infinity;
  for (const f of game.world.foods) {
    const dx = f.x - p.x;
    if (dx < 20 || dx > 1400) continue;
    const d = dx + Math.abs(f.y - p.y) * 1.6 + Math.abs(f.z - p.z) * 1.3;
    if (d < bestD) { bestD = d; best = f; }
  }
  if (!best) return { axisX: 0, axisY: 0, spray: spray && p.fuel > 8 };
  return {
    axisX: Math.max(-1, Math.min(1, (best.z - p.z) / 160)),
    axisY: Math.max(-1, Math.min(1, (best.y - p.y) / 160)),
    spray: spray && p.fuel > 8,
  };
}

function run(game, seconds, opts = {}) {
  const steps = Math.round(seconds / DT);
  const seen = new Set();
  for (let i = 0; i < steps; i++) {
    if (game.result || game.dead) break;
    const input = opts.input ? opts.input(game, i) : botInput(game, opts.spray !== false);
    if (opts.immortal) { game.world.player.hp = PHYS.HP_MAX; game.dead = false; }
    updateSim(game, input, DT);
    for (const ev of game.events) {
      assert.ok(KNOWN_EVENTS.has(ev.type), `未登记的事件类型: ${ev.type}`);
      seen.add(ev.type);
    }
    game.events.length = 0;
    if (opts.freezeFrameCheck && i % 30 === 0) {
      const p = game.world.player;
      for (const [k, v] of Object.entries({ x: p.x, y: p.y, z: p.z, vx: p.vx, vy: p.vy, vz: p.vz, fuel: p.fuel, bulk: p.bulk, hp: p.hp, time: game.time, score: game.score })) {
        assert.ok(finite(v), `第${i}帧 ${k} 非有限值: ${v}`);
      }
      assert.ok(p.fuel >= 0 && p.fuel <= PHYS.FUEL_MAX + 0.001, `粪能越界: ${p.fuel}`);
      assert.ok(p.bulk >= 0 && p.bulk <= 1.001, `体型越界: ${p.bulk}`);
      assert.ok(p.z >= TUNNEL.Z_MIN - 1 && p.z <= TUNNEL.Z_MAX + 1, `横向越界: ${p.z}`);
      assert.ok(p.y >= TUNNEL.TOP - 1 && p.y <= TUNNEL.BOTTOM + 1, `纵向越界: ${p.y}`);
    }
  }
  return seen;
}

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { console.error(`  ✗ ${name}\n    ${e.stack?.split('\n').slice(0, 5).join('\n    ')}`); process.exitCode = 1; }
}

console.log('《粪涌向前》模拟层冒烟测试（3D 追尾版）');

test('三关世界都有 3D 数据：食物/障碍/对手/Boss 的 x/y/z 有限', () => {
  for (const level of LEVELS) {
    const w = createWorld(level);
    assert.ok(w.foods.length > 100, `${level.name} 食物太少: ${w.foods.length}`);
    assert.ok(w.hazards.length > 10, `${level.name} 障碍太少: ${w.hazards.length}`);
    assert.equal(w.rivals.length, level.rivalNames.length);
    assert.ok(finite(w.player.z), '玩家没有 z');
    for (const f of w.foods) {
      assert.ok(finite(f.x) && finite(f.y) && finite(f.z), '食物坐标有 NaN');
      assert.ok(f.z >= TUNNEL.Z_MIN - 30 && f.z <= TUNNEL.Z_MAX + 30, `食物 z 越界: ${f.z}`);
    }
    for (const h of w.hazards) assert.ok(finite(h.x) && finite(h.y) && finite(h.z));
    for (const r of w.rivals) assert.ok(finite(r.x) && finite(r.z), '对手缺 z');
    if (level.boss) {
      assert.ok(w.boss && finite(w.boss.z) && w.boss.mouth && finite(w.boss.mouth.z), 'Boss 缺 z');
    }
  }
});

test('不按任何键也会自动向前游（6 秒 > 1200px）', () => {
  const game = makeGame(0);
  const x0 = game.world.player.x;
  run(game, 6, { input: () => ({ axisX: 0, axisY: 0, spray: false }), freezeFrameCheck: true });
  const dx = game.world.player.x - x0;
  assert.ok(dx > 1200, `6 秒只前进了 ${dx.toFixed(0)}px，太慢`);
});

test('左右（z）与上下（y）都能操作，且被隧道壁钳制', () => {
  const game = makeGame(0);
  const p = game.world.player;
  const z0 = p.z;
  run(game, 1.2, { input: () => ({ axisX: 1, axisY: 0, spray: false }) });
  assert.ok(p.z > z0 + 120, `向右 1.2 秒只移动 ${(p.z - z0).toFixed(0)}`);
  run(game, 2.5, { input: () => ({ axisX: 1, axisY: 0, spray: false }), freezeFrameCheck: true });
  assert.ok(p.z <= TUNNEL.Z_MAX + 1, `z 越过右墙: ${p.z}`);
  const y0 = p.y;
  run(game, 1.2, { input: () => ({ axisX: 0, axisY: -1, spray: false }) });
  assert.ok(p.y < y0 - 100, `向上 1.2 秒只移动 ${(y0 - p.y).toFixed(0)}`);
});

test('喷射显著更快，且持续消耗粪能', () => {
  const a = makeGame(0), b = makeGame(0);
  run(a, 6, { input: () => ({ axisX: 0, axisY: 0, spray: false }) });
  run(b, 6, { input: () => ({ axisX: 0, axisY: 0, spray: true }), freezeFrameCheck: true });
  assert.ok(b.world.player.x > a.world.player.x + 300,
    `喷射没拉开差距: 喷=${b.world.player.x.toFixed(0)} 不喷=${a.world.player.x.toFixed(0)}`);

  const c = makeGame(0);
  c.world.foods.length = 0; // 排除吃食物回能
  c.world.player.fuel = 40;
  run(c, 4, { input: () => ({ axisX: 0, axisY: 0, spray: true }) });
  assert.ok(c.world.player.fuel < 10, `喷射后粪能仍为 ${c.world.player.fuel.toFixed(1)}`);
});

test('吃 3D 食物：粪能回升、体型变大、分数增加、事件正确', () => {
  const game = makeGame(0);
  const p = game.world.player;
  const f = game.world.foods[0];
  f.x = p.x + 6; f.y = p.y + 4; f.z = p.z + 5;
  p.fuel = 20;
  const score0 = game.score;
  run(game, 0.5, { input: () => ({ axisX: 0, axisY: 0, spray: false }) });
  assert.ok(p.totalEaten >= 1, '没吃到嘴边的食物');
  assert.ok(p.fuel > 20, `粪能没回升: ${p.fuel}`);
  assert.ok(p.bulk > 0, '体型没变大');
  assert.ok(game.score > score0, '分数没涨');
  assert.strictEqual(p.poopTint, f.def.color, `吃啥拉啥颜色没记下: ${p.poopTint}`);
  assert.ok(p.poopT > 0, 'poopT 没设置');
  assert.ok(Number.isFinite(p.poopThin), 'poopThin 不是数字');
});

test('连吃倍率生效', () => {
  const game = makeGame(0);
  const p = game.world.player;
  for (let i = 0; i < 8; i++) {
    const f = game.world.foods.find((x) => x.x > p.x);
    f.x = p.x + 8; f.y = p.y; f.z = p.z;
    run(game, 0.2);
  }
  assert.ok(p.combo >= 5, `连击没累加: ${p.combo}`);
  assert.ok(game.score > 0);
});

test('第一关 150 秒内可完赛，result 数据完整', () => {
  const game = makeGame(0);
  run(game, 150, { immortal: true });
  assert.ok(game.result, '150 秒还没到终点');
  const r = game.result;
  assert.ok(r.score > 0 && r.ranking.length === game.world.rivals.length + 1);
  assert.ok(r.ranking.some((x) => x.isPlayer));
  assert.ok(['3A', 'S', 'A', 'B', 'C'].includes(r.rating.key));
  assert.ok(r.stats.eaten > 10, `吃得太少: ${r.stats.eaten}`);
});

test('Boss 战：触发、掉血、打死、结算', () => {
  const game = makeGame(2);
  const w = game.world;
  w.player.x = w.boss.def.triggerX + 20;
  w.player.y = w.boss.mouth.y;
  w.player.z = w.boss.mouth.z;
  w.player.fuel = 100;
  let intro = false, down = false;
  for (let i = 0; i < 60 * 40; i++) {
    if (game.result) break;
    updateSim(game, {
      axisX: (w.boss.mouth.z - w.player.z) / 120,
      axisY: (w.boss.mouth.y - w.player.y) / 120,
      spray: w.player.fuel > 4,
    }, DT);
    for (const ev of game.events) {
      if (ev.type === 'bossIntro') intro = true;
      if (ev.type === 'bossDown') down = true;
    }
    game.events.length = 0;
    w.player.fuel = Math.max(w.player.fuel, 40);
    w.player.hp = PHYS.HP_MAX;
    game.dead = false;
  }
  assert.ok(intro, 'Boss 没触发 bossIntro');
  assert.ok(w.boss.dead, `Boss 没被打死，血量 ${w.boss.hp.toFixed(0)}`);
  assert.ok(down, '没抛 bossDown 事件');
  assert.ok(game.result, 'Boss 死后没结算');
});

test('水面与换气：贴水面回氧、潜深耗氧、氧气有限', () => {
  const game = makeGame(0);
  const w = game.world, p = w.player;
  assert.ok(Number.isFinite(w.surfaceY), 'world 缺 surfaceY');
  assert.ok(p.oxygen > 0, '玩家缺氧气');
  assert.ok(w.foods.some((f) => f.surface), '没有水面食物');
  // 潜到深处 → 氧气下降
  p.y = w.bounds.bottom - 40;
  p.oxygen = 80;
  run(game, 5, { input: () => ({ axisX: 0, axisY: 0, spray: false }) });
  const deep = p.oxygen;
  assert.ok(deep < 80, `潜深 5 秒氧气没降: ${deep.toFixed(1)}`);
  // 浮到水面 → 氧气回升、触发换气事件
  p.y = w.surfaceY + 30;
  let breath = false;
  for (let i = 0; i < 60 * 4; i++) {
    updateSim(game, { axisX: 0, axisY: 0, spray: false }, DT);
    for (const ev of game.events) if (ev.type === 'breath') breath = true;
    game.events.length = 0;
  }
  assert.ok(p.oxygen > deep, `浮到水面氧气没回升: ${p.oxygen.toFixed(1)}`);
  assert.ok(breath, '没有触发 breath 换气事件');
});

test('裤衩子磨损：喷久了会破、会喷飞，结算带数据', () => {
  const game = makeGame(0);
  const p = game.world.player;
  p.briefWear = 0.49;
  p.fuel = PHYS.FUEL_MAX;
  let tear = false, lost = false;
  for (let i = 0; i < 60 * 14; i++) {
    updateSim(game, { axisX: 0, axisY: 0, spray: true }, DT);
    p.fuel = PHYS.FUEL_MAX;
    for (const ev of game.events) {
      if (ev.type === 'briefTear') tear = true;
      if (ev.type === 'briefLost') lost = true;
    }
    game.events.length = 0;
    if (p.briefLost) break;
  }
  assert.ok(p.briefWear > 0.5, `磨损没涨: ${p.briefWear}`);
  assert.ok(tear, '没发 briefTear 事件');
  assert.ok(p.briefLost || p.briefWear >= 1, '喷久了裤衩子没破完');
  assert.ok(lost, '没发 briefLost 事件');
  p.x = game.world.finishX + 10;
  updateSim(game, { axisX: 0, axisY: 0, spray: false }, DT);
  assert.ok(game.result, '没有结算');
  assert.ok(game.result.stats.brief && game.result.stats.brief.wear >= 0.9, '结算没带裤衩子数据');
  assert.ok(game.result.stats.brief.lost, '结算裤衩子已喷飞标记丢了');
});

test('进化词条：抽 3 个、选中生效、满级封顶', () => {
  const game = makeGame(0);
  game.upgrades = {};
  const choices = rollUpgradeChoices(game);
  assert.strictEqual(choices.length, 3, `抽词条数量不对: ${choices.length}`);
  assert.strictEqual(new Set(choices.map((c) => c.id)).size, 3, '抽到重复词条');
  const id = choices[0].id;
  const lvl = pickUpgrade(game, id);
  assert.strictEqual(lvl, 1, '选词条没生效');
  assert.strictEqual(game.upgrades[id], 1);
  assert.ok(game.events.some((e) => e.type === 'upgrade'), '没发 upgrade 事件');
  // 叠到满级后不再出现
  const def = UPGRADES.find((u) => u.id === id);
  for (let i = 1; i < def.max; i++) pickUpgrade(game, id);
  assert.strictEqual(game.upgrades[id], def.max);
  assert.strictEqual(pickUpgrade(game, id), null, '满级还能选');
  const again = rollUpgradeChoices(game).map((c) => c.id);
  assert.ok(!again.includes(id), '满级词条还出现在选项里');
  // 滑水：装上 3 级后巡航应更快
  game.upgrades = { glide: 3 };
  const p = game.world.player;
  const x0 = p.x;
  run(game, 2, { input: () => ({ axisX: 0, axisY: 0, spray: false }) });
  const fast = p.x - x0;
  const game2 = makeGame(0);
  const p2 = game2.world.player;
  game2.upgrades = {};
  const x1 = p2.x;
  run(game2, 2, { input: () => ({ axisX: 0, axisY: 0, spray: false }) });
  assert.ok(fast > p2.x - x1 + 40, `滑水词条没加速: ${fast.toFixed(0)} vs ${(p2.x - x1).toFixed(0)}`);
});

test('对手 AI 会向前游并吃食（10 秒推进 > 900px）', () => {
  const game = makeGame(1);
  const rival = game.world.rivals[0];
  const startX = rival.x;
  run(game, 10);
  assert.ok(rival.x - startX > 900, `对手 10 秒只走了 ${(rival.x - startX).toFixed(0)}px`);
});

console.log(`\n${passed} 个用例通过${process.exitCode ? '（有失败）' : ''}`);
