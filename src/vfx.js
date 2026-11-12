// ============================================================================
// vfx.js —— 粒子 / 震屏 / 后处理特效层
// 负责人：art-dev。对外 API（docs/ARCH.md §4）：
//   createVFX() -> { emit(kind, opts), update(dt), draw(ctx, camera),
//                    shake(amount), flash(alpha, color), reset(), setQuality(q) }
// 额外公开（渲染层内部使用，向后兼容）：shakeAmt / chroma / drawScreen(ctx,w,h)
// 只由 render.js 消费，不直接触碰 game。粒子池上限 600（低画质 260），
// 池满复写最老的一颗（环形缓冲），运行期零分配。
// ============================================================================
import { CAM } from './config.js';

const MAX_PARTICLES = 600;
const LOW_PARTICLES = 260;
const TAU = Math.PI * 2;

// 粒子种类
const K_BLOB = 0;   // 有重量感的屎块 / 碎屑（普通混合）
const K_SPARK = 1;  // 亮火花（加色混合）
const K_RING = 2;   // 扩散环（加色混合）
const K_BUBBLE = 3; // 气泡（普通混合，描边）
const K_STREAK = 4; // 速度线 / 吸入拖尾（加色混合）
const K_ORB = 5;    // 柔光球（加色混合）

// 屎的配色：深褐 -> 橄榄 -> 高光
const POOP_COLORS = ['#6b4a24', '#7a5a2a', '#5a3f1e', '#8a7a3a', '#4a3318', '#9a7a3a'];
const POOP_DARK = ['#3a2812', '#2e2010', '#4a3318'];
const GOLD = ['#ffd76a', '#ffe9a8', '#ffb066'];
const RED = ['#ff5a4d', '#ff8b6a', '#ff2a1a'];
const CYAN = ['#6ff3ff', '#c9fbff', '#39c9e8'];
const WHITE = ['#ffffff', '#eafcff', '#fff4d8'];

function pick(arr) { return arr[(Math.random() * arr.length) | 0]; }
function rnd(a, b) { return a + Math.random() * (b - a); }
function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

