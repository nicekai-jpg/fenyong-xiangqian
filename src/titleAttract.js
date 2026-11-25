// ============================================================================
// titleAttract.js —— 标题页开场演出（编排层）
// 一进游戏就炸：镜头怼在隧道里，远处一口探井「噗」地窜出一泡大屎，
// 一路喷着粪直冲镜头 —— 怼满屏 —— 屏幕糊烂、标题砸下来。
// 之后停在标题页就一直来一发，而且**每一发都不重样**：
//   从哪来（正面 / 左墙 / 右墙 / 洞底） × 长什么样（五串 / 一坨 / 大蛋 / 螺旋 / 刚窜出来）
//   × 新鲜度（黄绿新屎 ~ 深褐老屎） × 台词（随机不重复，先抽完一轮再洗牌）
//
// 分工：
//   main.js          每帧调 update()，把 game.titleCharge = s.charge 交给渲染层（3D）
//   ui.js            吃脚本事件（警报/台词/糊脸/砸标题/菜单）+ 读 strike 决定"砸在哪"
//   render3d.js      读 game.titleCharge 画 3D 冲刺（含 lane / form / color / spin）
//   splat.js         屏幕脏污（整屏泼屎、脏膜、擦板）
// 本模块不 import 任何游戏模块，纯状态机 + 随机源可注入，方便无浏览器测试（test/smoke.mjs）。
// ============================================================================

/** 四路来车：ops 是这一发"会从哪冒出来"的说明，3D 与 UI 都读它 */
export const TRAJECTORIES = [
  { id: 'front', label: '从正前方怼过来', ops: '井口 · 正面' },
  { id: 'left', label: '从左墙横插过来', ops: '左墙裂缝' },
  { id: 'right', label: '从右墙横插过来', ops: '右墙管道' },
  { id: 'low', label: '从洞底升上来', ops: '地面盖板' },
];

/** 五种形状（3D 渲染层按这些 id 换几何） */
export const FORMS = [
  { id: 'coil', label: '一长串' },
  { id: 'lump', label: '一坨' },
  { id: 'egg', label: '大蛋' },
  { id: 'swirl', label: '螺旋' },
  { id: 'load', label: '刚窜出来' },
];

/** 台词库：冲刺前的铺垫 / 糊脸时的一声 / 事后补刀（随机抽取，一轮内不重复） */
export const LINES = {
  open: [
    '下水道 · 凌晨三点',
    '它在井里酝酿很久了',
    '整个管道都在抖',
    '味道先到了',
    '这一刻，它等了很多年',
    '有人在楼上冲了杯奶茶',
    '凌晨三点的下水道，最热闹',
  ],
  warn: [
    '井盖在动……',
    '有人在憋大招',
    '有股味道不对',
    '下面有动静',
    '管道压力飙升',
    '是谁？是谁在用力？',
  ],
  shout: [
    '有人要窜稀了！',
    '它憋不住了！',
    '来了来了来了！',
    '快躲开！',
    '来了个大的！',
    '让开！让开！',
  ],
  bang: [
    '砰！！！',
    '嘭！！！',
    '噗！！！',
    '啵！！！',
    '哒咣！！！',
  ],
};

/** 开场第一次的固定脚本（时机）；之后每一发按同一套时机，只换内容 */
export const BEAT_TIMES = [
  { t: -2.55, slot: 'open' },
  { t: -2.25, kind: 'warn' },
  { t: -1.75, slot: 'warn' },
  { t: -0.85, slot: 'shout' },
  { t: 0.00, kind: 'impact' },      // 糊脸：全屏脏污 + 震屏 + 冲击音 + 标题砸下来
  { t: 0.05, slot: 'bang' },
  { t: 0.14, kind: 'slam' },
  { t: 0.72, kind: 'menu' },        // 菜单浮出
  { t: 1.25, kind: 'second' },      // 第二发：再糊观众一脸
  { t: 2.05, kind: 'second' },      // 第三发：不服？再来
];

/** 兼容旧名字（README / 旧测试里写过 ATTRACT_BEATS） */
export const ATTRACT_BEATS = BEAT_TIMES;

