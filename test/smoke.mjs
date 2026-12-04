// 模拟层冒烟测试（3D 追尾版）：纯 Node 跑，不需要浏览器。
// 用法：node test/smoke.mjs
import assert from 'node:assert/strict';
import { createWorld, updateSim, hurtPlayer, rollUpgradeChoices, pickUpgrade, UPGRADES } from '../src/sim.js';
import * as S from '../src/sim.js';
import { LEVELS, SPRINT_LEVELS } from '../src/levels.js';
import { QUIZ, rollQuiz, resetQuizHistory, quizChoices, ENTER_QUIZ, BOONS, HEXES, enterResult } from '../src/quiz.js';
import { PHYS, TUNNEL } from '../src/config.js';
import { createTitleAttract, ATTRACT_BEATS, LINES, TRAJECTORIES, FORMS } from '../src/titleAttract.js';

const DT = 1 / 60;
const finite = (v) => Number.isFinite(v);

function makeGame(levelIndex, sprint = false) {
  const level = sprint ? SPRINT_LEVELS[levelIndex] : LEVELS[levelIndex];
  const world = createWorld(level);
  return {
    scene: 'play', sceneT: 0, levelIndex, level, world, player: world.player,
    time: 0, score: 0, progress: 0,
    camTarget: { x: 0, y: 0, z: 0 },
    camera: { x: 0, y: 0, z: 0, shake: 0, zoom: 1 },
    events: [], stats: { eaten: 0, sprayedLiters: 0, maxCombo: 0, hits: 0, foodsByType: {} },
    flags: { bossIntro: false, bossDown: false, quiz: false },
    result: null, dead: false, muted: false, quality: 'high',
  };
}

const KNOWN_EVENTS = new Set(['eat', 'combo', 'spray', 'sprayStart', 'sprayEnd', 'hurt', 'death',
  'rivalSpray', 'rivalEat', 'rivalFinish', 'bossIntro', 'bossPhase', 'bossHit', 'bossDrop',
  'toiletJet', 'bossDown', 'finish', 'flavor', 'breath',
  'upgrade', 'briefTear', 'briefLost', 'quizCall', 'quizResult',
  'quizEnterCall', 'quizTimeout', 'quizMissed']);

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

/* ------------------------------ 下水道拷问 ------------------------------ */

test('拷问：战役模式到进度点会挂起世界（quiz 标志 + quizCall 事件）', () => {
  const game = makeGame(0);
  const w = game.world;
  let flagAt = -1;
  let calls = 0;
  for (let i = 0; i < 60 * 120; i++) {
    if (game.dead) break;
    game.world.player.hp = PHYS.HP_MAX;
    game.dead = false;
    updateSim(game, botInput(game, true), DT);
    for (const ev of game.events) if (ev.type === 'quizCall') calls++;
    game.events.length = 0;
    if (game.flags.quiz !== false && flagAt < 0) flagAt = w.player.x;
    // 模拟 main.js：看到标志就清掉（本测试只验证第一处触发）
    if (flagAt >= 0) break;
  }
  assert.ok(flagAt > 0, '跑完一局都没触发拷问');
  assert.strictEqual(calls, 1, `quizCall 应只发一次，实际 ${calls}`);
  assert.ok(flagAt > w.finishX * 0.1 && flagAt < w.finishX * 0.6,
    `第一个拷问点位置不对: x=${flagAt.toFixed(0)} finishX=${w.finishX}`);
});

test('拷问：冲刺模式也会弹（不会再被跳过）', () => {
  const game = makeGame(0, true); // 冲刺关（sprint 模式）
  let flagged = false;
  for (let i = 0; i < 60 * 40; i++) {
    if (game.dead || game.result) break;
    game.world.player.hp = PHYS.HP_MAX;
    updateSim(game, botInput(game, true), DT);
    game.events.length = 0;
    if (game.flags.quiz !== false) { flagged = true; break; }
  }
  assert.ok(flagged, '冲刺模式应该会触发拷问');
});

test('拷问：三种模式配额正确（战役 3 / 冲刺 2 / 教程 1）', () => {
  assert.strictEqual(S.quizQuota(makeGame(0)), 3);
  assert.strictEqual(S.quizQuota(makeGame(0, true)), 2);
  const tut = makeGame(0);
  tut.world.tutorial = true;
  assert.strictEqual(S.quizQuota(tut), 1);
});

test('拷问：一关最多问 3 道，且会往前推进', () => {
  const { QUIZ_PER_LEVEL } = S;
  assert.strictEqual(QUIZ_PER_LEVEL, 3);
  const game = makeGame(0);
  const w = game.world;
  let asked = 0;
  for (let guard = 0; guard < 400; guard++) {
    // 稳稳踩到下一个坑位上再答，验证的是「推进」，不是人跑得够不够快
    const pending = w.quizSlotState.indexOf('pending');
    if (pending < 0) break;
    w.player.x = w.quizSlotRatio[pending] * w.finishX + 10;
    // 模拟层每帧自己往前推：踩到坑位那一帧就抛标志，压住速度免得冲出触发窗口
    for (let k = 0; k < 8 && game.flags.quiz === false; k++) {
      updateSim(game, { axisX: 0, axisY: 0, spray: false }, DT);
      if (game.flags.quiz !== false) break;
      w.player.x = w.quizSlotRatio[pending] * w.finishX + 10;
    }
    game.events.length = 0;
    if (game.flags.quiz === false) continue;
    game.flags.quiz = false;
    S.applyQuizChoice(game, { id: 't', yes: { fuel: 1 }, no: { fuel: -1 } }, 'yes');
    asked++;
  }
  assert.strictEqual(asked, QUIZ_PER_LEVEL, `一关应问 ${QUIZ_PER_LEVEL} 道，实际 ${asked}`);
  assert.ok(w.quizSlotState.every((x) => x === 'done'), `答完应全部标 done：${w.quizSlotState}`);
  const after = S.nextQuizIndex(game);
  assert.strictEqual(after, -1, '答完不该再有下一道');
});

