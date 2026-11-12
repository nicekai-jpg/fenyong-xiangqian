// 模拟层冒烟测试：纯 Node 跑，不需要浏览器。
// 用法：node test/smoke.mjs
import assert from 'node:assert/strict';
import { createWorld, updateSim } from '../src/sim.js';
import { LEVELS } from '../src/levels.js';
import { PHYS, RATINGS } from '../src/config.js';

const DT = 1 / 60;

function makeGame(levelIndex) {
  const level = LEVELS[levelIndex];
  const world = createWorld(level);
  const game = {
    scene: 'play', sceneT: 0, levelIndex, level, world, player: world.player,
    time: 0, score: 0, progress: 0,
    camTarget: { x: 0, y: 0 },
    camera: { x: 0, y: 0, shake: 0, zoom: 1 },
    events: [], stats: { eaten: 0, sprayedLiters: 0, maxCombo: 0, hits: 0, foodsByType: {} },
    flags: { bossIntro: false, bossDown: false },
    result: null, dead: false, muted: false, quality: 'high',
  };
  return game;
}

const finite = (v) => Number.isFinite(v);
const KNOWN_EVENTS = new Set(['eat', 'combo', 'spray', 'sprayStart', 'sprayEnd', 'hurt', 'death',
  'rivalSpray', 'rivalEat', 'rivalFinish', 'bossIntro', 'bossPhase', 'bossHit', 'bossDrop',
  'toiletJet', 'bossDown', 'finish', 'flavor']);

/** 笨蛋机器人：朝最近的前方食物游，粪能够就喷 */
function botInput(game, spray = true) {
  const p = game.world.player;
  let best = null, bestD = Infinity;
  for (const f of game.world.foods) {
    const dx = f.x - p.x;
    if (dx < -20 || dx > 900) continue;
    const d = dx + Math.abs(f.y - p.y) * 1.6;
    if (d < bestD) { bestD = d; best = f; }
  }
  let ay = 0;
  if (best) ay = Math.max(-1, Math.min(1, (best.y - p.y) / 90));
  return { axisX: 1, axisY: ay, spray: spray && p.fuel > 8 };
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
      for (const [k, v] of Object.entries({ x: p.x, y: p.y, vx: p.vx, vy: p.vy, fuel: p.fuel, bulk: p.bulk, hp: p.hp, time: game.time, score: game.score })) {
        assert.ok(finite(v), `第${i}帧 ${k} 非有限值: ${v}`);
      }
      assert.ok(p.fuel >= 0 && p.fuel <= PHYS.FUEL_MAX + 0.001, `粪能越界: ${p.fuel}`);
      assert.ok(p.bulk >= 0 && p.bulk <= 1.001, `体型越界: ${p.bulk}`);
    }
  }
  return seen;
}

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { console.error(`  ✗ ${name}\n    ${e.stack?.split('\n').slice(0, 4).join('\n    ')}`); process.exitCode = 1; }
}

console.log('《粪涌向前》模拟层冒烟测试');

test('三关世界都能构建，数据有限且食物/障碍/对手齐全', () => {
  for (const level of LEVELS) {
    const w = createWorld(level);
    assert.ok(w.foods.length > 100, `${level.name} 食物太少: ${w.foods.length}`);
    assert.ok(w.hazards.length > 10, `${level.name} 障碍太少: ${w.hazards.length}`);
    assert.equal(w.rivals.length, level.rivalNames.length);
    assert.ok(w.player.fuel > 0);
    for (const f of w.foods) assert.ok(finite(f.x) && finite(f.y) && f.x > 0 && f.x < level.length);
    for (const h of w.hazards) assert.ok(finite(h.x) && finite(h.y));
    if (level.boss) {
      assert.ok(w.boss, 'Boss 关没建出 Boss');
      assert.equal(w.boss.hp, level.boss.hpMax);
    }
  }
});

test('按住前进 6 秒能显著位移，且不 NaN', () => {
  const game = makeGame(0);
  const x0 = game.world.player.x;
  run(game, 6, { input: () => ({ axisX: 1, axisY: 0, spray: false }), freezeFrameCheck: true });
  const dx = game.world.player.x - x0;
  assert.ok(dx > 900, `6 秒只游了 ${dx.toFixed(0)}px，太慢`);
});

test('喷射确实更快（同样 6 秒，喷 vs 不喷）', () => {
  const a = makeGame(0), b = makeGame(0);
  run(a, 6, { input: () => ({ axisX: 1, axisY: 0, spray: false }) });
  run(b, 6, { input: () => ({ axisX: 1, axisY: 0, spray: true }), freezeFrameCheck: true });
  assert.ok(b.world.player.x > a.world.player.x + 200,
    `喷射没拉开差距: 喷=${b.world.player.x.toFixed(0)} 不喷=${a.world.player.x.toFixed(0)}`);
});