export function createTitleAttract({ rand = Math.random } = {}) {
  const s = {
    phase: 'idle',          // idle | charge | hit | hype
    t: 0,                   // 当前片段已过的秒数（负数 = 离糊脸还剩多少秒）
    charge: { on: false, t: 0, recoil: 0, hype: false },
    counts: { charge: 0, hit: 0, slam: 0, impact: 0, second: 0, caption: 0 },
    hypeAt: null,           // 最近一次高潮时的 s.t（测试用）
    hypeDur: 6,             // 本发高潮持续多久（下一次冲刺接上）
    strike: null,           // 这一发砸在屏幕的哪里（ui 用它决定整屏屎/污渍往哪泼）
  };

  let mode = 'full';        // full | loop（停在标题页就一直循环）
  let events = [];          // 待 UI 处理的脚本（drain 后清空）
  let beatIndex = 0;        // 播到第几条 beat
  let intro = true;         // 第一发（准点怼脸，保证一进来就炸）
  let scriptWait = 2.1;     // 高潮后到下一发的间隔（届时警报条会先回来预告）
  let nextHypeDur = 2.1;
  let hitThisTick = false;  // 本帧是否刚好怼上
  let pausedClock = false;  // 调试/截图用：冻结时间（事件仍会按已排的时间点吐）

  let shot = null;          // 本发的内容：{lane, form, color, spin, lines, strike}
  let shotIndex = 0;
  const lastShot = {};      // 上一次用过的 lane/form，保证连续两发至少有一处不同
  const bags = {};          // 每条台词池的洗牌牌堆（抽完一整轮才重新洗）

  /* ------------------------------ 随机工具 ------------------------------ */
  const pick = (arr) => arr[Math.floor(rand() * arr.length) % arr.length];
  function shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      const t = a[i]; a[i] = a[j]; a[j] = t;
    }
    return a;
  }
  /** 洗牌抽牌：一轮里不会出现同一句 */
  function draw(key, pool) {
    if (!bags[key] || !bags[key].length) bags[key] = shuffle(pool);
    return bags[key].pop();
  }
  /** 保证和上一次不一样（lane/form 两个维度里至少换一个） */
  function pickDifferent(list, key) {
    let v = pick(list);
    if (list.length > 1 && v.id === lastShot[key]) v = list[(list.indexOf(v) + 1) % list.length];
    lastShot[key] = v.id;
    return v;
  }

  /** 这一发砸在屏幕哪：横插从左/右墙冲向画面中部，正面/底面砸在随机偏一点的位置 */
  function makeStrike(lane) {
    const r = rand;
    if (lane === 'left') return { x: 0.72 + r() * 0.16, y: 0.32 + r() * 0.34, from: 'left' };
    if (lane === 'right') return { x: 0.12 + r() * 0.16, y: 0.32 + r() * 0.34, from: 'right' };
    if (lane === 'low') return { x: 0.34 + r() * 0.32, y: 0.18 + r() * 0.16, from: 'below' };
    return { x: 0.36 + r() * 0.28, y: 0.28 + r() * 0.26, from: 'front' };
  }

  /* ------------------------------ 节奏 ------------------------------ */
  /** 下一发：提前量 len 秒后怼脸，其中 0..end 秒是"高速冲刺"段（体积暴涨） */
  function nextProb() {
    if (intro) return { len: 1.9, end: 0.9, hype: 3.0 };
    const roll = rand();
    if (roll < 0.55) return { len: 1.9, end: 0.9, hype: 3.0 };     // 标准冲镜
    if (roll < 0.85) return { len: 1.5, end: 0.6, hype: 2.3 };     // 中速
    return { len: 1.2, end: 0.4, hype: 1.6 };                      // 快怼
  }

  /** 抽这一发的内容（来路 / 形状 / 新鲜度 / 台词 / 砸点） */
  function rollShot() {
    shotIndex++;
    const lane = pickDifferent(TRAJECTORIES, 'lane');
    const form = pickDifferent(FORMS, 'form');
    shot = {
      n: shotIndex,
      lane: lane.id,
      laneLabel: lane.label,
      ops: lane.ops,
      form: form.id,
      formLabel: form.label,
      color: rand(),                   // 新鲜度
      spin: rand() < 0.28,             // 偶尔一路乱转
      strike: makeStrike(lane.id),
      lines: {
        open: draw('open', LINES.open),
        warn: draw('warn', LINES.warn),
        shout: draw('shout', LINES.shout),
        bang: draw('bang', LINES.bang),
      },
    };
    s.strike = shot.strike;
  }

  /** 这一发渲染层需要的参数（每帧写进 game.titleCharge） */
  function chargeState(custom) {
    return {
      on: true, t: s.t, recoil: 0, hype: false,
      n: shot?.n ?? 0,
      lane: shot?.lane ?? 'front',
      form: shot?.form ?? 'coil',
      color: shot?.color ?? 0.3,
      spin: !!shot?.spin,
      strike: shot?.strike ?? null,
      ...custom,
    };
  }

  /**
   * @param toHit 距离糊脸还剩多少秒（0 = 本帧就怼上）
   * @param opts.count 是否计入冲刺/糊脸次数
   * @param opts.keepShot 是否沿用当前这一发（seek 用）
   */
  function reset(toHit = 0, opts = {}) {
    const count = opts.count !== false;
    events.length = 0;
    beatIndex = 0;
    if (!opts.keepShot || !shot) rollShot();
    s.phase = 'charge';
    s.t = toHit;
    s.charge = chargeState();
    if (count) s.counts.charge++;
    if (toHit === 0 && opts.events !== false) {
      events.push({ kind: 'impact' }, { kind: 'slam' }, { kind: 'menu' });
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
    beats: BEAT_TIMES,

    /** 这一发的内容（测试/UI 用；不含内部随机源） */
    get shot() { return shot; },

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
        if (!shot) rollShot();
        s.phase = 'hype';
        s.charge = { on: false, t: 0, recoil: 0, hype: false };
        s.hypeAt = 0;
        beatIndex = BEAT_TIMES.length;
        events = [{ kind: 'impact' }, { kind: 'slam' }, { kind: 'menu' }];
        return;
      }
      if (replay) {
        // 再次回到标题页（已经看过开场）：不重放冲镜，直接从"糊完"那一刻起，
        // 标题和菜单立刻在场 —— 老玩家不用每次等 2 秒。
        reset(0, { events: false });
        s.phase = 'hit';
        s.charge = { on: false, t: 0, recoil: 0, hype: false };
        events = [{ kind: 'impact' }, { kind: 'slam' }, { kind: 'menu' }];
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
      beatIndex = BEAT_TIMES.length;   // 本发剩下的脚本（补喷/菜单）全部作废
      events.length = 0;
    },

    /** 把下一次冲镜提前（用户/调试「再来一发」） */
    trigger() {
      mode = 'loop';
      intro = false;
      advance();
      return s.t;
    },

    /** 立刻换一种来路/形状（调试：`__dsh.titleNext()` 看下一发张什么样） */
    next() {
      mode = 'loop';
      intro = false;
      advance();
      return shot;
    },

    /**
     * 调试/截图：把时间定在某个位置（负 = 冲刺中，0 = 糊脸那一瞬）。
     * keep=true 时沿用当前这一发（不想换形状就用它）。
     */
    seek(t, { pause = false, keep = false } = {}) {
      mode = 'loop';
      intro = false;
      pausedClock = !!pause;
      reset(t, { events: t >= 0, keepShot: keep });
      if (t >= 0) { beatIndex = 0; reset(t, { events: false, keepShot: true }); }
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
        s.charge = chargeState();
        if (s.t >= 0) {
          s.phase = 'hit';
          s.charge = chargeState({ t: s.t, recoil: 1 });
          hitThisTick = true;
          s.counts.hit++;
        }
      } else if (s.phase === 'hit') {
        // 怼上后 0.25 秒：镜头后撤、屎缩回去
        const rec = Math.max(0, 1 - s.t / 0.25);
        s.charge = chargeState({ t: s.t, recoil: rec });
        if (s.t > 0.3) endHype();
      }

      // 脚本推进：到点就抛事件（台词按本发抽到的来）
      while (beatIndex < BEAT_TIMES.length && s.t >= BEAT_TIMES[beatIndex].t) {
        const b = BEAT_TIMES[beatIndex++];
        const ev = b.kind ? { kind: b.kind } : { kind: 'caption', text: shot?.lines?.[b.slot] ?? '' };
        s.counts[ev.kind] = (s.counts[ev.kind] || 0) + 1;
        events.push(ev);
      }

      // 循环：脚本播完 → 等一会儿 → 下一发（换内容）
      if (mode === 'loop' && s.phase === 'hype' && beatIndex >= BEAT_TIMES.length && s.t - s.hypeAt > scriptWait) {
        advance();
      }
      const out = events;
      events = [];
      return out;
    },
  };

  return api;
}
