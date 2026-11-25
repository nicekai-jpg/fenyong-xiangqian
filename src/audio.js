// ============================================================================
// audio.js —— WebAudio 程序化 BGM 与音效（零外部音频素材）
// 负责人：audio-dev
// 对外 API（契约见 docs/ARCH.md §4/§5，不改名、不加参数）：
//   createAudio() -> { unlock, playEvent(ev), startMusic(id), stopMusic(),
//                      setIntensity(v), setMuted(b), toggleMute(), muted, ready }
// 依赖：仅浏览器 WebAudio；不读 DOM 状态、不依赖其他模块。
//
// 实现概要：
//   · 音乐：每首曲子是「16 分音符 step sequencer」的循环 pattern（鼓/贝斯/主旋律/
//     和弦垫/编钟），用 AudioContext.currentTime 做 lookahead 前瞻调度（setTimeout
//     25ms 唤醒、提前 140ms 排音符），不依赖 setInterval，抖动不会影响听感。
//   · 音色：全合成。唢呐（双振荡器+共振峰+颤音）、笙（三角波+方波+带通）、
//     编钟/锣（非谐波正弦分音）、管风琴/人声合唱（锯齿波+共振峰）、太鼓/军鼓/
//     踩镲/铜钹（正弦下潜+噪声）。总线挂动态压缩 + 程序化卷积混响（IR 用噪声生成）。
//   · 音效：食物连吃音高随 combo 上行；喷射是常驻噪声床（不是每帧重触发）；
//     Boss 招式、冲水、死亡、胜利各有一发式合成。
//   · 工程：unlock() 前全部安全 no-op；静音走 masterGain 线性归零；限制并发音效；
//     噪声共享 buffer；document.hidden 挂起、恢复；任何音频异常都不外抛。
//
// 3D 版增强（本文件，事件表不变）：
//   · 共用混响：主混响回授串低通（隧道尾音闷），另建一条 0.46s「短冲击混响」，
//     受击/爆炸/Boss 走 impactBus（干声 + 比例湿声），普通音效不加混响。
//   · 喷射：sprayStart = 150→32Hz 下潜 + 噪声爆破 + 高频撕裂 + click（体重大更猛）；
//     spray = 常驻喷流床随 bulk/overdrive/连击(comboDrive) 变厚变嘶，外加低频推力
//     脉冲与气流嘶声；sprayEnd = 断流啪 + 余气嘶嘶 + 两下噗嗤 + 低频尾巴。
//   · 厚重感：hurt/bossHit/toiletJet/bossPhase/bossIntro/bossDown 都加低频下潜
//     （带轻 tanh 失真）与短混响，但峰值受总线压缩与 MASTER_VOL 约束，不刺耳。
//   · 连击驱动 comboDrive：从 eat/combo 事件跟踪（1.8s 无进账则回落），受伤清零。
//
// 冲击力增强 v3（task-11，配 main 的 65ms 顿帧 + 150ms 慢镜）：
//   · sprayStart：0ms 爆炸核 = 60→25Hz 深 sub + 短 tanh 失真 + 噪声爆破 + 瞬态 click，
//     叠 200→40Hz「慢镜下坠」长下滑（0.42s）；65ms 处再补「解冻」气流 + 二次 sub，
//     让顿帧结束时声音把节奏交还。峰值仍走总线压缩 + MASTER 0.55，不爆音。
//   · spray：喷流床新增常驻 4.2kHz 高通「碎石沙沙」层（随连击/overdrive 增强），
//     事件侧加随机高频颗粒 + 约 5Hz 周期 sub 推力脉冲。
//   · hurt/bossHit：双层 sub-boom（一层下潜 + 一层更深更短）+ 低频短混响尾。
//   · bossDown：55→16Hz 超深 sub + 3.2s 低频余震 + 原有巨型冲水；结尾接
//     pentatonic 上行「彩虹钟声」收尾。
// ============================================================================

/* ------------------------------ 常量 ------------------------------ */
const MASTER_VOL = 0.55;      // 总音量（克制：不炸耳）
const MUSIC_VOL = 0.62;       // 音乐子总线
const SFX_VOL = 0.9;          // 音效子总线
const MAX_SFX_EVENTS = 32;    // 同时存活的音效事件上限（冲击层变多，抬到 32 留余量）
const LOOKAHEAD = 0.14;       // 音乐前瞻调度窗口（秒）
const TICK_MS = 25;           // 调度器唤醒间隔（毫秒）

/* ------------------------------ 小工具 ------------------------------ */
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const mtof = (m) => 440 * Math.pow(2, (m - 69) / 12);

// 失真曲线缓存：喷射/爆炸共用，避免每次事件都重新算 Float32Array
const DIST_CURVES = new Map();
function distCurve(amount) {
  const key = Math.round(clamp(amount, 0.5, 8) * 100) / 100;
  const hit = DIST_CURVES.get(key);
  if (hit) return hit;
  const n = 512;
  const c = new Float32Array(n);
  const norm = Math.tanh(key);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    c[i] = Math.tanh(x * key) / norm;
  }
  DIST_CURVES.set(key, c);
  return c;
}

/* ============================================================================
 * 一、曲子数据（模块级只读）
 * 记谱约定：
 *   · 旋律层每小节 16 个 token（16 分音符网格），'.' 休止，数字是相对根音的半音数，
 *     可写 "n:步数" 指定延长；oct 是该层相对根音的八度偏移（半音计）。
 *   · 鼓机用 16 字符网格：'x' 重音 / 'o' 强调 / '.' 空。
 *   · chordLayers 每小节一个和弦（根音+oct 起的半音偏移数组）。
 * ========================================================================== */
function parseSeqBars(barList) {
  const out = [];
  for (let b = 0; b < barList.length; b++) {
    const toks = String(barList[b]).trim().split(/\s+/);
    if (toks.length !== 16 && typeof console !== 'undefined' && console.warn) {
      console.warn('[audio] 旋律小节 token 数不是 16:', toks.length, '|', barList[b]);
    }
    while (toks.length < 16) toks.push('.');
    for (let i = 0; i < 16; i++) {
      const tok = toks[i];
      if (tok === '.' || tok === '-' || tok === '') { out.push(null); continue; }
      const parts = tok.split(':');
      const n = Number(parts[0]);
      const d = parts.length > 1 ? Number(parts[1]) : 1;
      out.push(Number.isFinite(n) ? { n, d: Number.isFinite(d) && d > 0 ? d : 1 } : null);
    }
  }
  return out;
}

function parseGridBars(barList) {
  let s = '';
  for (let b = 0; b < barList.length; b++) {
    const raw = String(barList[b]).replace(/\s+/g, '');
    if (raw.length !== 16 && typeof console !== 'undefined' && console.warn) {
      console.warn('[audio] 鼓机小节长度不是 16:', raw.length, '|', raw);
    }
    s += (raw + '................').slice(0, 16);
  }
  return s;
}

/** 补齐 steps（循环长度，16 的倍数） */
function finalizeTrack(sp) {
  let len = 0;
  if (sp.layers) for (const L of sp.layers) len = Math.max(len, L.seq ? L.seq.length : 0);
  const grids = [sp.kick, sp.snare, sp.hat, sp.tom, sp.crash];
  for (const g of grids) if (g) len = Math.max(len, g.length);
  if (sp.chordLayers) for (const C of sp.chordLayers) len = Math.max(len, (C.bars ? C.bars.length : 0) * 16);
  sp.steps = Math.max(16, Math.ceil(len / 16) * 16);
  return sp;
}