export function createVFX() {
  // 预分配环形粒子池（运行期不 new 对象）
  const pool = new Array(MAX_PARTICLES);
  for (let i = 0; i < MAX_PARTICLES; i++) {
    pool[i] = {
      life: 0, max: 1, kind: K_BLOB, x: 0, y: 0, vx: 0, vy: 0,
      size: 4, grow: 10, rot: 0, rotV: 0, grav: 0, drag: 0,
      col: '#fff', col2: '#fff', alpha: 1, glow: 0, tx: 0, ty: 0, wob: 0,
    };
  }
  let cursor = 0;
  let cap = MAX_PARTICLES;
  let quality = 'high';
  const flashes = [];

  const api = {
    shakeAmt: 0,
    chroma: 0,
    muted: false,
    get quality() { return quality; },

    setQuality(q) {
      quality = q === 'low' ? 'low' : 'high';
      cap = quality === 'low' ? LOW_PARTICLES : MAX_PARTICLES;
      if (cursor >= cap) cursor = 0;
    },

    reset() {
      for (let i = 0; i < MAX_PARTICLES; i++) pool[i].life = 0;
      cursor = 0;
      api.shakeAmt = 0;
      api.chroma = 0;
      flashes.length = 0;
    },

    /** 屏幕震动（叠加，封顶 2） */
    shake(amount) {
      api.shakeAmt = clamp(api.shakeAmt + amount, 0, 2);
    },

    /** 全屏闪光（叠加，最多 4 层） */
    flash(alpha, color = '#ffffff') {
      if (flashes.length >= 4) flashes.shift();
      flashes.push({ a: alpha, color, t: 0, dur: 0.34 });
    },

    emit(kind, o = {}) {
      switch (kind) {
        case 'spray': emitSpray(o); break;
        case 'eat': emitEat(o); break;
        case 'smallEat': emitSmallEat(o); break;
        case 'combo': emitCombo(o); break;
        case 'hurt': emitHurt(o); break;
        case 'death': emitDeath(o); break;
        case 'rivalSpray': emitRivalSpray(o); break;
        case 'bossHit': emitBossHit(o); break;
        case 'toiletJet': emitJet(o); break;
        case 'bossDrop': emitDrop(o); break;
        case 'bossDown': emitBossDown(o); break;
        case 'finish': emitFinish(o); break;
        case 'suck': emitSuck(o); break;
        case 'bubble': emitBubble(o); break;
        default: break;
      }
    },

    update(dt) {
      if (dt <= 0) return;
      api.shakeAmt *= Math.exp(-CAM.SHAKE_DECAY * dt);
      if (api.shakeAmt < 0.001) api.shakeAmt = 0;
      api.chroma *= Math.exp(-7 * dt);
      for (let i = flashes.length - 1; i >= 0; i--) {
        const f = flashes[i];
        f.t += dt;
        if (f.t >= f.dur) flashes.splice(i, 1);
      }
      for (let i = 0; i < cap; i++) {
        const p = pool[i];
        if (p.life <= 0) continue;
        p.life -= dt;
        if (p.life <= 0) { p.life = 0; continue; }
        if (p.kind === K_RING) {
          p.size += p.grow * dt;
          continue;
        }
        if (p.glow && p.tx !== 0) {
          // 被吸向嘴巴：加速 + 轻微摆动
          const dx = p.tx - p.x, dy = p.ty - p.y;
          const d = Math.hypot(dx, dy) || 1;
          const acc = 900 + (1 - p.life / p.max) * 1400;
          p.vx += (dx / d) * acc * dt;
          p.vy += (dy / d) * acc * dt;
          p.x += p.vx * dt; p.y += p.vy * dt;
          p.rot += p.rotV * dt;
          continue;
        }
        p.vy += p.grav * dt;
        const dk = Math.exp(-p.drag * dt);
        p.vx *= dk; p.vy *= dk;
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        if (p.kind === K_BUBBLE) p.x += Math.sin((p.life + p.wob) * 7) * 14 * dt;
        p.size += p.grow * dt;
        p.rot += p.rotV * dt;
      }
    },

    draw(ctx, camera) {
      // 第一遍：普通混合的实体粒子（屎块/气泡）
      ctx.save();
      for (let i = 0; i < cap; i++) {
        const p = pool[i];
        if (p.life <= 0 || p.glow) continue;
        const t = p.life / p.max;
        const a = t < 0.18 ? t / 0.18 : 1;
        ctx.globalAlpha = a * p.alpha;
        if (p.kind === K_BUBBLE) {
          ctx.strokeStyle = p.col;
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          ctx.arc(p.x, p.y, Math.max(0.6, p.size), 0, TAU);
          ctx.stroke();
        } else {
          ctx.fillStyle = p.col;
          ctx.beginPath();
          ctx.arc(p.x, p.y, Math.max(0.5, p.size), 0, TAU);
          ctx.fill();
          if (p.size > 5) {
            ctx.fillStyle = p.col2;
            ctx.globalAlpha = a * p.alpha * 0.55;
            ctx.beginPath();
            ctx.arc(p.x - p.size * 0.26, p.y - p.size * 0.28, p.size * 0.4, 0, TAU);
            ctx.fill();
          }
        }
      }

      // 第二遍：加色混合（火花/环/拖尾/光球）
      ctx.globalCompositeOperation = 'lighter';
      for (let i = 0; i < cap; i++) {
        const p = pool[i];
        if (p.life <= 0 || !p.glow) continue;
        const t = p.life / p.max;
        const a = Math.min(1, t * 1.6) * p.alpha;
        ctx.globalAlpha = a;
        if (p.kind === K_RING) {
          const fade = 1 - t;
          ctx.strokeStyle = p.col;
          ctx.lineWidth = p.alpha * 3.2 * (1 - fade * 0.6);
          ctx.beginPath();
          ctx.arc(p.x, p.y, Math.max(0.5, p.size), 0, TAU);
          ctx.stroke();
        } else if (p.kind === K_STREAK) {
          ctx.strokeStyle = p.col;
          ctx.lineWidth = Math.max(1, p.size * 0.5);
          ctx.beginPath();
          ctx.moveTo(p.x, p.y);
          ctx.lineTo(p.x - p.vx * 0.045, p.y - p.vy * 0.045);
          ctx.stroke();
        } else if (p.kind === K_ORB) {
          ctx.fillStyle = p.col;
          ctx.beginPath();
          ctx.arc(p.x, p.y, Math.max(0.5, p.size), 0, TAU);
          ctx.fill();
          ctx.globalAlpha = a * 0.4;
          ctx.fillStyle = p.col2;
          ctx.beginPath();
          ctx.arc(p.x, p.y, Math.max(0.5, p.size * 1.9), 0, TAU);
          ctx.fill();
        } else {
          ctx.fillStyle = p.col;
          ctx.beginPath();
          ctx.arc(p.x, p.y, Math.max(0.5, p.size), 0, TAU);
          ctx.fill();
        }
      }
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
      ctx.restore();
    },

    /** 屏幕空间后处理：暗角 + 闪光（渲染层在 restore 之后调用） */
    drawScreen(ctx, w, h) {
      // 缓存暗角（按尺寸）
      if (!vignette || vignetteW !== w || vignetteH !== h) {
        vignetteW = w; vignetteH = h;
        if (!vignetteCtx) {
          vignette = document.createElement('canvas');
          vignetteCtx = vignette.getContext('2d');
        }
        vignette.width = Math.max(2, Math.round(w));
        vignette.height = Math.max(2, Math.round(h));
        const g = vignetteCtx.createRadialGradient(w / 2, h * 0.46, Math.min(w, h) * 0.22, w / 2, h * 0.5, Math.max(w, h) * 0.72);
        g.addColorStop(0, 'rgba(0,0,0,0)');
        g.addColorStop(0.62, 'rgba(0,0,0,0.16)');
        g.addColorStop(1, 'rgba(0,0,0,0.62)');
        vignetteCtx.clearRect(0, 0, vignette.width, vignette.height);
        vignetteCtx.fillStyle = g;
        vignetteCtx.fillRect(0, 0, vignette.width, vignette.height);
      }
      ctx.drawImage(vignette, 0, 0, w, h);

      for (let i = 0; i < flashes.length; i++) {
        const f = flashes[i];
        const k = 1 - f.t / f.dur;
        ctx.globalAlpha = Math.max(0, f.a * k * k);
        ctx.fillStyle = f.color;
        ctx.fillRect(0, 0, w, h);
      }
      ctx.globalAlpha = 1;
    },
  };

  let vignette = null;
  let vignetteCtx = null;
  let vignetteW = 0;
  let vignetteH = 0;

  function spawn() {
    const p = pool[cursor];
    cursor = (cursor + 1) % cap;
    p.life = p.max = 1;
    p.kind = K_BLOB;
    p.size = 4; p.grow = 0; p.rot = 0; p.rotV = 0;
    p.grav = 0; p.drag = 0; p.alpha = 1; p.glow = 0;
    p.tx = 0; p.ty = 0; p.wob = 0;
    p.col2 = '#ffffff';
    return p;
  }

  /* ------------------------------ 各事件发射器 ------------------------------ */

  function emitSpray(o) {
    const vx = o.vx || 0, vy = o.vy || 0;
    const sp = Math.hypot(vx, vy) || 1;
    const bx = -vx / sp, by = -vy / sp;      // 倒退方向
    const bulk = clamp(o.bulk || 0, 0, 1);
    const od = !!o.overdrive;
    const n = quality === 'low' ? 2 : 3 + (Math.random() < 0.55 ? 1 : 0);
    for (let i = 0; i < n; i++) {
      const p = spawn();
      p.kind = K_BLOB;
      const spread = rnd(-0.55, 0.55) + (Math.random() < 0.5 ? 0.18 : -0.18);
      const speed = 70 + Math.random() * 150 + bulk * 90;
      p.x = (o.x || 0) + rnd(-6, 6) - bx * rnd(0, 14);
      p.y = (o.y || 0) + rnd(-7, 7);
      p.vx = vx * 0.16 + bx * speed + Math.cos(spread) * 20;
      p.vy = vy * 0.12 + by * speed + Math.sin(spread) * 60 + rnd(-20, 20);
      p.max = p.life = rnd(0.45, 0.95);
      p.size = rnd(2.6, 6) + bulk * 2.2;
      p.grow = rnd(6, 20) * (quality === 'low' ? 1.4 : 1);
      p.grav = 110 + Math.random() * 130;
      p.drag = 1.55;
      p.rotV = rnd(-4, 4);
      p.alpha = 0.92;
      if (od) {
        p.col = pick(['#ff7ac8', '#ffd76a', '#ff5a4d', '#b76aff']);
        p.col2 = '#fff0c0';
        p.grav = -40;
      } else {
        p.col = pick(POOP_COLORS);
        p.col2 = pick(['#b09858', '#8a7a3a', '#c9b47a']);
      }
    }
    // 偶发大坨"有重量感"的：更慢、更下沉、更久
    if (Math.random() < (quality === 'low' ? 0.18 : 0.4)) {
      const p = spawn();
      p.kind = K_BLOB;
      p.x = (o.x || 0) - bx * 16;
      p.y = (o.y || 0) + rnd(-4, 8);
      p.vx = bx * rnd(30, 90) + vx * 0.1;
      p.vy = by * rnd(20, 60) + rnd(-10, 30);
      p.max = p.life = rnd(0.9, 1.5);
      p.size = rnd(5, 9) + bulk * 4;
      p.grow = 8;
      p.grav = 220;
      p.drag = 1.1;
      p.rotV = rnd(-2, 2);
      p.alpha = 0.95;
      p.col = pick(POOP_DARK);
      p.col2 = pick(POOP_COLORS);
    }
    // 气泡
    if (Math.random() < 0.3) {
      const p = spawn();
      p.kind = K_BUBBLE;
      p.x = (o.x || 0) + rnd(-8, 8);
      p.y = (o.y || 0) + rnd(-6, 6);
      p.vx = rnd(-20, 20); p.vy = rnd(-70, -30);
      p.max = p.life = rnd(0.5, 1.1);
      p.size = rnd(1.2, 3.4);
      p.grow = 2;
      p.grav = -60;
      p.drag = 0.9;
      p.col = 'rgba(230,255,240,.75)';
      p.alpha = 0.75;
    }
  }

  function emitEat(o) {
    const food = o.food || {};
    const c1 = food.color || '#ffd76a';
    const c2 = food.color2 || '#fff0c0';
    const special = o.special || food.special;
    const tier = food.tier || 1;
    const n = quality === 'low' ? 5 : 9 + tier * 2;
    for (let i = 0; i < n; i++) {
      const p = spawn();
      p.kind = K_SPARK;
      const a = Math.random() * TAU;
      const sp = rnd(60, 250) * (tier > 1 ? 1.2 : 1);
      p.x = (o.x || 0) + rnd(-6, 6);
      p.y = (o.y || 0) + rnd(-6, 6);
      p.vx = Math.cos(a) * sp;
      p.vy = Math.sin(a) * sp;
      p.max = p.life = rnd(0.24, 0.6);
      p.size = rnd(1.4, 3.4) + tier * 0.5;
      p.grow = -2;
      p.grav = 120;
      p.drag = 2.4;
      p.col = Math.random() < 0.4 ? '#ffffff' : (Math.random() < 0.5 ? c1 : c2);
      p.glow = 1;
      p.alpha = 0.95;
    }
    // 碎屑（有重量）
    for (let i = 0; i < (quality === 'low' ? 2 : 4); i++) {
      const p = spawn();
      p.kind = K_BLOB;
      const a = Math.random() * TAU;
      p.x = (o.x || 0); p.y = (o.y || 0);
      p.vx = Math.cos(a) * rnd(30, 110);
      p.vy = Math.sin(a) * rnd(30, 110) - 30;
      p.max = p.life = rnd(0.4, 0.8);
      p.size = rnd(1.6, 3.2);
      p.grow = 2;
      p.grav = 240;
      p.drag = 1.4;
      p.col = Math.random() < 0.5 ? c1 : c2;
      p.alpha = 0.8;
    }
    // 爆点环
    const ring = spawn();
    ring.kind = K_RING;
    ring.glow = 1;
    ring.x = o.x || 0; ring.y = o.y || 0;
    ring.size = 6; ring.grow = 190 + tier * 50;
    ring.max = ring.life = 0.38;
    ring.col = special === 'heal' ? '#7affd6' : special === 'overdrive' ? '#ff7ac8' : '#fff0c0';
    ring.alpha = 0.8;
    if (special) {
      const r2 = spawn();
      r2.kind = K_RING; r2.glow = 1;
      r2.x = o.x || 0; r2.y = o.y || 0;
      r2.size = 4; r2.grow = 330;
      r2.max = r2.life = 0.55;
      r2.col = special === 'heal' ? '#7affd6' : special === 'power' ? '#6ff3ff' : '#ff7ac8';
      r2.alpha = 0.6;
    }
    if (tier >= 3) api.shake(0.1);
  }

  function emitSmallEat(o) {
    const c = o.food?.color || '#ffd76a';
    for (let i = 0; i < (quality === 'low' ? 2 : 4); i++) {
      const p = spawn();
      p.kind = K_SPARK;
      const a = Math.random() * TAU;
      p.x = o.x || 0; p.y = o.y || 0;
      p.vx = Math.cos(a) * rnd(30, 130);
      p.vy = Math.sin(a) * rnd(30, 130);
      p.max = p.life = rnd(0.2, 0.4);
      p.size = rnd(1, 2.4);
      p.grow = -1;
      p.drag = 2.2;
      p.col = c;
      p.glow = 1;
      p.alpha = 0.7;
    }
  }

  function emitCombo(o) {
    const n = o.n || 5;
    const big = n >= 15 ? 1.5 : n >= 10 ? 1.25 : 1;
    for (let i = 0; i < 2; i++) {
      const p = spawn();
      p.kind = K_RING; p.glow = 1;
      p.x = o.x || 0; p.y = o.y || 0;
      p.size = 10 + i * 12;
      p.grow = 240 * big;
      p.max = p.life = 0.5 + i * 0.14;
      p.col = i ? '#ffd76a' : '#fff6d8';
      p.alpha = 0.75;
    }
    for (let i = 0; i < (quality === 'low' ? 4 : 8); i++) {
      const p = spawn();
      p.kind = K_SPARK;
      const a = Math.random() * TAU;
      p.x = o.x || 0; p.y = o.y || 0;
      p.vx = Math.cos(a) * rnd(60, 230);
      p.vy = Math.sin(a) * rnd(60, 230);
      p.max = p.life = rnd(0.3, 0.7);
      p.size = rnd(1.4, 3);
      p.grow = 0;
      p.grav = 80;
      p.drag = 1.8;
      p.col = pick(GOLD);
      p.glow = 1;
      p.alpha = 0.9;
    }
    api.shake(0.08 * big);
  }

  function emitHurt(o) {
    api.shake(0.62);
    api.flash(0.26, '#ff3a2a');
    api.chroma = Math.max(api.chroma, 0.5);
    const n = quality === 'low' ? 7 : 13;
    for (let i = 0; i < n; i++) {
      const p = spawn();
      p.kind = K_SPARK;
      const a = rnd(-2.6, 2.6) + Math.PI; // 偏向身后
      p.x = o.x || 0; p.y = o.y || 0;
      const sp = rnd(120, 420);
      p.vx = Math.cos(a) * sp;
      p.vy = Math.sin(a) * sp;
      p.max = p.life = rnd(0.22, 0.5);
      p.size = rnd(1.5, 3.6);
      p.grow = -3;
      p.grav = 260;
      p.drag = 2.6;
      p.col = pick(RED);
      p.glow = 1;
      p.alpha = 0.95;
    }
    for (let i = 0; i < 4; i++) {
      const p = spawn();
      p.kind = K_BLOB;
      p.x = o.x || 0; p.y = o.y || 0;
      p.vx = rnd(-160, 160); p.vy = rnd(-160, 80);
      p.max = p.life = rnd(0.4, 0.8);
      p.size = rnd(2, 4.5);
      p.grow = 4;
      p.grav = 300; p.drag = 1.4;
      p.col = '#8a2a18';
      p.col2 = '#ff8b6a';
      p.alpha = 0.85;
    }
  }

  function emitDeath(o) {
    api.shake(1.1);
    api.flash(0.55, '#ff2a1a');
    api.chroma = 1;
    for (let i = 0; i < (quality === 'low' ? 14 : 26); i++) {
      const p = spawn();
      p.kind = Math.random() < 0.5 ? K_SPARK : K_BLOB;
      const a = Math.random() * TAU;
      const sp = rnd(80, 420);
      p.x = o.x || 0; p.y = o.y || 0;
      p.vx = Math.cos(a) * sp;
      p.vy = Math.sin(a) * sp - 60;
      p.max = p.life = rnd(0.5, 1.3);
      p.size = p.kind === K_SPARK ? rnd(1.5, 4) : rnd(3, 7);
      p.grow = p.kind === K_SPARK ? -2 : 8;
      p.grav = 200; p.drag = 1.5;
      p.col = p.kind === K_SPARK ? pick(RED) : pick(POOP_DARK);
      p.col2 = '#ffb066';
      p.glow = p.kind === K_SPARK ? 1 : 0;
      p.alpha = 0.9;
    }
  }

  function emitRivalSpray(o) {
    const base = o.color || '#6ff3ff';
    const n = quality === 'low' ? 1 : 2;
    for (let i = 0; i < n; i++) {
      const p = spawn();
      p.kind = K_BLOB;
      p.x = o.x || 0; p.y = o.y || 0;
      p.vx = (o.vx || 0) * 0.1 - rnd(40, 130) + rnd(-15, 15);
      p.vy = rnd(-40, 40);
      p.max = p.life = rnd(0.35, 0.7);
      p.size = rnd(2, 4.6);
      p.grow = 10;
      p.grav = 120; p.drag = 1.5;
      p.col = Math.random() < 0.55 ? base : pick(POOP_COLORS);
      p.col2 = '#ffffff';
      p.alpha = 0.6;
    }
  }

  function emitBossHit(o) {
    api.shake(0.14);
    api.flash(0.13, '#dff8ff');
    api.chroma = Math.max(api.chroma, 0.8);
    for (let i = 0; i < (quality === 'low' ? 3 : 6); i++) {
      const p = spawn();
      p.kind = K_SPARK;
      const a = rnd(-2.4, 2.4);
      p.x = o.x || 0; p.y = o.y || 0;
      const sp = rnd(80, 320);
      p.vx = Math.cos(a) * sp - 60;
      p.vy = Math.sin(a) * sp;
      p.max = p.life = rnd(0.18, 0.45);
      p.size = rnd(1.4, 3.2);
      p.grow = -2;
      p.grav = 60; p.drag = 2.2;
      p.col = Math.random() < 0.5 ? '#ffffff' : pick(CYAN);
      p.glow = 1;
      p.alpha = 1;
    }
    const ring = spawn();
    ring.kind = K_RING; ring.glow = 1;
    ring.x = o.x || 0; ring.y = o.y || 0;
    ring.size = 8; ring.grow = 260;
    ring.max = ring.life = 0.3;
    ring.col = '#dff8ff';
    ring.alpha = 0.8;
  }

  function emitJet(o) {
    const a = o.ang || 0;
    for (let i = 0; i < (quality === 'low' ? 3 : 6); i++) {
      const p = spawn();
      p.kind = Math.random() < 0.6 ? K_SPARK : K_BLOB;
      const sp = rnd(80, 380);
      p.x = (o.x || 0) + rnd(-8, 8);
      p.y = (o.y || 0) + rnd(-8, 8);
      p.vx = Math.cos(a + rnd(-0.5, 0.5)) * sp;
      p.vy = Math.sin(a + rnd(-0.5, 0.5)) * sp;
      p.max = p.life = rnd(0.18, 0.5);
      p.size = p.kind === K_SPARK ? rnd(1.6, 3.4) : rnd(3, 6);
      p.grow = p.kind === K_SPARK ? -1 : 8;
      p.grav = 30; p.drag = 1.6;
      p.col = p.kind === K_SPARK ? '#ffffff' : '#8fe8ff';
      p.col2 = '#e6ffff';
      p.glow = p.kind === K_SPARK ? 1 : 0;
      p.alpha = 0.8;
    }
    api.shake(0.1);
  }

  function emitDrop(o) {
    const ring = spawn();
    ring.kind = K_RING; ring.glow = 1;
    ring.x = o.x || 0; ring.y = o.y || 0;
    ring.size = 4; ring.grow = 140;
    ring.max = ring.life = 0.4;
    ring.col = '#ffd76a';
    ring.alpha = 0.5;
  }

  function emitBossDown(o) {
    api.shake(1.5);
    api.flash(0.85, '#ffffff');
    api.flash(0.5, '#6ff3ff');
    api.chroma = 1.4;
    for (let i = 0; i < (quality === 'low' ? 18 : 34); i++) {
      const p = spawn();
      p.kind = Math.random() < 0.45 ? K_SPARK : K_ORB;
      const a0 = o.ang != null ? o.ang : Math.random() * TAU;
      const a = a0 + rnd(-0.5, 0.5);
      p.x = o.x || 0; p.y = o.y || 0;
      const sp = rnd(120, 620);
      p.vx = Math.cos(a) * sp;
      p.vy = Math.sin(a) * sp - 80;
      p.max = p.life = rnd(0.7, 1.8);
      p.size = p.kind === K_SPARK ? rnd(2, 5) : rnd(3, 9);
      p.grow = p.kind === K_SPARK ? -1 : 10;
      p.grav = 140; p.drag = 1.2;
      p.col = p.kind === K_SPARK ? pick(WHITE) : pick(['#dff8ff', '#ffd76a', '#6ff3ff']);
      p.col2 = '#ffffff';
      p.glow = 1;
      p.alpha = 0.9;
    }
    for (let i = 0; i < (quality === 'low' ? 5 : 10); i++) {
      const p = spawn();
      p.kind = K_RING; p.glow = 1;
      p.x = o.x || 0; p.y = o.y || 0;
      p.size = rnd(10, 40);
      p.grow = rnd(260, 720);
      p.max = p.life = rnd(0.6, 1.4);
      p.col = i % 2 ? '#dff8ff' : '#ffd76a';
      p.alpha = 0.5;
    }
  }

  function emitFinish(o) {
    for (let i = 0; i < (quality === 'low' ? 8 : 18); i++) {
      const p = spawn();
      p.kind = Math.random() < 0.5 ? K_SPARK : K_BLOB;
      p.x = (o.x || 0) + rnd(-40, 40);
      p.y = (o.y || 0) + rnd(-60, 60);
      p.vx = rnd(-220, 220); p.vy = rnd(-360, -60);
      p.max = p.life = rnd(0.6, 1.4);
      p.size = rnd(1.6, 4);
      p.grow = -1;
      p.grav = 320; p.drag = 1.0;
      p.rotV = rnd(-8, 8);
      p.col = pick(GOLD);
      p.glow = 1;
      p.alpha = 0.95;
    }
    api.shake(0.25);
  }

  function emitSuck(o) {
    const p = spawn();
    p.kind = Math.random() < 0.5 ? K_STREAK : K_ORB;
    p.glow = 1;
    p.x = o.x || 0; p.y = o.y || 0;
    const dx = (o.tx || 0) - p.x, dy = (o.ty || 0) - p.y;
    const d = Math.hypot(dx, dy) || 1;
    const sp = 60 + Math.random() * 120;
    p.vx = (dx / d) * sp;
    p.vy = (dy / d) * sp;
    p.tx = o.tx || 0;
    p.ty = o.ty || 0;
    p.max = p.life = rnd(0.35, 0.8);
    p.size = rnd(1.2, 2.8);
    p.grow = 0;
    p.rotV = rnd(-6, 6);
    p.col = Math.random() < 0.5 ? '#bfe8ff' : '#8fe8ff';
    p.col2 = '#ffffff';
    p.alpha = 0.55;
  }

  function emitBubble(o) {
    const p = spawn();
    p.kind = K_BUBBLE;
    p.x = o.x || 0; p.y = o.y || 0;
    p.vx = rnd(-8, 8); p.vy = -rnd(20, 70);
    p.max = p.life = rnd(1.2, 3.2);
    p.size = rnd(1, 3.6);
    p.grow = 1.6;
    p.grav = -26;
    p.drag = 0.3;
    p.col = o.color || 'rgba(220,255,245,.5)';
    p.alpha = 0.6;
  }

  api.setQuality('high');
  return api;
}