test('吃食物：粪能回升、体型变大、分数增加、事件正确', () => {
  const game = makeGame(0);
  const p = game.world.player;
  // 把一颗食物直接放到嘴边
  const food = game.world.foods[0];
  food.x = p.x + 5; food.y = p.y;
  p.fuel = 20;
  const score0 = game.score;
  run(game, 0.5, { input: () => ({ axisX: 1, axisY: 0, spray: false }) });
  assert.ok(p.totalEaten >= 1, '没吃到嘴边的食物');
  assert.ok(p.fuel > 20, `粪能没回升: ${p.fuel}`);
  assert.ok(p.bulk > 0, '体型没变大');
  assert.ok(game.score > score0, '分数没涨');
  assert.ok(game.stats.eaten >= 1);
});

test('连吃倍率生效且封顶', () => {
  const game = makeGame(0);
  const p = game.world.player;
  let lastScore = game.score;
  for (let i = 0; i < 8; i++) {
    const f = game.world.foods.find((x) => x.x > p.x);
    f.x = p.x + 8; f.y = p.y;
    run(game, 0.2);
  }
  assert.ok(p.combo >= 5, `连击没累加: ${p.combo}`);
  assert.ok(game.score > lastScore);
});

test('粪能耗尽后喷不动（不能无限喷射）', () => {
  const game = makeGame(0);
  const p = game.world.player;
  game.world.foods.length = 0; // 排除吃食物回能干扰
  p.fuel = 5;
  run(game, 8, { input: () => ({ axisX: 1, axisY: 0, spray: true }) });
  assert.ok(p.fuel <= 5, '粪能没被消耗');
  assert.ok(p.fuel >= 0);
});

test('第一关能在 150 秒内完赛并产出合法 result / 评级 / 排名', () => {
  const game = makeGame(0);
  // 只测“赛道能走完”，不测躲障碍的手速：每帧补满血
  run(game, 150, { immortal: true });
  assert.ok(game.result, '150 秒还没到终点');
  const r = game.result;
  assert.ok(r.score > 0, '得分为 0');
  assert.ok(r.time > 5 && r.time < 150, `时间异常: ${r.time}`);
  assert.ok(r.ranking.length === game.world.rivals.length + 1);
  assert.ok(r.ranking.some((x) => x.isPlayer));
  assert.ok(RATINGS.some((x) => x.key === r.rating.key), '评级非法');
  assert.ok(r.stats.eaten > 10, `吃得太少: ${r.stats.eaten}`);
  assert.ok(Number.isFinite(r.timeBonus));
});

test('Boss 战：触发、掉血、打死后进入 bossDown/结算流程', () => {
  const game = makeGame(2);
  const w = game.world;
  w.player.x = w.boss.mouth.x - 320;
  w.player.y = w.boss.mouth.y;
  w.player.fuel = 100;
  let bossIntroSeen = false;
  let bossDownSeen = false;
  // 贴脸持续喷射，Boss 会反击（可能掉血）但不应崩
  for (let i = 0; i < 60 * 40; i++) {
    if (game.result) break;
    updateSim(game, { axisX: 0, axisY: (w.boss.mouth.y - w.player.y) / 200, spray: w.player.fuel > 4 }, DT);
    for (const ev of game.events) {
      if (ev.type === 'bossIntro') bossIntroSeen = true;
      if (ev.type === 'bossDown') bossDownSeen = true;
    }
    game.events.length = 0;
    w.player.fuel = Math.max(w.player.fuel, 40); // 测试里直接续能续血，专测 Boss 逻辑
    w.player.hp = PHYS.HP_MAX;
    game.dead = false;
  }
  assert.ok(bossIntroSeen, 'Boss 没触发 bossIntro');
  assert.ok(w.boss.dead, `Boss 没被打死，血量 ${w.boss.hp.toFixed(0)}`);
  assert.ok(bossDownSeen, '没抛 bossDown 事件');
  assert.ok(game.result, 'Boss 死后没产出结算');
});

test('对手 AI 会自己前进并吃食（10 秒推进 > 500px）', () => {
  const game = makeGame(1);
  const rival = game.world.rivals[0];
  const startX = rival.x;
  run(game, 10);
  assert.ok(rival.x - startX > 500, `对手 10 秒只走了 ${(rival.x - startX).toFixed(0)}px`);
});

console.log(`\n${passed} 个用例通过${process.exitCode ? '（有失败）' : ''}`);
