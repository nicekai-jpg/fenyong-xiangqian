// ============================================================================
// ui.js —— DOM 覆盖层：启动页 / 标题 / 开场卡 / HUD / 暂停 / 结算 / 失败 / 胜利
// 负责人：ui-dev（UI 负责人）。只读 game / world，绝不写模拟状态；不监听键盘。
//
// 对外 API（docs/ARCH.md §4，exact）：
//   createUI(root, handlers) -> {
//     showBoot(), showTitle(), showIntro(level), showPlay(game), showPause(game),
//     showResults(result, game), showGameOver(game), showBossIntro(boss, level),
//     showBossDown(game), showVictory(game),
//     update(game, dt), handleEvent(ev), toast(text, ms), setMuted(bool), setHUDVisible(bool),
//   }
// handlers = { onStartLevel(i), onResume(), onRestart(), onNextLevel(), onTitle(), onToggleMute(), onQuit() }
//
// 性能约定：update() 每帧调用，所有 DOM 引用在 showPlay() 时缓存，只在数值变化时写。
// ============================================================================
import { PALETTE, PHYS, SCORE } from './config.js';
import { LEVELS } from './levels.js';
import { clamp, formatNum, formatTime } from './util.js';

/* ------------------------------ 常量 ------------------------------ */
const FUEL_SEGS = 20;             // 粪能条分段数
const MAX_FLOATERS = 14;          // 飘字上限，防止刷爆 DOM
const HINT_FADE_AT = 6;           // 操作提示 6 秒后淡出
const BOOT_SECONDS = 1.5;         // boot 自动跳转时间（main 里也是 1.5s）

const THEME_LABEL = { sewer: '市政排水系统', reef: '午夜生鲜暗流', abyss: '深渊神殿' };

const BOSS_PHASE_TEXT = {
  idle: '蓄势 · 等你露头',
  suck: '警告 · 疯狂吸水',
  rain: '天降泔水',
  jets: '冲水连发',
  dead: '冲水完毕',
};

const BOOT_STEPS = [
  '正在加载 8K 有机材质……其实没有',
  '正在编译肠道物理引擎……',
  '正在给马桶上釉……',
  '正在投放第一批臭豆腐……',
  '正在校准喷射抛物线……',
  '好了，冲吧。',
];

/* ------------------------------ DOM 小工具 ------------------------------ */
function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

const pad2 = (n) => String(n | 0).padStart(2, '0');
const pct = (v) => (clamp(v, 0, 1) * 100).toFixed(1) + '%';
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/* ============================================================================
 * createUI
 * ========================================================================== */
const UPGRADE_META = {
  jet:    { name: '窜天炮', icon: '🚀' },
  glide:  { name: '滑水',   icon: '🌊' },
  tank:   { name: '大粪量', icon: '🛢' },
  gut:    { name: '大胃王', icon: '🍽' },
  lungs:  { name: '铁肺',   icon: '🫁' },
  magnet: { name: '磁铁鼻', icon: '🧲' },
  armor:  { name: '防溅皮', icon: '🛡' },
  // 拷问换来的（三选一里抽不到）
  paper:  { name: '纸多名堂', icon: '🧻', quiz: true },
  stuffed: { name: '塞满了', icon: '💩', quiz: true },
};

/** 拷问换来的霉头（跟 quiz.js 的 HEXES 同名同 id） */
const HEX_META = {
  walk:   { name: '跟倒着走路一样', icon: '🚶' },
  blurry: { name: '糊眼', icon: '💦' },
  clumsy: { name: '湿手打滑', icon: '🫠' },
};

