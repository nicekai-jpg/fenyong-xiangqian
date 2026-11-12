// ============================================================================
// render.js —— 2D 画布渲染层：三大主题世界 / 饕餮玩家 / 食物 / 障碍 / 对手 / Boss / 后处理
// 负责人：art-dev。对外 API（docs/ARCH.md §4）：
//   createRenderer(canvas) -> { draw(game, dt), handleEvent(ev), setQuality(q), reset(game), resize(w,h), camera, canvas, ctx }
// 依赖：config.js（VIEW/WATER/PALETTE/CAM）、levels.js（LEVELS 仅取主题元数据）、vfx.js、util.js
// 约束：只读 game/world；只写 game.camera（摄像机平滑）与 game.camera.shake。
// 零外部素材：全部用 Canvas 2D 代码画；渐变/发光贴图/主题装饰全部缓存，运行期尽量零分配。
// ============================================================================
import { VIEW, WATER, PALETTE, CAM } from './config.js';
import { clamp, damp, lerp, mulberry32 } from './util.js';
import { createVFX } from './vfx.js';
import { LEVELS } from './levels.js';

const TAU = Math.PI * 2;
const W = VIEW.W;
const H = VIEW.H;

/* ==========================================================================
 * 基础工具：颜色 / 形状 / 发光贴图 / 确定性随机
 * ========================================================================== */

function parseHex(hex) {
  if (typeof hex !== 'string') return [255, 255, 255];
  let h = hex.replace('#', '');
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  const n = parseInt(h, 16);
  if (Number.isNaN(n)) return [255, 255, 255];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const RGBA_CACHE = new Map();
function rgba(hex, a) {
  const key = hex + '|' + (a * 100 | 0) / 100;
  let v = RGBA_CACHE.get(key);
  if (v) return v;
  const [r, g, b] = parseHex(hex);
  v = `rgba(${r},${g},${b},${a})`;
  RGBA_CACHE.set(key, v);
  return v;
}

const SHADE_CACHE = new Map();
function shade(hex, f) {
  const key = hex + '|' + (f * 100 | 0);
  let v = SHADE_CACHE.get(key);
  if (v) return v;
  const [r, g, b] = parseHex(hex);
  const c = (x) => (x * f > 255 ? 255 : x * f | 0);
  v = `rgb(${c(r)},${c(g)},${c(b)})`;
  SHADE_CACHE.set(key, v);
  return v;
}

const MIX_CACHE = new Map();
function mixc(a, b, t) {
  const key = a + '|' + b + '|' + (t * 20 | 0);
  let v = MIX_CACHE.get(key);
  if (v) return v;
  const A = parseHex(a), B = parseHex(b);
  v = `rgb(${A[0] + (B[0] - A[0]) * t | 0},${A[1] + (B[1] - A[1]) * t | 0},${A[2] + (B[2] - A[2]) * t | 0})`;
  MIX_CACHE.set(key, v);
  return v;
}

function hash(n) {
  let x = (n | 0) * 374761393 + 668265263;
  x = (x ^ (x >>> 13)) * 1274126177;
  return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
}
const hr = (i, k) => hash(i * 7919 + k * 104729 + 13);

/* 发光贴图：一次性画进离屏 canvas，之后 drawImage 复用（比每帧 shadowBlur/渐变便宜得多） */
const GLOW_CACHE = new Map();
function glowSprite(color) {
  let c = GLOW_CACHE.get(color);
  if (c) return c;
  c = document.createElement('canvas');
  const S = 160;
  c.width = S; c.height = S;
  const g = c.getContext('2d');
  const grd = g.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
  grd.addColorStop(0.0, rgba(color, 0.95));
  grd.addColorStop(0.22, rgba(color, 0.55));
  grd.addColorStop(0.52, rgba(color, 0.16));
  grd.addColorStop(1.0, rgba(color, 0));
  g.fillStyle = grd;
  g.fillRect(0, 0, S, S);
  GLOW_CACHE.set(color, c);
  return c;
}
function drawGlow(ctx, color, x, y, r, a) {
  if (a <= 0.004 || r <= 0.5) return;
  ctx.globalAlpha = a > 1 ? 1 : a;
  ctx.drawImage(glowSprite(color), x - r, y - r, r * 2, r * 2);
  ctx.globalAlpha = 1;
}

/* 缓存渐变（坐标按逻辑像素；Canvas 渐变会随 CTM 一起变换，所以局部坐标缓存安全） */
const GRAD = new Map();
function linGrad(ctx, key, x0, y0, x1, y1, stops) {
  let g = GRAD.get(key);
  if (!g) {
    g = ctx.createLinearGradient(x0, y0, x1, y1);
    for (const s of stops) g.addColorStop(s[0], s[1]);
    GRAD.set(key, g);
  }
  return g;
}
function radGrad(ctx, key, x0, y0, r0, x1, y1, r1, stops) {
  let g = GRAD.get(key);
  if (!g) {
    g = ctx.createRadialGradient(x0, y0, r0, x1, y1, r1);
    for (const s of stops) g.addColorStop(s[0], s[1]);
    GRAD.set(key, g);
  }
  return g;
}

function ell(ctx, x, y, rx, ry, rot = 0) {
  ctx.beginPath();
  ctx.ellipse(x, y, Math.max(0.1, rx), Math.max(0.1, ry), rot, 0, TAU);
}
function rr(ctx, x, y, w, h, r) {
  const rad = Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}
function poly(ctx, pts, close = true) {
  ctx.beginPath();
  for (let i = 0; i < pts.length; i += 2) {
    if (i === 0) ctx.moveTo(pts[0], pts[1]);
    else ctx.lineTo(pts[i], pts[i + 1]);
  }
  if (close) ctx.closePath();
}

/* 主题装饰生成：沿赛道撒点（只生成一次，不在每帧分配） */
function genItems(rng, length, spacing, kinds, smin, smax) {
  const out = [];
  for (let x = 420; x < length + 1200; x += spacing * (0.62 + rng() * 0.8)) {
    out.push({ x, kind: (rng() * kinds) | 0, s: smin + rng() * (smax - smin), v: rng(), flip: rng() < 0.5 });
  }
  return out;
}

/* ==========================================================================
 * 视差层工具
 * ========================================================================== */

function beginLayer(ctx, cam, k, z, sx, sy) {
  ctx.save();
  ctx.translate(W / 2 + sx, H / 2 + sy);
  ctx.scale(z, z);
  ctx.translate(-W / 2 - cam.x * k, -H / 2 - cam.y * k);
}

function drawTiles(ctx, cam, k, tileW, z, sx, sy, fn) {
  const scroll = cam.x * k;
  const first = Math.floor(scroll / tileW) - 2;
  const count = Math.ceil(W / tileW) + 5;
  beginLayer(ctx, cam, k, z, sx, sy);
  ctx.translate(-scroll, 0);
  for (let i = 0; i < count; i++) {
    const idx = first + i;
    ctx.save();
    ctx.translate(idx * tileW, 0);
    fn(ctx, idx, tileW);
    ctx.restore();
  }
  ctx.restore();
}

function drawItems(ctx, cam, k, z, sx, sy, items, baseY, pad, fn) {
  const scroll = cam.x * k;
  beginLayer(ctx, cam, k, z, sx, sy);
  ctx.translate(0, baseY);
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const sxpos = it.x - scroll;
    if (sxpos < -pad || sxpos > W + pad) continue;
    ctx.save();
    ctx.translate(it.x, 0);
    fn(ctx, it);
    ctx.restore();
  }
  ctx.restore();
}

/* ==========================================================================
 * 通用环境绘制（水面/河床/光柱/焦散/气泡）
 * ========================================================================== */

function drawWaterBand(ctx, theme, cam) {
  const key = 'water|' + theme.id;
  const g = linGrad(ctx, key, 0, theme.waterTop, 0, theme.waterBot, theme.waterStops);
  ctx.fillStyle = g;
  ctx.fillRect(cam.x - 300, theme.waterTop, W + 600, theme.waterBot - theme.waterTop);
  // 水面高光带
  const key2 = 'surface|' + theme.id;
  const g2 = linGrad(ctx, key2, 0, theme.waterTop - 40, 0, theme.waterTop + 90, [
    [0, rgba(theme.surfaceColor, 0)],
    [0.45, rgba(theme.surfaceColor, 0.16)],
    [1, rgba(theme.surfaceColor, 0)],
  ]);
  ctx.fillStyle = g2;
  ctx.fillRect(cam.x - 300, theme.waterTop - 40, W + 600, 130);
}

function drawSurfaceLine(ctx, theme, cam, t) {
  const y0 = theme.waterTop;
  ctx.strokeStyle = rgba(theme.surfaceColor, 0.35);
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  const x0 = cam.x - 60;
  for (let i = 0; i <= 34; i++) {
    const x = x0 + (W + 120) * (i / 34);
    const y = y0 + Math.sin(x * 0.0045 + t * 1.15) * 5 + Math.sin(x * 0.012 - t * 0.8) * 2.4;
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  }
  ctx.stroke();
  ctx.strokeStyle = rgba('#ffffff', 0.10);
  ctx.lineWidth = 1.2;
  ctx.stroke();
}