test('拷问：一帧冲过坑位不会每帧重弹，也不会回头补问', () => {
  const game = makeGame(0);
  const w = game.world;
  // 把玩家一帧挪到第三个坑位后面：前两道被冲过去（missed），第三道照问
  w.player.x = w.quizSlotRatio[2] * w.finishX + w.finishX * 0.005;
  updateSim(game, { axisX: 0, axisY: 0, spray: false }, DT);
  const missed = game.events.filter((e) => e.type === 'quizMissed').length;
  const calls = game.events.filter((e) => e.type === 'quizCall').length;
  const flag = game.flags.quiz;
  game.events.length = 0;
  for (let i = 0; i < 5; i++) updateSim(game, { axisX: 0, axisY: 0, spray: false }, DT);
  const again = game.events.filter((e) => e.type === 'quizCall').length;
  assert.strictEqual(calls, 1, `只该弹第三道，实际 ${calls}`);
  assert.strictEqual(again, 0, `坑位已占，标志没被消费也不该重复抛，实际再抛了 ${again} 次`);
  assert.strictEqual(game.flags.quiz, flag, '重复帧里的标志要还是同一道');
  // 被冲过的两道记成 missed，弹出来的那道记 called（main 答完才会变 done）
  const st = w.quizSlotState.slice();
  assert.strictEqual(st[0], 'missed', `第一道应算冲过去：${st}`);
  assert.strictEqual(st[1], 'missed', `第二道应算冲过去：${st}`);
  assert.strictEqual(st[2], 'called', `第三道应标成已抛出：${st}`);
  // main 答掉之后：called → done，不再补问
  game.flags.quiz = false;
  S.applyQuizChoice(game, { id: 't', yes: { fuel: 1 }, no: { fuel: -1 } }, 'yes');
  updateSim(game, { axisX: 0, axisY: 0, spray: false }, DT);
  game.events.length = 0;
  assert.deepStrictEqual(w.quizSlotState, ['missed', 'missed', 'done']);
  assert.strictEqual(S.nextQuizIndex(game), -1);
});

test('拷问：答对挂加成、答错挂霉头，本局不撤', () => {
  const game = makeGame(0);
  const q = QUIZ.find((x) => x.id === 'evo-toilet-paper');
  const g1 = S.applyQuizChoice(game, q, 'yes');
  assert.strictEqual(g1.boon, 'paper', '承认这一边应该换到「纸多名堂」');
  assert.strictEqual(game.upgrades.paper, 1, '词条没挂到玩家身上');
  const g2 = S.applyQuizChoice(game, q, 'no');
  assert.strictEqual(g2.hex, 'walk', '另一条走向应该挂霉头');
  assert.strictEqual(game.hexes.walk, 1, '霉头没挂上');
  const load = S.quizLoadout(game);
  assert.ok(load.boons.some((b) => b.id === 'paper'), 'HUD 口径里应该有这张加成');
  assert.ok(load.hexes.some((h) => h.id === 'walk'), 'HUD 口径里应该有这个霉头');
});

test('拷问：三张加成 / 三个霉头都由 sim 认账（id 对得上、效果真的生效）', () => {
  const ids = new Set(S.UPGRADES.map((u) => u.id));
  for (const b of Object.values(BOONS)) assert.ok(ids.has(b.key), `加成 ${b.key} 不在 sim 的词条表里`);
  // 「塞满了」巡航更快
  const slow = makeGame(0), fast = makeGame(0);
  slow.settings = { stroke: 'free' }; fast.settings = { stroke: 'free' };
  fast.upgrades = { stuffed: 1 };
  for (let i = 0; i < 240; i++) { updateSim(slow, { axisX: 0, axisY: 0, spray: false }, DT); updateSim(fast, { axisX: 0, axisY: 0, spray: false }, DT); }
  assert.ok(fast.world.player.vx > slow.world.player.vx * 1.05,
    `「塞满了」应该更快：${fast.world.player.vx.toFixed(0)} vs ${slow.world.player.vx.toFixed(0)}`);
  // 「湿手打滑」上下更钝
  const a = makeGame(0), b = makeGame(0);
  a.settings = { stroke: 'free' }; b.settings = { stroke: 'free' }; b.hexes = { clumsy: 1 };
  let va = 0, vb = 0;
  for (let i = 0; i < 120; i++) {
    updateSim(a, { axisY: -1 }, DT); updateSim(b, { axisY: -1 }, DT);
    va = Math.max(va, Math.abs(a.world.player.vy)); vb = Math.max(vb, Math.abs(b.world.player.vy));
  }
  assert.ok(vb < va * 0.9, `「湿手打滑」上下应该更钝：${vb.toFixed(0)} vs ${va.toFixed(0)}`);
  // 「糊眼」氧气掉得更快
  const c = makeGame(0), d = makeGame(0);
  c.world.player.y = d.world.player.y = d.world.bounds.bottom - 20;
  d.hexes = { blurry: 1 };
  for (let i = 0; i < 120; i++) { updateSim(c, { axisY: 1 }, DT); updateSim(d, { axisY: 1 }, DT); }
  assert.ok(d.world.player.oxygen < c.world.player.oxygen * 0.998,
    `「糊眼」氧气应该掉更快：${d.world.player.oxygen.toFixed(1)} vs ${c.world.player.oxygen.toFixed(1)}`);
  for (const h of Object.values(HEXES)) assert.ok(h.key && h.name && h.desc, `霉头 ${h.key} 缺名字或说明`);
});

