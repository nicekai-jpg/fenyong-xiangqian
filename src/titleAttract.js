// ============================================================================
// titleAttract.js —— 标题页开场演出（编排层）
// 一进游戏就炸：镜头怼在隧道里，远处一口探井「噗」地窜出一泡大屎，
// 一路喷着粪直冲镜头 —— 怼满屏 —— 屏幕糊烂、标题砸下来。
// 之后每 8 秒来一发（后台时暂停，不白烧 CPU）。
//
// 分工：
//   main.js          每帧调 update()，把 game.titleCharge = s.charge 交给渲染层（3D）
//   ui.js            读 s.phase 驱动 DOM（警报、字幕、标题炸裂）+ 接收分段里的「喷一脸」脚本
//   render3d.js      读 game.titleCharge 画 3D 冲刺
//   splat.js         屏幕脏污（全屏糊）
// 本模块不 import 任何游戏模块，纯状态机 + 回调，方便无浏览器测试（test/smoke.mjs）。
// ============================================================================

/** 开场脚本（只描述时机和台词；砸屏/闪白由 ui 落地，3D 由渲染层读 charge） */
export const ATTRACT_BEATS = [
  { t: -2.55, kind: 'caption', text: '下水道 · 凌晨三点' },
  { t: -2.25, kind: 'warn' },
  { t: -1.75, kind: 'caption', text: '井盖在动……' },
  { t: -0.85, kind: 'caption', text: '有人要窜稀了！' },
  { t: 0.00, kind: 'impact' },      // 糊脸：全屏脏污 + 震屏 + 冲击音 + 标题砸下来
  { t: 0.05, kind: 'caption', text: '砰！！！' },
  { t: 0.14, kind: 'slam' },
  { t: 0.72, kind: 'menu' },        // 菜单浮出
  { t: 1.25, kind: 'second' },      // 第二发：再糊观众一脸
  { t: 2.05, kind: 'second' },      // 第三发：不服？再来
];