const TRACKS = {
  /* 标题：D 小调，88 BPM，史诗铺垫 → 太鼓推进，编钟 + 弦乐垫 + 低音长鸣 */
  title: {
    id: 'title', bpm: 88, root: 38, intensity: 0.5, fadeIn: 1.1,
    kick: parseGridBars([
      'x.......x.......',
      'x.......x.......',
      'x.......x...x...',
      'x...x...x...x...',
    ]),
    snare: parseGridBars([
      '................',
      '................',
      '....x.......x...',
      '....x.......x...',
    ]),
    hat: parseGridBars([
      '................',
      '................',
      '................',
      '..x...x...x...x.',
    ]),
    layers: [
      { voice: 'bass', oct: 0, hold: 14, peak: 0.14, seq: parseSeqBars([
        '0 . . . . . . . . . . . . . . .',
        '-4 . . . . . . . . . . . . . . .',
        '3 . . . . . . . . . . . . . . .',
        '-2 . . . . . . . . . . . . . . .',
      ]) },
      { voice: 'bell', oct: 36, hold: 5.5, peak: 0.055, seq: parseSeqBars([
        '0 . . . 3 . . . 7 . . . 12 . . .',
        '5 . . . 3 . . . 10 . . . 7 . . .',
        '3 . . . 7 . . . 10 . . . 15 . . .',
        '10 . . . 7 . . . 3 . . . 0 . . .',
      ]) },
    ],
    chordLayers: [
      { voice: 'pad', oct: 12, peak: 0.045, attack: 0.9, release: 1.2, cutoff: 1300,
        bars: [[0, 3, 7], [-4, 0, 3], [3, 7, 10], [-2, 2, 5]] },
    ],
    gongs: [{ step: 0, oct: 0, dur: 3.2, peak: 0.16 }, { step: 32, oct: 0, dur: 3.0, peak: 0.12 }],
  },

  /* 第 1 关：D 小调五声，136 BPM，四踩底鼓 + 唢呐主旋律（臭水坝，泥土味要足） */
  race1: {
    id: 'race1', bpm: 136, root: 38, intensity: 0.62, fadeIn: 0.5,
    kick: parseGridBars(['x...x...x...x...', 'x...x...x...x.x.']),
    snare: parseGridBars(['....x.......x...', '....x.......x...']),
    hat: parseGridBars(['..x...x...x...x.', '..x...x...x...x.']),
    crash: parseGridBars(['x...............', '................']),
    layers: [
      { voice: 'bass', oct: 0, hold: 0.85, peak: 0.19, seq: parseSeqBars([
        '0 . 0 . 0 . 7 . 0 . 0 . 5 . 7 .',
        '0 . 0 . 3 . 7 . 10 . 7 . 5 . 0 .',
      ]) },
      { voice: 'suona', oct: 24, hold: 1.7, peak: 0.085, seq: parseSeqBars([
        '12 . 10 . 7 . 5 . 7 . 10 . 12 . 15 .',
        '10 . 7 . 5 . 3 . 0 . 3 . 5 . 7 .',
      ]) },
    ],
    chordLayers: [
      { voice: 'pad', oct: 12, peak: 0.038, attack: 0.25, release: 0.7, cutoff: 1200,
        bars: [[0, 7], [10, 17]] },
    ],
  },

  /* 第 2 关：E 多利亚，148 BPM，切分贝斯 + 笙味主旋律（生鲜市场，霓虹弹跳） */
  race2: {
    id: 'race2', bpm: 148, root: 40, intensity: 0.62, fadeIn: 0.5,
    kick: parseGridBars(['x..x..x...x..x..', 'x..x..x.x..x..x.']),
    snare: parseGridBars(['....x.......x...', '....x.......x...']),
    hat: parseGridBars(['x.x.x.x.x.x.x.x.', 'x.x.x.x.x.x.x.x.']),
    tom: parseGridBars(['................', '............x.x.']),
    crash: parseGridBars(['x...............', '................']),
    layers: [
      { voice: 'bass', oct: 0, hold: 0.9, peak: 0.18, seq: parseSeqBars([
        '0 . . 0 . 7 . . 0 . 10 . 0 . 7 .',
        '0 . . 0 . 7 . 0 . 10 . 12 . 7 . 0',
      ]) },
      { voice: 'sheng', oct: 24, hold: 1.5, peak: 0.075, seq: parseSeqBars([
        '12 . 10 . 7 . 9 . 10 . 12 . 14 . 12 .',
        '7 . 9 . 10 . 12 . 15 . 12 . 10 . 7 .',
      ]) },
    ],
    chordLayers: [
      { voice: 'pad', oct: 12, peak: 0.038, attack: 0.22, release: 0.7, cutoff: 1250,
        bars: [[12, 19], [5, 12]] },
    ],
  },

  /* 第 3 关：C 弗里几亚，154 BPM，双踩 + 半音 Db 张力（马桶神殿，压过来了） */
  race3: {
    id: 'race3', bpm: 154, root: 36, intensity: 0.7, fadeIn: 0.5,
    kick: parseGridBars(['x..x..x.x..x..x.', 'x..x..x.x..x.x..']),
    snare: parseGridBars(['....x.......x...', '....x.......x...']),
    hat: parseGridBars(['x.x.x.x.x.x.x.x.', 'x.x.x.x.x.x.x.x.']),
    tom: parseGridBars(['................', '..............x.']),
    crash: parseGridBars(['x...............', '................']),
    layers: [
      { voice: 'bass', oct: 0, hold: 0.8, peak: 0.19, seq: parseSeqBars([
        '0 0 . 0 0 0 . 1 0 0 . 0 0 . 1 0',
        '0 0 . 0 0 0 . 10 0 0 . 0 8 . 1 0',
      ]) },
      { voice: 'suona', oct: 24, hold: 1.5, peak: 0.085, seq: parseSeqBars([
        '12 . 13 . 12 . 10 . 8 . 7 . 5 . 3 .',
        '1 . 0 . 3 . 5 . 7 . 8 . 12 . 0 .',
      ]) },
    ],
    chordLayers: [
      { voice: 'pad', oct: 12, peak: 0.04, attack: 0.3, release: 0.8, cutoff: 1100,
        bars: [[12, 19], [8, 15]] },
    ],
  },

  /* Boss：C 半音压迫，96 BPM 半速，管风琴小二度 + 人声合唱 + 定音鼓 + 心跳低音 */
  boss: {
    id: 'boss', bpm: 96, root: 36, intensity: 0.92, fadeIn: 1.2,
    kick: parseGridBars(['x..x............', 'x..x............']),
    snare: parseGridBars(['................', '............x...']),
    hat: parseGridBars(['..x...x...x...x.', '..x...x...x...x.']),
    tom: parseGridBars(['x.....x...x.....', 'x.....x...x...x.']),
    layers: [
      { voice: 'bass', oct: 0, hold: 0.55, peak: 0.17, seq: parseSeqBars([
        '0 . 1 . 0 . 1 . 0 . 1 . 0 . 1 .',
        '0 . 1 . 0 . 6 . 7 . 6 . 0 . 1 .',
      ]) },
      { voice: 'bell', oct: 36, hold: 3, peak: 0.028, seq: parseSeqBars([
        '0 . . . . . . . 1 . . . . . . .',
        '6 . . . . . . . 7 . . . . . . .',
      ]) },
    ],
    chordLayers: [
      { voice: 'organ', oct: 12, peak: 0.045, attack: 0.6, release: 1.1, cutoff: 800,
        bars: [[0, 1, 7], [0, 6, 7]] },
      { voice: 'choir', oct: 0, peak: 0.028, attack: 1.3, release: 1.5, cutoff: 1400,
        bars: [[12, 15, 19], [12, 18, 19]] },
    ],
  },
};

for (const k in TRACKS) finalizeTrack(TRACKS[k]);

/* ============================================================================
 * 二、音频引擎
 * ========================================================================== */