test('拷问：途中题池也有自己的走向和结果（不会混进会暂停的池子）', () => {
  assert.ok(ENTER_QUIZ.length >= 5, `途中题太少: ${ENTER_QUIZ.length}`);
  for (const q of ENTER_QUIZ) {
    const sides = quizChoices(q).map((c) => c.side);
    assert.ok(sides.length >= 2, `${q.id} 至少要有两条走向`);
    for (const side of sides) {
      const r = enterResult(q, side);
      assert.ok(r && typeof r.text === 'string', `${q.id}.${side} 缺结果`);
      for (const k of ['fuel', 'hp', 'filth']) assert.ok(Number.isFinite(r[k] ?? 0), `${q.id}.${side}.${k} 非数字`);
    }
  }
  // 本地记录里出现过的题型互不串池
  const ids = new Set(QUIZ.map((q) => q.id));
  for (const q of ENTER_QUIZ) assert.ok(!ids.has(q.id), `途中题 ${q.id} 同时出现在主池`);
});

test('拷问：中途重开也留着，开新一局才清零（main 的清账规则）', () => {
  // 照抄 main.js 里那段：index===0 且上一关不是 1 才算新一局
  const bank = (game, index) => {
    if (index === 0 && game.levelIndex !== 0) { game.upgrades = {}; game.hexes = {}; game.pendingNext = null; }
  };
  const a = makeGame(0);
  a.upgrades = { paper: 1 }; a.hexes = { walk: 1 };
  bank(a, 0);                                       // 重开第一关
  assert.deepStrictEqual(a.upgrades, { paper: 1 }, '重开不该清掉已经挂上的加成');
  assert.deepStrictEqual(a.hexes, { walk: 1 }, '重开不该清掉霉头');
  const b = makeGame(1);                             // 从第二关开新局 → 回到第一关
  b.levelIndex = 1; b.upgrades = { paper: 2 }; b.hexes = { blurry: 1 };
  bank(b, 0);
  assert.deepStrictEqual(b.upgrades, {}, '新一局应该清空加成');
  assert.deepStrictEqual(b.hexes, {}, '新一局应该清空霉头');
});

test('拷问：两个池子各自抽满一轮都不重复，抽空后各自重洗', () => {
  for (const pool of ['main', 'enter']) {
    resetQuizHistory();
    const src = pool === 'enter' ? ENTER_QUIZ : QUIZ;
    const seen = new Set();
    for (let i = 0; i < src.length; i++) {
      const q = rollQuiz({ pool });
      assert.ok(q && !seen.has(q.id), `${pool} 第 ${i + 1} 抽重复了：${q && q.id}`);
      seen.add(q.id);
    }
    // 池子抽空后重洗：再抽一次必然来自本池，不会串到另一个池
    const again = rollQuiz({ pool });
    assert.ok(again, `${pool} 池抽空后应该能重开`);
    const ids = new Set(src.map((q) => q.id));
    assert.ok(ids.has(again.id), `${pool} 池抽空后串到了别的池：${again.id}`);
  }
  resetQuizHistory();
});

test('拷问：边游边问和进度点拷问不抢——嘴开着时进度点先压住', () => {
  const game = makeGame(0);
  const w = game.world;
  // 让嘴先说上话
  game.scene = 'play';
  game._quizEnter = { live: true, t: 5, id: '1-1000' };
  w.player.x = w.quizSlotRatio[0] * w.finishX + 10;
  updateSim(game, { axisX: 0, axisY: 0, spray: false }, DT);
  const callsWhileMouth = game.events.filter((e) => e.type === 'quizCall').length;
  assert.strictEqual(callsWhileMouth, 0, '嘴还开着的时候，进度点的拷问不该顶上来');
  assert.strictEqual(game.flags.quiz, false);
  assert.strictEqual(w.quizSlotState[0], 'pending', '坑位要留着，等嘴说完再问');
  // 嘴关掉 → 下一帧就该问
  game.events.length = 0;
  game._quizEnter.live = false;
  updateSim(game, { axisX: 0, axisY: 0, spray: false }, DT);
  const calledAfter = game.events.filter((e) => e.type === 'quizCall').length;
  assert.strictEqual(calledAfter, 1, `嘴关掉后应该马上问进度点那道，实际 ${calledAfter}`);
});