function drawCaustics(ctx, theme, cam, t, quality) {
  const n = quality === 'low' ? 3 : 6;
  const top = theme.waterTop + 40;
  const band = (theme.waterBot - theme.waterTop - 120) / n;
  ctx.lineWidth = quality === 'low' ? 8 : 12;
  for (let i = 0; i < n; i++) {
    ctx.strokeStyle = rgba(theme.accent, 0.045 + (i % 2) * 0.02);
    ctx.beginPath();
    const yBase = top + band * (i + 0.5);
    const x0 = cam.x - 80;
    for (let j = 0; j <= 16; j++) {
      const x = x0 + (W + 160) * (j / 16);
      const y = yBase + Math.sin(x * 0.006 + t * 0.55 + i * 1.7) * 16 + Math.sin(x * 0.015 - t * 0.4 + i) * 5;
      if (j === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
}

function drawRays(ctx, theme, cam, t, quality) {
  const n = quality === 'low' ? 2 : 4;
  const wy = theme.waterTop - cam.y;
  const bottom = theme.waterBot - cam.y + 40;
  if (bottom < 0) return;
  ctx.save();
  for (let i = 0; i < n; i++) {
    const seed = i * 3.7;
    const x = (W * (0.12 + i * 0.26) + Math.sin(t * 0.12 + seed) * 70 + cam.x * 0.02) % (W + 400) - 200;
    const w0 = 40 + hr(i, 5) * 60;
    const w1 = w0 * (2.2 + hr(i, 6));
    const a = 0.032 + hr(i, 7) * 0.03;
    ctx.globalAlpha = a;
    ctx.fillStyle = theme.rayColor;
    ctx.beginPath();
    ctx.moveTo(x, wy - 40);
    ctx.lineTo(x + w0, wy - 40);
    ctx.lineTo(x + w1 + 160, bottom);
    ctx.lineTo(x + 160, bottom);
    ctx.closePath();
    ctx.fill();
  }
  ctx.globalAlpha = 1;
  ctx.restore();
}

function drawBed(ctx, theme, cam, isCeiling, quality) {
  const y = (isCeiling ? theme.waterTop : theme.waterBot) - cam.y;
  if (isCeiling ? y <= 0 : y >= H) return;
  const dir = isCeiling ? -1 : 1;
  ctx.fillStyle = theme.bedColor;
  ctx.beginPath();
  ctx.moveTo(-20, isCeiling ? -20 : H + 20);
  const edgeY = isCeiling ? Math.max(-20, y) : Math.min(H + 20, y);
  ctx.lineTo(-20, edgeY);
  const seed = isCeiling ? 3.1 : 7.7;
  for (let x = -20; x <= W + 40; x += 56) {
    const wx = x + cam.x;
    let yy = edgeY + dir * (10 + Math.sin(wx * 0.004 + seed) * 15 + Math.sin(wx * 0.013 + seed * 2) * 6 + hr(Math.floor(wx / 56), 2) * 12);
    if (isCeiling) yy = Math.min(yy, y + 26); else yy = Math.max(yy, y - 26);
    ctx.lineTo(x, yy);
  }
  ctx.lineTo(W + 40, isCeiling ? -20 : H + 20);
  ctx.closePath();
  ctx.fill();
  // 河床/洞顶的高光边
  ctx.strokeStyle = rgba(theme.accent, 0.12);
  ctx.lineWidth = 2;
  ctx.beginPath();
  for (let x = -20; x <= W + 40; x += 56) {
    const wx = x + cam.x;
    let yy = edgeY + dir * (10 + Math.sin(wx * 0.004 + seed) * 15 + Math.sin(wx * 0.013 + seed * 2) * 6 + hr(Math.floor(wx / 56), 2) * 12);
    if (isCeiling) yy = Math.min(yy, y + 26); else yy = Math.max(yy, y - 26);
    if (x === -20) ctx.moveTo(x, yy); else ctx.lineTo(x, yy);
  }
  ctx.stroke();
}

/* ==========================================================================
 * 主题一：sewer 臭水大坝
 * ========================================================================== */

function buildSewer(level, ctx) {
  const waterTop = level?.water?.top ?? WATER.top;
  const waterBot = level?.water?.bottom ?? WATER.bottom;
  const length = level?.length ?? 26000;
  const rng = mulberry32((level?.seed ?? 1234) ^ 0x51ab);
  const T = {
    id: 'sewer',
    accent: '#b7ff6a',
    accent2: '#d8ff8a',
    surfaceColor: '#c8e87a',
    rayColor: '#c8ff8a',
    bedColor: '#070f08',
    gradeColor: '#2a3a10',
    waterTop, waterBot,
    waterStops: [
      [0, 'rgba(74,96,40,0.50)'],
      [0.22, 'rgba(44,62,24,0.60)'],
      [0.7, 'rgba(20,30,14,0.74)'],
      [1, 'rgba(5,9,5,0.90)'],
    ],
    landmarks: genItems(rng, length, 2150, 4, 0.9, 1.2),
    near: genItems(rng, length, 600, 4, 0.8, 1.2),
    fg: genItems(rng, length, 860, 3, 0.9, 1.3),
  };

  T.drawSky = (ctx2, cam, t) => {
    const g = linGrad(ctx2, 'bg|sewer', 0, 0, 0, H, [
      [0, '#02050a'], [0.16, '#071509'], [0.46, '#0f240f'],
      [0.72, '#0a1a0c'], [1, '#040805'],
    ]);
    ctx2.fillStyle = g;
    ctx2.fillRect(0, 0, W, H);
    drawGlow(ctx2, '#9ac04a', W * 0.46, H * 0.52, 820, 0.09);
    drawGlow(ctx2, '#c8ff6a', W * 0.78, H * 0.2, 420, 0.055);
    drawGlow(ctx2, '#6a8a2a', W * 0.12, H * 0.9, 520, 0.08);
  };

  T.farTile = (ctx2, i) => {
    const r1 = hr(i, 1), r2 = hr(i, 2), r3 = hr(i, 3);
    const TILE = 1500;
    const wallY = 240 + r1 * 100;
    ctx2.fillStyle = '#06110a';
    ctx2.fillRect(0, wallY, TILE, 900);
    // 闸墩轮廓
    for (let k = 0; k < 5; k++) {
      const x = k * 300 + hr(i, k + 3) * 90;
      const hgt = 130 + hr(i, k + 9) * 120;
      ctx2.fillRect(x, wallY - hgt, 120 + hr(i, k + 4) * 70, hgt + 10);
    }
    // 远处拱洞（隧道口）
    ctx2.fillStyle = '#020705';
    for (let k = 0; k < 3; k++) {
      const x = 170 + k * 450 + hr(i, k + 21) * 100;
      const yy = wallY + 190;
      ctx2.beginPath();
      ctx2.arc(x, yy, 105, Math.PI, 0);
      ctx2.lineTo(x + 105, yy + 380);
      ctx2.lineTo(x - 105, yy + 380);
      ctx2.closePath();
      ctx2.fill();
    }
    // 塔吊
    ctx2.strokeStyle = 'rgba(8,22,12,.85)';
    ctx2.lineWidth = 7;
    ctx2.beginPath();
    const cx = 300 + r2 * 900;
    ctx2.moveTo(cx, wallY - 60);
    ctx2.lineTo(cx + 40, wallY - 330);
    ctx2.lineTo(cx - 240, wallY - 300);
    ctx2.moveTo(cx + 40, wallY - 330);
    ctx2.lineTo(cx + 300, wallY - 320);
    ctx2.stroke();
    // 零星的绿窗/灯
    for (let k = 0; k < 8; k++) {
      const x = hr(i, k + 40) * TILE;
      const y = wallY + 120 + hr(i, k + 60) * 200;
      ctx2.fillStyle = `rgba(160,220,90,${0.05 + hr(i, k + 80) * 0.08})`;
      ctx2.fillRect(x, y, 16 + hr(i, k) * 26, 8);
    }
    // 远雾
    ctx2.fillStyle = 'rgba(40,64,24,.24)';
    ctx2.fillRect(0, wallY + 280, TILE, 620);
  };

  T.midTile = (ctx2, i) => {
    const TILE = 1100;
    ctx2.fillStyle = '#0a1a0f';
    // 厂房立柱
    for (let k = 0; k < 3; k++) {
      const x = k * 380 + hr(i, k + 2) * 120;
      ctx2.fillRect(x, 150, 46 + hr(i, k + 4) * 34, 760);
      ctx2.fillStyle = '#0d2413';
      ctx2.fillRect(x + 8, 150, 12, 760);
      ctx2.fillStyle = '#0a1a0f';
    }
    // 横梁 + 粗管
    const beamY = 190 + hr(i, 9) * 90;
    ctx2.fillStyle = '#0b1f10';
    ctx2.fillRect(0, beamY, TILE, 34);
    ctx2.fillRect(0, beamY + 300, TILE, 22);
    ctx2.strokeStyle = '#12301a';
    ctx2.lineWidth = 30;
    ctx2.beginPath();
    ctx2.moveTo(0, beamY + 120);
    ctx2.lineTo(TILE, beamY + 140 + hr(i, 7) * 60);
    ctx2.stroke();
    ctx2.strokeStyle = '#0a1a0e';
    ctx2.lineWidth = 40;
    ctx2.beginPath();
    ctx2.moveTo(0, beamY + 420);
    ctx2.lineTo(TILE, beamY + 400);
    ctx2.stroke();
    // 管箍
    for (let k = 0; k < 6; k++) {
      const x = hr(i, k + 30) * TILE;
      const y = beamY + 120 + (x / TILE) * 20;
      ctx2.strokeStyle = '#16381d';
      ctx2.lineWidth = 6;
      ell(ctx2, x, y, 22, 30);
      ctx2.stroke();
    }
    // 吊链
    for (let k = 0; k < 3; k++) {
      const x = 120 + hr(i, k + 50) * (TILE - 240);
      const len = 120 + hr(i, k + 52) * 260;
      ctx2.strokeStyle = 'rgba(16,32,18,.9)';
      ctx2.lineWidth = 3;
      ctx2.beginPath();
      ctx2.moveTo(x, beamY + 30);
      ctx2.lineTo(x, beamY + 30 + len);
      ctx2.stroke();
      for (let c = 0; c < len; c += 16) {
        ctx2.strokeStyle = 'rgba(20,40,22,.8)';
        ctx2.beginPath();
        ctx2.arc(x, beamY + 36 + c, 4, 0, TAU);
        ctx2.stroke();
      }
    }
    // 警示牌
    const sx = 180 + hr(i, 70) * 700;
    ctx2.fillStyle = '#1a2410';
    ctx2.fillRect(sx, beamY + 220, 74, 46);
    ctx2.fillStyle = 'rgba(216,255,120,.5)';
    ctx2.fillRect(sx + 5, beamY + 225, 64, 36);
    ctx2.fillStyle = '#17200c';
    ctx2.fillRect(sx + 10, beamY + 230, 54, 8);
    ctx2.fillRect(sx + 10, beamY + 244, 34, 6);
    // 射灯
    const lx = 90 + hr(i, 88) * (TILE - 180);
    const ly = beamY + 20;
    drawGlow(ctx2, '#d8ff8a', lx, ly, 90, 0.22);
    ctx2.fillStyle = '#d8ef9a';
    ell(ctx2, lx, ly, 9, 7);
    ctx2.fill();
  };

  T.drawLandmark = (ctx2, lm, t) => {
    const s = lm.s;
    ctx2.save();
    ctx2.scale(s, s);
    switch (lm.kind) {
      case 0: { // 大坝闸门
        const g = linGrad(ctx2, 'gate|sewer', -260, -320, 260, 760, [
          [0, '#13291a'], [0.5, '#0b1c10'], [1, '#061009'],
        ]);
        ctx2.fillStyle = g;
        ctx2.fillRect(-250, -330, 110, 1080);
        ctx2.fillRect(140, -330, 110, 1080);
        ctx2.fillRect(-250, -330, 500, 72);
        // 闸门金属面板
        const gg = linGrad(ctx2, 'gateMetal|sewer', -140, 0, 140, 0, [
          [0, '#243a20'], [0.4, '#3d5a2c'], [0.6, '#2c4422'], [1, '#16240f'],
        ]);
        ctx2.fillStyle = gg;
        ctx2.fillRect(-140, -240, 280, 620);
        for (let i = 0; i < 7; i++) {
          ctx2.fillStyle = i % 2 ? 'rgba(10,22,10,.55)' : 'rgba(70,100,46,.16)';
          ctx2.fillRect(-140, -240 + i * 88, 280, 10);
        }
        // 铆钉
        ctx2.fillStyle = 'rgba(130,160,90,.3)';
        for (let i = 0; i < 8; i++) {
          ell(ctx2, -125 + (i % 2) * 250, -220 + ((i / 2) | 0) * 170, 5, 5);
          ctx2.fill();
        }
        // 危险条纹
        ctx2.save();
        ctx2.beginPath();
        ctx2.rect(-140, 250, 280, 46);
        ctx2.clip();
        ctx2.fillStyle = '#151a08';
        ctx2.fillRect(-140, 250, 280, 46);
        ctx2.fillStyle = 'rgba(220,200,60,.55)';
        for (let x = -180; x < 160; x += 40) {
          ctx2.beginPath();
          ctx2.moveTo(x, 296);
          ctx2.lineTo(x + 16, 296);
          ctx2.lineTo(x + 42, 250);
          ctx2.lineTo(x + 26, 250);
          ctx2.closePath();
          ctx2.fill();
        }
        ctx2.restore();
        // 流出的绿泥
        const flow = Math.sin(t * 1.4) * 12;
        const g3 = linGrad(ctx2, 'sludge|sewer', 0, 290, 0, 760, [
          [0, 'rgba(120,150,50,.85)'], [0.6, 'rgba(80,110,34,.7)'], [1, 'rgba(40,60,18,0)'],
        ]);
        ctx2.fillStyle = g3;
        ctx2.beginPath();
        ctx2.moveTo(-120, 290);
        for (let i = 0; i <= 8; i++) {
          const x = -120 + i * 30;
          ctx2.lineTo(x, 300 + Math.sin(t * 2 + i * 0.8) * 8);
        }
        for (let i = 8; i >= 0; i--) {
          const x = -120 + i * 30;
          ctx2.lineTo(x + Math.sin(t * 1.6 + i) * 10, 620 - Math.abs(4 - i) * 22);
        }
        ctx2.closePath();
        ctx2.fill();
        drawGlow(ctx2, '#b7ff6a', 0, 300, 220, 0.13);
        // 指示灯
        drawGlow(ctx2, '#ff5a4d', -60, -270, 40, 0.5 + Math.sin(t * 4) * 0.2);
        drawGlow(ctx2, '#b7ff6a', 80, -270, 40, 0.35);
        break;
      }
      case 1: { // 巨型管道
        ctx2.save();
        ctx2.rotate(-0.12);
        const pg = linGrad(ctx2, 'pipeBody|sewer', 0, -120, 0, 120, [
          [0, '#415a2a'], [0.35, '#2a3f1c'], [0.72, '#182a10'], [1, '#0c1709'],
        ]);
        ctx2.fillStyle = pg;
        ctx2.fillRect(-80, -120, 620, 240);
        ctx2.fillStyle = '#16240f';
        ell(ctx2, -80, 0, 74, 122);
        ctx2.fill();
        ctx2.strokeStyle = '#3d5a2c';
        ctx2.lineWidth = 16;
        ell(ctx2, -80, 0, 74, 122);
        ctx2.stroke();
        ctx2.strokeStyle = '#0a1408';
        ctx2.lineWidth = 8;
        ell(ctx2, -80, 0, 54, 92);
        ctx2.stroke();
        // 螺栓
        ctx2.fillStyle = '#6a8a4a';
        for (let i = 0; i < 10; i++) {
          const a = (i / 10) * TAU;
          ell(ctx2, -80 + Math.cos(a) * 84, Math.sin(a) * 108, 5, 5);
          ctx2.fill();
        }
        // 滴落的污物
        ctx2.strokeStyle = 'rgba(140,180,60,.55)';
        ctx2.lineWidth = 7;
        ctx2.beginPath();
        ctx2.moveTo(-120, 92);
        ctx2.quadraticCurveTo(-140 + Math.sin(t * 1.3) * 10, 220, -150, 380);
        ctx2.stroke();
        drawGlow(ctx2, '#b7ff6a', -130, 60, 150, 0.16);
        // 阀门轮
        ctx2.strokeStyle = '#5f7a40';
        ctx2.lineWidth = 8;
        ell(ctx2, 420, -40, 46, 46);
        ctx2.stroke();
        for (let i = 0; i < 3; i++) {
          const a = i * Math.PI / 3;
          ctx2.beginPath();
          ctx2.moveTo(420 - Math.cos(a) * 46, -40 - Math.sin(a) * 46);
          ctx2.lineTo(420 + Math.cos(a) * 46, -40 + Math.sin(a) * 46);
          ctx2.stroke();
        }
        ctx2.restore();
        break;
      }
      case 2: { // 阀门塔
        ctx2.fillStyle = '#0b1c10';
        ctx2.fillRect(-120, -160, 240, 820);
        ctx2.fillStyle = '#13291a';
        ctx2.fillRect(-100, -140, 42, 780);
        ctx2.fillRect(58, -140, 34, 780);
        for (let i = 0; i < 4; i++) {
          const y = -80 + i * 190;
          ctx2.fillStyle = '#0e2212';
          ctx2.fillRect(-140, y, 280, 26);
          ctx2.strokeStyle = '#3d5a2c';
          ctx2.lineWidth = 6;
          ell(ctx2, i % 2 ? -70 : 70, y + 60, 30, 30);
          ctx2.stroke();
          ctx2.beginPath();
          ctx2.moveTo(i % 2 ? -100 : 40, y + 60);
          ctx2.lineTo(i % 2 ? -40 : 100, y + 60);
          ctx2.stroke();
        }
        drawGlow(ctx2, '#ffb066', 0, -180, 90, 0.25 + Math.sin(t * 2.4) * 0.08);
        ctx2.fillStyle = '#ffcf8a';
        ell(ctx2, 0, -180, 10, 8);
        ctx2.fill();
        break;
      }
      default: { // 隧道口
        const g = linGrad(ctx2, 'tunnel|sewer', 0, -260, 0, 300, [
          [0, '#0a1a0f'], [0.5, '#061009'], [1, '#020604'],
        ]);
        ctx2.fillStyle = g;
        ctx2.beginPath();
        ctx2.arc(0, -20, 200, Math.PI, 0);
        ctx2.rect(-200, -20, 400, 700);
        ctx2.fill();
        ctx2.strokeStyle = '#1d3a1f';
        ctx2.lineWidth = 26;
        ctx2.beginPath();
        ctx2.arc(0, -20, 200, Math.PI, 0);
        ctx2.stroke();
        // 栅栏
        ctx2.strokeStyle = '#243c22';
        ctx2.lineWidth = 9;
        for (let i = -4; i <= 4; i++) {
          ctx2.beginPath();
          ctx2.moveTo(i * 42, -200);
          ctx2.lineTo(i * 42, 560);
          ctx2.stroke();
        }
        ctx2.strokeStyle = 'rgba(70,100,50,.5)';
        ctx2.lineWidth = 5;
        ctx2.beginPath();
        ctx2.moveTo(-190, 40);
        ctx2.lineTo(190, 46);
        ctx2.stroke();
        drawGlow(ctx2, '#b7ff6a', 0, 460, 200, 0.1);
        break;
      }
    }
    ctx2.restore();
  };

  T.drawNear = (ctx2, it, t) => {
    const s = it.s;
    ctx2.save();
    ctx2.scale(s, s);
    switch (it.kind) {
      case 0: { // 吊链
        const len = 200 + it.v * 420;
        ctx2.strokeStyle = 'rgba(14,28,16,.85)';
        ctx2.lineWidth = 4;
        ctx2.beginPath();
        ctx2.moveTo(Math.sin(t * 1.1 + it.v * 9) * 12, -420);
        ctx2.quadraticCurveTo(Math.sin(t * 1.1 + it.v * 9) * 26, -420 + len * 0.5, 0, -420 + len);
        ctx2.stroke();
        for (let y = -420; y < -420 + len; y += 15) {
          ctx2.strokeStyle = 'rgba(22,40,22,.7)';
          ctx2.beginPath();
          ctx2.arc(0, y, 5, 0, TAU);
          ctx2.stroke();
        }
        break;
      }
      case 1: { // 钢筋
        ctx2.strokeStyle = '#3a2e1c';
        ctx2.lineWidth = 5;
        for (let i = 0; i < 4; i++) {
          ctx2.beginPath();
          ctx2.moveTo(-30 + i * 18, 480);
          ctx2.lineTo(-12 + i * 26 + Math.sin(t + i) * 6, 300 - i * 30);
          ctx2.stroke();
        }
        break;
      }
      case 2: { // 挂灯
        const flick = 0.35 + Math.sin(t * 3.1 + it.v * 12) * 0.1;
        ctx2.strokeStyle = 'rgba(20,40,22,.8)';
        ctx2.lineWidth = 3;
        ctx2.beginPath();
        ctx2.moveTo(0, -430);
        ctx2.lineTo(0, -330);
        ctx2.stroke();
        drawGlow(ctx2, '#d8ff8a', 0, -320, 150, flick);
        ctx2.fillStyle = '#eaffb0';
        ell(ctx2, 0, -318, 12, 9);
        ctx2.fill();
        ctx2.fillStyle = '#22380f';
        ell(ctx2, 0, -330, 22, 8);
        ctx2.fill();
        break;
      }
      default: { // 漂浮油桶
        const rot = Math.sin(t * 0.8 + it.v * 6) * 0.25;
        ctx2.save();
        ctx2.rotate(rot);
        ctx2.fillStyle = '#2a3a1c';
        rr(ctx2, -46, -30, 92, 60, 8);
        ctx2.fill();
        ctx2.fillStyle = '#3f5528';
        ctx2.fillRect(-46, -14, 92, 8);
        ctx2.fillRect(-46, 10, 92, 8);
        ctx2.fillStyle = '#1a2610';
        ell(ctx2, -46, 0, 8, 30);
        ctx2.fill();
        ctx2.strokeStyle = 'rgba(150,180,90,.25)';
        ctx2.lineWidth = 2;
        ctx2.strokeRect(-46, -30, 92, 60);
        ctx2.restore();
        break;
      }
    }
    ctx2.restore();
  };

  T.drawFg = (ctx2, it, t) => {
    const s = it.s;
    ctx2.save();
    ctx2.scale(s, s);
    if (it.kind === 0) { // 顶部粗管剪影
      ctx2.fillStyle = 'rgba(3,8,4,.92)';
      if (!it.flip) {
        rr(ctx2, -180, -520, 420, 130, 30);
        ctx2.fill();
      } else {
        ctx2.beginPath();
        ctx2.moveTo(-200, -540);
        ctx2.lineTo(220, -470);
        ctx2.lineTo(220, -380);
        ctx2.lineTo(-200, -430);
        ctx2.closePath();
        ctx2.fill();
      }
    } else if (it.kind === 1) { // 底部淤泥堆
      ctx2.fillStyle = 'rgba(4,10,5,.94)';
      ctx2.beginPath();
      ctx2.moveTo(-260, 750);
      ctx2.quadraticCurveTo(-120, 620 + Math.sin(t + it.v * 5) * 10, 40, 690);
      ctx2.quadraticCurveTo(180, 740, 300, 640);
      ctx2.lineTo(300, 820);
      ctx2.lineTo(-260, 820);
      ctx2.closePath();
      ctx2.fill();
    } else { // 底部钢筋/杂物
      ctx2.strokeStyle = 'rgba(4,10,5,.95)';
      ctx2.lineWidth = 9;
      for (let i = 0; i < 3; i++) {
        ctx2.beginPath();
        ctx2.moveTo(-140 + i * 90, 800);
        ctx2.lineTo(-90 + i * 100, 640 - i * 40);
        ctx2.stroke();
      }
    }
    ctx2.restore();
  };

  return T;
}

/* ==========================================================================
 * 主题二：reef 暗流生鲜市场
 * ========================================================================== */

function buildReef(level, ctx) {
  const waterTop = level?.water?.top ?? WATER.top;
  const waterBot = level?.water?.bottom ?? WATER.bottom;
  const length = level?.length ?? 32000;
  const rng = mulberry32((level?.seed ?? 77123) ^ 0x7eef);
  const T = {
    id: 'reef',
    accent: '#ff7ac8',
    accent2: '#6ff3ff',
    surfaceColor: '#8fe8ff',
    rayColor: '#8fe8ff',
    bedColor: '#04101c',
    gradeColor: '#0a2a3a',
    waterTop, waterBot,
    waterStops: [
      [0, 'rgba(46,132,150,0.40)'],
      [0.28, 'rgba(24,82,108,0.55)'],
      [0.72, 'rgba(8,34,54,0.76)'],
      [1, 'rgba(2,8,18,0.92)'],
    ],
    landmarks: genItems(rng, length, 1750, 3, 0.9, 1.25),
    near: genItems(rng, length, 520, 4, 0.8, 1.25),
    fg: genItems(rng, length, 760, 3, 0.9, 1.3),
  };

  T.drawSky = (ctx2, cam, t) => {
    const g = linGrad(ctx2, 'bg|reef', 0, 0, 0, H, [
      [0, '#020916'], [0.2, '#04182b'], [0.5, '#062338'],
      [0.76, '#031020'], [1, '#01060d'],
    ]);
    ctx2.fillStyle = g;
    ctx2.fillRect(0, 0, W, H);
    drawGlow(ctx2, '#2a9ac0', W * 0.5, H * 0.3, 900, 0.1);
    drawGlow(ctx2, '#ff7ac8', W * 0.8, H * 0.36, 500, 0.06);
    drawGlow(ctx2, '#6ff3ff', W * 0.16, H * 0.7, 460, 0.05);
  };

  T.farTile = (ctx2, i) => {
    const TILE = 1500;
    // 远处珊瑚塔剪影
    const r1 = hr(i, 1);
    ctx2.fillStyle = '#04121c';
    ctx2.beginPath();
    ctx2.moveTo(0, 760);
    const n = 5;
    for (let k = 0; k <= n; k++) {
      const x = (k / n) * TILE;
      const hgt = 180 + hr(i, k + 2) * 420;
      ctx2.lineTo(x - 60, 760 - hgt * 0.55);
      ctx2.lineTo(x - 16, 760 - hgt);
      ctx2.lineTo(x + 24, 760 - hgt * 0.72);
      ctx2.lineTo(x + 70, 760 - hgt * 0.42);
      ctx2.lineTo(x + 120, 760);
    }
    ctx2.lineTo(TILE, 900);
    ctx2.lineTo(0, 900);
    ctx2.closePath();
    ctx2.fill();
    // 远处市场塔楼
    for (let k = 0; k < 4; k++) {
      const x = 120 + hr(i, k + 12) * (TILE - 240);
      const hgt = 240 + hr(i, k + 13) * 260;
      ctx2.fillStyle = '#051522';
      ctx2.fillRect(x, 700 - hgt, 90 + hr(i, k + 14) * 60, hgt);
      ctx2.fillStyle = 'rgba(255,122,200,.22)';
      ctx2.fillRect(x + 14, 740 - hgt, 26, 7);
      ctx2.fillStyle = 'rgba(111,243,255,.18)';
      ctx2.fillRect(x + 14, 762 - hgt, 40, 6);
    }
    // 远光柱
    ctx2.globalAlpha = 0.06;
    ctx2.fillStyle = '#8fe8ff';
    ctx2.beginPath();
    ctx2.moveTo(400 + r1 * 400, -100);
    ctx2.lineTo(560 + r1 * 400, -100);
    ctx2.lineTo(820 + r1 * 400, 800);
    ctx2.lineTo(600 + r1 * 400, 800);
    ctx2.closePath();
    ctx2.fill();
    ctx2.globalAlpha = 1;
    ctx2.fillStyle = 'rgba(8,40,56,.30)';
    ctx2.fillRect(0, 360, TILE, 540);
  };

  T.midTile = (ctx2, i) => {
    const TILE = 1200;
    // 市场棚架
    ctx2.fillStyle = '#061724';
    for (let k = 0; k < 3; k++) {
      const x = k * 430 + hr(i, k + 2) * 100;
      ctx2.fillRect(x, 100, 20, 760);
      ctx2.fillRect(x + 150, 100, 20, 760);
    }
    // 顶棚
    const y = 160 + hr(i, 5) * 100;
    ctx2.fillStyle = '#081e2c';
    ctx2.beginPath();
    ctx2.moveTo(0, y);
    ctx2.lineTo(TILE, y - 40);
    ctx2.lineTo(TILE, y + 60);
    ctx2.lineTo(0, y + 100);
    ctx2.closePath();
    ctx2.fill();
    // 棚布条纹
    ctx2.globalAlpha = 0.25;
    for (let k = 0; k < 8; k++) {
      ctx2.fillStyle = k % 2 ? '#ff7ac8' : '#0b2a3a';
      ctx2.beginPath();
      ctx2.moveTo(k * 150, y + (k / 8) * 100);
      ctx2.lineTo((k + 1) * 150, y + ((k + 1) / 8) * 100 - 5);
      ctx2.lineTo((k + 1) * 150, y + ((k + 1) / 8) * 100 + 45);
      ctx2.lineTo(k * 150, y + (k / 8) * 100 + 50);
      ctx2.closePath();
      ctx2.fill();
    }
    ctx2.globalAlpha = 1;
    // 挂灯串
    for (let s = 0; s < 2; s++) {
      const bx = 60 + hr(i, s + 20) * (TILE - 200);
      const by = y + 90 + s * 120;
      ctx2.strokeStyle = 'rgba(10,30,40,.9)';
      ctx2.lineWidth = 2.4;
      ctx2.beginPath();
      ctx2.moveTo(bx, by);
      ctx2.quadraticCurveTo(bx + 160, by + 90, bx + 320, by + 10);
      ctx2.stroke();
      for (let b = 0; b < 5; b++) {
        const px = bx + (b / 4) * 320;
        const t2 = b / 4;
        const py = by + Math.sin(t2 * Math.PI) * 44 + 6;
        const tw = 0.6 + 0.4 * Math.sin(i * 2 + b + 1);
        drawGlow(ctx2, b % 2 ? '#ffd76a' : '#ff7ac8', px, py, 42, 0.32 * tw);
        ctx2.fillStyle = b % 2 ? '#ffe6a8' : '#ffb0dc';
        ell(ctx2, px, py, 5, 6);
        ctx2.fill();
      }
    }
    // 悬挂的鱼干剪影
    for (let k = 0; k < 4; k++) {
      const x = 90 + hr(i, k + 40) * (TILE - 180);
      const yy = y + 150 + hr(i, k + 41) * 160;
      ctx2.strokeStyle = 'rgba(12,34,44,.9)';
      ctx2.lineWidth = 2;
      ctx2.beginPath();
      ctx2.moveTo(x, y + 60);
      ctx2.lineTo(x, yy);
      ctx2.stroke();
      ctx2.fillStyle = '#0a2230';
      ell(ctx2, x, yy + 14, 8, 22);
      ctx2.fill();
      ctx2.beginPath();
      ctx2.moveTo(x, yy + 34);
      ctx2.lineTo(x - 10, yy + 46);
      ctx2.lineTo(x + 10, yy + 46);
      ctx2.closePath();
      ctx2.fill();
    }
  };

  T.drawLandmark = (ctx2, lm, t) => {
    const s = lm.s;
    ctx2.save();
    ctx2.scale(s, s);
    switch (lm.kind) {
      case 0: { // 霓虹招牌
        const signW = 270 + lm.v * 80;
        const signH = 150 + lm.v * 40;
        const col = lm.v < 0.5 ? '#ff7ac8' : '#6ff3ff';
        const col2 = lm.v < 0.5 ? '#6ff3ff' : '#ffd76a';
        // 吊链
        ctx2.strokeStyle = 'rgba(18,48,60,.9)';
        ctx2.lineWidth = 4;
        ctx2.beginPath();
        ctx2.moveTo(-signW * 0.3, -500);
        ctx2.lineTo(-signW * 0.3, -190);
        ctx2.moveTo(signW * 0.3, -500);
        ctx2.lineTo(signW * 0.3, -190);
        ctx2.stroke();
        ctx2.save();
        ctx2.translate(0, -190 + Math.sin(t * 0.7 + lm.v * 8) * 4);
        ctx2.rotate(Math.sin(t * 0.5 + lm.v * 5) * 0.018);
        drawGlow(ctx2, col, 0, 0, signW * 1.05, 0.16);
        // 招牌底
        ctx2.fillStyle = '#06121e';
        rr(ctx2, -signW / 2, -signH / 2, signW, signH, 10);
        ctx2.fill();
        ctx2.strokeStyle = '#123244';
        ctx2.lineWidth = 6;
        ctx2.stroke();
        // 霓虹边框（外晕 + 亮芯）
        ctx2.strokeStyle = rgba(col, 0.25);
        ctx2.lineWidth = 12;
        rr(ctx2, -signW / 2 + 10, -signH / 2 + 10, signW - 20, signH - 20, 8);
        ctx2.stroke();
        ctx2.strokeStyle = col;
        ctx2.lineWidth = 3;
        ctx2.stroke();
        // 霓虹字
        const chars = lm.v < 0.5 ? ['生', '猛'] : ['特', '价'];
        ctx2.font = `900 ${Math.round(signH * 0.42)}px "Songti SC","STSong","SimSun",serif`;
        ctx2.textAlign = 'center';
        ctx2.textBaseline = 'middle';
        for (let c = 0; c < 2; c++) {
          const cx = -signW * 0.22 + c * signW * 0.44;
          const flick = c === 1 && Math.sin(t * 7 + lm.v * 30) > 0.93 ? 0.35 : 1;
          ctx2.globalAlpha = flick;
          ctx2.strokeStyle = rgba(col, 0.3);
          ctx2.lineWidth = 10;
          ctx2.strokeText(chars[c], cx, 4);
          ctx2.strokeStyle = col;
          ctx2.lineWidth = 3;
          ctx2.strokeText(chars[c], cx, 4);
          ctx2.fillStyle = rgba('#ffffff', 0.85);
          ctx2.font = `900 ${Math.round(signH * 0.42)}px "Songti SC","STSong","SimSun",serif`;
          ctx2.fillText(chars[c], cx, 2);
          ctx2.globalAlpha = 1;
        }
        // 箭头
        ctx2.strokeStyle = col2;
        ctx2.lineWidth = 4;
        ctx2.beginPath();
        ctx2.moveTo(-signW * 0.36, signH * 0.34);
        ctx2.lineTo(signW * 0.36, signH * 0.34);
        ctx2.moveTo(signW * 0.36, signH * 0.34);
        ctx2.lineTo(signW * 0.24, signH * 0.28);
        ctx2.moveTo(signW * 0.36, signH * 0.34);
        ctx2.lineTo(signW * 0.24, signH * 0.4);
        ctx2.stroke();
        drawGlow(ctx2, col2, 0, signH * 0.34, 120, 0.1);
        ctx2.restore();
        break;
      }
      case 1: { // 摊位
        // 支架
        ctx2.fillStyle = '#081c28';
        ctx2.fillRect(-250, 260, 14, 420);
        ctx2.fillRect(236, 260, 14, 420);
        // 遮阳棚（条纹）
        const aw = 560, ah = 130;
        for (let k = 0; k < 8; k++) {
          ctx2.fillStyle = k % 2 ? '#123a48' : '#7a1e44';
          ctx2.beginPath();
          ctx2.moveTo(-aw / 2 + (k / 8) * aw, -60);
          ctx2.lineTo(-aw / 2 + ((k + 1) / 8) * aw, -60);
          ctx2.lineTo(-aw / 2 + ((k + 1) / 8) * aw + 18, -60 + ah);
          ctx2.lineTo(-aw / 2 + (k / 8) * aw + 18, -60 + ah);
          ctx2.closePath();
          ctx2.fill();
        }
        ctx2.fillStyle = '#0a2230';
        ctx2.fillRect(-280, 262, 560, 30);
        // 台面
        ctx2.fillStyle = '#0d2a38';
        rr(ctx2, -260, 292, 520, 46, 6);
        ctx2.fill();
        // 台面上的鱼
        for (let k = 0; k < 4; k++) {
          const x = -190 + k * 120;
          ctx2.fillStyle = k % 2 ? '#9fb7a8' : '#c7d3d9';
          ell(ctx2, x, 316, 40, 13, -0.15);
          ctx2.fill();
          ctx2.beginPath();
          ctx2.moveTo(x + 36, 314);
          ctx2.lineTo(x + 54, 302);
          ctx2.lineTo(x + 54, 328);
          ctx2.closePath();
          ctx2.fill();
          ctx2.fillStyle = '#22343a';
          ell(ctx2, x - 26, 312, 3, 3);
          ctx2.fill();
        }
        // 冰光
        drawGlow(ctx2, '#9fe8ff', 0, 300, 260, 0.12);
        // 灯泡
        for (let k = -1; k <= 1; k++) {
          const px = k * 170;
          ctx2.strokeStyle = 'rgba(16,44,56,.9)';
          ctx2.lineWidth = 2;
          ctx2.beginPath();
          ctx2.moveTo(px, -60 + ah);
          ctx2.lineTo(px, 120);
          ctx2.stroke();
          drawGlow(ctx2, '#ffd76a', px, 128, 60, 0.3 + Math.sin(t * 2 + k) * 0.06);
          ctx2.fillStyle = '#ffe6a8';
          ell(ctx2, px, 128, 7, 9);
          ctx2.fill();
        }
        break;
      }
      default: { // 巨型灯笼群
        const yy = -240;
        for (let k = 0; k < 3; k++) {
          const px = -150 + k * 150;
          const swing = Math.sin(t * 0.9 + k * 1.4) * 0.08;
          ctx2.save();
          ctx2.translate(px, yy + k * 26);
          ctx2.rotate(swing);
          ctx2.strokeStyle = 'rgba(16,44,56,.9)';
          ctx2.lineWidth = 3;
          ctx2.beginPath();
          ctx2.moveTo(0, -220);
          ctx2.lineTo(0, -54);
          ctx2.stroke();
          drawGlow(ctx2, '#ff5a6a', 0, 0, 170, 0.3);
          const lg = linGrad(ctx2, 'lantern|reef', 0, -54, 0, 54, [
            [0, '#ff8b6a'], [0.5, '#e83a4a'], [1, '#8a1a2a'],
          ]);
          ctx2.fillStyle = lg;
          ell(ctx2, 0, 0, 46, 56);
          ctx2.fill();
          ctx2.strokeStyle = 'rgba(255,200,120,.55)';
          ctx2.lineWidth = 2;
          for (let i = -2; i <= 2; i++) {
            ctx2.beginPath();
            ctx2.ellipse(0, i * 15, 46 * Math.sqrt(1 - (i / 4) ** 2), 5, 0, 0, TAU);
            ctx2.stroke();
          }
          ctx2.fillStyle = '#c9962f';
          ctx2.fillRect(-14, -60, 28, 8);
          ctx2.fillRect(-14, 52, 28, 8);
          // 流苏
          ctx2.strokeStyle = '#ffb066';
          ctx2.lineWidth = 2;
          for (let i = -2; i <= 2; i++) {
            ctx2.beginPath();
            ctx2.moveTo(i * 6, 58);
            ctx2.lineTo(i * 8, 84);
            ctx2.stroke();
          }
          ctx2.restore();
        }
        break;
      }
    }
    ctx2.restore();
  };

  T.drawNear = (ctx2, it, t) => {
    const s = it.s;
    ctx2.save();
    ctx2.scale(s, s);
    switch (it.kind) {
      case 0: { // 珊瑚扇
        const col = it.v < 0.5 ? '#c2477e' : '#3f8fa0';
        ctx2.strokeStyle = rgba(col, 0.85);
        ctx2.lineWidth = 7;
        const sway = Math.sin(t * 1.2 + it.v * 9) * 5;
        for (let b = 0; b < 6; b++) {
          const a = -1.1 + b * 0.42;
          ctx2.beginPath();
          ctx2.moveTo(0, 720);
          ctx2.quadraticCurveTo(Math.cos(a) * 50 + sway, 700 - 60, Math.cos(a) * 110 + sway * 2, 700 - 160 - (b % 3) * 40);
          ctx2.stroke();
          ctx2.strokeStyle = rgba(shade(col, 1.25), 0.5);
          ctx2.lineWidth = 2.5;
          ctx2.beginPath();
          ctx2.arc(Math.cos(a) * 80 + sway, 700 - 120, 22, 0, TAU);
          ctx2.stroke();
          ctx2.strokeStyle = rgba(col, 0.85);
          ctx2.lineWidth = 7;
        }
        break;
      }
      case 1: { // 海草
        const col = it.v < 0.5 ? '#2f7a4a' : '#1f6a72';
        for (let b = 0; b < 4; b++) {
          const bx = -40 + b * 28;
          const hgt = 220 + (b % 2) * 90;
          ctx2.strokeStyle = rgba(col, 0.75);
          ctx2.lineWidth = 9 - b;
          ctx2.beginPath();
          ctx2.moveTo(bx, 740);
          ctx2.bezierCurveTo(
            bx + Math.sin(t * 1.1 + b * 1.7 + it.v * 6) * 40, 740 - hgt * 0.4,
            bx - Math.sin(t * 1.4 + b * 2.1) * 36, 740 - hgt * 0.75,
            bx + Math.sin(t * 1.2 + b) * 26, 740 - hgt,
          );
          ctx2.stroke();
        }
        break;
      }
      case 2: { // 木箱
        const rot = Math.sin(t * 0.9 + it.v * 7) * 0.1;
        ctx2.save();
        ctx2.translate(0, 690);
        ctx2.rotate(rot);
        ctx2.fillStyle = '#4a3620';
        rr(ctx2, -60, -60, 120, 120, 6);
        ctx2.fill();
        ctx2.strokeStyle = '#6a5030';
        ctx2.lineWidth = 5;
        ctx2.stroke();
        ctx2.beginPath();
        ctx2.moveTo(-60, -20); ctx2.lineTo(60, -20);
        ctx2.moveTo(-60, 22); ctx2.lineTo(60, 22);
        ctx2.stroke();
        ctx2.fillStyle = 'rgba(200,255,180,.25)';
        ctx2.font = '700 26px sans-serif';
        ctx2.textAlign = 'center';
        ctx2.fillText('鲜', 0, 10);
        ctx2.restore();
        break;
      }
      default: { // 塑料袋 / 漂浮垃圾
        const sway = Math.sin(t * 1.3 + it.v * 8);
        ctx2.translate(sway * 14, 600 + it.v * 120);
        ctx2.rotate(sway * 0.3);
        ctx2.fillStyle = 'rgba(200,230,240,.16)';
        ctx2.beginPath();
        ctx2.moveTo(-30, -20);
        ctx2.quadraticCurveTo(-14, -46, 12, -24);
        ctx2.quadraticCurveTo(40, -10, 22, 22);
        ctx2.quadraticCurveTo(0, 42, -22, 18);
        ctx2.closePath();
        ctx2.fill();
        ctx2.strokeStyle = 'rgba(220,250,255,.35)';
        ctx2.lineWidth = 1.6;
        ctx2.stroke();
        break;
      }
    }
    ctx2.restore();
  };

  T.drawFg = (ctx2, it, t) => {
    ctx2.save();
    ctx2.scale(it.s, it.s);
    if (it.kind === 0) { // 深色珊瑚剪影（前景）
      ctx2.fillStyle = 'rgba(2,10,18,.95)';
      ctx2.strokeStyle = 'rgba(2,10,18,.95)';
      ctx2.lineWidth = 14;
      for (let b = 0; b < 4; b++) {
        const bx = -140 + b * 90;
        ctx2.beginPath();
        ctx2.moveTo(bx, 830);
        ctx2.quadraticCurveTo(bx + Math.sin(t + b) * 30, 700, bx + 20 + b * 12, 620 - (b % 2) * 70);
        ctx2.stroke();
      }
    } else if (it.kind === 1) { // 顶部棚布剪影
      ctx2.fillStyle = 'rgba(2,10,18,.9)';
      ctx2.beginPath();
      ctx2.moveTo(-220, -520);
      ctx2.lineTo(240, -480);
      ctx2.lineTo(240, -380);
      ctx2.lineTo(-220, -440);
      ctx2.closePath();
      ctx2.fill();
    } else { // 渔网
      ctx2.strokeStyle = 'rgba(6,20,30,.9)';
      ctx2.lineWidth = 2;
      for (let i = 0; i < 8; i++) {
        ctx2.beginPath();
        ctx2.moveTo(-160 + i * 45, 560 + Math.sin(t * 0.8 + i) * 10);
        ctx2.lineTo(-100 + i * 45, 840);
        ctx2.stroke();
        ctx2.beginPath();
        ctx2.moveTo(-60 + i * 45, 640);
        ctx2.lineTo(80 + i * 40, 800);
        ctx2.stroke();
      }
    }
    ctx2.restore();
  };

  return T;
}

/* ==========================================================================
 * 主题三：abyss 马桶神殿
 * ========================================================================== */

function buildAbyss(level, ctx) {
  const waterTop = level?.water?.top ?? WATER.top;
  const waterBot = level?.water?.bottom ?? WATER.bottom;
  const length = level?.length ?? 24000;
  const rng = mulberry32((level?.seed ?? 995511) ^ 0xa4b5);
  const T = {
    id: 'abyss',
    accent: '#ffd76a',
    accent2: '#b76aff',
    surfaceColor: '#d8c8ff',
    rayColor: '#d8c8ff',
    bedColor: '#0a0614',
    gradeColor: '#1a0a28',
    waterTop, waterBot,
    waterStops: [
      [0, 'rgba(120,80,160,0.30)'],
      [0.25, 'rgba(66,36,96,0.48)'],
      [0.7, 'rgba(24,12,44,0.76)'],
      [1, 'rgba(4,2,10,0.94)'],
    ],
    landmarks: genItems(rng, length, 2450, 3, 0.95, 1.25),
    near: genItems(rng, length, 640, 4, 0.8, 1.2),
    fg: genItems(rng, length, 840, 3, 0.9, 1.35),
  };

  T.drawSky = (ctx2, cam, t) => {
    const g = linGrad(ctx2, 'bg|abyss', 0, 0, 0, H, [
      [0, '#05030c'], [0.18, '#0d0618'], [0.45, '#180b26'],
      [0.72, '#0d0518'], [1, '#030207'],
    ]);
    ctx2.fillStyle = g;
    ctx2.fillRect(0, 0, W, H);
    drawGlow(ctx2, '#7a4aa8', W * 0.55, H * 0.42, 900, 0.11);
    drawGlow(ctx2, '#ffd76a', W * 0.82, H * 0.24, 460, 0.06);
    drawGlow(ctx2, '#b76aff', W * 0.14, H * 0.8, 520, 0.07);
  };

  T.farTile = (ctx2, i) => {
    const TILE = 1600;
    // 神殿远景：巨柱 + 拱 + 穹顶
    ctx2.fillStyle = '#0a0614';
    ctx2.fillRect(0, 420, TILE, 500);
    const r1 = hr(i, 1);
    for (let k = 0; k < 5; k++) {
      const x = k * 340 + hr(i, k + 2) * 60;
      const hgt = 420 + hr(i, k + 3) * 220;
      ctx2.fillStyle = '#0c0718';
      ctx2.fillRect(x, 800 - hgt, 100, hgt);
      // 柱头
      ctx2.fillRect(x - 22, 800 - hgt, 144, 40);
      ctx2.fillRect(x - 22, 800 - hgt + 52, 144, 16);
      // 金色柱缝微光
      ctx2.fillStyle = 'rgba(255,215,106,.05)';
      ctx2.fillRect(x + 20, 800 - hgt + 60, 6, hgt - 70);
    }
    // 拱顶
    ctx2.strokeStyle = '#0e081c';
    ctx2.lineWidth = 40;
    ctx2.beginPath();
    ctx2.arc(TILE / 2, 700, 420, Math.PI * 1.08, Math.PI * 1.92);
    ctx2.stroke();
    // 金色轮廓
    ctx2.strokeStyle = 'rgba(255,215,106,.07)';
    ctx2.lineWidth = 3;
    ctx2.beginPath();
    ctx2.arc(TILE / 2, 700, 440, Math.PI * 1.08, Math.PI * 1.92);
    ctx2.stroke();
    // 悬浮小神殿
    const fx = 200 + r1 * (TILE - 400);
    const fy = 240 + hr(i, 8) * 120;
    ctx2.fillStyle = '#0b0716';
    ctx2.beginPath();
    ctx2.moveTo(fx - 60, fy + 60);
    ctx2.lineTo(fx, fy - 10);
    ctx2.lineTo(fx + 60, fy + 60);
    ctx2.closePath();
    ctx2.fill();
    ctx2.fillRect(fx - 44, fy + 60, 88, 20);
    drawGlow(ctx2, '#ffd76a', fx, fy + 20, 100, 0.05);
    // 雾气
    ctx2.fillStyle = 'rgba(50,26,80,.25)';
    ctx2.fillRect(0, 460, TILE, 440);
  };

  T.midTile = (ctx2, i) => {
    const TILE = 1300;
    // 巨型立柱
    for (let k = 0; k < 2; k++) {
      const x = 120 + k * 640 + hr(i, k + 2) * 120;
      const col = linGrad(ctx2, 'templeCol|abyss', x, 0, x + 130, 0, [
        [0, '#140c24'], [0.35, '#241436'], [0.6, '#1a0f2c'], [1, '#0a0614'],
      ]);
      ctx2.fillStyle = col;
      ctx2.fillRect(x, 40, 130, 840);
      // 凹槽
      ctx2.fillStyle = 'rgba(6,3,12,.5)';
      for (let f = 1; f < 4; f++) ctx2.fillRect(x + f * 30, 60, 8, 800);
      // 柱头
      ctx2.fillStyle = '#1d1030';
      ctx2.fillRect(x - 26, 40, 182, 46);
      ctx2.fillRect(x - 16, 96, 162, 18);
      ctx2.fillStyle = 'rgba(255,215,106,.14)';
      ctx2.fillRect(x - 26, 40, 182, 5);
      // 金环
      ctx2.strokeStyle = 'rgba(255,215,106,.18)';
      ctx2.lineWidth = 4;
      ell(ctx2, x + 65, 340, 74, 22);
      ctx2.stroke();
    }
    // 拱梁
    ctx2.strokeStyle = '#160d26';
    ctx2.lineWidth = 34;
    ctx2.beginPath();
    ctx2.arc(TILE / 2, 620, 430, Math.PI * 1.15, Math.PI * 1.85);
    ctx2.stroke();
    ctx2.strokeStyle = 'rgba(255,215,106,.12)';
    ctx2.lineWidth = 3;
    ctx2.beginPath();
    ctx2.arc(TILE / 2, 620, 448, Math.PI * 1.15, Math.PI * 1.85);
    ctx2.stroke();
    // 悬挂的旗帜
    for (let k = 0; k < 2; k++) {
      const x = 300 + hr(i, k + 30) * (TILE - 600);
      const len = 240 + hr(i, k + 31) * 160;
      ctx2.fillStyle = '#2a1240';
      ctx2.beginPath();
      ctx2.moveTo(x, 150);
      ctx2.lineTo(x + 90, 158);
      ctx2.lineTo(x + 90, 158 + len);
      ctx2.lineTo(x + 45, 140 + len);
      ctx2.lineTo(x, 158 + len);
      ctx2.closePath();
      ctx2.fill();
      ctx2.fillStyle = 'rgba(255,215,106,.22)';
      ctx2.fillRect(x + 6, 176, 78, 5);
      ctx2.fillRect(x + 6, 190 + len * 0.5, 78, 4);
      drawGlow(ctx2, '#ffd76a', x + 45, 158 + len * 0.5, 130, 0.05);
    }
    // 香炉
    for (let k = 0; k < 2; k++) {
      const x = 180 + hr(i, k + 60) * (TILE - 360);
      ctx2.strokeStyle = 'rgba(20,10,34,.9)';
      ctx2.lineWidth = 3;
      ctx2.beginPath();
      ctx2.moveTo(x, -80);
      ctx2.lineTo(x, 120);
      ctx2.stroke();
      ctx2.fillStyle = '#2a1a38';
      ell(ctx2, x, 132, 34, 22);
      ctx2.fill();
      ctx2.strokeStyle = 'rgba(255,215,106,.35)';
      ctx2.lineWidth = 2;
      ell(ctx2, x, 132, 34, 22);
      ctx2.stroke();
      drawGlow(ctx2, '#7affd6', x, 118, 70, 0.22);
    }
  };

  T.drawLandmark = (ctx2, lm, t) => {
    const s = lm.s;
    ctx2.save();
    ctx2.scale(s, s);
    switch (lm.kind) {
      case 0: { // 巨型马桶神像
        // 台阶
        const st = linGrad(ctx2, 'step|abyss', 0, 520, 0, 800, [
          [0, '#221436'], [1, '#0a0614'],
        ]);
        ctx2.fillStyle = st;
        for (let k = 0; k < 3; k++) {
          const w = 430 - k * 90;
          ctx2.fillRect(-w / 2, 560 + k * 70, w, 74);
          ctx2.fillStyle = 'rgba(255,215,106,.12)';
          ctx2.fillRect(-w / 2, 560 + k * 70, w, 5);
          ctx2.fillStyle = st;
        }
        // 光晕
        drawGlow(ctx2, '#ffd76a', 0, -60, 420, 0.13);
        ctx2.strokeStyle = 'rgba(255,215,106,.18)';
        ctx2.lineWidth = 10;
        ell(ctx2, 0, -60, 300, 300);
        ctx2.stroke();
        ctx2.strokeStyle = 'rgba(255,215,106,.32)';
        ctx2.lineWidth = 2.5;
        ell(ctx2, 0, -60, 320, 320);
        ctx2.stroke();
        // 神像本体（巨型马桶）
        const por = linGrad(ctx2, 'statuePor|abyss', -180, -260, 180, 520, [
          [0, '#d8cdb8'], [0.4, '#a89a80'], [1, '#4a4058'],
        ]);
        ctx2.fillStyle = por;
        // 水箱
        rr(ctx2, 60, -250, 200, 330, 18);
        ctx2.fill();
        // 马桶圈 / 碗
        ctx2.beginPath();
        ctx2.moveTo(-210, -90);
        ctx2.bezierCurveTo(-240, 120, -160, 340, 30, 380);
        ctx2.lineTo(90, 380);
        ctx2.bezierCurveTo(170, 260, 170, 40, 130, -30);
        ctx2.closePath();
        ctx2.fill();
        // 圈口
        ctx2.fillStyle = '#e8dfc8';
        ell(ctx2, -36, -96, 172, 42);
        ctx2.fill();
        ctx2.fillStyle = '#1a1024';
        ell(ctx2, -36, -92, 128, 28);
        ctx2.fill();
        // 金边
        ctx2.strokeStyle = 'rgba(255,215,106,.65)';
        ctx2.lineWidth = 5;
        ell(ctx2, -36, -96, 172, 42);
        ctx2.stroke();
        ctx2.strokeStyle = 'rgba(255,215,106,.35)';
        ctx2.lineWidth = 3;
        ctx2.beginPath();
        ctx2.moveTo(60, -250);
        ctx2.lineTo(260, -250);
        ctx2.stroke();
        // 底座
        ctx2.fillStyle = '#3a3050';
        ctx2.fillRect(-130, 380, 240, 60);
        ctx2.fillStyle = 'rgba(255,215,106,.25)';
        ctx2.fillRect(-130, 380, 240, 6);
        // 王冠
        ctx2.fillStyle = '#c9962f';
        poly(ctx2, [-30, -250, -18, -330, 6, -284, 34, -350, 62, -284, 88, -330, 104, -250]);
        ctx2.fill();
        ctx2.fillStyle = '#ffd76a';
        for (let k = 0; k < 4; k++) {
          ell(ctx2, 2 + k * 26, -272, 5, 5);
          ctx2.fill();
        }
        drawGlow(ctx2, '#ffd76a', 40, -300, 130, 0.3 + Math.sin(t * 1.6 + lm.v * 9) * 0.08);
        // 神像眼睛
        const glow = 0.5 + Math.sin(t * 1.2 + lm.v * 7) * 0.15;
        drawGlow(ctx2, '#ff7ac8', -80, -150, 90, glow * 0.5);
        drawGlow(ctx2, '#ff7ac8', 60, -180, 80, glow * 0.4);
        ctx2.fillStyle = '#ffd8f0';
        ell(ctx2, -80, -150, 12, 16);
        ctx2.fill();
        ell(ctx2, 60, -180, 10, 14);
        ctx2.fill();
        break;
      }
      case 1: { // 祭坛
        ctx2.fillStyle = '#1a1030';
        for (let k = 0; k < 3; k++) {
          const w = 330 - k * 70;
          ctx2.fillRect(-w / 2, 560 + k * 70, w, 72);
        }
        ctx2.fillStyle = '#2a1a40';
        ctx2.fillRect(-90, 480, 180, 90);
        ctx2.fillStyle = 'rgba(255,215,106,.25)';
        ctx2.fillRect(-90, 480, 180, 6);
        // 蜡烛
        for (let k = -2; k <= 2; k++) {
          const x = k * 60;
          const h = 40 + (k % 2 === 0 ? 18 : 0);
          ctx2.fillStyle = '#e8dfc8';
          ctx2.fillRect(x - 6, 440 - h, 12, h);
          drawGlow(ctx2, '#ffd76a', x, 436 - h, 46, 0.4 + Math.sin(t * 5 + k) * 0.1);
          ctx2.fillStyle = '#fff6d8';
          ell(ctx2, x, 436 - h, 4, 8);
          ctx2.fill();
        }
        // 供品
        ctx2.fillStyle = '#7a4a2a';
        ell(ctx2, 0, 470, 54, 14);
        ctx2.fill();
        drawGlow(ctx2, '#b76aff', 0, 420, 200, 0.12);
        break;
      }
      default: { // 神殿大门 / 神龛
        const g = linGrad(ctx2, 'shrine|abyss', 0, -300, 0, 760, [
          [0, '#20112f'], [0.6, '#140a22'], [1, '#06030c'],
        ]);
        ctx2.fillStyle = g;
        ctx2.beginPath();
        ctx2.moveTo(-230, 700);
        ctx2.lineTo(-230, 240);
        ctx2.quadraticCurveTo(0, -80, 230, 240);
        ctx2.lineTo(230, 700);
        ctx2.closePath();
        ctx2.fill();
        ctx2.strokeStyle = 'rgba(255,215,106,.22)';
        ctx2.lineWidth = 5;
        ctx2.stroke();
        // 门内黑暗 + 眼睛
        ctx2.fillStyle = '#04020a';
        ctx2.beginPath();
        ctx2.moveTo(-190, 690);
        ctx2.lineTo(-190, 270);
        ctx2.quadraticCurveTo(0, -10, 190, 270);
        ctx2.lineTo(190, 690);
        ctx2.closePath();
        ctx2.fill();
        drawGlow(ctx2, '#b76aff', 0, 300, 260, 0.1 + Math.sin(t * 0.8) * 0.03);
        ctx2.fillStyle = 'rgba(255,122,200,.7)';
        ell(ctx2, -60, 330, 9, 13);
        ctx2.fill();
        ell(ctx2, 60, 330, 9, 13);
        ctx2.fill();
        // 金色符文
        ctx2.strokeStyle = 'rgba(255,215,106,.3)';
        ctx2.lineWidth = 3;
        for (let k = 0; k < 5; k++) {
          const x = -180 + k * 90;
          ctx2.beginPath();
          ctx2.moveTo(x, 600);
          ctx2.lineTo(x + 30, 560);
          ctx2.lineTo(x + 60, 600);
          ctx2.stroke();
        }
        break;
      }
    }
    ctx2.restore();
  };

  T.drawNear = (ctx2, it, t) => {
    const s = it.s;
    ctx2.save();
    ctx2.scale(s, s);
    switch (it.kind) {
      case 0: { // 金柱
        ctx2.fillStyle = '#1a1028';
        ctx2.fillRect(-24, 200, 48, 620);
        ctx2.fillStyle = 'rgba(255,215,106,.16)';
        ctx2.fillRect(-24, 200, 6, 620);
        ctx2.fillRect(16, 200, 5, 620);
        ctx2.fillStyle = '#241636';
        ctx2.fillRect(-34, 200, 68, 22);
        ctx2.fillRect(-34, 796, 68, 22);
        drawGlow(ctx2, '#ffd76a', 0, 500, 110, 0.07);
        break;
      }
      case 1: { // 悬浮香炉
        const bobY = Math.sin(t * 0.9 + it.v * 8) * 10;
        ctx2.translate(0, 520 + bobY);
        ctx2.fillStyle = '#2a1a40';
        ell(ctx2, 0, 0, 42, 26);
        ctx2.fill();
        ctx2.strokeStyle = 'rgba(255,215,106,.35)';
        ctx2.lineWidth = 2.5;
        ell(ctx2, 0, 0, 42, 26);
        ctx2.stroke();
        // 耳
        ctx2.strokeStyle = 'rgba(255,215,106,.35)';
        ctx2.beginPath();
        ctx2.arc(-48, -10, 14, 0, TAU);
        ctx2.arc(48, -10, 14, 0, TAU);
        ctx2.stroke();
        drawGlow(ctx2, '#7affd6', 0, -16, 80, 0.25);
        // 烟
        ctx2.strokeStyle = 'rgba(160,220,200,.18)';
        ctx2.lineWidth = 9;
        ctx2.beginPath();
        ctx2.moveTo(-6, -22);
        ctx2.bezierCurveTo(24 + Math.sin(t + it.v * 5) * 30, -110, -36, -170, 6 + Math.sin(t * 1.3) * 24, -260);
        ctx2.stroke();
        break;
      }
      case 2: { // 金链
        const len = 260 + it.v * 320;
        ctx2.strokeStyle = 'rgba(201,150,47,.35)';
        ctx2.lineWidth = 5;
        ctx2.beginPath();
        ctx2.moveTo(0, -460);
        ctx2.lineTo(0, -460 + len);
        ctx2.stroke();
        for (let y = -460; y < -460 + len; y += 20) {
          ctx2.strokeStyle = 'rgba(255,215,106,.35)';
          ctx2.lineWidth = 2.5;
          ell(ctx2, 0, y, 8, 11);
          ctx2.stroke();
        }
        break;
      }
      default: { // 悬浮金瓮
        const bobY = Math.sin(t * 1.1 + it.v * 7) * 8;
        ctx2.translate(0, 640 + bobY);
        ctx2.fillStyle = '#c9962f';
        ctx2.beginPath();
        ctx2.moveTo(-38, -50);
        ctx2.quadraticCurveTo(-52, 0, -26, 42);
        ctx2.lineTo(26, 42);
        ctx2.quadraticCurveTo(52, 0, 38, -50);
        ctx2.closePath();
        ctx2.fill();
        ctx2.fillStyle = '#ffd76a';
        ctx2.fillRect(-42, -58, 84, 10);
        ctx2.fillRect(-22, 42, 44, 8);
        drawGlow(ctx2, '#ffd76a', 0, -10, 100, 0.16);
        break;
      }
    }
    ctx2.restore();
  };

  T.drawFg = (ctx2, it, t) => {
    ctx2.save();
    ctx2.scale(it.s, it.s);
    if (it.kind === 0) { // 前景巨柱剪影
      ctx2.fillStyle = 'rgba(4,2,10,.95)';
      ctx2.fillRect(-90, -420, 180, 1300);
      ctx2.fillStyle = 'rgba(255,215,106,.05)';
      ctx2.fillRect(-70, -420, 8, 1300);
      ctx2.fillRect(58, -420, 6, 1300);
    } else if (it.kind === 1) { // 顶部金饰横梁
      ctx2.fillStyle = 'rgba(4,2,10,.9)';
      ctx2.fillRect(-260, -540, 520, 110);
      ctx2.fillStyle = 'rgba(255,215,106,.09)';
      ctx2.fillRect(-260, -440, 520, 7);
    } else { // 底部烟雾 / 破损神像基座
      ctx2.fillStyle = 'rgba(4,2,10,.9)';
      ctx2.beginPath();
      ctx2.moveTo(-300, 700);
      ctx2.quadraticCurveTo(-100, 620, 60, 700);
      ctx2.quadraticCurveTo(200, 760, 340, 660);
      ctx2.lineTo(340, 860);
      ctx2.lineTo(-300, 860);
      ctx2.closePath();
      ctx2.fill();
      drawGlow(ctx2, '#b76aff', 0, 700, 240, 0.07);
    }
    ctx2.restore();
  };

  return T;
}

/* ==========================================================================
 * 主题注册 + 环境装饰生成
 * ========================================================================== */

const THEME_BUILDERS = { sewer: buildSewer, reef: buildReef, abyss: buildAbyss };

/* ==========================================================================
 * 角色绘制：饕餮水怪（玩家 / 对手 / 标题主视觉共用）
 * ========================================================================== */

const PLAYER_PALETTE = {
  id: 'player',
  // 玩家用暖琥珀色 + 金色光晕：在绿/青/紫三套背景里都能一眼认出来
  body: '#c07a2a',
  body2: '#8a4e18',
  belly: '#f8e6b8',
  belly2: '#dcc188',
  fin: '#6b3a12',
  fin2: '#9a5a1e',
  spot: '#7d4a1c',
  lip: '#ff9a7a',
  eye: '#fffbe8',
  iris: '#2a1508',
  accent: '#ffd76a',
};
const RIVAL_PALETTES = new Map();
function rivalPalette(color) {
  let p = RIVAL_PALETTES.get(color);
  if (!p) {
    p = {
      id: color,
      body: shade(color, 0.42),
      body2: shade(color, 0.3),
      belly: mixc(color, '#f4efe3', 0.62),
      belly2: mixc(color, '#f4efe3', 0.42),
      fin: shade(color, 0.62),
      fin2: shade(color, 0.82),
      spot: shade(color, 0.28),
      lip: mixc(color, '#ffd0b0', 0.4),
      eye: '#ffffff',
      iris: '#10161a',
      accent: color,
    };
    RIVAL_PALETTES.set(color, p);
  }
  return p;
}

/* 水怪身体轮廓（局部坐标，基准半径 34） */
function monsterBodyPath(ctx, r, bulk) {
  const belly = r * (0.66 + bulk * 0.46);
  ctx.beginPath();
  ctx.moveTo(r * 0.94, -r * 0.1);
  ctx.bezierCurveTo(r * 0.98, -r * 0.74, r * 0.28, -r * 1.02, -r * 0.42, -r * 0.78);
  ctx.bezierCurveTo(-r * 0.9, -r * 0.58, -r * 1.04, -r * 0.02, -r * 0.9, belly * 0.62);
  ctx.bezierCurveTo(-r * 0.62, belly * 1.02, r * 0.3, belly * 0.98, r * 0.94, r * 0.06);
  ctx.closePath();
}

function monsterBodyGrad(ctx, pal, r, bulk) {
  const key = 'monster|' + pal.id + '|' + (bulk * 10 | 0);
  return radGrad(ctx, key, -r * 0.3, -r * 0.55, r * 0.12, 0, r * 0.15, r * 1.25, [
    [0, shade(pal.body, 1.18)],
    [0.45, pal.body],
    [0.8, pal.body2],
    [1, shade(pal.body2, 0.8)],
  ]);
}

function drawMonster(ctx, m, t, pal, opts = {}) {
  const r = m.r || 34;
  const bulk = clamp(m.bulk || 0, 0, 1);
  const speed = Math.hypot(m.vx || 0, m.vy || 0);
  const speedN = clamp(speed / 700, 0, 1);
  const spraying = !!m.spraying;
  const bob = Math.sin(t * 2.1 + (m.bobSeed || 0)) * r * 0.05;
  const tilt = clamp((m.vy || 0) / 1100, -0.28, 0.28) + (spraying ? -0.07 : 0);
  const stretch = 1 + (spraying ? 0.06 : 0) + speedN * 0.05;
  const fac = opts.scale || 1;
  const isPlayer = opts.player;

  ctx.save();
  ctx.translate(m.x, m.y + bob);
  ctx.rotate(tilt);
  ctx.scale(fac * stretch, fac / stretch);

  // 玩家专属：身下金色光晕，保证在任何背景里都能被一眼找到
  if (isPlayer) {
    const gl = radGrad(ctx, 'playerglow', 0, 0, r * 0.5, 0, 0, r * 2.4, [
      [0, 'rgba(255,215,106,.30)'],
      [0.5, 'rgba(255,215,106,.10)'],
      [1, 'rgba(255,215,106,0)'],
    ]);
    ctx.fillStyle = gl;
    ctx.beginPath();
    ctx.arc(0, 0, r * 2.4, 0, TAU);
    ctx.fill();
  }

  // 体型越大，尾巴/鳍越肥
  const finScale = 1 + bulk * 0.3;

  // ---- 尾鳍（摆动） ----
  const wag = Math.sin(t * (5.2 + speedN * 5) + (m.bobSeed || 0)) * (0.45 + speedN * 0.55);
  const tl = -r * (1.75 + bulk * 0.25);
  ctx.fillStyle = pal.fin;
  ctx.beginPath();
  ctx.moveTo(-r * 0.72, -r * 0.34);
  ctx.quadraticCurveTo(-r * 1.25, -r * 0.52 + wag * r * 0.3, tl, wag * r * 0.5 - r * 0.12);
  ctx.quadraticCurveTo(-r * 1.3, r * 0.1 + wag * r * 0.2, -r * 0.72, r * 0.32);
  ctx.closePath();
  ctx.fill();
  // 尾鳍分叉
  ctx.fillStyle = pal.fin2;
  ctx.beginPath();
  ctx.moveTo(tl + r * 0.06, wag * r * 0.5 - r * 0.12);
  ctx.lineTo(tl - r * 0.34, wag * r * 0.8 - r * 0.5);
  ctx.lineTo(tl - r * 0.1, wag * r * 0.55 - r * 0.05);
  ctx.lineTo(tl - r * 0.42, wag * r * 0.9 + r * 0.18);
  ctx.lineTo(tl - r * 0.04, wag * r * 0.5 + r * 0.1);
  ctx.closePath();
  ctx.fill();

  // ---- 背鳍 ----
  ctx.fillStyle = pal.fin;
  ctx.beginPath();
  const spikes = 4;
  ctx.moveTo(-r * 0.68, -r * 0.66);
  for (let i = 0; i <= spikes; i++) {
    const px = -r * 0.68 + (i / spikes) * r * 1.3;
    const py = -r * (0.66 + Math.sin((i / spikes) * Math.PI) * 0.34) + Math.sin(t * 4 + i) * r * 0.03;
    ctx.lineTo(px, py);
    if (i < spikes) ctx.lineTo(px + r * 0.1, -r * (0.6 + Math.sin(((i + 0.5) / spikes) * Math.PI) * 0.16));
  }
  ctx.lineTo(r * 0.62, -r * 0.28);
  ctx.closePath();
  ctx.fill();

  // ---- 胸鳍 ----
  const flap = Math.sin(t * (4.2 + speedN * 4)) * 0.35;
  ctx.save();
  ctx.translate(r * 0.08, r * 0.5);
  ctx.rotate(0.5 + flap - tilt * 1.4);
  ctx.fillStyle = pal.fin2;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.quadraticCurveTo(r * 0.52, r * 0.1, r * 0.76, r * 0.46);
  ctx.quadraticCurveTo(r * 0.3, r * 0.46, -r * 0.06, r * 0.16);
  ctx.closePath();
  ctx.fill();
  ctx.restore();

  // ---- 身体 ----
  monsterBodyPath(ctx, r, bulk);
  ctx.fillStyle = monsterBodyGrad(ctx, pal, r, bulk);
  ctx.fill();
  // 描边
  ctx.strokeStyle = shade(pal.body2, 0.68);
  ctx.lineWidth = Math.max(1.6, r * 0.075);
  ctx.stroke();

  // 腹部（随 bulk 增大）
  ctx.save();
  monsterBodyPath(ctx, r, bulk);
  ctx.clip();
  const bellyGrad = radGrad(ctx, 'belly|' + pal.id, -r * 0.1, r * (0.7 + bulk * 0.25), r * 0.1, -r * 0.1, r * 0.55, r * (1.1 + bulk * 0.3), [
    [0, pal.belly],
    [0.7, pal.belly2],
    [1, rgba(pal.belly2, 0)],
  ]);
  ctx.fillStyle = bellyGrad;
  ctx.fillRect(-r * 1.3, -r * 0.1, r * 2.6, r * (1.6 + bulk * 0.4));
  // 肚皮纹路
  ctx.strokeStyle = rgba(pal.belly2, 0.5);
  ctx.lineWidth = Math.max(1, r * 0.035);
  for (let i = 0; i < 3; i++) {
    ctx.beginPath();
    ctx.arc(-r * 0.15, r * (0.62 + bulk * 0.2) + i * r * 0.1, r * (0.34 + i * 0.1), 0.15 * Math.PI, 0.85 * Math.PI);
    ctx.stroke();
  }
  ctx.restore();

  // ---- 斑点 ----
  const spots = [
    [-0.34, -0.3, 0.1], [0.02, -0.46, 0.075], [-0.6, -0.05, 0.07],
    [0.34, -0.28, 0.06], [-0.42, 0.24, 0.055], [0.12, 0.16, 0.05],
  ];
  ctx.fillStyle = rgba(pal.spot, 0.75);
  for (let i = 0; i < spots.length; i++) {
    const s = spots[i];
    ell(ctx, s[0] * r, s[1] * r, s[2] * r * (1 + bulk * 0.2), s[2] * r * 0.8);
    ctx.fill();
  }

  // ---- 嘴 ----
  const mouthX = r * 0.86;
  const mouthY = r * 0.2;
  if (spraying) {
    ctx.fillStyle = shade(pal.lip, 0.55);
    ell(ctx, mouthX, mouthY, r * 0.2, r * 0.15);
    ctx.fill();
    ctx.fillStyle = 'rgba(20,10,6,.9)';
    ell(ctx, mouthX + r * 0.02, mouthY, r * 0.12, r * 0.09);
    ctx.fill();
  } else {
    ctx.strokeStyle = shade(pal.lip, 0.7);
    ctx.lineWidth = Math.max(2, r * 0.1);
    ctx.beginPath();
    ctx.moveTo(mouthX - r * 0.12, mouthY);
    ctx.quadraticCurveTo(mouthX + r * 0.05, mouthY + r * 0.14, mouthX + r * 0.16, mouthY + r * 0.02);
    ctx.stroke();
  }
  // 胡须
  ctx.strokeStyle = rgba(pal.lip, 0.85);
  ctx.lineWidth = Math.max(1.4, r * 0.045);
  ctx.beginPath();
  ctx.moveTo(mouthX - r * 0.02, mouthY - r * 0.02);
  ctx.quadraticCurveTo(mouthX + r * 0.36, mouthY - r * 0.18 + Math.sin(t * 3) * r * 0.06, mouthX + r * 0.62, mouthY - r * 0.06 + Math.sin(t * 2.4) * r * 0.08);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(mouthX - r * 0.02, mouthY + r * 0.08);
  ctx.quadraticCurveTo(mouthX + r * 0.3, mouthY + r * 0.3 + Math.sin(t * 2.6) * r * 0.06, mouthX + r * 0.52, mouthY + r * 0.3 + Math.sin(t * 3.3) * r * 0.06);
  ctx.stroke();

  // ---- 眼睛 ----
  const ex = r * 0.4;
  const ey = -r * 0.36;
  const er = r * 0.25;
  const blink = (Math.sin(t * 0.7 + (m.bobSeed || 0)) > 0.985) ? 0.12 : 1;
  ctx.fillStyle = pal.eye;
  ell(ctx, ex, ey, er * 0.92, er * blink);
  ctx.fill();
  ctx.strokeStyle = shade(pal.body2, 0.6);
  ctx.lineWidth = Math.max(1, r * 0.03);
  ctx.stroke();
  const look = clamp((m.vx || 0) / 500, -0.35, 0.35);
  const irisCol = (isPlayer && (m.overdrive || 0) > 0) ? '#ffd76a' : pal.iris;
  ctx.fillStyle = irisCol;
  ell(ctx, ex + er * (0.22 + look * 0.35), ey + er * 0.05, er * 0.48, er * 0.48 * blink);
  ctx.fill();
  ctx.fillStyle = 'rgba(255,255,255,.9)';
  ell(ctx, ex + er * 0.04, ey - er * 0.18, er * 0.17, er * 0.17 * blink);
  ctx.fill();
  // 怒眉
  ctx.strokeStyle = shade(pal.body2, 0.5);
  ctx.lineWidth = Math.max(2, r * 0.085);
  ctx.beginPath();
  ctx.moveTo(ex - er * 0.9, ey - er * 1.15);
  ctx.lineTo(ex + er * 0.85, ey - er * 0.72);
  ctx.stroke();

  // ---- 腐烂纹理 / 皱纹 ----
  ctx.strokeStyle = rgba(pal.spot, 0.4);
  ctx.lineWidth = Math.max(1, r * 0.03);
  for (let i = 0; i < 2; i++) {
    ctx.beginPath();
    ctx.arc(-r * 0.4 + i * r * 0.12, -r * 0.1, r * 0.2, 0.2, 1.2);
    ctx.stroke();
  }

  // 受击红闪
  const flash = clamp(m.hitFlash || 0, 0, 1);
  if (flash > 0.01) {
    monsterBodyPath(ctx, r, bulk);
    ctx.fillStyle = `rgba(255,60,40,${0.55 * flash})`;
    ctx.fill();
  }

  ctx.restore();
}

/* 喷射尾流 / 速度线（世界坐标） */
function drawSprayTrail(ctx, p, t) {
  const r = p.r || 34;
  const sp = Math.hypot(p.vx || 0, p.vy || 0);
  if (!p.spraying && sp < 240) return;
  const ang = Math.atan2(p.vy || 0, Math.max(60, p.vx || 0));
  const power = p.spraying ? 1 : clamp((sp - 240) / 500, 0, 1) * 0.45;
  ctx.save();
  ctx.translate(p.x - r * 0.7, p.y + (p.vy || 0) * 0.01);
  ctx.rotate(ang * 0.85);
  const len = r * (1.6 + power * 1.9) * (1 + (p.bulk || 0) * 0.3);
  // 喷流主体
  const g = linGrad(ctx, 'sprayCone', 0, 0, -len, 0, [
    [0, 'rgba(120,96,44,.5)'],
    [0.4, 'rgba(88,70,34,.3)'],
    [1, 'rgba(60,48,22,0)'],
  ]);
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.moveTo(0, -r * 0.28);
  ctx.quadraticCurveTo(-len * 0.5, -r * (0.5 + power * 0.5), -len, -r * (0.55 + power * 0.9));
  ctx.quadraticCurveTo(-len * 0.55, 0, -len, r * (0.5 + power * 0.8));
  ctx.quadraticCurveTo(-len * 0.5, r * (0.4 + power * 0.4), 0, r * 0.26);
  ctx.closePath();
  ctx.fill();
  // 粪块
  ctx.fillStyle = 'rgba(96,74,36,.75)';
  for (let i = 0; i < 4; i++) {
    const f = (i + 1) / 5;
    const wob = Math.sin(t * 12 + i * 2) * r * 0.12;
    ell(ctx, -len * f, wob, r * (0.34 - f * 0.2), r * (0.26 - f * 0.14));
    ctx.fill();
  }
  // 速度线
  ctx.strokeStyle = rgba('#ffffff', 0.22 + power * 0.18);
  ctx.lineWidth = 2;
  for (let i = 0; i < 4; i++) {
    const y = -r * 0.9 + i * r * 0.62;
    ctx.beginPath();
    ctx.moveTo(-r * 0.6, y);
    ctx.lineTo(-r * 0.6 - len * (0.5 + i * 0.12), y + Math.sin(t * 9 + i) * 3);
    ctx.stroke();
  }
  ctx.restore();
}

/* ==========================================================================
 * 食物绘制（6 类形状 + tier 光效 + 下落感）
 * ========================================================================== */

function drawFood(ctx, f, t, quality) {
  const def = f.def;
  if (!def) return;
  const R = f.r || 30;
  const tier = def.tier || 1;
  const bob = Math.sin(t * 2.2 + (f.bob || 0)) * (f.falling ? 1.5 : 4);
  const fall = !!f.falling;
  ctx.save();
  ctx.translate(f.x, f.y + bob);
  if (fall) {
    ctx.rotate(Math.sin(t * 7 + (f.bob || 0)) * 0.2 + (f.vx || 0) * 0.0016);
    // 下落拖影
    const vy = Math.min(0, -(f.vy || 0));
    ctx.strokeStyle = rgba('#ffffff', 0.18);
    ctx.lineWidth = 2;
    for (let i = 0; i < 3; i++) {
      ctx.beginPath();
      ctx.moveTo((i - 1) * R * 0.5, -R * (1.2 + i * 0.4));
      ctx.lineTo((i - 1) * R * 0.5, -R * (2.6 + i * 0.5));
      ctx.stroke();
    }
  } else {
    ctx.rotate(Math.sin(t * 1.4 + (f.bob || 0)) * 0.13);
  }
  // tier 光晕
  if (tier >= 2 || def.special) {
    const pulse = 0.6 + Math.sin(t * 3 + (f.bob || 0)) * 0.15;
    const glowCol = def.special === 'heal' ? '#7affd6' : def.special === 'overdrive' ? '#ff7ac8' : def.special === 'power' ? '#6ff3ff' : def.color;
    drawGlow(ctx, glowCol, 0, 0, R * (tier >= 3 ? 3.1 : 2.2), (tier >= 3 ? 0.34 : 0.2) * pulse);
  }
  // 特殊食物脉冲环
  if (def.special) {
    const pr = R * (1.5 + Math.sin(t * 4 + (f.bob || 0)) * 0.18);
    ctx.strokeStyle = rgba(def.special === 'heal' ? '#7affd6' : def.special === 'power' ? '#6ff3ff' : '#ff7ac8', 0.5);
    ctx.lineWidth = 2;
    ell(ctx, 0, 0, pr, pr * 0.86);
    ctx.stroke();
  }

  const s = R / 30;
  ctx.scale(s, s);
  const bodyGrad = radGrad(ctx, 'food|' + def.id, -9, -11, 4, 0, 2, 40, [
    [0, shade(def.color, 1.35)],
    [0.45, def.color],
    [0.85, shade(def.color, 0.72)],
    [1, shade(def.color, 0.5)],
  ]);
  const dark = shade(def.color, 0.42);
  ctx.lineWidth = 2.4;
  ctx.strokeStyle = dark;

  switch (def.shape) {
    case 'round': {
      ctx.fillStyle = bodyGrad;
      ell(ctx, 0, 0, 29, 27);
      ctx.fill();
      ctx.stroke();
      // 纹理
      ctx.strokeStyle = rgba(def.color2, 0.6);
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(0, 2, 19, 0.2, 2.4);
      ctx.stroke();
      ctx.fillStyle = rgba('#ffffff', 0.5);
      ell(ctx, -10, -11, 8, 5, -0.5);
      ctx.fill();
      break;
    }
    case 'blob': {
      ctx.fillStyle = bodyGrad;
      ctx.beginPath();
      const n = 9;
      for (let i = 0; i <= n; i++) {
        const a = (i / n) * TAU;
        const rr2 = 27 + Math.sin(i * 2.7 + (f.bob || 0)) * 3.4 + Math.sin(i * 5.1) * 1.6;
        const x = Math.cos(a) * rr2;
        const y = Math.sin(a) * rr2 * 0.92;
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      // 高光 + 配料点
      ctx.fillStyle = rgba('#ffffff', 0.42);
      ell(ctx, -9, -12, 8, 5, -0.5);
      ctx.fill();
      ctx.fillStyle = rgba(def.color2, 0.9);
      ell(ctx, 5, 7, 4, 3.4);
      ctx.fill();
      ell(ctx, -8, 10, 2.6, 2.2);
      ctx.fill();
      break;
    }
    case 'can': {
      ctx.fillStyle = bodyGrad;
      rr(ctx, -19, -26, 38, 52, 6);
      ctx.fill();
      ctx.stroke();
      // 顶盖
      ctx.fillStyle = shade(def.color, 1.25);
      ell(ctx, 0, -26, 19, 6.5);
      ctx.fill();
      ctx.strokeStyle = dark;
      ctx.lineWidth = 2;
      ctx.stroke();
      // 拉环
      ctx.strokeStyle = shade(def.color, 1.5);
      ctx.lineWidth = 2.4;
      ell(ctx, 0, -26, 7, 2.6);
      ctx.stroke();
      // 标签
      ctx.fillStyle = rgba(def.color2, 0.92);
      ctx.fillRect(-19, -8, 38, 20);
      ctx.fillStyle = rgba('#ffffff', 0.4);
      ctx.fillRect(-19, -8, 38, 3);
      ctx.fillStyle = shade(def.color2, 0.45);
      ctx.fillRect(-13, 0, 26, 3);
      // 高光
      ctx.fillStyle = rgba('#ffffff', 0.3);
      rr(ctx, -14, -20, 6, 40, 3);
      ctx.fill();
      break;
    }
    case 'cup': {
      // 杯体
      ctx.fillStyle = bodyGrad;
      ctx.beginPath();
      ctx.moveTo(-19, -18);
      ctx.lineTo(19, -18);
      ctx.lineTo(14, 26);
      ctx.quadraticCurveTo(0, 31, -14, 26);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      // 杯盖
      ctx.fillStyle = shade(def.color, 1.2);
      ell(ctx, 0, -19, 20, 6);
      ctx.fill();
      ctx.strokeStyle = dark;
      ctx.stroke();
      // 吸管
      ctx.strokeStyle = def.color2;
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.moveTo(6, -20);
      ctx.lineTo(14, -42);
      ctx.stroke();
      // 标签带
      ctx.fillStyle = rgba(def.color2, 0.85);
      ctx.fillRect(-17, -6, 34, 11);
      // 珍珠
      if (def.id === 'boba') {
        ctx.fillStyle = '#2a1a10';
        for (let i = 0; i < 5; i++) {
          ell(ctx, -10 + (i % 3) * 8, 18 + ((i / 3) | 0) * 6, 3.2, 3.2);
          ctx.fill();
        }
      }
      // 蒸汽
      ctx.strokeStyle = 'rgba(255,255,255,.25)';
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      ctx.moveTo(-6, -28);
      ctx.quadraticCurveTo(-12 + Math.sin(t * 3) * 4, -36, -5, -44);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(6, -30);
      ctx.quadraticCurveTo(12 + Math.sin(t * 2.6) * 4, -40, 6, -50);
      ctx.stroke();
      break;
    }
    case 'slice': {
      // 三角/楔形切片
      ctx.fillStyle = bodyGrad;
      ctx.beginPath();
      ctx.moveTo(-27, -14);
      ctx.quadraticCurveTo(0, -24, 27, -16);
      ctx.lineTo(24, 16);
      ctx.quadraticCurveTo(0, 26, -24, 14);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      // 配料层
      ctx.fillStyle = rgba(def.color2, 0.9);
      ctx.beginPath();
      ctx.moveTo(-25, -11);
      ctx.quadraticCurveTo(0, -19, 25, -13);
      ctx.lineTo(24, -3);
      ctx.quadraticCurveTo(0, -8, -24, -2);
      ctx.closePath();
      ctx.fill();
      // 籽 / 纹理
      ctx.fillStyle = 'rgba(40,30,10,.75)';
      for (let i = 0; i < 4; i++) {
        ell(ctx, -14 + i * 10, 4 + (i % 2) * 6, 2.2, 1.5, 0.4);
        ctx.fill();
      }
      ctx.fillStyle = rgba('#ffffff', 0.35);
      ell(ctx, -12, -15, 7, 3.2, -0.3);
      ctx.fill();
      break;
    }
    default: { // carton 利乐盒
      ctx.fillStyle = bodyGrad;
      ctx.beginPath();
      ctx.moveTo(-17, -22);
      ctx.lineTo(17, -22);
      ctx.lineTo(20, 26);
      ctx.quadraticCurveTo(0, 31, -20, 26);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      // 斜顶
      ctx.fillStyle = shade(def.color, 1.22);
      ctx.beginPath();
      ctx.moveTo(-17, -22);
      ctx.lineTo(0, -34);
      ctx.lineTo(17, -22);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = dark;
      ctx.stroke();
      // 标签
      ctx.fillStyle = rgba(def.color2, 0.9);
      ctx.fillRect(-16, -6, 32, 18);
      ctx.fillStyle = 'rgba(255,255,255,.55)';
      ctx.fillRect(-16, -6, 32, 4);
      ctx.fillStyle = shade(def.color2, 0.4);
      ctx.font = '700 13px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('菌', 0, 9);
      ctx.fillStyle = rgba('#ffffff', 0.32);
      rr(ctx, -12, -18, 5, 38, 2);
      ctx.fill();
      break;
    }
  }

  // tier3 旋转星光
  if (tier >= 3) {
    const a = t * 1.6 + (f.bob || 0);
    ctx.strokeStyle = rgba('#fff6d8', 0.8);
    ctx.lineWidth = 2.2;
    for (let i = 0; i < 4; i++) {
      const ang = a + i * Math.PI / 2;
      const cx = Math.cos(ang) * R * 1.15;
      const cy = Math.sin(ang) * R * 1.15;
      ctx.beginPath();
      ctx.moveTo(cx - 5, cy);
      ctx.lineTo(cx + 5, cy);
      ctx.moveTo(cx, cy - 5);
      ctx.lineTo(cx, cy + 5);
      ctx.stroke();
    }
  }
  ctx.restore();
}

/* ==========================================================================
 * 障碍绘制（礁石 / 垃圾 / 净化网 / 电鳗 / 冲水弹）
 * ========================================================================== */

const HAZARD_SHAPES = new WeakMap();
function rockShape(h) {
  let s = HAZARD_SHAPES.get(h);
  if (s) return s;
  const rng = mulberry32(((h.x * 13) | 0) ^ ((h.y * 7) | 0) ^ 0x9e37);
  const pts = [];
  const n = 9;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * TAU;
    const rr2 = 0.72 + rng() * 0.36;
    pts.push([Math.cos(a) * rr2, Math.sin(a) * rr2 * 0.92]);
  }
  const facets = [];
  for (let i = 0; i < 6; i++) {
    const a = rng() * TAU;
    const d = 0.15 + rng() * 0.5;
    facets.push([Math.cos(a) * d, Math.sin(a) * d, 0.18 + rng() * 0.22, 0.3 + rng()]);
  }
  s = { pts, facets };
  HAZARD_SHAPES.set(h, s);
  return s;
}

function drawHazard(ctx, h, t, quality) {
  const r = h.r || 30;
  ctx.save();
  ctx.translate(h.x, h.y);
  switch (h.type) {
    case 'rock': {
      const { pts, facets } = rockShape(h);
      const g = radGrad(ctx, 'rockGrad', -r * 0.3, -r * 0.4, r * 0.1, 0, 0, r * 1.2, [
        [0, '#6a5a44'], [0.5, '#453a2c'], [1, '#1c1712'],
      ]);
      ctx.fillStyle = g;
      poly(ctx, pts.flatMap((p) => [p[0] * r, p[1] * r]));
      ctx.fill();
      ctx.strokeStyle = '#14100c';
      ctx.lineWidth = 2.5;
      ctx.stroke();
      // 石面
      for (let i = 0; i < facets.length; i++) {
        const f = facets[i];
        ctx.fillStyle = i % 2 ? rgba('#8a7a5a', 0.16) : rgba('#14100c', 0.25);
        poly(ctx, [
          f[0] * r, f[1] * r,
          (f[0] + f[2]) * r, (f[1] + f[2] * 0.4) * r,
          (f[0] - f[2] * 0.3) * r, (f[1] + f[3] * 0.4) * r,
        ]);
        ctx.fill();
      }
      // 苔藓
      ctx.fillStyle = rgba('#7a8a3a', 0.4);
      ell(ctx, -r * 0.3, -r * 0.5, r * 0.26, r * 0.14, -0.3);
      ctx.fill();
      ell(ctx, r * 0.3, r * 0.4, r * 0.2, r * 0.1, 0.2);
      ctx.fill();
      break;
    }
    case 'trash': {
      const rot = Math.sin(t * 0.9 + (h.phase || 0)) * 0.2;
      ctx.rotate(rot);
      const kind = ((h.x * 7) | 0) % 3;
      if (kind === 0) {
        // 垃圾袋
        ctx.fillStyle = '#5a5a4a';
        ctx.beginPath();
        ctx.moveTo(-r * 0.9, r * 0.2);
        ctx.quadraticCurveTo(-r * 1.1, -r * 0.7, -r * 0.2, -r * 0.92);
        ctx.quadraticCurveTo(r * 0.7, -r * 1.0, r * 0.94, -r * 0.2);
        ctx.quadraticCurveTo(r * 1.0, r * 0.7, r * 0.2, r * 0.96);
        ctx.quadraticCurveTo(-r * 0.7, r * 0.9, -r * 0.9, r * 0.2);
        ctx.fill();
        ctx.strokeStyle = '#2a2a22';
        ctx.lineWidth = 2.5;
        ctx.stroke();
        // 袋口结
        ctx.fillStyle = '#3a3a2e';
        ell(ctx, -r * 0.1, -r * 0.9, r * 0.3, r * 0.18, -0.4);
        ctx.fill();
        ctx.strokeStyle = 'rgba(230,240,220,.18)';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.arc(-r * 0.25, -r * 0.2, r * 0.5, 3.6, 5.2);
        ctx.stroke();
      } else if (kind === 1) {
        // 破易拉罐
        ctx.fillStyle = '#6f7f88';
        rr(ctx, -r * 0.55, -r * 0.8, r * 1.1, r * 1.6, r * 0.25);
        ctx.fill();
        ctx.strokeStyle = '#2a3438';
        ctx.lineWidth = 2.5;
        ctx.stroke();
        ctx.fillStyle = '#c7d3d9';
        ell(ctx, 0, -r * 0.8, r * 0.55, r * 0.2);
        ctx.fill();
        ctx.fillStyle = 'rgba(200,255,180,.25)';
        ctx.fillRect(-r * 0.5, -r * 0.1, r, r * 0.3);
      } else {
        // 塑料瓶
        ctx.fillStyle = 'rgba(180,220,210,.35)';
        rr(ctx, -r * 0.32, -r * 0.9, r * 0.64, r * 1.7, r * 0.3);
        ctx.fill();
        ctx.strokeStyle = 'rgba(220,250,240,.5)';
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.fillStyle = '#7a5a2a';
        rr(ctx, -r * 0.2, -r * 1.05, r * 0.4, r * 0.24, 2);
        ctx.fill();
        ctx.fillStyle = 'rgba(255,255,255,.4)';
        rr(ctx, -r * 0.2, -r * 0.8, r * 0.12, r * 1.4, 3);
        ctx.fill();
      }
      break;
    }
    case 'filter': {
      const ph = h.phase || 0;
      drawGlow(ctx, '#6ff3ff', 0, 0, r * 2.4, 0.16 + Math.sin(t * 2 + ph) * 0.05);
      // 外环
      ctx.strokeStyle = '#173a44';
      ctx.lineWidth = r * 0.16;
      ell(ctx, 0, 0, r, r);
      ctx.stroke();
      ctx.strokeStyle = '#2f6a78';
      ctx.lineWidth = r * 0.06;
      ctx.stroke();
      // 内网
      ctx.save();
      ell(ctx, 0, 0, r * 0.9, r * 0.9);
      ctx.clip();
      ctx.strokeStyle = 'rgba(111,243,255,.45)';
      ctx.lineWidth = 1.8;
      const off = (t * 26 + ph * 40) % 22;
      for (let i = -4; i < 6; i++) {
        const u = i * 22 + off;
        ctx.beginPath();
        ctx.moveTo(-r + u, -r);
        ctx.lineTo(-r + u + r * 2, r);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(-r + u, r);
        ctx.lineTo(-r + u + r * 2, -r);
        ctx.stroke();
      }
      // 中心漩涡
      ctx.strokeStyle = 'rgba(200,255,255,.55)';
      ctx.lineWidth = 2.6;
      for (let a = 0; a < 3; a++) {
        ctx.beginPath();
        for (let i = 0; i <= 14; i++) {
          const tt = i / 14;
          const ang = a * (TAU / 3) + tt * 4.2 + t * 2;
          const rad = r * (0.12 + tt * 0.62);
          const x = Math.cos(ang) * rad;
          const y = Math.sin(ang) * rad;
          if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
      ctx.restore();
      // 警示灯
      for (let i = 0; i < 4; i++) {
        const a = i * Math.PI / 2 + Math.PI / 4;
        const blink = Math.sin(t * 5 + i * 1.7 + ph) > 0.4;
        ctx.fillStyle = blink ? '#ff5a4d' : '#5a1a18';
        ell(ctx, Math.cos(a) * r, Math.sin(a) * r, 3.4, 3.4);
        ctx.fill();
      }
      // 抽能箭头
      ctx.strokeStyle = rgba('#ff5a4d', 0.5 + Math.sin(t * 4) * 0.2);
      ctx.lineWidth = 2;
      for (let i = 0; i < 3; i++) {
        const a = (i / 3) * TAU + t;
        const x = Math.cos(a) * r * 1.25;
        const y = Math.sin(a) * r * 1.25;
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(x - Math.cos(a) * 10, y - Math.sin(a) * 10);
        ctx.stroke();
      }
      break;
    }
    case 'eel': {
      const dir = (h.vx || 0) >= 0 ? 1 : -1;
      ctx.scale(dir, 1);
      ctx.rotate(Math.sin(t * 2 + (h.phase || 0)) * 0.12);
      const ph = h.phase || 0;
      const len = r * 4.6;
      // 电弧
      ctx.globalCompositeOperation = 'lighter';
      const aggro = (h.aggro || 0) > 0 ? 1 : 0.35;
      ctx.strokeStyle = rgba('#d8ff6a', 0.55 * aggro);
      ctx.lineWidth = 2.2;
      for (let a = 0; a < 2; a++) {
        ctx.beginPath();
        for (let i = 0; i <= 8; i++) {
          const x = -len * 0.3 + (i / 8) * len * 0.9;
          const y = (a ? 1 : -1) * (r * 0.55 + Math.sin(t * 18 + i * 2.2 + a) * r * 0.3);
          if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x + Math.sin(t * 9 + i) * 6, y);
        }
        ctx.stroke();
      }
      ctx.globalCompositeOperation = 'source-over';
      drawGlow(ctx, '#d8ff6a', len * 0.36, 0, r * 1.8, 0.16 * aggro);
      // 身体
      const segs = 9;
      ctx.strokeStyle = '#2f3a1c';
      ctx.lineWidth = r * 0.75;
      ctx.lineCap = 'round';
      ctx.beginPath();
      for (let i = 0; i <= segs; i++) {
        const f = i / segs;
        const x = -len * 0.45 + f * len;
        const y = Math.sin(ph * 2.2 + f * 5.5 - t * 3.2) * r * 0.42 * (1 - f * 0.4);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
      // 腹部亮线
      ctx.strokeStyle = '#c8ff4a';
      ctx.lineWidth = r * 0.2;
      ctx.beginPath();
      for (let i = 0; i <= segs; i++) {
        const f = i / segs;
        const x = -len * 0.4 + f * len * 0.9;
        const y = Math.sin(ph * 2.2 + f * 5.5 - t * 3.2) * r * 0.42 * (1 - f * 0.4) + r * 0.2;
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
      // 头
      const hx = len * 0.52;
      const hy = Math.sin(ph * 2.2 + 5.5 - t * 3.2) * r * 0.25;
      ctx.fillStyle = '#3a4822';
      ell(ctx, hx, hy, r * 0.62, r * 0.48, -0.15);
      ctx.fill();
      // 嘴
      ctx.fillStyle = '#1a1408';
      ctx.beginPath();
      ctx.moveTo(hx + r * 0.5, hy);
      ctx.lineTo(hx + r * 0.94, hy - r * 0.2);
      ctx.lineTo(hx + r * 0.9, hy + r * 0.24);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = '#e8e8d8';
      for (let i = 0; i < 3; i++) {
        ctx.beginPath();
        ctx.moveTo(hx + r * (0.56 + i * 0.12), hy - r * 0.04);
        ctx.lineTo(hx + r * (0.6 + i * 0.12), hy - r * 0.2);
        ctx.lineTo(hx + r * (0.64 + i * 0.12), hy - r * 0.02);
        ctx.closePath();
        ctx.fill();
      }
      // 眼
      ctx.fillStyle = '#f8ffd8';
      ell(ctx, hx + r * 0.2, hy - r * 0.12, r * 0.18, r * 0.18);
      ctx.fill();
      ctx.fillStyle = '#1a2408';
      ell(ctx, hx + r * 0.24, hy - r * 0.12, r * 0.09, r * 0.09);
      ctx.fill();
      drawGlow(ctx, '#d8ff6a', hx + r * 0.2, hy - r * 0.12, r * 0.9, 0.35);
      break;
    }
    case 'jet': {
      const ang = Math.atan2(h.vy || 0, h.vx || 0);
      ctx.rotate(ang);
      drawGlow(ctx, '#c8f6ff', 0, 0, r * 3.2, 0.25);
      // 尾迹
      ctx.fillStyle = 'rgba(160,235,255,.28)';
      ell(ctx, -r * 1.9, 0, r * 1.4, r * 0.6);
      ctx.fill();
      ell(ctx, -r * 1.1, 0, r * 0.9, r * 0.8);
      ctx.fill();
      // 水弹主体
      const g = radGrad(ctx, 'jetBody', 0, 0, 1, 0, 0, r * 1.3, [
        [0, '#ffffff'], [0.45, '#bff2ff'], [1, 'rgba(80,180,220,.2)'],
      ]);
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(0, 0, r * 1.25, 0, TAU);
      ctx.fill();
      // 旋转水纹
      ctx.strokeStyle = 'rgba(255,255,255,.8)';
      ctx.lineWidth = 2;
      for (let i = 0; i < 2; i++) {
        ctx.beginPath();
        for (let k = 0; k <= 12; k++) {
          const a = (k / 12) * TAU + t * 8 + i * Math.PI;
          const rad = r * (0.3 + (k / 12) * 0.8);
          const x = Math.cos(a) * rad;
          const y = Math.sin(a) * rad;
          if (k === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
      break;
    }
    default: break;
  }
  ctx.restore();
}

/* ==========================================================================
 * 终点门
 * ========================================================================== */

function drawFinishGate(ctx, theme, cam, t, quality) {
  const fx = theme.finishX;
  const g = {
    sewer: { frame: '#243a22', trim: '#b7ff6a', text: '#eaffb0' },
    reef: { frame: '#0e2c3c', trim: '#ff7ac8', text: '#ffd6ec' },
    abyss: { frame: '#1d1030', trim: '#ffd76a', text: '#fff0c0' },
  }[theme.id] || { frame: '#243a22', trim: '#b7ff6a', text: '#eaffb0' };
  ctx.save();
  ctx.translate(fx, 0);
  // 光柱
  drawGlow(ctx, g.trim, 0, (theme.waterTop + theme.waterBot) / 2, 340, 0.14);
  ctx.fillStyle = rgba(g.trim, 0.05);
  ctx.fillRect(-70, theme.waterTop, 140, theme.waterBot - theme.waterTop);
  // 门柱
  ctx.fillStyle = g.frame;
  ctx.fillRect(-58, theme.waterTop - 60, 34, theme.waterBot - theme.waterTop + 140);
  ctx.fillRect(24, theme.waterTop - 60, 34, theme.waterBot - theme.waterTop + 140);
  ctx.fillStyle = rgba(g.trim, 0.35);
  ctx.fillRect(-52, theme.waterTop - 60, 5, theme.waterBot - theme.waterTop + 140);
  ctx.fillRect(30, theme.waterTop - 60, 5, theme.waterBot - theme.waterTop + 140);
  // 横梁
  ctx.fillStyle = g.frame;
  ctx.fillRect(-90, theme.waterTop - 84, 180, 46);
  ctx.strokeStyle = rgba(g.trim, 0.55);
  ctx.lineWidth = 3;
  ctx.strokeRect(-90, theme.waterTop - 84, 180, 46);
  // 棋盘格
  for (let i = 0; i < 8; i++) {
    ctx.fillStyle = i % 2 ? rgba(g.trim, 0.8) : rgba('#0a0f0a', 0.7);
    ctx.fillRect(-88 + i * 22, theme.waterTop - 78, 22, 12);
    ctx.fillStyle = i % 2 ? rgba('#0a0f0a', 0.7) : rgba(g.trim, 0.8);
    ctx.fillRect(-88 + i * 22, theme.waterTop - 66, 22, 12);
  }
  // 终点文字
  ctx.font = '900 30px "Songti SC","STSong","SimSun",serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.strokeStyle = rgba(g.trim, 0.25);
  ctx.lineWidth = 9;
  ctx.strokeText('终点', 0, theme.waterTop + 90);
  ctx.fillStyle = g.text;
  ctx.fillText('终点', 0, theme.waterTop + 88);
  ctx.restore();
}

/* ==========================================================================
 * Boss：抽水马桶大帝
 * ========================================================================== */

function bossPorcelainGrad(ctx) {
  return linGrad(ctx, 'bossPorcelain', -260, -300, 220, 360, [
    [0, '#f2f6f8'],
    [0.28, '#cfdae0'],
    [0.55, '#a8b8c4'],
    [0.8, '#7f92a2'],
    [1, '#55646f'],
  ]);
}

function drawCrown(ctx, x, y, rot, s, t) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(rot);
  ctx.scale(s, s);
  drawGlow(ctx, '#ffd76a', 0, -30, 150, 0.3 + Math.sin(t * 2) * 0.06);
  const g = linGrad(ctx, 'crownGrad', 0, -70, 0, 20, [
    [0, '#ffe9a8'], [0.45, '#ffd76a'], [1, '#a8761a'],
  ]);
  ctx.fillStyle = g;
  poly(ctx, [
    -60, 0, -52, -68, -24, -34, 0, -80, 24, -34, 52, -68, 60, 0,
  ]);
  ctx.fill();
  ctx.strokeStyle = '#8a5e12';
  ctx.lineWidth = 3;
  ctx.stroke();
  // 宝石
  const gems = ['#ff5a6a', '#6ff3ff', '#b76aff', '#7affd6', '#ff5a6a'];
  for (let i = 0; i < 5; i++) {
    const gx = -40 + i * 20;
    const gy = -22 - (i === 2 ? 8 : i % 2 ? 0 : 4);
    ctx.fillStyle = gems[i];
    ell(ctx, gx, gy, 5.5, 6);
    ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,.7)';
    ell(ctx, gx - 1.5, gy - 2, 2, 2);
    ctx.fill();
  }
  ctx.restore();
}

function drawBossGhost(ctx, boss, col, dx, alpha) {
  // 简化剪影（受击色差用；只画 3 块大形）
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.translate(dx, 0);
  ctx.fillStyle = col;
  ctx.beginPath();
  ctx.moveTo(-240, 20);
  ctx.bezierCurveTo(-270, 160, -180, 340, 20, 370);
  ctx.lineTo(120, 360);
  ctx.bezierCurveTo(180, 240, 180, 30, 140, -30);
  ctx.closePath();
  ctx.fill();
  rr(ctx, 60, -260, 220, 340, 20);
  ctx.fill();
  ell(ctx, boss.mouth.x - boss.x, boss.mouth.y - boss.y, boss.mouth.r * 1.1, boss.mouth.r * 0.8);
  ctx.fill();
  ctx.restore();
}

function drawBoss(ctx, boss, t, player, deadT, quality) {
  if (!boss || !boss.def) return;
  const mo = boss.mouth;
  const mx = mo.x - boss.x;
  const my = mo.y - boss.y;
  const open = clamp(boss.mouthOpen ?? 0.5, 0, 1);
  const suck = clamp(boss.suck ?? 0, 0, 1);
  const phase = boss.phase || 'idle';
  const dead = !!boss.dead;
  const dt = deadT || 0;

  ctx.save();
  ctx.translate(boss.x, boss.y + (dead ? Math.min(90, dt * 90) : 0));
  if (dead) ctx.rotate(-Math.min(0.12, dt * 0.08));

  // 背光 / 神性光环
  drawGlow(ctx, '#b76aff', 20, -40, 620, 0.16 + suck * 0.1);
  drawGlow(ctx, '#ffd76a', 40, -120, 420, 0.10 + (phase === 'rain' ? 0.06 : 0));
  ctx.strokeStyle = rgba('#ffd76a', dead ? 0.12 : 0.22);
  ctx.lineWidth = 6;
  ell(ctx, 30, -90, 400, 380);
  ctx.stroke();
  ctx.strokeStyle = rgba('#ffd76a', 0.12);
  ctx.lineWidth = 2;
  ell(ctx, 30, -90, 430, 410);
  ctx.stroke();
  // 光环上的符文点
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * TAU + t * 0.12;
    ctx.fillStyle = rgba('#ffd76a', 0.35 + Math.sin(t * 2 + i) * 0.1);
    ell(ctx, 30 + Math.cos(a) * 405, -90 + Math.sin(a) * 388, 3.2, 3.2);
    ctx.fill();
  }

  // 抽水漩涡（吸气阶段）
  if (suck > 0.1 && !dead) {
    ctx.save();
    ctx.translate(mx, my);
    ctx.globalCompositeOperation = 'lighter';
    for (let a = 0; a < 4; a++) {
      ctx.strokeStyle = rgba('#bfe8ff', 0.16 + suck * 0.2);
      ctx.lineWidth = 3 + suck * 2;
      ctx.beginPath();
      for (let i = 0; i <= 22; i++) {
        const f = i / 22;
        const ang = a * (TAU / 4) - t * 2.2 + f * 5.6;
        const rad = 340 * (1 - f) + 40;
        const x = Math.cos(ang) * rad;
        const y = Math.sin(ang) * rad * 0.7;
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
    ctx.restore();
  }

  // ---- 王座底座 ----
  const throne = linGrad(ctx, 'throne', 0, 250, 0, 480, [
    [0, '#2a1a40'], [0.6, '#180d28'], [1, '#080410'],
  ]);
  ctx.fillStyle = throne;
  for (let i = 0; i < 3; i++) {
    const w = 560 - i * 90;
    ctx.fillRect(-w / 2 + 30, 300 + i * 52, w, 56);
    ctx.fillStyle = 'rgba(255,215,106,.14)';
    ctx.fillRect(-w / 2 + 30, 300 + i * 52, w, 4);
    ctx.fillStyle = throne;
  }
  // 金色纹饰
  ctx.strokeStyle = 'rgba(255,215,106,.2)';
  ctx.lineWidth = 3;
  for (let i = 0; i < 3; i++) {
    ctx.beginPath();
    ctx.moveTo(-220 + i * 200, 316);
    ctx.lineTo(-180 + i * 200, 470);
    ctx.stroke();
  }

  // ---- 水箱 ----
  const por = bossPorcelainGrad(ctx);
  ctx.fillStyle = por;
  rr(ctx, 90, -260, 240, 350, 26);
  ctx.fill();
  ctx.strokeStyle = '#3a4a54';
  ctx.lineWidth = 3;
  ctx.stroke();
  // 箱盖 + 装饰
  ctx.fillStyle = '#dfe8ee';
  rr(ctx, 78, -286, 264, 34, 16);
  ctx.fill();
  ctx.strokeStyle = '#5a6a76';
  ctx.lineWidth = 2.5;
  ctx.stroke();
  // 冲水把手
  ctx.strokeStyle = '#c9962f';
  ctx.lineWidth = 9;
  ctx.beginPath();
  ctx.moveTo(302, -210);
  ctx.quadraticCurveTo(366, -220, 356, -166);
  ctx.stroke();
  ctx.fillStyle = '#ffd76a';
  ell(ctx, 352, -160, 15, 15);
  ctx.fill();
  ctx.fillStyle = '#8a5e12';
  ell(ctx, 352, -160, 6, 6);
  ctx.fill();
  // 水箱纹饰
  ctx.strokeStyle = 'rgba(255,215,106,.4)';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.arc(210, -130, 42, 0.2, 2.9);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(210, -90);
  ctx.quadraticCurveTo(240, -130, 210, -168);
  ctx.quadraticCurveTo(180, -130, 210, -90);
  ctx.stroke();
  drawGlow(ctx, '#6ff3ff', 210, -130, 90, 0.08 + Math.sin(t * 2) * 0.02);

  // ---- 马桶碗 ----
  ctx.fillStyle = por;
  ctx.beginPath();
  ctx.moveTo(-250, 6);
  ctx.bezierCurveTo(-268, 150, -170, 336, 20, 370);
  ctx.lineTo(130, 368);
  ctx.bezierCurveTo(190, 240, 186, 20, 146, -40);
  ctx.lineTo(-60, -76);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = '#3a4a54';
  ctx.lineWidth = 3;
  ctx.stroke();
  // 碗口
  ctx.fillStyle = '#e9f0f4';
  ell(ctx, -40, -92, 210, 54);
  ctx.fill();
  ctx.strokeStyle = '#6a7c88';
  ctx.lineWidth = 4;
  ctx.stroke();
  ctx.fillStyle = '#101820';
  ell(ctx, -40, -88, 172, 40);
  ctx.fill();
  // 金边
  ctx.strokeStyle = 'rgba(255,215,106,.55)';
  ctx.lineWidth = 4;
  ell(ctx, -40, -92, 210, 54);
  ctx.stroke();
  // 碗身高光
  ctx.strokeStyle = 'rgba(255,255,255,.25)';
  ctx.lineWidth = 8;
  ctx.beginPath();
  ctx.moveTo(-200, 60);
  ctx.bezierCurveTo(-190, 180, -120, 270, 0, 300);
  ctx.stroke();

  // ---- 嘴 ----
  const mr = mo.r || 74;
  const gape = 0.24 + open * 0.76;
  const mouthGrad = radGrad(ctx, 'bossThroat', mx, my, 4, mx, my, mr * 1.25, [
    [0, '#04060a'], [0.55, '#180a20'], [1, '#3a1a48'],
  ]);
  // 喉部
  ctx.fillStyle = mouthGrad;
  ell(ctx, mx, my, mr * 1.16, mr * gape * 1.1, -0.05);
  ctx.fill();
  // 内圈
  ctx.strokeStyle = '#0a0e14';
  ctx.lineWidth = 8;
  ctx.stroke();
  // 牙齿
  ctx.fillStyle = '#eaf2f6';
  const teeth = 9;
  for (let i = 0; i < teeth; i++) {
    const f = i / (teeth - 1);
    const a = Math.PI * 1.1 + f * Math.PI * 0.8;
    const tx = mx + Math.cos(a) * mr * 0.92;
    const ty = my + Math.sin(a) * mr * gape * 0.86;
    ctx.beginPath();
    ctx.moveTo(tx - 7, ty);
    ctx.lineTo(tx, ty + 26 * (0.4 + open * 0.8));
    ctx.lineTo(tx + 7, ty);
    ctx.closePath();
    ctx.fill();
  }
  // 下齿
  for (let i = 0; i < 7; i++) {
    const f = i / 6;
    const a = Math.PI * 0.15 + f * Math.PI * 0.7;
    const tx = mx + Math.cos(a) * mr * 0.9;
    const ty = my + Math.sin(a) * mr * gape * 0.9;
    ctx.beginPath();
    ctx.moveTo(tx - 6, ty);
    ctx.lineTo(tx, ty - 20 * (0.3 + open * 0.7));
    ctx.lineTo(tx + 6, ty);
    ctx.closePath();
    ctx.fill();
  }
  // 嘴唇 / 瓷圈
  ctx.strokeStyle = '#dfe8ee';
  ctx.lineWidth = 16;
  ell(ctx, mx, my, mr * 1.22, mr * gape * 1.18, -0.05);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(255,215,106,.6)';
  ctx.lineWidth = 4;
  ell(ctx, mx, my, mr * 1.3, mr * gape * 1.26, -0.05);
  ctx.stroke();
  // 嘴内相位光
  if (phase === 'jets' && !dead) {
    drawGlow(ctx, '#c8f6ff', mx, my, mr * 2.6, 0.3 + Math.sin(t * 9) * 0.08);
  } else if (phase === 'rain') {
    drawGlow(ctx, '#b7ff6a', mx, my, mr * 2, 0.16);
  } else if (suck > 0.2) {
    drawGlow(ctx, '#8fe8ff', mx, my, mr * 2.2, 0.18 + suck * 0.18);
  }
  // 嘴里的舌头
  if (open > 0.3) {
    ctx.fillStyle = '#7a2a3a';
    ell(ctx, mx - 6, my + mr * gape * 0.42, mr * 0.55, mr * 0.18 * open);
    ctx.fill();
  }

  // ---- 眼睛 ----
  const eyeY = -170;
  const eyes = [
    { x: mx - 24, y: eyeY, r: 40 },
    { x: mx + 132, y: eyeY - 26, r: 32 },
  ];
  for (let i = 0; i < eyes.length; i++) {
    const e = eyes[i];
    const blink = Math.sin(t * 0.9 + i * 2.1) > 0.97 ? 0.14 : 1;
    const lookX = player ? clamp((player.x - boss.x) / 900, -1, 1) * e.r * 0.24 : 0;
    const lookY = player ? clamp((player.y - boss.y) / 700, -1, 1) * e.r * 0.15 : 0;
    if (dead) {
      // X 眼
      ctx.strokeStyle = '#2a1a30';
      ctx.lineWidth = 7;
      ctx.beginPath();
      ctx.moveTo(e.x - e.r * 0.5, e.y - e.r * 0.5);
      ctx.lineTo(e.x + e.r * 0.5, e.y + e.r * 0.5);
      ctx.moveTo(e.x + e.r * 0.5, e.y - e.r * 0.5);
      ctx.lineTo(e.x - e.r * 0.5, e.y + e.r * 0.5);
      ctx.stroke();
      continue;
    }
    // 眼白
    ctx.fillStyle = '#f2f6f8';
    ell(ctx, e.x, e.y, e.r * 0.9, e.r * 0.82 * blink);
    ctx.fill();
    ctx.strokeStyle = '#7f92a2';
    ctx.lineWidth = 3;
    ctx.stroke();
    // 虹膜
    const irisCol = suck > 0.2 ? '#ff5a4d' : phase === 'jets' ? '#9fe8ff' : '#ffd76a';
    ctx.fillStyle = irisCol;
    ell(ctx, e.x + lookX, e.y + lookY, e.r * 0.5, e.r * 0.5 * blink);
    ctx.fill();
    drawGlow(ctx, irisCol, e.x + lookX, e.y + lookY, e.r * 1.5, 0.2 + suck * 0.16);
    ctx.fillStyle = '#0a0e14';
    ell(ctx, e.x + lookX, e.y + lookY, e.r * 0.26, e.r * 0.26 * blink);
    ctx.fill();
    // 高光
    ctx.fillStyle = 'rgba(255,255,255,.85)';
    ell(ctx, e.x + lookX - e.r * 0.18, e.y + lookY - e.r * 0.2, e.r * 0.12, e.r * 0.12 * blink);
    ctx.fill();
    // 眼皮/怒眉
    ctx.fillStyle = '#b0bfc8';
    ctx.beginPath();
    ctx.moveTo(e.x - e.r * 1.05, e.y - e.r * 0.72);
    ctx.lineTo(e.x + e.r * 1.05, e.y - e.r * 0.98);
    ctx.lineTo(e.x + e.r * 1.05, e.y - e.r * 1.35);
    ctx.lineTo(e.x - e.r * 1.05, e.y - e.r * 1.1);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = '#55646f';
    ctx.lineWidth = 3;
    ctx.stroke();
  }

  // ---- 王冠 ----
  if (dead) {
    const fall = Math.min(1, dt * 0.9);
    drawCrown(ctx, 120 + fall * 160, -300 + fall * 460 + Math.sin(t * 4) * 6, fall * 2.4, 1, t);
  } else {
    const bob = Math.sin(t * 1.4) * 4;
    drawCrown(ctx, 208, -262 + bob, Math.sin(t * 1.1) * 0.03, 1, t);
  }

  // ---- 受击闪白 / 色差 ----
  if (!dead && (boss.hurtT || 0) > 0) {
    const k = clamp(boss.hurtT / 0.12, 0, 1);
    drawBossGhost(ctx, boss, '#ff2a4a', -8 * k, 0.26 * k);
    drawBossGhost(ctx, boss, '#2ae8ff', 8 * k, 0.26 * k);
    drawGlow(ctx, '#ffffff', 0, -40, 460, 0.18 * k);
    // 白色覆盖
    ctx.globalAlpha = 0.3 * k;
    ctx.fillStyle = '#ffffff';
    rr(ctx, 90, -260, 240, 350, 26);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(-250, 6);
    ctx.bezierCurveTo(-268, 150, -170, 336, 20, 370);
    ctx.lineTo(130, 368);
    ctx.bezierCurveTo(190, 240, 186, 20, 146, -40);
    ctx.closePath();
    ctx.fill();
    ctx.globalAlpha = 1;
  }

  // ---- 死亡水花 ----
  if (dead) {
    drawGlow(ctx, '#dff8ff', 120, -180, 420, 0.3 + Math.sin(t * 6) * 0.08);
    ctx.strokeStyle = 'rgba(200,246,255,.5)';
    ctx.lineWidth = 10;
    for (let i = 0; i < 5; i++) {
      const a = -1.1 + i * 0.3;
      const len = 260 + Math.sin(t * 3 + i) * 60;
      ctx.beginPath();
      ctx.moveTo(140 + Math.cos(a) * 60, -240 + Math.sin(a) * 40);
      ctx.quadraticCurveTo(140 + Math.cos(a) * len * 0.6, -240 - len * 0.5, 140 + Math.cos(a) * len, -240 - len);
      ctx.stroke();
    }
  }

  ctx.restore();
}

/* ==========================================================================
 * 环境粒子（气泡 / 浮尘 / 鱼群）—— 渲染层自有，不进 vfx 池
 * ========================================================================== */

function makeAmbient(theme, quality) {
  const low = quality === 'low';
  const rng = mulberry32(theme.id === 'reef' ? 777 : theme.id === 'abyss' ? 555 : 333);
  const bubbles = [];
  const nb = low ? 26 : 64;
  for (let i = 0; i < nb; i++) {
    bubbles.push({
      x: rng.range(0, theme.waterTop + 0), y: 0, r: 0, spd: 0, par: 0, ph: 0,
    });
  }
  // 用主题水体范围重置
  for (let i = 0; i < bubbles.length; i++) {
    const b = bubbles[i];
    b.x = rng.range(0, W);
    b.y = rng.range(theme.waterTop, theme.waterBot);
    b.r = rng.range(1, 4.6);
    b.spd = rng.range(16, 64);
    b.par = rng.range(0.55, 1.12);
    b.ph = rng.range(0, TAU);
  }
  const motes = [];
  const nm = low ? 22 : 54;
  for (let i = 0; i < nm; i++) {
    motes.push({
      x: rng.range(0, W), y: rng.range(theme.waterTop, theme.waterBot),
      r: rng.range(0.6, 2.2), par: rng.range(0.35, 0.9),
      vy: rng.range(-9, 9), vx: rng.range(-14, 14), ph: rng.range(0, TAU),
    });
  }
  const fish = [];
  if (theme.id === 'reef') {
    const nf = low ? 3 : 7;
    for (let i = 0; i < nf; i++) {
      fish.push({
        x: rng.range(0, W), y: rng.range(theme.waterTop + 80, theme.waterBot - 120),
        spd: rng.range(26, 70) * (rng() < 0.5 ? 1 : -1),
        size: rng.range(5, 14), par: rng.range(0.7, 1.0), ph: rng.range(0, TAU),
      });
    }
  }
  return { bubbles, motes, fish, themeId: theme.id };
}

function updateAmbient(amb, cam, dt, t, theme) {
  const a = amb;
  for (let i = 0; i < a.bubbles.length; i++) {
    const b = a.bubbles[i];
    b.y -= b.spd * dt;
    if (b.y < theme.waterTop - 20) {
      b.y = theme.waterBot + 10;
      b.x = cam.x + Math.random() * W;
    }
    // 水平视差环绕
    let sx = b.x - cam.x * b.par;
    while (sx < -80) { b.x += W + 160; sx += W + 160; }
    while (sx > W + 80) { b.x -= W + 160; sx -= W + 160; }
  }
  for (let i = 0; i < a.motes.length; i++) {
    const m = a.motes[i];
    m.x += m.vx * dt;
    m.y += m.vy * dt;
    if (m.y < theme.waterTop) m.y = theme.waterBot;
    if (m.y > theme.waterBot) m.y = theme.waterTop;
  }
  for (let i = 0; i < a.fish.length; i++) {
    const f = a.fish[i];
    f.x += f.spd * dt;
  }
}

function drawAmbient(ctx, amb, cam, t, theme, quality, front) {
  const a = amb;
  // 气泡
  for (let i = 0; i < a.bubbles.length; i++) {
    const b = a.bubbles[i];
    const sx = b.x - cam.x * b.par;
    const sy = b.y - cam.y * b.par;
    if (sx < -20 || sx > W + 20 || sy < -20 || sy > H + 20) continue;
    const wob = Math.sin(t * 1.4 + b.ph) * 5;
    ctx.strokeStyle = theme.id === 'sewer' ? 'rgba(200,230,150,.26)' : 'rgba(210,245,255,.30)';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.arc(sx + wob, sy, b.r, 0, TAU);
    ctx.stroke();
    ctx.fillStyle = 'rgba(255,255,255,.14)';
    ctx.beginPath();
    ctx.arc(sx + wob, sy, b.r * 0.55, 0, TAU);
    ctx.fill();
  }
  // 浮尘 / 金屑
  for (let i = 0; i < a.motes.length; i++) {
    const m = a.motes[i];
    const sx = m.x - cam.x * m.par;
    const sy = m.y - cam.y * m.par;
    if (sx < -10 || sx > W + 10 || sy < -10 || sy > H + 10) continue;
    const tw = 0.4 + 0.6 * (0.5 + Math.sin(t * 2 + m.ph) * 0.5);
    ctx.fillStyle = theme.id === 'abyss'
      ? `rgba(255,224,150,${0.35 * tw})`
      : theme.id === 'reef'
        ? `rgba(180,240,255,${0.28 * tw})`
        : `rgba(200,230,140,${0.25 * tw})`;
    ctx.beginPath();
    ctx.arc(sx, sy, m.r, 0, TAU);
    ctx.fill();
  }
  // 鱼群剪影（reef）
  for (let i = 0; i < a.fish.length; i++) {
    const f = a.fish[i];
    const sx = f.x - cam.x * f.par;
    const sy = f.y - cam.y * f.par + Math.sin(t * 0.8 + f.ph) * 8;
    if (sx < -40 || sx > W + 40) continue;
    const dir = f.spd >= 0 ? 1 : -1;
    ctx.save();
    ctx.translate(sx, sy);
    ctx.scale(dir, 1);
    ctx.fillStyle = 'rgba(10,40,56,.75)';
    ell(ctx, 0, 0, f.size, f.size * 0.42);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(-f.size * 0.8, 0);
    ctx.lineTo(-f.size * 1.5, -f.size * 0.42);
    ctx.lineTo(-f.size * 1.5, f.size * 0.42);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }
}

/* ==========================================================================
 * createRenderer
 * ========================================================================== */

export function createRenderer(canvas) {
  const ctx = canvas.getContext('2d', { alpha: false });
  const vfx = createVFX();
  const camera = { x: 0, y: 0, shake: 0, zoom: 1 };
  let time = 0;
  let theme = null;
  let levelRef = null;
  let quality = 'high';
  let ambient = null;
  let bossDeathAt = -1;
  let fxT = 0;
  let sceneFade = 0;
  let lastScene = '';

  /* ------------------------- 主题 ------------------------- */
  function ensureTheme(game) {
    const themeId = (game.scene === 'title' || game.scene === 'boot') ? 'abyss' : (game.level?.theme || 'sewer');
    const lvl = themeId === 'abyss' && (game.scene === 'title' || game.scene === 'boot')
      ? (LEVELS.find((l) => l.theme === 'abyss') || game.level || LEVELS[0])
      : (game.level || LEVELS[0]);
    if (!theme || theme.id !== themeId || levelRef !== lvl) {
      theme = THEME_BUILDERS[themeId](lvl, ctx);
      levelRef = lvl;
      theme.finishX = game.world?.finishX ?? (lvl.length - 260);
      ambient = makeAmbient(theme, quality);
    }
    if (game.world) theme.finishX = game.world.finishX;
  }

  /* ------------------------- 摄像机 ------------------------- */
  function desiredCamera(game) {
    const scene = game.scene;
    if (scene === 'title' || scene === 'boot') {
      return { x: 120 + time * 18, y: 30 + Math.sin(time * 0.16) * 24 };
    }
    const w = game.world;
    if (!w) return { x: 0, y: 0 };
    const boss = w.boss;
    if ((scene === 'bossIntro' || scene === 'bossDown') && boss) {
      return { x: boss.x - W * 0.46, y: boss.y - H * 0.5 };
    }
    const ct = game.camTarget || { x: 0, y: 0 };
    const p = w.player;
    let x = ct.x, y = ct.y;
    if (p) {
      x += (p.vx || 0) * 0.13;
      y += (p.vy || 0) * 0.05;
    }
    if (scene === 'intro') x += Math.min(140, game.sceneT * 46);
    return { x, y };
  }

  function desiredZoom(game) {
    const scene = game.scene;
    if (scene === 'bossIntro') return 1.06;
    if (scene === 'bossDown') return 1.10;
    if (scene === 'results' || scene === 'victory') return 0.975;
    const p = game.player;
    if (!p) return 1;
    const sp = Math.hypot(p.vx || 0, p.vy || 0);
    let z = 1 + Math.min(0.032, sp * 0.00005);
    if ((p.overdrive || 0) > 0) z += 0.018;
    return z;
  }

  /* ------------------------- 事件 ------------------------- */
  function handleEvent(ev) {
    if (!ev || !ev.type) return;
    switch (ev.type) {
      case 'eat': vfx.emit('eat', ev); break;
      case 'combo': vfx.emit('combo', ev); break;
      case 'spray': vfx.emit('spray', ev); break;
      case 'hurt':
        vfx.emit('hurt', ev);
        break;
      case 'death':
        vfx.emit('death', ev);
        break;
      case 'rivalSpray': vfx.emit('rivalSpray', ev); break;
      case 'rivalEat': vfx.emit('smallEat', ev); break;
      case 'bossHit': vfx.emit('bossHit', ev); break;
      case 'toiletJet': vfx.emit('jet', ev); break;
      case 'bossDrop': vfx.emit('bossDrop', ev); break;
      case 'bossPhase':
        if (ev.phase === 'suck') vfx.shake(0.1);
        else if (ev.phase === 'jets') vfx.flash(0.06, '#9fe8ff');
        break;
      case 'bossDown':
        bossDeathAt = time;
        vfx.emit('bossDown', ev.boss ? { x: ev.boss.x, y: ev.boss.y } : { x: 0, y: 0 });
        break;
      case 'finish': {
        const w = gameRef?.world;
        vfx.emit('finish', { x: w?.finishX ?? 0, y: w ? (w.player?.y ?? 400) : 400 });
        break;
      }
      default: break;
    }
  }

  let gameRef = null;

  /* ------------------------- 世界内容 ------------------------- */
  function drawWorldContent(g, t, quality) {
    const w = g.world;
    if (!w) return;
    const cam = camera;
    const vx0 = cam.x - 260, vx1 = cam.x + W + 260;
    const vy0 = cam.y - 260, vy1 = cam.y + H + 260;

    // 终点门
    if (theme.finishX > vx0 - 300 && theme.finishX < vx1 + 300) {
      drawFinishGate(ctx, theme, cam, t, quality);
    }

    // 障碍
    for (let i = 0; i < w.hazards.length; i++) {
      const h = w.hazards[i];
      if (h.x < vx0 || h.x > vx1 || h.y < vy0 || h.y > vy1) continue;
      drawHazard(ctx, h, t, quality);
    }

    // 食物
    const foods = w.foods;
    for (let i = 0; i < foods.length; i++) {
      const f = foods[i];
      if (f.x < vx0 || f.x > vx1 || f.y < vy0 || f.y > vy1) continue;
      drawFood(ctx, f, t, quality);
    }

    // 对手
    for (let i = 0; i < w.rivals.length; i++) {
      const r = w.rivals[i];
      if (r.x < vx0 || r.x > vx1) continue;
      const pal = rivalPalette(r.color || '#6ff3ff');
      // 对手喷射尾流
      if (r.spraying) drawSprayTrail(ctx, { ...r, r: r.r }, t);
      drawMonster(ctx, r, t, pal, {});
      if (quality !== 'low') {
        ctx.font = '600 15px "PingFang SC","Microsoft YaHei",sans-serif';
        ctx.textAlign = 'center';
        const nw = ctx.measureText(r.name || '').width + 16;
        ctx.fillStyle = 'rgba(4,10,16,.62)';
        rr(ctx, r.x - nw / 2, r.y - r.r - 42, nw, 22, 7);
        ctx.fill();
        ctx.fillStyle = rgba(r.color || '#6ff3ff', 0.9);
        ctx.fillText(r.name || '对手', r.x, r.y - r.r - 26);
        ctx.textAlign = 'left';
      }
    }

    // Boss
    const boss = w.boss;
    if (boss && boss.active) {
      const deadT = boss.dead ? Math.max(0, (bossDeathAt >= 0 ? time - bossDeathAt : 2)) : 0;
      // 吸气粒子
      if (!boss.dead && boss.phase === 'suck') {
        fxT -= 1 / 60;
        if (fxT <= 0) {
          fxT = 0.055;
          const a = Math.random() * TAU;
          const d = 160 + Math.random() * 320;
          vfx.emit('suck', {
            x: boss.mouth.x + Math.cos(a) * d,
            y: boss.mouth.y + Math.sin(a) * d * 0.7,
            tx: boss.mouth.x, ty: boss.mouth.y,
          });
        }
      }
      drawBoss(ctx, boss, t, w.player, deadT, quality);
    }

    // 玩家
    const p = w.player;
    if (p) {
      let alpha = 1;
      if ((p.inv || 0) > 0) alpha = (Math.floor(p.inv * 18) % 2) ? 0.34 : 1;
      // overdrive 光环
      if ((p.overdrive || 0) > 0) {
        const pulse = 0.5 + Math.sin(t * 8) * 0.15;
        drawGlow(ctx, '#ff7ac8', p.x, p.y, p.r * 3.2, 0.22 * pulse);
        drawGlow(ctx, '#ffd76a', p.x, p.y, p.r * 2.1, 0.18 * pulse);
      }
      drawSprayTrail(ctx, p, t);
      ctx.globalAlpha = alpha;
      drawMonster(ctx, p, t, PLAYER_PALETTE, { player: true });
      ctx.globalAlpha = 1;
      // 喷射时的小气泡
      if (p.spraying && quality !== 'low' && Math.random() < 0.06) {
        vfx.emit('bubble', { x: p.x - p.r * 1.4, y: p.y + p.r * 0.3 });
      }
    }
  }

  /* ------------------------- 标题画面内容 ------------------------- */
  function drawTitleContent(t) {
    // 右侧巨大马桶神像剪影
    ctx.save();
    beginLayer(ctx, camera, 0.55, 1, 0, 0);
    ctx.translate(1180, theme.waterTop + 300);
    ctx.globalAlpha = 0.85;
    ctx.save();
    ctx.scale(1.35, 1.35);
    theme.drawLandmark(ctx, { kind: 0, s: 1, v: 0.5, flip: false }, t);
    ctx.restore();
    ctx.restore();
    // 左侧主角水怪（游向标题）
    const hero = {
      x: 330 + Math.sin(t * 0.32) * 46,
      y: 640 + Math.sin(t * 0.8) * 14,
      r: 52, bulk: 0.55, vx: 90, vy: Math.sin(t * 0.8) * 30,
      spraying: false, overdrive: 0, inv: 0, hitFlash: 0, bobSeed: 1.7,
    };
    ctx.save();
    drawGlow(ctx, '#b7ff6a', hero.x, hero.y, 240, 0.10);
    drawMonster(ctx, hero, t, PLAYER_PALETTE, { scale: 1.55, player: true });
    ctx.restore();
    // 标题下的漂浮气泡
    if (quality !== 'low') {
      for (let i = 0; i < 3; i++) {
        const bx = 220 + i * 90 + Math.sin(t * 0.6 + i) * 20;
        const by = 760 - ((t * 30 + i * 90) % 240);
        ctx.strokeStyle = 'rgba(220,255,240,.28)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(bx, by, 3 + i, 0, TAU);
        ctx.stroke();
      }
    }
  }

  /* ------------------------- 后处理 ------------------------- */
  function drawPost(g, dt) {
    const scene = g.scene;
    const w = g.world;
    // 主题色调
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = rgba(theme.gradeColor, theme.id === 'sewer' ? 0.10 : theme.id === 'reef' ? 0.10 : 0.12);
    ctx.fillRect(0, 0, W, H);

    // Boss 战氛围：四周压暗
    const boss = w?.boss;
    if (boss && boss.active && !boss.dead && (scene === 'play' || scene === 'bossIntro')) {
      drawGlow(ctx, '#000000', 0, 0, 700, 0.001);
    }

    // 场景压暗
    let dim = 0;
    if (scene === 'pause') dim = 0.52;
    else if (scene === 'intro') dim = 0.22;
    else if (scene === 'results' || scene === 'gameover') dim = 0.46;
    else if (scene === 'victory') dim = 0.32;
    else if (scene === 'boot') dim = 0.35;
    if (dim > 0) {
      ctx.fillStyle = `rgba(2,3,8,${dim})`;
      ctx.fillRect(0, 0, W, H);
    }

    // 慢镜氛围光
    if (scene === 'bossDown') {
      const k = clamp(g.sceneT / 2.4, 0, 1);
      drawGlow(ctx, '#dff8ff', W * 0.5, H * 0.42, 760, 0.16 * (1 - k * 0.5));
      ctx.fillStyle = `rgba(220,246,255,${0.12 * (1 - k)})`;
      ctx.fillRect(0, 0, W, H);
    }
    if (scene === 'gameover') {
      ctx.fillStyle = 'rgba(60,0,0,.22)';
      ctx.fillRect(0, 0, W, H);
    }

    // 暗角 + 闪光
    vfx.drawScreen(ctx, W, H);
  }

  /* ------------------------- 主绘制 ------------------------- */
  function draw(game, dt) {
    gameRef = game;
    const rawDt = clamp(dt || 0, 0, 0.05);
    const scene = game.scene || 'play';
    const slow = scene === 'bossDown' ? 0.22 : scene === 'gameover' ? 0.35 : (game.dead ? 0.55 : 1);
    const sdt = rawDt * slow;
    time += sdt;

    // 画质同步
    const q = game.quality === 'low' ? 'low' : 'high';
    if (q !== quality) setQuality(q);

    // 场景切换时重置特效
    if (scene !== lastScene) {
      if (scene === 'play' && lastScene === 'title') vfx.reset();
      if (scene === 'intro' || scene === 'play') bossDeathAt = -1;
      lastScene = scene;
    }

    ensureTheme(game);

    // 摄像机
    const camT = desiredCamera(game);
    const lambda = CAM.LAMBDA;
    camera.x = damp(camera.x, camT.x, lambda, rawDt);
    camera.y = damp(camera.y, camT.y, lambda * 0.82, rawDt);
    const zT = desiredZoom(game);
    camera.zoom = damp(camera.zoom, zT, 3.2, rawDt);
    vfx.update(sdt);
    const shake = vfx.shakeAmt + (scene === 'bossDown' ? 0.16 : 0);
    camera.shake = shake;
    camera.x = Math.round(camera.x * 10) / 10;
    camera.y = Math.round(camera.y * 10) / 10;
    if (game) game.camera = camera;
    const sx = (Math.random() - 0.5) * shake * 26;
    const sy = (Math.random() - 0.5) * shake * 26;

    // 环境粒子
    if (ambient) updateAmbient(ambient, camera, sdt, time, theme);

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';

    // 背景
    theme.drawSky(ctx, camera, time);

    // 远景 / 中景 / 地标
    drawTiles(ctx, camera, 0.10, theme.id === 'reef' ? 1500 : 1600, camera.zoom, sx, sy, (c, i) => theme.farTile(c, i));
    drawTiles(ctx, camera, 0.28, theme.id === 'reef' ? 1200 : 1300, camera.zoom, sx, sy, (c, i) => theme.midTile(c, i));
    drawItems(ctx, camera, 0.55, camera.zoom, sx, sy, theme.landmarks, theme.waterTop, 700, (c, it) => theme.drawLandmark(c, it, time));

    // 洞顶（水线上方）
    drawBed(ctx, theme, camera, true, quality);

    // 水体
    beginLayer(ctx, camera, 1, camera.zoom, sx, sy);
    drawWaterBand(ctx, theme, camera);
    drawCaustics(ctx, theme, camera, time, quality);
    drawSurfaceLine(ctx, theme, camera, time);
    ctx.restore();

    // 光柱（屏幕空间）
    drawRays(ctx, theme, camera, time, quality);

    // 近景
    drawItems(ctx, camera, 0.84, camera.zoom, sx, sy, theme.near, theme.waterTop, 500, (c, it) => theme.drawNear(c, it, time));

    // 河床（水线下方）
    drawBed(ctx, theme, camera, false, quality);

    // 环境粒子（背景层）
    drawAmbient(ctx, ambient, camera, time, theme, quality, false);

    // 世界内容
    beginLayer(ctx, camera, 1, camera.zoom, sx, sy);
    drawWorldContent(game, time, quality);
    vfx.draw(ctx, camera);
    ctx.restore();

    // 标题主视觉
    if (scene === 'title' || scene === 'boot') {
      drawTitleContent(time);
    }

    // 前景层
    drawItems(ctx, camera, 1.18, camera.zoom, sx, sy, theme.fg, theme.waterTop, 700, (c, it) => theme.drawFg(c, it, time));

    // 前景环境粒子（贴近镜头，少量）
    drawAmbient(ctx, ambient, camera, time, theme, quality, true);

    // 后处理
    drawPost(game, rawDt);

    // 淡入/淡出（场景切换）
    if (sceneFade > 0.001) {
      ctx.fillStyle = `rgba(2,4,8,${sceneFade})`;
      ctx.fillRect(0, 0, W, H);
    }
  }

  function setQuality(q) {
    quality = q === 'low' ? 'low' : 'high';
    vfx.setQuality(quality);
    if (ambient && theme) ambient = makeAmbient(theme, quality);
  }

  function reset(game) {
    vfx.reset();
    bossDeathAt = -1;
    fxT = 0;
    levelRef = null;
    theme = null;
    const ct = game?.camTarget;
    camera.x = ct?.x ?? 0;
    camera.y = ct?.y ?? 0;
    camera.zoom = 1;
    camera.shake = 0;
    if (game) game.camera = camera;
    ensureTheme(game || { scene: 'play', level: LEVELS[0], world: null });
  }

  function resize() {
    // 逻辑分辨率固定 1600x900，CSS 负责缩放；这里只同步尺寸（若外部改了 canvas 尺寸）
    if (canvas.width !== W || canvas.height !== H) {
      canvas.width = W;
      canvas.height = H;
    }
  }

  return {
    canvas,
    ctx,
    camera,
    draw,
    handleEvent,
    setQuality,
    reset,
    resize,
    get vfx() { return vfx; },
  };
}
