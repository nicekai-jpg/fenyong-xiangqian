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
// ============================================================================

/* ------------------------------ 常量 ------------------------------ */
const MASTER_VOL = 0.55;      // 总音量（克制：不炸耳）
const MUSIC_VOL = 0.62;       // 音乐子总线
const SFX_VOL = 0.9;          // 音效子总线
const MAX_SFX_EVENTS = 26;    // 同时存活的音效事件上限
const LOOKAHEAD = 0.14;       // 音乐前瞻调度窗口（秒）
const TICK_MS = 25;           // 调度器唤醒间隔（毫秒）

/* ------------------------------ 小工具 ------------------------------ */
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const mtof = (m) => 440 * Math.pow(2, (m - 69) / 12);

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
    const n = 512;
    const c = new Float32Array(n);
    const norm = Math.tanh(amount);
    for (let i = 0; i < n; i++) {
      const x = (i / (n - 1)) * 2 - 1;
      c[i] = Math.tanh(x * amount) / norm;
    }
    return c;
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
    src.connect(bp);
    bp.connect(lp);
    lp.connect(shaper);
    shaper.connect(g);
    g.connect(sfxBus);
    rumble.connect(rumbleGain);
    rumbleGain.connect(sfxBus);
    const now = ctx.currentTime;
    src.start(now);
    rumble.start(now);
    lfo.start(now);
    spray = { src, bp, lp, shaper, g, rumble, rumbleGain, lfo, lastT: 0 };
    return spray;
  }

  function setSprayLevel(v, tc) {
    if (!spray) return;
    const now = ctx.currentTime;
    const target = Math.max(0.0001, clamp(v, 0, 1));
    spray.g.gain.setTargetAtTime(target, now, Math.max(0.02, tc || 0.06));
    spray.rumbleGain.gain.setTargetAtTime(target * 0.55, now, Math.max(0.02, tc || 0.06));
    spray.bp.frequency.setTargetAtTime(320 + 620 * clamp(v, 0, 1), now, 0.08);
    spray.lp.frequency.setTargetAtTime(1100 + 2800 * clamp(v, 0, 1), now, 0.08);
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
    try {
      reverb = ctx.createConvolver();
      reverb.buffer = makeImpulse(1.7, 2.8);
      reverbSend = ctx.createGain();
      reverbSend.gain.value = 0.20;
      reverbSend.connect(reverb);
      reverb.connect(master);
    } catch (e) {
      reverb = null;
      reverbSend = null;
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
    if (bed) {
      bed.lastT = ctx.currentTime;
      setSprayLevel(0.16 + 0.22 * lastBulk, 0.06);
    }
    noise(t, sfxBus, 0.18, { type: 'bandpass', freq: 420, freqTo: 1500, q: 1.1, peak: 0.16, attack: 0.004, release: 0.12 });
    tone(t, sfxBus, 92, 0.15, { type: 'sine', peak: 0.18, attack: 0.004, release: 0.12, glideTo: 48 });
  }

  function spraySfx(ev, t) {
    const bed = ensureSprayBed();
    if (!bed) return;
    bed.lastT = ctx.currentTime;
    const bulk = clamp(Number(ev.bulk) || 0, 0, 1);
    lastBulk = bulk;
    const over = ev.overdrive ? 0.1 : 0;
    setSprayLevel(0.16 + 0.26 * bulk + over, 0.05);
    if (rateOk('bubble', 0.115) && sfxGuard()) {
      const f = 260 + Math.random() * 480 + bulk * 180;
      tone(t, sfxBus, f, 0.07, { type: 'sine', peak: 0.05 + bulk * 0.03, attack: 0.002, release: 0.06, glideTo: f * 1.8 });
    }
  }

  function sprayEndSfx(ev, t) {
    if (spray) {
      spray.lastT = 0;
      setSprayLevel(0, 0.12);
    }
    noise(t, sfxBus, 0.22, { type: 'bandpass', freq: 1400, freqTo: 300, q: 1.0, peak: 0.12, attack: 0.004, release: 0.18 });
    tone(t, sfxBus, 140, 0.16, { type: 'sine', peak: 0.12, attack: 0.004, release: 0.13, glideTo: 60 });
  }

  function hurtSfx(ev, t) {
    const dmg = clamp(Number(ev.dmg) || 10, 1, 60);
    const k = clamp(dmg / 24, 0.5, 1.4);
    tone(t, sfxBus, 175, 0.32, { type: 'sine', peak: 0.4 * k, attack: 0.004, release: 0.28, glideTo: 48 });
    noise(t, sfxBus, 0.2, { type: 'lowpass', freq: 1200, freqTo: 250, peak: 0.2, attack: 0.003, release: 0.18 });
    tone(t + 0.02, sfxBus, 330, 0.12, {
      type: 'square', peak: 0.05, attack: 0.003, release: 0.1,
      filter: { type: 'lowpass', freq: 900 },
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
    gongVoice(t, sfxBus, mtof(38), 3.4, 0.3);
    gongVoice(t + 0.02, sfxBus, mtof(45), 3.0, 0.13);
    tone(t, sfxBus, 90, 2.2, { type: 'sine', peak: 0.28, attack: 0.05, release: 1.8, glideTo: 28 });
    for (let i = 0; i < 8; i++) {
      tomDrum(t + 0.25 + i * 0.13, sfxBus, mtof(38 - (i > 3 ? 12 : 0)), 0.4, 0.12 + i * 0.013);
    }
    chordVoice('choir', t + 0.35, sfxBus, [mtof(50), mtof(53), mtof(57)], 2.0, 0.03, { attack: 0.9, release: 1.2 });
  }

  function bossPhaseSfx(ev, t) {
    const phase = ev.phase;
    if (phase === 'suck') {
      noise(t, sfxBus, 2.0, { type: 'bandpass', freq: 180, freqTo: 2200, q: 2.2, peak: 0.16, attack: 0.6, release: 0.4 });
      tone(t, sfxBus, 40, 2.0, { type: 'sine', peak: 0.2, attack: 0.5, release: 0.5, glideTo: 70 });
      tone(t + 0.1, sfxBus, 220, 1.6, {
        type: 'sawtooth', peak: 0.045, attack: 0.6, release: 0.4, glideTo: 520,
        filter: { type: 'lowpass', freq: 1200 },
      });
    } else if (phase === 'rain') {
      noise(t, sfxBus, 0.9, { type: 'lowpass', freq: 3000, freqTo: 400, peak: 0.12, attack: 0.02, release: 0.5 });
      for (let i = 0; i < 5; i++) {
        tone(t + 0.12 + i * 0.16, sfxBus, mtof(88 - i * 4), 0.2, {
          type: 'sine', peak: 0.05, attack: 0.005, release: 0.16, glideTo: mtof(80 - i * 4),
        });
      }
    } else if (phase === 'jets') {
      noise(t, sfxBus, 0.5, { type: 'highpass', freq: 900, q: 0.8, peak: 0.08, attack: 0.3, release: 0.15 });
      tone(t, sfxBus, 300, 0.4, { type: 'square', peak: 0.045, attack: 0.25, release: 0.1, glideTo: 700 });
      bellVoice(t + 0.02, sfxBus, 720, 0.3, 0.045);
    } else {
      tone(t, sfxBus, mtof(58), 0.3, { type: 'triangle', peak: 0.07, attack: 0.01, release: 0.25 });
    }
  }

  function bossHitSfx(ev, t) {
    const hp = Math.max(0, Number(ev.hp) || 0);
    const hpMax = Math.max(1, Number(ev.hpMax) || 1);
    const ratio = clamp(hp / hpMax, 0, 1);
    const f = mtof(72 + (1 - ratio) * 10);
    noise(t, sfxBus, 0.09, { type: 'bandpass', freq: 2200, freqTo: 900, q: 2.5, peak: 0.11, attack: 0.002, release: 0.08 });
    tone(t, sfxBus, f, 0.1, {
      type: 'square', peak: 0.045, attack: 0.002, release: 0.08,
      filter: { type: 'lowpass', freq: 3000 },
    });
    if (rateOk('bossHitBell', 0.26)) {
      bellVoice(t, sfxBus, f * 1.5, 0.4, 0.05);
    }
  }

  function toiletJetSfx(ev, t) {
    noise(t, sfxBus, 0.6, { type: 'bandpass', freq: 2600, freqTo: 500, q: 1.2, peak: 0.17, attack: 0.01, release: 0.45 });
    noise(t + 0.02, sfxBus, 0.35, { type: 'lowpass', freq: 900, freqTo: 250, peak: 0.13, attack: 0.01, release: 0.3 });
    tone(t, sfxBus, 120, 0.3, { type: 'sine', peak: 0.14, attack: 0.01, release: 0.25, glideTo: 55 });
  }

  function bossDownSfx(ev, t) {
    bossActive = false;
    stopSprayBed();
    // 巨型冲水
    noise(t, sfxBus, 3.0, { type: 'bandpass', freq: 1400, freqTo: 120, q: 1.1, peak: 0.34, attack: 0.05, release: 2.2 });
    noise(t, sfxBus, 2.6, { type: 'lowpass', freq: 2500, freqTo: 120, peak: 0.22, attack: 0.08, release: 2.0 });
    tone(t, sfxBus, 70, 2.8, { type: 'sine', peak: 0.38, attack: 0.05, release: 2.2, glideTo: 22 });
    gongVoice(t, sfxBus, mtof(38), 3.6, 0.28);
    // 胜利号角
    const tf = t + 1.5;
    const fan = [0, 4, 7, 12];
    for (let i = 0; i < fan.length; i++) {
      tone(tf + i * 0.02, sfxBus, mtof(60 + fan[i]), 2.0, {
        type: 'sawtooth', peak: 0.06, attack: 0.05, release: 1.4,
        filter: { type: 'lowpass', freq: 2600, freqTo: 1200 },
      });
    }
    tomDrum(tf, sfxBus, mtof(38), 0.5, 0.3);
    tomDrum(tf + 0.5, sfxBus, mtof(45), 0.5, 0.24);
    bellVoice(tf + 0.6, sfxBus, mtof(84), 1.6, 0.07);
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

  function flavorSfx(ev, t) {
    const txt = String(ev.text || '');
    let h = 0;
    for (let i = 0; i < txt.length; i++) h = (h + txt.charCodeAt(i)) % 5;
    const f = mtof(76 + h * 2);
    bellVoice(t, sfxBus, f, 0.9, 0.04);
    tone(t, sfxBus, f * 1.5, 0.2, { type: 'sine', peak: 0.02, attack: 0.005, release: 0.16 });
  }

  function playEvent(ev) {
    if (!ev || !ready || !ctx || muted || ctx.state !== 'running') return;
    const type = ev.type;
    const t = ctx.currentTime + 0.012;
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