test('拷问：奖励/惩罚双向都生效，且不会一击打死', () => {
  const game = makeGame(0);
  const p = game.world.player;
  p.fuel = 50; p.hp = 50;

  // 承认：加粪能
  S.applyQuizChoice(game, { id: 'a', yes: { fuel: 25, hp: 6 }, no: { fuel: -30, hp: -40 } }, 'yes');
  assert.ok(p.fuel > 50 && p.fuel <= PHYS.FUEL_MAX, `加粪能失效: ${p.fuel}`);
  assert.ok(p.hp > 50, `加血失效: ${p.hp}`);

  // 不认：掉粪能 + 重罚血，但不能直接死
  const f0 = p.fuel, h0 = p.hp;
  S.applyQuizChoice(game, { id: 'b', yes: { fuel: 0 }, no: { fuel: -30, hp: -400 } }, 'no');
  assert.ok(p.fuel < f0, `扣粪能失效: ${p.fuel} vs ${f0}`);
  assert.ok(p.hp >= 1, `拷问把人打死了: hp=${p.hp}`);
  assert.ok(!game.dead, '拷问不应触发死亡');
  void h0;
});

test('拷问：粪能与血量不会越界', () => {
  const game = makeGame(0);
  const p = game.world.player;
  const big = { fuel: 9999, hp: 9999 };
  const small = { fuel: -9999, hp: -9999 };
  S.applyQuizChoice(game, { id: 'c', yes: big, no: small }, 'yes');
  assert.ok(p.fuel <= PHYS.FUEL_MAX + 1e-6, `粪能溢出: ${p.fuel}`);
  assert.ok(p.hp <= PHYS.HP_MAX + 1e-6, `血量溢出: ${p.hp}`);
  p.fuel = 0;
  S.applyQuizChoice(game, { id: 'd', yes: big, no: small }, 'no');
  assert.ok(p.fuel >= 0, `粪能变负: ${p.fuel}`);
  assert.ok(p.hp >= 1, `血量低于 1: ${p.hp}`);
});

test('拷问：题库每题都四类结果齐全，且承认/不认都有奖励也有惩罚', () => {
  assert.ok(QUIZ.length >= 10, `题库太薄: ${QUIZ.length}`);
  const ids = new Set();
  let yesGood = 0, yesBad = 0, noGood = 0, noBad = 0;
  for (const q of QUIZ) {
    assert.ok(!ids.has(q.id), `id 重复: ${q.id}`);
    ids.add(q.id);
    assert.ok(q.q && q.q.length > 6, `题面太短: ${q.id}`);
    for (const side of ['yes', 'no']) {
      const r = q[side] || (q.res && q.res[side]);
      assert.ok(r && typeof r.text === 'string', `${q.id}.${side} 缺 text`);
      for (const k of ['fuel', 'hp', 'filth']) assert.ok(Number.isFinite(r[k] ?? 0), `${q.id}.${side}.${k} 非数字`);
      // 总账：粪能 + 血 - 屎渍，>0 才算占到便宜
      const score = (r.fuel ?? 0) + (r.hp ?? 0) - (r.filth ?? 0);
      const good = score > 0;
      if (side === 'yes') good ? yesGood++ : yesBad++;
      else good ? noGood++ : noBad++;
    }
  }
  assert.ok(yesGood > 0 && yesBad > 0, '「承认」不能永远是好结果');
  assert.ok(noGood > 0 && noBad > 0, '「不认」不能永远是坏结果');
});

test('拷问：抽题会避开已出过的题', () => {
  resetQuizHistory();
  const seen = new Set();
  for (let i = 0; i < QUIZ.length; i++) {
    const q = rollQuiz({ pool: 'main' });
    assert.ok(q && !seen.has(q.id), `第 ${i + 1} 抽重复了: ${q?.id}`);
    seen.add(q.id);
  }
  // 出完了会重新开始，不会返回 null
  assert.ok(rollQuiz(), '题库出完后应能重开');
  resetQuizHistory();
});

test('拷问：题库都与屎/如厕相关（守住选题方向）', () => {
  // 关键词表：粪、屎、屁、马桶、坑、纸、擦、冲、蹲、拉、厕、成色、下水
  const KEYS = ['屎', '粪', '屁', '马桶', '坑', '纸', '擦', '冲', '蹲', '拉', '厕', '成色', '下水'];
  const off = [];
  for (const q of QUIZ) {
    const text = q.q + (q.followUp ? q.followUp.q : '');
    if (!KEYS.some((k) => text.includes(k))) off.push(q.id);
  }
  assert.deepStrictEqual(off, [], `这些题跟屎没关系，需要换掉: ${off.join(', ')}`);
});

test('拷问：每道题都要够脏（至少含一个「过线」的脏点）', () => {
  // 过线脏点：舌头/嘴/吃/嚼/吸/舔/喂别人/屁股/亲——光靠「闻」或「看」不合格
  const HARD = ['舌头', '舔', '嘴', '吃', '嚼', '吸', '屁股', '亲嘴', '喂', '尝', '抠一下',
    '屎', '粪', '大声说', '咽下去', '喝下去', '屁股', '擦掉', '擦干净', '抠出来'];
  const soft = [];
  for (const q of QUIZ) {
    const text = q.q + (q.followUp ? q.followUp.q : '');
    if (!HARD.some((k) => text.includes(k))) soft.push(q.id + ': ' + q.q);
  }
  assert.deepStrictEqual(soft, [], `这些题不够脏（低于「手抠+舔」基准）:\n  ${soft.join('\n  ')}`);
});