export function createTitleAttract({ rand = Math.random } = {}) {
  const s = {
    phase: 'idle',          // idle | charge | hit | hype
    t: 0,                   // 当前片段已过的秒数（负数 = 离糊脸还剩多少秒）
    charge: { on: false, t: 0, recoil: 0, hype: false },
    counts: { charge: 0, hit: 0, slam: 0, impact: 0, second: 0, caption: 0 },
    hypeAt: null,           // 最近一次高潮时的 s.t（测试用）
    hypeDur: 6,             // 本发高潮持续多久（下一次冲刺接上）
  };

  let mode = 'full';        // full | loop（停在标题页就一直循环）
  let events = [];          // 待 UI 处理的脚本（drain 后清空）
  let beatIndex = 0;        // 播到第几条 beat
  let intro = true;         // 第一发（准点怼脸，保证一进来就炸）
  let scriptWait = 2.1;     // 高潮后到下一发的间隔（届时警报条会先回来预告）
  let nextHypeDur = 2.1;
  let hitThisTick = false;  // 本帧是否刚好怼上
  let pausedClock = false;  // 调试/截图用：冻结时间（事件仍会按已排的时间点吐）

  /* ------------------------------ 节奏 ------------------------------ */
  /** 下一发：提前量 len 秒后怼脸，其中 0..end 秒是"高速冲刺"段（体积暴涨） */
  function nextProb() {
    if (intro) return { len: 1.9, end: 0.9, hype: 3.0 };
    const roll = rand();
    if (roll < 0.55) return { len: 1.9, end: 0.9, hype: 3.0 };     // 标准冲镜
    if (roll < 0.85) return { len: 1.5, end: 0.6, hype: 2.3 };     // 中速
    return { len: 1.2, end: 0.4, hype: 1.6 };                      // 快怼
  }

  /**
   * @param toHit 距离糊脸还剩多少秒（0 = 本帧就怼上）
   * @param opts.count 是否计入冲刺/糊脸次数（begin/beginHit 手工开场时由调用方统计）
   */
  function reset(toHit = 0, opts = {}) {
    const count = opts.count !== false;
    events.length = 0;
    beatIndex = 0;
    s.phase = 'charge';
    s.t = toHit;
    s.charge = { on: true, t: s.t, recoil: 0, hype: false };
    if (count) s.counts.charge++;
    if (toHit === 0 && opts.events !== false) {
      events.push({ type: 'impact' }, { type: 'slam' }, { type: 'menu' });
      if (count) s.counts.impact++;
    }
  }

  function endHype() {
    s.phase = 'hype';
    s.charge = { on: false, t: 0, recoil: 0, hype: false };
    s.hypeAt = s.t;
    s.hypeDur = nextHypeDur;
    scriptWait = Math.max(1.4, nextHypeDur - 0.2);
  }

  function advance() {
    const p = nextProb();
    nextHypeDur = p.hype;
    reset(-p.len);
    if (intro) intro = false;
  }

  /* ------------------------------ 对外 ------------------------------ */
  const api = {
    state: s,
    beats: ATTRACT_BEATS,

    /** 是否循环（停在标题页 = true；玩家点了开始 = false） */
    setLoop(v) { mode = v ? 'loop' : 'full'; },

    /**
     * 进入标题页时调用。
     * reduce=true（系统要求减少动态）：不做冲镜，直接高潮。
     * replay=true（已看过开场 / ?replay=1）：跳过冲镜，1 秒内就能按开始。
     */
    begin({ reduce = false, replay = false } = {}) {
      mode = 'loop';
      intro = true;
      nextHypeDur = 3.0;
      if (reduce) {
        // 系统要求减少动态：不冲镜，直接高潮（标题已就位）
        s.phase = 'hype';
        s.charge = { on: false, t: 0, recoil: 0, hype: false };
        s.hypeAt = 0;
        beatIndex = ATTRACT_BEATS.length;
        events = [{ type: 'impact' }, { type: 'slam' }, { type: 'menu' }];
        return;
      }
      if (replay) {
        // 再次回到标题页（已经看过开场）：不重放冲镜，直接从"糊完"那一刻起，
        // 标题和菜单立刻在场 —— 老玩家不用每次等 2 秒。
        reset(0, { events: false });
        s.phase = 'hit';
        s.charge = { on: false, t: 0, recoil: 0, hype: false };
        events = [{ type: 'impact' }, { type: 'slam' }, { type: 'menu' }];
        return;
      }
      reset(-1.9, { events: false });   // 开场：镜头里先没有脏东西，等冲刺再喷（1.9 秒后糊脸）
    },

    /** 直接怼脸（当前帧就是糊脸那一瞬；调试/用户要求"再来一发"用） */
    beginHit() {
      mode = 'loop';
      intro = false;
      reset(0);
    },

    /** 玩家点了开始/教程/冲刺等：演出收尾，别再糊屏 */
    dismiss() {
      mode = 'full';
      endHype();
      beatIndex = ATTRACT_BEATS.length;   // 本发剩下的脚本（补喷/菜单）全部作废
      events.length = 0;
    },

    /** 把下一次冲镜提前（用户/调试「再来一发」） */
    trigger() {
      mode = 'loop';
      intro = false;
      advance();
      return s.t;
    },

    /**
     * 调试/截图：把时间定在某个位置（负 = 冲刺中，0 = 糊脸那一瞬）。
     * 只调节点不触发副作用——下一次 update 会把到点的脚本一次性吐出来。
     */
    seek(t, { pause = false } = {}) {
      mode = 'loop';
      intro = false;
      pausedClock = !!pause;
      reset(t, { events: t >= 0 });
      if (t >= 0) { beatIndex = 0; reset(t, { events: false }); }
      return s.t;
    },
    setPausedClock(v) { pausedClock = !!v; },

    /** UI 取走待落地脚本 */
    drain() {
      const out = events;
      events = [];
      return out;
    },

    /** 本帧是否刚好怼上镜头（读取后清空） */
    consumeHit() { const v = hitThisTick; hitThisTick = false; return v; },

    /**
     * 由主循环每帧调用（无定时器）。
     * @returns 本次需要 UI 处理的脚本事件
     */
    update(dt) {
      if (s.phase === 'idle') return [];
      if (!pausedClock) s.t += dt;

      if (s.phase === 'charge') {
        s.charge = { on: true, t: s.t, recoil: 0, hype: false };
        if (s.t >= 0) {
          s.phase = 'hit';
          s.charge = { on: true, t: s.t, recoil: 1, hype: false };
          hitThisTick = true;
          s.counts.hit++;
        }
      } else if (s.phase === 'hit') {
        // 怼上后 0.25 秒：镜头后撤、屎缩回去
        const rec = Math.max(0, 1 - s.t / 0.25);
        s.charge = { on: true, t: s.t, recoil: rec, hype: false };
        if (s.t > 0.3) endHype();
      }

      // 脚本推进：到点就抛事件
      while (beatIndex < ATTRACT_BEATS.length && s.t >= ATTRACT_BEATS[beatIndex].t) {
        const b = ATTRACT_BEATS[beatIndex++];
        s.counts[b.kind] = (s.counts[b.kind] || 0) + 1;
        events.push(b);
      }

      // 循环：脚本播完 → 等 1.15 秒 → 下一发
      if (mode === 'loop' && s.phase === 'hype' && beatIndex >= ATTRACT_BEATS.length && s.t - s.hypeAt > scriptWait) {
        advance();
      }
      const out = events;
      events = [];
      return out;
    },
  };

  return api;
}