export function createAudio() {
  /* ------------------------------ 状态 ------------------------------ */
  let ctx = null;
  let ready = false;
  let unlocked = false;
  let muted = false;

  let master = null;        // 总音量（静音就归零）
  let comp = null;          // 总线压缩（防爆音）
  let reverb = null;
  let reverbSend = null;
  let musicBus = null;
  let musicFilter = null;   // 强度用低通（暂停时闷掉）
  let musicOut = null;
  let sfxBus = null;
  let sfxSend = null;

  let noiseBuf = null;      // 共享白噪声 buffer
  let spray = null;         // 常驻喷射噪声床
  let lastBulk = 0.3;

  // 3D 隧道/爆炸用的共用混响与「重音」总线（廉价：一条 Convolver 大家一起用）
  let reverbDamp = null;    // 主混响回授低通（隧道里高频闷掉）
  let impactRev = null;     // 短冲击混响（0.46s，受击/爆炸专用）
  let impactSend = null;    // 冲击混响发送
  let impactBus = null;     // 重音总线：干声进 sfxBus，同时按比例送短混响

  // 连击驱动（喷射随 combo/overdrive 变强）：从 eat/combo 事件里跟踪
  let lastCombo = 0;
  let lastComboAt = -1e9;
  let comboDrive = 0;       // 平滑后的 0..1 连击强度

  let activeTrack = null;   // { spec, node, step, nextTime, stepDur, inten, dead }
  let currentTrackId = null;
  let desiredTrackId = null; // unlock 前先记下想放什么
  let bossActive = false;    // Boss 战期间不被 play 场景重入切回竞速曲
  let intensityTarget = 0.6;
  let intensityNow = 0.6;

  const lastAt = Object.create(null);   // 各音效类型限流时间戳
  const sfxErr = Object.create(null);
  const musicErr = Object.create(null);
  let sfxEvents = 0;        // 存活音效事件数（软上限，防爆音/防卡）
  let schedulerTimer = null;
  let visBound = false;

  /* ------------------------------ 基础工具 ------------------------------ */
  function warnOnce(store, key, ...args) {
    if (store[key]) return;
    store[key] = 1;
    if (typeof console !== 'undefined' && console.warn) console.warn('[audio]', key, ...args);
  }

  function getCtor() {
    try {
      if (typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext)) {
        return window.AudioContext || window.webkitAudioContext;
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  /** 音效限流：gap 秒内同类音效只响一次 */
  function rateOk(key, gap) {
    if (!ctx) return false;
    const now = ctx.currentTime;
    if ((lastAt[key] ?? -1e9) + gap > now) return false;
    lastAt[key] = now;
    return true;
  }

  /** 音效并发软预算 */
  function sfxGuard() {
    if (sfxEvents >= MAX_SFX_EVENTS) return false;
    sfxEvents++;
    setTimeout(() => { sfxEvents = Math.max(0, sfxEvents - 1); }, 420);
    return true;
  }

  /** 包络：短 attack + 平台 + release，保证指数段目标永远 > 0（不抛错、不爆音） */
  function envGain(peak, t, dur, attack, release) {
    const g = ctx.createGain();
    const p = Math.max(0.0003, peak);
    const d = Math.max(0.03, dur);
    const atk = clamp(attack == null ? 0.006 : attack, 0.002, d * 0.6);
    const rel = clamp(release == null ? d * 0.35 : release, 0.015, d * 0.9);
    const holdEnd = Math.max(t + atk, t + d - rel);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(p, t + atk);
    g.gain.setValueAtTime(p, holdEnd);
    g.gain.exponentialRampToValueAtTime(0.0001, t + d);
    return g;
  }

  function cleanup(nodes, src) {
    if (!src) return;
    src.onended = () => {
      for (let i = 0; i < nodes.length; i++) {
        try { nodes[i].disconnect(); } catch (e) { /* ignore */ }
      }
    };
  }

  /* ------------------------------ 基础音色 ------------------------------ */
  /** 单振荡器 + 可选低通/滑音 */
  function tone(t, dest, freq, dur, o) {
    o = o || {};
    const d = Math.max(0.03, dur);
    const f = clamp(freq, 18, 16000);
    const g = envGain(o.peak == null ? 0.12 : o.peak, t, d, o.attack, o.release);
    const osc = ctx.createOscillator();
    osc.type = o.type || 'sine';
    osc.frequency.setValueAtTime(f, t);
    if (o.glideTo) osc.frequency.exponentialRampToValueAtTime(clamp(o.glideTo, 18, 16000), t + d * 0.92);
    if (o.detune) osc.detune.setValueAtTime(o.detune, t);
    const nodes = [g, osc];
    let tail = g;
    if (o.filter) {
      const bq = ctx.createBiquadFilter();
      bq.type = o.filter.type || 'lowpass';
      bq.frequency.setValueAtTime(clamp(o.filter.freq == null ? 1200 : o.filter.freq, 40, 18000), t);
      if (o.filter.freqTo) bq.frequency.exponentialRampToValueAtTime(clamp(o.filter.freqTo, 40, 18000), t + d);
      bq.Q.value = o.filter.q == null ? 0.8 : o.filter.q;
      if (o.filter.gain != null) bq.gain.value = o.filter.gain;
      g.connect(bq);
      tail = bq;
      nodes.push(bq);
    }
    osc.connect(g);
    tail.connect(dest);
    osc.start(t);
    osc.stop(t + d + 0.03);
    cleanup(nodes, osc);
    return g;
  }

  /** 噪声（共享 buffer + 滤波扫频） */
  function noise(t, dest, dur, o) {
    o = o || {};
    if (!noiseBuf) return null;
    const d = Math.max(0.03, dur);
    const src = ctx.createBufferSource();
    src.buffer = noiseBuf;
    src.loop = true;
    src.playbackRate.setValueAtTime(clamp(o.rate == null ? 1 : o.rate, 0.25, 4), t);
    const bq = ctx.createBiquadFilter();
    bq.type = o.type || 'lowpass';
    bq.frequency.setValueAtTime(clamp(o.freq == null ? 1200 : o.freq, 30, 18000), t);
    if (o.freqTo) bq.frequency.exponentialRampToValueAtTime(clamp(o.freqTo, 30, 18000), t + d * 0.9);
    bq.Q.value = o.q == null ? 0.7 : o.q;
    const g = envGain(o.peak == null ? 0.15 : o.peak, t, d, o.attack, o.release);
    src.connect(bq);
    bq.connect(g);
    g.connect(dest);
    src.start(t, Math.random() * 1.2);
    src.stop(t + d + 0.02);
    cleanup([src, bq, g], src);
    return g;
  }

  /* ------------------------------ 乐器 ------------------------------ */
  function bassVoice(t, dest, freq, dur, peak) {
    const d = Math.max(0.06, dur);
    const f = clamp(freq, 28, 400);
    const g = envGain(peak, t, d, 0.007, Math.min(0.2, d * 0.6));
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(clamp(f * 8, 240, 1800), t);
    lp.Q.value = 0.9;
    g.connect(lp);
    lp.connect(dest);
    const saw = ctx.createOscillator();
    saw.type = 'sawtooth';
    saw.frequency.value = f;
    const sine = ctx.createOscillator();
    sine.type = 'sine';
    sine.frequency.value = f;
    const sg = ctx.createGain();
    sg.gain.value = 0.9;
    saw.connect(g);
    sine.connect(sg);
    sg.connect(g);
    saw.start(t); sine.start(t);
    saw.stop(t + d + 0.03); sine.stop(t + d + 0.03);
    cleanup([g, lp, saw, sine, sg], saw);
  }

  /** 合成唢呐：锯齿+方波、共振峰、5.6Hz 颤音 —— 国产 3A 的灵魂 */
  function suonaVoice(t, dest, freq, dur, peak) {
    const d = Math.max(0.08, dur);
    const f = clamp(freq, 60, 2600);
    const g = envGain(peak, t, d, 0.02, Math.min(0.3, d * 0.6));
    const bp = ctx.createBiquadFilter();
    bp.type = 'peaking';
    bp.frequency.setValueAtTime(clamp(f * 3.1, 800, 2800), t);
    bp.Q.value = 2.2;
    bp.gain.value = 6;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(clamp(f * 7, 1400, 5200), t);
    lp.frequency.exponentialRampToValueAtTime(clamp(f * 4, 900, 3600), t + d);
    lp.Q.value = 1.0;
    g.connect(bp);
    bp.connect(lp);
    lp.connect(dest);
    const o1 = ctx.createOscillator();
    o1.type = 'sawtooth';
    o1.frequency.value = f;
    const o2 = ctx.createOscillator();
    o2.type = 'square';
    o2.frequency.value = f;
    o2.detune.value = 7;
    const mix = ctx.createGain();
    mix.gain.value = 0.3;
    o1.connect(g);
    o2.connect(mix);
    mix.connect(g);
    const lfo = ctx.createOscillator();
    lfo.type = 'sine';
    lfo.frequency.value = 5.6;
    const lg = ctx.createGain();
    lg.gain.value = 6.5; // 音分
    lfo.connect(lg);
    lg.connect(o1.detune);
    lg.connect(o2.detune);
    o1.start(t); o2.start(t); lfo.start(t);
    o1.stop(t + d + 0.03); o2.stop(t + d + 0.03); lfo.stop(t + d + 0.03);
    cleanup([g, bp, lp, o1, o2, mix, lfo, lg], o1);
  }

  /** 合成笙：三角波 + 高八度方波，带通，圆润一点 */
  function shengVoice(t, dest, freq, dur, peak) {
    const d = Math.max(0.08, dur);
    const f = clamp(freq, 60, 2600);
    const g = envGain(peak, t, d, 0.018, Math.min(0.32, d * 0.7));
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(clamp(f * 2, 300, 5000), t);
    bp.Q.value = 1.4;
    g.connect(bp);
    bp.connect(dest);
    const tri = ctx.createOscillator();
    tri.type = 'triangle';
    tri.frequency.value = f;
    const sq = ctx.createOscillator();
    sq.type = 'square';
    sq.frequency.value = f * 2;
    sq.detune.value = -6;
    const sqg = ctx.createGain();
    sqg.gain.value = 0.16;
    tri.connect(g);
    sq.connect(sqg);
    sqg.connect(g);
    tri.start(t); sq.start(t);
    tri.stop(t + d + 0.03); sq.stop(t + d + 0.03);
    cleanup([g, bp, tri, sq, sqg], tri);
  }

  /** 编钟：非谐波正弦分音，长衰减 */
  function bellVoice(t, dest, freq, dur, peak) {
    const d = Math.max(0.15, dur);
    const ratios = [1, 2.01, 2.98, 4.16, 5.43];
    const amps = [1, 0.5, 0.3, 0.16, 0.09];
    for (let i = 0; i < ratios.length; i++) {
      tone(t, dest, freq * ratios[i], d * (1 - i * 0.1), {
        type: 'sine', peak: peak * amps[i], attack: 0.002, release: d * 0.85,
      });
    }
  }

  /** 锣：更低更闷的非谐波 + 噪声涌 */
  function gongVoice(t, dest, baseFreq, dur, peak) {
    const d = Math.max(0.5, dur);
    const ratios = [1, 1.47, 2.09, 2.56, 3.11, 4.13];
    const amps = [1, 0.62, 0.45, 0.3, 0.2, 0.11];
    for (let i = 0; i < ratios.length; i++) {
      tone(t, dest, baseFreq * ratios[i], d * (1 - i * 0.07), {
        type: 'sine', peak: peak * amps[i], attack: 0.006, release: d * 0.8,
      });
    }
    noise(t, dest, Math.min(1.2, d * 0.4), {
      type: 'lowpass', freq: 700, freqTo: 160, peak: peak * 0.6, attack: 0.01, release: d * 0.3,
    });
  }

  /** 和弦垫 / 管风琴 / 人声合唱 */
  function chordVoice(kind, t, dest, freqs, dur, peak, opt) {
    opt = opt || {};
    const d = Math.max(0.2, dur);
    const g = envGain(peak, t, d, opt.attack == null ? 0.35 : opt.attack, opt.release == null ? 0.8 : opt.release);
    const nodes = [g];
    const bus = ctx.createGain();
    bus.gain.value = 0.25; // 多个锯齿波求和后归一，防削波
    nodes.push(bus);
    let firstOsc = null;
    for (let i = 0; i < freqs.length; i++) {
      const f = clamp(freqs[i], 30, 4000);
      const dets = [-6, 6];
      for (let k = 0; k < 2; k++) {
        const o = ctx.createOscillator();
        o.type = 'sawtooth';
        o.frequency.value = f;
        o.detune.value = dets[k] + (kind === 'organ' ? 0 : k ? 3 : -3);
        o.connect(bus);
        nodes.push(o);
        if (!firstOsc) firstOsc = o;
        o.start(t);
        o.stop(t + d + 0.05);
      }
    }
    let out = bus;
    if (kind === 'choir') {
      const f1 = ctx.createBiquadFilter();
      f1.type = 'bandpass';
      f1.frequency.value = 720;
      f1.Q.value = 3.5;
      const f2 = ctx.createBiquadFilter();
      f2.type = 'bandpass';
      f2.frequency.value = 1180;
      f2.Q.value = 4.5;
      const mix = ctx.createGain();
      mix.gain.value = 0.7;
      bus.connect(f1);
      bus.connect(f2);
      f1.connect(mix);
      f2.connect(mix);
      nodes.push(f1, f2, mix);
      out = mix;
    } else {
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(clamp(opt.cutoff == null ? 1400 : opt.cutoff, 200, 6000), t);
      lp.Q.value = 0.7;
      bus.connect(lp);
      nodes.push(lp);
      out = lp;
    }
    out.connect(g);
    g.connect(dest);
    cleanup(nodes, firstOsc);
  }

  /* ------------------------------ 鼓组 ------------------------------ */
  function kickDrum(t, dest, peak) {
    tone(t, dest, 150, 0.26, { type: 'sine', peak, attack: 0.003, release: 0.22, glideTo: 44 });
    tone(t, dest, 1100, 0.03, { type: 'square', peak: peak * 0.07, attack: 0.002, release: 0.02 });
  }

  function snareDrum(t, dest, peak) {
    noise(t, dest, 0.16, { type: 'bandpass', freq: 1900, q: 0.9, peak, attack: 0.002, release: 0.13 });
    tone(t, dest, 190, 0.08, { type: 'triangle', peak: peak * 0.6, attack: 0.002, release: 0.06, glideTo: 150 });
  }

  function hatDrum(t, dest, peak, open) {
    noise(t, dest, open ? 0.16 : 0.05, {
      type: 'highpass', freq: open ? 6800 : 8600, q: 0.6, peak,
      attack: 0.002, release: open ? 0.14 : 0.04,
    });
  }

  function tomDrum(t, dest, freq, dur, peak) {
    const d = Math.max(0.15, dur);
    tone(t, dest, clamp(freq, 40, 420), d, {
      type: 'sine', peak, attack: 0.004, release: Math.max(0.12, d * 0.8), glideTo: freq * 0.55,
    });
    noise(t, dest, Math.max(0.1, d * 0.4), {
      type: 'lowpass', freq: 450, peak: peak * 0.5, attack: 0.002, release: d * 0.35,
    });
  }

  function crashDrum(t, dest, peak, dur) {
    const d = Math.max(0.4, dur);
    noise(t, dest, d, { type: 'highpass', freq: 4200, q: 0.5, peak, attack: 0.004, release: d * 0.95 });
    noise(t, dest, d * 0.5, { type: 'bandpass', freq: 9000, q: 0.7, peak: peak * 0.4, attack: 0.003, release: d * 0.4 });
  }

  /* ------------------------------ 喷射噪声床 ------------------------------ */
  function makeDistCurve(amount) {
    return distCurve(amount);
  }

  function ensureSprayBed() {
    if (spray || !ctx || !sfxBus) return spray;
    const src = ctx.createBufferSource();
    src.buffer = noiseBuf;
    src.loop = true;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 520;
    bp.Q.value = 0.8;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 2200;
    const shaper = ctx.createWaveShaper();
    try {
      shaper.curve = makeDistCurve(2.2);
      shaper.oversample = '2x';
    } catch (e) { /* ignore */ }
    const g = ctx.createGain();
    g.gain.value = 0.0001;
    const rumble = ctx.createOscillator();
    rumble.type = 'sine';
    rumble.frequency.value = 52;
    const rumbleGain = ctx.createGain();
    rumbleGain.gain.value = 0.0001;
    const lfo = ctx.createOscillator();
    lfo.type = 'sine';
    lfo.frequency.value = 7.3;
    const lfoGain = ctx.createGain();
    lfoGain.gain.value = 220;
    lfo.connect(lfoGain);
    lfoGain.connect(bp.frequency);
    // 持续「碎石/颗粒」高频沙沙层：复用同一噪源，单独高通 + 极低增益
    const gritHp = ctx.createBiquadFilter();
    gritHp.type = 'highpass';
    gritHp.frequency.value = 4200;
    gritHp.Q.value = 0.6;
    const gritG = ctx.createGain();
    gritG.gain.value = 0.0001;
    src.connect(bp);
    bp.connect(lp);
    lp.connect(shaper);
    shaper.connect(g);
    g.connect(sfxBus);
    src.connect(gritHp);
    gritHp.connect(gritG);
    gritG.connect(sfxBus);
    rumble.connect(rumbleGain);
    rumbleGain.connect(sfxBus);
    const now = ctx.currentTime;
    src.start(now);
    rumble.start(now);
    lfo.start(now);
    spray = { src, bp, lp, shaper, g, rumble, rumbleGain, lfo, lfoGain, gritHp, gritG, lastT: 0 };
    return spray;
  }

  /**
   * 喷射床电平平滑。
   * v     0..1 基础强度（体型/overdrive 决定）
   * tc    时间常数
   * drive 0..1 连击驱动：越高越嘶、越厚、低频轰鸣越低沉（「越连越炸」）
   */
  function setSprayLevel(v, tc, drive) {
    if (!spray) return;
    const now = ctx.currentTime;
    const vv = clamp(v, 0, 1);
    const dv = clamp(drive == null ? comboDrive : drive, 0, 1);
    const target = Math.max(0.0001, vv);
    const k = Math.max(0.02, tc || 0.06);
    spray.g.gain.setTargetAtTime(target, now, k);
    spray.rumbleGain.gain.setTargetAtTime(target * (0.5 + 0.3 * dv), now, k);
    if (spray.rumble) spray.rumble.frequency.setTargetAtTime(46 + 16 * vv + 24 * dv, now, 0.12);
    spray.bp.frequency.setTargetAtTime(300 + 620 * vv + 360 * dv, now, 0.08);
    spray.lp.frequency.setTargetAtTime(1100 + 2800 * vv + 1900 * dv, now, 0.08);
    if (spray.lfoGain) spray.lfoGain.gain.setTargetAtTime(180 + 160 * vv + 90 * dv, now, 0.1);
    // 颗粒沙沙层：随连击/overdrive 增强（持续喷也有「碎石在飞」的质感）
    if (spray.gritG) spray.gritG.gain.setTargetAtTime(0.010 + 0.028 * vv + 0.035 * dv, now, 0.1);
  }

  function stopSprayBed() {
    if (!spray) return;
    spray.lastT = 0;
    try { setSprayLevel(0, 0.1); } catch (e) { /* ignore */ }
  }

  /* ------------------------------ 总线/混响 ------------------------------ */
  function makeImpulse(seconds, decay) {
    const n = Math.max(1, Math.floor(ctx.sampleRate * seconds));
    const buf = ctx.createBuffer(2, n, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const data = buf.getChannelData(ch);
      for (let i = 0; i < n; i++) {
        data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / n, decay);
      }
    }
    return buf;
  }

  function buildGraph() {
    master = ctx.createGain();
    master.gain.value = muted ? 0 : MASTER_VOL;

    comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -9;
    comp.knee.value = 18;
    comp.ratio.value = 3.5;
    comp.attack.value = 0.004;
    comp.release.value = 0.22;
    master.connect(comp);
    comp.connect(ctx.destination);

    // 程序化卷积混响（IR 就是一段衰减噪声，零素材）
    // 主混响 = 隧道空间；回授串一级低通，尾音不刺耳（3D 隧道的高频被水/管壁吃掉）
    try {
      reverb = ctx.createConvolver();
      reverb.buffer = makeImpulse(1.7, 2.8);
      reverbSend = ctx.createGain();
      reverbSend.gain.value = 0.20;
      reverbDamp = ctx.createBiquadFilter();
      reverbDamp.type = 'lowpass';
      reverbDamp.frequency.value = 3000;
      reverbDamp.Q.value = 0.5;
      reverbSend.connect(reverb);
      reverb.connect(reverbDamp);
      reverbDamp.connect(master);
    } catch (e) {
      reverb = null;
      reverbSend = null;
      reverbDamp = null;
    }

    // 短冲击混响：受击/爆炸/Boss 用，0.46s 快速衰减、不给低频拖泥带水
    try {
      impactRev = ctx.createConvolver();
      impactRev.buffer = makeImpulse(0.46, 4.2);
      impactSend = ctx.createGain();
      impactSend.gain.value = 0.34;
      const idamp = ctx.createBiquadFilter();
      idamp.type = 'lowpass';
      idamp.frequency.value = 5200;
      impactSend.connect(impactRev);
      impactRev.connect(idamp);
      idamp.connect(master);
    } catch (e) {
      impactRev = null;
      impactSend = null;
    }

    musicBus = ctx.createGain();
    musicBus.gain.value = MUSIC_VOL;
    musicFilter = ctx.createBiquadFilter();
    musicFilter.type = 'lowpass';
    musicFilter.frequency.value = 3000;
    musicFilter.Q.value = 0.6;
    musicOut = ctx.createGain();
    musicOut.gain.value = 0.62;
    musicBus.connect(musicFilter);
    musicFilter.connect(musicOut);
    musicOut.connect(master);
    if (reverbSend) {
      const ms = ctx.createGain();
      ms.gain.value = 0.35;
      musicFilter.connect(ms);
      ms.connect(reverbSend);
    }

    sfxBus = ctx.createGain();
    sfxBus.gain.value = SFX_VOL;
    sfxBus.connect(master);
    if (reverbSend) {
      sfxSend = ctx.createGain();
      sfxSend.gain.value = 0.25;
      sfxBus.connect(sfxSend);
      sfxSend.connect(reverbSend);
    }

    // 「重音」总线：干声照常进 sfxBus，同时分一路进短冲击混响。
    // 受击/爆炸/Boss 这类要「厚」的音都走这里，普通音效不增加混响。
    impactBus = ctx.createGain();
    impactBus.gain.value = 1;
    impactBus.connect(sfxBus);
    if (impactSend) {
      const iw = ctx.createGain();
      iw.gain.value = 0.42; // 湿声比例（克制：能听出空间但不会糊）
      impactBus.connect(iw);
      iw.connect(impactSend);
    }

    noiseBuf = (() => {
      const n = Math.floor(ctx.sampleRate * 2);
      const buf = ctx.createBuffer(1, n, ctx.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < n; i++) data[i] = Math.random() * 2 - 1;
      return buf;
    })();
  }

  function applyMute() {
    if (!ctx || !master) return;
    const now = ctx.currentTime;
    const target = muted ? 0 : MASTER_VOL;
    try {
      master.gain.cancelScheduledValues(now);
      master.gain.setValueAtTime(Math.max(0, master.gain.value), now);
      master.gain.linearRampToValueAtTime(target, now + (muted ? 0.045 : 0.12));
    } catch (e) { /* ignore */ }
  }

  function applyIntensity(v) {
    intensityTarget = clamp(Number(v) || 0, 0, 1);
    if (!ctx || !musicFilter || !musicOut) return;
    const now = ctx.currentTime;
    const cutoff = 700 + 5200 * Math.pow(intensityTarget, 1.25);
    const gain = 0.30 + 0.52 * intensityTarget;
    try {
      musicFilter.frequency.setTargetAtTime(cutoff, now, 0.09);
      musicOut.gain.setTargetAtTime(gain, now, 0.12);
    } catch (e) { /* ignore */ }
  }

  /* ------------------------------ 爆炸/厚重音底色 ------------------------------ */
  /** 需要「厚」的音走这条总线：干声 + 短混响湿声 */
  function heavyDest() {
    return impactBus || sfxBus;
  }

  /**
   * 左右声像总线（标题页那些"从左边/右边窜过来"的音用）。
   * 浏览器不支持 StereoPanner 时返回 null，调用方退回 heavyDest()。
   */
  const panBuses = {};
  function panDest(side) {
    if (!ctx || !ctx.createStereoPanner) return null;
    if (panBuses[side]) return panBuses[side];
    const g = ctx.createGain();
    const pn = ctx.createStereoPanner();
    pn.pan.value = side * 0.9;
    g.connect(pn);
    pn.connect(heavyDest());
    panBuses[side] = g;
    return g;
  }

  /**
   * 低频冲击（爆炸/受击/喷射起爆的「脚感」）。
   * sine 指数下潜 + 可选轻失真副本（tanh），失真副本让它在小音量下也有颗粒感。
   */
  function subBoom(t, dest, f0, f1, dur, peak, drive) {
    const d = Math.max(0.06, dur);
    const p = Math.max(0.0005, peak);
    tone(t, dest, clamp(f0, 20, 400), d, {
      type: 'sine', peak: p, attack: 0.003, release: d * 0.86, glideTo: clamp(f1, 18, 400),
    });
    if (!drive) return;
    try {
      const osc = ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(clamp(f0 * 1.5, 20, 600), t);
      osc.frequency.exponentialRampToValueAtTime(clamp(f1 * 1.5, 18, 600), t + d * 0.9);
      const sh = ctx.createWaveShaper();
      sh.curve = makeDistCurve(drive);
      sh.oversample = '2x';
      const g = envGain(p * 0.4, t, d, 0.003, d * 0.8);
      osc.connect(sh);
      sh.connect(g);
      g.connect(dest);
      osc.start(t);
      osc.stop(t + d + 0.03);
      cleanup([sh, g, osc], osc);
    } catch (e) { /* ignore */ }
  }

  /** 一发式「撞击」：低频下潜 + 短噪声爆破 + 可选瞬态 click，全部走重音总线 */
  function impactHit(t, o) {
    o = o || {};
    const dest = heavyDest();
    const peak = o.peak == null ? 0.3 : o.peak;
    const d = o.dur == null ? 0.34 : o.dur;
    subBoom(t, dest, o.f0 == null ? 170 : o.f0, o.f1 == null ? 34 : o.f1, d, peak, o.drive == null ? 2.0 : o.drive);
    if (o.noise !== false) {
      noise(t, dest, Math.min(0.45, d * 0.8), {
        type: 'lowpass', freq: o.nf == null ? 1500 : o.nf, freqTo: 180,
        peak: peak * 0.55, attack: 0.002, release: d * 0.55,
      });
    }
    if (o.click) {
      tone(t, sfxBus, o.click, 0.03, {
        type: 'square', peak: peak * 0.11, attack: 0.001, release: 0.025,
        filter: { type: 'lowpass', freq: 2800 },
      });
    }
  }

  /* ------------------------------ 音乐调度 ------------------------------ */
  function gridHit(grid, step) {
    if (!grid) return 0;
    const c = grid.charAt(step % grid.length);
    return c === 'o' ? 2 : c === 'x' ? 1 : 0;
  }

  function voicePlay(voice, t, dest, freq, dur, peak, cfg) {
    switch (voice) {
      case 'bass': bassVoice(t, dest, freq, dur, peak); break;
      case 'suona': suonaVoice(t, dest, freq, dur, peak); break;
      case 'sheng': shengVoice(t, dest, freq, dur, peak); break;
      case 'bell': bellVoice(t, dest, freq, dur, peak); break;
      default: tone(t, dest, freq, dur, { type: 'triangle', peak, attack: 0.006, release: Math.min(0.2, dur * 0.6) });
    }
  }

  function scheduleStep(tr, step, t) {
    const sp = tr.spec;
    const dest = tr.node;
    const inten = tr.inten;

    let h = gridHit(sp.kick, step);
    if (h) kickDrum(t, dest, (h === 2 ? 0.6 : 0.44) * (0.8 + 0.25 * inten));
    h = gridHit(sp.snare, step);
    if (h) snareDrum(t, dest, (h === 2 ? 0.3 : 0.22) * (0.85 + 0.15 * inten));
    h = gridHit(sp.hat, step);
    if (h) hatDrum(t, dest, (h === 2 ? 0.075 : 0.042) * (0.8 + 0.3 * inten), h === 2);
    h = gridHit(sp.tom, step);
    if (h) tomDrum(t, dest, mtof(sp.root + 7), 0.34, 0.3 * (0.8 + 0.3 * inten));
    h = gridHit(sp.crash, step);
    if (h) crashDrum(t, dest, 0.1 * (0.8 + 0.2 * inten), 1.2);

    if (sp.layers) {
      for (let i = 0; i < sp.layers.length; i++) {
        const L = sp.layers[i];
        const e = L.seq ? L.seq[step] : null;
        if (!e) continue;
        const freq = mtof(sp.root + L.oct + e.n);
        const dur = Math.max(0.07, tr.stepDur * L.hold * e.d);
        voicePlay(L.voice, t, dest, freq, dur, L.peak * (0.85 + 0.15 * inten), L);
      }
    }

    if (step % 16 === 0 && sp.chordLayers) {
      const bar = (step / 16) | 0;
      for (let i = 0; i < sp.chordLayers.length; i++) {
        const CL = sp.chordLayers[i];
        if (!CL.bars) continue;
        const notes = CL.bars[bar % CL.bars.length];
        if (!notes) continue;
        const freqs = notes.map((n) => mtof(sp.root + (CL.oct == null ? 12 : CL.oct) + n));
        const dur = tr.stepDur * 16 * (CL.hold == null ? 0.98 : CL.hold);
        chordVoice(CL.voice, t, dest, freqs, dur, (CL.peak || 0.04) * (0.8 + 0.2 * inten), CL);
      }
    }

    if (sp.gongs) {
      for (let i = 0; i < sp.gongs.length; i++) {
        const gg = sp.gongs[i];
        if (gg.step === step) {
          gongVoice(t, dest, mtof(sp.root + (gg.oct || 0)), gg.dur || 3, gg.peak || 0.15);
        }
      }
    }
  }

  function fadeOutTrack(tr, sec) {
    if (!tr || tr.dead) return;
    tr.dead = true;
    try {
      const now = ctx.currentTime;
      const g = tr.node.gain;
      g.cancelScheduledValues(now);
      g.setValueAtTime(Math.max(0.0001, g.value), now);
      g.exponentialRampToValueAtTime(0.0001, now + sec);
    } catch (e) { /* ignore */ }
    setTimeout(() => {
      try { tr.node.disconnect(); } catch (e) { /* ignore */ }
    }, (sec + 0.6) * 1000);
  }

  function beginTrack(id) {
    const sp = TRACKS[id];
    if (!sp || !ctx || !musicBus) return;
    if (activeTrack) fadeOutTrack(activeTrack, 0.45);
    const now = ctx.currentTime;
    const node = ctx.createGain();
    node.gain.setValueAtTime(0.0001, now);
    node.gain.exponentialRampToValueAtTime(1, now + (sp.fadeIn || 0.5));
    node.connect(musicBus);
    activeTrack = {
      spec: sp,
      node,
      step: 0,
      nextTime: now + 0.06,
      stepDur: 60 / sp.bpm / 4,
      inten: intensityTarget,
      dead: false,
    };
    currentTrackId = id;
    applyIntensity(sp.intensity == null ? 0.6 : sp.intensity);
  }

  function tickBody() {
    if (!ctx) return;
    const now = ctx.currentTime;
    if (!ready) return;
    if (muted || ctx.state !== 'running') {
      // 静音/挂起期间不排音符；把时间轴拉回现在，恢复时不会补放积压音符
      if (ctx.state === 'running' && activeTrack) {
        if (activeTrack.nextTime < now + 0.02) activeTrack.nextTime = now + 0.02;
      }
      return;
    }
    intensityNow += (intensityTarget - intensityNow) * 0.08;
    // 连击驱动平滑：1.8s 内吃到东西保持；断连后缓慢回落（不做硬切，避免喷射音抽动）
    const comboAlive = now - lastComboAt < 1.8 ? clamp(lastCombo / 14, 0, 1) : 0;
    comboDrive += (comboAlive - comboDrive) * (comboAlive > comboDrive ? 0.22 : 0.04);
    const tr = activeTrack;
    if (tr && !tr.dead) {
      if (tr.nextTime < now - 0.05) tr.nextTime = now + 0.02;
      tr.inten += (intensityTarget - tr.inten) * 0.06;
      const horizon = now + LOOKAHEAD;
      let guard = 0;
      while (tr.nextTime < horizon && guard++ < 64) {
        try {
          scheduleStep(tr, tr.step, tr.nextTime);
        } catch (err) {
          tr.dead = true;
          warnOnce(musicErr, 'schedule', err && err.message ? err.message : err);
          break;
        }
        tr.step++;
        if (tr.step >= tr.spec.steps) tr.step = 0;
        tr.nextTime += tr.stepDur;
      }
    }
    // 喷射床看门狗：喷射事件断流（切场景/松手）0.22s 后自动收声
    if (spray && spray.lastT > 0 && now - spray.lastT > 0.22) {
      spray.lastT = 0;
      try { setSprayLevel(0, 0.09); } catch (e) { /* ignore */ }
    }
  }

  function tick() {
    if (!ctx) return;
    schedulerTimer = setTimeout(tick, TICK_MS);
    try {
      tickBody();
    } catch (err) {
      warnOnce(musicErr, 'tick', err && err.message ? err.message : err);
    }
  }

  function onVisibility() {
    if (!ctx) return;
    try {
      if (typeof document !== 'undefined' && document.hidden) {
        const p = ctx.suspend();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } else {
        const p = ctx.resume();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      }
    } catch (e) { /* ignore */ }
  }

  /* ------------------------------ 音效事件 ------------------------------ */
  function eatSfx(ev, t) {
    const combo = clamp(ev.combo | 0, 0, 14);
    const scale = [0, 2, 4, 7, 9, 12, 14, 16, 19, 21, 24, 26, 28, 31, 33];
    const f = mtof(72 + (scale[combo] || 0));
    const peak = 0.12 + Math.min(0.07, combo * 0.005);
    tone(t, sfxBus, f, 0.16, { type: 'triangle', peak, attack: 0.004, release: 0.12 });
    tone(t, sfxBus, f * 2, 0.09, { type: 'sine', peak: peak * 0.35, attack: 0.003, release: 0.07 });
    noise(t, sfxBus, 0.09, { type: 'lowpass', freq: 900, freqTo: 300, peak: 0.1, attack: 0.003, release: 0.07 });
    if (ev.special) {
      bellVoice(t + 0.02, sfxBus, f * 2, 0.55, 0.06);
    } else if (ev.food && ev.food.tier >= 3) {
      bellVoice(t + 0.02, sfxBus, f * 1.5, 0.5, 0.045);
    }
    // 清脆感：高八度的短 ping + 高连击时的「叮」——很轻，只提亮，不盖音乐
    const tier = ev.food && ev.food.tier ? ev.food.tier : 1;
    if (tier >= 2) {
      tone(t, sfxBus, f * 3.02, 0.06, {
        type: 'sine', peak: 0.018 + Math.min(0.014, combo * 0.0012),
        attack: 0.001, release: 0.055,
      });
    }
    if (combo >= 4 && rateOk('eatChime', 0.12)) {
      bellVoice(t + 0.01, sfxBus, f * 4, 0.22, 0.016);
    }
  }

  function comboChangeSfx(ev, t) {
    const base = 72 + Math.min(12, ev.n | 0);
    const steps = [0, 4, 7, 12];
    for (let i = 0; i < steps.length; i++) {
      bellVoice(t + i * 0.055, sfxBus, mtof(base + steps[i]), 0.45, 0.05);
    }
    tone(t, sfxBus, mtof(48), 0.25, { type: 'triangle', peak: 0.08, attack: 0.005, release: 0.2 });
  }

  function sprayStartSfx(ev, t) {
    const bed = ensureSprayBed();
    const bulk = clamp(Number(ev && ev.bulk) || lastBulk || 0.3, 0, 1);
    lastBulk = bulk;
    const over = ev && ev.overdrive ? 1 : 0;
    if (bed) {
      bed.lastT = ctx.currentTime;
      // 起喷就把床顶到较高电平，再交给 spray 事件维持（有「炸开」而不是「淡入」）
      setSprayLevel(0.22 + 0.28 * bulk + over * 0.08 + 0.10 * comboDrive, 0.04, comboDrive);
    }
    const k = 1 + bulk * 0.55 + over * 0.18;
    const dest = heavyDest();
    // ── 0ms「爆炸核」：60→25Hz 深潜 + 短失真 + 噪声爆破
    //    与 main 的 65ms 顿帧对齐：前 65ms 最大冲击，之后靠尾音接住画面
    subBoom(t, dest, 60, 25, 0.55, 0.34 * k, 3.2);
    noise(t, dest, 0.32, {
      type: 'bandpass', freq: 180, freqTo: 1800, q: 0.8,
      peak: 0.24 * k, attack: 0.002, release: 0.26,
    });
    noise(t, dest, 0.2, {
      type: 'highpass', freq: 3400, freqTo: 800,
      peak: 0.085 * k, attack: 0.002, release: 0.16,
    });
    tone(t, sfxBus, 2400, 0.025, {
      type: 'square', peak: 0.06, attack: 0.001, release: 0.022,
      filter: { type: 'lowpass', freq: 3200 },
    });
    // ── 慢镜下坠：200→40Hz 长下滑 + 低通收暗，听感像时间被拉长（配 150ms 慢镜）
    subBoom(t + 0.015, dest, 200, 40, 0.42, 0.13 * k, 1.3);
    tone(t + 0.02, sfxBus, 200, 0.4, {
      type: 'sawtooth', peak: 0.045, attack: 0.006, release: 0.34, glideTo: 44,
      filter: { type: 'lowpass', freq: 1300, freqTo: 240 },
    });
    // ── 顿帧「解冻」：慢镜结束时重新起速，气流 + 二次低频把节奏交还给游戏
    noise(t + 0.065, sfxBus, 0.16, {
      type: 'bandpass', freq: 500, freqTo: 2600, q: 1.0,
      peak: 0.09, attack: 0.004, release: 0.13,
    });
    subBoom(t + 0.07, dest, 78, 30, 0.22, 0.14, 1.6);
    // ── 气泡「噗」尾巴
    tone(t + 0.05, sfxBus, 120, 0.12, {
      type: 'sine', peak: 0.09, attack: 0.002, release: 0.1, glideTo: 185,
    });
  }

  function spraySfx(ev, t) {
    const bed = ensureSprayBed();
    const bulk = clamp(Number(ev && ev.bulk) || 0, 0, 1);
    lastBulk = bulk;
    const over = ev && ev.overdrive ? 1 : 0;
    if (bed) {
      bed.lastT = ctx.currentTime;
      // 持续喷流：基础体型 + 连击 + overdrive，越喷越炸
      const lv = 0.16 + 0.26 * bulk + 0.10 * comboDrive + over * 0.10;
      setSprayLevel(lv, 0.05, comboDrive);
    }
    // a) 低频轰鸣脉冲（喷流里「咚、咚」的推力），连击/overdrive 时更密更响
    if (rateOk('sprayThump', over ? 0.07 : 0.1) && sfxGuard()) {
      const g = clamp(0.035 + 0.055 * comboDrive + 0.05 * over + bulk * 0.02, 0.02, 0.13);
      tone(t, sfxBus, 66 + Math.random() * 26, 0.12, {
        type: 'sine', peak: g, attack: 0.003, release: 0.1,
        glideTo: 40 + Math.random() * 14,
      });
    }
    // b) 连续气流嘶声：带通噪声短喷，音高随 bulk/连击上行（更尖锐 = 更有压力）
    if (rateOk('bubble', 0.085) && sfxGuard()) {
      const f = 420 + Math.random() * 620 + bulk * 240 + comboDrive * 520;
      noise(t, sfxBus, 0.075, {
        type: 'bandpass', freq: f, q: 1.4,
        peak: 0.03 + bulk * 0.022 + comboDrive * 0.02,
        attack: 0.002, release: 0.06,
      });
    }
    // c) 高连击时的「砂砾摩擦」细节（很低，只做质感，不抢音乐）
    if (comboDrive > 0.35 && rateOk('sprayGrit', 0.16) && sfxGuard()) {
      tone(t, sfxBus, 240 + Math.random() * 200, 0.055, {
        type: 'sawtooth', peak: 0.016 + 0.02 * comboDrive,
        attack: 0.002, release: 0.045,
        filter: { type: 'lowpass', freq: 900 + 1400 * comboDrive },
      });
    }
    // d) 碎石/颗粒沙沙：极短高频噪声颗粒，随机两种音色（持续喷也有「东西碎掉」的颗粒感）
    if (rateOk('sprayGravel', 0.045) && sfxGuard()) {
      const gPeak = 0.012 + 0.016 * comboDrive + bulk * 0.008 + over * 0.006;
      if (Math.random() < 0.55) {
        noise(t, sfxBus, 0.035, {
          type: 'highpass', freq: 3200 + Math.random() * 3200,
          peak: gPeak, attack: 0.001, release: 0.03,
        });
      } else {
        noise(t, sfxBus, 0.045, {
          type: 'bandpass', freq: 1100 + Math.random() * 2200, q: 4 + Math.random() * 4,
          peak: gPeak * 0.85, attack: 0.001, release: 0.04,
        });
      }
    }
    // e) 周期低频推力脉冲（约 5Hz）：持续喷也有一浪一浪的推进感
    if (rateOk('sprayPush', 0.19) && sfxGuard()) {
      const g = 0.05 + 0.05 * comboDrive + 0.05 * over + 0.02 * bulk;
      subBoom(t, sfxBus, 58, 28, 0.18, g, 1.4);
    }
  }

  function sprayEndSfx(ev, t) {
    if (spray) {
      spray.lastT = 0;
      setSprayLevel(0, 0.13, comboDrive);
    }
    // 收尾：断流的「啪」+ 余气嘶嘶 + 低压尾巴
    noise(t, sfxBus, 0.26, {
      type: 'bandpass', freq: 1500, freqTo: 260, q: 1.0,
      peak: 0.13, attack: 0.004, release: 0.2,
    });
    noise(t + 0.02, sfxBus, 0.12, {
      type: 'highpass', freq: 2600, freqTo: 700, peak: 0.05, attack: 0.003, release: 0.1,
    });
    subBoom(t, heavyDest(), 120, 38, 0.3, 0.16, 1.6);
    // 两下「噗嗤」余气（音量递减，避免收尾太吵）
    for (let i = 0; i < 2; i++) {
      const dt2 = 0.09 + i * 0.11 + Math.random() * 0.03;
      tone(t + dt2, sfxBus, 150 - i * 30, 0.08, {
        type: 'sine', peak: 0.05 - i * 0.018, attack: 0.002, release: 0.07, glideTo: 80,
      });
    }
  }

  function hurtSfx(ev, t) {
    const dmg = clamp(Number(ev && ev.dmg) || 10, 1, 60);
    const k = clamp(dmg / 24, 0.5, 1.4);
    // 厚版：低频下潜（带轻失真）+ 低通噪声，走重音总线吃短混响
    subBoom(t, heavyDest(), 185, 36, 0.42, 0.36 * k, 2.0);
    noise(t, heavyDest(), 0.24, {
      type: 'lowpass', freq: 1400, freqTo: 230, peak: 0.2 * k, attack: 0.003, release: 0.2,
    });
    // 中频「闷撞」，让受击有肉体感而不只是低频
    tone(t + 0.005, sfxBus, 92, 0.18, {
      type: 'triangle', peak: 0.12 * k, attack: 0.003, release: 0.15, glideTo: 60,
    });
    tone(t + 0.02, sfxBus, 330, 0.12, {
      type: 'square', peak: 0.05, attack: 0.003, release: 0.1,
      filter: { type: 'lowpass', freq: 900 },
    });
    // 第二层更深 sub-boom + 低频短混响尾：撞上去会有「地动」的余震
    subBoom(t + 0.012, heavyDest(), 90, 22, 0.55, 0.24 * k, 2.6);
    noise(t + 0.01, heavyDest(), 0.3, {
      type: 'lowpass', freq: 600, freqTo: 120, peak: 0.1 * k, attack: 0.004, release: 0.26,
    });
  }

  function deathSfx(ev, t) {
    stopSprayBed();
    tone(t, sfxBus, 220, 1.0, { type: 'sine', peak: 0.38, attack: 0.01, release: 0.8, glideTo: 30 });
    tone(t, sfxBus, 110, 0.9, { type: 'triangle', peak: 0.16, attack: 0.02, release: 0.7, glideTo: 34 });
    noise(t, sfxBus, 1.1, { type: 'lowpass', freq: 3200, freqTo: 180, peak: 0.28, attack: 0.01, release: 0.95 });
    bellVoice(t + 0.15, sfxBus, 98, 1.8, 0.16);
  }

  function gameoverSfx(ev, t) {
    stopSprayBed();
    tone(t, sfxBus, mtof(52), 2.4, {
      type: 'sawtooth', peak: 0.1, attack: 0.08, release: 1.6,
      filter: { type: 'lowpass', freq: 900, freqTo: 380 },
    });
    tone(t, sfxBus, mtof(48), 2.6, { type: 'triangle', peak: 0.11, attack: 0.1, release: 1.8 });
    tone(t + 0.55, sfxBus, mtof(45), 2.0, { type: 'triangle', peak: 0.08, attack: 0.12, release: 1.4 });
    bellVoice(t + 0.1, sfxBus, mtof(40), 3.0, 0.13);
    noise(t, sfxBus, 1.6, { type: 'lowpass', freq: 500, peak: 0.08, attack: 0.2, release: 1.2 });
  }

  function rivalEatSfx(ev, t) {
    const f = mtof(60 + Math.min(10, ev.combo | 0 || 0));
    tone(t, sfxBus, f, 0.1, { type: 'triangle', peak: 0.045, attack: 0.003, release: 0.08 });
    noise(t, sfxBus, 0.06, { type: 'lowpass', freq: 700, peak: 0.035, attack: 0.002, release: 0.05 });
  }

  function rivalSpraySfx(ev, t) {
    noise(t, sfxBus, 0.14, { type: 'bandpass', freq: 800, q: 1.0, peak: 0.05, attack: 0.004, release: 0.11 });
  }

  function rivalFinishSfx(ev, t) {
    noise(t, sfxBus, 0.5, { type: 'lowpass', freq: 1200, freqTo: 300, peak: 0.075, attack: 0.01, release: 0.4 });
  }

  function bossIntroSfx(ev, t) {
    bossActive = true;
    startMusicInternal('boss');
    const heavy = heavyDest();
    // 登场：巨型低频下潜 + 锣/钟 + 合唱，全部吃短混响（空间突然变大）
    subBoom(t, heavy, 70, 24, 2.6, 0.30, 1.5);
    impactHit(t + 0.02, { f0: 120, f1: 30, dur: 0.9, peak: 0.22, drive: 2.6, nf: 2200, click: 1600 });
    gongVoice(t, heavy, mtof(38), 3.4, 0.3);
    gongVoice(t + 0.02, sfxBus, mtof(45), 3.0, 0.13);
    tone(t, heavy, 90, 2.2, { type: 'sine', peak: 0.28, attack: 0.05, release: 1.8, glideTo: 28 });
    for (let i = 0; i < 8; i++) {
      tomDrum(t + 0.25 + i * 0.13, heavy, mtof(38 - (i > 3 ? 12 : 0)), 0.4, 0.12 + i * 0.013);
    }
    chordVoice('choir', t + 0.35, heavy, [mtof(50), mtof(53), mtof(57)], 2.0, 0.03, { attack: 0.9, release: 1.2 });
  }

  function bossPhaseSfx(ev, t) {
    const phase = ev && ev.phase;
    const heavy = heavyDest();
    if (phase === 'suck') {
      // 吸气：从低到高的宽频风洞 + 上升的次低频（压迫感）
      noise(t, heavy, 2.0, { type: 'bandpass', freq: 180, freqTo: 2200, q: 2.2, peak: 0.16, attack: 0.6, release: 0.4 });
      tone(t, heavy, 40, 2.0, { type: 'sine', peak: 0.2, attack: 0.5, release: 0.5, glideTo: 70 });
      subBoom(t + 0.05, heavy, 34, 58, 1.8, 0.16, 1.2);
      tone(t + 0.1, heavy, 220, 1.6, {
        type: 'sawtooth', peak: 0.045, attack: 0.6, release: 0.4, glideTo: 520,
        filter: { type: 'lowpass', freq: 1200 },
      });
    } else if (phase === 'rain') {
      // 落食：一串带重量的下落，每颗都带一点低频落地感
      noise(t, heavy, 0.9, { type: 'lowpass', freq: 3000, freqTo: 400, peak: 0.12, attack: 0.02, release: 0.5 });
      for (let i = 0; i < 5; i++) {
        tone(t + 0.12 + i * 0.16, heavy, mtof(88 - i * 4), 0.2, {
          type: 'sine', peak: 0.05, attack: 0.005, release: 0.16, glideTo: mtof(80 - i * 4),
        });
      }
      subBoom(t + 0.12, heavy, 110, 42, 0.3, 0.12, 1.5);
      subBoom(t + 0.46, heavy, 95, 38, 0.28, 0.10, 1.5);
    } else if (phase === 'jets') {
      // 冲水弹预警：高压水流蓄能 → 尖锐上扫，提示「要喷了」
      noise(t, heavy, 0.5, { type: 'highpass', freq: 900, q: 0.8, peak: 0.08, attack: 0.3, release: 0.15 });
      tone(t, heavy, 300, 0.4, { type: 'square', peak: 0.045, attack: 0.25, release: 0.1, glideTo: 700 });
      bellVoice(t + 0.02, sfxBus, 720, 0.3, 0.045);
      subBoom(t + 0.1, heavy, 70, 130, 0.5, 0.14, 1.4);
    } else {
      tone(t, heavy, mtof(58), 0.3, { type: 'triangle', peak: 0.07, attack: 0.01, release: 0.25 });
    }
  }

  function bossHitSfx(ev, t) {
    const hp = Math.max(0, Number(ev && ev.hp) || 0);
    const hpMax = Math.max(1, Number(ev && ev.hpMax) || 1);
    const ratio = clamp(hp / hpMax, 0, 1);
    const f = mtof(72 + (1 - ratio) * 10);
    // 厚版：一发低频闷击（走重音总线吃短混响），血越少越沉
    subBoom(t, heavyDest(), 130 - (1 - ratio) * 20, 38, 0.3, 0.20 + (1 - ratio) * 0.06, 1.9);
    noise(t, heavyDest(), 0.12, {
      type: 'lowpass', freq: 1400, freqTo: 300, peak: 0.11, attack: 0.002, release: 0.1,
    });
    // 第二层 sub-boom：血越少打得越深，配短混响尾
    subBoom(t + 0.012, heavyDest(), 82, 24, 0.4, 0.15 + (1 - ratio) * 0.05, 2.6);
    noise(t + 0.01, heavyDest(), 0.18, {
      type: 'lowpass', freq: 700, freqTo: 140, peak: 0.08, attack: 0.003, release: 0.15,
    });
    noise(t, sfxBus, 0.09, { type: 'bandpass', freq: 2200, freqTo: 900, q: 2.5, peak: 0.1, attack: 0.002, release: 0.08 });
    tone(t, sfxBus, f, 0.1, {
      type: 'square', peak: 0.045, attack: 0.002, release: 0.08,
      filter: { type: 'lowpass', freq: 3000 },
    });
    if (rateOk('bossHitBell', 0.26)) {
      bellVoice(t, sfxBus, f * 1.5, 0.4, 0.05);
    }
  }

  function toiletJetSfx(ev, t) {
    // 厚重版：低频下潜 + 高压水流的宽频噪声 + 重音总线短混响
    subBoom(t, heavyDest(), 150, 42, 0.4, 0.24, 2.2);
    noise(t, heavyDest(), 0.55, {
      type: 'bandpass', freq: 2600, freqTo: 500, q: 1.2, peak: 0.17, attack: 0.01, release: 0.42,
    });
    noise(t + 0.02, heavyDest(), 0.35, {
      type: 'lowpass', freq: 900, freqTo: 250, peak: 0.13, attack: 0.01, release: 0.3,
    });
    tone(t, heavyDest(), 120, 0.3, {
      type: 'sine', peak: 0.14, attack: 0.01, release: 0.25, glideTo: 55,
    });
    // 水流「滋」的高频，让冲水弹方向可听
    noise(t, sfxBus, 0.18, {
      type: 'highpass', freq: 3800, peak: 0.045, attack: 0.005, release: 0.15,
    });
  }

  function bossDownSfx(ev, t) {
    bossActive = false;
    stopSprayBed();
    const heavy = heavyDest();
    // 巨型冲水（厚版）：低频漩涡 + 次低频塌陷 + 短混响，像整座马桶在塌
    noise(t, heavy, 3.0, { type: 'bandpass', freq: 1400, freqTo: 120, q: 1.1, peak: 0.32, attack: 0.05, release: 2.2 });
    noise(t, heavy, 2.6, { type: 'lowpass', freq: 2500, freqTo: 120, peak: 0.22, attack: 0.08, release: 2.0 });
    subBoom(t, heavy, 70, 20, 2.8, 0.38, 1.6);
    subBoom(t + 0.05, heavy, 46, 18, 2.4, 0.24, 1.2);
    impactHit(t, { f0: 150, f1: 26, dur: 0.8, peak: 0.24, drive: 2.8, nf: 2600, click: 1400 });
    // 第三层：超深 sub（55→16Hz）+ 长低频余震，让「Boss 塌掉」有物理重量
    subBoom(t + 0.1, heavy, 55, 16, 3.6, 0.34, 1.8);
    noise(t + 0.1, heavy, 3.2, {
      type: 'lowpass', freq: 900, freqTo: 90, peak: 0.16, attack: 0.12, release: 2.4,
    });
    gongVoice(t, heavy, mtof(38), 3.6, 0.28);
    gongVoice(t + 0.05, sfxBus, mtof(33), 3.4, 0.14);
    // 胜利号角
    const tf = t + 1.5;
    const fan = [0, 4, 7, 12];
    for (let i = 0; i < fan.length; i++) {
      tone(tf + i * 0.02, sfxBus, mtof(60 + fan[i]), 2.0, {
        type: 'sawtooth', peak: 0.06, attack: 0.05, release: 1.4,
        filter: { type: 'lowpass', freq: 2600, freqTo: 1200 },
      });
    }
    tomDrum(tf, heavy, mtof(38), 0.5, 0.3);
    tomDrum(tf + 0.5, heavy, mtof(45), 0.5, 0.24);
    bellVoice(tf + 0.6, sfxBus, mtof(84), 1.6, 0.07);
    // 彩虹/钟声上行：马桶粉碎后的「升天」收尾（pentatonic 上行 + 高八度闪烁）
    const run = [0, 4, 7, 11, 14, 19, 24];
    const tr0 = tf + 0.75;
    for (let i = 0; i < run.length; i++) {
      const tt = tr0 + i * 0.115;
      bellVoice(tt, sfxBus, mtof(72 + run[i]), 1.5 + i * 0.08, 0.05 - i * 0.003);
      tone(tt, sfxBus, mtof(48 + run[i]), 0.9, {
        type: 'triangle', peak: 0.035, attack: 0.01, release: 0.7,
      });
      if (i % 2 === 0) {
        tone(tt, sfxBus, mtof(96 + run[i]), 0.5, {
          type: 'sine', peak: 0.012, attack: 0.004, release: 0.45,
        });
      }
    }
  }

  function finishSfx(ev, t) {
    stopSprayBed();
    noise(t, sfxBus, 0.7, { type: 'bandpass', freq: 500, freqTo: 4000, q: 1.0, peak: 0.14, attack: 0.2, release: 0.3 });
    const steps = [0, 4, 7, 12];
    for (let i = 0; i < steps.length; i++) {
      bellVoice(t + 0.12 + i * 0.06, sfxBus, mtof(72 + steps[i]), 1.2, 0.055);
      tone(t + 0.12 + i * 0.06, sfxBus, mtof(48 + steps[i]), 0.8, { type: 'triangle', peak: 0.075, attack: 0.01, release: 0.6 });
    }
  }

  function victorySfx(ev, t) {
    stopSprayBed();
    gongVoice(t, sfxBus, mtof(38), 3.4, 0.26);
    const tf = t + 0.3;
    const chord = [0, 4, 7, 12];
    for (let i = 0; i < chord.length; i++) {
      tone(tf, sfxBus, mtof(60 + chord[i]), 2.4, {
        type: 'sawtooth', peak: 0.055, attack: 0.04, release: 1.8,
        filter: { type: 'lowpass', freq: 2800, freqTo: 1400 },
      });
    }
    chordVoice('choir', tf, sfxBus, [mtof(48), mtof(52), mtof(55), mtof(60)], 3.0, 0.03, { attack: 0.5, release: 1.8 });
    const arp = [0, 4, 7, 12, 16, 19];
    for (let i = 0; i < arp.length; i++) {
      bellVoice(tf + 0.4 + i * 0.12, sfxBus, mtof(72 + arp[i]), 1.6, 0.055);
    }
    for (let i = 0; i < 6; i++) {
      tomDrum(t + 0.2 + i * 0.18, sfxBus, mtof(38 + (i % 3) * 4), 0.4, 0.14);
    }
  }

  /* ---- 下水道拷问：一张嘴从水里冒出来 / 答完被吐一脸 ---- */
  function quizOpenSfx(ev, t) {
    // 气泡咕嘟 + 深水下的闷响，配合 DOM 里那张嘴浮现
    noise(t, sfxBus, 0.5, { type: 'lowpass', freq: 420, freqTo: 160, q: 0.9, peak: 0.14, attack: 0.06, release: 0.4 });
    subBoom(t, sfxBus, 90, 42, 0.6, 0.16, 1.2);
    for (let i = 0; i < 4; i++) {
      const tt = t + 0.05 + i * 0.08;
      tone(tt, sfxBus, mtof(52 + (i % 3) * 7), 0.12, {
        type: 'sine', peak: 0.05, attack: 0.005, release: 0.1, glideTo: mtof(70 + (i % 3) * 7),
      });
    }
  }

  function quizResultSfx(ev, t) {
    const good = (ev.res?.fuel ?? 0) > 0 || (ev.res?.hp ?? 0) > 0;
    if (good) {
      // 赏你一口：上行三连音 + 亮钟
      const root = 72;
      [0, 4, 7, 12].forEach((d, i) => {
        bellVoice(t + i * 0.07, sfxBus, mtof(root + d), 0.7, 0.055);
      });
      tone(t + 0.28, sfxBus, mtof(root + 12), 0.3, { type: 'sine', peak: 0.035, attack: 0.005, release: 0.25 });
    } else {
      // 喷一脸：暴力噪声 + 低频砸
      noise(t, sfxBus, 0.45, { type: 'bandpass', freq: 1800, freqTo: 420, q: 1.1, peak: 0.22, attack: 0.005, release: 0.38 });
      subBoom(t, sfxBus, 120, 40, 0.5, 0.2, 1.6);
    }
  }

  function flavorSfx(ev, t) {
    const txt = String(ev.text || '');
    let h = 0;
    for (let i = 0; i < txt.length; i++) h = (h + txt.charCodeAt(i)) % 5;
    const f = mtof(76 + h * 2);
    bellVoice(t, sfxBus, f, 0.9, 0.04);
    tone(t, sfxBus, f * 1.5, 0.2, { type: 'sine', peak: 0.02, attack: 0.005, release: 0.16 });
  }

  /** 标题页：远处井盖「咕嘟」酝酿（1 秒渐强） */
  function titleRumbleSfx(ev, t) {
    const dur = Math.max(0.3, Number(ev && ev.dur) || 1.2);
    noise(t, sfxBus, dur, { type: 'lowpass', freq: 220, freqTo: 520, q: 0.9, peak: 0.1, attack: dur * 0.7, release: dur * 0.3 });
    subBoom(t, heavyDest(), 46, 30, dur, 0.08, 1.0);
  }

  /** 标题页：窜稀扑面 —— 低频爆 + 呼啸 + 湿漉漉的溅射；按来路换音像（左/右/下/正面） */
  function titleBlastSfx(ev, t) {
    const p = clamp(Number(ev && ev.power) || 1, 0, 1.6);
    const lane = ev && ev.lane;
    // 来路 → 声像（-1 左 … 1 右）与音高（从下面来更闷，从正面来更响）
    const dest = (lane === 'left' ? panDest(-1) : lane === 'right' ? panDest(1) : null) || heavyDest();
    const low = lane === 'below' ? 0.75 : 1;
    const hiss = lane === 'below' ? 0.6 : 1;
    subBoom(t, dest, 140 * low, 26, 0.8, 0.3 * p, 2.0);
    noise(t, sfxBus, 0.95, { type: 'bandpass', freq: 2600 * hiss, freqTo: 320, q: 0.7, peak: 0.26 * p, attack: 0.004, release: 0.8 });
    noise(t + 0.18, sfxBus, 0.55, { type: 'lowpass', freq: 900, freqTo: 180, q: 1.4, peak: 0.14 * p, attack: 0.01, release: 0.45 });
    // 横向来的那一发：先有一声"唰"（穿过隧道）
    if (lane === 'left' || lane === 'right') {
      noise(t - 0.12, sfxBus, 0.3, { type: 'highpass', freq: 3800, q: 0.6, peak: 0.08 * p, attack: 0.2, release: 0.1 });
    }
  }

  function playEvent(ev) {
    if (!ev || !ready || !ctx || muted || ctx.state !== 'running') return;
    const type = ev.type;
    const t = ctx.currentTime + 0.012;
    // 连击驱动：从 eat/combo 事件里跟踪（spray 事件本身不带 combo），
    // 让持续喷流随连击变厚变炸；受伤/死亡视为断连。
    if (type === 'eat') {
      lastCombo = Math.max(1, ev.combo | 0);
      lastComboAt = ctx.currentTime;
    } else if (type === 'combo') {
      lastCombo = Math.max(lastCombo, ev.n | 0);
      lastComboAt = ctx.currentTime;
    } else if (type === 'hurt' || type === 'death' || type === 'gameover') {
      lastCombo = 0;
      lastComboAt = -1e9;
    }
    try {
      switch (type) {
        case 'eat':
          if (rateOk('eat', 0.028) && sfxGuard()) eatSfx(ev, t);
          break;
        case 'combo':
          if (rateOk('combo', 0.1) && sfxGuard()) comboChangeSfx(ev, t);
          break;
        case 'sprayStart':
          if (sfxGuard()) sprayStartSfx(ev, t);
          break;
        case 'spray':
          spraySfx(ev, t);
          break;
        case 'sprayEnd':
          if (sfxGuard()) sprayEndSfx(ev, t);
          break;
        case 'hurt':
          if (rateOk('hurt', 0.05) && sfxGuard()) hurtSfx(ev, t);
          break;
        case 'death':
          if (sfxGuard()) deathSfx(ev, t);
          break;
        case 'rivalEat':
          if (rateOk('rivalEat', 0.06) && sfxGuard()) rivalEatSfx(ev, t);
          break;
        case 'rivalSpray':
          if (rateOk('rivalSpray', 0.12) && sfxGuard()) rivalSpraySfx(ev, t);
          break;
        case 'rivalFinish':
          if (rateOk('rivalFinish', 0.3) && sfxGuard()) rivalFinishSfx(ev, t);
          break;
        case 'bossIntro':
          if (sfxGuard()) bossIntroSfx(ev, t);
          break;
        case 'bossPhase':
          if (sfxGuard()) bossPhaseSfx(ev, t);
          break;
        case 'bossHit':
          if (rateOk('bossHit', 0.055) && sfxGuard()) bossHitSfx(ev, t);
          break;
        case 'toiletJet':
          if (rateOk('toiletJet', 0.07) && sfxGuard()) toiletJetSfx(ev, t);
          break;
        case 'bossDown':
          // main 会在 setScene('bossDown') 再补发一次同样的事件，靠限流去重
          if (!rateOk('bossDown', 5) || !sfxGuard()) break;
          bossDownSfx(ev, t);
          break;
        case 'finish':
          if (sfxGuard()) finishSfx(ev, t);
          break;
        case 'victory':
          if (sfxGuard()) victorySfx(ev, t);
          break;
        case 'gameover':
          bossActive = false;
          if (sfxGuard()) gameoverSfx(ev, t);
          break;
        case 'flavor':
          if (rateOk('flavor', 0.35) && sfxGuard()) flavorSfx(ev, t);
          break;
        case 'quizOpen':
          if (sfxGuard()) quizOpenSfx(ev, t);
          break;
        case 'quizResult':
          if (sfxGuard()) quizResultSfx(ev, t);
          break;
        case 'titleRumble':
          if (sfxGuard()) titleRumbleSfx(ev, t);
          break;
        case 'titleBlast':
          if (sfxGuard()) titleBlastSfx(ev, t);
          break;
        default:
          break; // 容忍未知事件
      }
    } catch (err) {
      warnOnce(sfxErr, type || 'unknown', err && err.message ? err.message : err);
    }
  }

  /* ------------------------------ 音乐控制 ------------------------------ */
  function startMusicInternal(id) {
    if (!TRACKS[id]) id = 'race1';
    if (id === 'boss') bossActive = true;
    else if (id === 'title') bossActive = false;
    if (!ready || !ctx) {
      desiredTrackId = id; // 解锁前先排队，unlock 后自动补放
      return;
    }
    if (bossActive && id !== 'boss') {
      // Boss 战期间 main 的 play 场景重入（含暂停继续）不应把 Boss 曲切回竞速曲
      if (activeTrack && !activeTrack.dead && activeTrack.spec.id === 'boss') {
        applyIntensity(TRACKS.boss.intensity);
      } else {
        desiredTrackId = 'boss';
      }
      return;
    }
    if (activeTrack && !activeTrack.dead && activeTrack.spec.id === id) {
      // 同一首曲子重复 startMusic：不重启，只把强度恢复到该曲默认值
      applyIntensity(TRACKS[id].intensity == null ? 0.6 : TRACKS[id].intensity);
      return;
    }
    desiredTrackId = id;
    beginTrack(id);
  }

  function stopMusic() {
    desiredTrackId = null;
    bossActive = false;
    if (activeTrack) {
      fadeOutTrack(activeTrack, 0.6);
      activeTrack = null;
    }
    currentTrackId = null;
    stopSprayBed();
  }

  /* ------------------------------ 对外 API ------------------------------ */
  function unlock() {
    if (unlocked) return;
    unlocked = true;
    try {
      const AC = getCtor();
      if (!AC) return;
      try {
        ctx = new AC({ latencyHint: 'interactive' });
      } catch (e) {
        ctx = new AC();
      }
      buildGraph();
      ready = true;
      api.ready = true;
      if (muted) master.gain.value = 0;
      try {
        const p = ctx.resume();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (e) { /* ignore */ }
      if (typeof document !== 'undefined' && document.addEventListener && !visBound) {
        visBound = true;
        document.addEventListener('visibilitychange', onVisibility);
      }
      schedulerTimer = setTimeout(tick, TICK_MS);
      if (desiredTrackId) {
        const want = desiredTrackId;
        desiredTrackId = null;
        if (TRACKS[want] && (want === 'boss' ? bossActive : true)) beginTrack(want);
      }
    } catch (err) {
      ready = false;
      api.ready = false;
      warnOnce(sfxErr, 'unlock', err && err.message ? err.message : err);
    }
  }

  function setMuted(v) {
    muted = !!v;
    api.muted = muted;
    applyMute();
    if (muted) stopSprayBed();
  }

  function toggleMute() {
    setMuted(!muted);
    return muted;
  }

  const api = {
    muted: false,
    ready: false,
    unlock,
    playEvent,
    startMusic: startMusicInternal,
    stopMusic,
    setIntensity: applyIntensity,
    setMuted,
    toggleMute,
    // 只读调试信息（游戏逻辑不依赖）
    get contextState() { return ctx ? ctx.state : 'none'; },
  };

  return api;
}