test('拷问：层叠追问承认后弹出，且不占拷问次数', () => {
  const q = QUIZ.find((x) => x.followUp);
  assert.ok(q, '题库里至少要有一道带追问的题');
  const game = makeGame(0);
  const w = game.world;
  w.quizAsked = 0;

  // 第一层承认 → silent 结算：不涨次数、不加分
  const score0 = game.score;
  S.applyQuizChoice(game, q, 'yes', { silent: true });
  assert.strictEqual(w.quizAsked, 0, '追问第一层不该占用拷问次数');
  assert.strictEqual(game.score, score0, '追问第一层不该额外加分');

  // 追问本体正常结算 → 才记一次
  S.applyQuizChoice(game, { ...q.followUp, id: q.id + '-2' }, 'no');
  assert.strictEqual(w.quizAsked, 1, '追问结算后才记 1 次');
  assert.ok(game.score > score0, '追问结算要加分');
});

test('拷问：特殊题（带追问）也要通过四类结果校验', () => {
  for (const q of QUIZ) {
    if (!q.followUp) continue;
    const f = q.followUp;
    assert.ok(f.q && f.q.length > 6, `${q.id} 的追问题面太短`);
    for (const side of ['yes', 'no']) {
      const r = f[side];
      assert.ok(r && typeof r.text === 'string', `${q.id}.followUp.${side} 缺 text`);
      for (const k of ['fuel', 'hp', 'filth']) assert.ok(Number.isFinite(r[k] ?? 0), `${q.id}.followUp.${side}.${k} 非数字`);
    }
  }
});

test('拷问：三种动作类型都有题（擦 / 按住 / 拖）', () => {
  const kinds = new Set(QUIZ.filter((q) => q.action).map((q) => q.action.kind || 'wipe'));
  for (const k of ['wipe', 'hold', 'drag']) {
    assert.ok(kinds.has(k), `缺少「${k}」类动作题`);
  }
});

test('拷问：动作题数据完整（有 need/时间/配色，且两种结果齐全）', () => {
  const acts = QUIZ.filter((q) => q.action);
  assert.ok(acts.length >= 5, `动作题太少: ${acts.length}`);
  for (const q of acts) {
    const a = q.action;
    const kind = a.kind || 'wipe';
    assert.ok(['wipe', 'hold', 'drag'].includes(kind), `${q.id} 未知的动作类型: ${kind}`);
    assert.ok(a.time > 3 && a.time < 60, `${q.id}.time 不合理: ${a.time}`);
    assert.ok(a.base, `${q.id} 缺底色`);
    if (kind === 'wipe') {
      assert.ok(a.need > 0 && a.need <= 1, `${q.id}.need 越界（wipe 应为 0~1 比例）: ${a.need}`);
      assert.ok(a.paint, `${q.id} 缺污渍色`);
      assert.ok(a.blobs > 0, `${q.id} 缺污渍数量`);
      // 玩家反馈「一整就来不及」：擦除题得给够时间，实测整坨来回蹭约 2.5 秒到线，
      // 剩下的时间是让人先看清题面 + 不熟鼠标的人也能磨完
      assert.ok(a.time >= 18, `${q.id}.time=${a.time} 太短，擦不完`);
      assert.ok(a.need <= 0.75, `${q.id}.need=${a.need} 太高，笔刷 40px 下要蹭太久`);
    } else if (kind === 'hold') {
      assert.ok(a.need > 0.5 && a.need < 15, `${q.id}.need 越界（hold 应为秒数）: ${a.need}`);
    } else if (kind === 'drag') {
      assert.ok(a.targetLabel, `${q.id} 缺拖拽目标名`);
    }
    for (const side of ['yes', 'no']) {
      const r = q[side];
      assert.ok(r && typeof r.text === 'string', `${q.id}.${side} 缺结果`);
      for (const k of ['fuel', 'hp', 'filth']) assert.ok(Number.isFinite(r[k] ?? 0), `${q.id}.${side}.${k} 非数字`);
    }
  }
  // 动作题不要求每题「做对就赚」——那会让玩家摸出「认真做就稳赢」的口诀。
  // 但整体上做对的那边不能全线吃亏，否则玩家没理由动手。
  const net = (r) => (r.fuel ?? 0) + (r.hp ?? 0) - (r.filth ?? 0);
  const wins = acts.filter((q) => net(q.yes) > net(q.no)).length;
  assert.ok(wins >= Math.ceil(acts.length / 2), `动作题做对的收益太差：${wins}/${acts.length} 道比做错划算`);
});

