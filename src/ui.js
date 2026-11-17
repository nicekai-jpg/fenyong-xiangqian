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
};

export function createUI(root, handlers = {}) {
  root.innerHTML = '';
  const screen = el('div', 'screen');
  root.appendChild(screen);

  let mode = '';
  let muted = false;
  let hud = null;            // play HUD 缓存（每关重建）
  let bootRef = null;        // boot 缓存
  let helpOpen = false;
  let hudVisible = true;

  const call = (name, ...args) => {
    const fn = handlers[name];
    if (typeof fn !== 'function') return;
    try { fn(...args); } catch (err) { console.error('[ui] handler', name, err); }
  };

  /* ------------------------------ 清屏 ------------------------------ */
  function clear(nextMode) {
    screen.innerHTML = '';
    screen.className = 'screen screen-' + nextMode;
    mode = nextMode;
    hud = null;
    bootRef = null;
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
    screen.innerHTML = `
      <div class="title-screen">
        <div class="title-shade"></div>
        <div class="title-top">
          <div class="brand-line"><i class="brand-dot"></i> DSD <span class="dim">/ 下水道文娱</span></div>
          <div class="title-meta mono">VER 2.0.0 · 3D CHASE CAM</div>
        </div>
        <div class="title-hero">
          <div class="title-kicker"><i></i> 国产3A · 喷屎游泳竞速 <i></i></div>
          <h1 class="game-title">粪涌向前</h1>
          <div class="title-en">DEEP<span class="thin">SEA</span>DELUGE</div>
          <div class="title-tagline">吃得越多，喷得越炸，也越沉。</div>
        </div>
        <div class="title-menu"></div>
        <div class="title-side">
          <div class="side-label mono">CAMPAIGN</div>
          <div class="side-big">三关</div>
          <div class="side-levels">臭水大坝 · 生鲜市场 · 马桶神殿</div>
          <div class="side-divider"></div>
          <div class="side-quote">“万物终将归于马桶。”</div>
          <div class="side-credit mono">WEBGL 3D + WEBAUDIO · 0 依赖</div>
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

    const menu = screen.querySelector('.title-menu');
    const start = mkBtn('btn-primary btn-lg', '<span class="btn-main">开始游戏</span><span class="btn-sub mono">SELECT SWIMMER · ENTER</span>', () => call('onCustomize'));
    const tut = mkBtn('', '<span class="btn-main">新手教程</span><span class="btn-sub mono">TUTORIAL</span>', () => call('onTutorial'));
    const help = mkBtn('', '<span class="btn-main">操作说明</span><span class="btn-sub mono">HOW TO PLAY</span>', () => {
      helpOpen = !helpOpen;
      screen.classList.toggle('help-open', helpOpen);
    });
    const mute = mkBtn('', muteMarkup(), () => call('onToggleMute'));
    const sprintBtn = mkBtn('btn-primary btn-lg', '<span class="btn-main">勇闯下水道</span><span class="btn-sub mono">SEWER RUN · 60S</span>', () => call('onSprint'));
    menu.appendChild(sprintBtn);
    menu.appendChild(start);
    menu.appendChild(tut);
    menu.appendChild(help);
    menu.appendChild(mute);
    const note = el('div', 'menu-note mono');
    note.textContent = 'ENTER / 点击按钮开始 · 零外部素材 · 100% 现场合成';
    menu.appendChild(note);

    screen.querySelector('.help-close')?.addEventListener('click', () => {
      helpOpen = false;
      screen.classList.remove('help-open');
    });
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

    screen.style.setProperty('--accent', rating.color || PALETTE.gold);
    screen.innerHTML = `
      <div class="results-screen">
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
            </div>
          </div>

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
    setTutorialStep, showTutorialDone, showUpgrade, showSprintSelect, showSprintPlay, showSprintResults,
    update, handleEvent, toast, setMuted, setHUDVisible,
    setCameraMode(mode) { if (hud?.camLabel) hud.camLabel.textContent = mode === 'far' ? '远景' : mode === 'fp' ? '第一人称' : mode === 'side' ? '侧视' : '近景'; },
  };
}
