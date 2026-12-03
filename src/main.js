// ============================================================================
// main.js —— 引导、主循环、场景状态机、模块间集成（Lead 维护）
// 依赖契约见 docs/ARCH.md。所有跨模块通信只走 game / game.events / handlers。
// ============================================================================
import { VIEW, WATER, PHYS, CAM, TUNNEL, PALETTE, SCORE } from './config.js';
import { clamp, formatTime } from './util.js';
import { createInput } from './input.js';
import { createRenderer } from './render3d.js';
import { createSplat } from './splat.js';
import { createTitleAttract } from './titleAttract.js';

import { createAudio } from './audio.js';
import { createUI } from './ui.js';
import { createWorld, updateSim, applyQuizChoice, nextQuizIndex, rollUpgradeChoices, pickUpgrade, UPGRADES, QUIZ_ENTER_TIME, quizTotal } from './sim.js';
import { LEVELS, getLevel, TUTORIAL, SPRINT, SPRINT_LEVELS } from './levels.js';
import { QUIZ, rollQuiz, ENTER_QUIZ, enterResult } from './quiz.js';

/* ------------------------------ 启动环境 ------------------------------ */
const canvas = document.getElementById('game');
const uiRoot = document.getElementById('ui');
const params = new URLSearchParams(location.search);

const CAM_BACK = TUNNEL.CAM_BACK, CAM_UP = TUNNEL.CAM_UP, CAM_LAT = TUNNEL.CAM_LAT;

const SCENES = ['boot', 'title', 'customize', 'intro', 'play', 'pause', 'bossIntro', 'bossDown', 'results', 'upgrade', 'quiz', 'sprintSelect', 'sprintResults', 'gameover', 'victory'];