test('拷问：题库整体不能让玩家靠固定套路稳赢', () => {
  const net = (r) => (r.fuel ?? 0) + (r.hp ?? 0) - (r.filth ?? 0);
  // 每道题拿出它的两条走向来比（老题是 yes/no，新题可能是别的走向名）
  const sides = (q) => {
    const list = quizChoices(q).map((c) => q[c.side] || (q.res && q.res[c.side])).filter(Boolean);
    const half = Math.max(1, Math.ceil(list.length / 2));
    return [list.slice(0, half), list.slice(half)];
  };
  let yesGood = 0, yesBad = 0, noGood = 0, noBad = 0;
  for (const q of QUIZ) {
    const [first, rest] = sides(q);
    first.some((r) => net(r) > 0) ? yesGood++ : yesBad++;
    rest.some((r) => net(r) > 0) ? noGood++ : noBad++;
  }
  // 两边都要既有赚又有亏，且任何一种"永远选 X"都不能是压倒性优势
  assert.ok(yesGood > 0 && yesBad > 0, `承认不能永远占便宜: 赚${yesGood} 亏${yesBad}`);
  assert.ok(noGood > 0 && noBad > 0, `不认不能永远赔本: 赚${noGood} 亏${noBad}`);
  const yesRate = yesGood / QUIZ.length;
  const noRate = noGood / QUIZ.length;
  assert.ok(yesRate < 0.85 && noRate < 0.75, `存在稳赢套路: 承认赚钱比 ${yesRate.toFixed(2)}，不认赚钱比 ${noRate.toFixed(2)}`);
});

test('拷问：答题会记账（认了几次 / 赖了几次 / 净收益 / 最惨一道）', () => {
  const game = makeGame(0);
  game.stats = game.stats || {};
  // 认一次赚的
  S.applyQuizChoice(game, { id: 'g1', tag: '赚的', yes: { fuel: 30 }, no: { fuel: -10 } }, 'yes');
  assert.strictEqual(game.stats.quiz.asked, 1);
  assert.strictEqual(game.stats.quiz.yes, 1);
  assert.strictEqual(game.stats.quiz.no, 0);
  // 赖一次亏的
  S.applyQuizChoice(game, { id: 'g2', tag: '亏的', yes: { fuel: 5 }, no: { fuel: -20, hp: -10, filth: 30 } }, 'no');
  assert.strictEqual(game.stats.quiz.asked, 2);
  assert.strictEqual(game.stats.quiz.no, 1);
  assert.ok(game.stats.quiz.net < 0, `净收益应为负: ${game.stats.quiz.net}`);
  assert.strictEqual(game.stats.quiz.worst.qid, 'g2', '最惨一道应记录亏最多的');
  assert.strictEqual(game.stats.quiz.worst.tag, '亏的');
});

test('拷问：追问也记账，但只占一次拷问次数', () => {
  const game = makeGame(0);
  game.stats = game.stats || {};
  game.world.quizAsked = 0;
  const q = QUIZ.find((x) => x.followUp);
  S.applyQuizChoice(game, q, 'yes', { silent: true });
  S.applyQuizChoice(game, { ...q.followUp, id: q.id + '-2' }, 'no');
  assert.strictEqual(game.stats.quiz.asked, 2, '两次选择都要记账');
  assert.strictEqual(game.world.quizAsked, 1, '但只消耗一次拷问配额');
});

/* ------------------------------ 标题页开场演出 ------------------------------ */
// 需求（用户 2026-11-25）：一进游戏就要炸 —— 一泡大屎冲过来糊观众一脸，再来第二发。
function runAttract(api, seconds, dt = DT) {
  const events = [];
  for (let i = 0; i < Math.round(seconds / dt); i++) {
    for (const e of api.update(dt)) events.push(e.kind);
  }
  return events;
}

test('开场演出：一进游戏 2 秒内就糊脸（不用等）', () => {
  const a = createTitleAttract({ rand: () => 0.5 });
  a.begin();
  const ev = runAttract(a, 2.0);
  assert.ok(ev.includes('impact'), `前 2 秒里必须出现 impact（糊脸），实际=${ev.join(',')}`);
  assert.ok(a.state.counts.impact >= 1);
});

test('开场演出：糊脸之后标题砸下来 + 菜单出来', () => {
  const a = createTitleAttract({ rand: () => 0.5 });
  a.begin();
  const ev = runAttract(a, 3.2);
  const iImpact = ev.indexOf('impact');
  assert.ok(iImpact >= 0, '要有 impact');
  assert.ok(ev.indexOf('slam') > iImpact, '标题砸落必须在糊脸之后');
  assert.ok(ev.indexOf('menu') > ev.indexOf('slam'), '菜单必须在标题落下之后');
});

test('开场演出：会接着再喷两发（糊观众一脸不止一次）', () => {
  const a = createTitleAttract({ rand: () => 0.5 });
  a.begin();
  const ev = runAttract(a, 4);
  assert.ok(ev.filter((k) => k === 'second').length >= 2, `4 秒内至少两发，实际=${ev.join(',')}`);
});

test('开场演出：停在标题页会一直循环喷（每 4~9 秒一发）', () => {
  const a = createTitleAttract({ rand: () => 0.9 });
  a.begin();
  runAttract(a, 1.5);
  const imp0 = a.state.counts.impact;
  runAttract(a, 20);
  const imp1 = a.state.counts.impact;
  assert.ok(imp1 - imp0 >= 3, `20 秒内至少 3 次冲脸，实际 ${imp1 - imp0}`);
});

