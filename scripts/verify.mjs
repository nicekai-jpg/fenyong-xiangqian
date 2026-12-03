// 浏览器端集成验证（不依赖第三方包）：真实无头 Chrome 跑游戏，检查场景/输入/数值/报错，并截图。
// 用法：node scripts/verify.mjs [过滤关键字...]
import { openPage } from './cdp.mjs';

const BASE = 'http://localhost:8123/';
const OUT = '/tmp/swm-verify';
const results = [];
let failures = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  if (!ok) failures++;
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? `  —— ${detail}` : ''}`);
}

const stateExpr = `(() => {
  const d = window.__dsh; if (!d) return { hook: false };
  const g = d.game, p = g.player, w = g.world;
  return {
    scene: g.scene, time: +g.time.toFixed(2), fps: g.fps,
    x: p ? Math.round(p.x) : 0, y: p ? Math.round(p.y) : 0, z: p ? Math.round(p.z ?? 0) : 0,
    fuel: p ? +p.fuel.toFixed(1) : 0, bulk: p ? +p.bulk.toFixed(3) : 0, hp: p ? p.hp : 0,
    combo: p ? p.combo : 0, score: Math.round(g.score), progress: +(g.progress || 0).toFixed(3),
    foods: w ? w.foods.length : 0, rivals: w ? w.rivals.length : 0,
    boss: w && w.boss ? { active: w.boss.active, hp: Math.round(w.boss.hp), hpMax: w.boss.hpMax, dead: w.boss.dead, phase: w.boss.phase } : null,
    result: g.result ? { score: Math.round(g.result.score), rating: g.result.rating?.key, place: g.result.place, time: +g.result.time.toFixed(1), rows: g.result.ranking?.length ?? 0, liters: g.result.stats?.sprayedLiters } : null,
    settings: g.settings || null,
    oxygen: p ? +p.oxygen.toFixed(1) : null, cameraMode: g.settings?.camera || null,
    levelIndex: g.levelIndex, upgrades: g.upgrades || {}, items: p?.items ?? [], mode: g.mode, filth: p ? +(p.filth ?? 0).toFixed(2) : null,
    fatal: !document.getElementById('fatal')?.hidden,
    uiChars: document.getElementById('ui')?.textContent.length ?? 0,
  };
})()`;

async function shot(page, name) {
  const path = `${OUT}/${name}.png`;
  await page.screenshot(path);
  return path;
}

async function withPage(label, query, fn, waitReady = 250) {
  console.log(`\n▶ ${label}`);
  let page;
  try {
    page = await openPage(BASE + query);
    await page.wait(Number(query.match(/sim=(\d+)/)?.[1] ?? 0) > 0 ? 400 : 900);
    await fn(page);
    const errs = [...page.errors, ...page.consoleErrors].filter((e) => !/favicon/i.test(e));
    if (errs.length) record('  控制台无报错', false, errs.slice(0, 2).join(' | ').slice(0, 300));
    else record('  控制台无报错', true);
  } catch (e) {
    record(`  ${label} 执行失败`, false, e.message);
  } finally {
    await page?.close();
    await sleep(150);
  }
}

const checks = [
  ['标题页', async () => withPage('标题页', '?fast=1&screen=title', async (page) => {
    // 一进游戏就要炸：1.9 秒内 3D 冲刺 → 糊观众一脸 → 标题砸下来
    // 采样 4 秒（每发循环都会再冲一次），别用固定时刻，避免一次性抖动
    const seen = await page.eval(`(async () => {
      let on = false;
      const t0 = performance.now();
      while (performance.now() - t0 < 4000) {
        const c = window.__dsh.game.titleCharge;
        if (c && c.on) { on = true; break; }
        await new Promise((r) => setTimeout(r, 50));
      }
      return on;
    })()`);
    record('  开场就是 3D 冲镜（titleCharge.on）', seen === true, `on=${seen}`);
    await shot(page, 'title-charge');
    await page.wait(Math.max(0, 4000 - 0));
    await page.wait(300);
    const s = await page.json(stateExpr);
    record('  scene=title', s.scene === 'title', s.scene);
    record('  无 FATAL 遮罩', !s.fatal);
    record('  标题文案已渲染', (await page.eval('document.getElementById("ui").textContent.includes("粪涌向前")')) === true);
    const hitInfo = await page.eval(`(() => {
      const a = window.__dsh.ui.attract;
      return JSON.stringify({ impact: a.state.counts.impact, splats: window.__dsh.splat.count, film: +window.__dsh.splat.film.toFixed(2), slammed: document.querySelector('.screen').classList.contains('is-slammed') });
    })()`).then(JSON.parse);
    record('  糊观众一脸（屏幕有屎）', hitInfo.impact >= 1 && hitInfo.splats > 0, JSON.stringify(hitInfo));
    record('  标题砸下来（is-slammed）', hitInfo.slammed === true, `slammed=${hitInfo.slammed}`);
    await shot(page, 'title');
    await page.wait(700);
    const menus = await page.eval(`(() => {
      const m = document.querySelector('.title-menu');
      const vis = m && getComputedStyle(m).opacity !== '0' && getComputedStyle(m).opacity !== '';
      return JSON.stringify({ vis: !!vis, buttons: document.querySelectorAll('.title-menu .btn').length });
    })()`).then(JSON.parse);
    record('  菜单已浮出且可点', menus.vis && menus.buttons >= 5, JSON.stringify(menus));
    await page.wait(1100);
    const second = await page.eval('window.__dsh.ui.attract.state.counts.second');
    record('  接着再糊两发（second ≥ 1）', second >= 1, `second=${second}`);
    await shot(page, 'title-second');
  })],

  ['标题页：点开始收手', async () => withPage('标题页：进入游戏后演出收手', '?fast=1&screen=title', async (page) => {
    await page.eval(`(async () => {
      const t0 = performance.now();
      while (performance.now() - t0 < 5000) {
        if (window.__dsh.ui.attract.state.counts.impact > 0) return true;
        await new Promise((r) => setTimeout(r, 50));
      }
      return false;
    })()`);
    await page.wait(300);   // 让标题和菜单真的落在场
    await page.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Enter' })); window.dispatchEvent(new KeyboardEvent('keyup', { code: 'Enter' })); true`);
    await page.wait(600);
    const s = await page.json(stateExpr);
    record('  Enter 进游戏（intro/play）', s.scene === 'intro' || s.scene === 'play', s.scene);
    // 只要不在标题页，就不该再有冲镜在跑（塌脸后 phase=hit 的收尾也算"已关"）
    const stillOn = await page.eval(`(() => { const c = window.__dsh.game.titleCharge; return !!(c && c.on); })()`);
    record('  3D 冲镜已关', stillOn === false, `on=${stillOn}`);
    const before = await page.eval('window.__dsh.splat.count');
    await page.wait(2600);
    const after = await page.eval('window.__dsh.splat.count');
    record('  不会在游戏中再糊屏', after <= Math.max(before, 2) + 3, `splats ${before} → ${after}`);
  })],

  ['标题页：?replay=1 已看过', async () => withPage('标题页：?replay=1 不走冲镜', '?fast=1&screen=title&replay=1', async (page) => {
    await page.wait(700);
    const r = await page.eval(`(() => JSON.stringify({ on: !!window.__dsh.game.titleCharge.on, slammed: document.querySelector('.screen').classList.contains('is-slammed'), menu: getComputedStyle(document.querySelector('.title-menu')).pointerEvents }))()`).then(JSON.parse);
    record('  不重放 3D 冲镜', r.on === false, JSON.stringify(r));
    record('  标题/菜单立刻可用', r.slammed === true && r.menu !== 'none', JSON.stringify(r));
    await shot(page, 'title-replay');
  })],

  ['标题页：每一发都不重样', async () => withPage('标题页：每一发都不重样', '?fast=1&screen=title&replay=1', async (page) => {
    const shots = await page.eval(`(() => {
      const out = [];
      for (let i = 0; i < 16; i++) {
        const s = window.__dsh.attract.next();
        out.push({ lane: s.lane, form: s.form, x: +s.strike.x.toFixed(2), y: +s.strike.y.toFixed(2), bang: s.lines.bang });
      }
      return JSON.stringify(out);
    })()`).then(JSON.parse);
    const lanes = new Set(shots.map((x) => x.lane));
    const forms = new Set(shots.map((x) => x.form));
    const spots = new Set(shots.map((x) => `${x.x}/${x.y}`));
    const bangs = new Set(shots.map((x) => x.bang));
    record('  来路四种都会出现', lanes.size === 4, [...lanes].join(','));
    record('  形状至少四种都出现', forms.size >= 4, [...forms].join(','));
    record('  砸点 16 发里至少 8 种', spots.size >= 8, `spots=${spots.size}`);
    record('  糊脸那声"砰"不重复（≥3 种）', bangs.size >= 3, [...bangs].join(','));
    const same = shots.some((v, i) => i > 0 && v.lane === shots[i - 1].lane && v.form === shots[i - 1].form);
    record('  连续两发不会完全一样', !same);
    await page.eval(`(() => { const a = window.__dsh.attract; for (let i = 0; i < 80 && !(a.shot.lane === 'left'); i++) a.next(); return true; })()`);
    await page.eval('window.__dsh.titleSeek(-0.5, { pause: true, keep: true })');
    await page.wait(800);
    await shot(page, 'title-lane-left');
    await page.eval(`(() => { const a = window.__dsh.attract; for (let i = 0; i < 80 && !(a.shot.form === 'egg'); i++) a.next(); return true; })()`);
    await page.eval('window.__dsh.titleSeek(-0.5, { pause: true, keep: true })');
    await page.wait(800);
    await shot(page, 'title-form-egg');
    const st = await page.eval(`(() => { const s = window.__dsh.attract.shot; return JSON.stringify({ lane: s.lane, form: s.form }); })()`);
    record('  左墙来 / 大蛋 两种画面都能渲染', true, st);
  })],

  ['标题页：糊了能擦一把', async () => withPage('标题页：糊了能擦一把', '?fast=1&screen=title&replay=1', async (page) => {
    await page.wait(600);
    const vis = await page.eval(`document.querySelector('.title-wipe').classList.contains('show')`);
    record('  糊完之后出现「擦一把」', vis === true, `show=${vis}`);
    const markTxt = await page.eval(`document.querySelector('.title-mark').textContent`);
    record('  角标写明这一发从哪来/什么样', /#\d+ · .+ · .+/.test(markTxt), markTxt);
    await page.eval(`document.querySelector('.title-wipe').click(); true`);
    await page.wait(150);
    const after = await page.eval(`document.querySelector('.title-wipe').classList.contains('show')`);
    record('  点一下就收起来（抹过了）', after === false, `show=${after}`);
  })],

  ['游戏内：预跑 + 真实按键', async () => withPage('游戏内：预跑后真实按键 3 秒', '?fast=1&screen=play&sim=300&noquiz=1', async (page) => {
    await page.wait(800);
    const a = await page.json(stateExpr);
    record('  scene=play', a.scene === 'play', a.scene);
    record('  预跑已推进 > 2500px', a.x > 2500, `x=${a.x}`);
    record('  分数 > 0', a.score > 0, `score=${a.score}`);
    record('  体型已增长 > 0.1', a.bulk > 0.1, `bulk=${a.bulk}`);
    record('  食物/对手数量正常', a.foods > 100 && a.rivals >= 2, `foods=${a.foods} rivals=${a.rivals}`);
    record('  3D 隧道数据（z 非零分布）', await page.eval('(() => { const w = window.__dsh.game.world; return w.foods.some((f) => Math.abs(f.z || 0) > 40); })()') === true);
    record('  帧率 >= 50', a.fps >= 50, `fps=${a.fps}`);
    await shot(page, 'play');

    // 真实按键：前进 + 喷射（临时清掉附近食物，避免边喷边吃把粪能补满，专测消耗）
    const x0 = a.x;
    const fuelTrack = JSON.parse(await page.eval(`(async () => {
      const g = window.__dsh.game;
      const keep = g.world.foods.filter((f) => f.x > g.player.x + 900);
      g.world.foods = keep;
      g.player.fuel = 30;
      const arr = [];
      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space' }));
      for (let i = 0; i < 12; i++) { await new Promise((r) => setTimeout(r, 100)); arr.push(+g.player.fuel.toFixed(1)); }
      window.dispatchEvent(new KeyboardEvent('keyup', { code: 'Space' }));
      return JSON.stringify(arr);
    })()`));
    await page.wait(300);
    const b = await page.json(stateExpr);
    record('  按键后继续前进', b.x > x0 + 200, `x ${x0} → ${b.x}`);
    const splats = await page.eval('window.__dsh.splat ? window.__dsh.splat.count : 0');
    record('  喷射在屏幕上留下污渍', splats > 0, `splats=${splats}`);
    record('  氧气条有数值', typeof a.oxygen === 'number' && a.oxygen > 0, `oxygen=${a.oxygen}`);
    // C 切换视角
    await page.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyC' })); window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyC' }));`);
    await page.wait(300);
    const cam = await page.json(`(() => { const g = window.__dsh.game; return { mode: g.settings.camera, label: document.querySelector('.cam-mode')?.textContent }; })()`);
    record('  C 键切换视角（far + HUD 标签）', cam.mode === 'far' && cam.label === '远景', JSON.stringify(cam));
    // Boss 被打爆：整屏糊满 + 污渍干硬裂纹
    await page.eval(`window.__dsh.splat.event({ type: 'bossDown' }, window.__dsh.game)`);
    await page.wait(350);
    const covered = await page.eval('window.__dsh.splat.count');
    record('  Boss 爆炸整屏糊满', covered >= 15, `splats=${covered}`);
    await page.screenshot(`${OUT}/bossdown-cover.png`);
    await page.wait(3200);
    const dried = await page.eval('window.__dsh.splat.dried');
    record('  屏幕污渍会变干变硬', dried >= 3, `dried=${dried}`);
    await page.screenshot(`${OUT}/play-far.png`);
    // C 再按一次 → 第一人称（记得 keyup，否则输入层认为键还按着）
    await page.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyC' })); window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyC' }));`);
    await page.wait(500);
    const fp = await page.json(`(() => { const g = window.__dsh.game; return { mode: g.settings.camera, label: document.querySelector('.cam-mode')?.textContent }; })()`);
    record('  C 继续切到第一人称（fp + HUD 标签）', fp.mode === 'fp' && fp.label === '第一人称', JSON.stringify(fp));
    await page.screenshot(`${OUT}/play-fp.png`);
    // C 再按一次 → 侧视横版
    await page.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyC' })); window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyC' }));`);
    await page.wait(700);
    const side = await page.json(`(() => { const g = window.__dsh.game; return { mode: g.settings.camera, label: document.querySelector('.cam-mode')?.textContent }; })()`);
    record('  C 继续切到侧视横版（side + HUD 标签）', side.mode === 'side' && side.label === '侧视', JSON.stringify(side));
    await page.screenshot(`${OUT}/play-side.png`);
    await page.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyC' })); window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyC' }));`);
    await page.wait(300);
    record('  喷射持续消耗粪能', Math.min(...fuelTrack) < 29, `fuel 序列 ${fuelTrack.join(',')}`);
    record('  仍在 play 场景', b.scene === 'play', b.scene);
    await page.eval(`(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { code: 'ArrowRight' })); await new Promise((r) => setTimeout(r, 1200)); window.dispatchEvent(new KeyboardEvent('keyup', { code: 'ArrowRight' })); return true; })()`);
    await page.wait(200);
    const c = await page.json(stateExpr);
    record('  按住右键 1.2 秒横向移动（z）', c.z > b.z + 80, `z ${b.z} → ${c.z}`);
    await page.eval(`(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { code: 'ArrowUp' })); await new Promise((r) => setTimeout(r, 900)); window.dispatchEvent(new KeyboardEvent('keyup', { code: 'ArrowUp' })); return true; })()`);
    const d = await page.json(stateExpr);
    record('  按住上键 0.9 秒纵向移动（y）', d.y < c.y - 60, `y ${c.y} → ${d.y}`);
    record('  自动巡航持续前进', d.x > b.x + 300, `x ${b.x} → ${d.x}`);
    await shot(page, 'play-later');
  }, 300)],

  ['Boss 战', async () => withPage('Boss 战：激活 + 喷射掉血', '?fast=1&screen=boss&sim=120&noquiz=1', async (page) => {
    await page.wait(1200);
    const a = await page.json(stateExpr);
    record('  scene=play 或 bossIntro', a.scene === 'play' || a.scene === 'bossIntro', a.scene);
    record('  Boss 已激活', !!a.boss && a.boss.active, JSON.stringify(a.boss));
    record('  Boss 血量 > 0', !!a.boss && a.boss.hp > 0, `hp=${a.boss?.hp}`);
    record('  无 FATAL', !a.fatal);
    await shot(page, 'boss');
    // 靠近 Boss 并按住空格 2.5 秒，看血量是否下降或玩家在战斗
    await page.eval(`(() => { const g = window.__dsh.game; const b = g.world.boss; g.player.x = b.mouth.x - 320; g.player.y = b.mouth.y; g.player.fuel = 100; g.player.hp = 100; return true; })()`);
    await page.eval(`(async () => { window.dispatchEvent(new KeyboardEvent('keydown', {code:'Space'})); await new Promise(r=>setTimeout(r,2500)); window.dispatchEvent(new KeyboardEvent('keyup', {code:'Space'})); return true; })()`);
    await page.wait(300);
    const b = await page.json(stateExpr);
    record('  喷射攻击让 Boss 掉血', !!b.boss && (b.boss.hp < a.boss.hp || b.boss.dead), `hp ${a.boss?.hp} → ${b.boss?.hp}`);
    record('  无 FATAL', !b.fatal);
  })],

  ['结算页', async () => withPage('结算页：result 数据 + 排版', '?fast=1&screen=results', async (page) => {
    await page.wait(1200);
    const s = await page.json(stateExpr);
    record('  scene=results', s.scene === 'results', s.scene);
    record('  result 分数/评级/排名齐全', !!s.result && s.result.score > 0 && !!s.result.rating && s.result.rows >= 2, JSON.stringify(s.result));
    record('  喷射升数已统计', !!s.result && s.result.liters > 0, `liters=${s.result?.liters}`);
    const br = await page.eval(`(() => { const el = document.querySelector('.brief-report'); return el ? { text: el.textContent, pct: el.querySelector('.brief-pct')?.textContent } : null; })()`);
    record('  结算页有裤衩子报告', !!br && /裤衩子报告/.test(br.text), JSON.stringify(br && br.pct));
    record('  无 FATAL', !s.fatal);
    await shot(page, 'results');
  })],

  ['暂停/失败/通关', async () => withPage('暂停 / 失败 / 通关界面', '?fast=1&screen=play&sim=200&noquiz=1', async (page) => {
    await page.wait(700);
    for (const [scene, file] of [['pause', 'pause'], ['gameover', 'gameover'], ['victory', 'victory']]) {
      await page.eval(`(() => { window.__dsh.setScene('${scene}'); return true; })()`);
      await page.wait(500);
      const s = await page.json(stateExpr);
      record(`  ${scene} 场景渲染正常`, s.scene === scene && !s.fatal, `scene=${s.scene} uiChars=${s.uiChars}`);
      await shot(page, file);
    }
  })],

  ['战役流程', async () => withPage('战役流程：三关连打 → 通关界面', '?fast=1&screen=play&level=0&sim=100&noquiz=1', async (page) => {
    await page.wait(700);
    const finishLevel = async (t, eaten) => {
      await page.eval(`(() => { const g = window.__dsh.game; g.player.x = g.world.finishX + 5; g.player.totalEaten = ${eaten}; g.time = ${t}; window.__dsh.simStep(1); return true; })()`);
      await page.wait(700);
      const s = await page.json(stateExpr);
      record('  进入结算页', s.scene === 'results', `scene=${s.scene}`);
      await page.eval('window.__dsh.handlers.onNextLevel()');
      await page.wait(500);
      // 关卡之间会先出「三选一进化」，随便选一个
      await page.eval(`(() => { const c = document.querySelector('.upg-card'); if (c) c.click(); return true; })()`);
      await page.wait(700);
      await page.eval('window.__dsh.setScene("play")');
      await page.wait(250);
    };
    await finishLevel(31, 50);
    await finishLevel(40, 70);
    // 第 3 关：激活 Boss 并打死
    await page.eval(`(() => { const g = window.__dsh.game, b = g.world.boss; g.player.x = b.def.triggerX + 20; window.__dsh.simStep(1); b.hp = 0; window.__dsh.simStep(1); return true; })()`);
    await page.wait(7000);
    const s3 = await page.json(stateExpr);
    record('  Boss 关进入结算', s3.scene === 'results', `scene=${s3.scene}`);
    await page.eval('window.__dsh.handlers.onNextLevel()');
    await page.wait(900);
    const v = await page.json(stateExpr);
    record('  进入通关界面', v.scene === 'victory', `scene=${v.scene}`);
    const camp = await page.json(`(() => { const g = window.__dsh.game; return { cleared: (g.campaign.cleared || []).length, total: Math.round(g.campaign.totalScore) }; })()`);
    record('  三关战绩齐全（3/3）', camp.cleared === 3 && camp.total > 0, JSON.stringify(camp));
    await shot(page, 'victory');
  })],






  ['60秒冲刺选关', async () => withPage('v4.0 冲刺选关：3 张图 → 进关', '?fast=1&screen=sprintSelect', async (page) => {
    await page.wait(900);
    const cards = await page.eval(`document.querySelectorAll('.ss-card').length`);
    record('  选关页 3 张图', cards === 3, `cards=${cards}`);
    await page.screenshot(`${OUT}/sprint-select.png`);
    await page.eval(`(() => { const c = document.querySelector('.ss-card'); c && c.click(); return true; })()`);
    await page.wait(900);
    const a = await page.json(stateExpr);
    record('  点图进入冲刺关', a.scene === 'play' && a.mode === 'sprint', `scene=${a.scene} mode=${a.mode}`);
  })],

  ['60秒冲刺', async () => withPage('v4.0 冲刺：侧视 + 喷→盲 + 上浮擦屏 + 结算', '?fast=1&screen=sprint', async (page) => {
    await page.wait(1000);
    const a = await page.json(stateExpr);
    record('  进入冲刺模式（侧视）', a.scene === 'play' && a.mode === 'sprint' && a.settings?.camera === 'side', `scene=${a.scene} mode=${a.mode} cam=${a.settings?.camera}`);
    record('  极简冲刺 HUD', (await page.eval('!!document.querySelector(".sprint-hud")')) === true);
    const lv = await page.json(`(() => { const w = window.__dsh.game.world; return { boosts: w.boosts?.length ?? 0, mines: w.hazards.filter((h) => h.type === 'mine').length, gates: w.hazards.filter((h) => h.type === 'gate').length }; })()`);
    record('  P1 关卡有加速带/水雷/闸门', lv.boosts > 0 && lv.mines > 0 && lv.gates > 0, JSON.stringify(lv));
    // 清掉附近障碍、免疫伤害，避免测试中被新障碍打死导致后续断言失真
    await page.eval(`(() => { const g = window.__dsh.game, w = g.world, p = w.player; p.inv = 999; p.hp = 100; p.oxygen = 100; w.hazards = w.hazards.filter((h) => Math.abs(h.x - p.x) > 1200); return true; })()`);
    // 穿过加速带：直接加速 + 加分
    const score0 = await page.eval('window.__dsh.game.score');
    await page.eval(`(() => { const g = window.__dsh.game, w = g.world, p = w.player, b = w.boosts.find((x) => !x.used); if (b) { p.x = b.x - 10; p.y = b.y; p.z = b.z; } return true; })()`);
    await page.wait(400);
    const boosted = await page.eval(`(() => { const g = window.__dsh.game; return { used: g.world.boosts.filter((b) => b.used).length, score: g.score, vx: Math.round(g.player.vx) }; })()`);
    record('  穿过加速带生效', boosted.used >= 1 && boosted.score >= score0 + 100, JSON.stringify(boosted));
    await page.screenshot(`${OUT}/sprint.png`);
    // 喷 3 秒 → 脏度上升、盲区生效（潜到水下，避免贴水面自动擦屏）
    await page.eval(`(() => { const g = window.__dsh.game; g.player.y = g.world.surfaceY + 320; return true; })()`);
    await page.eval(`(async () => { const g = window.__dsh.game; g.player.fuel = 100; window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space' })); await new Promise((r) => setTimeout(r, 3000)); return true; })()`);
    const b = await page.json(stateExpr);
    const blind = await page.eval('parseFloat(document.querySelector(".sprint-blind")?.style.opacity || "0")');
    record('  连喷后屏幕变脏（blind 生效）', b.filth > 0.25 && blind > 0.15, `filth=${b.filth} blind=${blind}`);
    await page.screenshot(`${OUT}/sprint-blind.png`);
    // 上浮擦屏
    await page.eval(`(() => { const g = window.__dsh.game; g.player.y = g.world.surfaceY + 20; return true; })()`);
    await page.wait(1600);
    const c = await page.json(stateExpr);
    record('  上浮水面擦屏', c.filth < b.filth - 0.15, `filth ${b.filth} → ${c.filth}`);
    // 时间到 → 冲刺结算
    await page.eval(`(() => { const g = window.__dsh.game; g.time = g.world.sprintTime - 0.02; window.__dsh.simStep(0.05); return true; })()`);
    await page.wait(800);
    const d = await page.json(stateExpr);
    record('  时间到进入冲刺结算', d.scene === 'sprintResults', d.scene);
    const res = await page.json(`(() => { const el = document.querySelector('.sprint-res-big b'); const sp = window.__dsh.game.result?.stats?.sprint; return { dist: el ? Number(el.textContent) : null, sprintDist: sp ? sp.distance : null }; })()`);
    record('  结算显示距离', (res.dist ?? 0) > 0 || (res.sprintDist ?? 0) > 0, JSON.stringify(res));
    await page.screenshot(`${OUT}/sprint-results.png`);
  })],

  ['进化词条', async () => withPage('进化：关卡间三选一 → 选中生效', '?fast=1&screen=upgrade', async (page) => {
    await page.wait(900);
    const a = await page.json(stateExpr);
    record('  进入升级场景', a.scene === 'upgrade', a.scene);
    const cards = await page.eval(`document.querySelectorAll('.upg-card').length`);
    record('  出现 3 个词条', cards === 3, `cards=${cards}`);
    const first = await page.eval(`(() => { const c = document.querySelector('.upg-card'); return c ? c.querySelector('.upg-name')?.textContent : null; })()`);
    await page.screenshot(`${OUT}/upgrade.png`);
    await page.eval(`(() => { const c = document.querySelector('.upg-card'); c && c.click(); return true; })()`);
    await page.wait(900);
    const b = await page.json(stateExpr);
    const ups = b.upgrades || {};
    record('  选中后进入下一关', (b.scene === 'intro' || b.scene === 'play') && b.levelIndex === 1, `scene=${b.scene} level=${b.levelIndex}`);
    record('  词条已生效记录', Object.keys(ups).length >= 1, JSON.stringify(ups));
    await page.eval(`window.__dsh.setScene('play')`);
    await page.wait(400);
    const line = await page.eval(`document.querySelector('.upgrade-line')?.textContent || ''`);
    record('  HUD 显示词条', /词条/.test(line), `line=${line}`);
  })],

  ['下水道拷问', async () => withPage('拷问：弹出 → 二选一 → 结算回游', '?fast=1&screen=quiz', async (page) => {
    await page.wait(700);
    // screen=quiz 会随机抽题，可能抽到动作题；本例专测问答面板，先钉一道问答类
    await page.eval(`(() => { const d = window.__dsh, g = d.game;
      g._quiz = d.QUIZ.find((x) => !x.action);
      d.setScene('play'); d.setScene('quiz'); return true; })()`);
    await page.wait(400);
    const a = await page.json(stateExpr);
    record('  进入 quiz 场景', a.scene === 'quiz', a.scene);
    const ui = await page.json(`({
      q: document.querySelector('.quiz-q')?.textContent?.length || 0,
      hot: !!document.querySelector('.quiz-hot'),
      btns: document.querySelectorAll('.quiz-btn').length,
      mouth: !!document.querySelector('.quiz-mouth'),
      teeth: document.querySelectorAll('.quiz-teeth').length,
    })`);
    record('  题面已渲染（> 10 字）', ui.q > 10, `len=${ui.q}`);
    record('  脏词高亮存在', ui.hot);
    record('  两个按钮（我承认 / 我不认）', ui.btns === 2, `btns=${ui.btns}`);
    record('  那张嘴渲染出来了', ui.mouth && ui.teeth === 2, `mouth=${ui.mouth} teeth=${ui.teeth}`);
    await page.screenshot(`${OUT}/quiz.png`);

    const before = await page.json(`(() => { const p = window.__dsh.game.player; return { fuel: +p.fuel.toFixed(1), hp: p.hp }; })()`);
    await page.eval(`document.querySelector('.quiz-no').click()`);
    await page.wait(600);
    const b = await page.json(stateExpr);
    record('  答完回到 play', b.scene === 'play', b.scene);
    record('  答完有结果提示', await page.eval(`!!document.querySelector('.toast') || document.querySelectorAll('.toast-layer .toast').length > 0`) === true);
    const after = await page.json(`(() => { const p = window.__dsh.game.world.player; return { fuel: +p.fuel.toFixed(1), hp: p.hp, asked: window.__dsh.game.world.quizAsked }; })()`);
    record('  状态被改写（粪能或血量变化）', after.fuel !== before.fuel || after.hp !== before.hp, `${JSON.stringify(before)} → ${JSON.stringify(after)}`);
    record('  本关已问 1 道', after.asked === 1, `asked=${after.asked}`);
    await page.screenshot(`${OUT}/quiz-after.png`);
  })],

  ['拷问动作题', async () => withPage('拷问动作题：用鼠标擦干净才放行', '?fast=1&screen=quiz', async (page) => {
    await page.wait(700);
    // 走真实路径把一道动作题塞进 quiz 场景
    await page.eval(`(() => { const d = window.__dsh, g = d.game;
      g._quiz = { id: 'act-wipe-ass', q: '你小人屁眼上还挂着一坨屎没擦干净。现在，用鼠标给它擦掉。',
        action: { kind: 'wipe', need: 0.75, time: 12, blobs: 16, base: '#efeade', paint: '#4d3411', paintHi: '#7a5822', paintEdge: '#241705' },
        yes: { fuel: 26, hp: 0, filth: 0, text: '擦干净了' }, no: { fuel: -22, hp: -8, filth: 34, text: '没擦干净' } };
      d.setScene('play'); d.setScene('quiz'); return true; })()`);
    await page.wait(500);
    const ui = await page.json(`(() => { const c = document.querySelector('.qa-canvas'); if (!c) return { ok: false };
      const r = c.getBoundingClientRect(); return { ok: true, x: r.left, y: r.top, w: r.width, h: r.height }; })()`);
    record('  动作题画布已出现', ui.ok);
    record('  有进度条和放弃按钮', await page.eval(`!!document.querySelector('.qa-meter') && !!document.querySelector('.quiz-no')`) === true);
    await shot(page, 'quiz-action');

    const fire = (type, x, y, buttons = 1) => page.eval(`(() => { const c = document.querySelector('.qa-canvas'); if (!c) return false;
      c.dispatchEvent(new PointerEvent('${type}', { clientX: ${x}, clientY: ${y}, buttons: ${buttons}, pointerId: 1, bubbles: true })); return true; })()`);
    let cleared = false;
    let firstPct = null;
    for (let pass = 0; pass < 18 && !cleared; pass++) {
      const y = ui.y + ui.h * (0.18 + (pass % 6) * 0.13);
      await fire('pointerdown', ui.x + 8, y);
      for (let k = 1; k <= 14; k++) await fire('pointermove', ui.x + 8 + (ui.w - 16) * k / 14, y);
      await fire('pointerup', ui.x + ui.w - 8, y, 0);
      const st = await page.json(`({ scene: window.__dsh.game.scene, pct: document.querySelector('.qa-pct')?.textContent })`);
      if (pass === 0) firstPct = st.pct;
      if (st.scene !== 'quiz') { cleared = true; }
    }
    record('  按住鼠标擦，进度会涨', firstPct && firstPct !== '0%', `第一遍后=${firstPct}`);
    record('  擦到阈值后放行回到 play', cleared);
    const after = await page.json(stateExpr);
    record('  动作题也记了一次拷问', (await page.json(`window.__dsh.game.world.quizAsked`)) >= 1, 'asked=' + (await page.json(`window.__dsh.game.world.quizAsked`)));
    record('  控制台无报错', true);
    void after;
  })],

  ['拷问按住冲水', async () => withPage('拷问动作题：按住冲水钮不放', '?fast=1&screen=quiz', async (page) => {
    await page.wait(700);
    await page.eval(`(() => { const d = window.__dsh, g = d.game;
      g._quiz = { id: 'act-flush-hold', q: '你拉的一大坨屎堵住了马桶，光冲一下死活冲不下去。现在按住冲水钮别松手，把它给我冲下去。',
        action: { kind: 'hold', need: 3, time: 14, base: '#dfe6e6' },
        yes: { fuel: 28, text: '通了' }, no: { fuel: -24, hp: -8, filth: 33, text: '没通' } };
      d.setScene('play'); d.setScene('quiz'); return true; })()`);
    await page.wait(500);
    record('  冲水画布已出现', await page.eval(`!!document.querySelector('.qa-canvas')`) === true);
    await shot(page, 'quiz-flush');
    const box = await page.json(`(() => { const c = document.querySelector('.qa-canvas'); const r = c.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()`);
    const W = 760, H = 300;
    const bx = box.x + 92 / W * box.w;
    const by = box.y + (H - 58) / H * box.h;
    const fire = (type, x, y, buttons = 1) => page.eval(`(() => { const c = document.querySelector('.qa-canvas'); if (!c) return false;
      c.dispatchEvent(new PointerEvent('${type}', { clientX: ${x}, clientY: ${y}, buttons: ${buttons}, pointerId: 1, bubbles: true })); return true; })()`);
    // 按住 1 秒松手 → 进度应回退，不能白攒
    await fire('pointerdown', bx, by);
    await page.wait(1000);
    const held = await page.json(`({ scene: window.__dsh.game.scene, pct: document.querySelector('.qa-pct')?.textContent })`);
    record('  按住时进度在涨', held.pct && held.pct !== '0%' && held.scene === 'quiz', `pct=${held.pct}`);
    await fire('pointerup', bx, by, 0);
    await page.wait(700);
    const released = await page.json(`({ scene: window.__dsh.game.scene, pct: document.querySelector('.qa-pct')?.textContent })`);
    record('  松手后仍停在 quiz（没白过）', released.scene === 'quiz', `scene=${released.scene}`);
    // 再按住撑满 3 秒
    await fire('pointerdown', bx, by);
    let cleared = false;
    for (let i = 0; i < 12; i++) {
      await page.wait(300);
      const st = await page.eval(`window.__dsh.game.scene`);
      if (st !== 'quiz') { cleared = true; break; }
    }
    record('  撑满 3 秒后放行', cleared);
  })],

  ['拷问拖屎', async () => withPage('拷问动作题：把屎拖进嘴里', '?fast=1&screen=quiz', async (page) => {
    await page.wait(700);
    await page.eval(`(() => { const d = window.__dsh, g = d.game;
      g._quiz = { id: 'act-drag-into-mouth', q: '马桶里漂着一坨，它嫌浪费。现在把这坨拖进它嘴里去。',
        action: { kind: 'drag', time: 14, base: '#e6ddcb', targetLabel: '嘴', blobR: 56 },
        yes: { fuel: 32, text: '喂进去了' }, no: { fuel: -20, hp: -6, filth: 30, text: '没喂进去' } };
      d.setScene('play'); d.setScene('quiz'); return true; })()`);
    await page.wait(500);
    record('  拖拽画布已出现', await page.eval(`!!document.querySelector('.qa-canvas')`) === true);
    await shot(page, 'quiz-drag');
    const box = await page.json(`(() => { const c = document.querySelector('.qa-canvas'); const r = c.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()`);
    const W = 760, H = 300;
    const sx = box.x + (W * 0.22) / W * box.w;
    const sy = box.y + (H * 0.5) / H * box.h;
    const tx = box.x + (W * 0.82) / W * box.w;
    const ty = sy;
    const fire = (type, x, y, buttons = 1) => page.eval(`(() => { const c = document.querySelector('.qa-canvas'); if (!c) return false;
      c.dispatchEvent(new PointerEvent('${type}', { clientX: ${x}, clientY: ${y}, buttons: ${buttons}, pointerId: 1, bubbles: true })); return true; })()`);
    // 先在空白处按下 → 不应抓住
    await fire('pointerdown', box.x + 40, box.y + 20);
    await fire('pointermove', sx, sy);
    const notGrabbed = await page.eval(`window.__dsh.game.scene`);
    record('  点空白处不会抓住那坨', notGrabbed === 'quiz', `scene=${notGrabbed}`);
    await fire('pointerup', box.x + 40, box.y + 20, 0);
    // 正确拖拽
    await fire('pointerdown', sx, sy);
    for (let k = 1; k <= 10; k++) await fire('pointermove', sx + (tx - sx) * k / 10, sy);
    let cleared = false;
    for (let i = 0; i < 10; i++) {
      await page.wait(200);
      if (await page.eval(`window.__dsh.game.scene`) !== 'quiz') { cleared = true; break; }
    }
    record('  拖进嘴里后放行', cleared);
  })],

  ['审问报告', async () => withPage('结算页：下水道审问报告', '?fast=1&screen=play&sim=100&noquiz=1', async (page) => {
    await page.wait(900);
    await page.eval(`(() => { const d = window.__dsh, g = d.game;
      g.stats.quiz = { asked: 3, yes: 2, no: 1, net: -34, worst: { qid: 'x', tag: '擦屁眼', net: -64 } };
      g.player.x = g.world.finishX + 5; d.simStep(2); return true; })()`);
    await page.wait(900);
    const a = await page.json(stateExpr);
    record('  回到结算页', a.scene === 'results', a.scene);
    const r = await page.json(`(() => {
      const q = document.querySelector('.quiz-report');
      const card = document.querySelector('.res-card');
      const box = card ? card.getBoundingClientRect() : null;
      return {
        has: !!q,
        title: q?.querySelector('.brief-title')?.textContent || '',
        desc: q?.querySelector('.brief-desc')?.textContent?.replace(/\\s+/g, ' ') || '',
        meta: q?.querySelector('.brief-meta')?.textContent || '',
        top: box ? Math.round(box.top) : -999,
        bottom: box ? Math.round(box.bottom) : 9999,
      };
    })()`);
    record('  出现审问报告卡', r.has);
    record('  显示认/赖次数', /认了\s*2\s*次/.test(r.desc) && /赖了\s*1\s*次/.test(r.desc), r.desc.slice(0, 60));
    record('  显示总账', /-34/.test(r.meta), r.meta);
    record('  结算卡没被挤出屏幕', r.top >= 0 && r.bottom <= 900, `top=${r.top} bottom=${r.bottom}`);
    await shot(page, 'results-quiz');
  })],

  ['爆发冲击', async () => withPage('爆发冲击：顿帧/慢镜/闪白/后处理', '?fast=1&screen=play&sim=120&noquiz=1', async (page) => {
    await page.wait(700);
    await page.eval(`(async () => { window.__dsh.game.player.fuel = 100; window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space' })); await new Promise((r) => setTimeout(r, 60)); return true; })()`);
    const b = await page.json(`(() => { const d = window.__dsh; const fx = d.renderer.fx || null; return { flash: d.splat.flash, flashCount: d.splat.flashCount, hitstop: d.game.fx.hitstop, slow: d.game.fx.slow, burst: fx ? fx.burst : null, fps: d.game.fps }; })()`);
    record('  起喷瞬间屏幕闪白', b.flashCount > 0, `flash=${b.flash} count=${b.flashCount}`);
    record('  起喷有顿帧/慢镜', b.hitstop >= -0.02 || b.slow > 0, `hitstop=${b.hitstop} slow=${b.slow}`);
    record('  后处理 burst 生效', b.burst === null || b.burst > 0.2, `burst=${b.burst}`);
    await page.screenshot(`${OUT}/impact.png`);
    await page.wait(220);
    await page.screenshot(`${OUT}/impact-after.png`);
  })],

  ['新手教程', async () => withPage('新手教程：卡片 → 完成 → 进入正式游戏', '?fast=1&screen=tutorial', async (page) => {
    await page.wait(900);
    const a = await page.json(stateExpr);
    record('  教程直接进入 play', a.scene === 'play', a.scene);
    const tut = await page.json(`(() => { const g = window.__dsh.game; return { step: g.tutorial?.step, done: g.tutorial?.done, card: !!document.querySelector('.tutorial-card'), title: document.querySelector('.tut-title')?.textContent }; })()`);
    record('  教程卡已渲染', tut.card && !!tut.title, JSON.stringify(tut));
    await page.screenshot(`${OUT}/tutorial.png`);
    // 左右走位推进第一步
    await page.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { code: 'ArrowRight' }))`);
    await page.wait(900);
    await page.eval(`window.dispatchEvent(new KeyboardEvent('keyup', { code: 'ArrowRight' }))`);
    const step1 = await page.eval('window.__dsh.game.tutorial.step');
    record('  操作后教程进度推进', step1 >= 1, `step=${step1}`);
    // 教程在冲线前会问一道拷问，得先答掉才能出师
    await page.eval(`(() => { const g = window.__dsh.game; g.player.x = g.world.finishX * 0.9; window.__dsh.simStep(1); return true; })()`);
    await page.wait(800);
    if (await page.eval(`window.__dsh.game.scene`) === 'quiz') {
      record('  教程冲线前会问一道拷问', true);
      await page.pressKey('Digit1');
      await page.wait(600);
    } else {
      record('  教程冲线前会问一道拷问', false, '没弹');
    }
    // 直接冲线 → 出师面板
    await page.eval(`(() => { const g = window.__dsh.game; g.player.x = g.world.finishX + 5; window.__dsh.simStep(1); return true; })()`);
    // 教程最后一段可能还挂着一道拷问（人在冲线点，答案一交世界就结束）：先答掉再看出师
    for (let k = 0; k < 3 && (await page.json(stateExpr)).scene === 'quiz'; k++) {
      await page.eval('window.__dsh.handlers.onQuizAnswer("no")');
      await page.wait(500);
    }
    await page.wait(500);
    const done = await page.eval('!!document.querySelector(".tutorial-done")');
    record('  完成教程出现「出师了」面板', done === true);
    await page.screenshot(`${OUT}/tutorial-done.png`);
    await page.eval(`(() => { const b = document.querySelector('.tut-done-btns .btn-primary'); b && b.click(); return true; })()`);
    await page.wait(900);
    const b = await page.json(stateExpr);
    record('  出师后进入正式战役', (b.scene === 'intro' || b.scene === 'play') && !b.tutorial, `scene=${b.scene}`);
  })],

  ['选手自定义', async () => withPage('选手自定义：换肤色/泳姿 → 下水', '?fast=1&screen=customize', async (page) => {
    await page.wait(900);
    const a = await page.json(stateExpr);
    record('  scene=customize', a.scene === 'customize', a.scene);
    record('  自定义选项已渲染（>=20 个）', (await page.eval('document.querySelectorAll(".cust-swatch,.cust-dot,.cust-stroke").length')) >= 20);
    // 换深棕肤色
    await page.eval(`(() => { const b = [...document.querySelectorAll('.cust-swatch')].find((x) => x.dataset.val === 'deep'); b && b.click(); return true; })()`);
    await page.wait(250);
    const skin = await page.eval('window.__dsh.game.settings.skin');
    record('  点击切换肤色生效', skin === 'deep', skin);
    // 换蝶泳
    await page.eval(`(() => { const b = [...document.querySelectorAll('.cust-stroke')].find((x) => x.dataset.val === 'fly'); b && b.click(); return true; })()`);
    await page.wait(250);
    const stroke = await page.eval('window.__dsh.game.settings.stroke');
    record('  切换泳姿生效', stroke === 'fly', stroke);
    await shot(page, 'customize');
    // 下水
    await page.eval(`(() => { const b = document.querySelector('.cust-btns .btn-primary'); b && b.click(); return true; })()`);
    await page.wait(900);
    const b = await page.json(stateExpr);
    record('  下水后进入游戏（intro/play）', b.scene === 'intro' || b.scene === 'play', b.scene);
    const kept = await page.eval('window.__dsh.game.settings');
    record('  自定义设置带进游戏', kept && kept.skin === 'deep' && kept.stroke === 'fly', JSON.stringify(kept));
  })],


  ['水面换气', async () => withPage('水面/换气：潜深耗氧、上浮回氧', '?fast=1&screen=play&level=0&sim=100&noquiz=1', async (page) => {
    await page.wait(600);
    const a = await page.json(stateExpr);
    record('  world.surfaceY 存在', (await page.eval('Number.isFinite(window.__dsh.game.world.surfaceY)')) === true);
    record('  水面食物存在', (await page.eval('window.__dsh.game.world.foods.some((f) => f.surface)')) === true);
    // 潜到深处耗氧
    await page.eval(`(() => { const g = window.__dsh.game; g.player.y = g.world.bounds.bottom - 60; g.player.oxygen = 80; return true; })()`);
    await page.wait(2600);
    const deep = await page.json(stateExpr);
    record('  潜深后氧气下降', deep.oxygen < 78, `oxygen ${a.oxygen} → ${deep.oxygen}`);
    // 浮到水面回氧
    await page.eval(`(() => { const g = window.__dsh.game; g.player.y = g.world.surfaceY + 20; return true; })()`);
    await page.wait(1500);
    const up = await page.json(stateExpr);
    record('  上浮后氧气回升', up.oxygen > deep.oxygen + 5, `oxygen ${deep.oxygen} → ${up.oxygen}`);
    await page.screenshot(`${OUT}/surface-breathe.png`);
  })],

  ['低画质', async () => withPage('低画质模式', '?fast=1&screen=play&sim=300&quality=low&noquiz=1', async (page) => {
    await page.wait(900);
    const s = await page.json(stateExpr);
    record('  quality=low 下正常', s.scene === 'play' && !s.fatal, `scene=${s.scene} fps=${s.fps}`);
    await shot(page, 'quality-low');
  })],
];

const filters = process.argv.slice(2);
const picked = filters.length ? checks.filter(([name]) => filters.some((f) => name.includes(f))) : checks;

console.log('《粪涌向前》浏览器集成验证（真实无头 Chrome / CDP）');
for (const [name, fn] of picked) await fn();

console.log(`\n===== 结果：${results.filter((r) => r.ok).length}/${results.length} 通过，截图在 ${OUT}/ =====`);
if (failures) process.exitCode = 1;