/* ------------------------------ 选手配置 ------------------------------ */
const DEFAULT_SETTINGS = { skin: 'tan', hair: 'black', cap: '#ffd76a', brief: '#ff5a1e', stroke: 'free', camera: 'near' };
function loadSettings() {
  try {
    const raw = localStorage.getItem('dsh.swimmer');
    if (raw) return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch { /* file:// 下可能没有 localStorage */ }
  return { ...DEFAULT_SETTINGS };
}
function loadSprintBest() {
  try { return JSON.parse(localStorage.getItem('dsh.sprintBest') || '{}') || {}; } catch { return {}; }
}
function saveSprintBest(best) {
  try { localStorage.setItem('dsh.sprintBest', JSON.stringify(best)); } catch { /* ignore */ }
}

function saveSettings(s) {
  try { localStorage.setItem('dsh.swimmer', JSON.stringify(s)); } catch { /* ignore */ }
}

/** 泳姿手感修正（模拟层会读取 game.settings.stroke 应用） */
const STROKE_INFO = {
  free:   { name: '自由泳', desc: '均衡：巡航/转向/喷射都不偏科',        cruise: 1.05, lat: 1.0,  vert: 1.0,  spray: 1.0 },
  breast: { name: '蛙泳',   desc: '转向灵活，速度稍慢',                  cruise: 0.93, lat: 1.2,  vert: 1.15, spray: 0.98 },
  fly:    { name: '蝶泳',   desc: '喷射最猛，转向偏钝',                  cruise: 1.02, lat: 0.9,  vert: 0.92, spray: 1.16 },
  back:   { name: '仰泳',   desc: '巡航最快，喷射一般',                  cruise: 1.12, lat: 0.95, vert: 0.9,  spray: 0.95 },
  dog:    { name: '狗刨',   desc: '灵活但慢，喷射有点滑稽',              cruise: 0.9,  lat: 1.15, vert: 1.12, spray: 1.04 },
};

const game = {
  scene: 'boot',
  mode: 'campaign',
  sceneT: 0,
  levelIndex: 0,
  tutorial: null,
  level: LEVELS[0],
  world: null,
  player: null,
  time: 0,
  score: 0,
  progress: 0,
  camTarget: { x: 0, y: 0, z: 0 },
  camera: { x: 0, y: 0, z: 0, shake: 0, zoom: 1 },
  events: [],
  stats: {},
  flags: { bossIntro: false, bossDown: false },
  result: null,
  dead: false,
  muted: false,
  fx: { hitstop: 0, slow: 0 },
  campaign: { cleared: [], totalScore: 0 },
  upgrades: {},
  hexes: {},
  pendingNext: null,
  sprintIndex: 0,
  sprintBest: loadSprintBest(),
  settings: loadSettings(),
  quality: params.get('quality') || 'high',
};

/* ------------------------------ 模块实例 ------------------------------ */
const audio = createAudio();
const renderer = createRenderer(canvas);
const splat = createSplat(document.getElementById('splat'));
const input = createInput(window, canvas);

const handlers = {
  onStartLevel(i) { audio.unlock(); startLevel(i); },
  onCustomize() { setScene('customize'); },
  onTutorial() { startTutorial(); },
  onSprint() { setScene('sprintSelect'); },
  onSprintLevel(i) { startSprint(i); },
  onSprintNext() { startSprint((game.sprintIndex + 1) % SPRINT_LEVELS.length); },
  onSprintRetry() { startSprint(game.sprintIndex); },
  onSprintSelect() { setScene('sprintSelect'); },
  onPause() { if (game.scene === 'play') setScene('pause'); },
  onSkipTutorial() { startLevel(0); },
  onSettingsChange(next) {
    game.settings = { ...game.settings, ...next };
    saveSettings(game.settings);
  },
  onStartGame(next) {
    game.settings = { ...game.settings, ...(next || {}) };
    saveSettings(game.settings);
    audio.unlock();
    startLevel(0);
  },
  onResume() { setScene('play'); },
  onRestart() { startLevel(game.levelIndex); },
  onNextLevel() { goNextLevel(); },
  onPickUpgrade(id) { chooseUpgrade(id); },
  onQuizAnswer(choice) { answerQuiz(choice); },
  onQuizEnterAnswer(side) { answerEnterQuiz(side); },
  onTitle() { setScene('title'); },
  onToggleMute() { toggleMute(); },
  onToggleCamera() { toggleCamera(); },
  onQuit() { setScene('title'); },
};
// 标题页开场演出：一进游戏就炸（3D 冲刺由 renderer 读 game.titleCharge，UI 吃 phase/脚本）
const attract = createTitleAttract();
const ui = createUI(uiRoot, handlers, { attract, splat, audio });

/* ------------------------------ 新手教程 ------------------------------ */
const TUTORIAL_STEPS = [
  { id: 'move', title: '先学会左右走位', text: '按 A / D 或 ← / → 左右挪一挪。人是自动往前游的，不用按前进。' },
  { id: 'eat', title: '吃 6 个食物', text: '朝食物游过去吃掉。吃 = 回粪能（燃料）+ 涨体型；体型越大喷得越猛，但也越笨。' },
  { id: 'spray', title: '按住空格喷射', text: '按住空格 1 秒试试。喷射会消耗粪能，喷完记得再吃。' },
  { id: 'breath', title: '浮上水面换气', text: '上方亮的是水面。浮上去会自动换气，左上角 O₂ 会回满；潜太深会掉氧。' },
  { id: 'camera', title: '按 C 切换视角', text: '按 C 在「近景追尾」和「远景全身」之间切换，远景能看清整个泳姿。' },
  { id: 'finish', title: '冲向终点', text: '一路吃一路喷到终点，教程就完成了。' },
];

/* ------------------------------ 场景机 ------------------------------ */
function setScene(name) {
  if (!SCENES.includes(name)) name = 'play';
  // 离开戏（暂停/结算/切关）时嘴自己闭上：没答上的算「躲过一劫」
  if (name !== 'play' && enter) {
    closeEnterQuiz();
    game.stats.quiz.dodged = (game.stats.quiz.dodged ?? 0) + 1;
  }
  game.scene = name;
  game.sceneT = 0;
  input.setEnabled(true);
  try {
    switch (name) {
      case 'boot':
        ui.showBoot?.();
        break;
      case 'title':
        audio.startMusic?.('title');
        attract.setLoop(true);           // 停在标题页就一直来一发（每 4~8 秒）
        ui.showTitle?.();
        break;
      case 'customize':
        audio.startMusic?.('title');
        ui.showCustomize?.(game.settings, game, STROKE_INFO);
        break;
      case 'intro':
        ui.showIntro?.(game.level);
        break;
      case 'play':
        renderer.reset?.(game);
        if (game.mode === 'sprint') ui.showSprintPlay?.(game);
        else ui.showPlay?.(game);
        audio.startMusic?.(game.level.bgm ?? 'race1');
        if (game.tutorial && !game.tutorial.done) {
          ui.setTutorialStep?.(game.tutorial.step, TUTORIAL_STEPS[game.tutorial.step], TUTORIAL_STEPS.length);
        }
        break;
      case 'pause':
        ui.showPause?.(game);
        audio.setIntensity?.(0.2);
        break;
      case 'bossIntro':
        ui.showBossIntro?.(game.world?.boss, game.level);
        audio.setIntensity?.(1);
        break;
      case 'bossDown':
        ui.showBossDown?.(game);
        audio.stopMusic?.();
        audio.playEvent?.({ type: 'bossDown' });
        break;
      case 'sprintSelect':
        ui.showSprintSelect?.(SPRINT_LEVELS, game.sprintBest);
        break;
      case 'sprintResults':
        ui.showSprintResults?.(game.result, game);
        break;
      case 'upgrade':
        game._upgradeChoices = rollUpgradeChoices(game);
        ui.showUpgrade?.(game._upgradeChoices, game);
        break;
      case 'quiz': {
        // 水里伸出一张嘴提问：抽一道没出过的题，sim 已冻结
        // （层叠追问会先把下一段塞进 _quiz，这里就用它，不重新抽）
        const q = game._quiz || rollQuiz();
        game._quiz = q;
        if (q) {
          // 动作题：真的伸手去擦；问答题：二选一
          if (q.action) ui.showQuizAction?.(q, game);
          else ui.showQuiz?.(q, game);
          audio.playEvent?.({ type: 'quizOpen' });
        } else {
          // 题库空了（理论上不会）直接放行
          setScene('play');
        }
        break;
      }
      case 'results':
        // Boss 战走 bossDown 分支时不会经过 stepSim 的 recordCampaign，这里兜底记一次
        if (game.result) recordCampaign(game.result);
        ui.showResults?.(game.result, game);
        audio.stopMusic?.();
        break;
      case 'gameover':
        ui.showGameOver?.(game);
        audio.stopMusic?.();
        audio.playEvent?.({ type: 'gameover' });
        break;
      case 'victory':
        ui.showVictory?.(game);
        audio.stopMusic?.();
        audio.playEvent?.({ type: 'victory' });
        break;
    }
  } catch (err) {
    console.error('[setScene]', name, err);
  }
}

/** 重建世界（startLevel / startTutorial 共用） */
function setupLevel(level) {
  game.levelIndex = typeof level.index === 'number' && level.index >= 0 ? level.index : 0;
  game.level = level;
  game.world = createWorld(level);
  game.player = game.world.player;
  game.time = 0;
  game.score = 0;
  game.progress = 0;
  game.stats = { eaten: 0, sprayedLiters: 0, maxCombo: 0, hits: 0, foodsByType: {}, sprayScore: 0, quiz: { asked: 0, yes: 0, no: 0, net: 0, worst: null } };
  game.events.length = 0;
  game.flags = { bossIntro: false, bossDown: false, quiz: false };
  game.result = null;
  game.dead = false;
  game.camera = { x: 0, y: 0, z: 0, shake: 0, zoom: 1 };
  game.camTarget = {
    x: Math.max(0, game.player.x - CAM_BACK),
    y: game.player.y - CAM_UP,
    z: (game.player.z ?? 0) * CAM_LAT,
  };
  renderer.reset?.(game);
  splat.reset();
  ui.setHUDVisible?.(false);
  return level;
}

/** 开一关：重建世界，进入开场卡 */
function startLevel(index) {
  const level = getLevel(index);
  applyTitleMute();
  game.mode = 'campaign';
  if (game._sprintPrevCam) { game.settings = { ...game.settings, camera: game._sprintPrevCam }; game._sprintPrevCam = null; }
  game.tutorial = null;
  // 从第一关开始才算新一局：重开当前关不算，词条和霉头都留着
  if (index === 0 && game.levelIndex !== 0) { game.upgrades = {}; game.hexes = {}; game.pendingNext = null; }
  if (!game.upgrades) game.upgrades = {};   // 开局时 game 上还没有这两个字段（都在下面声明）
  setupLevel(level);
  setScene('intro');
  return level;
}

/** v4.0 60 秒冲刺：固定侧视，比距离（3 张关卡） */
/** 标题页那个「音效」开关要真的生效：存在 localStorage 里，进游戏时带上 */
function loadTitleMute() {
  try { return localStorage.getItem('fyyx.muted') === '1'; } catch { return false; }
}
function saveTitleMute(v) {
  try { localStorage.setItem('fyyx.muted', v ? '1' : '0'); } catch { /* ignore */ }
}
function applyTitleMute() {
  const m = loadTitleMute();
  audio.setMuted?.(m);
  game.muted = m;
  ui.setMuted?.(m);
}

function startSprint(index = 0) {
  const i = clamp(index | 0, 0, SPRINT_LEVELS.length - 1);
  const level = SPRINT_LEVELS[i];
  game.mode = 'sprint';
  game.sprintIndex = i;
  if (!game._sprintPrevCam) game._sprintPrevCam = game.settings.camera || 'near';
  game.settings = { ...game.settings, camera: 'side' };
  setupLevel(level);
  setScene('play');
  return level;
}

/** 新手教程：直接开一关短教学，不走进场卡 */
function startTutorial() {
  game.tutorial = { step: 0, latHeld: 0, sprayT: 0, done: false };
  setupLevel(TUTORIAL);
  setScene('play');
  ui.setTutorialStep?.(0, TUTORIAL_STEPS[0], TUTORIAL_STEPS.length);
  return TUTORIAL;
}

/** 每帧检查教程步骤是否完成 */
function updateTutorial(dt) {
  const t = game.tutorial;
  if (!t || t.done) return;
  const p = game.player;
  if (!p) return;
  const tick = () => {
    t.step++;
    if (t.step >= TUTORIAL_STEPS.length) return completeTutorial();
    ui.setTutorialStep?.(t.step, TUTORIAL_STEPS[t.step], TUTORIAL_STEPS.length);
    audio.playEvent?.({ type: 'flavor', text: '教程进度 +1' });
  };
  switch (t.step) {
    case 0:
      if (Math.abs(input.axisX) > 0.2) t.latHeld += dt;
      if (t.latHeld > 0.5) tick();
      break;
    case 1:
      if ((game.stats.eaten ?? 0) >= 6) tick();
      break;
    case 2:
      if (p.spraying) t.sprayT += dt;
      if (t.sprayT > 1.0) tick();
      break;
    case 3:
      if (p.breathe && p.oxygen > 80) tick();
      break;
    case 4:
      if (game.settings.camera === 'far') tick();
      break;
    default:
      break;
  }
}

function completeTutorial() {
  if (!game.tutorial || game.tutorial.done) return;
  game.tutorial.done = true;
  ui.showTutorialDone?.();
  audio.playEvent?.({ type: 'finish' });
}

/** 记录通关成绩（victory 界面按 campaign.cleared 渲染三关战绩） */
function recordCampaign(result) {
  if (!result) return;
  if (!Array.isArray(game.campaign.cleared)) game.campaign.cleared = [];
  const idx = result.levelIndex ?? game.levelIndex;
  const cleared = game.campaign.cleared;
  const prev = cleared.find((r) => r && r.levelIndex === idx);
  const rec = {
    levelIndex: idx,
    levelId: result.levelId,
    time: result.time,
    rating: result.rating,
    score: result.score,
    place: result.place,
    totalRacers: result.totalRacers,
  };
  if (prev) {
    game.campaign.totalScore -= prev.score || 0;
    Object.assign(prev, rec);
  } else {
    cleared.push(rec);
  }
  game.campaign.totalScore = Math.max(0, (game.campaign.totalScore || 0) + (result.score || 0));
}

function goNextLevel() {
  const next = game.levelIndex + 1;
  if (next >= LEVELS.length) { setScene('victory'); return; }
  // 关间：三选一进化，选完再开下一关
  game.pendingNext = next;
  setScene('upgrade');
}

/** 选完词条 → 开下一关（id 为空 = 都不要，换 300 分） */
function chooseUpgrade(id) {
  if (id) pickUpgrade(game, id);
  else game.score += 300;
  const next = game.pendingNext;
  game.pendingNext = null;
  if (typeof next === 'number') startLevel(next);
  else setScene('results');
}

/* ------------------------------ 下水道拷问 ------------------------------ */
// ?noquiz=1 关掉拷问（自动化回归脚本用：它靠传送/预跑直接量深水区的数值）
if (params.get('noquiz') === '1') game.noQuiz = true;

/**
 * 扣子被吐了口头结果：把奖励/惩罚结算进玩家，回放状态后接着游。
 * choice: 'yes' 我承认 | 'no' 我不认
 */
function answerQuiz(choice) {
  const q = game._quiz;
  const side = choice === 'yes' ? 'yes' : 'no';
  const gains = q && game.world ? applyQuizChoice(game, q, side) : null;

  // 层叠追问：承认了第一层，它不放过你，再追问一句（不占拷问次数，不进统计）
  if (q && q.followUp && side === 'yes' && !game._quizFollowed) {
    game._quizFollowed = true;
    game._quiz = { ...q.followUp, id: q.id + '-2', parentId: q.id };
    applyQuizChoice(game, q, side, { silent: true });
    setScene('quiz');
    return;
  }
  game._quizFollowed = false;
  game._quiz = null;
  game._quizPending = null;
  setScene('play');
  // 答完让玩家立刻看到自己吃了什么亏/占了什么便宜（走 play 场景的 flavor 提示）
  announceQuizGains(gains);
}

/** 答完把「挂了什么词条」单独喊一声：粪能加减很薄，词条才是能感觉到的 */
function announceQuizGains(gains) {
  if (!gains) return;
  const bits = [];
  if (gains.fuel) bits.push(`粪能 ${gains.fuel > 0 ? '+' : ''}${Math.round(gains.fuel)}`);
  if (gains.hp) bits.push(`血 ${gains.hp > 0 ? '+' : ''}${Math.round(gains.hp)}`);
  if (gains.filth) bits.push(`糊屏 +${Math.round(gains.filth)}%`);
  if (gains.boon) ui.toast?.(`它认了 · 换到「${gains.boonName}」`, 2600);
  if (gains.hex) ui.toast?.(`它记仇了 · 身上挂了「${gains.hexName}」`, 2600);
  if (bits.length) ui.toast?.(bits.join(' · '), 1800);
}

/* ---- 途中拷问：水里伸出的嘴，游戏不暂停 ---- */
// 当前正在说话的那一道（sim 只负责开窗倒计时，题目本身由 main 抽）
let enter = null;

/** 抽一道途中题挂到底部答题条上（倒计时由 syncEnterQuiz 每帧推） */
function armEnterQuiz() {
  const q = { ...(rollQuiz({ pool: 'enter' }) || ENTER_QUIZ[0]), pool: 'enter' };
  enter = { q, t: game._quizEnter?.t ?? QUIZ_ENTER_TIME, id: game._quizEnter?.id ?? null };
  if (enter.id == null) enter.id = `local-${Math.random()}`;
  if (game.scene === 'play') {
    ui.showQuizEnter?.(q, game, enter.t, quizTotal(game));
    audio.playEvent?.({ type: 'quizOpen' });
  }
}

function closeEnterQuiz() {
  enter = null;
  // 这张嘴已经答过/被收走：把世界里的窗口也关掉，否则下一帧又会把它挂回来
  if (game._quizEnter) { game._quizEnter.live = false; game._quizEnter.t = 0; }
  ui.hideQuizEnter?.();
}

/** 玩家选了一个走向：结算 → 关条 → toast，接着游 */
function answerEnterQuiz(side) {
  if (!enter) return;
  const q = enter.q;
  if (side === 'dodge') {
    // 躲：不认也不罚，但那道题当作没答上（进结算的「躲过一劫」）
    ui.toast?.('你闭嘴往前游，它骂了你一句', 1800);
    closeEnterQuiz();
    game.stats.quiz.dodged = (game.stats.quiz.dodged ?? 0) + 1;
    return;
  }
  const sideKey = enterResult(q, side) ? side : 'no';   // 结果表里没有这个走向就走「不认」
  const gains = game.world ? applyQuizChoice(game, q, sideKey) : null;
  announceQuizGains(gains);
  closeEnterQuiz();
}

/** 每帧：sim 开了窗前挂题目、推进倒计时条；窗口关了/场景走了就摘掉 */
function syncEnterQuiz() {
  const st = game._quizEnter;
  if (st && st.live && game.scene === 'play' && !game.dead) {
    // 同一个嘴只挂一次；上一张在退场动画里也别重挂
    if (!enter || enter.id !== st.id) armEnterQuiz();
    if (enter) {
      const left = Math.max(0, st.t);
      ui.updateQuizEnter?.(left / QUIZ_ENTER_TIME, left);
    }
  } else if (enter && (game.scene !== 'play' || !st || !st.live || game.dead)) {
    // 超时 / 死亡 / 切场景：嘴自己闭上。没答上的一律记进「躲过一劫」，不算回答
    closeEnterQuiz();
    game.stats.quiz.dodged = (game.stats.quiz.dodged ?? 0) + 1;
  }
}

/** 场景跳转：模拟层打上 flags.quiz 之后由 stepSim 调用 */
function enterQuiz(index) {
  closeEnterQuiz();          // 会暂停的那种拷问顶上来了，途中的嘴先闭上
  game._quizPending = index;
  ui.setHUDVisible?.(false);
  setScene('quiz');
}

/** 视角切换：近景追尾 / 远景全身 */const CAM_SEQ = ['near', 'far', 'fp', 'side'];
const CAM_LABEL = { near: '近景（追尾）', far: '远景（看全身）', fp: '第一人称（泳镜视角）', side: '侧视（横版看全身）' };
function toggleCamera() {
  const cur = CAM_SEQ.includes(game.settings.camera) ? game.settings.camera : 'near';
  const mode = CAM_SEQ[(CAM_SEQ.indexOf(cur) + 1) % CAM_SEQ.length];
  game.settings = { ...game.settings, camera: mode };
  saveSettings(game.settings);
  ui.setCameraMode?.(mode);
  ui.toast?.(`视角：${CAM_LABEL[mode]}`, 1400);
  audio.playEvent?.({ type: 'flavor', text: mode });
  return mode;
}

function toggleMute() {
  const m = audio.toggleMute?.();
  game.muted = audio.muted ?? !game.muted;
  ui.setMuted?.(game.muted);
  if (game.scene === 'title') saveTitleMute(game.muted);   // 标题页的开关要记住
  return m;
}

/* ------------------------------ 事件分发 ------------------------------ */
function flushEvents() {
  if (!game.events || game.events.length === 0) return;
  const evs = game.events;
  game.events = [];
  for (let i = 0; i < evs.length; i++) {
    const ev = evs[i];
    try {
      audio.playEvent?.(ev);
      renderer.handleEvent?.(ev);
      ui.handleEvent?.(ev);
      splat.event(ev, game);
      if (game.scene === 'play') {
        if (ev.type === 'sprayStart') {
          game.fx.hitstop = 0.065;
          game.fx.slow = 0.15;
          // HUD 也跟着震一下（DOM 层位移，和 3D 相机震动叠加）
          uiRoot.classList.remove('screen-kick');
          void uiRoot.offsetWidth;
          uiRoot.classList.add('screen-kick');
        }
        else if (ev.type === 'hurt' || ev.type === 'bossHit') { game.fx.hitstop = 0.04; }
      }
      if (ev.type === 'spray') {
        // 喷射升数由 sim 统计（game.stats.sprayLiters），这里不要重复累加
      } else if (ev.type === 'combo') {
        game.stats.sprayScore = (game.stats.sprayScore ?? 0) + ev.n;
      } else if (ev.type === 'eat') {
        // HUD 由 ui.update 读取 game.stats / player
      }
    } catch (err) {
      console.error('[event]', ev?.type, err);
    }
  }
}

/* ------------------------------ 固定步长模拟 ------------------------------ */
const FIXED_DT = 1 / 60;
let accumulator = 0;

function stepSim(dt) {
  accumulator += dt;
  let steps = 0;
  while (accumulator >= FIXED_DT && steps < 4) {
    updateSim(game, input, FIXED_DT);
    flushEvents();
    accumulator -= FIXED_DT;
    steps++;
  }
  if (steps === 4) accumulator = 0;
  if (steps > 0) {
    syncEnterQuiz();
    // 模拟后处理：场景跳转（注意顺序：Boss 电影化优先于结算）
    if (game.flags.bossIntro) {
      game.flags.bossIntro = false;
      setScene('bossIntro');
    } else if (game.flags.bossDown) {
      game.flags.bossDown = false;
      setScene('bossDown');
    } else if (game.flags.quiz !== false) {
      const qi = game.flags.quiz;
      game.flags.quiz = false;
      enterQuiz(qi);
    } else if (game.dead && !game.result) {
      if (game.mode === 'sprint') {
        game.result = game.result || { score: Math.round(game.player.x / 10), rating: { key: 'F', label: '翻车', color: '#ff5a4d' }, stats: { sprint: { distance: Math.round(game.player.x), maxSpeed: Math.round(game.stats.maxVx ?? 0), filthMax: 0 }, sprayedLiters: Math.round(game.stats.sprayLiters ?? 0) }, time: game.time, place: 1, totalRacers: 1, ranking: [] };
        setScene('sprintResults');
      } else setScene('gameover');
    } else if (game.result) {
      if (game.mode === 'sprint') {
        const sp = game.result.stats?.sprint;
        if (sp) {
          const key = sp.levelId ?? String(game.sprintIndex);
          if (!game.sprintBest[key] || sp.distance > game.sprintBest[key]) {
            game.sprintBest[key] = sp.distance;
            saveSprintBest(game.sprintBest);
          }
        }
        setScene('sprintResults');
      } else if (game.tutorial) {
        completeTutorial();
      } else {
        recordCampaign(game.result);
        setScene('results');
      }
    }
  }
}

/* ------------------------------ 键盘/场景交互 ------------------------------ */
function handleSceneKeys() {
  if (input.consume('mute')) toggleMute();
  if (input.consume('camera')) toggleCamera();

  if (input.consume('fullscreen')) {
    const el = document.documentElement;
    if (!document.fullscreenElement) el.requestFullscreen?.().catch(() => {});
    else document.exitFullscreen?.().catch(() => {});
  }

  switch (game.scene) {
    case 'boot':
      break;
    case 'title':
      // 标题页演出进行中按 Enter/空格 = 跳过糊脸、直接进游戏（不挡玩家）
      if (input.consume('confirm') || input.consume('spray')) { attract.dismiss(); audio.unlock(); startLevel(0); }
      break;
    case 'upgrade': {
      for (let i = 0; i < 3; i++) {
        if (input.consume(`opt${i + 1}`)) {
          const c = game._upgradeChoices?.[i];
          if (c) chooseUpgrade(c.id);
          else chooseUpgrade(null);
          break;
        }
      }
      if (input.consume('confirm') || input.consume('pause')) chooseUpgrade(null);
      break;
    }
    case 'quiz': {
      // 1 / Y = 承认，2 / N = 不认
      if (input.consume('opt1') || input.consume('confirm')) answerQuiz('yes');
      else if (input.consume('opt2') || input.consume('next')) answerQuiz('no');
      else if (input.consume('pause')) setScene('pause');
      break;
    }
    case 'sprintSelect': {
      for (let i = 0; i < SPRINT_LEVELS.length; i++) {
        if (input.consume(`opt${i + 1}`)) { startSprint(i); break; }
      }
      if (input.consume('pause')) setScene('title');
      break;
    }
    case 'sprintResults':
      if (input.consume('confirm')) startSprint(game.sprintIndex);
      else if (input.consume('next')) startSprint((game.sprintIndex + 1) % SPRINT_LEVELS.length);
      else if (input.consume('pause')) setScene('sprintSelect');
      break;
    case 'customize':
      if (input.consume('confirm') || input.consume('spray')) handlers.onStartGame(game.settings);
      else if (input.consume('pause')) setScene('title');
      break;
    case 'intro':
      if (input.consume('confirm') || input.consume('spray')) setScene('play');
      break;
    case 'play':
      if (input.consume('pause')) setScene('pause');
      else if (game.mode === 'sprint' && input.consume('restart')) startSprint(game.sprintIndex);
      else if (game.tutorial?.done && input.consume('confirm')) startLevel(0);
      break;
    case 'pause':
      if (input.consume('pause') || input.consume('confirm')) setScene('play');
      else if (input.consume('restart')) startLevel(game.levelIndex);
      break;
    case 'bossIntro':
      if (input.consume('confirm')) setScene('play');
      break;
    case 'results':
      if (input.consume('confirm') || input.consume('spray')) goNextLevel();
      else if (input.consume('restart')) startLevel(game.levelIndex);
      break;
    case 'gameover':
      if (input.consume('confirm') || input.consume('spray') || input.consume('restart')) startLevel(game.levelIndex);
      break;
    case 'victory':
      if (input.consume('confirm') || input.consume('spray')) setScene('title');
      break;
    default:
      break;
  }
}

/* ------------------------------ 页面切后台自动暂停 ------------------------------ */
document.addEventListener('visibilitychange', () => {
  if (document.hidden && game.scene === 'play') setScene('pause');
});

/* ------------------------------ 首次交互解锁音频 ------------------------------ */
let unlocked = false;
function unlockOnce() {
  if (unlocked) return;
  unlocked = true;
  try { audio.unlock?.(); } catch (e) { console.error(e); }
  ui.setMuted?.(audio.muted ?? false);
}
window.addEventListener('pointerdown', unlockOnce, { once: false });
window.addEventListener('keydown', unlockOnce, { once: false });

/* ------------------------------ 主循环 ------------------------------ */
let last = performance.now();
let fpsAcc = 0, fpsFrames = 0;
game.fps = 60;

function frame(now) {
  const rawDt = Math.max(0, (now - last) / 1000);
  last = now;
  const dt = Math.min(0.05, rawDt);
  game.sceneT += dt;

  fpsAcc += rawDt; fpsFrames++;
  if (fpsAcc >= 0.5) { game.fps = Math.round(fpsFrames / fpsAcc); fpsAcc = 0; fpsFrames = 0; }

  input.poll();
  handleSceneKeys();

  // 场景自动流转
  switch (game.scene) {
    case 'boot':
      if (game.sceneT > bootDelay) {
        if (!applyScreenParam()) setScene('title');
      }
      break;
    case 'intro':
      if (game.sceneT > 3.2) setScene('play');
      break;
    case 'bossIntro':
      if (game.sceneT > 2.8) setScene('play');
      break;
    case 'bossDown':
      if (game.sceneT > 2.9) setScene('results');
      break;
    case 'play': {
      // 途中拷问的嘴开着时：1/2/3 选，4 闭嘴往前游
      if (enter) {
        if (input.consume('opt1')) answerEnterQuiz(enter.q?.choices?.[0]?.side || 'yes');
        else if (input.consume('opt2')) answerEnterQuiz(enter.q?.choices?.[1]?.side || 'no');
        else if (input.consume('opt3')) answerEnterQuiz(enter.q?.choices?.[2]?.side || 'dodge');
        else if (input.consume('opt4')) answerEnterQuiz('dodge');
      }
      const fx = game.fx;
      if (fx.hitstop > 0) {
        fx.hitstop -= dt; // 顿帧：sim 不动，但画面继续渲染（粒子和后处理继续动）
      } else {
        let scale = 1;
        if (fx.slow > 0) { fx.slow -= dt; scale = 0.38; }
        stepSim(dt * scale);
        if (game.tutorial) updateTutorial(dt * scale);
      }
      break;
    }
    default:
      break;
  }

  // 绘制
  writeStatus(dt);
  try {
    renderer.draw?.(game, dt);
    splat.update?.(game, dt);
    ui.update?.(game, dt);
  } catch (err) {
    fatal(err);
  }

  input.endFrame();
  requestAnimationFrame(frame);
}

/* ------------------------------ 无参数/测试入口 ------------------------------ */
const bootDelay = params.has('fast') || params.get('screen') ? 0.05 : 1.5;

function applyScreenParam() {
  const camParam = params.get('camera');
  if (camParam === 'near' || camParam === 'far' || camParam === 'fp' || camParam === 'side') {
    game.settings = { ...game.settings, camera: camParam };
    ui.setCameraMode?.(camParam);
  }
  const screen = params.get('screen');
  if (!screen) return false;
  try {
    if (screen === 'title') { setScene('title'); return true; }
    if (screen === 'customize') { setScene('customize'); return true; }
    if (screen === 'tutorial') { startTutorial(); return true; }
    if (screen === 'sprint') { startSprint(Number(params.get('level') || 0)); return true; }
    if (screen === 'sprintSelect') { setScene('sprintSelect'); return true; }
    if (screen === 'upgrade') {
      game.upgrades = game.upgrades || {};
      game.pendingNext = 1;
      setScene('upgrade');
      return true;
    }
    if (screen === 'quiz') {
      startLevel(0);
      setScene('play');
      // 直接把第一处拷问点挪到脚下，方便截图/回归
      game.world.player.x = 0;
      enterQuiz(0);
      return true;
    }
    const levelParam = params.get('level');
    let li = levelParam != null ? Number(levelParam) : screen === 'boss' ? 2 : 0;
    li = clamp(li | 0, 0, LEVELS.length - 1);
    startLevel(li);
    setScene('play');
    if (screen === 'boss') {
      const boss = game.world?.boss;
      if (boss) {
        game.player.x = boss.def.triggerX + 60;
        game.player.y = boss.mouth.y - 120;
        if (Number.isFinite(boss.mouth.z)) game.player.z = boss.mouth.z;
        game.camTarget.x = boss.def.triggerX - 200;
      }
    }
    const pre = Number(params.get('sim') || 0);
    if (pre > 0) {
      // 用纯数据输入预跑，模拟玩家一路吃一路喷；sim 只认 axisX/axisY/spray
      const botInput = { axisX: 0, axisY: 0, spray: true };
      for (let i = 0; i < pre; i++) {
        // 3D 笨蛋 bot：横纵都追最近的食物，让截图里的连吃/得分有数据
        const p = game.player;
        let best = null, bd = Infinity;
        for (const f of game.world.foods) {
          const dx = f.x - p.x;
          if (dx < 10 || dx > 900) continue;
          const d = dx + Math.abs(f.y - p.y) * 1.4 + Math.abs((f.z ?? 0) - (p.z ?? 0)) * 1.2;
          if (d < bd) { bd = d; best = f; }
        }
        if (best) {
          botInput.axisX = clamp((best.z - p.z) / 120, -1, 1);
          botInput.axisY = clamp((best.y - p.y) / 120, -1, 1);
        } else {
          botInput.axisX = clamp((0 - p.z) / 200, -1, 1);
          botInput.axisY = 0;
        }
        updateSim(game, botInput, FIXED_DT);
        flushEvents();
      }
    }
    if (screen === 'results') {
      const t = 30 + Math.random() * 20;
      game.player.x = game.world.finishX + 2;
      game.player.totalEaten = 68;
      game.time = t;
      game.score = 14200;
      game.stats.eaten = 68;
      game.stats.sprayLiters = 42;
      game.stats.maxCombo = 27;
      game.stats.hits = 2;
      game.world.rivals.forEach((r, i) => { r.totalEaten = 44 - i * 7; r.finishTime = t + 2.6 + i * 1.4; });
      updateSim(game, input, FIXED_DT);
      flushEvents();
      setScene('results');
    }
    return true;
  } catch (err) {
    fatal(err);
    return false;
  }
}

/* ------------------------------ 错误兜底（无头截图也要能看到） ------------------------------ */
let fatalShown = false;
function fatal(err) {
  console.error(err);
  if (fatalShown) return;
  fatalShown = true;
  const box = document.getElementById('fatal');
  const msg = `${err?.name || 'Error'}: ${err?.message || err}\n\n${err?.stack || ''}`;
  // 同步到 DOM 便于 --dump-dom / 截图排查
  document.title = 'FATAL ' + (err?.message || String(err)).slice(0, 80);
  if (box) {
    box.hidden = false;
    box.textContent = msg;
  }
}
window.addEventListener('error', (e) => fatal(e.error || new Error(e.message)));
window.addEventListener('unhandledrejection', (e) => fatal(e.reason || new Error('unhandled rejection')));
window.addEventListener('keydown', (e) => { if (e.code === 'KeyR' && fatalShown) location.reload(); });

/* ------------------------------ resize ------------------------------ */
function onResize() {
  renderer.resize?.(canvas.clientWidth, canvas.clientHeight);
}
window.addEventListener('resize', onResize);
onResize();

/* ------------------------------ 无头验证状态出口 ------------------------------ */
// 无头 Chrome 用 --dump-dom 时看不到 console，这里把关键状态写进隐藏节点，
// 配合 scripts/verify.mjs 做断言（真实浏览器里不可见、不影响玩家）。
const statusEl = document.createElement('div');
statusEl.id = 'dsh-status';
statusEl.style.display = 'none';
document.body.appendChild(statusEl);
let statusT = 0;
function writeStatus(dt) {
  statusT -= dt;
  if (statusT > 0) return;
  statusT = 0.1;
  try {
    statusEl.textContent = JSON.stringify(window.__dsh.snap ? { ...window.__dsh.snap(), fps: game.fps, sceneT: +game.sceneT.toFixed(2), fatal: fatalShown, foods: game.world?.foods.length ?? 0, rivals: game.world?.rivals.length ?? 0, boss: game.world?.boss ? { active: game.world.boss.active, hp: Math.round(game.world.boss.hp), dead: game.world.boss.dead } : null,
      settings: game.settings, splats: splat.count, fx: { hitstop: +game.fx.hitstop.toFixed(3), slow: +game.fx.slow.toFixed(3) },
      oxygen: game.player ? +game.player.oxygen : null, camera: game.settings?.camera,
      upgrades: game.upgrades, mode: game.mode, sprintIndex: game.sprintIndex, filth: game.player ? +(game.player.filth ?? 0).toFixed(2) : null, result: game.result ? { score: Math.round(game.result.score), rating: game.result.rating?.key, place: game.result.place, time: +game.result.time.toFixed(1), rows: game.result.ranking?.length ?? 0 } : null } : { hook: false });
  } catch (e) { statusEl.textContent = JSON.stringify({ error: String(e && e.message) }); }
}

/* ------------------------------ 调试/自动化钩子 ------------------------------ */
window.__dsh = {
  game, LEVELS, getLevel, QUIZ,
  setScene, startLevel, startSprint, startTutorial, goNextLevel, SPRINT_LEVELS, toggleMute, toggleCamera, TUTORIAL_STEPS, rollUpgradeChoices, pickUpgrade, UPGRADES,
  input, audio, renderer, ui, splat, STROKE_INFO, handlers,
  attract,
  /** 标题页演出「再来一发」（atHit=true 直接怼脸；at 指定离糊脸还剩几秒，负数=冲刺中） */
  titleCharge(atHit = false) { return atHit ? attract.beginHit() : attract.trigger(); },
  titleSeek(t, opts) { return attract.seek(t, opts); },
  get vfx() { return renderer.vfx; },
  handlers,
  simStep(n = 1, dt = FIXED_DT) {
    for (let i = 0; i < n; i++) { updateSim(game, input, dt); flushEvents(); }
  },
  snap() {
    const p = game.player;
    return p ? { scene: game.scene, x: +p.x.toFixed(1), y: +p.y.toFixed(1), fuel: +p.fuel.toFixed(1), bulk: +p.bulk.toFixed(3), hp: p.hp, score: game.score, t: +game.time.toFixed(2) } : { scene: game.scene };
  },
};

/* ------------------------------ go ------------------------------ */
if (params.get('mute') === '1') { audio.setMuted?.(true); game.muted = true; }
else if (loadTitleMute()) { audio.setMuted?.(true); game.muted = true; }
splat.setQuality?.(game.quality);
ui.setMuted?.(audio.muted ?? false);
setScene('boot');
requestAnimationFrame(frame);