test('开场演出：玩家点开始后就收手（不会在进游戏还糊屏）', () => {
  const a = createTitleAttract({ rand: () => 0.5 });
  a.begin();
  runAttract(a, 1.0);
  a.dismiss();
  const before = a.state.counts.impact;
  runAttract(a, 3.2);          // 足够跑完当前这一发（糊脸→标题→菜单→两发补喷）
  assert.strictEqual(a.state.counts.impact, before, 'dismiss 之后不应再出新的一发');
  assert.strictEqual(a.state.charge.on, false, '3D 冲刺要关掉');
});

test('开场演出：?replay=1（已看过）直接高潮，1 秒内就能开玩', () => {
  const a = createTitleAttract({ rand: () => 0.5 });
  a.begin({ replay: true });
  const ev = runAttract(a, 1.0);
  assert.ok(ev.includes('slam'), '重进标题页要马上把标题亮出来');
  assert.ok(a.state.t > 0.8, '重进后 1 秒内已经糊过脸（不是从头再冲一次）');
  assert.strictEqual(a.state.charge.on, false, '不重放 3D 冲刺');
});

test('开场演出：reduce-motion 直接高潮，不播冲镜', () => {
  const a = createTitleAttract({ rand: () => 0.5 });
  a.begin({ reduce: true });
  assert.strictEqual(a.state.charge.on, false);
  assert.strictEqual(a.state.phase, 'hype');
});

test('开场演出：3D 冲刺参数 sanity（从远处冲到镜头、冲完退回）', () => {
  const a = createTitleAttract({ rand: () => 0.5 });
  a.begin();
  let maxT = -99, sawOn = false;
  for (let i = 0; i < 120; i++) {
    a.update(DT);
    const c = a.state.charge;
    if (c.on) { sawOn = true; maxT = Math.max(maxT, c.t); }
  }
  assert.ok(sawOn, '要有 3D 冲刺段');
  assert.ok(maxT <= 0.4, `冲刺必须在 t≈0 就怼到脸，实际峰值 t=${maxT.toFixed(2)}`);
});

test('开场演出：每发都有台词，且台词库里有「有人要窜稀了」（用户点名的梗）', () => {
  const a = createTitleAttract({ rand: () => 0.5 });
  a.begin();
  const ev = runAttract(a, 1.2);
  assert.ok(ev.filter((k) => k === 'caption').length >= 2, '冲刺阶段至少两句台词');
  assert.ok(LINES.shout.some((t) => t.includes('窜稀')), '窜稀那句仍在库里');
  assert.ok(LINES.bang.length >= 3 && LINES.open.length >= 4, '台词库要够多才不会重复');
});

/* ------------------------------ 每发不重样 ------------------------------ */
function runShots(n) {
  const a = createTitleAttract();
  a.begin();
  const shots = [a.shot];
  for (let i = 1; i < n; i++) shots.push(a.next());
  return shots;
}

test('不重样：连续两发，来路和形状至少有一项不同', () => {
  const a = createTitleAttract();
  a.begin();
  let prev = a.shot;
  for (let i = 0; i < 30; i++) {
    const cur = a.next();
    assert.ok(cur.lane !== prev.lane || cur.form !== prev.form,
      `第 ${i} 发和上一发完全一样：${cur.lane}/${cur.form}`);
    prev = cur;
  }
});

test('不重样：来路四种、形状五种都会出现', () => {
  const shots = runShots(60);
  const lanes = new Set(shots.map((x) => x.lane));
  const forms = new Set(shots.map((x) => x.form));
  assert.strictEqual(lanes.size, TRAJECTORIES.length, `来路=${[...lanes]}`);
  assert.strictEqual(forms.size, FORMS.length, `形状=${[...forms]}`);
});

test('不重样：砸点会变（不会每发都糊在同一个地方）', () => {
  const shots = runShots(20);
  const pts = new Set(shots.map((x) => `${Math.round(x.strike.x * 10)}/${Math.round(x.strike.y * 10)}`));
  assert.ok(pts.size >= 8, `砸点种类=${pts.size}`);
  for (const sh of shots) {
    assert.ok(sh.strike.x > 0 && sh.strike.x < 1 && sh.strike.y > 0 && sh.strike.y < 1, '砸点要在画面里');
  }
  assert.ok(shots.some((x) => x.strike.from === 'left') && shots.some((x) => x.strike.from === 'right'), '左右横插的砸点要从对应边冲过来');
});

test('不重样：台词一轮内不重复（抽完才洗牌）', () => {
  const a = createTitleAttract();
  a.begin();
  const spoken = [];
  for (let i = 0; i < LINES.open.length; i++) {
    spoken.push(a.shot.lines.open);
    a.next();
  }
  assert.strictEqual(new Set(spoken).size, LINES.open.length, `一轮 ${LINES.open.length} 发里出现了重复：${spoken.join(' / ')}`);
});

test('不重样：新鲜度是会变的（黄绿新屎 ↔ 深褐老屎）', () => {
  // 抽 24 发再量跨度：抽 12 发时约有 0.4% 的概率整轮没抽到足够新的，会偶发假红（实测 12/3000）
  const shots = runShots(24);
  const cols = shots.map((x) => x.color);
  assert.ok(Math.max(...cols) - Math.min(...cols) > 0.5, `新鲜度跨度=${Math.max(...cols) - Math.min(...cols)}`);
});

