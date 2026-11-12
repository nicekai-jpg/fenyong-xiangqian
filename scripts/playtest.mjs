// 自动试玩脚本（Lead 用）：用一只「会躲会吃会喷」的 bot 把三关各跑一遍，
// 检查赛道是否可通关、用时/分数/评级是否合理、Boss 战是否可打。
// 用法：node scripts/playtest.mjs
import { createWorld, updateSim } from '../src/sim.js';
import { LEVELS } from '../src/levels.js';
import { PHYS } from '../src/config.js';

const DT = 1 / 60;
const MAX_SECONDS = 240;

function makeGame(levelIndex) {
  const level = LEVELS[levelIndex];
  const world = createWorld(level);
  return {
    levelIndex, level, world, player: world.player,
    time: 0, score: 0, progress: 0,
    camTarget: { x: 0, y: 0 }, camera: { x: 0, y: 0, shake: 0, zoom: 1 },
    events: [], stats: { eaten: 0, sprayedLiters: 0, maxCombo: 0, hits: 0, foodsByType: {} },
    flags: { bossIntro: false, bossDown: false },
    result: null, dead: false, muted: true, quality: 'high',
  };
}

/** 会躲障碍、会抢食、会跟 Boss 周旋的 bot（只用于验证，不代表玩家水平） */
function botInput(game) {
  const { world: w } = game;
  const p = w.player;
  const boss = w.boss && w.boss.active && !w.boss.dead ? w.boss : null;

  let ax = 1;
  let ay = 0;
  let spray = false;

  // 1) 找前方食物
  let food = null, foodD = Infinity;
  for (const f of w.foods) {
    const dx = f.x - p.x;
    if (dx < 40 || dx > 780) continue;
    const d = dx + Math.abs(f.y - p.y) * 1.4;
    if (d < foodD) { foodD = d; food = f; }
  }
  if (food) ay = Math.max(-1, Math.min(1, (food.y - p.y) / 80));

  // 2) 躲障碍（礁石/垃圾/净化网/电鳗/冲水弹），优先躲近的
  let danger = null, dangerD = Infinity;
  for (const h of w.hazards) {
    const dx = h.x - p.x;
    if (dx < -20 || dx > 420) continue;
    if (Math.abs(h.y - p.y) > p.r + h.r + 70) continue;
    const d = dx + Math.abs(h.y - p.y);
    if (d < dangerD) { dangerD = d; danger = h; }
  }
  if (danger) {
    ay = danger.y > p.y ? -1 : 1;
    if (danger.x - p.x < 240) ax = 0.4;
  }

  // 3) Boss 战
  if (boss) {
    const mouth = boss.mouth;
    const dx = mouth.x - p.x;
    const dy = mouth.y - p.y;
    const wantDist = 300;
    if (boss.phase === 'suck') {
      // 顶着吸力往回游，同时上下错开嘴巴
      ax = -1;
      ay = dy >= 0 ? 0.6 : -0.6;
    } else {
      // 和嘴巴保持水平距离 260~380、上下错开
      ax = dx > wantDist + 60 ? 0.8 : dx < wantDist - 60 ? -0.8 : 0;
      ay = Math.abs(dy) < 120 ? (dy > 0 ? -1 : 1) : Math.max(-1, Math.min(1, (dy > 0 ? -1 : 1) * 0.6));
      // 对得比较正且有粪能就喷
      if (Math.abs(dy) < 170 && dx > 120 && dx < 500 && p.fuel > 25) {
        ax = Math.max(ax, 0.2);
        spray = true;
      }
      // 没粪能先吃 Boss 掉的食物
      if (p.fuel < 25 && food) {
        ax = food.x > p.x ? 0.7 : -0.7;
        ay = Math.max(-1, Math.min(1, (food.y - p.y) / 80));
      }
    }
  }

  // 4) 让出生点的墙别卡住
  if (p.x < 260) ax = 1;
  spray = spray || (p.fuel > 55 && !danger && !boss);

  return { axisX: ax, axisY: ay, spray };
}

const out = [];
for (let li = 0; li < LEVELS.length; li++) {
  const game = makeGame(li);
  const w = game.world;
  let frames = 0;
  const maxFrames = MAX_SECONDS * 60;
  const hpAt = [];
  for (; frames < maxFrames; frames++) {
    if (game.result || game.dead) break;
    const input = botInput(game);
    updateSim(game, input, DT);
    game.events.length = 0;
    if (frames % 600 === 0) hpAt.push(Math.round(w.player.hp));
  }
  const r = game.result;
  out.push({
    level: `第${li + 1}关 ${game.level.name}`,
    ok: !!r,
    time: r ? +r.time.toFixed(1) : null,
    par: game.level.parTime,
    place: r?.place ?? null,
    racers: r?.totalRacers ?? null,
    rating: r?.rating?.key ?? null,
    score: r ? Math.round(r.score) : null,
    eaten: r?.stats.eaten ?? w.player.totalEaten,
    maxCombo: r?.stats.maxCombo ?? game.stats.maxCombo,
    hits: game.stats.hits,
    liters: r ? r.stats.sprayedLiters : null,
    died: game.dead,
    x: Math.round(w.player.x),
    hpTrack: hpAt.join(','),
  });
}

const pad = (s, n) => String(s).padEnd(n, ' ');
console.log(`《粪涌向前》自动试玩报告（bot 水平，仅供平衡参考）\n`);
console.log(pad('关卡', 22), pad('完成', 6), pad('用时', 8), pad('par', 6), pad('名次', 8), pad('评级', 6), pad('得分', 9), pad('吃', 5), pad('连击', 5), pad('受击', 5), pad('喷射L', 7));
for (const o of out) {
  console.log(
    pad(o.level, 22), pad(o.ok ? '✓' : `✗${o.died ? '死' : ''}`, 6), pad(o.time ?? '-', 8), pad(o.par, 6),
    pad(o.place ? `${o.place}/${o.racers}` : '-', 8), pad(o.rating ?? '-', 6), pad(o.score ?? '-', 9),
    pad(o.eaten, 5), pad(o.maxCombo, 5), pad(o.hits, 5), pad(o.liters ?? '-', 7),
    o.ok ? '' : ` （卡在 x=${o.x}, hp轨迹 ${o.hpTrack}）`,
  );
}
const failed = out.filter((o) => !o.ok);
if (failed.length) {
  console.log(`\n⚠ ${failed.length} 关 bot 未能通关：${failed.map((f) => f.level).join('、')}`);
  process.exitCode = 1;
} else {
  console.log('\n✓ 三关均可通关');
}