export function createUI(root, handlers = {}, opts = {}) {
  root.innerHTML = '';
  const screen = el('div', 'screen');
  root.appendChild(screen);

  let mode = '';
  let muted = false;
  let hud = null;            // play HUD 缓存（每关重建）
  let bootRef = null;        // boot 缓存
  let helpOpen = false;
  let hudVisible = true;
  // 标题页开场演出（main 注入 createTitleAttract 实例 + 屏幕脏污层；不注入则退化成静态标题）
  const attract = opts.attract || null;
  const splat = opts.splat || null;
  const audio = opts.audio || null;
  let titleRef = null;       // 标题页 DOM 句柄（每次 showTitle 重建）
  let captionTimer = 0;
  let markTimer = 0;
  let lastMark = null;       // 上一发的来路/形状（菜单上写"这一发：从哪来 · 什么样"）

  const call = (name, ...args) => {
    const fn = handlers[name];
    if (typeof fn !== 'function') return;
    try { fn(...args); } catch (err) { console.error('[ui] handler', name, err); }
  };

  /* ------------------------------ 清屏 ------------------------------ */
  function clear(nextMode) {
    screen.innerHTML = '';
    enterQuizEl = null;          // 节点已随 innerHTML 一起没了，引用不能留
    screen.className = 'screen screen-' + nextMode;
    mode = nextMode;
    hud = null;
    bootRef = null;
    titleRef = null;
    clearTimeout(markTimer);
    helpOpen = false;
    root.classList.remove('is-playing');
    if (nextMode === 'play') root.classList.add('is-playing');
  }

  /* ------------------------------ 按钮 ------------------------------ */
  function mkBtn(cls, markup, onClick) {
    const b = el('button', 'clickable btn ' + cls);
    b.type = 'button';
    b.innerHTML = markup;
    b.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      try { onClick?.(); } catch (err) { console.error('[ui] button', err); }
    });
    return b;
  }

  const muteMarkup = () => `<span class="btn-main">音效</span><span class="btn-sub mono" data-mute-label>${muted ? 'OFF / 关' : 'ON / 开'}</span>`;

  /* ==========================================================================
   * BOOT —— 伪加载
   * ======================================================================== */
  function showBoot() {
    clear('boot');
    screen.innerHTML = `
      <div class="boot">
        <div class="boot-grid" aria-hidden="true"></div>
        <div class="boot-top">
          <div class="brand-mark"><i class="brand-dot"></i> DSD <span class="dim">/ DOWNTOWN SEWER DIVISION</span></div>
          <div class="build-tag mono">ZERO-DEPENDENCY BUILD · 1600×900</div>
        </div>
        <div class="boot-core">
          <div class="boot-eyebrow mono">A DEEP SEA DELUGE PRODUCTION</div>
          <div class="boot-logo">粪涌向前</div>
          <div class="boot-en">DEEP SEA DELUGE</div>
          <div class="boot-rule"><i></i><span>正在初始化喷屎引擎</span><i></i></div>
          <div class="boot-bar">
            <div class="boot-bar-fill"></div>
            <div class="boot-bar-scan"></div>
            <i class="boot-tick t0"></i><i class="boot-tick t1"></i><i class="boot-tick t2"></i><i class="boot-tick t3"></i>
          </div>
          <div class="boot-meta">
            <span class="boot-step">正在加载 8K 有机材质……其实没有</span>
            <span class="boot-pct mono">0%</span>
          </div>
          <div class="boot-tip mono" aria-hidden="true">「吃得越多，喷得越炸，也越沉。」</div>
        </div>
        <div class="boot-bot">
          <span>© 2026 下水道文娱 · 本作纯属玩梗，请勿在现实水坝里喷射</span>
          <span class="mono">v1.0.0 “终于喷出来了”</span>
        </div>
      </div>`;
    bootRef = {
      fill: screen.querySelector('.boot-bar-fill'),
      pct: screen.querySelector('.boot-pct'),
      step: screen.querySelector('.boot-step'),
      lastPct: -1,
      lastStep: -1,
    };
  }

  function updateBoot(game) {
    if (!bootRef) return;
    const t = clamp((game?.sceneT ?? 0) / BOOT_SECONDS, 0, 1);
    const eased = 1 - Math.pow(1 - t, 3);
    const p = Math.min(100, Math.round(eased * 100));
    if (p !== bootRef.lastPct) {
      bootRef.fill.style.width = p + '%';
      bootRef.pct.textContent = p + '%';
      bootRef.lastPct = p;
    }
    const si = Math.min(BOOT_STEPS.length - 1, Math.floor((p / 100) * BOOT_STEPS.length));
    if (si !== bootRef.lastStep) {
      bootRef.step.textContent = BOOT_STEPS[si];
      bootRef.lastStep = si;
    }
  }

  /* ==========================================================================
   * TITLE —— 大标题 + 菜单
   * ======================================================================== */
  function showTitle() {
    clear('title');
    helpOpen = false;
    screen.innerHTML = `
      <div class="title-screen">
        <div class="title-shade"></div>
        <div class="title-vignette" aria-hidden="true"></div>
        <div class="title-warn" aria-hidden="true">
          <span class="tw-tape"></span><span class="tw-tape b"></span>
          <span class="tw-text">⚠ 前方高能 · 有人窜稀 <em class="mono">PIPE OVERFLOW</em></span>
        </div>
        <div class="title-top">
          <div class="brand-line"><i class="brand-dot"></i> DSD <span class="dim">/ 下水道文娱</span></div>
          <div class="title-meta mono">VER 2.1.0 · 3D CHASE CAM</div>
        </div>
        <div class="title-hero">
          <div class="title-kicker"><i></i> 国产3A · 喷屎游泳竞速 <i></i></div>
          <h1 class="game-title" data-text="粪涌向前">粪涌向前</h1>
          <div class="title-en">DEEP<span class="thin">SEA</span>DELUGE</div>
          <div class="title-tagline">吃得越多，喷得越炸，也越沉。</div>
        </div>
        <div class="title-caption" aria-live="polite"></div>
        <div class="title-mark mono" aria-hidden="true"></div>
        <button class="clickable title-wipe" type="button" title="糊成这样了？点我擦一下"><span>✋</span>擦一把</button>
        <div class="title-menu"></div>
        <div class="title-side">
          <div class="side-label mono">CAMPAIGN · 三关</div>
          <div class="side-levels">臭水大坝 · 生鲜市场 · 马桶神殿</div>
          <div class="side-quote">“万物终将归于马桶。”</div>
          <div class="side-credit mono">WEBGL 3D · WEBAUDIO · 0 依赖</div>
        </div>
        <div class="title-watermark mono" aria-hidden="true">DELUGE</div>
        <div class="help-card">
          <div class="help-head">
            <span>操作说明 <em class="mono">CONTROLS</em></span>
            <button class="clickable help-close" type="button" aria-label="关闭">×</button>
          </div>
          <div class="help-rows">
            <div class="help-row"><span class="keys"><kbd>←</kbd><kbd>→</kbd></span><span>左右走位</span></div>
            <div class="help-row"><span class="keys"><kbd>↑</kbd><kbd>↓</kbd></span><span>上浮 / 下潜</span></div>
            <div class="help-row"><span class="keys"><kbd class="wide">空格</kbd></span><span>按住喷射 —— 消耗粪能，体型越大冲得越猛</span></div>
            <div class="help-row"><span class="keys"><kbd>P</kbd><kbd>Esc</kbd></span><span>暂停</span></div>
            <div class="help-row"><span class="keys"><kbd>M</kbd></span><span>静音</span></div>
            <div class="help-row"><span class="keys"><kbd>F</kbd></span><span>全屏</span></div>
          </div>
          <div class="help-tips">
            <p>· 连吃叠倍率，最高 ×3；吃到发光的东西有惊喜。</p>
            <p>· 粪能空了就喷不动 —— 吃，就是一切。</p>
            <p>· 撞礁石、电鳗掉血；净化网会抽干你的粪能。</p>
            <p>· Boss 张嘴时对着嘴喷，才算真正伤害。</p>
          </div>
        </div>
      </div>`;

    // ---- 开场演出所需的 DOM 句柄（每次重进标题页都重绑） ----
    titleRef = {
      screen,
      mark: screen.querySelector('.title-mark'),
      wipeBtn: screen.querySelector('.title-wipe'),
      hero: screen.querySelector('.title-hero'),
      warn: screen.querySelector('.title-warn'),
      caption: screen.querySelector('.title-caption'),
      menuEl: screen.querySelector('.title-menu'),
      side: screen.querySelector('.title-side'),
    };
    screen.classList.add('is-charging');
    screen.classList.remove('is-slammed', 'is-menu', 'is-second');
    screen.querySelectorAll('.title-hero, .title-menu, .title-side').forEach((n) => n.classList.add('boot-hidden'));
    // hero 单独处理：走 heroCharge / heroSlam 两段动画（见 ui.css）
    titleRef.hero.classList.remove('boot-hidden');

    // 减少动态 / ?replay=1：已看过开场 → 直接高潮，不再从头冲一次
    const reduce = (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches)
      || /(?:^|[?&])motion=reduce(?:&|$)/.test(location.search);
    const replay = /(?:^|[?&])replay=1(?:&|$)/.test(location.search) || sessionStorage.getItem('fyyx.introSeen') === '1';
    try { sessionStorage.setItem('fyyx.introSeen', '1'); } catch { /* file:// 可能没有 */ }
    attract?.begin({ reduce, replay });

    const menu = screen.querySelector('.title-menu');
    const start = mkBtn('btn-primary btn-lg', '<span class="btn-main">开始游戏</span><span class="btn-sub mono">SELECT SWIMMER · ENTER</span>', () => { attract?.dismiss(); call('onCustomize'); });
    const tut = mkBtn('', '<span class="btn-main">新手教程</span><span class="btn-sub mono">TUTORIAL</span>', () => { attract?.dismiss(); call('onTutorial'); });
    const help = mkBtn('', '<span class="btn-main">操作说明</span><span class="btn-sub mono">HOW TO PLAY</span>', () => {
      helpOpen = !helpOpen;
      screen.classList.toggle('help-open', helpOpen);
    });
    const mute = mkBtn('', muteMarkup(), () => { call('onToggleMute'); attract?.dismiss?.(); });
    const sprintBtn = mkBtn('btn-run', '<span class="btn-main">勇闯下水道</span><span class="btn-tag mono">60S</span>', () => { attract?.dismiss(); call('onSprint'); });
    menu.appendChild(sprintBtn);
    menu.appendChild(start);
    menu.appendChild(tut);
    const row = el('div', 'menu-row');
    row.appendChild(help);
    row.appendChild(mute);
    menu.appendChild(row);
    const note = el('div', 'menu-note mono');
    note.textContent = 'ENTER / 点击开始 · 零外部素材 · 100% 现场合成';
    menu.appendChild(note);
    // 开头 3 秒点菜单不会误触（正在炸）
    if (!replay && !reduce) menu.style.pointerEvents = 'none';
    else screen.classList.add('is-slammed', 'is-menu');

    titleRef.wipeBtn?.addEventListener('click', () => wipeFace());
    screen.querySelector('.help-close')?.addEventListener('click', () => {
      helpOpen = false;
      screen.classList.remove('help-open');
    });
  }

  /* ---------------- 开场演出：脚本落地（被 main 每帧 update 驱动） ---------------- */
  /** 这一发砸在屏幕的哪儿（titleAttract 每发给的 strike，0~1 归一化坐标） */
  function titleStrike() {
    const st = attract?.state?.strike;
    if (!st) return { x: 0.5, y: 0.42, from: 'front' };
    return st;
  }

  /** 按来路把"一股屎"从对应屏幕边冲向砸点 */
  function streamFor(strike) {
    const tx = strike.x * 1600;
    const ty = strike.y * 900;
    if (!splat?.stream) return;
    if (strike.from === 'left') splat.stream(-80, ty + 120, tx, ty, 1.4);
    else if (strike.from === 'right') splat.stream(1680, ty + 120, tx, ty, 1.4);
    else if (strike.from === 'below') splat.stream(tx + 120, 980, tx, ty, 1.6);
    else splat.stream(800, 470, tx, ty, 1.4);
  }

  function playTitleEvent(b) {
    const r = titleRef;
    if (!r) return;
    const strike = titleStrike();
    r.warn.style.setProperty('--sx', `${(strike.x * 100).toFixed(1)}%`);
    r.warn.style.setProperty('--sy', `${(strike.y * 100).toFixed(1)}%`);
    switch (b.kind) {
      case 'warn': {
        r.screen.classList.add('is-charging');
        break;
      }
      case 'impact': {
        // 糊脸：一股屎从来路冲向砸点 → 整屏泼开
        streamFor(strike);
        splat?.faceFull?.(1, strike);
        audio?.playEvent?.({ type: 'titleBlast', power: 1, lane: strike.from });
        r.warn.classList.remove('hit');
        void r.warn.offsetWidth;
        r.warn.classList.add('hit');
        r.screen.classList.remove('is-charging', 'is-second');
        break;
      }
      case 'slam': {
        r.hero.classList.remove('hero-charge');
        r.hero.classList.add('hero-slam');
        r.screen.classList.add('is-slammed');
        r.menuEl.style.pointerEvents = '';
        break;
      }
      case 'menu': {
        r.screen.classList.add('is-menu');
        r.screen.querySelectorAll('.boot-hidden').forEach((n) => n.classList.remove('boot-hidden'));
        r.menuEl.querySelector('.btn-primary')?.classList.add('menu-zoom');
        break;
      }
      case 'second': {
        // 补喷：直接糊观众一脸（这次没喷到屏幕，喷到了你），砸点也是随机的
        splat?.faceFull?.(0.85, strike);
        audio?.playEvent?.({ type: 'titleBlast', power: 0.7, lane: strike.from });
        r.screen.classList.remove('is-second');
        void r.screen.offsetWidth;
        r.screen.classList.add('is-second');
        markShot();
        break;
      }
      case 'caption': {
        showCaption(b.text);
        break;
      }
      default: break;
    }
  }

  /** 屏幕上角写清"这一发"：从哪来 · 什么样 · 几发 */
  function markShot() {
    const r = titleRef;
    const sh = attract?.shot;
    if (!r || !sh) return;
    const phase = attract.state.phase;
    if (phase !== 'hit' && phase !== 'hype') return;   // 冲刺中先不剧透，糊完才挂牌
    const laneName = sh.laneLabel ?? '';
    r.mark.textContent = `#${String(sh.n).padStart(2, '0')} · ${laneName} · ${sh.formLabel ?? ''}`;
    r.mark.classList.add('show');
    r.wipeBtn.classList.add('show');
    clearTimeout(markTimer);
    markTimer = setTimeout(() => {
      r.mark?.classList.remove('show');
      r.wipeBtn?.classList.remove('show');
    }, 4200);
    lastMark = sh;
  }

  /** 糊成这样了？点一下，抬手抹一把（屎被抹开，露出一点视线） */
  function wipeFace() {
    if (!splat?.wipe) return;
    const st = attract?.state?.strike || { x: 0.5, y: 0.45 };
    splat.wipe(st.x * 1600 + 40, st.y * 900 - 40);
    splat.faceFull?.(0.25, st);        // 抹的时候又多了一点
    titleRef?.wipeBtn?.classList.remove('show');
    titleRef?.mark?.classList.remove('show');
  }

  function showCaption(text) {
    const r = titleRef;
    if (!r) return;
    r.caption.textContent = text;
    // 冲刺阶段（还没糊脸）的台词放顶部，别挡着扑过来的那泡
    r.caption.classList.toggle('top', !!(attract && attract.state.charge?.on && attract.state.charge.t < 0));
    r.caption.classList.remove('show');
    // 强制重排以重播动画
    void r.caption.offsetWidth;
    r.caption.classList.add('show');
    clearTimeout(captionTimer);
    captionTimer = setTimeout(() => r.caption?.classList.remove('show'), 1500);
  }

  function updateTitleAttract(game, dt) {
    // 离开标题页时收尾（相机 FOV / 3D 演出 / 字幕定时器一起复位）
    if (mode !== 'title' || !titleRef) {
      clearTimeout(captionTimer);
      game.titleCharge = { on: false, t: 0, recoil: 0, hype: false };
      return;
    }
    if (!attract) return;
    const evs = attract.update(dt);   // 注意：update() 本身就是取走事件（内部已经清空）
    if (evs.length) {
      for (const b of evs) playTitleEvent(b);
      // 音效挂在这里一起发
      // 冲击音在 playTitleEvent 里按"来路"发（左/右/下/正面音像不同），这里只处理低鸣
      if (evs.some((b) => b.kind === 'warn')) audio?.playEvent?.({ type: 'titleRumble', dur: 1.3 });
    }
    // 调试 seek / 换发之后，标记要跟着当前这一发（不靠事件也能对上）
    const cur = attract.shot;
    if (cur && (!lastMark || lastMark.n !== cur.n)) markShot();
    // 冲刺阶段：标题先被压扁/悬着，等着糊脸
    const c = attract.state.charge;
    if (c?.on && c.t < 0) titleRef.screen.classList.add('is-charging');
    // 预告「再喷一发」的进度条
    if (titleRef.warn) titleRef.warn.style.setProperty('--charge', String(Math.max(0, Math.min(1, c?.on ? (c.t + 2.2) / 2.2 : 0))));
    // 3D 演出交给渲染层
    game.titleCharge = attract.state.charge;
  }

  /* ==========================================================================
   * INTRO —— 开场电影卡（上下黑边）
   * ======================================================================== */
  function showIntro(level) {
    clear('intro');
    const lv = level ?? LEVELS[0];
    const idx = lv.index ?? 0;
    screen.style.setProperty('--accent', lv.accent || PALETTE.gold);
    screen.innerHTML = `
      <div class="cine-bar top"></div>
      <div class="cine-bar bottom"></div>
      <div class="cine-index mono">CHAPTER ${pad2(idx + 1)} <span>/ ${pad2(LEVELS.length)}</span></div>
      <div class="intro-watermark mono" aria-hidden="true">${pad2(idx + 1)}</div>
      <div class="intro-card">
        <div class="intro-kicker">第 ${idx + 1} 关 · ${esc(THEME_LABEL[lv.theme] ?? '未知水域')}</div>
        <h2 class="intro-name">${esc(lv.name)}</h2>
        <div class="intro-en mono">${esc(lv.enName)}</div>
        <div class="intro-rule"><i></i></div>
        <div class="intro-objective">
          <span class="lab">任务目标</span>
          <span class="val">${esc(lv.objective)}</span>
        </div>
        <div class="intro-lines">
          ${(lv.intro ?? []).map((line, i) => `<p style="--d:${i}">${esc(line)}</p>`).join('')}
        </div>
        <div class="intro-tagline">“${esc(lv.tagline ?? '')}”</div>
        <div class="intro-tip"><span class="tip-mark mono">TIP</span>${esc(lv.tip ?? '')}</div>
        <div class="intro-hint"><span class="blink">按 ENTER / 空格 出发</span><span class="dim mono">自动 3 秒后开始</span></div>
      </div>`;
  }

  /* ==========================================================================
   * PLAY HUD
   * ======================================================================== */
  function showPlay(game) {
    clear('play');
    hudVisible = true;
    const lv = game?.level ?? LEVELS[0];
    const w = game?.world;
    const battle = !!w?.boss;
    screen.style.setProperty('--accent', lv.accent || PALETTE.gold);

    const segs = Array.from({ length: FUEL_SEGS }, () => '<i></i>').join('');
    const rivalDots = (w?.rivals ?? []).map((r, i) => `<i class="track-dot rival r${i}" style="--rc:${r.color}" data-i="${i}"></i>`).join('');

    screen.innerHTML = `
      <div class="hud">
        <section class="hud-panel hud-fuel">
          <div class="hud-row">
            <span class="hud-label">粪能 <em>FUEL</em></span>
            <span class="hud-big mono"><b class="fuel-num">0</b><em class="fuel-max">/${PHYS.FUEL_MAX}</em></span>
          </div>
          <div class="seg-bar fuel-segs">${segs}</div>
          <div class="hud-row hud-sub">
            <span class="hud-mini-label">HP</span>
            <div class="thin-bar hp-bar"><i class="thin-fill hp-fill"></i></div>
            <span class="hp-num mono">${PHYS.HP_MAX}</span>
          </div>
          <div class="hud-row hud-sub hud-oxygen">
            <span class="hud-mini-label">O₂</span>
            <div class="thin-bar o2-bar"><i class="thin-fill o2-fill"></i></div>
            <span class="o2-num mono">100</span>
          </div>
          <div class="hud-corner"></div>
        </section>

        <section class="hud-panel hud-bulk">
          <div class="hud-row">
            <span class="hud-label">体型 <em>BULK</em></span>
            <span class="hud-mid mono"><b class="bulk-pct">0</b>%</span>
          </div>
          <div class="thin-bar bulk-bar"><i class="thin-fill bulk-fill"></i></div>
          <div class="bulk-note">吃得越多，喷得越猛，也越沉</div>
          <div class="upgrade-line mono"></div>
          <div class="quiz-load-line mono"></div>
          <div class="hud-corner"></div>
        </section>

        <section class="hud-track">
          <div class="track-head">
            <span class="track-level">${lv.tutorial ? '新手教程' : `第 ${(lv.index ?? 0) + 1} 关`} · ${esc(lv.name)}</span>
            <span class="track-place mono">1 / ${(w?.rivals?.length ?? 0) + 1}</span>
          </div>
          <div class="track-bar">
            <i class="track-flag start">起</i>
            <i class="track-flag finish">${battle ? 'BOSS' : '终'}</i>
            <div class="track-line"><i class="track-line-fill"></i></div>
            <i class="track-dot player" style="--rc:#ffd76a"></i>
            ${rivalDots}
          </div>
        </section>

        <section class="hud-right">
          <div class="score-block">
            <div class="hud-label">得分 <em>SCORE</em></div>
            <div class="score-num mono">0</div>
          </div>
          <div class="right-rows">
            <div class="right-row"><span>用时 <em>TIME</em></span><b class="time-num mono">0:00.0</b></div>
            <div class="right-row"><span>名次 <em>RANK</em></span><b class="place-num mono">1 / ${(w?.rivals?.length ?? 0) + 1}</b></div>
            <div class="right-row"><span>视角 <em>CAM</em></span><b class="cam-mode mono">近景</b></div>
          </div>
        </section>

        <section class="hud-combo" hidden>
          <span class="combo-x mono">×1.0</span>
          <span class="combo-lbl">连吃</span>
          <b class="combo-n mono">0</b>
        </section>

        <section class="boss-hud" hidden>
          <div class="boss-hud-top">
            <span class="boss-hud-name">${esc(w?.boss?.name ?? '')}</span>
            <span class="boss-phase mono">蓄势</span>
          </div>
          <div class="boss-hud-bar"><i class="boss-hud-fill"></i></div>
          <div class="boss-hud-bot">
            <span class="boss-hp-num mono">--</span>
            <span class="boss-hud-en mono">${esc(w?.boss?.enName ?? '')}</span>
          </div>
        </section>

        <div class="overdrive" hidden><b>超载喷射</b><span class="mono">OVERDRIVE</span></div>

        <div class="hud-hint">
          <div class="hint-title">操作 <em class="mono">CONTROLS</em></div>
          <div class="hint-row"><kbd>←</kbd><kbd>→</kbd><span>左右游</span></div>
          <div class="hint-row"><kbd>↑</kbd><kbd>↓</kbd><span>上浮下潜</span></div>
          <div class="hint-row"><kbd class="wide">空格</kbd><span>按住喷射</span></div>
          <div class="hint-row"><kbd>C</kbd><span>切换视角</span><kbd>M</kbd><span>静音</span></div>
          <div class="hint-row"><kbd>P</kbd><kbd>Esc</kbd><span>暂停</span></div>
        </div>
      </div>

      <div class="fx">
        <div class="board floaters"></div>
        <div class="combo-banner"></div>
        <div class="flavor"></div>
        <div class="phase-alert"></div>
        <div class="hit-vignette"></div>
        <div class="toast-layer"></div>
      </div>`;

    hud = {
      root: screen.querySelector('.hud'),
      fuelPanel: screen.querySelector('.hud-fuel'),
      fuelNum: screen.querySelector('.fuel-num'),
      fuelSegs: Array.from(screen.querySelectorAll('.fuel-segs i')),
      hpFill: screen.querySelector('.hp-fill'),
      hpNum: screen.querySelector('.hp-num'),
      o2Fill: screen.querySelector('.o2-fill'),
      o2Num: screen.querySelector('.o2-num'),
      o2Row: screen.querySelector('.hud-oxygen'),
      upgradeLine: screen.querySelector('.upgrade-line'),
      quizLoadLine: screen.querySelector('.quiz-load-line'),
      camLabel: screen.querySelector('.cam-mode'),
      bulkPanel: screen.querySelector('.hud-bulk'),
      bulkFill: screen.querySelector('.bulk-fill'),
      bulkPct: screen.querySelector('.bulk-pct'),
      trackFill: screen.querySelector('.track-line-fill'),
      playerDot: screen.querySelector('.track-dot.player'),
      rivalDots: Array.from(screen.querySelectorAll('.track-dot.rival')),
      trackPlace: screen.querySelector('.track-place'),
      scoreNum: screen.querySelector('.score-num'),
      timeNum: screen.querySelector('.time-num'),
      placeNum: screen.querySelector('.place-num'),
      combo: screen.querySelector('.hud-combo'),
      comboN: screen.querySelector('.combo-n'),
      comboX: screen.querySelector('.combo-x'),
      bossHud: screen.querySelector('.boss-hud'),
      bossName: screen.querySelector('.boss-hud-name'),
      bossEn: screen.querySelector('.boss-hud-en'),
      bossPhase: screen.querySelector('.boss-phase'),
      bossFill: screen.querySelector('.boss-hud-fill'),
      bossNum: screen.querySelector('.boss-hp-num'),
      overdrive: screen.querySelector('.overdrive'),
      hint: screen.querySelector('.hud-hint'),
      hintFaded: false,
      game,
      tutorialCard: null,
      floaters: screen.querySelector('.floaters'),
      comboBanner: screen.querySelector('.combo-banner'),
      flavor: screen.querySelector('.flavor'),
      phaseAlert: screen.querySelector('.phase-alert'),
      hitVig: screen.querySelector('.hit-vignette'),
      cache: {
        fuel: -1, fuelSegs: -1, hp: -1, bulk: -1, prog: -1, rp: [],
        score: -1, time: '', place: -1, bossOn: null, bossHp: -1,
        phase: '', comboN: -1, od: null,
      },
    };
    if (!hudVisible) hud.root.classList.add('hud-off');
    attachTutorialCard(game);
    // 首帧先刷一次，避免出现 0 值空窗
    updatePlay(game);
  }

  function updatePlay(game) {
    const h = hud;
    if (!h || !game) return;
    const p = game.player;
    if (!p) return;
    const w = game.world;
    const c = h.cache;

    /* ---- 粪能 ---- */
    if (typeof p.fuel === 'number') {
      const fuel = clamp(Math.round(p.fuel), 0, PHYS.FUEL_MAX);
      if (fuel !== c.fuel) {
        h.fuelNum.textContent = fuel;
        const active = Math.ceil((fuel / PHYS.FUEL_MAX) * FUEL_SEGS);
        if (active !== c.fuelSegs) {
          for (let i = 0; i < FUEL_SEGS; i++) h.fuelSegs[i].classList.toggle('on', i < active);
          c.fuelSegs = active;
        }
        h.fuelPanel.classList.toggle('low', fuel < 20);
        c.fuel = fuel;
      }
    }

    /* ---- HP ---- */
    if (typeof p.hp === 'number') {
      const hpPct = clamp((p.hp / PHYS.HP_MAX) * 100, 0, 100);
      const hpRound = Math.round(hpPct);
      if (hpRound !== c.hp) {
        h.hpFill.style.width = hpRound + '%';
        h.hpNum.textContent = Math.max(0, Math.round(p.hp));
        h.fuelPanel.classList.toggle('hurt', hpRound < 35);
        c.hp = hpRound;
      }
    }

    /* ---- 氧气 / 换气 ---- */
    if (typeof p.oxygen === 'number') {
      const o2 = clamp(Math.round(p.oxygen), 0, 100);
      if (o2 !== c.o2) {
        h.o2Fill.style.width = o2 + '%';
        h.o2Num.textContent = o2;
        h.o2Row.classList.toggle('low', o2 < 25);
        c.o2 = o2;
      }
    }
    /* ---- 词条 ---- */
    if (h.upgradeLine) {
      const ups = game.upgrades || {};
      const key = JSON.stringify(ups);
      if (key !== c.upgrades) {
        const parts = Object.keys(ups).filter((k) => ups[k] > 0).map((k) => {
          const def = UPGRADE_META[k];
          return def ? `${def.icon}${def.name}×${ups[k]}` : '';
        }).filter(Boolean);
        h.upgradeLine.textContent = parts.length ? `词条 ${parts.join(' ')}` : '';
        c.upgrades = key;
      }
    }

    /* ---- 拷问换来的币：加成和霉头都列出来，挂在体型面板下面 ---- */
    if (h.quizLoadLine) {
      const ups = game.upgrades || {};
      const hexes = game.hexes || {};
      const key = Object.keys(ups).filter((k) => ups[k] > 0 && UPGRADE_META[k]?.quiz).join(',')
        + '|' + Object.keys(hexes).filter((k) => hexes[k] > 0).join(',');
      if (key !== c.quizLoad) {
        const bits = [];
        for (const k of Object.keys(ups)) {
          const meta = UPGRADE_META[k];
          if (meta && meta.quiz && ups[k] > 0) bits.push(`<b class="good">${meta.icon}${esc(meta.name)}</b>`);
        }
        for (const k of Object.keys(hexes)) {
          const meta = HEX_META[k];
          if (meta && hexes[k] > 0) bits.push(`<b class="bad">${meta.icon}${esc(meta.name)}</b>`);
        }
        h.quizLoadLine.innerHTML = bits.length ? `<span class="ql-label">嘴给的</span>${bits.join('')}` : '';
        h.quizLoadLine.classList.toggle('on', bits.length > 0);
        c.quizLoad = key;
      }
    }

    if (h.camLabel) {
      const cam = (game.settings && game.settings.camera) || 'near';
      if (cam !== c.cam) {
        h.camLabel.textContent = cam === 'far' ? '远景' : cam === 'fp' ? '第一人称' : cam === 'side' ? '侧视' : '近景';
        c.cam = cam;
      }
    }

    /* ---- 体型 ---- */
    if (typeof p.bulk === 'number') {
      const bulkPct = clamp(Math.round(p.bulk * 100), 0, 100);
      if (bulkPct !== c.bulk) {
        h.bulkFill.style.width = bulkPct + '%';
        h.bulkPct.textContent = bulkPct;
        h.bulkPanel.classList.toggle('over', bulkPct >= 82);
        c.bulk = bulkPct;
      }
    }

    /* ---- 赛道进度（玩家 + 对手 + 终点 / Boss） ---- */
    const boss = w?.boss;
    const bossOn = !!(boss && boss.active && !boss.dead);
    const denom = bossOn ? Math.max(1, boss.x) : Math.max(1, w?.finishX ?? 1);
    const prog = clamp(p.x / denom, 0, 1);
    const progKey = Math.round(prog * 1000);
    if (progKey !== c.prog) {
      h.trackFill.style.width = pct(prog);
      h.playerDot.style.left = pct(prog);
      c.prog = progKey;
    }
    const rivals = w?.rivals ?? [];
    for (let i = 0; i < h.rivalDots.length; i++) {
      const r = rivals[i];
      const rp = r ? clamp(r.x / denom, 0, 1) : 0;
      const key = Math.round(rp * 1000);
      if (c.rp[i] !== key) {
        h.rivalDots[i].style.left = pct(rp);
        c.rp[i] = key;
      }
    }

    /* ---- 分数 / 时间 / 名次 ---- */
    const score = Math.round(game.score || 0);
    if (score !== c.score) {
      h.scoreNum.textContent = formatNum(score);
      c.score = score;
    }
    const timeTxt = formatTime(game.time || 0);
    if (timeTxt !== c.time) {
      h.timeNum.textContent = timeTxt;
      c.time = timeTxt;
    }
    let ahead = 0;
    for (const r of rivals) if (r.x > p.x) ahead++;
    const place = 1 + ahead;
    if (place !== c.place) {
      const total = rivals.length + 1;
      const txt = place + ' / ' + total;
      h.placeNum.textContent = txt;
      h.trackPlace.textContent = txt;
      c.place = place;
    }

    /* ---- Boss 血条 / 阶段 ---- */
    if (bossOn !== c.bossOn) {
      h.bossHud.hidden = !bossOn;
      if (bossOn) {
        h.bossName.textContent = boss.name;
        h.bossEn.textContent = boss.enName ?? '';
      }
      c.bossOn = bossOn;
    }
    if (bossOn) {
      const ratio = clamp(boss.hp / Math.max(1, boss.hpMax), 0, 1);
      const hpKey = Math.round(ratio * 500);
      if (hpKey !== c.bossHp) {
        h.bossFill.style.width = pct(ratio);
        h.bossNum.textContent = Math.max(0, Math.ceil(boss.hp)) + ' / ' + boss.hpMax;
        h.bossHud.classList.toggle('rage', ratio <= 0.3);
        c.bossHp = hpKey;
      }
      const ph = boss.phase ?? 'idle';
      if (ph !== c.phase) {
        h.bossPhase.textContent = BOSS_PHASE_TEXT[ph] ?? ph;
        h.bossHud.classList.toggle('phase-hot', ph === 'suck' || ph === 'jets');
        c.phase = ph;
      }
    }

    /* ---- 连吃 ---- */
    const comboN = p.combo | 0;
    if (comboN >= 3) {
      if (comboN !== c.comboN) {
        const mult = Math.min(SCORE.COMBO_MAX, 1 + SCORE.COMBO_STEP * (comboN - 1));
        h.combo.hidden = false;
        h.comboN.textContent = comboN;
        h.comboX.textContent = '×' + mult.toFixed(1);
        c.comboN = comboN;
      }
    } else if (!h.combo.hidden) {
      h.combo.hidden = true;
      c.comboN = -1;
    }

    /* ---- 超载 ---- */
    const od = p.overdrive > 0;
    if (od !== c.od) {
      h.overdrive.hidden = !od;
      c.od = od;
    }

    /* ---- 操作提示 6 秒淡出 ---- */
    if (!h.hintFaded && (w?.elapsed ?? 0) > HINT_FADE_AT) {
      h.hint.classList.add('faded');
      h.hintFaded = true;
    }
  }

  /* ==========================================================================
   * PAUSE
   * ======================================================================== */
  function showPause(game) {
    clear('pause');
    const lv = game?.level ?? LEVELS[0];
    const t = formatTime(game?.time ?? 0);
    const score = formatNum(game?.score ?? 0);
    screen.innerHTML = `
      <div class="pause-screen">
        <div class="pause-scan" aria-hidden="true"></div>
        <div class="pause-panel">
          <div class="pause-eyebrow mono">PAUSED · 暂停中</div>
          <h2 class="pause-title">憋、憋住。</h2>
          <div class="pause-sub">
            第 ${(lv.index ?? 0) + 1} 关 · ${esc(lv.name)}
            <span class="dim">｜ 用时 <b class="mono">${t}</b> ｜ 得分 <b class="mono">${score}</b></span>
          </div>
          <div class="pause-btns"></div>
          <div class="pause-note mono">按 P / ESC 继续 · ENTER 也可</div>
        </div>
      </div>`;

    const box = screen.querySelector('.pause-btns');
    box.appendChild(mkBtn('btn-primary', '<span class="btn-main">继续游戏</span><span class="btn-sub mono">RESUME</span>', () => call('onResume')));
    box.appendChild(mkBtn('', '<span class="btn-main">重开本关</span><span class="btn-sub mono">RESTART</span>', () => call('onRestart')));
    box.appendChild(mkBtn('', '<span class="btn-main">回到标题</span><span class="btn-sub mono">TITLE</span>', () => call('onTitle')));
    box.appendChild(mkBtn('', '<span class="btn-main">切换视角</span><span class="btn-sub mono">CAMERA · C</span>', () => call('onToggleCamera')));
    box.appendChild(mkBtn('', muteMarkup(), () => call('onToggleMute')));
  }

  /* ==========================================================================
   * RESULTS —— 结算
   * ======================================================================== */
  function showResults(result, game) {
    clear('results');
    const r = result ?? {};
    const idx = r.levelIndex ?? game?.levelIndex ?? 0;
    const lv = LEVELS[idx] ?? LEVELS[0];
    const rating = r.rating ?? { key: '—', label: '完赛', color: PALETTE.gold };
    const stats = r.stats ?? game?.stats ?? {};
    const time = r.time ?? game?.time ?? 0;
    const place = r.place ?? 1;
    const total = r.totalRacers ?? 1;
    const ranking = Array.isArray(r.ranking) && r.ranking.length
      ? r.ranking
      : [{ rank: 1, name: '你', isPlayer: true, timeText: formatTime(time), eaten: stats.eaten ?? 0, color: PALETTE.gold }];

    // —— 裤衩子报告 ——
    const brief = stats.brief ?? { wear: 0, lost: false, liters: stats.sprayedLiters ?? 0 };
    const wear = clamp(Number(brief.wear) || 0, 0, 1);
    const briefPct = Math.round((1 - wear) * 100);
    let briefTitle = '原味出厂·连个屎点都没有';
    let briefDesc = '裤衩子比脸还干净。兄弟你这一局到底喷没喷？';
    let briefTier = 'SSS 出厂级';
    let briefMood = 'clean';
    if (brief.lost || wear >= 0.999) {
      briefTitle = '光腚战神·裸奔形态已解锁';
      briefDesc = '裤衩子当场阵亡，镜头已紧急打码：下海直接裸泳，抽象到没边。';
      briefTier = 'F 裸奔级';
      briefMood = 'lost';
    } else if (wear >= 0.8) {
      briefTitle = '开裆通风限定款';
      briefDesc = '物理透气、凉快到起飞，就是别转身——一转身全队沉默。';
      briefTier = 'C 开裆级';
      briefMood = 'torn';
    } else if (wear >= 0.5) {
      briefTitle = '伊拉克战损版';
      briefDesc = '开线起球，走两步掉渣，海鲜市场挂 9.9 都没人拍。';
      briefTier = 'B 战损级';
      briefMood = 'worn';
    } else if (wear >= 0.15) {
      briefTitle = '微瑕，不议价';
      briefDesc = '闲鱼九成新仅试穿，味儿有点冲，介意勿拍。';
      briefTier = 'A 微瑕级';
      briefMood = 'dirty';
    }

    // —— 审问报告：这局被问了几道、认了几次、赖了几次 ——
    const quiz = stats.quiz ?? null;
    const quizAsked = quiz?.asked ?? 0;
    const quizYes = quiz?.yes ?? 0;
    const quizNo = quiz?.no ?? 0;
    const quizNet = quiz?.net ?? 0;
    let quizTitle = '一局没被问，运气不错';
    let quizTier = '躲过一劫';
    let quizMood = 'clean';
    if (quizAsked > 0) {
      const rate = quizYes / quizAsked;
      if (rate >= 0.9) { quizTitle = '脸皮厚过隧道顶'; quizTier = '全认战神'; quizMood = 'shameless'; }
      else if (rate <= 0.1) { quizTitle = '嘴比钢门还硬'; quizTier = '死不认账'; quizMood = 'stubborn'; }
      else if (quizNet >= 40) { quizTitle = '它在你这儿吃了亏'; quizTier = '谈判高手'; quizMood = 'winner'; }
      else if (quizNet <= -40) { quizTitle = '被它按在地上问'; quizTier = '全交代了'; quizMood = 'lost'; }
      else { quizTitle = '半认半赖，油滑得很'; quizTier = '老油条'; quizMood = 'sly'; }
    }
    const quizWorst = quiz?.worst;

    screen.style.setProperty('--accent', rating.color || PALETTE.gold);
    screen.innerHTML = `
      <div class="results-screen${quizAsked > 0 ? ' has-quiz' : ''}">
        <div class="res-grid-bg" aria-hidden="true"></div>
        <div class="res-card">
          <header class="res-head">
            <div class="res-title-wrap">
              <div class="res-kicker mono">RACE COMPLETE · ${r.cause === 'boss' ? 'BOSS DOWN' : 'FINISH'}</div>
              <h2 class="res-level">${esc(r.levelName ?? lv.name)}</h2>
              <div class="res-sub">
                第 ${idx + 1} 关 / 共 ${LEVELS.length} 关
                <span class="dim">· 全程 <b class="mono">${formatTime(time)}</b></span>
              </div>
              <div class="campaign-dots">
                ${LEVELS.map((_, i) => `<i class="${i < idx ? 'done' : i === idx ? 'cur' : ''}"></i>`).join('')}
              </div>
            </div>
            <div class="res-place">
              <span class="mono">RANK</span>
              <b class="mono">#${place}</b>
              <em>/ ${total}</em>
            </div>
          </header>

          <div class="res-main">
            <div class="rating-block">
              <div class="rating-ring" aria-hidden="true"></div>
              <div class="rating-key">${esc(rating.key)}</div>
              <div class="rating-label">${esc(rating.label)}</div>
              <div class="rating-bars" aria-hidden="true">
                ${[0, 1, 2, 3, 4].map((i) => `<i style="--i:${i}"></i>`).join('')}
              </div>
              <div class="rating-time mono">用时 ${formatTime(time)}</div>
            </div>

            <div class="stat-grid">
              ${statCell('用时 TIME', formatTime(time))}
              ${statCell('排名 RANK', place + ' / ' + total)}
              ${statCell('本关得分 SCORE', formatNum(r.baseScore ?? r.score ?? 0))}
              ${statCell('时间奖励 BONUS', '+' + formatNum(r.timeBonus ?? 0))}
              ${statCell('总得分 TOTAL', formatNum(r.score ?? 0))}
              ${statCell('吃到 EATEN', (stats.eaten ?? 0) + ' 份')}
              ${statCell('喷射 SPRAYED', (stats.sprayedLiters ?? 0) + ' 升')}
              ${statCell('最高连击 COMBO', '×' + (stats.maxCombo ?? 0))}
            </div>
          </div>

          <div class="brief-report ${brief.lost ? 'lost' : ''} ${briefMood}">
            <div class="brief-thumb">
              <span class="brief-emoji">🩲</span>
              <span class="brief-pct mono">${briefPct}%</span>
            </div>
            <div class="brief-copy">
              <div class="brief-kicker mono">TRUNKS REPORT · 裤衩子报告</div>
              <div class="brief-title">${esc(briefTitle)}<span class="brief-tier">${esc(briefTier)}</span></div>
              <div class="brief-desc">${esc(briefDesc)}</div>
              <div class="brief-bar"><i style="width:${briefPct}%"></i></div>
              <div class="brief-meta mono">本局喷射 ${formatNum(brief.liters ?? 0)} 升 · 完整度 ${briefPct}%</div>
              ${loadLine(game)}
            </div>
          </div>

          ${quizAsked > 0 ? `
          <div class="brief-report quiz-report ${quizMood}">
            <div class="brief-thumb">
              <span class="brief-emoji">👄</span>
              <span class="brief-pct mono">${quizAsked}</span>
            </div>
            <div class="brief-copy">
              <div class="brief-kicker mono">INTERROGATION · 下水道审问报告</div>
              <div class="brief-title">${esc(quizTitle)}<span class="brief-tier">${esc(quizTier)}</span></div>
              <div class="brief-desc">
                被问 <b>${quizAsked}</b> 道 · 认了 <b class="yes">${quizYes}</b> 次 · 赖了 <b class="no">${quizNo}</b> 次
                ${quizWorst && quizWorst.tag ? `<span class="dim"> · 最惨一道：${esc(quizWorst.tag)}</span>` : ''}
              </div>
              <div class="brief-bar"><i style="width:${quizAsked ? Math.round((quizYes / quizAsked) * 100) : 0}%"></i></div>
              <div class="brief-meta mono">总账 ${quizNet >= 0 ? '+' : ''}${quizNet}${quizNet >= 0 ? ' · 占了便宜' : ' · 被它坑了'}</div>
            </div>
          </div>` : ''}

          <div class="res-rank">
            <div class="rank-head mono"><span>#</span><span>选手</span><span>用时</span><span>吃到</span></div>
            <div class="rank-body">
              ${ranking.map((row) => `
                <div class="rank-row ${row.isPlayer ? 'me' : ''}" style="--rc:${row.color || PALETTE.gold}">
                  <span class="rank-no mono">${row.rank}</span>
                  <span class="rank-name">${esc(row.name)}${row.isPlayer ? '<em class="mono">YOU</em>' : ''}</span>
                  <span class="rank-time mono" style="color:${row.color || PALETTE.paper}">${esc(row.timeText)}</span>
                  <span class="rank-eaten mono">${row.eaten ?? 0}</span>
                </div>`).join('')}
            </div>
          </div>

          <footer class="res-foot">
            <div class="foot-note">
              <span class="mono">${idx + 1 < LEVELS.length ? 'NEXT STAGE AWAITS' : 'FINAL STAGE CLEARED'}</span>
              <span>按 ENTER 继续 · 或点右下按钮</span>
            </div>
            <div class="foot-btns"></div>
          </footer>
        </div>
      </div>`;

    const foot = screen.querySelector('.foot-btns');
    const last = idx + 1 >= LEVELS.length;
    foot.appendChild(mkBtn('btn-primary btn-lg', `<span class="btn-main">${last ? '查看结局' : '下一关'}</span><span class="btn-sub mono">${last ? 'FINALE · ENTER' : 'NEXT · ENTER'}</span>`, () => call('onNextLevel')));
    foot.appendChild(mkBtn('', '<span class="btn-main">回标题</span><span class="btn-sub mono">TITLE</span>', () => call('onTitle')));
  }

  function statCell(label, value) {
    return `<div class="stat-cell"><span class="lab">${label}</span><span class="val mono">${value}</span></div>`;
  }

  /* ==========================================================================
   * BOSS 登场 / BOSS 击破
   * ======================================================================== */
  function showBossIntro(boss, level) {
    clear('bossIntro');
    const name = boss?.name ?? level?.boss?.name ?? '抽水马桶大帝';
    const en = boss?.enName ?? level?.boss?.enName ?? 'THE TOILET EMPEROR';
    const taunts = boss?.def?.taunts ?? level?.boss?.taunts ?? ['你吃的，都是我冲下去的。'];
    const taunt = taunts[(Math.random() * taunts.length) | 0];
    screen.innerHTML = `
      <div class="bossintro-screen">
        <div class="cine-bar top"></div>
        <div class="cine-bar bottom"></div>
        <div class="bi-stripes" aria-hidden="true"></div>
        <div class="bi-core">
          <div class="bi-brand mono"><i></i> FINAL BOSS <i></i></div>
          <div class="bi-warning mono">WARNING · 检测到超大型陶瓷生物</div>
          <h2 class="bi-name">${esc(name)}</h2>
          <div class="bi-en mono">${esc(en)}</div>
          <div class="bi-taunt">“${esc(taunt)}”</div>
          <div class="bi-rule"><i></i><span>BOSS</span><i></i></div>
          <div class="bi-hint"><span class="blink">按 ENTER 迎战</span><span class="dim mono">它张嘴时，对着嘴喷</span></div>
        </div>
      </div>`;
  }

  function showBossDown(game) {
    clear('bossDown');
    screen.innerHTML = `
      <div class="bossdown-screen">
        <div class="cine-bar top"></div>
        <div class="cine-bar bottom"></div>
        <div class="bd-flash" aria-hidden="true"></div>
        <div class="bd-core">
          <div class="bd-en mono">BOSS DOWN</div>
          <div class="bd-title">马桶，冲水了。</div>
          <div class="bd-sub">下水道的王座，换人了。</div>
          <div class="bd-rule"><i></i></div>
          <div class="bd-score mono">+3000 BOSS BONUS</div>
        </div>
      </div>`;
  }

  /* ==========================================================================
   * GAME OVER
   * ======================================================================== */
  function showGameOver(game) {
    clear('gameover');
    const lv = game?.level ?? LEVELS[0];
    const st = game?.stats ?? {};
    screen.innerHTML = `
      <div class="go-screen">
        <div class="go-grid" aria-hidden="true"></div>
        <div class="go-card">
          <div class="go-kicker mono">RUN TERMINATED · 第 ${(lv.index ?? 0) + 1} 关 · ${esc(lv.name)}</div>
          <h2 class="go-title">你被冲走了</h2>
          <p class="go-reason">HP 见底 —— 下水道把你回收成了下一关的食材。</p>
          <div class="go-stats">
            <div class="go-stat"><span class="lab">坚持时间</span><b class="mono">${formatTime(game?.time ?? 0)}</b></div>
            <div class="go-stat"><span class="lab">本关得分</span><b class="mono">${formatNum(game?.score ?? 0)}</b></div>
            <div class="go-stat"><span class="lab">吃到份数</span><b class="mono">${st.eaten ?? 0}</b></div>
          </div>
          <div class="go-btns"></div>
          <div class="go-note mono">按 ENTER / R 重试 · ESC 无路可退</div>
        </div>
      </div>`;
    const box = screen.querySelector('.go-btns');
    box.appendChild(mkBtn('btn-primary btn-lg', '<span class="btn-main">重试本关</span><span class="btn-sub mono">RETRY · ENTER</span>', () => call('onRestart')));
    box.appendChild(mkBtn('', '<span class="btn-main">回到标题</span><span class="btn-sub mono">TITLE</span>', () => call('onTitle')));
  }

  /* ==========================================================================
   * VICTORY —— 三关战绩
   * ======================================================================== */
  function victoryRows(game) {
    const cleared = Array.isArray(game?.campaign?.cleared) ? game.campaign.cleared : [];
    const lastResult = game?.result;
    return LEVELS.map((lv, i) => {
      let rec = cleared.find((e) => e && (e.levelIndex === i || e.index === i || e.levelId === lv.id)) ?? cleared[i] ?? null;
      // main 目前不写 campaign，最后一关用 result 兜底，至少让玩家看到刚打完的成绩
      if (!rec && lastResult && (lastResult.levelIndex ?? -1) === i) rec = lastResult;
      const time = rec?.time;
      const rating = rec?.rating;
      const key = typeof rating === 'string' ? rating : rating?.key;
      const color = typeof rating === 'object' ? rating?.color : null;
      return {
        i,
        name: lv.name,
        en: lv.enName,
        cleared: !!rec,
        timeText: Number.isFinite(time) ? formatTime(time) : '未记录',
        ratingKey: key ?? '—',
        ratingColor: color || (rec ? PALETTE.gold : 'rgba(244,239,227,.35)'),
        score: rec?.score,
        place: rec?.place,
        total: rec?.totalRacers,
      };
    });
  }

  function showVictory(game) {
    clear('victory');
    const rows = victoryRows(game);
    const clearedCount = rows.filter((r) => r.cleared).length;
    const campaignScore = Number.isFinite(game?.campaign?.totalScore) && game.campaign.totalScore > 0
      ? game.campaign.totalScore
      : rows.reduce((sum, r) => sum + (Number.isFinite(r.score) ? r.score : 0), 0);
    screen.innerHTML = `
      <div class="vic-screen">
        <div class="vic-rays" aria-hidden="true"></div>
        <div class="vic-watermark mono" aria-hidden="true">王</div>
        <div class="vic-card">
          <div class="vic-kicker mono">CAMPAIGN CLEARED · ${clearedCount}/${LEVELS.length}</div>
          <h2 class="vic-title">下水道的王</h2>
          <div class="vic-sub">「粪涌向前」全员通关 —— 从臭水坝一路喷穿到马桶神殿。</div>
          <div class="vic-rows">
            ${rows.map((r) => `
              <div class="vic-row ${r.cleared ? 'done' : ''}">
                <div class="vr-no mono">${pad2(r.i + 1)}</div>
                <div class="vr-main">
                  <div class="vr-name">${esc(r.name)}</div>
                  <div class="vr-en mono">${esc(r.en)}</div>
                </div>
                <div class="vr-rating" style="--rc:${r.ratingColor}">${esc(r.ratingKey)}</div>
                <div class="vr-time mono">${r.timeText}${r.place ? ` · 第${r.place}名` : ''}</div>
                <div class="vr-score mono">${Number.isFinite(r.score) ? formatNum(r.score) : '——'}</div>
              </div>`).join('')}
          </div>
          <div class="vic-total">
            <span>总得分 <em class="mono">TOTAL SCORE</em></span>
            <b class="mono">${formatNum(campaignScore)}</b>
          </div>
          <div class="vic-btns"></div>
          <div class="vic-note mono">按 ENTER 回到标题</div>
        </div>
      </div>`;
    const box = screen.querySelector('.vic-btns');
    box.appendChild(mkBtn('btn-primary btn-lg', '<span class="btn-main">再来一遍</span><span class="btn-sub mono">REPLAY · ENTER</span>', () => call('onStartLevel', 0)));
    box.appendChild(mkBtn('', '<span class="btn-main">回到标题</span><span class="btn-sub mono">TITLE</span>', () => call('onTitle')));
  }

  /* ==========================================================================
   * 事件反馈（只处理 play 中的 HUD 反馈，其它场景安全忽略）
   * ======================================================================== */
  /* ==========================================================================
   * UPGRADE —— 关卡间三选一进化
   * ======================================================================== */
  function showUpgrade(choices, game) {
    clear('upgrade');
    const owned = game?.upgrades || {};
    const list = Array.isArray(choices) ? choices : [];
    screen.innerHTML = `
      <div class="upg-screen">
        <div class="upg-head">
          <div class="upg-kicker mono">MUTATION · 进化选择</div>
          <h2 class="upg-title">三选一，长点本事</h2>
          <div class="upg-sub">选一个永久词条带进下一关（可叠加）；都不要就换 300 分。</div>
        </div>
        <div class="upg-cards"></div>
        <div class="upg-note mono">点卡片或按 1 / 2 / 3 选择 · ENTER 跳过 · 当前第 ${((game?.levelIndex ?? 0) + 1)} 关已完成</div>
      </div>`;
    const box = screen.querySelector('.upg-cards');
    list.forEach((u) => {
      const lv = owned[u.id] || 0;
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'upg-card clickable';
      card.innerHTML = `
        <span class="upg-icon">${u.icon ?? '🧬'}</span>
        <span class="upg-name">${esc(u.name)}</span>
        <span class="upg-desc">${esc(u.desc)}</span>
        <span class="upg-lv mono">${lv > 0 ? `已有 ×${lv}` : '未拥有'} · 上限 ${u.max}</span>`;
      card.addEventListener('click', () => call('onPickUpgrade', u.id));
      box.appendChild(card);
    });
    const skip = mkBtn('', '<span class="btn-main">都不要</span><span class="btn-sub mono">SKIP · +300 分</span>', () => call('onPickUpgrade', null));
    screen.querySelector('.upg-screen').appendChild(skip);
  }

  /* ==========================================================================
   * QUIZ —— 下水道拷问（游到一半水里冒出一张嘴提问）
   * ======================================================================== */
  /** 当前这局的拷问配额：战役 3 / 冲刺 2 / 教程 1 */
  /** 本局嘴上换到的加成 / 霉头，拼成结算页那一行（没有就空串） */
  function loadLine(game) {
    const ups = (game && game.upgrades) || {};
    const hexes = (game && game.hexes) || {};
    const parts = [];
    for (const k of Object.keys(ups)) {
      const m = UPGRADE_META[k];
      if (m && m.quiz && ups[k] > 0) parts.push(`<span class="yes">${m.icon}${esc(m.name)}</span>`);
    }
    for (const k of Object.keys(hexes)) {
      const m = HEX_META[k];
      if (m && hexes[k] > 0) parts.push(`<span class="no">${m.icon}${esc(m.name)}</span>`);
    }
    return parts.length ? `<div class="brief-meta mono">嘴上换到的：${parts.join(' · ')}</div>` : '';
  }

  function totalQuota(game) {
    const w = game?.world;
    if (!w) return 3;
    if (w.tutorial) return 1;
    if (w.sprint) return 2;
    return 3;
  }
  function showQuiz(q, game) {
    clear('quiz');
    root.classList.remove('is-playing');
    // 层叠追问不占次数：它带着 parentId，计数保持第一层那档
    const asked = game?.world?.quizAsked ?? 0;
    const seen = q?.parentId ? Math.max(1, asked) : asked + 1;
    // 进度只算会暂停的拷问（答过几道 / 一共几道），跟结算页的口径一致
    const total = totalQuota(game);
    const hot = q?.hot ? String(q.q).replace(q.hot, `<em class="quiz-hot">${esc(q.hot)}</em>`) : esc(q?.q || '');
    screen.innerHTML = `
      <div class="quiz-screen">
        <div class="quiz-portal"></div>
        <div class="quiz-mouth" aria-hidden="true">
          <div class="quiz-teeth"></div>
          <div class="quiz-mouth-inner"></div>
          <div class="quiz-teeth quiz-teeth-low"></div>
        </div>
        <div class="quiz-card">
          <div class="quiz-head">
            <div class="quiz-kicker mono">SEWER INTERROGATION · 下水道拷问</div>
            <div class="quiz-count mono"><b>${seen}</b>/${total}</div>
          </div>
          <div class="quiz-q">${hot}</div>
          <div class="quiz-btns">
            <button class="quiz-btn quiz-yes clickable" type="button">
              <span class="qb-main">我承认</span>
              <span class="qb-sub mono">ADMIT · 1</span>
            </button>
            <button class="quiz-btn quiz-no clickable" type="button">
              <span class="qb-main">我不认</span>
              <span class="qb-sub mono">DENY · 2</span>
            </button>
          </div>
          <div class="quiz-note mono">承认还是赖，后果不一样 · 数字键 1 / 2 也能选</div>
        </div>
      </div>`;
    screen.querySelector('.quiz-yes').addEventListener('click', () => call('onQuizAnswer', 'yes'));
    screen.querySelector('.quiz-no').addEventListener('click', () => call('onQuizAnswer', 'no'));
  }

  /* ---- 动作题：三种「真上手」----
   *   wipe  按住鼠标来回擦，擦掉够多才算数
   *   hold  按住不放，撑满时间（一松手就回退）
   *   drag  拖着那坨东西，拖到指定的坑里
   */
  /* ---- 途中拷问：水底伸出的杜甫在跟你说话，你在游，它还在倒计时 ----
   * 跟 showQuiz 的区别：不 clear()，画面和 HUD 照跑；选项读的是题目自带的 choices。
   * 这个条子归 main.js 管（每帧 pushView 刷新倒计时，超时自己摘掉）。
   */
  let enterQuizEl = null;

  function showQuizEnter(q, game, secs = 7, total = 0) {
    if (!enterQuizEl) {
      enterQuizEl = el('div', 'quiz-enter');
      screen.appendChild(enterQuizEl);
    }
    const hot = q?.hot ? String(q.q).replace(q.hot, `<em class="quiz-hot">${esc(q.hot)}</em>`) : esc(q?.q || '');
    const choices = Array.isArray(q?.choices) && q.choices.length ? q.choices : [
      { side: 'yes', label: '我承认' },
      { side: 'no', label: '我不认' },
    ];
    enterQuizEl.innerHTML = `
      <div class="qe-mouth" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></div>
      <div class="qe-body">
        <div class="qe-head mono">
          <span class="qe-kicker">WATERLINE · 水里那张嘴${total ? ` · 这一关第 ${Math.min(total, (game?.world?.quizAsked ?? 0) + (game?.world?.quizEnterAsked ?? 0))}/${total} 张` : ''}</span>
          <span class="qe-left"><b>${Math.ceil(secs)}</b>s 不答就当没这回事</span>
        </div>
        <div class="qe-q">${hot}</div>
        <div class="qe-opts">
          ${choices.map((c, i) => `<button class="qe-opt clickable" type="button" data-side="${esc(c.side)}">
            <span class="qe-key mono">${i + 1}</span><span class="qe-label">${esc(c.label || '')}</span>
          </button>`).join('')}
        </div>
        <div class="qe-bar"><i style="width:100%"></i></div>
      </div>`;
    enterQuizEl.querySelectorAll('.qe-opt').forEach((b) => {
      b.addEventListener('click', () => call('onQuizEnterAnswer', b.dataset.side));
    });
    // 上一张还在做退出动画、或者同一个嘴被重复挂载：把旧的摘掉，别叠一张旧题在下面
    // 只摘已经在退场的旧条子；还在显示的那条就是当前这条，绝不能删
    for (const old of screen.querySelectorAll('.quiz-enter.out')) old.remove();
    enterQuizEl.classList.remove('out');
    return enterQuizEl;
  }

  /** 只更新倒计时和进度条；不重建 DOM（每帧调用） */
  function updateQuizEnter(ratio, secs) {
    if (!enterQuizEl) return;
    const r = Math.max(0, Math.min(1, ratio));
    const bar = enterQuizEl.querySelector('.qe-bar i');
    if (bar) bar.style.width = (r * 100).toFixed(1) + '%';
    const left = enterQuizEl.querySelector('.qe-left b');
    if (left && secs != null) left.textContent = String(Math.ceil(secs));
    enterQuizEl.classList.toggle('warn', r < 0.35);
  }

  /** 关掉答题条：答完（选了）或被时间收走，都走这里 */
  function hideQuizEnter() {
    if (!enterQuizEl) return;
    const node = enterQuizEl;
    enterQuizEl = null;
    node.classList.add('out');
    setTimeout(() => node.remove(), 320);
  }

  function showQuizAction(q, game) {
    clear('quiz');
    root.classList.remove('is-playing');
    const asked = game?.world?.quizAsked ?? 0;
    const seen = q?.parentId ? Math.max(1, asked) : asked + 1;
    const act = q.action || {};
    const kind = act.kind || 'wipe';
    const timeLimit = act.time ?? 12;

    // 三种交互的文案
    const HINT = {
      wipe: `先看清是啥，再按住左键来回蹭 · 蹭掉 ${Math.round((act.need ?? 0.72) * 100)}% 就放你走 · ${timeLimit} 秒内`,
      hold: `按住那个冲水钮别松手，撑满 ${(act.need ?? 3).toFixed(0)} 秒 · 一松手就退 · ${timeLimit} 秒内`,
      drag: `按住那坨屎，把它拖进 ${act.targetLabel || '坑里'} · ${timeLimit} 秒内`,
    };
    const GIVEUP = { wipe: '我不擦了', hold: '我不冲了', drag: '我不扔了' };
    const KICKER = { wipe: '脏活儿', hold: '脏活儿', drag: '脏活儿' };

    screen.innerHTML = `
      <div class="quiz-screen quiz-screen-act quiz-act-${kind}">
        <div class="quiz-portal"></div>
        <div class="quiz-card quiz-card-act">
          <div class="quiz-head">
            <div class="quiz-kicker mono">SEWER INTERROGATION · ${KICKER[kind]}</div>
            <div class="quiz-count mono"><b>${seen}</b>/${totalQuota(game)}</div>
          </div>
          <div class="quiz-q">${esc(q.q)}</div>
          <div class="qa-stage">
            <canvas class="qa-canvas" width="760" height="300"></canvas>
            <div class="qa-meter"><i style="width:0%"></i></div>
            <div class="qa-pct mono">0%</div>
          </div>
          <div class="quiz-btns">
            <button class="quiz-btn quiz-no clickable" type="button">
              <span class="qb-main">${GIVEUP[kind]}</span>
              <span class="qb-sub mono">GIVE UP · 2</span>
            </button>
          </div>
          <div class="quiz-note mono">${HINT[kind]}</div>
        </div>
      </div>`;

    const canvas = screen.querySelector('.qa-canvas');
    const meterBar = screen.querySelector('.qa-meter i');
    const pctEl = screen.querySelector('.qa-pct');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const W = canvas.width, H = canvas.height;

    let rnd = act.seed ?? 7;
    const rand = () => { rnd = (rnd * 1103515245 + 12345) & 0x7fffffff; return rnd / 0x7fffffff; };

    /* ---- 画图素材（三类共用） ---- */
    const paintColors = {
      hi: act.paintHi || '#8a6a24',
      mid: act.paint || '#6b5320',
      lo: act.paintEdge || '#3d2a08',
    };
    /**
     * 画一坨屎：湿润高光 + 颗粒 + 气泡孔 + 裂纹 + 往下淌的黏液。
     * 目标不是"好看"，是让人看一眼就反胃。
     */
    const blobShape = (c, b, colors, opts = {}) => {
      const pts = 14;
      const ring = [];
      for (let k = 0; k < pts; k++) {
        const a = (k / pts) * Math.PI * 2;
        const r = b.r * (0.78 + rand() * 0.42);
        ring.push({ x: b.x + Math.cos(a) * r * 1.16, y: b.y + Math.sin(a) * r * 0.82 });
      }
      const mid = (p1, p2) => ({ x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 });
      const st = mid(ring[pts - 1], ring[0]);
      const path = () => {
        c.beginPath();
        c.moveTo(st.x, st.y);
        for (let k = 0; k < pts; k++) {
          const v = ring[k];
          const n = mid(v, ring[(k + 1) % pts]);
          c.quadraticCurveTo(v.x, v.y, n.x, n.y);
        }
        c.closePath();
      };

      // 1) 外圈暗影：让它"压"在底上，不是贴纸
      c.save();
      path();
      c.shadowColor = 'rgba(30,16,2,.55)';
      c.shadowBlur = b.r * 0.42;
      c.shadowOffsetY = b.r * 0.10;
      c.fillStyle = colors.lo;
      c.fill();
      c.restore();

      // 2) 主体：三色渐变，中心偏亮（湿）、边缘发黑（陈）
      path();
      const g = c.createRadialGradient(
        b.x - b.r * 0.34, b.y - b.r * 0.42, b.r * 0.04,
        b.x + b.r * 0.1, b.y + b.r * 0.1, b.r * 1.28,
      );
      g.addColorStop(0, colors.hi);
      g.addColorStop(0.38, colors.mid);
      g.addColorStop(0.82, colors.lo);
      g.addColorStop(1, 'rgba(20,12,2,.96)');
      c.fillStyle = g;
      c.fill();

      if (opts.simple) return; // 溅点只保留形状和渐变

      // 3) 内部：只在形状里画（裁剪），避免颗粒跑到外面
      c.save();
      path();
      c.clip();

      // 3a) 颗粒：细碎深色点，模拟未消化的渣
      for (let i = 0; i < 90; i++) {
        const a = rand() * Math.PI * 2;
        const rr = Math.sqrt(rand()) * b.r * 1.02;
        const px = b.x + Math.cos(a) * rr * 1.1;
        const py = b.y + Math.sin(a) * rr * 0.8;
        c.globalAlpha = 0.14 + rand() * 0.34;
        c.fillStyle = rand() < 0.5 ? '#150c01' : '#6a5222';
        const pr = 0.5 + rand() * 2.6;
        c.beginPath(); c.arc(px, py, pr, 0, Math.PI * 2); c.fill();
      }
      c.globalAlpha = 1;

      // 3b) 气泡孔：暗中心 + 一点高光，看着像有东西在里面发酵
      for (let i = 0; i < 4; i++) {
        const a = rand() * Math.PI * 2;
        const rr = Math.sqrt(rand()) * b.r * 0.86;
        const px = b.x + Math.cos(a) * rr * 1.05;
        const py = b.y + Math.sin(a) * rr * 0.78;
        const hr = 1.6 + rand() * 4.2;
        c.fillStyle = 'rgba(24,16,3,.62)';
        c.beginPath(); c.arc(px, py, hr, 0, Math.PI * 2); c.fill();
        c.fillStyle = 'rgba(226,206,150,.18)';
        c.beginPath(); c.arc(px - hr * 0.3, py - hr * 0.34, hr * 0.36, 0, Math.PI * 2); c.fill();
      }

      // 3c) 裂纹：干的部分会裂开，露出更深的色
      for (let i = 0; i < 3; i++) {
        const a0 = rand() * Math.PI * 2;
        let px = b.x + Math.cos(a0) * b.r * 0.2;
        let py = b.y + Math.sin(a0) * b.r * 0.2;
        c.strokeStyle = 'rgba(18,10,0,.55)';
        c.lineWidth = 0.8 + rand() * 1.4;
        c.beginPath();
        c.moveTo(px, py);
        for (let k = 0; k < 4; k++) {
          px += (rand() - 0.5) * b.r * 0.7;
          py += (rand() - 0.2) * b.r * 0.5;
          c.lineTo(px, py);
        }
        c.stroke();
      }

      // 3d) 湿润感：小面积、偏黄白、边缘化开的反光——湿，但不像油那样镜面
      const hx = b.x - b.r * 0.30;
      const hy = b.y - b.r * 0.38;
      const hg = c.createRadialGradient(hx, hy, 0, hx, hy, b.r * 0.46);
      hg.addColorStop(0, 'rgba(236,214,150,.34)');
      hg.addColorStop(0.55, 'rgba(210,186,120,.10)');
      hg.addColorStop(1, 'rgba(210,186,120,0)');
      c.fillStyle = hg;
      c.fillRect(b.x - b.r * 1.6, b.y - b.r * 1.6, b.r * 3.2, b.r * 3.2);
      // 两三个小亮点，位置随机——像表面渗出的湿
      for (let i = 0; i < 3; i++) {
        const a = -0.4 + rand() * 1.6;
        const rr = b.r * (0.18 + rand() * 0.42);
        const px = b.x + Math.cos(a) * rr - b.r * 0.12;
        const py = b.y + Math.sin(a) * rr * 0.7 - b.r * 0.18;
        c.fillStyle = `rgba(240,224,176,${0.20 + rand() * 0.22})`;
        c.beginPath();
        c.ellipse(px, py, b.r * (0.06 + rand() * 0.07), b.r * (0.035 + rand() * 0.045), -0.6, 0, Math.PI * 2);
        c.fill();
      }
      c.restore();

      // 3d2) 混在里面的东西：血丝 + 没消化的菜叶渣 + 一小截红色
      for (let i = 0; i < 4; i++) {
        // 血丝：暗红细线，弯弯曲曲
        const a0 = rand() * Math.PI * 2;
        let px = b.x + Math.cos(a0) * b.r * (0.15 + rand() * 0.5);
        let py = b.y + Math.sin(a0) * b.r * (0.15 + rand() * 0.4);
        c.strokeStyle = `rgba(${110 + rand() * 40 | 0},${18 + rand() * 14 | 0},${16 + rand() * 12 | 0},${0.55 + rand() * 0.35})`;
        c.lineWidth = 0.7 + rand() * 1.3;
        c.lineCap = 'round';
        c.beginPath();
        c.moveTo(px, py);
        for (let k = 0; k < 3; k++) {
          px += (rand() - 0.5) * b.r * 0.5;
          py += (rand() - 0.4) * b.r * 0.4;
          c.quadraticCurveTo(px + (rand() - 0.5) * 8, py + (rand() - 0.5) * 8, px, py);
        }
        c.stroke();
      }
      for (let i = 0; i < 5; i++) {
        // 没消化的渣：一点绿/黄的小块（菜叶、玉米粒残留）
        const a = rand() * Math.PI * 2;
        const rr = Math.sqrt(rand()) * b.r * 0.9;
        const px = b.x + Math.cos(a) * rr * 1.08;
        const py = b.y + Math.sin(a) * rr * 0.8;
        const sz = 1.4 + rand() * 3.4;
        const green = rand() < 0.55;
        c.fillStyle = green
          ? `rgba(${70 + rand() * 40 | 0},${90 + rand() * 40 | 0},${30 + rand() * 20 | 0},.8)`
          : `rgba(${200 + rand() * 40 | 0},${170 + rand() * 40 | 0},${70 + rand() * 40 | 0},.7)`;
        c.beginPath();
        c.ellipse(px, py, sz, sz * (0.5 + rand() * 0.6), rand() * Math.PI, 0, Math.PI * 2);
        c.fill();
      }

      // 3e) 边缘毛刺：几根扎出来的纤维，像没消化的菜叶丝
      for (let i = 0; i < 5; i++) {
        const a = rand() * Math.PI * 2;
        const r0 = b.r * (0.92 + rand() * 0.2);
        const x0 = b.x + Math.cos(a) * r0 * 1.12;
        const y0 = b.y + Math.sin(a) * r0 * 0.82;
        const len = b.r * (0.10 + rand() * 0.22);
        const a2 = a + (rand() - 0.5) * 1.2;
        c.strokeStyle = 'rgba(58,42,16,.75)';
        c.lineWidth = 0.8 + rand() * 1.1;
        c.lineCap = 'round';
        c.beginPath();
        c.moveTo(x0, y0);
        c.quadraticCurveTo(
          x0 + Math.cos(a2) * len * 0.6, y0 + Math.sin(a2) * len * 0.6 + len * 0.2,
          x0 + Math.cos(a2) * len, y0 + Math.sin(a2) * len + len * 0.35,
        );
        c.stroke();
      }

      // 4) 往下淌的黏液（不在裁剪区内，可以垂到形状外面）
      const drips = opts.drips ?? 1;
      for (let i = 0; i < drips; i++) {
        const dx = b.x + (rand() - 0.5) * b.r * 1.2;
        const dy = b.y + b.r * (0.42 + rand() * 0.3);
        const len = b.r * (0.16 + rand() * 0.34);
        const wdr = 2 + rand() * b.r * 0.11;
        c.strokeStyle = colors.mid;
        c.lineCap = 'round';
        c.lineWidth = wdr;
        c.beginPath();
        c.moveTo(dx, dy);
        c.quadraticCurveTo(dx + (rand() - 0.5) * 6, dy + len * 0.6, dx + (rand() - 0.5) * 4, dy + len);
        c.stroke();
        // 滴头（略亮，像个球）
        c.fillStyle = colors.hi;
        c.globalAlpha = 0.9;
        c.beginPath(); c.arc(dx + (rand() - 0.5) * 4, dy + len, wdr * 0.85, 0, Math.PI * 2); c.fill();
        c.globalAlpha = 1;
      }
    };
    /** 背景：纸 / 皮 / 瓷 —— 带脏印和毛边，别像干净的画布 */
    const drawBackdrop = () => {
      ctx.fillStyle = act.base || '#c9bda4';
      ctx.fillRect(0, 0, W, H);
      ctx.strokeStyle = 'rgba(0,0,0,.045)';
      ctx.lineWidth = 1;
      for (let x = 0; x < W; x += 5) {
        ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x + 2, H); ctx.stroke();
      }
      for (let y = 0; y < H; y += 7) {
        ctx.strokeStyle = `rgba(0,0,0,${0.012 + rand() * 0.02})`;
        ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
      }
      // 陈旧的水渍印：几块淡黄褐斑，让它看起来是"用过的"
      for (let i = 0; i < 5; i++) {
        const sx = rand() * W;
        const sy = rand() * H;
        const sr = 30 + rand() * 90;
        const sg = ctx.createRadialGradient(sx, sy, 0, sx, sy, sr);
        sg.addColorStop(0, `rgba(150,120,60,${0.05 + rand() * 0.07})`);
        sg.addColorStop(1, 'rgba(150,120,60,0)');
        ctx.fillStyle = sg;
        ctx.fillRect(sx - sr, sy - sr, sr * 2, sr * 2);
      }
      const vig = ctx.createLinearGradient(0, 0, 0, H);
      vig.addColorStop(0, 'rgba(0,0,0,.16)');
      vig.addColorStop(0.14, 'rgba(0,0,0,0)');
      vig.addColorStop(0.86, 'rgba(0,0,0,0)');
      vig.addColorStop(1, 'rgba(0,0,0,.20)');
      ctx.fillStyle = vig;
      ctx.fillRect(0, 0, W, H);
    };
    /** 蹭开的痕迹：被抹开的屎，越接近目标越脏 */
    const drawSmears = (count = 12, alpha = 0.14) => {
      ctx.lineCap = 'round';
      for (let i = 0; i < count; i++) {
        const x0 = W * (0.2 + rand() * 0.58);
        const y0 = H * (0.2 + rand() * 0.58);
        const lw = 3 + rand() * 9;
        // 一道抹开的痕：中间深、两端淡
        const grad = ctx.createLinearGradient(x0, y0, x0 + 140, y0);
        grad.addColorStop(0, `rgba(58,40,10,0)`);
        grad.addColorStop(0.35, `rgba(52,36,10,${alpha * 1.6})`);
        grad.addColorStop(0.72, `rgba(58,42,12,${alpha * 1.2})`);
        grad.addColorStop(1, `rgba(58,40,10,0)`);
        ctx.globalAlpha = 1;
        ctx.strokeStyle = grad;
        ctx.lineWidth = lw;
        ctx.beginPath();
        ctx.moveTo(x0, y0);
        ctx.quadraticCurveTo(x0 + 30 + rand() * 40, y0 + (rand() - 0.5) * 46, x0 + 60 + rand() * 120, y0 + (rand() - 0.5) * 40);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    };

    /* ---- 三种动作题共用的「画屎」与「画蛆」---- */
    const lifeWorms = [];
    for (let i = 0; i < 6; i++) {
      lifeWorms.push({
        a: rand() * Math.PI * 2,
        d: Math.sqrt(rand()),
        sp: 0.6 + rand() * 1.6,
        ph: rand() * Math.PI * 2,
        len: 7 + rand() * 9,
        wid: 1.6 + rand() * 1.2,
      });
    }
    const drawPileAt = (cxc, cyc, r, opts) => {
      blobShape(ctx, { x: cxc, y: cyc, r }, paintColors, { drips: opts?.drips ?? 0 });
    };
    const drawMaggotsAt = (cxc, cyc, r, time) => {
      for (const wm of lifeWorms) {
        const ang = wm.a + time * wm.sp * 0.18;
        const rr = wm.d * r;
        const px = cxc + Math.cos(ang) * rr * 1.1;
        const py = cyc + Math.sin(ang) * rr * 0.8;
        const dir = ang + Math.PI / 2 + Math.sin(time * 2 + wm.ph) * 0.5;
        const bend = Math.sin(time * 7 + wm.ph) * 1.9;
        const ex = px + Math.cos(dir) * wm.len;
        const ey = py + Math.sin(dir) * wm.len;
        ctx.strokeStyle = '#efe4c4';
        ctx.lineWidth = wm.wid;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(px, py);
        ctx.quadraticCurveTo((px + ex) / 2 - Math.sin(dir) * bend, (py + ey) / 2 + Math.cos(dir) * bend, ex, ey);
        ctx.stroke();
        ctx.fillStyle = 'rgba(120,96,60,.9)';
        ctx.beginPath(); ctx.arc(ex, ey, wm.wid * 0.62, 0, Math.PI * 2); ctx.fill();
      }
    };

    let done = false;
    let pct = 0;
    const refresh = (v) => {
      pct = Math.max(0, Math.min(1, v));
      meterBar.style.width = `${Math.min(100, pct * 100)}%`;
      pctEl.textContent = pctEl.dataset.raw || `${Math.round(pct * 100)}%`;
    };
    const api = { done: false };
    const finish = (ok) => {
      if (done) return;
      done = true;
      api.done = true;
      clearInterval(timer);
      cleanup?.();
      call('onQuizAnswer', ok ? 'yes' : 'no');
    };

    const pos = (e) => {
      const r = canvas.getBoundingClientRect();
      return { x: (e.clientX - r.left) / r.width * W, y: (e.clientY - r.top) / r.height * H };
    };

    let cleanup = null;
    let timer = null;

    /* ---- 一、擦 ---- */
    if (kind === 'wipe') {
      const need = act.need ?? 0.72;
      const mask = document.createElement('canvas');
      mask.width = W; mask.height = H;
      const mctx = mask.getContext('2d', { willReadFrequently: true });
      mctx.fillStyle = '#000';
      // 布局：中间一坨大的（几个重叠的块粘在一起），周围甩着零星的溅点。
      // 这样看起来是"一整坨被抹开"，而不是一盘饼干。
      const blobs = [];
      const cx = W * 0.42 + (rand() - 0.5) * W * 0.12;
      const cy = H * 0.5 + (rand() - 0.5) * H * 0.14;
      const mainR = Math.min(W, H) * 0.30;
      // 主坨：围绕中心挤在一起的几块
      for (let i = 0; i < 5; i++) {
        const a = (i / 5) * Math.PI * 2 + rand() * 0.6;
        const d = mainR * (0.18 + rand() * 0.62);
        blobs.push({ x: cx + Math.cos(a) * d * 1.25, y: cy + Math.sin(a) * d * 0.85, r: mainR * (0.62 + rand() * 0.34) });
      }
      // 主坨核心
      blobs.push({ x: cx, y: cy, r: mainR * 0.78 });
      // 甩出去的溅点：沿径向往外拉长，做出"飞溅"的方向感，而不是撒芝麻
      const splatN = Math.max(4, (act.blobs ?? 14) - 6);
      const splats = [];
      for (let i = 0; i < splatN; i++) {
        const a = rand() * Math.PI * 2;
        const d = mainR * (1.1 + rand() * 0.85);
        const r = 5 + rand() * mainR * 0.26;
        splats.push({ x: cx + Math.cos(a) * d * 1.35, y: cy + Math.sin(a) * d * 0.92, r, a });
      }
      for (const bl of blobs) {
        mctx.beginPath(); mctx.arc(bl.x, bl.y, bl.r, 0, Math.PI * 2); mctx.fill();
      }
      // 溅点连成一串（主坨 → 外围），尾巴细、头粗
      for (const sp of splats) {
        mctx.beginPath();
        mctx.ellipse(sp.x, sp.y, sp.r * 1.7, sp.r * 0.85, sp.a, 0, Math.PI * 2);
        mctx.fill();
        // 从主坨拖过来的一道细尾
        const tx = cx + Math.cos(sp.a) * mainR * 0.9;
        const ty = cy + Math.sin(sp.a) * mainR * 0.65;
        mctx.beginPath();
        mctx.moveTo(tx, ty);
        mctx.lineTo(sp.x, sp.y);
        mctx.lineWidth = sp.r * 0.5;
        mctx.strokeStyle = '#000';
        mctx.lineCap = 'round';
        mctx.stroke();
      }
      act._splats = splats;
      act._center = { x: cx, y: cy };
      const erase = (x, y, radius) => {
        ctx.globalCompositeOperation = 'destination-out';
        ctx.beginPath(); ctx.arc(x, y, radius, 0, Math.PI * 2); ctx.fill();
        mctx.globalCompositeOperation = 'destination-out';
        mctx.beginPath(); mctx.arc(x, y, radius, 0, Math.PI * 2); mctx.fill();
        ctx.globalCompositeOperation = 'source-over';
        mctx.globalCompositeOperation = 'source-over';
      };
      const drawWipes = (time) => {
        drawBackdrop();
        // 先画一层略微外扩的暗色底，让相邻的块粘成一坨（否则每块都有自己的轮廓）
        ctx.save();
        ctx.filter = 'blur(6px)';
        ctx.fillStyle = paintColors.lo;
        for (const b of blobs) {
          if (b.r < 26) continue;
          ctx.beginPath(); ctx.arc(b.x, b.y, b.r * 0.96, 0, Math.PI * 2); ctx.fill();
        }
        ctx.restore();
        // 主坨各块
        for (const b of blobs) if (b.r >= 26) blobShape(ctx, b, paintColors);
        // 溅点
        for (const sp of (act._splats || [])) {
          blobShape(ctx, { x: sp.x, y: sp.y, r: sp.r }, paintColors, { simple: true });
        }
        drawSmears();
        // 爬着的蛆
        drawMaggotsAt(cx, cy, Math.min(W, H) * 0.30, time);
      };
      // 静止版本用于初始渲染；之后用 rAF 让它动起来
      drawWipes(0);

      let wipeTime = 0;
      let wipeRaf = 0;
      const animateWipe = (ts) => {
        if (done) return;
        if (!wipePrev) wipePrev = ts;
        wipeTime += Math.min(0.05, (ts - wipePrev) / 1000);
        wipePrev = ts;
        // 只在没擦的时候重画（擦的时候画布内容被改，重画会把擦掉的又画回来）
        if (!wipeDirty) drawWipes(wipeTime);
        wipeRaf = requestAnimationFrame(animateWipe);
      };
      let wipePrev = 0;
      let wipeDirty = false;
      wipeRaf = requestAnimationFrame(animateWipe);

      const totalPx = (() => {
        const d = mctx.getImageData(0, 0, W, H).data;
        let n = 0;
        for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++;
        return Math.max(1, n);
      })();
      const sample = () => {
        const d = mctx.getImageData(0, 0, W, H).data;
        let n = 0;
        for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++;
        return 1 - n / totalPx;
      };

      let down = false, last = null;
      const move = (e) => {
        if (!down || done) return;
        const p = pos(e);
        if (last) {
          // 笔刷放宽到 40：26 的时候要来回蹭半天才到 75%，玩家反馈「来不及」
          const steps = Math.max(1, Math.ceil(Math.hypot(p.x - last.x, p.y - last.y) / 18));
          for (let i = 1; i <= steps; i++) {
            const t = i / steps;
            erase(last.x + (p.x - last.x) * t, last.y + (p.y - last.y) * t, 40);
          }
        } else erase(p.x, p.y, 40);
        last = p;
        wipeDirty = true;
        pctEl.dataset.raw = '';
        refresh(sample());
        if (pct >= need) { pctEl.dataset.raw = '干净了'; finish(true); }
      };
      const downFn = (e) => { down = true; last = null; wipeDirty = true; canvas.setPointerCapture?.(e.pointerId); move(e); };
      const up = () => { down = false; last = null; };
      canvas.addEventListener('pointerdown', downFn);
      canvas.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      cleanup = () => {
        canvas.removeEventListener('pointerdown', downFn);
        canvas.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        cancelAnimationFrame(wipeRaf);
      };
      api.sample = sample;
      api.need = need;
    }

    /* ---- 二、按住冲水不放 ---- */
    if (kind === 'hold') {
      const needSec = act.need ?? 3;
      // 马桶口放低一点，给上面的屎堆留出空间；冲水钮固定在左下角，不压住洞口
      const hole = act.hole || { x: W * 0.5, y: H * 0.70, r: 86 };
      // 屎堵在马桶里：一层会随着冲水往下塌的堆
      const mound = { y: hole.y - hole.r * 0.95, base: hole.y + hole.r * 0.25 };
      const drawHold = (progress) => {
        drawBackdrop();
        // 马桶洞口
        const rg = ctx.createRadialGradient(hole.x, hole.y, hole.r * 0.2, hole.x, hole.y, hole.r * 1.15);
        rg.addColorStop(0, '#05080a');
        rg.addColorStop(0.7, '#12191d');
        rg.addColorStop(1, act.base ? 'rgba(0,0,0,0)' : 'rgba(0,0,0,0)');
        ctx.fillStyle = rg;
        ctx.beginPath(); ctx.ellipse(hole.x, hole.y, hole.r, hole.r * 0.62, 0, 0, Math.PI * 2); ctx.fill();
        // 洞口高光（瓷）
        ctx.strokeStyle = 'rgba(255,255,255,.28)';
        ctx.lineWidth = 3;
        ctx.beginPath(); ctx.ellipse(hole.x, hole.y - 4, hole.r, hole.r * 0.62, 0, Math.PI * 1.05, Math.PI * 1.95); ctx.stroke();
        // 屎堆：progress 越高，塌得越低、越小；用和擦除题同一套质感画
        const k = 1 - progress;
        const pileR = hole.r * 0.78 * (0.45 + 0.55 * k);
        if (pileR > 6) {
          const cxc = hole.x;
          const cyc = hole.y - hole.r * 0.22 * (0.4 + 0.6 * k);
          drawPileAt(cxc, cyc, pileR, { drips: 2 });
          drawMaggotsAt(cxc, cyc, pileR * 0.7, performance.now() / 1000);
        }
        // 水旋：progress 高了开始转
        if (progress > 0.05) {
          ctx.globalAlpha = 0.5 * progress;
          ctx.strokeStyle = '#9fd8e8';
          ctx.lineWidth = 2.5;
          for (let i = 0; i < 3; i++) {
            ctx.beginPath();
            const a0 = progress * 14 + i * 2.1;
            ctx.arc(hole.x, hole.y, hole.r * (0.35 + i * 0.2), a0, a0 + 1.4);
            ctx.stroke();
          }
          ctx.globalAlpha = 1;
        }
        // 冲水钮
        const btn = { x: 92, y: H - 58, r: 34 };
        ctx.beginPath(); ctx.arc(btn.x, btn.y, btn.r, 0, Math.PI * 2);
        ctx.fillStyle = progress > 0 ? '#d8e9f2' : '#8fa7b3';
        ctx.fill();
        ctx.strokeStyle = 'rgba(0,0,0,.5)'; ctx.lineWidth = 3; ctx.stroke();
        ctx.fillStyle = 'rgba(0,0,0,.62)';
        ctx.font = 'bold 26px sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('冲', btn.x, btn.y + 9);
        api.button = btn;
      };
      let holding = false;
      let holdT = 0;
      drawHold(0);
      const setBtnCursor = (e) => {
        const p = pos(e);
        const b = api.button;
        const near = Math.hypot(p.x - b.x, p.y - b.y) < b.r * 2.1;
        canvas.style.cursor = near ? 'grab' : 'default';
      };
      const down = (e) => {
        if (done) return;
        const p = pos(e);
        const b = api.button;
        // 必须按在按钮附近（给一点宽容：2.1 倍半径）
        if (Math.hypot(p.x - b.x, p.y - b.y) > b.r * 2.1) return;
        holding = true;
        canvas.style.cursor = 'grabbing';
        canvas.setPointerCapture?.(e.pointerId);
      };
      const up = () => { holding = false; canvas.style.cursor = 'default'; };
      canvas.addEventListener('pointerdown', down);
      canvas.addEventListener('pointermove', setBtnCursor);
      window.addEventListener('pointerup', up);
      canvas.addEventListener('pointercancel', up);
      cleanup = () => {
        canvas.removeEventListener('pointerdown', down);
        canvas.removeEventListener('pointermove', setBtnCursor);
        window.removeEventListener('pointerup', up);
        canvas.removeEventListener('pointercancel', up);
      };
      // 冲水进度按帧推进：按住涨、松手退
      let raf = 0, prevTs = 0;
      const tickHold = (ts) => {
        if (done) return;
        const dt = prevTs ? Math.min(0.05, (ts - prevTs) / 1000) : 0;
        prevTs = ts;
        if (holding) holdT += dt;
        else holdT = Math.max(0, holdT - dt * 0.85); // 松手往回退，不是白攒
        const prog = Math.min(1, holdT / needSec);
        drawHold(prog);
        pctEl.dataset.raw = '';
        refresh(prog);
        if (holdT >= needSec) { pctEl.dataset.raw = '冲下去了'; finish(true); return; }
        raf = requestAnimationFrame(tickHold);
      };
      api.need = 1;
      Object.defineProperty(api, 'holdT', { get: () => holdT });
      api.setHolding = (v) => { holding = !!v; };
      api._start = () => { prevTs = 0; raf = requestAnimationFrame(tickHold); };
      api._stop = () => cancelAnimationFrame(raf);
      api._start();
      const oldCleanup = cleanup;
      cleanup = () => { api._stop(); oldCleanup(); };
    }

    /* ---- 三、拖着那坨屎进坑 ---- */
    if (kind === 'drag') {
      const hole = act.hole || { x: W * 0.82, y: H * 0.5, r: 62 };
      const start = act.start || { x: W * 0.22, y: H * 0.5 };
      const pickupR = act.pickupR ?? 70;
      let cur = { ...start };
      let dragging = false, grabOff = { x: 0, y: 0 };
      const drawDrag = () => {
        drawBackdrop();
        drawSmears(6, 0.07);
        // 坑：黑洞 + 瓷边
        const rg = ctx.createRadialGradient(hole.x, hole.y, 4, hole.x, hole.y, hole.r);
        rg.addColorStop(0, '#04070a');
        rg.addColorStop(0.72, '#141c20');
        rg.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = rg;
        ctx.beginPath(); ctx.ellipse(hole.x, hole.y, hole.r, hole.r * 0.8, 0, 0, Math.PI * 2); ctx.fill();
        ctx.strokeStyle = 'rgba(255,255,255,.3)';
        ctx.lineWidth = 3;
        ctx.beginPath(); ctx.ellipse(hole.x, hole.y, hole.r, hole.r * 0.8, 0, 0, Math.PI * 2); ctx.stroke();
        // 目标提示环：拖动时呼吸
        const pulse = 0.5 + 0.5 * Math.sin(performance.now() / 240);
        ctx.strokeStyle = `rgba(183,255,106,${0.25 + pulse * 0.35})`;
        ctx.lineWidth = 3;
        ctx.beginPath(); ctx.ellipse(hole.x, hole.y, hole.r + 10 + pulse * 5, hole.r * 0.8 + 10 + pulse * 5, 0, 0, Math.PI * 2); ctx.stroke();
        ctx.fillStyle = 'rgba(183,255,106,.85)';
        ctx.font = '16px sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(act.targetLabel || '坑', hole.x, hole.y + 6);
        // 那坨屎（跟着鼠标）
        const r = act.blobR ?? 54;
        drawPileAt(cur.x, cur.y, r, { drips: 2 });
        api.hole = hole;
        api.cur = cur;
        api.blobR = r;
        api.pickupR = pickupR;
      };
      drawDrag();
      const down = (e) => {
        if (done) return;
        const p = pos(e);
        if (Math.hypot(p.x - cur.x, p.y - cur.y) > pickupR) return;
        dragging = true;
        grabOff = { x: p.x - cur.x, y: p.y - cur.y };
        canvas.style.cursor = 'grabbing';
        canvas.setPointerCapture?.(e.pointerId);
      };
      const move = (e) => {
        const p = pos(e);
        if (!dragging) {
          canvas.style.cursor = Math.hypot(p.x - cur.x, p.y - cur.y) <= pickupR ? 'grab' : 'default';
          return;
        }
        cur = { x: p.x - grabOff.x, y: p.y - grabOff.y };
        drawDrag();
        const dist = Math.hypot(cur.x - hole.x, cur.y - hole.y);
        refresh(Math.max(0, 1 - dist / (hole.r + 260)));
        if (dist < hole.r * 0.55) { pctEl.dataset.raw = '扔进去了'; finish(true); }
      };
      const up = () => {
        dragging = false;
        canvas.style.cursor = 'default';
        // 没扔进坑：回到原位，进度归零
        if (!done) { cur = { ...start }; drawDrag(); pctEl.dataset.raw = ''; refresh(0); }
      };
      canvas.addEventListener('pointerdown', down);
      canvas.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      cleanup = () => {
        canvas.removeEventListener('pointerdown', down);
        canvas.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
      };
      api.need = 1;
    }

    /* ---- 时间限制 ---- */
    let left = timeLimit;
    timer = setInterval(() => {
      left -= 0.1;
      if (left <= 0) { pctEl.dataset.raw = '超时'; finish(false); }
    }, 100);

    refresh(0);
    hud = hud || {};
    hud.quizAction = api;
  }

  /* ==========================================================================
   * SPRINT —— v4.0 60 秒冲刺（选关 / 极简 HUD / 结算）
   * ======================================================================== */
  function showSprintSelect(levels, best) {
    clear('sprintSelect');
    const list = Array.isArray(levels) ? levels : [];
    const bestMap = best || {};
    screen.innerHTML = `
      <div class="sprint-select">
        <div class="sprint-select-head">
          <div class="mono ss-kicker">SEWER RUN · 勇闯下水道</div>
          <h2 class="ss-title">挑一段下水道，闯</h2>
          <div class="ss-sub">60 秒内游得越远越好；喷得越快屏幕越脏，上浮换气能擦屏。</div>
        </div>
        <div class="ss-cards"></div>
        <div class="ss-note mono">按 1 / 2 / 3 直接选图 · ESC 返回标题</div>
        <button class="clickable ss-back" type="button">返回标题 · TITLE</button>
      </div>`;
    const box = screen.querySelector('.ss-cards');
    list.forEach((lv, i) => {
      const b = bestMap[lv.id] ?? 0;
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'ss-card clickable';
      card.style.setProperty('--ss-accent', lv.accent || '#ffd76a');
      card.innerHTML = `
        <span class="ss-no mono">0${i + 1}</span>
        <span class="ss-name">${esc(lv.name)}</span>
        <span class="ss-theme mono">${esc(lv.enName || '')}</span>
        <span class="ss-target">目标 <b class="mono">${lv.target ?? 3000}</b> 米</span>
        <span class="ss-best mono">最好 ${b ? b + ' 米' : '—'}</span>`;
      card.addEventListener('click', () => call('onSprintLevel', i));
      box.appendChild(card);
    });
    screen.querySelector('.ss-back').addEventListener('click', () => call('onTitle'));
  }

  function showSprintPlay(game) {
    clear('sprint');
    screen.innerHTML = `
      <div class="sprint-hud">
        <div class="sprint-top">
          <div class="sp-block sp-time"><span class="mono">剩余 TIME</span><b class="sp-time-num">60.0</b></div>
          <div class="sp-block sp-dist"><span class="mono">距离 DIST</span><b class="sp-dist-num">0</b><em>m</em></div>
          <div class="sp-block sp-speed"><span class="mono">速度 SPEED</span><b class="sp-speed-num">0</b><em>km/h</em></div>
        </div>
        <div class="sprint-bars">
          <div class="sp-bar sp-fuel"><span>粪能</span><i><b></b></i></div>
          <div class="sp-bar sp-o2"><span>氧气</span><i><b></b></i></div>
          <div class="sp-bar sp-hp"><span>HP</span><i><b></b></i></div>
          <div class="sp-bar sp-filth"><span>脏度</span><i><b></b></i></div>
        </div>
        <button class="clickable sprint-pause" type="button" title="暂停">II</button>
        <div class="sprint-level mono">勇闯下水道 · ${esc(game?.level?.name || '排污主管道')} · 目标 ${game?.level?.target ?? 3000} 米</div>
        <div class="sprint-hint mono">按住空格喷 / 浮到水面擦屏换气 / P 暂停</div>
        <div class="sprint-warn"></div>
        <div class="sprint-blind"></div>
      </div>`;
    hud = {
      game,
      sprintTime: screen.querySelector('.sp-time-num'),
      sprintDist: screen.querySelector('.sp-dist-num'),
      sprintSpeed: screen.querySelector('.sp-speed-num'),
      sprintFuel: screen.querySelector('.sp-fuel b'),
      sprintO2: screen.querySelector('.sp-o2 b'),
      sprintHp: screen.querySelector('.sp-hp b'),
      sprintFilth: screen.querySelector('.sp-filth b'),
      sprintBlind: screen.querySelector('.sprint-blind'),
      sprintWarn: screen.querySelector('.sprint-warn'),
      cache: { t: -1, d: -1, s: -1, f: -1, o: -1, h: -1, fl: -1 },
    };
    screen.querySelector('.sprint-pause')?.addEventListener('click', () => call('onPause'));
    updateSprint(game, 0);
  }

  function updateSprint(game, dt) {
    const h = hud;
    if (!h || !h.sprintTime) return;
    const p = game.player;
    if (!p) return;
    const t = Math.max(0, (game.world?.sprintTime ?? 60) - game.time);
    if (Math.abs(t - h.cache.t) > 0.05) { h.sprintTime.textContent = t.toFixed(1); h.cache.t = t; }
    const dist = Math.round(p.x);
    if (dist !== h.cache.d) { h.sprintDist.textContent = dist; h.cache.d = dist; }
    const spd = Math.round((p.vx ?? 0) * 0.36);
    if (spd !== h.cache.s) { h.sprintSpeed.textContent = spd; h.cache.s = spd; }
    h.sprintFuel.style.width = clamp((p.fuel ?? 0) / 100 * 100, 0, 100) + '%';
    const o2max = 100;
    h.sprintO2.style.width = clamp((p.oxygen ?? 0) / o2max * 100, 0, 100) + '%';
    h.sprintHp.style.width = clamp((p.hp ?? 0), 0, 100) + '%';
    const filth = clamp(p.filth ?? 0, 0, 1);
    h.sprintFilth.style.width = (filth * 100).toFixed(0) + '%';
    if (h.sprintBlind) {
      h.sprintBlind.style.opacity = (filth * 0.92).toFixed(3);
      h.sprintBlind.style.setProperty('--blur', (filth * 3.2).toFixed(2) + 'px');
    }
    // 前方障碍预警：被屎糊住就看不见（这是“瞎”的代价）
    if (h.sprintWarn && game.project) {
      const w = game.world;
      const warnAlpha = Math.max(0, 1 - filth * 1.55);
      const list = [];
      for (const hz of w.hazards) {
        const dx = hz.x - p.x;
        if (dx < 40 || dx > 1500) continue;
        const s2 = game.project(hz.x, hz.y, hz.z ?? 0);
        if (!s2 || s2.x < 0 || s2.x > 1600) continue;
        list.push({ x: s2.x, y: s2.y, above: hz.y < p.y, d: dx });
      }
      list.sort((a, b) => a.d - b.d);
      const html = list.slice(0, 5).map((it) =>
        `<i class="sp-warn ${it.above ? 'up' : 'down'}" style="left:${it.x.toFixed(0)}px;top:${it.y.toFixed(0)}px;opacity:${warnAlpha.toFixed(2)}">${it.above ? '▲' : '▼'}</i>`
      ).join('');
      if (h._warn !== html) { h.sprintWarn.innerHTML = html; h._warn = html; }
    }
  }

  function showSprintResults(result, game) {
    clear('sprintResults');
    const r = result ?? {};
    const sp = r.stats?.sprint ?? {};
    const dist = sp.distance ?? Math.round(game?.player?.x ?? 0);
    const maxSpeed = sp.maxSpeed ?? 0;
    const liters = r.stats?.sprayedLiters ?? Math.round(game?.stats?.sprayLiters ?? 0);
    const filth = Math.round((sp.filthMax ?? game?.stats?.filthMax ?? 0) * 100);
    const rating = r.rating ?? { key: 'A', label: '完赛', color: '#ffd76a' };
    screen.innerHTML = `
      <div class="sprint-res-screen">
        <div class="sprint-res-card">
          <div class="sprint-res-kicker mono">SEWER RUN · 勇闯下水道 · 冲刺结束</div>
          <div class="sprint-res-title">${esc(r.cause === 'sprint' ? '时间到' : '翻车了')}</div>
          <div class="sprint-res-main">
            <div class="sprint-res-big"><b class="mono">${dist}</b><span>米</span></div>
            <div class="sprint-res-rating"><b class="mono">${esc(rating.key ?? 'A')}</b><span>${esc(rating.label ?? '完赛')}</span></div>
          </div>
          <div class="sprint-res-stats">
            <div><span>最高速度</span><b class="mono">${maxSpeed}</b></div>
            <div><span>喷射</span><b class="mono">${liters} 升</b></div>
            <div><span>最脏</span><b class="mono">${filth}%</b></div>
          </div>
          <div class="sprint-res-btns"></div>
          <div class="sprint-res-note mono">ENTER 再来一局 · N 下一张 · ESC 选关 · 也可以复制战绩发人</div>
        </div>
      </div>`;
    const box = screen.querySelector('.sprint-res-btns');
    box.appendChild(mkBtn('btn-primary btn-lg', '<span class="btn-main">再来一局</span><span class="btn-sub mono">RETRY</span>', () => call('onSprintRetry')));
    box.appendChild(mkBtn('', '<span class="btn-main">下一张</span><span class="btn-sub mono">NEXT</span>', () => call('onSprintNext')));
    box.appendChild(mkBtn('', '<span class="btn-main">选关</span><span class="btn-sub mono">LEVELS · ESC</span>', () => call('onSprintSelect')));
    const shareBtn = mkBtn('', '<span class="btn-main">复制战绩</span><span class="btn-sub mono">SHARE</span>', () => {
      const text = `我在《粪涌向前》勇闯下水道·${game?.level?.name || '排污主管道'}游了 ${dist} 米，最高速度 ${maxSpeed}，喷射 ${liters} 升，评级 ${rating.key}！`;
      try {
        navigator.clipboard?.writeText(text).then(() => toast('战绩已复制，去粘贴发人', 1600)).catch(() => toast(text, 2600));
      } catch { toast(text, 2600); }
    });
    box.appendChild(shareBtn);
    const lvId = r.stats?.sprint?.levelId;
    const best = lvId && game?.sprintBest ? (game.sprintBest[lvId] ?? 0) : 0;
    const bestEl = document.createElement('div');
    bestEl.className = 'sprint-res-best mono';
    bestEl.textContent = best ? `本关最好：${best} 米${dist >= best ? ' · 新纪录！' : ''}` : '';
    screen.querySelector('.sprint-res-card').insertBefore(bestEl, box);
  }

  /* ==========================================================================
   * TUTORIAL —— 新手教程卡片
   * ======================================================================== */
  function attachTutorialCard(game) {
    if (!hud || !game?.tutorial || hud.tutorialCard) return;
    const card = document.createElement('section');
    card.className = 'tutorial-card';
    card.innerHTML = `
      <div class="tut-head">
        <span class="tut-kicker mono">TUTORIAL · 新手教程</span>
        <span class="tut-count mono"><b class="tut-idx">1</b>/<span class="tut-total">6</span></span>
      </div>
      <div class="tut-title"></div>
      <div class="tut-text"></div>
      <div class="tut-dots"></div>
      <button class="clickable tut-skip" type="button">跳过教程 · SKIP</button>`;
    screen.appendChild(card);
    card.querySelector('.tut-skip').addEventListener('click', () => call('onSkipTutorial'));
    hud.tutorialCard = {
      root: card,
      idx: card.querySelector('.tut-idx'),
      total: card.querySelector('.tut-total'),
      title: card.querySelector('.tut-title'),
      text: card.querySelector('.tut-text'),
      dots: card.querySelector('.tut-dots'),
      step: -1,
    };
  }

  function setTutorialStep(i, info, total) {
    attachTutorialCard(hud?.game);
    const t = hud?.tutorialCard;
    if (!t || !info) return;
    const n = total || 6;
    t.total.textContent = n;
    t.idx.textContent = Math.min(i + 1, n);
    t.title.textContent = info.title || '';
    t.text.textContent = info.text || '';
    if (t.dots.childElementCount !== n) {
      t.dots.innerHTML = Array.from({ length: n }, () => '<i></i>').join('');
    }
    Array.from(t.dots.children).forEach((d, k) => d.classList.toggle('on', k <= i));
    t.step = i;
    t.root.classList.remove('pop');
    void t.root.offsetWidth;
    t.root.classList.add('pop');
  }

  function showTutorialDone() {
    if (hud?.tutorialDone) return;
    if (hud?.tutorialCard) hud.tutorialCard.root.style.display = 'none';
    const done = document.createElement('div');
    done.className = 'tutorial-done';
    done.innerHTML = `
      <div class="tut-done-panel">
        <div class="mono tut-done-kicker">TUTORIAL CLEARED</div>
        <h2 class="tut-done-title">出师了</h2>
        <div class="tut-done-sub">游、吃、喷、换气、切视角都学会了。正式下水吧。</div>
        <div class="tut-done-btns"></div>
        <div class="tut-done-note mono">按 ENTER 开始正式游戏</div>
      </div>`;
    screen.appendChild(done);
    const btns = done.querySelector('.tut-done-btns');
    btns.appendChild(mkBtn('btn-primary btn-lg', '<span class="btn-main">开始正式游戏</span><span class="btn-sub mono">CAMPAIGN · ENTER</span>', () => call('onStartLevel', 0)));
    btns.appendChild(mkBtn('', '<span class="btn-main">再练一遍</span><span class="btn-sub mono">RETRY</span>', () => call('onTutorial')));
    btns.appendChild(mkBtn('', '<span class="btn-main">返回标题</span><span class="btn-sub mono">TITLE</span>', () => call('onTitle')));
    hud = hud || {};
    hud.tutorialDone = done;
  }

  function handleEvent(ev) {
    if (!ev || !hud) return;
    switch (ev.type) {
      case 'eat': pushEat(ev); break;
      case 'combo': popCombo(ev); break;
      case 'hurt': flashHurt(); break;
      case 'death': flashHurt(); showFlavor('……被冲走了。'); break;
      case 'flavor': showFlavor(ev.text); break;
      case 'bossPhase': showPhaseAlert(ev.phase); break;
      default: break;
    }
  }

  /** 世界坐标 → 覆盖层百分比：3D 版优先用渲染层的 project()，没有就退化到屏幕中心 */
  function worldToPct(game, x, y, z) {
    if (typeof game?.project === 'function') {
      const p = game.project(x, y, z ?? 0);
      if (p && p.visible !== false) return [p.x / 16, p.y / 9];
    }
    return [50, 46];
  }

  function pushEat(ev) {
    const h = hud;
    if (!h || !h.floaters) return;
    const [xp, yp] = worldToPct(h.game, ev.x ?? 0, ev.y ?? 0, ev.z ?? 0);
    if (xp < -4 || xp > 104 || yp < -4 || yp > 104) return;
    while (h.floaters.childElementCount >= MAX_FLOATERS) h.floaters.firstElementChild?.remove();
    const mult = ev.mult > 1.02 ? ` <em>×${ev.mult.toFixed(1)}</em>` : '';
    const food = ev.food?.short ?? ev.food?.name ?? '';
    const f = el('div', 'floater');
    f.style.left = clamp(xp, 2, 98).toFixed(2) + '%';
    f.style.top = clamp(yp, 4, 96).toFixed(2) + '%';
    f.innerHTML = `<b class="fl-gain">+${formatNum(ev.gain ?? ev.food?.points ?? 0)}${mult}</b><span class="fl-name">${esc(food)}</span>`;
    if (ev.special) f.classList.add('special', 'special-' + ev.special);
    h.floaters.appendChild(f);
    f.addEventListener('animationend', () => f.remove(), { once: true });
  }

  function popCombo(ev) {
    const h = hud;
    if (!h || !h.comboBanner) return;
    const n = ev.n ?? 0;
    const mult = Math.min(SCORE.COMBO_MAX, 1 + SCORE.COMBO_STEP * Math.max(0, n - 1));
    h.comboBanner.innerHTML = `<span class="cb-x mono">×${mult.toFixed(1)}</span><span class="cb-t">${n} 连吃</span>`;
    h.comboBanner.classList.remove('show');
    void h.comboBanner.offsetWidth; // 强制重排以重启动画
    h.comboBanner.classList.add('show');
  }

  function flashHurt() {
    const h = hud;
    if (!h || !h.hitVig) return;
    h.hitVig.classList.remove('hit');
    void h.hitVig.offsetWidth;
    h.hitVig.classList.add('hit');
  }

  function showFlavor(text) {
    const h = hud;
    if (!h || !h.flavor || !text) return;
    h.flavor.textContent = text;
    h.flavor.classList.remove('show');
    void h.flavor.offsetWidth;
    h.flavor.classList.add('show');
  }

  function showPhaseAlert(phase) {
    const h = hud;
    if (!h || !h.phaseAlert) return;
    const label = BOSS_PHASE_TEXT[phase] ?? phase ?? '';
    h.phaseAlert.innerHTML = `<span class="pa-k mono">BOSS · WARNING</span><span class="pa-t">${esc(label)}</span>`;
    h.phaseAlert.classList.remove('show');
    void h.phaseAlert.offsetWidth;
    h.phaseAlert.classList.add('show');
  }

  /* ==========================================================================
   * 杂项 API
   * ======================================================================== */
  function toast(text, ms = 2000) {
    if (!text) return;
    let layer = screen.querySelector('.toast-layer');
    if (!layer) {
      layer = el('div', 'toast-layer');
      screen.appendChild(layer);
    }
    while (layer.childElementCount >= 4) layer.firstElementChild?.remove();
    const t = el('div', 'toast', String(text));
    const dur = Math.max(600, ms | 0);
    t.style.setProperty('--toast-ms', dur + 'ms');
    layer.appendChild(t);
    t.addEventListener('animationend', () => t.remove(), { once: true });
    setTimeout(() => t.remove(), dur + 400);
  }

  function setMuted(m) {
    muted = !!m;
    root.dataset.muted = muted ? '1' : '0';
    root.classList.toggle('is-muted', muted);
    screen.querySelectorAll('[data-mute-label]').forEach((n) => {
      n.textContent = muted ? 'OFF / 关' : 'ON / 开';
    });
  }

  function setHUDVisible(v) {
    hudVisible = !!v;
    if (hud?.root) hud.root.classList.toggle('hud-off', !hudVisible);
  }

  /* ------------------------------ 每帧更新 ------------------------------ */
  function update(game, dt) {
    if (game?.mode === 'sprint' && game.scene === 'play') { updateSprint(game, dt); return; }
    // 标题页演出必须每帧驱动（不能只在 mode==='title' 时跑：clear() 已经换过 mode，
    // 而 attract 在「标题页之外」也要收到 on:false 收尾，所以这里统一入口）
    if (mode === 'title' || titleRef) { updateTitleAttract(game, dt); return; }
    switch (mode) {
      case 'boot': updateBoot(game); break;
      case 'play': updatePlay(game); break;
      default: break;
    }
  }


  /* ==========================================================================
   * CUSTOMIZE —— 选手自定义（人种/肤色/发色/泳帽/泳裤/泳姿）
   * ======================================================================== */
  function showCustomize(settings, game, strokeInfo) {
    clear('customize');
    const s = { ...(settings || {}) };
    const info = strokeInfo || {};
    const SKINS = [
      { id: 'fair', name: '白皙', color: '#ffe0c4' },
      { id: 'tan', name: '小麦', color: '#e6b48a' },
      { id: 'bronze', name: '古铜', color: '#c68a5a' },
      { id: 'deep', name: '深棕', color: '#8a5a38' },
    ];
    const HAIRS = [
      { id: 'black', name: '黑发', color: '#151210' },
      { id: 'brown', name: '棕发', color: '#5a3a22' },
      { id: 'blond', name: '金发', color: '#d9b45a' },
      { id: 'red', name: '红发', color: '#a8402a' },
      { id: 'silver', name: '银发', color: '#c9c9c9' },
    ];
    const CAPS = ['#ffd76a', '#6ff3ff', '#ff7ac8', '#b7ff6a', '#a98bff', '#f4efe3'];
    const BRIEFS = ['#ff5a1e', '#1b2640', '#6ff3ff', '#b7ff6a', '#ff7ac8', '#0b0f14'];
    const STROKES = [
      { id: 'free', name: '自由泳', en: 'FREESTYLE' },
      { id: 'breast', name: '蛙泳', en: 'BREASTSTROKE' },
      { id: 'fly', name: '蝶泳', en: 'BUTTERFLY' },
      { id: 'back', name: '仰泳', en: 'BACKSTROKE' },
      { id: 'dog', name: '狗刨', en: 'DOGPADDLE' },
    ];

    const swatch = (list, current, key) => list.map((it) => `
      <button type="button" class="clickable cust-swatch ${current === it.id ? 'sel' : ''}"
        data-key="${key}" data-val="${it.id}" title="${it.name}">
        <i style="background:${it.color}"></i><span>${it.name}</span>
      </button>`).join('');

    const dot = (list, current, key) => list.map((c) => `
      <button type="button" class="clickable cust-dot ${String(current).toLowerCase() === c.toLowerCase() ? 'sel' : ''}"
        data-key="${key}" data-val="${c}" title="${c}"><i style="background:${c}"></i></button>`).join('');

    const stroke = (id) => {
      const st = info[id] || {};
      const active = (s.stroke || 'free') === id;
      return `<button type="button" class="clickable cust-stroke ${active ? 'sel' : ''}" data-key="stroke" data-val="${id}">
        <b>${(STROKES.find((x) => x.id === id) || {}).name || id}</b>
        <em class="mono">${(STROKES.find((x) => x.id === id) || {}).en || ''}</em>
        <span>${st.desc || ''}</span>
      </button>`;
    };

    screen.innerHTML = `
      <div class="cust-screen">
        <div class="cust-head">
          <div class="cust-kicker mono">SWIMMER SETUP · 选手配置</div>
          <h2 class="cust-title">先挑个人，再挑个泳姿</h2>
          <div class="cust-sub">人种肤色、发色、泳帽泳裤、泳姿都能换。不同泳姿手感略有差异，选你顺手的。</div>
        </div>
        <div class="cust-body">
          <div class="cust-left">
            <div class="cust-row"><div class="cust-label">人种 / 肤色 <em class="mono">SKIN</em></div><div class="cust-opts">${swatch(SKINS, s.skin, 'skin')}</div></div>
            <div class="cust-row"><div class="cust-label">发色 <em class="mono">HAIR</em></div><div class="cust-opts">${swatch(HAIRS, s.hair, 'hair')}</div></div>
            <div class="cust-row"><div class="cust-label">泳帽 <em class="mono">CAP</em></div><div class="cust-opts">${dot(CAPS, s.cap, 'cap')}</div></div>
            <div class="cust-row"><div class="cust-label">泳裤 <em class="mono">BRIEF</em></div><div class="cust-opts">${dot(BRIEFS, s.brief, 'brief')}</div></div>
          </div>
          <div class="cust-right">
            <div class="cust-label">泳姿 <em class="mono">STROKE</em></div>
            <div class="cust-strokes">${STROKES.map((x) => stroke(x.id)).join('')}</div>
          </div>
        </div>
        <div class="cust-actions">
          <div class="cust-note mono">ENTER 下水 · ESC 返回标题 · 设置会自动保存</div>
          <div class="cust-btns"></div>
        </div>
      </div>`;

    const btns = screen.querySelector('.cust-btns');
    btns.appendChild(mkBtn('btn-primary btn-lg', '<span class="btn-main">下水</span><span class="btn-sub mono">DIVE · ENTER</span>', () => call('onStartGame', { ...s })));
    btns.appendChild(mkBtn('', '<span class="btn-main">返回标题</span><span class="btn-sub mono">TITLE · ESC</span>', () => call('onTitle')));

    screen.querySelectorAll('[data-key]').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.preventDefault();
        const key = b.dataset.key;
        const val = b.dataset.val;
        s[key] = val;
        screen.querySelectorAll(`[data-key="${key}"]`).forEach((x) => x.classList.toggle('sel', x.dataset.val === val));
        try { call('onSettingsChange', { ...s }); } catch (err) { console.error(err); }
      });
    });
  }

  return {
    showBoot, showTitle, showCustomize, showIntro, showPlay, showPause, showResults, showGameOver,
    showBossIntro, showBossDown, showVictory,
    setTutorialStep, showTutorialDone, showUpgrade, showQuiz, showQuizAction,
    showQuizEnter, updateQuizEnter, hideQuizEnter, showSprintSelect, showSprintPlay, showSprintResults,
    update, handleEvent, toast, setMuted, setHUDVisible,
    /** 演出编排实例（main 持有同一份；测试/调试用） */
    get attract() { return attract; },
    get lastTitleMark() { return lastMark; },
    setCameraMode(mode) { if (hud?.camLabel) hud.camLabel.textContent = mode === 'far' ? '远景' : mode === 'fp' ? '第一人称' : mode === 'side' ? '侧视' : '近景'; },
  };
}