test('不重样：3D 参数会随发数变化（lane/form/color/spin 都写进 charge）', () => {
  const a = createTitleAttract();
  a.begin();
  const c1 = { ...a.state.charge };
  a.next();
  a.update(1 / 60);
  const c2 = { ...a.state.charge };
  assert.ok(c1.lane !== c2.lane || c1.form !== c2.form || c1.color !== c2.color, '上一发和这一发的 3D 参数不能完全一致');
  assert.ok(typeof c2.spin === 'boolean');
});

/* ------------------------------ 泳姿手感差异 ------------------------------ */
// 五种泳姿必须真的游出手感差别：巡航、喷射顶速、横移、升降都不能被抹平。
function strokeRun(stroke, seconds) {
  const g = makeGame(0, false);
  g.settings = { stroke };
  const p = g.world.player;
  for (let i = 0; i < Math.round(seconds / DT); i++) {
    if (p.fuel < 30) p.fuel = PHYS.FUEL_MAX;       // 只量运动，不量粪能经济
    updateSim(g, { axisX: 0, axisY: 0, spray: false }, DT);
    g.events.length = 0;
  }
  return p.vx;
}
function strokePeak(stroke, input, seconds = 4) {
  const g = makeGame(0, false);
  g.settings = { stroke };
  const p = g.world.player;
  let peak = { vx: 0, vz: 0, vy: 0 };
  for (let i = 0; i < Math.round(seconds / DT); i++) {
    if (p.fuel < 30) p.fuel = PHYS.FUEL_MAX;
    updateSim(g, input, DT);
    g.events.length = 0;
    peak.vx = Math.max(peak.vx, p.vx);
    peak.vz = Math.max(peak.vz, Math.abs(p.vz));
    peak.vy = Math.max(peak.vy, Math.abs(p.vy));
  }
  return peak;
}

test('泳姿：巡航速度真的分档（仰泳最快、狗刨最慢，彼此拉开 ≥5%）', () => {
  const v = {};
  for (const s of ['free', 'breast', 'fly', 'back', 'dog']) v[s] = strokeRun(s, 4);
  assert.ok(v.back > v.free, `仰泳应比自由泳快：back=${v.back.toFixed(0)} free=${v.free.toFixed(0)}`);
  assert.ok(v.dog < v.free, `狗刨应比自由泳慢：dog=${v.dog.toFixed(0)} free=${v.free.toFixed(0)}`);
  assert.ok(v.back / v.dog > 1.1, `最快/最慢差得不够多：${(v.back / v.dog).toFixed(2)}×`);
});

function strokeSprayMean(stroke) {
  const g = makeGame(0, false);
  g.settings = { stroke };
  const p = g.world.player;
  const tail = [];
  const steps = Math.round(4 / DT);
  for (let i = 0; i < steps; i++) {
    if (p.fuel < 30) p.fuel = PHYS.FUEL_MAX;
    updateSim(g, { spray: true }, DT);
    g.events.length = 0;
    if (i >= steps - Math.round(1 / DT)) tail.push(p.vx);
  }
  return tail.reduce((a, b) => a + b, 0) / tail.length;
}

test('泳姿：喷射顶速跟着巡航走（蝶泳最猛、狗刨不反超自由泳）', () => {
  const v = {};
  for (const s of ['free', 'breast', 'fly', 'back', 'dog']) v[s] = strokeSprayMean(s);
  // 只卡排序：喷射顶速必须沿用巡航的让分（狗刨/蛙泳慢于自由泳，蝶泳最猛）。
  // 不卡具体倍数——顶速公式以后改参数很正常，但差异不能又被抹平。
  const rows = ['free', 'breast', 'fly', 'back', 'dog'].map((k) => k + '=' + v[k].toFixed(0)).join(' ');
  if (!(v.fly > v.free)) throw new Error(`蝶泳喷射要最快：${rows}`);
  if (!(v.free > v.dog)) throw new Error(`狗刨喷射不应追平自由泳：${rows}`);
  if (!(v.free > v.breast)) throw new Error(`蛙泳喷射不应反超自由泳：${rows}`);
});

test('泳姿：横移/升降速度同样分档（蛙泳转向最灵、蝶泳最钝）', () => {
  const lat = {}, vert = {};
  for (const s of ['free', 'breast', 'fly', 'back', 'dog']) {
    lat[s] = strokePeak(s, { axisX: 1 }, 3).vz;
    vert[s] = strokePeak(s, { axisY: -1 }, 3).vy;
  }
  assert.ok(lat.breast > lat.free && lat.free > lat.fly,
    `横移排序要 蛙泳>自由泳>蝶泳：${Object.entries(lat).map(([k, x]) => `${k}=${x.toFixed(0)}`).join(' ')}`);
  assert.ok(vert.breast > vert.free && vert.free > vert.fly,
    `升降排序要 蛙泳>自由泳>蝶泳：${Object.entries(vert).map(([k, x]) => `${k}=${x.toFixed(0)}`).join(' ')}`);
});

console.log(`\n${passed} 个用例通过${process.exitCode ? '（有失败）' : ''}`);
