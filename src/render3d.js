// ============================================================================
// render3d.js —— 3D 渲染层（Three.js r149，全局 THREE，正式实现 art3d-dev）
// 契约（docs/ARCH.md §3）：createRenderer(canvas) -> {
//   draw(game, dt), handleEvent(ev), reset(game), setQuality(q),
//   resize(w, h), project(x, y, z), camera }
//
// 坐标映射（ARCH §1）：
//   sim: x=前进、y=向下为正、z=左右
//   three: position.set(sim.z, -sim.y, sim.x)
//   相机：第三人称追尾（玩家后方 1100、上方 150）—— camTarget 是 sim 坐标，取负即 three y。
//
// 性能策略（软件光栅下也要 ≥55fps）：
//   * 每段隧道装饰把几十个几何合并成 1~3 个 Mesh（顶点色），全场景 draw call 极低；
//   * 食物/障碍全部 InstancedMesh（每类 1 个 draw call）；
//   * 粒子单个 THREE.Points；污物块 InstancedMesh；灯光 3 盏（含相机补光）；无阴影。
// ============================================================================
import { TUNNEL, VIEW } from './config.js';
import { clamp, clamp01, damp, lerp, rand, TAU, mulberry32 } from './util.js';
import { createVFX } from './vfx3d.js';
import { FOODS } from './levels.js';

const W = VIEW.W, H = VIEW.H;
const MIDY = (TUNNEL.TOP + TUNNEL.BOTTOM) / 2; // 490
const CENTER3 = -MIDY;                          // 隧道中心 three y
const TR = 392;                                 // 隧道视觉半径
const SEG = 900;                                // 装饰段长度

/* ========================================================================== */
/* 程序化贴图（Canvas，≤256×256）                                              */
/* ========================================================================== */
const TEX = {};

function canvasTex(w, h, draw, opt = {}) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d');
  draw(g, w, h);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = opt.clampS ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
  t.wrapT = opt.clampT ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
  if (opt.repeat) t.repeat.set(opt.repeat[0], opt.repeat[1]);
  t.encoding = THREE.sRGBEncoding;
  t.anisotropy = 1;
  return t;
}

function texGlow() {
  if (TEX.glow) return TEX.glow;
  TEX.glow = canvasTex(128, 128, (g, w) => {
    const grd = g.createRadialGradient(w / 2, w / 2, 0, w / 2, w / 2, w / 2);
    grd.addColorStop(0, 'rgba(255,255,255,1)');
    grd.addColorStop(0.32, 'rgba(255,255,255,.55)');
    grd.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grd;
    g.fillRect(0, 0, w, w);
  }, { clampS: true, clampT: true });
  return TEX.glow;
}

/* 侧视远景幕布贴图：横向墙面 + 纵向明暗渐变（比内壁贴图亮一档） */
function texSideBack(id) {
  const key = 'side' + id;
  if (TEX[key]) return TEX[key];
  const base = id === 'sewer' ? '#4a5c34' : id === 'reef' ? '#1f6b80' : '#4a3268';
  const hi = id === 'sewer' ? '#687d45' : id === 'reef' ? '#2f8ba6' : '#66468a';
  const lo = id === 'sewer' ? '#1d2714' : id === 'reef' ? '#0d303c' : '#1e1430';
  TEX[key] = canvasTex(256, 256, (g, w, h) => {
    const grad = g.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, hi);
    grad.addColorStop(0.45, base);
    grad.addColorStop(1, lo);
    g.fillStyle = grad;
    g.fillRect(0, 0, w, h);
    const rng = mulberry32(id === 'sewer' ? 77 : id === 'reef' ? 88 : 99);
    // 横向管线/砖缝
    g.strokeStyle = 'rgba(0,0,0,0.22)';
    g.lineWidth = 4;
    for (let y = 20; y < h; y += 48) {
      g.beginPath(); g.moveTo(0, y); g.lineTo(w, y + rng.range(-4, 4)); g.stroke();
    }
    // 高光斑 / 苔藓块
    for (let i = 0; i < 46; i++) {
      g.globalAlpha = 0.08 + rng() * 0.14;
      g.fillStyle = rng() < 0.5 ? hi : lo;
      g.fillRect(rng() * w, rng() * h, 6 + rng() * 34, 4 + rng() * 18);
    }
    g.globalAlpha = 1;
  }, { clampS: true, clampT: true });
  return TEX[key];
}

/* 水流方向箭头贴图（横向可平铺） */
function texFlowArrows() {
  if (TEX.flowArrows) return TEX.flowArrows;
  TEX.flowArrows = canvasTex(128, 64, (g, w, h) => {
    g.clearRect(0, 0, w, h);
    g.fillStyle = '#ffffff';
    for (let i = 0; i < 2; i++) {
      const x0 = 8 + i * 56;
      g.globalAlpha = 0.95;
      g.beginPath();
      g.moveTo(x0, h * 0.5);
      g.lineTo(x0 + 24, h * 0.2);
      g.lineTo(x0 + 48, h * 0.5);
      g.lineTo(x0 + 24, h * 0.8);
      g.closePath();
      g.fill();
    }
    g.globalAlpha = 1;
  }, { clampT: true });
  return TEX.flowArrows;
}

function texWall(id) {
  if (TEX['wall' + id]) return TEX['wall' + id];
  const base = id === 'sewer' ? '#2e3d24' : id === 'reef' ? '#123842' : '#2c1d45';
  const palette = id === 'sewer' ? ['#36461f', '#4e6030', '#263016', '#5e4a24']
    : id === 'reef' ? ['#1a5666', '#2a7698', '#103844', '#368a90']
      : ['#3e2a60', '#523a78', '#241634', '#5e4630'];
  TEX['wall' + id] = canvasTex(256, 256, (g, w, h) => {
    g.fillStyle = base;
    g.fillRect(0, 0, w, h);
    const rng = mulberry32(id === 'sewer' ? 1337 : id === 'reef' ? 4242 : 9091);
    for (let i = 0; i < 800; i++) {
      g.globalAlpha = 0.10 + rng() * 0.20;
      g.fillStyle = palette[(rng() * palette.length) | 0];
      const s = 2 + rng() * 16;
      g.fillRect(rng() * w, rng() * h, s, s);
    }
    g.globalAlpha = 1;
    if (id === 'sewer') {
      g.strokeStyle = 'rgba(12,20,10,.55)'; g.lineWidth = 3;
      for (let y = 0; y <= h; y += 64) { g.beginPath(); g.moveTo(0, y); g.lineTo(w, y); g.stroke(); }
      g.strokeStyle = 'rgba(90,120,50,.26)'; g.lineWidth = 2;
      for (let y = 32; y <= h; y += 64) { g.beginPath(); g.moveTo(0, y); g.lineTo(w, y); g.stroke(); }
      for (let i = 0; i < 44; i++) {
        const x = rng() * w, y = rng() * h, len = 20 + rng() * 90;
        const grd = g.createLinearGradient(x, y, x, y + len);
        grd.addColorStop(0, 'rgba(110,150,40,.24)');
        grd.addColorStop(1, 'rgba(60,90,20,0)');
        g.fillStyle = grd;
        g.fillRect(x, y, 2 + rng() * 7, len);
      }
      for (let i = 0; i < 9; i++) {
        g.fillStyle = 'rgba(120,72,32,.18)';
        g.beginPath(); g.ellipse(rng() * w, rng() * h, 10 + rng() * 40, 6 + rng() * 18, rng() * 3, 0, TAU); g.fill();
      }
    } else if (id === 'reef') {
      for (let i = 0; i < 24; i++) {
        g.globalAlpha = 0.2 + rng() * 0.3;
        g.fillStyle = palette[(rng() * palette.length) | 0];
        g.beginPath(); g.arc(rng() * w, rng() * h, 6 + rng() * 26, 0, TAU); g.fill();
      }
      g.globalAlpha = 1;
      for (let i = 0; i < 60; i++) {
        g.fillStyle = 'rgba(160,240,220,.25)';
        g.beginPath(); g.arc(rng() * w, rng() * h, 1 + rng() * 2.4, 0, TAU); g.fill();
      }
      g.strokeStyle = 'rgba(20,60,70,.5)'; g.lineWidth = 2;
      for (let y = 0; y <= h; y += 86) { g.beginPath(); g.moveTo(0, y); g.lineTo(w, y); g.stroke(); }
    } else {
      g.strokeStyle = 'rgba(20,10,32,.7)'; g.lineWidth = 4;
      for (let y = 0; y <= h; y += 64) { g.beginPath(); g.moveTo(0, y); g.lineTo(w, y); g.stroke(); }
      for (let row = 0, y = 0; y < h; y += 64, row++) {
        const off = row % 2 ? 32 : 0;
        for (let x = off; x <= w; x += 64) { g.beginPath(); g.moveTo(x, y); g.lineTo(x, y + 64); g.stroke(); }
      }
      g.strokeStyle = 'rgba(210,170,70,.22)'; g.lineWidth = 1.5;
      for (let i = 0; i < 18; i++) {
        const x = rng() * w, y = rng() * h;
        g.beginPath(); g.moveTo(x, y); g.lineTo(x + rng() * 26 - 13, y + 14 + rng() * 14); g.stroke();
      }
    }
  });
  return TEX['wall' + id];
}

function texGrid() {
  if (TEX.grid) return TEX.grid;
  TEX.grid = canvasTex(128, 128, (g, w, h) => {
    g.clearRect(0, 0, w, h);
    g.strokeStyle = 'rgba(120,245,255,.9)';
    g.lineWidth = 2;
    g.shadowColor = 'rgba(120,245,255,.9)';
    g.shadowBlur = 6;
    for (let i = 0; i <= 8; i++) {
      const p = (i / 8) * w;
      g.beginPath(); g.moveTo(p, 0); g.lineTo(p, h); g.stroke();
      g.beginPath(); g.moveTo(0, p); g.lineTo(w, p); g.stroke();
    }
    g.lineWidth = 6;
    g.strokeRect(3, 3, w - 6, h - 6);
  });
  return TEX.grid;
}

function texSignAtlas() {
  if (TEX.atlas) return TEX.atlas;
  TEX.atlas = canvasTex(256, 256, (g, w, h) => {
    g.clearRect(0, 0, w, h);
    const cells = [['生鲜', '#ff7ac8'], ['特价', '#6ff3ff'], ['鱼', '#b7ff6a'], ['鲜', '#ffd76a']];
    for (let i = 0; i < 4; i++) {
      const cx = (i % 2) * 128, cy = ((i / 2) | 0) * 128;
      g.save();
      g.translate(cx, cy);
      g.fillStyle = 'rgba(6,12,16,.94)';
      g.fillRect(5, 9, 118, 110);
      g.strokeStyle = cells[i][1]; g.lineWidth = 5;
      g.shadowColor = cells[i][1]; g.shadowBlur = 12;
      g.strokeRect(9, 13, 110, 102);
      g.font = 'bold 58px "PingFang SC", "Heiti SC", "Microsoft YaHei", sans-serif';
      g.textAlign = 'center'; g.textBaseline = 'middle';
      g.shadowBlur = 18; g.fillStyle = cells[i][1];
      g.fillText(cells[i][0], 64, 66);
      g.shadowBlur = 4; g.fillStyle = 'rgba(255,255,255,.92)';
      g.fillText(cells[i][0], 64, 66);
      g.restore();
    }
  }, { clampS: true, clampT: true });
  return TEX.atlas;
}

function texSpiral() {
  if (TEX.spiral) return TEX.spiral;
  TEX.spiral = canvasTex(256, 256, (g, w, h) => {
    g.clearRect(0, 0, w, h);
    g.translate(w / 2, h / 2);
    g.strokeStyle = 'rgba(255,255,255,.92)';
    g.shadowColor = 'rgba(120,240,255,.9)';
    g.shadowBlur = 10;
    for (let arm = 0; arm < 3; arm++) {
      g.beginPath();
      for (let i = 0; i < 90; i++) {
        const a = (i / 90) * Math.PI * 3.2 + (arm * TAU) / 3;
        const r = 6 + (i / 90) * 112;
        const x = Math.cos(a) * r, y = Math.sin(a) * r;
        if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
      }
      g.stroke();
    }
  }, { clampS: true, clampT: true });
  return TEX.spiral;
}

function texFlow(id) {
  const key = 'flow' + id;
  if (TEX[key]) return TEX[key];
  const base = id === 'sewer' ? 'rgba(10,22,10,.85)' : id === 'reef' ? 'rgba(6,24,32,.85)' : 'rgba(20,10,32,.85)';
  const streak = id === 'sewer' ? 'rgba(160,230,90,.9)' : id === 'reef' ? 'rgba(110,240,255,.9)' : 'rgba(220,180,95,.9)';
  TEX[key] = canvasTex(256, 256, (g, w, h) => {
    g.fillStyle = base;
    g.fillRect(0, 0, w, h);
    const rng = mulberry32(777);
    for (let i = 0; i < 130; i++) {
      g.globalAlpha = 0.06 + rng() * 0.22;
      g.fillStyle = streak;
      g.fillRect(rng() * w, rng() * h, 8 + rng() * 110, 1 + rng() * 3);
    }
    g.globalAlpha = 1;
  });
  return TEX[key];
}

/* ---------------------------- 打码马赛克贴图（64） ---------------------------- */
function texMosaic() {
  if (TEX.mosaic) return TEX.mosaic;
  TEX.mosaic = canvasTex(64, 64, (g, w, h) => {
    g.clearRect(0, 0, w, h);
    const cols = ['#111111', '#2a2a2a', '#3a3a3a', '#0a0a0a', '#454545'];
    const n = 6, cw = w / n, ch = h / n;
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        g.fillStyle = cols[(x * 3 + y * 5 + ((x * y) % 3)) % cols.length];
        g.fillRect(x * cw + 1, y * ch + 1, cw - 2, ch - 2);
      }
    }
    // 两个彩色像素，增加「像素马赛克」喜剧感
    g.fillStyle = '#ff5a3c'; g.fillRect(cw + 2, ch * 2 + 2, cw - 5, ch - 5);
    g.fillStyle = '#6ff3ff'; g.fillRect(cw * 4 + 2, ch * 4 + 2, cw - 5, ch - 5);
  }, { clampS: true, clampT: true });
  return TEX.mosaic;
}

/* ---------------------------- 水面程序化贴图（≤256） ---------------------------- */
function texWaterBase(id) {
  const key = 'wb' + id;
  if (TEX[key]) return TEX[key];
  const cfg = THEMES[id] || THEMES.sewer;
  const base = '#' + new THREE.Color(cfg.water).getHexString();
  const hi = '#' + new THREE.Color(cfg.waterHi).getHexString();
  TEX[key] = canvasTex(256, 256, (g, w, h) => {
    g.fillStyle = base;
    g.fillRect(0, 0, w, h);
    const rng = mulberry32(id === 'reef' ? 5150 : id === 'abyss' ? 6160 : 7170);
    // 横向水波
    for (let i = 0; i < 64; i++) {
      const y = rng() * h;
      g.globalAlpha = 0.05 + rng() * 0.14;
      g.strokeStyle = hi;
      g.lineWidth = 1 + rng() * 2.4;
      g.beginPath();
      for (let x = 0; x <= w; x += 16) {
        const yy = y + Math.sin(x * 0.05 + i * 1.7) * 3 + Math.sin(x * 0.013 + i) * 5;
        if (x === 0) g.moveTo(x, yy); else g.lineTo(x, yy);
      }
      g.stroke();
    }
    // 泡沫/反光点
    for (let i = 0; i < 90; i++) {
      g.globalAlpha = 0.1 + rng() * 0.32;
      g.fillStyle = hi;
      g.beginPath();
      g.arc(rng() * w, rng() * h, 1 + rng() * 2.8, 0, TAU);
      g.fill();
    }
    g.globalAlpha = 1;
  });
  return TEX[key];
}

function texWaterShimmer(id) {
  const key = 'ws' + id;
  if (TEX[key]) return TEX[key];
  const cfg = THEMES[id] || THEMES.sewer;
  const hi = '#' + new THREE.Color(cfg.waterHi).getHexString();
  TEX[key] = canvasTex(256, 256, (g, w, h) => {
    g.clearRect(0, 0, w, h);
    const rng = mulberry32(id === 'reef' ? 8181 : id === 'abyss' ? 9191 : 6262);
    g.strokeStyle = hi;
    g.shadowColor = hi;
    g.shadowBlur = 6;
    // 高光波纹
    for (let i = 0; i < 26; i++) {
      g.globalAlpha = 0.10 + rng() * 0.30;
      g.lineWidth = 1 + rng() * 2;
      const y = rng() * h;
      g.beginPath();
      for (let x = 0; x <= w; x += 18) {
        const yy = y + Math.sin(x * 0.08 + i * 2.1) * 4;
        if (x === 0) g.moveTo(x, yy); else g.lineTo(x, yy);
      }
      g.stroke();
    }
    // 闪光点
    g.shadowBlur = 10;
    for (let i = 0; i < 46; i++) {
      g.globalAlpha = 0.25 + rng() * 0.6;
      g.fillStyle = '#ffffff';
      const s = 0.6 + rng() * 2.2;
      g.fillRect(rng() * w, rng() * h, s, s);
    }
    g.globalAlpha = 1;
  });
  return TEX[key];
}

/* ---------------------------- 第一人称泳镜/糊屎贴图 ---------------------------- */
function texGoggles() {
  if (TEX.goggles) return TEX.goggles;
  TEX.goggles = canvasTex(512, 288, (g, w, h) => {
    g.clearRect(0, 0, w, h);
    // 边缘暗角（泳镜镜片外是黑的）
    const grad = g.createRadialGradient(w / 2, h * 0.5, w * 0.16, w / 2, h * 0.5, w * 0.62);
    grad.addColorStop(0, 'rgba(0,0,0,0)');
    grad.addColorStop(0.72, 'rgba(2,8,6,0.55)');
    grad.addColorStop(1, 'rgba(1,4,3,0.97)');
    g.fillStyle = grad;
    g.fillRect(0, 0, w, h);
    // 泳镜硅胶框
    g.strokeStyle = 'rgba(6,14,11,0.9)';
    g.lineWidth = 14;
    g.beginPath(); g.ellipse(w * 0.5, h * 0.5, w * 0.47, h * 0.46, 0, 0, Math.PI * 2); g.stroke();
    g.strokeStyle = 'rgba(30,52,44,0.5)';
    g.lineWidth = 3;
    g.beginPath(); g.ellipse(w * 0.5, h * 0.5, w * 0.45, h * 0.43, 0, 0, Math.PI * 2); g.stroke();
    // 镜片水珠 / 划痕
    const rng = mulberry32(4242);
    for (let i = 0; i < 30; i++) {
      g.globalAlpha = 0.05 + rng() * 0.1;
      g.fillStyle = '#dfffe8';
      g.beginPath();
      g.arc(rng() * w, rng() * h, 2 + rng() * 9, 0, Math.PI * 2);
      g.fill();
    }
    for (let i = 0; i < 8; i++) {
      g.globalAlpha = 0.05 + rng() * 0.08;
      g.strokeStyle = '#eafff0';
      g.lineWidth = 1 + rng() * 1.5;
      const x0 = rng() * w;
      g.beginPath(); g.moveTo(x0, 0); g.lineTo(x0 + (rng() - 0.5) * 90, h); g.stroke();
    }
    g.globalAlpha = 1;
  }, { clampS: true, clampT: true });
  return TEX.goggles;
}

function texLensSplat() {
  if (TEX.lensSplat) return TEX.lensSplat;
  TEX.lensSplat = canvasTex(512, 288, (g, w, h) => {
    g.clearRect(0, 0, w, h);
    const rng = mulberry32(9137);
    const cols = ['rgba(58,48,16,0.9)', 'rgba(36,30,10,0.92)', 'rgba(30,44,14,0.85)', 'rgba(70,56,20,0.8)'];
    for (let i = 0; i < 16; i++) {
      const x = w * (0.15 + rng() * 0.7), y = h * (0.15 + rng() * 0.7);
      const r = 20 + rng() * 70;
      g.fillStyle = cols[(rng() * cols.length) | 0];
      g.beginPath(); g.ellipse(x, y, r, r * (0.6 + rng() * 0.6), rng() * 3, 0, Math.PI * 2); g.fill();
      // 滴挂
      if (rng() < 0.5) {
        g.fillRect(x - 3, y, 6, 30 + rng() * 60);
      }
    }
    g.globalAlpha = 1;
  }, { clampS: true, clampT: true });
  return TEX.lensSplat;
}

/* ========================================================================== */
/* 共享几何 + 合并工具                                                         */
/* ========================================================================== */
const GEO = {};
function geoSph() { if (!GEO.sph) GEO.sph = new THREE.SphereGeometry(1, 12, 9); return GEO.sph; }
function geoBox() { if (!GEO.box) GEO.box = new THREE.BoxGeometry(1, 1, 1); return GEO.box; }
function geoCone() { if (!GEO.cone) GEO.cone = new THREE.ConeGeometry(1, 1, 7); return GEO.cone; }
function geoIco() { if (!GEO.ico) GEO.ico = new THREE.IcosahedronGeometry(1, 0); return GEO.ico; }
function geoPlane() { if (!GEO.plane) GEO.plane = new THREE.PlaneGeometry(1, 1); return GEO.plane; }
function geoCircle() { if (!GEO.circle) GEO.circle = new THREE.CircleGeometry(1, 24); return GEO.circle; }
function geoCyli() { if (!GEO.cyli) GEO.cyli = new THREE.CylinderGeometry(1, 1, 1, 10); return GEO.cyli; }
function geoPipe() { if (!GEO.pipe) GEO.pipe = new THREE.CylinderGeometry(1, 1, 1, 9, 1, false); return GEO.pipe; }
function geoRib() { if (!GEO.rib) GEO.rib = new THREE.TorusGeometry(TR - 24, 17, 6, 26); return GEO.rib; }
function geoTorus(r, tube, seg = 5, rad = 16) {
  const key = 't' + r + '_' + tube + '_' + seg + '_' + rad;
  if (!GEO[key]) GEO[key] = new THREE.TorusGeometry(r, tube, seg, rad);
  return GEO[key];
}
function geoCapsule(r, len, cap = 4, rad = 9) {
  const key = 'c' + r + '_' + len + '_' + cap + '_' + rad;
  if (!GEO[key]) GEO[key] = new THREE.CapsuleGeometry(r, len, cap, rad);
  return GEO[key];
}

const _dummy = new THREE.Object3D();
function M(x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1) {
  _dummy.position.set(x, y, z);
  _dummy.rotation.set(rx, ry, rz);
  _dummy.scale.set(sx, sy, sz);
  _dummy.updateMatrix();
  return _dummy.matrix;
}

/** 把一堆几何按矩阵 + 顶点色合并成一个 BufferGeometry（减少 draw call 的利器） */
function createKit() {
  const pos = [], nor = [], col = [], uv = [];
  const c = new THREE.Color();
  return {
    add(geo, matrix, color, uvRect) {
      const g = geo.index ? geo.toNonIndexed() : geo.clone();
      g.applyMatrix4(matrix);
      const p = g.attributes.position.array;
      const n = g.attributes.normal.array;
      const u = g.attributes.uv ? g.attributes.uv.array : null;
      c.set(color ?? 0xffffff);
      for (let i = 0; i < p.length; i += 3) {
        pos.push(p[i], p[i + 1], p[i + 2]);
        nor.push(n[i], n[i + 1], n[i + 2]);
        col.push(c.r, c.g, c.b);
      }
      if (u) {
        if (uvRect) {
          const [u0, v0, u1, v1] = uvRect;
          for (let i = 0; i < u.length; i += 2) {
            uv.push(u0 + u[i] * (u1 - u0), v0 + u[i + 1] * (v1 - v0));
          }
        } else {
          for (let i = 0; i < u.length; i++) uv.push(u[i]);
        }
      } else {
        const vc = (p.length / 3) * 2;
        for (let i = 0; i < vc; i++) uv.push(0);
      }
      g.dispose();
      return this;
    },
    geo() {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
      g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
      g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
      g.computeBoundingSphere();
      g.userData.owned = true;
      return g;
    },
    build(material) { return new THREE.Mesh(this.geo(), material); },
    get empty() { return pos.length === 0; },
    get vertices() { return pos.length / 3; },
  };
}

function crossPoint(angle, r) {
  return { x: Math.cos(angle) * r, y: Math.sin(angle) * r };
}

/* ========================================================================== */
/* 人类游泳选手（低多边形；合并成 7 个 Mesh）                                  */
/* ========================================================================== */
const _swTintCol = new THREE.Color();
const swimMat = new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true, emissive: 0x3d2e22, emissiveIntensity: 1.05 });
const DARK = 0x0b0f14;

/** 人种/肤色映射（[主肤色, 阴影肤色]）与发色映射 —— 与 game.settings 的 key 对齐 */
const SKINS = {
  fair: [0xffe0c4, 0xe8b98f],
  tan: [0xe6b48a, 0xcf9466],
  bronze: [0xc68a5a, 0xa8703f],
  deep: [0x8a5a38, 0x6f452a],
};
const HAIRS = {
  black: 0x181210,
  brown: 0x4a2c18,
  blond: 0xe8c46a,
  red: 0xb8462a,
  silver: 0xd6dde0,
};
const STROKE_KEYS = ['free', 'breast', 'fly', 'back', 'dog'];
const DEFAULT_SETTINGS = { skin: 'tan', hair: 'black', cap: '#ffd76a', brief: '#ff5a1e', stroke: 'free', camera: 'near' };

function colorNum(v, fb) {
  if (typeof v === 'number' && isFinite(v)) return v;
  if (typeof v === 'string') {
    const s = v.trim().replace(/^#/, '');
    const n = parseInt(s, 16);
    if (isFinite(n)) return n;
  }
  return fb;
}

/** 把 game.settings 归一化成渲染层能直接用的样式对象（缺省/非法值都兜底） */
function normalizeSettings(src) {
  const s = src || {};
  return {
    skin: SKINS[s.skin] ? s.skin : DEFAULT_SETTINGS.skin,
    hair: HAIRS[s.hair] != null ? s.hair : DEFAULT_SETTINGS.hair,
    cap: colorNum(s.cap, colorNum(DEFAULT_SETTINGS.cap, 0x6ff3ff)),
    brief: colorNum(s.brief, colorNum(DEFAULT_SETTINGS.brief, 0xff5a1e)),
    stroke: STROKE_KEYS.indexOf(s.stroke) >= 0 ? s.stroke : DEFAULT_SETTINGS.stroke,
    camera: ['far', 'fp', 'side'].includes(s.camera) ? s.camera : 'near',
  };
}

function styleKeyOf(s) { return `${s.skin}|${s.hair}|${s.cap}|${s.brief}`; }

/** 不同泳姿的躯干基准俯仰角（three 里负值 = 抬头） */
function strokePitch(stroke) {
  return stroke === 'back' ? -0.10 : stroke === 'dog' ? -0.55
    : stroke === 'breast' ? -0.42 : stroke === 'fly' ? -0.28 : -0.34;
}


function createSwimmer(opts = {}) {
  // —— 可自定义外观：皮肤/发色/泳帽/泳裤（兼容旧调用 opts.color / opts.hair 数字色）——
  const skinKey = SKINS[opts.skin] ? opts.skin : DEFAULT_SETTINGS.skin;
  const SKIN = SKINS[skinKey][0];
  const SKIN2 = SKINS[skinKey][1];
  const cap = colorNum(opts.cap != null ? opts.cap : opts.color, 0x6ff3ff);
  const brief = colorNum(opts.brief, 0xff5a1e);
  const hairKey = typeof opts.hair === 'string' && HAIRS[opts.hair] != null ? HAIRS[opts.hair] : null;
  const hairCol = hairKey != null ? hairKey : colorNum(opts.hair, 0x1d1512);
  const bodyMat = opts.material || swimMat; // 预览可用更亮的材质
  const root = new THREE.Group();
  const body = new THREE.Group();
  root.add(body);

  // 静态上半身：胯/肩/脖/头/泳帽/泳镜带（泳裤拆成独立 mesh 方便磨损/消失）
  const kit = createKit();
  kit.add(geoCapsule(19, 16, 4, 9), M(0, 0, 1, Math.PI / 2, 0, 0, 1.16, 1, 0.9), SKIN2);
  kit.add(geoSph(), M(-26, 3, 60, 0, 0, 0, 7.0, 6.0, 6.4), SKIN); // 肩头
  kit.add(geoSph(), M(26, 3, 60, 0, 0, 0, 7.0, 6.0, 6.4), SKIN);
  kit.add(geoCapsule(9, 10, 3, 8), M(0, 3, 76, Math.PI / 2, 0, 0), SKIN2);
  const upper = kit.build(bodyMat);
  body.add(upper);

  // 头单独成 mesh（第一人称时可隐藏，避免挡住镜头）
  const headKit = createKit();
  headKit.add(geoSph(), M(0, 5, 94, 0, 0, 0, 10.2, 10.4, 10.6), SKIN);
  headKit.add(geoSph(), M(0, 6.0, 90.5, 0, 0, 0, 10.5, 10.3, 10.2), hairCol);
  headKit.add(geoSph(), M(0, 13.6, 90, 0, 0, 0, 9.6, 4.8, 9.6), hairCol);
  headKit.add(geoTorus(12.4, 2.1, 5, 14), M(0, 6, 94, Math.PI / 2, 0, 0), DARK);
  headKit.add(geoSph(), M(0, 12.6, 92, 0, 0, 0, 10.3, 5.4, 10.3), cap);
  headKit.add(geoTorus(13.0, 2.6, 4, 16), M(0, 8.2, 92, Math.PI / 2, 0, 0), cap);
  headKit.add(geoSph(), M(-4.4, 4.6, 103.2, 0, 0, 0, 2.3, 1.9, 1.1), 0x9fe8ff);
  headKit.add(geoSph(), M(4.4, 4.6, 103.2, 0, 0, 0, 2.3, 1.9, 1.1), 0x9fe8ff);
  const headMesh = headKit.build(bodyMat);
  body.add(headMesh);
  const headAnchor = new THREE.Object3D();
  headAnchor.position.set(0, 7, 96);
  body.add(headAnchor);

  /* ---------------- 泳裤：独立 mesh + 破洞毛边 + 打码块 ---------------- */
  const briefKit = createKit();
  briefKit.add(geoCapsule(21, 20, 4, 9), M(0, 0, 4, Math.PI / 2, 0, 0, 1.14, 1, 0.96), brief);
  briefKit.add(geoSph(), M(-11, 2, -13, 0, 0, 0, 0.85, 0.9, 0.8), brief);
  briefKit.add(geoSph(), M(11, 2, -13, 0, 0, 0, 0.85, 0.9, 0.8), brief);
  const briefMesh = briefKit.build(bodyMat);
  body.add(briefMesh);
  // 破洞（深色洞 + 毛边尖刺）：合并成 1 个 mesh，按 wear 用 drawRange 逐个出现
  const tornKit = createKit();
  const holeCums = [];
  // 洞尽量开在背面/侧面（第三人称镜头看得到），带毛边尖刺
  const holeDefs = [
    [-14, 8, -22, 0.3, 0.1], [12, -6, -23, -0.3, 0.1], [0, 15, -19, 0, 0.4],
    [-6, -14, -21, 0, -0.4], [18, 13, -12, -0.5, 0.2], [-19, -9, -11, 0.5, 0.2],
    [4, 4, -25, 0.1, 0.2], [-2, 18, -10, 0.2, 0.5],
  ];
  for (let i = 0; i < holeDefs.length; i++) {
    const h = holeDefs[i];
    const hx = h[0], hy = h[1], hz = h[2], ex = h[3], ey = h[4];
    tornKit.add(geoSph(), M(hx, hy, hz, ex, ey, 0, 6.8, 5.6, 2.6), 0x080603);
    tornKit.add(geoCone(), M(hx + 4.5, hy + 1.5, hz + 0.6, 0, 0, -1.1, 1.1, 4.2, 1.1), 0x2a2214);
    tornKit.add(geoCone(), M(hx - 4, hy - 2.5, hz + 0.6, 1.4, 0, 1.1, 1.2, 4.6, 1.2), 0x231c10);
    tornKit.add(geoCone(), M(hx + 1, hy - 5, hz + 0.5, 1.9, 0, 0.2, 1.0, 3.8, 1.0), 0x1c160c);
    holeCums.push(tornKit.vertices);
  }
  const tornMesh = tornKit.build(bodyMat);
  tornMesh.visible = false;
  tornMesh.frustumCulled = false;
  body.add(tornMesh);
  // 打码块：像素马赛克 sprite（始终朝向镜头，喜剧感，不做色情）
  const censorMat = new THREE.SpriteMaterial({ map: texMosaic(), transparent: true, opacity: 0.97, depthWrite: false });
  const censor = new THREE.Sprite(censorMat);
  censor.scale.set(54, 42, 1);
  censor.position.set(0, 0, -26);
  censor.visible = false;
  body.add(censor);

  // 躯干（bulk 缩放用独立 mesh）
  const torso = new THREE.Mesh(withColor(geoCapsule(18, 58, 4, 10), SKIN), bodyMat);
  torso.rotation.x = Math.PI / 2;
  torso.position.set(0, 0, 32);
  torso.scale.set(1.18, 1, 0.86);
  body.add(torso);

  // 腹部
  const belly = new THREE.Mesh(withColor(geoSph(), SKIN), bodyMat);
  belly.position.set(0, -13, 22);
  belly.scale.set(1.15, 0.82, 1.2);
  body.add(belly);

  // 手臂（上臂+前臂+手 合并）
  // 玩家手臂单独一份材质（第一人称时可调透明度，防止糊屏）
  const armMat = opts.fpArms ? bodyMat.clone() : bodyMat;
  if (opts.fpArms) { armMat.transparent = true; armMat.opacity = 1; }
  function makeArm(side) {
    const k = createKit();
    k.add(geoCapsule(7, 30, 3, 8), M(0, 0, 22, Math.PI / 2, 0, 0), SKIN);
    k.add(geoCapsule(6, 26, 3, 8), M(0, -2, 52, Math.PI / 2 - 0.25, 0, 0), SKIN2);
    k.add(geoSph(), M(0, -5, 74, 0, 0, 0, 3.6, 2.6, 4.0), SKIN);
    const m = k.build(armMat);
    m.position.set(25 * side, 3, 62);
    m.rotation.y = 0.3 * side;
    m.userData.side = side;
    body.add(m);
    return m;
  }
  const armL = makeArm(-1);
  const armR = makeArm(1);

  // 腿（大腿+小腿+脚 合并；脚尖朝后指向镜头）
  function makeLeg(side) {
    const k = createKit();
    // 大腿：向后略向下
    k.add(geoCapsule(9, 30, 3, 8), M(0, -2, -25, Math.PI / 2 + 0.08, 0, 0), SKIN);
    // 小腿：微微弯曲，向后伸展（不直戳镜头）
    k.add(geoCapsule(6.2, 26, 3, 8), M(0, -9, -56, Math.PI / 2 + 0.34, 0, 0), SKIN2);
    // 脚：脚掌朝后
    k.add(geoBox(), M(0, -20, -72, 0.5, 0, 0, 12, 6, 18), SKIN2);
    const m = k.build(bodyMat);
    m.position.set(13 * side, 0, -8);
    body.add(m);
    return m;
  }
  const legL = makeLeg(-1);
  const legR = makeLeg(1);

  /* ---------------- 沾屎污渍贴片（随喷射累计变多；每关重置） ---------------- */
  const grimeBrownMat = new THREE.MeshLambertMaterial({
    vertexColors: true, transparent: true, opacity: 0, depthWrite: false,
    emissive: 0x1a1408, emissiveIntensity: 0.9,
  });
  const grimeGreenMat = new THREE.MeshLambertMaterial({
    vertexColors: true, transparent: true, opacity: 0, depthWrite: false,
    emissive: 0x121c08, emissiveIntensity: 0.9,
  });
  const grimeMeshes = [];
  function addGrime(parent, entries) {
    const kb = createKit();
    const kg = createKit();
    const cumB = [];
    const cumG = [];
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const isGreen = !!e.green;
      const kit = isGreen ? kg : kb;
      kit.add(geoSph(), M(e.x, e.y, e.z, e.rx || 0, e.ry || 0, e.rz || 0, e.sx, e.sy, e.sz),
        isGreen ? 0x1e2a10 : 0x241a0c);
      (isGreen ? cumG : cumB).push(kit.vertices);
    }
    const mk = (kit, mat, cums) => {
      if (kit.empty) return;
      const m = kit.build(mat);
      m.visible = false;
      m.frustumCulled = false;
      m.userData.cums = cums;
      parent.add(m);
      grimeMeshes.push(m);
    };
    mk(kb, grimeBrownMat, cumB);
    mk(kg, grimeGreenMat, cumG);
  }
  // 躯干/胯/肩（body 局部空间）
  addGrime(body, [
    { x: -19, y: 4, z: 18, sx: 9, sy: 7, sz: 11, ry: 0.4 },
    { x: 18, y: -6, z: 30, sx: 8, sy: 10, sz: 12, ry: -0.3 },
    { x: 2, y: 18, z: 44, sx: 10, sy: 6, sz: 12 },
    { x: -6, y: -19, z: 38, sx: 9, sy: 6, sz: 13 },
    { x: 16, y: 12, z: 54, sx: 7, sy: 7, sz: 10 },
    { x: -17, y: -12, z: 52, sx: 8, sy: 6, sz: 11 },
    { x: 8, y: 17, z: 22, sx: 8, sy: 5, sz: 10, green: true },
    { x: -15, y: 12, z: 56, sx: 7, sy: 6, sz: 9, green: true },
    { x: 5, y: -17, z: 58, sx: 8, sy: 5, sz: 10, green: true },
    { x: -18, y: -2, z: 34, sx: 7, sy: 8, sz: 10, green: true },
  ]);
  // 手臂（arm 局部空间：几何沿 +z）
  addGrime(armL, [
    { x: 4, y: -3, z: 26, sx: 4, sy: 4, sz: 7 },
    { x: -3, y: 2, z: 48, sx: 3.5, sy: 3.5, sz: 6 },
    { x: 1, y: 4, z: 62, sx: 3, sy: 3, sz: 5, green: true },
  ]);
  addGrime(armR, [
    { x: -4, y: -3, z: 26, sx: 4, sy: 4, sz: 7 },
    { x: 3, y: 2, z: 48, sx: 3.5, sy: 3.5, sz: 6 },
    { x: -1, y: 4, z: 62, sx: 3, sy: 3, sz: 5, green: true },
  ]);
  // 腿（leg 局部空间：几何沿 -z）
  addGrime(legL, [
    { x: 4, y: -6, z: -34, sx: 5, sy: 5, sz: 9 },
    { x: -4, y: -8, z: -56, sx: 4, sy: 4, sz: 8 },
    { x: 2, y: 4, z: -44, sx: 4, sy: 4, sz: 7, green: true },
  ]);
  addGrime(legR, [
    { x: -4, y: -6, z: -34, sx: 5, sy: 5, sz: 9 },
    { x: 4, y: -8, z: -56, sx: 4, sy: 4, sz: 8 },
    { x: -2, y: 4, z: -44, sx: 4, sy: 4, sz: 7, green: true },
  ]);

  // 光晕
  const auraMat = new THREE.SpriteMaterial({
    map: texGlow(), color: cap, transparent: true, opacity: 0.16,
    blending: THREE.AdditiveBlending, depthWrite: false,
  });
  const aura = new THREE.Sprite(auraMat);
  aura.scale.set(74, 58, 1);
  aura.position.set(0, 0, 16);
  body.add(aura);

  // 喷射光点（玩家专用）
  const jetGlowMat = new THREE.SpriteMaterial({
    map: texGlow(), color: 0xb7ff6a, transparent: true, opacity: 0,
    blending: THREE.AdditiveBlending, depthWrite: false,
  });
  const jetGlow = new THREE.Sprite(jetGlowMat);
  jetGlow.scale.set(74, 74, 1);
  jetGlow.position.set(0, 2, -24);
  body.add(jetGlow);
  const nozzle = new THREE.Object3D();
  nozzle.position.set(0, 2, -28);
  body.add(nozzle);

  const phase = opts.phase ?? Math.random() * 6.28;
  const _armTip = new THREE.Vector3();

  /* ------------------------- 五种泳姿姿态计算 ------------------------- */
  // 姿态字段：a*=手臂、l*=腿、b*=身体（弧度）。切换泳姿时对两套姿态做平滑插值。
  const poseCur = {};
  const posePrev = {};
  function zeroPose(o) {
    o.alx = o.aly = o.alz = 0; o.arx = o.ary = o.arz = 0;
    o.llx = o.lly = o.llz = 0; o.lrx = o.lry = o.lrz = 0;
    o.bx = o.by = o.bz = 0;
  }

  function computePose(o, stroke, t, spraying, bulk, ph) {
    zeroPose(o);
    const amp = 1 - bulk * 0.2;          // 越胖动作幅度略小
    const spd = spraying ? 1.4 : 1;      // 喷射时划水更快
    const tt = t + ph;
    switch (stroke) {
      case 'breast': {
        // 蛙泳：双臂同时前伸 → 外划 → 收手；双腿同时打开 → 蹬夹
        const a = tt * 1.65 * spd;
        const sweep = 0.5 - 0.5 * Math.cos(a);
        const pull = Math.max(0, Math.sin(a - 0.85));
        const ax = (-0.14 + sweep * 0.95 + pull * 0.6) * amp;
        o.alx = ax; o.arx = ax;
        o.aly = -(0.10 + sweep * 1.2) * amp;
        o.ary = (0.10 + sweep * 1.2) * amp;
        o.alz = -0.14; o.arz = 0.14;
        const open = Math.max(0, Math.sin(a + 0.45));
        const kick = Math.max(0, Math.sin(a + 2.5));
        o.lly = open * 0.9 * amp; o.lry = -open * 0.9 * amp;
        o.llx = o.lrx = 0.2 + sweep * 0.2 - kick * 0.4;
        o.llz = 0.05 * (1 - sweep); o.lrz = -0.05 * (1 - sweep);
        o.bx = -0.02 + Math.sin(a * 2) * 0.06;
        o.bz = Math.sin(a) * 0.06 * amp;
        break;
      }
      case 'fly': {
        // 蝶泳：双臂同时大回环（过头 → 下压）+ 海豚腿齐打 + 身体波浪
        const a = tt * 6.2 * spd;
        const cyc = Math.cos(a);
        o.alx = (-0.15 - cyc * 1.3) * amp;
        o.arx = o.alx;
        o.aly = -(0.42 + Math.max(0, cyc) * 0.2);
        o.ary = (0.42 + Math.max(0, cyc) * 0.2);
        o.alz = -0.08; o.arz = 0.08;
        const dolphin = Math.sin(a * 2 + 0.6) * 0.45 * amp;
        o.llx = dolphin; o.lrx = dolphin;
        o.lly = 0.14; o.lry = -0.14;
        o.bx = 0.02 + Math.sin(a + 0.4) * 0.22 * amp;
        o.bz = Math.sin(a * 2) * 0.08 * amp;
        break;
      }
      case 'back': {
        // 仰泳：身体翻转（肚皮朝上，body 绕前进轴转 π）+ 双臂后摆交替 + 腿上下打
        const a = tt * 6.6 * spd;
        const sw = Math.sin(a);
        o.alx = (-0.12 + sw * 1.05) * amp;
        o.arx = (-0.12 - sw * 1.05) * amp;
        o.aly = -0.92 + sw * 0.22;
        o.ary = 0.92 + sw * 0.22;
        o.alz = -0.22; o.arz = 0.22;
        const k = Math.sin(tt * 13.0 * spd);
        o.llx = k * 0.36 * amp; o.lrx = -k * 0.36 * amp;
        o.lly = 0.18; o.lry = -0.18;
        o.bx = -0.05;
        o.bz = Math.PI + sw * 0.14;    // ★ 肚皮朝上
        break;
      }
      case 'dog': {
        // 狗刨：小幅度快速交替刨水 + 腿乱蹬 + 身体左右扭（滑稽感）
        const a = tt * 12.5 * spd;
        o.alx = (-0.06 + Math.sin(a) * 0.5) * amp;
        o.arx = (-0.06 + Math.sin(a + 2.3) * 0.55) * amp;
        o.aly = -0.5 - Math.sin(a) * 0.16;
        o.ary = 0.5 + Math.sin(a + 2.3) * 0.16;
        o.alz = -0.18; o.arz = 0.18;
        o.llx = Math.sin(a * 1.62 + 1.1) * 0.55 * amp;
        o.lrx = Math.sin(a * 1.41 + 3.2) * 0.62 * amp;
        o.lly = Math.sin(a * 1.13) * 0.36 * amp;
        o.lry = -Math.sin(a * 1.27 + 1.7) * 0.36 * amp;
        o.llz = Math.sin(a * 1.51) * 0.18 * amp;
        o.lrz = Math.sin(a * 1.71 + 2.1) * 0.18 * amp;
        o.bx = 0.1 + Math.sin(a * 2.2) * 0.05;
        o.by = Math.sin(a * 0.63) * 0.16 * amp;
        o.bz = Math.sin(a * 1.9) * 0.2 * amp;
        break;
      }
      default: {
        // 自由泳：左右臂交替风车 + 快速打腿 + 身体侧滚
        const a = tt * 7.6 * spd;
        const sw = Math.sin(a);
        o.alx = sw * 1.15 * amp;
        o.arx = -sw * 1.15 * amp;
        o.aly = -0.34 - Math.max(0, Math.cos(a)) * 0.22;
        o.ary = 0.34 + Math.max(0, -Math.cos(a)) * 0.22;
        o.alz = 0.1; o.arz = -0.1;
        const k = Math.sin(tt * 15.5 * spd);
        o.llx = k * 0.34 * amp; o.lrx = -k * 0.32 * amp;
        o.bx = 0.02;
        o.by = sw * 0.05;
        o.bz = sw * 0.2 * amp;
        break;
      }
    }
  }

  let curStroke = STROKE_KEYS.indexOf(opts.stroke) >= 0 ? opts.stroke : 'free';
  let prevStroke = curStroke;
  let strokeMix = 1;
  let lastT = NaN;

  function update(t, st = {}) {
    let dt = st.dt;
    if (dt == null) dt = Number.isFinite(lastT) ? t - lastT : 1 / 60;
    dt = clamp(dt, 0, 0.1);
    lastT = t;

    // 泳姿切换：重置过渡计时，旧泳姿姿态 → 新泳姿姿态平滑混合（约 0.25s）
    if (st.stroke && st.stroke !== curStroke && STROKE_KEYS.indexOf(st.stroke) >= 0) {
      prevStroke = curStroke;
      curStroke = st.stroke;
      strokeMix = 0;
    }
    strokeMix = Math.min(1, strokeMix + dt * 4.5);
    const mix = strokeMix * strokeMix * (3 - 2 * strokeMix);

    const bulk = clamp01(st.bulk ?? 0);
    const spraying = !!st.spraying;
    computePose(poseCur, curStroke, t, spraying, bulk, phase);
    if (mix < 0.999) {
      computePose(posePrev, prevStroke, t, spraying, bulk, phase);
      for (const key in poseCur) poseCur[key] = posePrev[key] + (poseCur[key] - posePrev[key]) * mix;
    }
    const p = poseCur;
    armL.rotation.set(p.alx, p.aly, p.alz);
    armR.rotation.set(p.arx, p.ary, p.arz);
    legL.rotation.set(p.llx, p.lly, p.llz);
    legR.rotation.set(p.lrx, p.lry, p.lrz);
    body.position.y = Math.sin(t * 2.2 + phase) * 5;
    body.rotation.set(p.bx - (spraying ? 0.05 : 0), p.by, p.bz);
    // ---- 换气覆盖层：抬头 + 身体起伏（叠加在五种泳姿上，不破坏划水相位）----
    const br = clamp01(st.breathe ?? 0);
    if (br > 0.001) {
      body.rotation.x -= 0.34 * br;                       // 抬头出水
      body.position.y += Math.sin(t * 5.4 + phase) * 4.5 * br;
      armL.rotation.x -= 0.22 * br;
      armR.rotation.x -= 0.22 * br;
    }
    // 低氧挣扎：小幅抖动
    const stg = clamp01(st.struggle ?? 0);
    if (stg > 0.001) {
      body.rotation.z += Math.sin(t * 23 + phase) * 0.06 * stg;
      body.rotation.x += Math.sin(t * 17 + phase * 1.7) * 0.035 * stg;
    }
    // 体型
    const b = bulk;
    torso.scale.set(1.18 * (1 + 0.42 * b), 1 * (1 + 0.14 * b), 0.86 * (1 + 0.36 * b));
    belly.visible = b > 0.04;
    belly.scale.set(1.0 * (1 + 0.75 * b), 0.7 * (1 + 0.5 * b), 1.05 * (1 + 0.6 * b));
    root.scale.setScalar((opts.scale ?? 2.9) * (1 + b * 0.12));
    // ---- 裤衩磨损：破洞逐个数出现 → 全烂打码 ----
    const wear = clamp01(st.briefWear ?? 0);
    const briefLost = !!st.briefLost || wear >= 0.999;
    if (briefMesh) briefMesh.visible = !briefLost;
    if (tornMesh) {
      if (briefLost || wear <= 0.02) {
        if (tornMesh.visible) tornMesh.visible = false;
      } else {
        const hn = Math.max(1, Math.round(wear * holeCums.length));
        tornMesh.visible = true;
        tornMesh.geometry.setDrawRange(0, holeCums[Math.min(holeCums.length, hn) - 1]);
      }
    }
    censor.visible = briefLost;
    if (briefLost) {
      censor.position.z = -26 - Math.sin(t * 6) * 2;
      censorMat.rotation = Math.sin(t * 3.2) * 0.08;
      censor.scale.set(52 + Math.sin(t * 9) * 4, 40 + Math.sin(t * 7) * 3, 1);
    }

    // ---- FP 泳镜视角：手臂/肩缩小外移，靠镜头时限制遮挡面积 ----
    const ak = clamp01(st.fpArms ?? 0);
    if (ak > 0.001) {
      const armS = 1 - 0.28 * ak;
      armL.scale.setScalar(armS);
      armR.scale.setScalar(armS);
      armL.position.set(-(25 + 6 * ak), 3 - 6 * ak, 62 + 2 * ak);
      armR.position.set(25 + 6 * ak, 3 - 6 * ak, 62 + 2 * ak);
      upper.scale.setScalar(1 - 0.22 * ak);
      upper.position.y = -4 * ak;
      let occ = 0;
      if (st.camPos) {
        for (let ai = 0; ai < 2; ai++) {
          const arm = ai === 0 ? armL : armR;
          arm.updateWorldMatrix(true, false);
          _armTip.set(0, -5, 76).applyMatrix4(arm.matrixWorld);
          const d = _armTip.distanceTo(st.camPos);
          if (d < 150) {
            const k2 = clamp01(d / 150);
            arm.scale.multiplyScalar(0.62 + 0.38 * k2);
            occ = Math.max(occ, 1 - k2);
          }
        }
      }
      if (opts.fpArms) armMat.opacity = 1 - 0.15 * clamp01(occ);
    } else {
      armL.scale.setScalar(1);
      armR.scale.setScalar(1);
      armL.position.set(-25, 3, 62);
      armR.position.set(25, 3, 62);
      upper.scale.setScalar(1);
      upper.position.y = 0;
      if (opts.fpArms) armMat.opacity = 1;
    }

    // 沾屎：污渍贴片逐片出现（drawRange），整体透明度随脏度
    const grime = clamp01(st.grime ?? 0);
    for (let i = 0; i < grimeMeshes.length; i++) {
      const m = grimeMeshes[i];
      const cums = m.userData.cums;
      const n = Math.round(cums.length * grime * 1.18);
      if (n <= 0) { if (m.visible) m.visible = false; continue; }
      m.visible = true;
      m.geometry.setDrawRange(0, cums[Math.min(cums.length, n) - 1]);
    }
    grimeBrownMat.opacity = grime * 0.9;
    grimeGreenMat.opacity = grime * 0.82;

    // 超载/喷射光晕（脏了以后光晕稍暗）
    const od = st.overdrive > 0 ? 1 : 0;
    auraMat.opacity = 0.09 + (spraying ? 0.08 : 0) + od * 0.08 + (st.hitFlash ? st.hitFlash * 0.22 : 0);
    jetGlowMat.opacity = spraying ? 0.55 * (1 - grime * 0.4) : 0;
    jetGlow.scale.setScalar(spraying ? 76 + Math.sin(t * 35) * 16 : 54);
    // 喷射光晕：脏绿/暗金，不再彩虹（恶心向）
    if (spraying) {
      const hue = 0.14 + ((t * 0.10) % 1) * 0.13; // 50°~97°：黄绿 → 墨绿
      jetGlowMat.color.setHSL(hue, 0.8, od ? 0.5 : 0.32);
      auraMat.color.setHSL(hue + 0.02, 0.72, od ? 0.4 : 0.26);
    } else if (od) {
      jetGlowMat.color.setHex(0xd8b03a);
      auraMat.color.setHSL(0.15, 0.7, 0.42);
    } else if (st.hitFlash > 0.05) {
      auraMat.color.setHex(0xff4030);
    } else {
      auraMat.color.setHex(0x8fd7ff);
    }
    // 吃啥拉啥：喷射光晕轻微带食物色
    if (spraying && st.poopActive && st.poopTint != null) {
      _swTintCol.set(st.poopTint);
      jetGlowMat.color.lerp(_swTintCol, 0.42);
      auraMat.color.lerp(_swTintCol, 0.3);
    }
  }

  return {
    group: root,
    parts: { body, upper, headMesh, headAnchor, torso, belly, armL, armR, legL, legR, aura, jetGlow, nozzle, auraMat, jetGlowMat, armMat, briefMesh, tornMesh, censor },
    update,
    get stroke() { return curStroke; },
  };
}

/** 复制一份几何并写入单色顶点色（避免污染共享几何） */
function withColor(geo, color) {
  const g = geo.clone();
  const c = new THREE.Color(color);
  const n = g.attributes.position.count;
  const arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) { arr[i * 3] = c.r; arr[i * 3 + 1] = c.g; arr[i * 3 + 2] = c.b; }
  g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  g.userData.owned = true;
  return g;
}

/* ========================================================================== */
/* 三套隧道主题：每段合并成 1~3 个 Mesh                                        */
/* ========================================================================== */
function buildThemeMats(cfg) {
  return {
    opaque: new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true }),
    glow: new THREE.MeshBasicMaterial({
      map: texGlow(), vertexColors: true, transparent: true, opacity: 0.3,
      blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
    }),
    sign: new THREE.MeshBasicMaterial({
      map: texSignAtlas(), transparent: true, depthWrite: false, side: THREE.DoubleSide,
    }),
  };
}

function buildSewerSegment(seed, mats) {
  const rng = mulberry32(seed);
  const kit = createKit();
  const longKit = createKit();
  const glow = createKit();
  const grp = new THREE.Group();
  // 结构肋（细、暗、每段一根）
  kit.add(geoRib(), M(0, 0, rng.range(0, SEG), 0, 0, rng() * 0.12), 0x3c4830);
  // 大管道（长条几何单独一个 mesh，贴镜头时整段隐藏）
  const pipes = [[-2.35, 26, 0x4c5336], [2.35, 22, 0x6a5a35], [1.35, 12, 0x3d4a2c]];
  for (const [ang0, r0, col] of pipes) {
    const cp = crossPoint(ang0 + rng.range(-0.1, 0.1), TR - rng.range(18, 36));
    longKit.add(geoPipe(), M(cp.x, cp.y, SEG / 2 + rng.range(-30, 30), Math.PI / 2, 0, 0, r0, SEG + 80, r0), col);
  }
  // 阀门
  for (let i = 0; i < 2; i++) {
    const ang = (i ? 2.05 : -2.05) + rng.range(-0.25, 0.25);
    const cp = crossPoint(ang, TR - 42);
    const s = rng.range(28, 46);
    const z = rng.range(0, SEG);
    const col = i ? 0x3a3325 : 0x2e3326;
    kit.add(geoTorus(1, 0.2, 5, 12), M(cp.x, cp.y, z, 0, rng() * 3, 0, s, s, s), col);
    for (let sp = 0; sp < 3; sp++) {
      kit.add(geoBox(), M(cp.x, cp.y, z, 0, 0, (sp / 3) * Math.PI, s * 1.9, s * 0.13, s * 0.13), col);
    }
  }
  // 苔藓/污垢团（小体量，贴墙）
  for (let i = 0; i < 7; i++) {
    const ang = rng.range(0, TAU);
    const cp = crossPoint(ang, TR - rng.range(22, 40));
    const s = rng.range(7, 18);
    kit.add(geoIco(), M(cp.x, cp.y, rng.range(0, SEG), rng() * 3, rng() * 3, rng() * 3, s, s * 0.8, s * 1.3), i % 2 ? 0x2b3a1c : 0x3d3220);
  }
  // 绿色光斑（小体量，贴墙；避免贴镜头时糊屏）
  for (let i = 0; i < 4; i++) {
    const ang = rng.range(0, TAU);
    const cp = crossPoint(ang, TR - 42);
    const w = rng.range(46, 90), h = rng.range(56, 130);
    glow.add(geoPlane(), M(cp.x, cp.y, rng.range(0, SEG), 0, 0, rng.range(-0.3, 0.3), w, h, 1), 0x3f6216);
  }
  // 顶部绿色光束（窄）
  const bx = rng.range(-260, 260);
  glow.add(geoPlane(), M(bx, 300, rng.range(0, SEG), 0, 0, rng.range(-0.15, 0.15), rng.range(40, 80), rng.range(160, 280), 1), 0x4c6c1a);
  const om = kit.build(mats.opaque);
  grp.add(om);
  const lm = longKit.build(mats.opaque);
  grp.add(lm);
  const gm = glow.build(mats.glow);
  grp.add(gm);
  grp.userData.decor = [gm, lm];
  grp.userData.long = lm;
  grp.userData.opaque = om;
  return grp;
}

function buildReefSegment(seed, mats) {
  const rng = mulberry32(seed);
  const kit = createKit();
  const signs = createKit();
  const glow = createKit();
  const grp = new THREE.Group();
  for (let i = 0; i < 2; i++) kit.add(geoRib(), M(0, 0, i * SEG / 2), 0x2a5f6a);
  // 珊瑚
  const coralCols = [0xff7ac8, 0x6ff3ff, 0xb7ff6a, 0xffb066, 0xa98bff];
  for (let i = 0; i < 3; i++) {
    const ang = (i === 0 ? 2.5 : i === 1 ? -2.5 : 1.9) + rng.range(-0.35, 0.35);
    const cp = crossPoint(ang, TR - rng.range(40, 105));
    const z = rng.range(0, SEG);
    const col = coralCols[(rng() * coralCols.length) | 0];
    for (let j = 0; j < 4; j++) {
      kit.add(geoCone(), M(
        cp.x + rng.range(-28, 28), cp.y + rng.range(-28, 28), z + rng.range(-30, 30),
        rng.range(-0.4, 0.4), rng() * 3, rng.range(-0.4, 0.4),
        rng.range(6, 12), rng.range(36, 86), rng.range(6, 12)), col);
    }
  }
  // 灯笼（球 + 吊绳）
  for (let i = 0; i < 2; i++) {
    const ang = (i ? 1.15 : -1.15) + rng.range(-0.4, 0.4);
    const cp = crossPoint(ang, TR - 100);
    const z = rng.range(0, SEG);
    const col = i ? 0x6ff3ff : 0xff7ac8;
    kit.add(geoPipe(), M(cp.x, cp.y, z, 0, 0, 0, 2.5, 210, 2.5), 0x1b2a30);
    kit.add(geoSph(), M(cp.x, cp.y, z, 0, 0, 0, 20, 24, 20), col);
    glow.add(geoPlane(), M(cp.x, cp.y, z, 0, 0, 0, 62, 62, 1), col);
    glow.add(geoPlane(), M(cp.x, cp.y, z - 20, 0, 0, 0, 40, 40, 1), col);
  }
  // 霓虹招牌（贴图 atlas，2 个）
  for (let i = 0; i < 2; i++) {
    const ang = (i ? 2.3 : -2.3) + rng.range(-0.3, 0.3);
    const cp = crossPoint(ang, TR - 46);
    const cell = (rng() * 4) | 0;
    const u0 = (cell % 2) * 0.5, v0 = cell < 2 ? 0.5 : 0;
    const sc = rng.range(0.75, 1.25);
    signs.add(geoPlane(), M(cp.x, cp.y, rng.range(0, SEG), 0, 0, rng.range(-0.15, 0.15), 250 * sc, 125 * sc, 1), 0xffffff, [u0, v0, u0 + 0.5, v0 + 0.5]);
  }
  // 挂着的鱼形装饰
  for (let i = 0; i < 2; i++) {
    const cp = crossPoint(rng.range(-1.2, 1.2), TR - 120);
    kit.add(geoCone(), M(cp.x, cp.y, rng.range(0, SEG), Math.PI / 2, 0, 0, rng.range(7, 12), rng.range(36, 70), rng.range(7, 12)), 0x9fd8d0);
  }
  const om = kit.build(mats.opaque);
  grp.add(om);
  const sm = signs.build(mats.sign);
  const gm = glow.build(mats.glow);
  grp.add(sm);
  grp.add(gm);
  grp.userData.decor = [sm, gm];
  grp.userData.opaque = om;
  return grp;
}

function buildAbyssSegment(seed, mats) {
  const rng = mulberry32(seed);
  const kit = createKit();
  const longKit = createKit(); // 柱廊/神像等大体量：贴镜头时整段隐藏，避免糊屏
  const glow = createKit();
  const grp = new THREE.Group();
  // 紫色柱廊
  for (let i = 0; i < 2; i++) {
    const ang = (i ? 2.0 : -2.0) + rng.range(-0.22, 0.22);
    const cp = crossPoint(ang, TR - rng.range(52, 70));
    const z = rng.range(0, SEG);
    longKit.add(geoPipe(), M(cp.x, cp.y, z, 0, 0, 0, 30, 760, 30), 0x3a2856);
    longKit.add(geoBox(), M(cp.x, cp.y + 372, z, 0, 0, 0, 84, 22, 84), 0xc9a039);
    longKit.add(geoBox(), M(cp.x, cp.y - 372, z, 0, 0, 0, 84, 22, 84), 0xc9a039);
    longKit.add(geoTorus(42, 8, 5, 14), M(cp.x, cp.y, z, Math.PI / 2, 0, 0), 0xc9a039);
  }
  // 迷你马桶神像
  for (let i = 0; i < 2; i++) {
    const ang = (i ? 2.62 : -2.62) + rng.range(-0.2, 0.2);
    const cp = crossPoint(ang, TR - rng.range(80, 120));
    const z = rng.range(0, SEG);
    const s = rng.range(0.8, 1.4);
    longKit.add(geoSph(), M(cp.x, cp.y, z, 0, 0, 0, 44 * s, 30 * s, 44 * s), 0xe8dcc4);
    longKit.add(geoBox(), M(cp.x, cp.y + 28 * s, z - 30 * s, 0, 0, 0, 58 * s, 52 * s, 26 * s), 0xe8dcc4);
    longKit.add(geoCone(), M(cp.x, cp.y + 62 * s, z - 30 * s, 0, 0, 0, 30 * s, 24 * s, 30 * s), 0xd8a83a);
  }
  // 悬浮金环
  for (let i = 0; i < 2; i++) {
    const ang = (i ? 1.0 : -1.0) + rng.range(-0.3, 0.3);
    const p = crossPoint(ang, rng.range(180, 280));
    const s = rng.range(70, 140);
    glow.add(geoTorus(1, 0.09, 6, 22), M(p.x, p.y, rng.range(0, SEG), Math.PI / 2, rng() * 3, 0, s, s, s), 0xffd76a);
  }
  // 符文光柱
  const bx = rng.range(-200, 200);
  glow.add(geoPlane(), M(bx, 120, rng.range(0, SEG), 0, 0, rng.range(-0.18, 0.18), rng.range(50, 90), rng.range(180, 300), 1), 0x4a3180);
  for (let i = 0; i < 3; i++) {
    const ang = rng.range(0, TAU);
    const cp = crossPoint(ang, TR - 46);
    glow.add(geoPlane(), M(cp.x, cp.y, rng.range(0, SEG), 0, 0, 0, rng.range(46, 90), rng.range(70, 150), 1), 0x4a3180);
  }
  const om = kit.build(mats.opaque);
  grp.add(om);
  const lm = longKit.build(mats.opaque);
  grp.add(lm);
  const gm = glow.build(mats.glow);
  grp.add(gm);
  grp.userData.decor = [gm, lm];
  grp.userData.opaque = om;
  return grp;
}

const THEMES = {
  sewer: {
    bg: 0x060f0a, fog: 0x0a1710, fogNear: 380, fogFar: 3000,
    hemiSky: 0xb8f09a, hemiGround: 0x2a3a20, hemiI: 0.8,
    sun: 0xe4ffc4, sunI: 0.9,
    accent: 0xb7ff6a, bubble: 0xcaffb0, trash: 0x6b5a34,
    water: 0x122e14, waterHi: 0xcaff9a, sky: 0x101c0c, skyGlow: 0x86b84a,
    wall: 'sewer', build: buildSewerSegment,
  },
  reef: {
    bg: 0x04121a, fog: 0x081f2b, fogNear: 360, fogFar: 3000,
    hemiSky: 0x9fe4ff, hemiGround: 0x0e2c3a, hemiI: 0.70,
    sun: 0xb8f0ff, sunI: 0.88,
    accent: 0x6ff3ff, bubble: 0x9ff2ff, trash: 0x4a7a80,
    water: 0x062a44, waterHi: 0xc8fbff, sky: 0x061420, skyGlow: 0x8fe4ff,
    wall: 'reef', build: buildReefSegment,
  },
  abyss: {
    bg: 0x0d0616, fog: 0x180b26, fogNear: 380, fogFar: 3100,
    hemiSky: 0xd4b0ff, hemiGround: 0x221233, hemiI: 0.70,
    sun: 0xffdf9a, sunI: 0.9,
    accent: 0xffd76a, bubble: 0xd9b8ff, trash: 0x6a4a8a,
    water: 0x1e0a34, waterHi: 0xf0c8ff, sky: 0x140a20, skyGlow: 0xffd76a,
    wall: 'abyss', build: buildAbyssSegment,
  },
};

/* ========================================================================== */
/* Boss：抽水马桶大帝                                                          */
/* ========================================================================== */
function createBossModel() {
  const root = new THREE.Group();
  const ceramic = new THREE.MeshLambertMaterial({ color: 0xe9e2d2 });
  const ceramicDark = new THREE.MeshLambertMaterial({ color: 0xbdb4a2 });
  const gold = new THREE.MeshLambertMaterial({ color: 0xd8a83a, emissive: 0x8a6210, emissiveIntensity: 0.4 });
  const dark = new THREE.MeshLambertMaterial({ color: 0x160c14 });
  const eyeMat = new THREE.MeshBasicMaterial({ color: 0xff4a2a });
  const pupilMat = new THREE.MeshLambertMaterial({ color: 0x08060a });
  const vortexMat = new THREE.MeshBasicMaterial({
    color: 0x8fe8ff, transparent: true, opacity: 0, map: texSpiral(),
    blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
  });
  const waterMat = new THREE.MeshBasicMaterial({
    color: 0x6fd8ff, transparent: true, opacity: 0.3,
    blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
  });

  const prof = [
    new THREE.Vector2(12, 0), new THREE.Vector2(70, 8), new THREE.Vector2(125, 30),
    new THREE.Vector2(168, 72), new THREE.Vector2(192, 124), new THREE.Vector2(200, 180),
  ];
  const bowl = new THREE.Mesh(new THREE.LatheGeometry(prof, 18), ceramic);
  bowl.rotation.x = -Math.PI / 2;
  bowl.position.z = 180;
  root.add(bowl);

  const seat = new THREE.Mesh(geoTorus(197, 25, 8, 24), ceramicDark);
  seat.position.z = 4;
  root.add(seat);

  const mouth = new THREE.Mesh(geoCircle(), dark);
  mouth.rotation.y = Math.PI;
  mouth.position.z = 2;
  mouth.scale.setScalar(150);
  root.add(mouth);
  const mouthGlow = new THREE.Mesh(geoCircle(), new THREE.MeshBasicMaterial({
    color: 0x8a1420, transparent: true, opacity: 0.5,
    blending: THREE.AdditiveBlending, depthWrite: false,
  }));
  mouthGlow.rotation.y = Math.PI;
  mouthGlow.position.z = 0;
  mouthGlow.scale.setScalar(168);
  root.add(mouthGlow);

  const teeth = new THREE.Group();
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * TAU;
    const t = new THREE.Mesh(geoCone(), gold);
    t.scale.set(13, 38, 13);
    t.position.set(Math.cos(a) * 138, Math.sin(a) * 138, -6);
    t.rotation.x = -Math.PI / 2;
    t.rotation.z = a;
    teeth.add(t);
  }
  root.add(teeth);

  const tank = new THREE.Mesh(geoBox(), ceramic);
  tank.scale.set(330, 250, 230);
  tank.position.set(0, 24, 330);
  root.add(tank);
  const lid = new THREE.Mesh(geoBox(), ceramicDark);
  lid.scale.set(350, 26, 250);
  lid.position.set(0, 160, 310);
  lid.rotation.x = -0.32;
  root.add(lid);

  const crown = new THREE.Group();
  const band = new THREE.Mesh(geoTorus(112, 15, 6, 20), gold);
  band.rotation.x = Math.PI / 2;
  crown.add(band);
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * TAU;
    const spike = new THREE.Mesh(geoCone(), gold);
    spike.scale.set(24, 64, 24);
    spike.position.set(Math.cos(a) * 110, 34, Math.sin(a) * 110);
    crown.add(spike);
  }
  crown.position.set(0, 190, 340);
  root.add(crown);

  const eyes = new THREE.Group();
  for (const sx of [-1, 1]) {
    const eye = new THREE.Mesh(geoSph(), eyeMat);
    eye.scale.set(34, 38, 22);
    eye.position.set(sx * 108, 106, 18);
    eyes.add(eye);
    const pupil = new THREE.Mesh(geoSph(), pupilMat);
    pupil.scale.set(14, 18, 8);
    pupil.position.set(sx * 108, 106, -2);
    eyes.add(pupil);
    const brow = new THREE.Mesh(geoBox(), gold);
    brow.scale.set(78, 13, 13);
    brow.position.set(sx * 108, 142, 10);
    brow.rotation.z = sx * -0.24;
    eyes.add(brow);
  }
  root.add(eyes);

  const vortex = new THREE.Mesh(geoCircle(), vortexMat);
  vortex.rotation.y = Math.PI;
  vortex.position.z = 70;
  vortex.scale.setScalar(280);
  root.add(vortex);
  const water = new THREE.Mesh(geoCircle(), waterMat);
  water.rotation.y = Math.PI;
  water.position.z = 60;
  water.scale.setScalar(180);
  root.add(water);

  const btn = new THREE.Mesh(geoCyli(), gold);
  btn.scale.set(24, 18, 24);
  btn.position.set(0, 150, 250);
  root.add(btn);

  const flashMats = [ceramic, ceramicDark, gold, eyeMat];
  return {
    group: root,
    refs: { bowl, seat, mouth, mouthGlow, teeth, tank, lid, crown, eyes, vortex, water, btn, eyeMat, gold, ceramic },
    flashMats,
    baseEmissive: flashMats.map((m) => (m.emissive ? m.emissive.clone() : null)),
    baseIntensity: flashMats.map((m) => m.emissiveIntensity ?? 1),
    vortexMat,
  };
}

/* ========================================================================== */
/* createRenderer                                                             */
/* ========================================================================== */
export function createRenderer(canvas) {
  const params = new URLSearchParams(location.search);
  let quality = params.get('quality') === 'low' ? 'low' : 'high';

  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: false,
    powerPreference: 'high-performance',
    alpha: false,
  });
  renderer.setPixelRatio(quality === 'low' ? 0.8 : 1);
  renderer.setSize(W, H, false);
  renderer.outputEncoding = THREE.sRGBEncoding;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x060f0a);
  scene.fog = new THREE.Fog(0x0a1710, 380, 3000);

  const camera = new THREE.PerspectiveCamera(TUNNEL.FOV, W / H, 1, 9500);
  camera.position.set(0, CENTER3 + 150, -1100);
  scene.add(camera);

  // 灯光 2 盏（省软件光栅的逐像素光照开销）
  const hemi = new THREE.HemisphereLight(0xb8f09a, 0x22301a, 0.78);
  scene.add(hemi);
  const sun = new THREE.DirectionalLight(0xe4ffc4, 0.82);
  sun.position.set(320, 1200, -800);
  scene.add(sun);
  // 相机补光：从镜头方向给主角/近景打轮廓光，避免一片暗绿
  const rimLight = new THREE.PointLight(0xe8f6ff, 2.0, 3200, 1.1);
  scene.add(rimLight);
  // 自定义界面专用补光（只在 customize 场景启用，总灯数仍 ≤4）
  const previewLight = new THREE.PointLight(0xfff0d8, 0, 1800, 1.2);
  previewLight.visible = false;
  scene.add(previewLight);

  const vfx = createVFX(scene, { quality, camera });

  /* ========================================================================== */
  /* 后处理：场景 → RenderTarget → 全屏合成（色差/径向模糊/冲击波/调色/暗角/颗粒） */
  /* ========================================================================== */
  const fx = { burst: 0, flash: 0, shake: 0, fovKick: 0, kick: 0 };
  let burstAge = 0;
  let camKick = 0;
  let rt = null;
  let postScene = null;
  let postCam = null;
  let postMat = null;
  const postU = {
    tDiffuse: { value: null },
    uTexel: { value: new THREE.Vector2(1 / W, 1 / H) },
    uAspect: { value: W / H },
    uTime: { value: 0 },
    uBurst: { value: 0 },
    uFlash: { value: 0 },
    uTaps: { value: quality === 'low' ? 3 : 7 },
    uAberr: { value: 0.004 },
    uRadial: { value: 0 },
    uWave: { value: 0 },
    uWaveR: { value: 0 },
    uVignette: { value: 0.32 },
    uGrain: { value: 0.032 },
    uTint: { value: new THREE.Color(0x9fe8b0) },
    uFlashColor: { value: new THREE.Color(0xffffff) },
  };
  const _postCol = new THREE.Color();
  const _flashCol = new THREE.Color();

  const POST_VS = `
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
  `;
  const POST_FS = `
    uniform sampler2D tDiffuse;
    uniform vec2 uTexel;
    uniform float uAspect, uTime, uBurst, uFlash, uAberr, uRadial, uWave, uWaveR, uVignette, uGrain;
    uniform int uTaps;
    uniform vec3 uTint, uFlashColor;
    varying vec2 vUv;

    float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }

    void main() {
      vec2 uv = vUv;
      vec2 c = uv - 0.5;
      float d = length(c * vec2(uAspect, 1.0));

      // 径向冲击波：环形折射
      if (uWave > 0.0005) {
        float ring = exp(-pow((d - uWaveR) * 8.0, 2.0));
        uv += normalize(c + vec2(1e-5)) * ring * uWave * 0.035;
      }

      // 色差：RGB 三通道按距中心距离错位
      float ab = uAberr * (0.35 + uBurst * 1.8) * (0.35 + d);
      vec3 col;
      col.r = texture2D(tDiffuse, uv + c * ab).r;
      col.g = texture2D(tDiffuse, uv).g;
      col.b = texture2D(tDiffuse, uv - c * ab).b;

      // 径向 / zoom blur：从屏幕中心向外的 3~7 次拉采样
      if (uRadial > 0.001) {
        vec3 zoom = vec3(0.0);
        for (int i = 0; i < 8; i++) {
          if (i >= uTaps) break;
          float t = float(i) / float(uTaps);
          vec2 suv = (uv - 0.5) * (1.0 - t * uRadial * 0.55) + 0.5;
          zoom += texture2D(tDiffuse, suv).rgb;
        }
        zoom /= float(uTaps);
        col = mix(col, zoom, clamp(uRadial * 1.8, 0.0, 0.85));
      }

      // 色彩分级：平时轻微青绿，burst 时提高饱和/对比 + 彩虹色调
      float lum = dot(col, vec3(0.299, 0.587, 0.114));
      col = mix(vec3(lum), col, 1.0 + uBurst * 0.55);
      col = (col - 0.5) * (1.0 + uBurst * 0.28) + 0.5;
      vec3 baseTint = vec3(0.92, 1.04, 0.96);
      vec3 tint = mix(baseTint, uTint, clamp(uBurst * 0.85, 0.0, 1.0));
      col *= tint;

      // 屏幕闪白：中心轻、边缘重（像被冲击波刷了一整屏）
      float edge = smoothstep(0.12, 0.72, d);
      col += uFlashColor * uFlash * (0.22 + edge * 0.85);

      // 暗角 + 胶片颗粒
      col *= 1.0 - uVignette * smoothstep(0.35, 0.95, d) * (1.0 + uBurst * 0.5);
      col += (hash(uv * vec2(1920.0, 1080.0) + fract(uTime) * 97.0) - 0.5) * uGrain;

      gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
    }
  `;

  function postSize() { return quality === 'low' ? [1280, 720] : [W, H]; }

  function buildPost() {
    if (rt) { rt.dispose(); rt = null; }
    const [rw, rh] = postSize();
    rt = new THREE.WebGLRenderTarget(rw, rh, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      depthBuffer: true,
      stencilBuffer: false,
    });
    rt.texture.encoding = THREE.sRGBEncoding;
    postU.tDiffuse.value = rt.texture;
    postU.uTexel.value.set(1 / rw, 1 / rh);
    postU.uAspect.value = rw / rh;
    postU.uTaps.value = quality === 'low' ? 3 : 7;
    if (!postScene) {
      postScene = new THREE.Scene();
      postCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
      const geo = new THREE.PlaneGeometry(2, 2);
      postMat = new THREE.ShaderMaterial({
        uniforms: postU, vertexShader: POST_VS, fragmentShader: POST_FS,
        depthTest: false, depthWrite: false, transparent: false,
      });
      postScene.add(new THREE.Mesh(geo, postMat));
    }
  }
  buildPost();

  /** 场景先画进 RenderTarget，再用后处理合成到屏幕 */
  function renderComposite() {
    renderer.setRenderTarget(rt);
    renderer.render(scene, camera);
    renderer.setRenderTarget(null);
    postU.uTime.value = time;
    postU.uBurst.value = fx.burst;
    postU.uFlash.value = fx.flash;
    postU.uWave.value = fx.burst > 0.02 ? fx.burst * 0.9 : 0;
    postU.uWaveR.value = Math.min(1.1, burstAge / 0.34) * 0.75;
    postU.uAberr.value = (quality === 'low' ? 0.005 : 0.008) * (0.3 + fx.burst * 1.7) + fpSpray * 0.004;
    postU.uRadial.value = Math.max((quality === 'low' ? 0.06 : 0.13) * fx.burst, fpSpray * 0.11);
    // burst 时色调：脏绿/暗金（色相 70°~120°），闪白偏黄绿；不再彩虹偏色
    if (fx.burst > 0.01) {
      _postCol.setHSL(0.19 + ((time * 0.45) % 1) * 0.14, 0.65, 0.40);
      postU.uTint.value.copy(_postCol);
      _flashCol.setHSL(0.17 + ((time * 1.1) % 1) * 0.09, 0.5, 0.80);
    } else {
      _postCol.setHex(0x9fe8b0);
      postU.uTint.value.copy(_postCol);
      _flashCol.setHex(0xffffff);
    }
    postU.uFlashColor.value.copy(_flashCol);
    renderer.render(postScene, postCam);
  }

  /* ------------------------------- 状态 ------------------------------- */
  let time = 0;
  let themeId = null;
  let themeCfg = THEMES.sewer;
  let themeRoot = null;
  let themeMats = null;
  let segments = [];
  let tunnelMesh = null;
  let sideBackdrop = null;      // 侧视远景幕布（横向背景墙，做视差用）
  let floorMesh = null;
  let floorTex = null;
  let bubblePoints = null;
  let bubbleData = null;
  let trashMesh = null;
  let trashData = null;
  let trashDummy = null;
  let finishGroup = null;
  let bossModel = null;
  let bossDeadT = 0;
  let gameRef = null;
  let titleX = 900;

  /* ---------------------- 水面 / 视角 / 换气（task-9 新增） ---------------------- */
  let camMode = 0;              // 0 = near 追尾，1 = far 远景（damped）
  let camModeTarget = 0;
  let camFp = 0;                // 第一人称泳镜视角混合（damped）
  let camSide = 0;              // 侧视横版视角混合（damped）
  let sideSegHidden = false;    // 侧视时是否已隐藏隧道装饰段
  let camRoll = 0;              // near 电影感侧倾（damped）
  let camRollTarget = 0;
  let camPull = 0;              // 喷射时相机后拉/贴地（damped）
  let fpSpray = 0;              // fp 喷射糊镜程度（damped）
  let fpMaskMat = null;         // 泳镜遮罩
  let fpSplatMat = null;        // 镜头糊屎层
  let fpMaskMesh = null;
  let fpSplatMesh = null;
  const _fpHead = new THREE.Vector3();
  const _fpFwd = new THREE.Vector3();
  const _fpPos = new THREE.Vector3();
  const _fpLook = new THREE.Vector3();
  const _fpEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  const _sidePos = new THREE.Vector3();
  const _sideLook = new THREE.Vector3();
  const urlCam = params.get('camera');
  let surfaceRoot = null;       // 水面 + 水面上方布景
  let waterMesh = null;         // 水面主层（波纹贴图）
  let waterShimmer = null;      // 水面高光层（叠加）
  let waterFoamL = null, waterFoamR = null; // 水线泡沫
  let skyTint = null;           // 水面之上空气层微光
  let waterTex = null, waterTex2 = null;
  let waterY = -(TUNNEL.SURFACE ?? 250); // 水面 three y
  let surfaceProps = [];        // 光柱/拱顶/倒影/月亮（滚动回收）
  let floaters = null;          // 漂浮物 InstancedMesh
  let floaterData = [];
  let floaterGlow = [];         // 漂浮物发光 sprite
  let wasAboveWater = false;
  let breatheFxT = 0;
  let foamPatches = [];      // 水面浮沫/油膜斑块池
  let foamT = 0;
  let grimeT = 0;            // 本关累计喷射时间（角色沾屎）

  // 玩家模型可重建（自定义外观变化时）：保持 let，其余 parts 引用一律走 player.parts
  let player = createSwimmer({ cap: DEFAULT_SETTINGS.cap, brief: DEFAULT_SETTINGS.brief, skin: DEFAULT_SETTINGS.skin, hair: DEFAULT_SETTINGS.hair, scale: 2.9, fpArms: true });
  scene.add(player.group);
  let playerStyleKey = styleKeyOf(normalizeSettings(null));
  let gameSettings = normalizeSettings(null);

  // customize 预览用选手 + 机位（右侧约 3/4 处展示）
  const previewRoot = new THREE.Group();
  previewRoot.visible = false;
  scene.add(previewRoot);
  const PREVIEW_POS = new THREE.Vector3(0, CENTER3, 240);
  // 展示支点：外层绕世界竖直轴转身，内层整体上仰（头朝上、脚朝下的展示姿态）
  const previewPivot = new THREE.Group();
  previewPivot.position.copy(PREVIEW_POS);
  previewRoot.add(previewPivot);
  const previewTilt = new THREE.Group();
  previewPivot.add(previewTilt);
  let preview = null;
  let previewStyleKey = '';
  // 展示台：背后光晕 + 脚下光环（只随 settings 换色，几何/材质各 1 份）
  const previewHaloMat = new THREE.SpriteMaterial({
    map: texGlow(), color: 0xffd76a, transparent: true, opacity: 0.34,
    blending: THREE.AdditiveBlending, depthWrite: false,
  });
  const previewHalo = new THREE.Sprite(previewHaloMat);
  previewHalo.scale.set(760, 620, 1);
  previewHalo.position.set(0, CENTER3 + 26, 240 + 160);
  previewRoot.add(previewHalo);
  const previewRingMat = new THREE.MeshBasicMaterial({
    color: 0xffd76a, transparent: true, opacity: 0.45,
    blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
  });
  const previewRing = new THREE.Mesh(new THREE.RingGeometry(190, 222, 48), previewRingMat);
  previewRing.rotation.x = -Math.PI / 2;
  previewRing.position.set(0, CENTER3 - 300, 240);
  previewRoot.add(previewRing);
  const previewDiscMat = new THREE.MeshBasicMaterial({
    color: 0xffd76a, transparent: true, opacity: 0.1,
    blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
  });
  const previewDisc = new THREE.Mesh(new THREE.CircleGeometry(190, 40), previewDiscMat);
  previewDisc.rotation.x = -Math.PI / 2;
  previewDisc.position.set(0, CENTER3 - 301, 240);
  previewRoot.add(previewDisc);
  // 预览专用材质：不受光照/雾影响，隔着 customize 的暗色 UI 遮罩也能看清自定义颜色
  const previewMat = new THREE.MeshBasicMaterial({ vertexColors: true, fog: false });

  const rivalRoot = new THREE.Group();
  scene.add(rivalRoot);
  const rivalModels = [];

  const foodRoot = new THREE.Group();
  scene.add(foodRoot);
  const hazardRoot = new THREE.Group();
  scene.add(hazardRoot);
  const bossRoot = new THREE.Group();
  scene.add(bossRoot);

  /* ------------------------------ 食物 InstancedMesh ------------------------------ */
  const FOOD_SHAPES = ['round', 'blob', 'can', 'cup', 'slice', 'carton'];
  const FOOD_CAP = 110;
  const foodGeoMap = {};
  function foodGeo(shape) {
    if (foodGeoMap[shape]) return foodGeoMap[shape];
    let g;
    switch (shape) {
      case 'blob': g = new THREE.IcosahedronGeometry(1, 1); break;
      case 'can': g = new THREE.CylinderGeometry(0.82, 0.82, 1.55, 10); break;
      case 'cup': g = new THREE.CylinderGeometry(1.0, 0.7, 1.6, 10); break;
      case 'slice': g = new THREE.CylinderGeometry(1.0, 1.0, 0.34, 12); break;
      case 'carton': g = new THREE.BoxGeometry(1.15, 1.7, 0.95); break;
      default: g = new THREE.SphereGeometry(1, 10, 8); break;
    }
    foodGeoMap[shape] = g;
    return g;
  }
  const foodItems = {};
  const foodMat = new THREE.MeshLambertMaterial({ emissive: 0x2c2712, emissiveIntensity: 1 });
  for (const shape of FOOD_SHAPES) {
    const mesh = new THREE.InstancedMesh(foodGeo(shape), foodMat, FOOD_CAP);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.count = 0;
    mesh.frustumCulled = false;
    foodRoot.add(mesh);
    foodItems[shape] = { mesh, n: 0 };
    const c = new THREE.Color(0xffffff);
    for (let i = 0; i < FOOD_CAP; i++) mesh.setColorAt(i, c);
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  }
  const dummy = new THREE.Object3D();
  const tmpCol = new THREE.Color();

  // 食物微光（单个 Points）
  const MAX_GLOW = 220;
  const glowPos = new Float32Array(MAX_GLOW * 3);
  const glowCol = new Float32Array(MAX_GLOW * 3);
  const glowGeo = new THREE.BufferGeometry();
  glowGeo.setAttribute('position', new THREE.BufferAttribute(glowPos, 3).setUsage(THREE.DynamicDrawUsage));
  glowGeo.setAttribute('color', new THREE.BufferAttribute(glowCol, 3).setUsage(THREE.DynamicDrawUsage));
  glowGeo.setDrawRange(0, 0);
  const glowPoints = new THREE.Points(glowGeo, new THREE.PointsMaterial({
    size: 40, map: texGlow(), transparent: true, opacity: 0.5, vertexColors: true,
    blending: THREE.AdditiveBlending, depthWrite: false, sizeAttenuation: true,
  }));
  glowPoints.frustumCulled = false;
  scene.add(glowPoints);

  /* ------------------------------ 障碍 InstancedMesh ------------------------------ */
  function mergedGeo(builder) {
    const k = createKit();
    builder(k);
    return k.geo();
  }
  const trashHazardGeo = mergedGeo((k) => {
    k.add(geoCyli(), M(0, 0, 0, 0, 0, 0.3, 0.55, 1.5, 0.55), 0xffffff);
    k.add(geoBox(), M(0.7, -0.3, 0.2, 0.4, 0.6, 0.3, 1.2, 0.8, 1.1), 0xdddddd);
  });
  const eelGeo = mergedGeo((k) => {
    k.add(geoCapsule(12, 66, 4, 8), M(0, 0, 0, Math.PI / 2, 0, 0), 0xffffff);
    k.add(geoSph(), M(0, 0, 42, 0, 0, 0, 17, 15, 20), 0xffffff);
    k.add(geoCone(), M(0, 0, -56, Math.PI / 2, 0, 0, 14, 44, 14), 0xffffff);
    k.add(geoSph(), M(-9, 7, 52, 0, 0, 0, 5, 5, 5), 0xfff06a);
    k.add(geoSph(), M(9, 7, 52, 0, 0, 0, 5, 5, 5), 0xfff06a);
  });
  const jetGeo = mergedGeo((k) => {
    k.add(geoSph(), M(0, 0, 0, 0, 0, 0, 1, 1, 1), 0xffffff);
    k.add(geoTorus(1.5, 0.14, 5, 16), M(0, 0, 0, Math.PI / 2, 0, 0), 0xffffff);
  });
  // 顶点色 → 用 Lambert vertexColors
  const hazMatVC = new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true });
  const rockMat = new THREE.MeshLambertMaterial({ color: 0xffffff, flatShading: true });
  const HAZ = {
    rock: { mesh: null, cap: 48, n: 0 },
    trash: { mesh: null, cap: 48, n: 0 },
    eel: { mesh: null, cap: 18, n: 0 },
    filter: { mesh: null, cap: 18, n: 0 },
    jet: { mesh: null, cap: 26, n: 0 },
  };
  HAZ.rock.mesh = new THREE.InstancedMesh(geoIco(), rockMat, HAZ.rock.cap);
  HAZ.trash.mesh = new THREE.InstancedMesh(trashHazardGeo, hazMatVC, HAZ.trash.cap);
  HAZ.eel.mesh = new THREE.InstancedMesh(eelGeo, hazMatVC, HAZ.eel.cap);
  HAZ.filter.mesh = new THREE.InstancedMesh(geoPlane(), new THREE.MeshBasicMaterial({
    map: texGrid(), transparent: true, depthWrite: false, opacity: 0.6,
    blending: THREE.AdditiveBlending, side: THREE.DoubleSide, color: 0x8fd8e8,
  }), HAZ.filter.cap);
  HAZ.jet.mesh = new THREE.InstancedMesh(jetGeo, new THREE.MeshBasicMaterial({
    map: texSpiral(), transparent: true, depthWrite: false,
    blending: THREE.AdditiveBlending, side: THREE.DoubleSide, color: 0xdffaff,
  }), HAZ.jet.cap);
  for (const k of Object.keys(HAZ)) {
    const h = HAZ[k];
    h.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    h.mesh.count = 0;
    h.mesh.frustumCulled = false;
    hazardRoot.add(h.mesh);
    if (k === 'rock' || k === 'trash' || k === 'eel') {
      tmpCol.set(0xffffff);
      for (let i = 0; i < h.cap; i++) h.mesh.setColorAt(i, tmpCol);
      if (h.mesh.instanceColor) h.mesh.instanceColor.needsUpdate = true;
    }
  }

  /* ---------------------- 冲刺模式视觉：加速带 / 水雷 / 闸门 ---------------------- */
  let sprintRoot = null;
  let boostVisuals = [];
  let mineVisuals = [];
  let gateVisuals = [];
  let pipeVisuals = [];
  let ratVisuals = [];
  let manholeVisuals = [];
  let currentVisuals = [];
  let pipeTrack = new Map();
  const _sv = new THREE.Vector3();
  const _unitZ = new THREE.Vector3(0, 0, 1);
  let sprintTheme = null;
  let mineTrack = new Map();   // hazard -> {x,y,z,r}
  let gateTrack = new Map();

  function sprintStyle() {
    if (themeId === 'reef') return { boost: 0x4ad8ff, accent: 0xbff4ff, mine: 0x2c4854, gate: 0x3e7284, gold: 0xffd76a, glow: 0x8fe8ff };
    if (themeId === 'abyss') return { boost: 0xb07aff, accent: 0xffd76a, mine: 0x33254a, gate: 0x4c3a68, gold: 0xffd76a, glow: 0xd8b8ff };
    return { boost: 0xa8f03c, accent: 0xe0ff9a, mine: 0x2f3a22, gate: 0x4c5830, gold: 0xffd76a, glow: 0xbcff6a };
  }

  function sprintClear() {
    if (sprintRoot) { scene.remove(sprintRoot); disposeGroup(sprintRoot); sprintRoot = null; }
    boostVisuals = []; mineVisuals = []; gateVisuals = [];
    pipeVisuals = []; ratVisuals = []; manholeVisuals = []; currentVisuals = [];
    mineTrack = new Map(); gateTrack = new Map(); pipeTrack = new Map();
  }

  function buildSprintVisuals() {
    sprintClear();
    sprintRoot = new THREE.Group();
    scene.add(sprintRoot);
    const st = sprintStyle();

    /* --- 加速带：发光环 + 沿轴滚动的箭头（low 只保留发光环） --- */
    const boostCap = quality === 'low' ? 4 : 8;
    for (let i = 0; i < boostCap; i++) {
      const grp = new THREE.Group();
      const ringMat = new THREE.MeshBasicMaterial({
        color: st.boost, transparent: true, opacity: 0.8, blending: THREE.AdditiveBlending,
        depthWrite: false, side: THREE.DoubleSide,
      });
      const ring1 = new THREE.Mesh(new THREE.TorusGeometry(1, 0.045, 6, 30), ringMat);
      grp.add(ring1);
      const ring2 = new THREE.Mesh(new THREE.TorusGeometry(0.84, 0.022, 5, 24), ringMat.clone());
      ring2.material.opacity = 0.5;
      grp.add(ring2);
      const arrows = [];
      let core = null;
      if (quality !== 'low') {
        // 环上 4 个朝前的大箭头（方向感）
        const arrowMat = new THREE.MeshBasicMaterial({
          color: st.accent, transparent: true, opacity: 0.95, blending: THREE.AdditiveBlending, depthWrite: false,
        });
        for (let a = 0; a < 4; a++) {
          const ang = Math.PI / 4 + (a / 4) * TAU;
          const ar = new THREE.Mesh(new THREE.ConeGeometry(0.16, 0.42, 6), arrowMat);
          ar.rotation.x = Math.PI / 2;      // 锥尖朝 +z（前进方向）
          ar.position.set(Math.cos(ang) * 0.62, Math.sin(ang) * 0.62, 0);
          grp.add(ar);
          arrows.push(ar);
        }
        // 中轴三连箭头（滚动循环）
        for (let a = 0; a < 3; a++) {
          const ar = new THREE.Mesh(new THREE.ConeGeometry(0.11, 0.3, 6), arrowMat);
          ar.rotation.x = Math.PI / 2;
          ar.userData.base = a / 3;
          ar.userData.axis = true;
          grp.add(ar);
          arrows.push(ar);
        }
        core = new THREE.Mesh(new THREE.ConeGeometry(0.18, 0.5, 6), new THREE.MeshBasicMaterial({
          color: st.gold, transparent: true, opacity: 0.85, blending: THREE.AdditiveBlending, depthWrite: false,
        }));
        core.rotation.x = Math.PI / 2;
        grp.add(core);
      }
      const glow = new THREE.Sprite(new THREE.SpriteMaterial({
        map: texGlow(), color: st.glow, transparent: true, opacity: 0.4,
        blending: THREE.AdditiveBlending, depthWrite: false,
      }));
      glow.scale.setScalar(1.8);
      grp.add(glow);
      grp.visible = false;
      sprintRoot.add(grp);
      boostVisuals.push({ grp, ring1, ring2, arrows, core, glow, phase: i * 0.83, prevPx: undefined });
    }

    /* --- 水雷：圆雷 + 触须 + 红灯 --- */
    const mineCap = quality === 'low' ? 6 : 10;
    const mineBodyGeo = mergedGeo((k) => {
      k.add(geoSph(), M(0, 0, 0, 0, 0, 0, 1, 1, 1), 0xcfd8c4);
      k.add(geoTorus(1.0, 0.1, 5, 16), M(0, 0, 0, Math.PI / 2, 0, 0), 0xffe08a);
      for (let a = 0; a < 6; a++) {
        const ang = (a / 6) * TAU;
        const px = Math.cos(ang) * 0.92, py = Math.sin(ang) * 0.92;
        k.add(geoCone(), M(px, py, 0, Math.PI / 2, 0, ang, 0.11, 0.44, 0.11), 0xe8f0dc);
      }
    });
    const mineBodyMat = new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true, color: new THREE.Color(0x8a9078) });
    const tentacleGeo = new THREE.CylinderGeometry(0.055, 0.085, 1.6, 5);
    for (let i = 0; i < mineCap; i++) {
      const grp = new THREE.Group();
      const body = new THREE.Mesh(mineBodyGeo, mineBodyMat);
      grp.add(body);
      const tentacles = [];
      for (let t = 0; t < 4; t++) {
        const ang = (t / 4) * TAU;
        const tm = new THREE.Mesh(tentacleGeo, new THREE.MeshLambertMaterial({ color: 0x5a6a4a, flatShading: true }));
        tm.position.set(Math.cos(ang) * 0.55, -1.5, Math.sin(ang) * 0.55);
        tm.userData.ang = ang;
        grp.add(tm);
        tentacles.push(tm);
      }
      const light = new THREE.Sprite(new THREE.SpriteMaterial({
        map: texGlow(), color: 0xff3a2a, transparent: true, opacity: 0.8,
        blending: THREE.AdditiveBlending, depthWrite: false,
      }));
      light.scale.setScalar(1.25);
      light.position.set(0, 1.05, 0);
      grp.add(light);
      grp.visible = false;
      sprintRoot.add(grp);
      mineVisuals.push({ grp, body, tentacles, light, phase: i * 1.7 });
    }

    /* --- 闸门：金属格栅横跨隧道 --- */
    const gateCap = 3;
    const gateGeo = mergedGeo((k) => {
      // 横向/纵向格栅（归一化到半径 1 的圆盘）
      for (let gx = -4; gx <= 4; gx++) {
        const x = gx * 0.21;
        const hh = Math.sqrt(Math.max(0.02, 1 - x * x));
        k.add(geoBox(), M(x, 0, 0, 0, 0, 0, 0.035, hh * 2, 0.055), 0x8a9a88);
      }
      for (let gy = -3; gy <= 3; gy++) {
        const y = gy * 0.25;
        const hw = Math.sqrt(Math.max(0.02, 1 - y * y));
        k.add(geoBox(), M(0, y, 0, 0, 0, 0, hw * 2, 0.035, 0.055), 0x6f8070);
      }
      k.add(geoTorus(1.0, 0.06, 6, 30), M(0, 0, 0, 0, 0, 0, 1, 1, 1), 0xffd76a);
      // 底部警示条
      k.add(geoBox(), M(0, -0.93, 0.01, 0, 0, 0, 1.7, 0.1, 0.06), 0xffd76a);
    });
    const gateMat = new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true, color: new THREE.Color(0xb8c4b4) });
    for (let i = 0; i < gateCap; i++) {
      const grp = new THREE.Group();
      const grille = new THREE.Mesh(gateGeo, gateMat);
      grp.add(grille);
      const scanMat = new THREE.MeshBasicMaterial({
        color: st.gold, transparent: true, opacity: 0.4, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
      });
      const scan = new THREE.Mesh(new THREE.PlaneGeometry(2, 0.22), scanMat);
      scan.position.z = 0.02;
      grp.add(scan);
      grp.visible = false;
      sprintRoot.add(grp);
      gateVisuals.push({ grp, grille, scan, phase: i * 2.1 });
    }
    /* --- 排污管：管口 + 扇形水柱 --- */
    const pipeCap = quality === 'low' ? 4 : 6;
    const pipeNozzleGeo = mergedGeo((k) => {
      k.add(geoCyli(), M(0, 0, 0, Math.PI / 2, 0, 0, 0.55, 0.95, 0.55), 0xe8f0d0);
      k.add(geoTorus(1, 0.14, 6, 14), M(0, 0, 0.46, 0, 0, 0, 0.56, 0.56, 0.56), 0xffd76a);
      k.add(geoCyli(), M(0, 0, -0.32, Math.PI / 2, 0, 0, 0.72, 0.5, 0.72), 0xb8c8a0);
    });
    const pipeMat = new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true, color: 0xd8e4bc });
    for (let i = 0; i < pipeCap; i++) {
      const grp = new THREE.Group();
      grp.add(new THREE.Mesh(pipeNozzleGeo, pipeMat));
      const jetMat = new THREE.MeshBasicMaterial({
        color: 0xffd76a, transparent: true, opacity: 0.4, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
      });
      const jet = new THREE.Mesh(new THREE.ConeGeometry(0.95, 2.6, 10, 1, true), jetMat);
      jet.rotation.x = Math.PI / 2;
      jet.position.z = 1.45;
      grp.add(jet);
      const jet2 = new THREE.Mesh(new THREE.ConeGeometry(0.55, 2.0, 8, 1, true), jetMat.clone());
      jet2.material.opacity = 0.5;
      jet2.material.color.setHex(0x9a8a3a);
      jet2.rotation.x = Math.PI / 2;
      jet2.position.z = 1.2;
      grp.add(jet2);
      // 面向镜头的扇形水花（侧视机位也能看到水柱）
      const fan = new THREE.Sprite(new THREE.SpriteMaterial({
        map: texGlow(), color: 0xffe08a, transparent: true, opacity: 0,
        blending: THREE.AdditiveBlending, depthWrite: false,
      }));
      fan.scale.set(3.4, 2.6, 1);
      fan.position.z = 1.5;
      grp.add(fan);
      grp.visible = false;
      sprintRoot.add(grp);
      pipeVisuals.push({ grp, jet, jet2, fan, phase: i * 1.3 });
    }

    /* --- 老鼠：灰黑小老鼠 + 小尾巴 --- */
    const ratCap = quality === 'low' ? 4 : 6;
    const ratBodyGeo = mergedGeo((k) => {
      k.add(geoCapsule(0.22, 0.62, 3, 7), M(0, 0, 0, Math.PI / 2, 0, 0), 0x4a4a46);
      k.add(geoSph(), M(0, 0.02, 0.42, 0, 0, 0, 0.24, 0.22, 0.3), 0x52524c);
      k.add(geoSph(), M(-0.14, 0.17, 0.34, 0, 0, 0, 0.11, 0.11, 0.05), 0x35352f);
      k.add(geoSph(), M(0.14, 0.17, 0.34, 0, 0, 0, 0.11, 0.11, 0.05), 0x35352f);
      k.add(geoSph(), M(0, 0.04, 0.62, 0, 0, 0, 0.06, 0.06, 0.06), 0xe8a0a0);
      k.add(geoSph(), M(-0.1, 0.13, 0.5, 0, 0, 0, 0.05, 0.05, 0.04), 0xf4f4e0);
      k.add(geoSph(), M(0.1, 0.13, 0.5, 0, 0, 0, 0.05, 0.05, 0.04), 0xf4f4e0);
    });
    const ratMat = new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true });
    const ratTailGeo = new THREE.CylinderGeometry(0.035, 0.065, 1.05, 5);
    const ratTailMat = new THREE.MeshLambertMaterial({ color: 0xa08a80, flatShading: true });
    for (let i = 0; i < ratCap; i++) {
      const grp = new THREE.Group();
      grp.add(new THREE.Mesh(ratBodyGeo, ratMat));
      const tail = new THREE.Mesh(ratTailGeo, ratTailMat);
      tail.rotation.x = -Math.PI / 2;
      tail.position.set(0, 0.05, -0.85);
      grp.add(tail);
      grp.visible = false;
      sprintRoot.add(grp);
      ratVisuals.push({ grp, tail, phase: i * 1.9 });
    }

    /* --- 井盖：铁圆盘 + 格栅纹 --- */
    const mhCap = quality === 'low' ? 3 : 4;
    const mhGeo = mergedGeo((k) => {
      k.add(geoCyli(), M(0, 0, 0, Math.PI / 2, 0, 0, 1, 0.12, 1), 0x6a6a60);
      k.add(geoTorus(1, 0.07, 6, 26), M(0, 0, 0.06, 0, 0, 0, 0.99, 0.99, 1), 0x8a8a7a);
      for (let ix = -2; ix <= 2; ix++) {
        const x = ix * 0.36;
        const hh = Math.sqrt(Math.max(0.02, 1 - x * x));
        k.add(geoBox(), M(x, 0, 0.08, 0, 0, 0, 0.09, hh * 2, 0.06), 0x4a4a42);
      }
      for (let iy = -2; iy <= 2; iy++) {
        const y = iy * 0.36;
        const hw = Math.sqrt(Math.max(0.02, 1 - y * y));
        k.add(geoBox(), M(0, y, 0.1, 0, 0, 0, hw * 2, 0.09, 0.06), 0x54544a);
      }
    });
    const mhMat = new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true, color: 0x9a9a8a });
    for (let i = 0; i < mhCap; i++) {
      const grp = new THREE.Group();
      const disc = new THREE.Mesh(mhGeo, mhMat);
      grp.add(disc);
      grp.visible = false;
      sprintRoot.add(grp);
      manholeVisuals.push({ grp, disc, phase: i * 2.3 });
    }

    /* --- 水流带：顺流绿 / 逆流红，贴墙滚动的箭头 --- */
    const curCap = quality === 'low' ? 5 : 9;
    const arrowTex0 = texFlowArrows();
    for (let i = 0; i < curCap; i++) {
      const grp = new THREE.Group();
      const ringMat = new THREE.MeshBasicMaterial({
        color: 0x6bff8a, transparent: true, opacity: 0.45, blending: THREE.AdditiveBlending,
        depthWrite: false, side: THREE.DoubleSide,
      });
      const ring = new THREE.Mesh(new THREE.TorusGeometry(1, 0.045, 5, 26), ringMat);
      grp.add(ring);
      let plane = null, planeMat = null;
      if (quality !== 'low') {
        const tex = arrowTex0.clone();
        tex.needsUpdate = true;
        tex.repeat.set(2.6, 1);
        planeMat = new THREE.MeshBasicMaterial({
          map: tex, color: 0x6bff8a, transparent: true, opacity: 0.5,
          blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
        });
        plane = new THREE.Mesh(new THREE.PlaneGeometry(1.9, 0.95), planeMat);
        plane.position.z = -0.9;
        grp.add(plane);
      }
      grp.visible = false;
      sprintRoot.add(grp);
      currentVisuals.push({ grp, ring, ringMat, plane, planeMat, phase: i * 1.1 });
    }

    sprintTheme = themeId;
  }

  /** 水雷爆炸：冲击波 + 水花 + 闪屏震屏（复用 vfx） */
  function mineBlast(x, y, z, r) {
    vfx.emit('shock', { x, y, z, radius: r * 5.4, life: 0.5, color: 0xffd9a0 });
    vfx.emit('shock', { x, y, z, radius: r * 3.4, life: 0.8, color: 0xff7a3a });
    vfx.emit('burst', { x, y, z, n: quality === 'low' ? 8 : 20, power: 640, color: 0xffe0b0 });
    vfx.emit('bubbles', { x, y, z, n: quality === 'low' ? 8 : 18, color: 0xdfffe8, spread: r * 3 });
    flash(0xffb070, 0.22);
    addShake(0.8);
  }

  /** 每帧同步 world.boosts / hazards(mine/gate) 到视觉池 */
  function updateSprint(game, dt) {
    const w = game?.world;
    if (!w) {
      if (sprintRoot) sprintRoot.visible = false;
      return;
    }
    if (sprintTheme !== themeId) { sprintTheme = themeId; buildSprintVisuals(); }
    if (!sprintRoot) return;
    sprintRoot.visible = true;
    const st = sprintStyle();
    const p = w.player || {};
    const px = p.x ?? 0, py = p.y ?? MIDY, pz = p.z ?? 0;
    // 只渲染玩家附近（侧视可视范围有限，优先用有限池子展示最近的对象）
    const x0 = px - 220, x1 = px + 1500;

    // ---- 加速带 ----
    const boosts = w.boosts ?? [];
    const lowQ = quality === 'low';
    let bi = 0;
    for (let i = 0; i < boosts.length && bi < boostVisuals.length; i++) {
      const b = boosts[i];
      if ((b.x ?? 0) < x0 || (b.x ?? 0) > x1) continue;
      const v = boostVisuals[bi++];
      const r = b.r ?? 110;
      v.grp.visible = true;
      v.grp.position.set(b.z ?? 0, -(b.y ?? MIDY), b.x ?? 0);
      v.grp.scale.setScalar(r * 0.82);
      v.grp.rotation.z = Math.sin(time * 1.5 + v.phase) * 0.05;
      v.ring1.material.opacity = 0.6 + Math.sin(time * 3.2 + v.phase) * 0.2;
      v.ring2.material.opacity = 0.35 + Math.sin(time * 2.6 + v.phase + 1) * 0.15;
      if (v.glow) v.glow.material.opacity = 0.3 + Math.sin(time * 4 + v.phase) * 0.12;
      for (let a = 0; a < v.arrows.length; a++) {
        const ar = v.arrows[a];
        if (!ar.userData.axis) { ar.position.z = Math.sin(time * 3 + v.phase + a) * 0.04; continue; }
        const k = (time * 1.4 + ar.userData.base + v.phase) % 1;
        ar.position.z = -0.4 + k * 0.8;
        ar.scale.setScalar(0.75 + Math.sin(k * Math.PI) * 0.55);
      }
      if (v.core) {
        v.core.position.z = Math.sin(time * 2.4 + v.phase) * 0.06;
        v.core.material.opacity = 0.6 + Math.sin(time * 5 + v.phase) * 0.25;
      }
      // 穿过瞬间：发光粒子 + 气泡
      if (v.prevPx !== undefined && v.prevPx < (b.x ?? 0) && px >= (b.x ?? 0)) {
        vfx.emit('burst', { x: b.z ?? 0, y: -(b.y ?? MIDY), z: b.x ?? 0, n: lowQ ? 5 : 12, power: 360, color: st.accent, spectrum: false });
        vfx.emit('bubbles', { x: b.z ?? 0, y: -(b.y ?? MIDY), z: b.x ?? 0, n: lowQ ? 4 : 10, color: st.glow, spread: r * 2.2 });
      }
      v.prevPx = px;
    }
    for (; bi < boostVisuals.length; bi++) boostVisuals[bi].grp.visible = false;

    // ---- 水雷 / 闸门 ----
    const seenMines = new Set();
    const seenGates = new Set();
    let mi = 0, gi = 0;
    for (let i = 0; i < w.hazards.length; i++) {
      const h = w.hazards[i];
      if (h.type === 'mine') {
        seenMines.add(h);
        if (h.hit || h.dead || h.exploded || h.alive === false) continue;
        mineTrack.set(h, { x: h.x ?? 0, y: h.y ?? MIDY, z: h.z ?? 0, r: h.r ?? 34 });
        if ((h.x ?? 0) < x0 || (h.x ?? 0) > x1) continue;
        if (mi >= mineVisuals.length) continue;
        const v = mineVisuals[mi++];
        const r = h.r ?? 34;
        v.grp.visible = true;
        v.grp.position.set(h.z ?? 0, -(h.y ?? MIDY) + Math.sin(time * 1.4 + v.phase) * 4, h.x ?? 0);
        v.grp.scale.setScalar(r);
        v.grp.rotation.y = time * (0.35 + (v.phase % 0.2)) + v.phase;
        const dist = Math.hypot((h.x ?? 0) - px, (h.y ?? MIDY) - py, (h.z ?? 0) - pz);
        const warn = clamp01(1 - dist / 900);
        const blink = Math.sin(time * (5 + warn * 20) + v.phase) > 0;
        v.light.material.opacity = 0.3 + (blink ? 0.7 : 0.1) * (0.5 + warn);
        v.light.material.color.setHex(warn > 0.45 ? 0xff2a1a : 0xff7a3a);
        v.light.scale.setScalar(0.9 + warn * 0.5 + (blink ? 0.15 : 0));
        for (let t = 0; t < v.tentacles.length; t++) {
          const tm = v.tentacles[t];
          const a = tm.userData.ang;
          tm.rotation.z = Math.sin(time * 1.8 + a + v.phase) * 0.22;
          tm.rotation.x = Math.cos(time * 1.5 + a) * 0.18;
        }
        if (warn > 0.4 && Math.random() < 0.12) {
          vfx.emit('bubbles', { x: h.z ?? 0, y: -(h.y ?? MIDY) + 30, z: h.x ?? 0, n: 1, color: 0xff9a5a, spread: 40 });
        }
      } else if (h.type === 'gate') {
        seenGates.add(h);
        if (h.hit || h.dead) continue;
        gateTrack.set(h, { x: h.x ?? 0, y: h.y ?? MIDY, z: h.z ?? 0, r: h.r ?? TR });
        if ((h.x ?? 0) < x0 || (h.x ?? 0) > x1) continue;
        if (gi >= gateVisuals.length) continue;
        const v = gateVisuals[gi++];
        const r = h.r ?? TR;
        v.grp.visible = true;
        v.grp.position.set(h.z ?? 0, -(h.y ?? MIDY), h.x ?? 0);
        v.grp.scale.setScalar(Math.max(r * 1.8, 120));
        v.grp.rotation.z = Math.sin(time * 0.6 + v.phase) * 0.02;
        v.scan.position.y = Math.sin(time * 1.6 + v.phase) * 0.9;
        v.scan.material.opacity = 0.25 + Math.sin(time * 4 + v.phase) * 0.15;
      }
    }
    for (; mi < mineVisuals.length; mi++) mineVisuals[mi].grp.visible = false;
    for (; gi < gateVisuals.length; gi++) gateVisuals[gi].grp.visible = false;

    // ---- 排污管喷柱（管口常驻；jetT>0 时横向喷水柱） ----
    let pj = 0;
    const seenPipes = new Set();
    for (let i = 0; i < w.hazards.length; i++) {
      const h = w.hazards[i];
      if (h.type !== 'pipejet') continue;
      seenPipes.add(h);
      const jetT = h.jetT ?? 0;
      const dz = h.dirZ ?? (Math.random() < 0.5 ? 1 : -1);
      // 管口从墙边朝前喷（侧视能看到完整水柱），dirZ 只做轻微横向偏移
      const dir = _sv.set(dz * 0.22, 0.3, 1);
      dir.normalize();
      const mx = (h.z ?? 0) + dir.x * 46, my = -(h.y ?? MIDY) + dir.y * 46, mz = (h.x ?? 0) + dir.z * 46;
      const rec = pipeTrack.get(h);
      if ((h.x ?? 0) > x0 && (h.x ?? 0) < x1 && pj < pipeVisuals.length) {
        const v = pipeVisuals[pj++];
        v.grp.visible = true;
        v.grp.position.set(h.z ?? 0, -(h.y ?? MIDY), h.x ?? 0);
        v.grp.quaternion.setFromUnitVectors(_unitZ, dir);
        v.grp.scale.setScalar(h.r ? h.r * 0.9 : 30);
        v.jet.visible = jetT > 0;
        v.jet2.visible = jetT > 0;
        v.fan.visible = jetT > 0;
        if (jetT > 0) {
          v.fan.material.opacity = 0.42 + Math.sin(time * 13 + v.phase) * 0.14;
          v.fan.scale.set(4.4 + Math.sin(time * 9 + v.phase) * 0.7, 3.4 + Math.sin(time * 11 + v.phase) * 0.5, 1);
          v.jet.scale.set(1 + Math.sin(time * 9 + v.phase) * 0.14, 1 + Math.sin(time * 11 + v.phase) * 0.2, 1);
          v.jet.material.opacity = 0.26 + Math.sin(time * 14 + v.phase) * 0.08;
          v.jet2.material.opacity = 0.4 + Math.sin(time * 17 + v.phase + 1) * 0.12;
        }
      }
      if (jetT > 0 && Math.random() < (lowQ ? 0.5 : 0.85)) {
        vfx.emit('bubbles', { x: mx, y: my, z: mz, n: lowQ ? 1 : 2, color: 0xa89a4a, spread: 40 });
      }
      if (rec && rec.jetT > 0.02 && jetT <= 0.02) {
        vfx.emit('burst', { x: mx, y: my, z: mz, n: lowQ ? 6 : 14, power: 460, color: 0x9a8a3a });
        vfx.emit('bubbles', { x: mx, y: my, z: mz, n: lowQ ? 4 : 10, color: 0xb8c88a, spread: 150 });
      }
      pipeTrack.set(h, { mx, my, mz, jetT, dz });
    }
    for (const [h, rec] of pipeTrack) {
      if (!seenPipes.has(h)) {
        vfx.emit('burst', { x: rec.mx, y: rec.my, z: rec.mz, n: lowQ ? 6 : 14, power: 460, color: 0x9a8a3a });
        pipeTrack.delete(h);
      }
    }
    for (; pj < pipeVisuals.length; pj++) pipeVisuals[pj].grp.visible = false;

    // ---- 老鼠 ----
    let ri = 0;
    for (let i = 0; i < w.hazards.length; i++) {
      const h = w.hazards[i];
      if (h.type !== 'rat' || h.alive === false || h.hit) continue;
      if ((h.x ?? 0) < x0 || (h.x ?? 0) > x1) continue;
      if (ri >= ratVisuals.length) continue;
      const v = ratVisuals[ri++];
      const r = h.r ?? 16;
      v.grp.visible = true;
      v.grp.position.set(h.z ?? 0, -(h.y ?? MIDY), h.x ?? 0);
      const dir = _sv.set(0, -(h.vy ?? 0), h.vx ?? 520);
      if (dir.lengthSq() < 1e-4) dir.set(0, 0, 1);
      dir.normalize();
      v.grp.quaternion.setFromUnitVectors(_unitZ, dir);
      v.grp.rotateY(0.55 + Math.sin(time * 6 + v.phase) * 0.45);
      v.grp.scale.setScalar(r * 2.0);
      v.tail.rotation.z = Math.sin(time * 12 + v.phase) * 0.55;
      v.tail.rotation.x = -Math.PI / 2 + Math.sin(time * 9 + v.phase) * 0.28;
    }
    for (; ri < ratVisuals.length; ri++) ratVisuals[ri].grp.visible = false;

    // ---- 井盖 ----
    let mhi = 0;
    for (let i = 0; i < w.hazards.length; i++) {
      const h = w.hazards[i];
      if (h.type !== 'manhole' || h.alive === false || h.hit) continue;
      if ((h.x ?? 0) < x0 || (h.x ?? 0) > x1) continue;
      if (mhi >= manholeVisuals.length) continue;
      const v = manholeVisuals[mhi++];
      const r = h.r ?? 110;
      v.grp.visible = true;
      v.grp.position.set(h.z ?? 0, -(h.y ?? MIDY), h.x ?? 0);
      const dir = _sv.set(0, -(h.vy ?? 0), h.vx ?? 0);
      if (dir.lengthSq() < 1e-4) dir.set(0, 1, 0);
      dir.normalize();
      v.grp.quaternion.setFromUnitVectors(_unitZ, dir);
      v.grp.scale.setScalar(r);
      v.disc.rotation.z = time * 1.7 + v.phase;
    }
    for (; mhi < manholeVisuals.length; mhi++) manholeVisuals[mhi].grp.visible = false;

    // ---- 水流带：顺流绿 / 逆流红 ----
    const currents = w.currents ?? [];
    let ci = 0;
    for (let i = 0; i < currents.length; i++) {
      const c = currents[i];
      if ((c.x ?? 0) < x0 || (c.x ?? 0) > x1) continue;
      if (ci >= currentVisuals.length) continue;
      const v = currentVisuals[ci++];
      const r = c.r ?? 130;
      const withFlow = (c.dir ?? 1) >= 0;
      v.grp.visible = true;
      v.grp.position.set(c.z ?? 0, -(c.y ?? MIDY), c.x ?? 0);
      v.grp.scale.setScalar(r);
      // 面向镜头：环和滚动箭头在任何视角都能看清（侧视=横版箭头）
      v.grp.quaternion.copy(camera.quaternion);
      const col = withFlow ? 0x6bff8a : 0xff6a5a;
      v.ringMat.color.setHex(col);
      v.ringMat.opacity = 0.3 + Math.sin(time * 3 + v.phase) * 0.12;
      if (v.planeMat) {
        v.planeMat.color.setHex(col);
        v.planeMat.opacity = 0.36 + Math.sin(time * 2.5 + v.phase) * 0.12;
        v.planeMat.map.offset.x += dt * (withFlow ? 0.9 : -0.9);
      }
      v.grp.rotation.z = Math.sin(time * 1.2 + v.phase) * 0.06;
    }
    for (; ci < currentVisuals.length; ci++) currentVisuals[ci].grp.visible = false;

    // 水雷消失/被撞 → 爆炸（数据被移除或标记 hit/dead）
    for (const [h, rec] of mineTrack) {
      if (!seenMines.has(h) || h.hit || h.dead || h.exploded || h.alive === false) {
        mineBlast(rec.z, -rec.y, rec.x, rec.r);
        mineTrack.delete(h);
      }
    }
    // 闸门被撞/移除：火花（无爆炸）
    for (const [h, rec] of gateTrack) {
      if (!seenGates.has(h) || h.hit || h.dead) {
        vfx.emit('burst', { x: rec.z, y: -rec.y, z: rec.x, n: lowQ ? 5 : 12, power: 420, color: st.gold });
        gateTrack.delete(h);
      }
    }
  }

  /* ---------------------------- 相机与屏幕特效 ---------------------------- */
  const camLook = new THREE.Vector3(0, CENTER3 + 60, 800);
  const camLookTarget = new THREE.Vector3();
  const tmpV = new THREE.Vector3();
  let shake = 0;
  let fovKick = 0;

  const flashMat = new THREE.MeshBasicMaterial({
    color: 0xffffff, transparent: true, opacity: 0, blending: THREE.AdditiveBlending,
    depthTest: false, depthWrite: false, side: THREE.DoubleSide,
  });
  const flashMesh = new THREE.Mesh(new THREE.PlaneGeometry(4.2, 2.5), flashMat);
  flashMesh.position.set(0, 0, -1.6);
  flashMesh.renderOrder = 999;
  flashMesh.visible = false;
  camera.add(flashMesh);
  let flashV = 0;

  const LINE_N = quality === 'low' ? 26 : 56;
  const linePos = new Float32Array(LINE_N * 2 * 3);
  const lineData = [];
  for (let i = 0; i < LINE_N; i++) {
    lineData.push({ a: Math.random() * TAU, r: 0.72 + Math.random() * 0.7, d: Math.random() * 90, len: 26 + Math.random() * 40 });
  }
  const lineGeo = new THREE.BufferGeometry();
  lineGeo.setAttribute('position', new THREE.BufferAttribute(linePos, 3).setUsage(THREE.DynamicDrawUsage));
  const lineMat = new THREE.LineBasicMaterial({
    color: 0xd8ffb0, transparent: true, opacity: 0, blending: THREE.AdditiveBlending,
    depthTest: false, depthWrite: false,
  });
  const speedLines = new THREE.LineSegments(lineGeo, lineMat);
  speedLines.frustumCulled = false;
  speedLines.renderOrder = 998;
  speedLines.visible = false;
  camera.add(speedLines);
  let lineIntensity = 0;

  // 第一人称泳镜遮罩 + 镜头糊屎层（相机子物体，仅 fp 模式显示）
  fpMaskMat = new THREE.MeshBasicMaterial({
    map: texGoggles(), transparent: true, opacity: 0, depthTest: false, depthWrite: false, side: THREE.DoubleSide,
  });
  fpMaskMesh = new THREE.Mesh(new THREE.PlaneGeometry(4.4, 2.6), fpMaskMat);
  fpMaskMesh.position.set(0, 0, -1.52);
  fpMaskMesh.renderOrder = 995;
  fpMaskMesh.visible = false;
  camera.add(fpMaskMesh);
  fpSplatMat = new THREE.MeshBasicMaterial({
    map: texLensSplat(), transparent: true, opacity: 0, depthTest: false, depthWrite: false, side: THREE.DoubleSide,
  });
  fpSplatMesh = new THREE.Mesh(new THREE.PlaneGeometry(4.4, 2.6), fpSplatMat);
  fpSplatMesh.position.set(0, 0, -1.48);
  fpSplatMesh.renderOrder = 996;
  fpSplatMesh.visible = false;
  camera.add(fpSplatMesh);

  /* ------------------------------ 工具 ------------------------------ */
  function setSim(obj, x, y, z) { obj.position.set(z ?? 0, -(y ?? MIDY), x ?? 0); }

  function project(x, y, z) {
    tmpV.set(z ?? 0, -(y ?? MIDY), x ?? 0);
    const dist = camera.position.distanceTo(tmpV);
    tmpV.project(camera);
    return {
      x: (tmpV.x * 0.5 + 0.5) * W,
      y: (-tmpV.y * 0.5 + 0.5) * H,
      scale: clamp(1100 / Math.max(260, dist), 0.22, 2.6),
      visible: tmpV.z > -1 && tmpV.z < 1,
    };
  }

  function flash(color, power) {
    flashMat.color.setHex(color ?? 0xffffff);
    flashV = Math.min(0.5, Math.max(flashV, power));
  }
  function addShake(v) { shake = Math.min(2.6, shake + v); }

  /* --------------------------- 主题构建 --------------------------- */
  function disposeGroup(group) {
    if (!group) return;
    const mats = new Set();
    group.traverse((o) => {
      if (!o.material) return;
      const arr = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of arr) mats.add(m);
    });
    for (const m of mats) {
      if (m === swimMat || m === previewMat) continue; // 全局/常驻材质，不能 dispose
      m.dispose?.();
    }
    group.traverse((o) => {
      if (o.isSprite) return; // Sprite 共享内部几何，不能 dispose
      if (o.geometry && o.geometry.userData && o.geometry.userData.owned) o.geometry.dispose();
    });
  }

  /* --------------------- 选手自定义（game.settings 同步） --------------------- */
  /** 每帧比对 game.settings：颜色类变化才重建玩家模型；泳姿变化在动画层做过渡 */
  function syncPlayerStyle(game) {
    const s = normalizeSettings(game?.settings);
    gameSettings = s;
    const key = styleKeyOf(s);
    if (key === playerStyleKey && player) return s;
    playerStyleKey = key;
    if (player) { scene.remove(player.group); disposeGroup(player.group); }
    player = createSwimmer({ cap: s.cap, brief: s.brief, skin: s.skin, hair: s.hair, stroke: s.stroke, scale: 2.9, fpArms: true });
    scene.add(player.group);
    return s;
  }

  function rebuildPreview(s) {
    if (preview) { previewTilt.remove(preview.group); disposeGroup(preview.group); }
    preview = createSwimmer({ cap: s.cap, brief: s.brief, skin: s.skin, hair: s.hair, stroke: s.stroke, scale: 1.75, material: previewMat });
    previewStyleKey = styleKeyOf(s);
    previewTilt.add(preview.group);
    // 展示台跟着队色换（泳帽色）
    previewHaloMat.color.setHex(s.cap);
    previewRingMat.color.setHex(s.cap);
    previewDiscMat.color.setHex(s.cap);
  }

  const _pv = new THREE.Vector3();
  const _pv2 = new THREE.Vector3();
  const _pvUp = new THREE.Vector3(0, 1, 0);

  /** customize 场景：右侧约 3/4 处放一个缓慢悬浮/转身的选手，3/4 侧面机位，套用 settings */
  function updateCustomize(game, dt) {
    const s = syncPlayerStyle(game);
    if (!preview || previewStyleKey !== styleKeyOf(s)) rebuildPreview(s);
    previewRoot.visible = true;
    rimLight.intensity = 2.2;

    // 3/4 侧面机位：全身在画面右侧约 80%（避开左侧 66% 面板），朝向角色胸口高度
    camera.position.x = damp(camera.position.x, 240, 4.2, dt);
    camera.position.y = damp(camera.position.y, PREVIEW_POS.y + 90, 4.2, dt);
    camera.position.z = damp(camera.position.z, PREVIEW_POS.z - 1950, 4.2, dt);
    _pv.copy(PREVIEW_POS).sub(camera.position).normalize();
    _pv2.crossVectors(_pv, _pvUp).normalize();
    const dist = camera.position.distanceTo(PREVIEW_POS);
    const halfW = Math.tan((camera.fov * Math.PI) / 360) * dist * (W / H);
    camLookTarget.copy(PREVIEW_POS).addScaledVector(_pv2, -halfW * 0.44);
    camLookTarget.y = PREVIEW_POS.y + 6;
    camLook.lerp(camLookTarget, 1 - Math.exp(-5 * dt));
    camera.lookAt(camLook);
    camera.fov = damp(camera.fov, 36, 4, dt);
    camera.updateProjectionMatrix();

    rimLight.position.set(camera.position.x + 160, camera.position.y + 260, camera.position.z + 380);

    // 展示姿态：整体上仰约 57°（头朝上），绕世界竖直轴缓慢转身（正面 3/4 为主）+ 悬浮
    previewTilt.rotation.x = damp(previewTilt.rotation.x, -0.92, 4, dt);
    previewPivot.rotation.y = Math.PI + Math.sin(time * 0.4) * 0.42;
    preview.group.position.set(0, Math.sin(time * 1.15) * 16, 0);
    preview.group.rotation.set(0, 0, 0);
    preview.update(time, {
      stroke: s.stroke, dt, bulk: 0.14 + Math.sin(time * 0.9) * 0.05,
      spraying: false, overdrive: 0, hitFlash: 0,
    });
    // 展示台呼吸/旋转
    previewRoot.position.set(0, 0, 0);
    previewHaloMat.opacity = 0.3 + Math.sin(time * 1.2) * 0.05;
    previewRingMat.opacity = 0.38 + Math.sin(time * 2.1) * 0.1;
    previewRing.rotation.z = time * 0.35;
    previewDiscMat.opacity = 0.08 + Math.sin(time * 2.1 + 1) * 0.03;
    updateTheme(0, dt);
  }

  function buildTheme(level) {
    if (themeRoot) { scene.remove(themeRoot); disposeGroup(themeRoot); themeRoot = null; }
    segments = [];
    tunnelMesh = null; floorMesh = null; bubblePoints = null; trashMesh = null; finishGroup = null; sideBackdrop = null;
    const id = level?.theme && THEMES[level.theme] ? level.theme : 'sewer';
    themeId = id;
    const cfg = THEMES[id];
    themeCfg = cfg;
    const length = level?.length ?? 26000;

    scene.background = new THREE.Color(cfg.bg);
    scene.fog.color.setHex(cfg.fog);
    scene.fog.near = cfg.fogNear;
    scene.fog.far = cfg.fogFar;
    hemi.color.setHex(cfg.hemiSky);
    hemi.groundColor.setHex(cfg.hemiGround);
    hemi.intensity = cfg.hemiI;
    sun.color.setHex(cfg.sun);
    sun.intensity = cfg.sunI;

    const root = new THREE.Group();
    themeRoot = root;
    scene.add(root);
    buildSprintVisuals();

    // 隧道内壁
    const wallTex = texWall(cfg.wall);
    wallTex.wrapS = THREE.MirroredRepeatWrapping;
    wallTex.repeat.set(9, Math.max(12, Math.round(length / 560)));
    wallTex.needsUpdate = true;
    const tunnelGeo = new THREE.CylinderGeometry(TR, TR, length + 5000, 40, 1, true);
    tunnelGeo.userData.owned = true;
    tunnelMesh = new THREE.Mesh(tunnelGeo, new THREE.MeshLambertMaterial({ map: wallTex, color: 0xccd8b8, side: THREE.BackSide }));
    tunnelMesh.rotation.x = Math.PI / 2;
    tunnelMesh.position.set(0, CENTER3, length / 2);
    tunnelMesh.frustumCulled = false;
    root.add(tunnelMesh);

    // 侧视远景幕布：横向大墙，side 模式下填充背景（近处墙面会隐藏）
    const bdTex = texSideBack(id).clone();
    bdTex.wrapS = THREE.RepeatWrapping;
    bdTex.wrapT = THREE.RepeatWrapping;
    bdTex.repeat.set(10, 3);
    bdTex.needsUpdate = true;
    const bdGeo = new THREE.PlaneGeometry(10 * 640, 2 * TR + 760);
    bdGeo.userData.owned = true;
    sideBackdrop = new THREE.Mesh(bdGeo, new THREE.MeshBasicMaterial({
      map: bdTex, color: 0xf2ffd8, transparent: true, opacity: 0, depthWrite: false, fog: false,
    }));
    sideBackdrop.rotation.y = -Math.PI / 2;
    sideBackdrop.position.set(680, CENTER3, 0);
    sideBackdrop.visible = false;
    sideBackdrop.frustumCulled = false;
    root.add(sideBackdrop);

    // 地面水流
    floorTex = texFlow(cfg.wall);
    floorTex.repeat.set(3, 22);
    floorTex.needsUpdate = true;
    const floorGeo = new THREE.PlaneGeometry(680, 15000);
    floorGeo.userData.owned = true;
    floorMesh = new THREE.Mesh(floorGeo, new THREE.MeshBasicMaterial({
      map: floorTex, transparent: true, opacity: 0.28, blending: THREE.AdditiveBlending, depthWrite: false,
    }));
    floorMesh.rotation.x = -Math.PI / 2;
    floorMesh.position.set(0, CENTER3 - (TR - 84), 0);
    floorMesh.frustumCulled = false;
    root.add(floorMesh);

    // 装饰段（合并几何，池化循环）
    themeMats = buildThemeMats(cfg);
    const segCount = quality === 'low' ? 6 : 8;
    for (let i = 0; i < segCount; i++) {
      const g = cfg.build(0x51ab0000 + i * 7919, themeMats);
      g.position.set(0, CENTER3, i * SEG);
      g.userData.seg = -999999;
      root.add(g);
      segments.push(g);
    }

    // 终点闸门
    if (!level?.boss) {
      const fin = new THREE.Group();
      const ring = new THREE.Mesh(geoTorus(TR - 44, 24, 8, 24), new THREE.MeshBasicMaterial({
        color: cfg.accent, transparent: true, opacity: 0.9,
        blending: THREE.AdditiveBlending, depthWrite: false,
      }));
      fin.add(ring);
      const halo = new THREE.Mesh(geoCircle(), new THREE.MeshBasicMaterial({
        color: cfg.accent, transparent: true, opacity: 0.22,
        blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
      }));
      halo.scale.setScalar(TR - 70);
      fin.add(halo);
      fin.position.set(0, CENTER3, length - 300);
      root.add(fin);
      finishGroup = fin;
    }

    buildAmbience(cfg, root);
    buildSurface(level);
  }

  function buildAmbience(cfg, root) {
    const n = quality === 'low' ? 90 : 160;
    const pos = new Float32Array(n * 3);
    bubbleData = [];
    for (let i = 0; i < n; i++) {
      const d = {
        x: Math.random() * 4400 - 700,
        y: (Math.random() * 2 - 1) * (TR - 60),
        z: (Math.random() * 2 - 1) * (TR - 60),
        sp: 10 + Math.random() * 40,
        ph: Math.random() * TAU,
        rise: 18 + Math.random() * 40,
      };
      bubbleData.push(d);
      pos[i * 3] = d.z; pos[i * 3 + 1] = d.y + CENTER3; pos[i * 3 + 2] = d.x;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
    bubblePoints = new THREE.Points(geo, new THREE.PointsMaterial({
      size: 11, map: texGlow(), color: cfg.bubble, transparent: true, opacity: 0.28,
      blending: THREE.AdditiveBlending, depthWrite: false, sizeAttenuation: true,
    }));
    bubblePoints.frustumCulled = false;
    root.add(bubblePoints);

    // 悬浮垃圾
    const tn = quality === 'low' ? 16 : 32;
    trashData = [];
    trashMesh = new THREE.InstancedMesh(geoBox(), new THREE.MeshLambertMaterial({ color: 0xffffff }), tn);
    trashMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    trashMesh.frustumCulled = false;
    trashDummy = new THREE.Object3D();
    for (let i = 0; i < tn; i++) {
      const d = {
        x: Math.random() * 4400 - 700,
        y: (Math.random() * 2 - 1) * (TR - 100),
        z: (Math.random() * 2 - 1) * (TR - 100),
        s: 4 + Math.random() * 13,
        rx: Math.random() * 3, ry: Math.random() * 3, rz: Math.random() * 3,
        sp: 6 + Math.random() * 26,
      };
      trashData.push(d);
      trashDummy.position.set(d.z, d.y + CENTER3, d.x);
      trashDummy.scale.set(d.s, d.s * 0.55, d.s * 1.7);
      trashDummy.rotation.set(d.rx, d.ry, d.rz);
      trashDummy.updateMatrix();
      trashMesh.setMatrixAt(i, trashDummy.matrix);
      tmpCol.setHex(cfg.trash).offsetHSL(0, 0, (Math.random() - 0.5) * 0.15);
      trashMesh.setColorAt(i, tmpCol);
    }
    trashMesh.instanceMatrix.needsUpdate = true;
    if (trashMesh.instanceColor) trashMesh.instanceColor.needsUpdate = true;
    root.add(trashMesh);
  }

  /* ========================================================================== */
  /* 水面 + 水面上方布景（task-9）                                              */
  /* ========================================================================== */
  function disposeSurface() {
    if (surfaceRoot) { scene.remove(surfaceRoot); disposeGroup(surfaceRoot); }
    surfaceRoot = null;
    waterMesh = waterShimmer = waterFoamL = waterFoamR = skyTint = null;
    waterTex = waterTex2 = null;
    surfaceProps = [];
    floaters = null;
    floaterData = [];
    floaterGlow = [];
    foamPatches = [];
  }

  function buildSurface(level) {
    disposeSurface();
    const id = THEMES[themeId] ? themeId : 'sewer';
    const cfg = THEMES[id];
    waterY = -(level?.surfaceY ?? gameRef?.world?.surfaceY ?? TUNNEL.SURFACE ?? 250);
    const root = new THREE.Group();
    root.frustumCulled = false;
    surfaceRoot = root;
    scene.add(root);

    const LEN = 16000, WW = 720;

    // 1) 水面主层：波纹 + 泡沫贴图（半透明，不写深度避免遮挡排序问题）
    waterTex = texWaterBase(id);
    waterTex.repeat.set(3, 40);
    const wg = new THREE.PlaneGeometry(WW, LEN);
    wg.userData.owned = true;
    waterMesh = new THREE.Mesh(wg, new THREE.MeshBasicMaterial({
      map: waterTex, color: 0xffffff, transparent: true, opacity: 0.44,
      depthWrite: false, side: THREE.DoubleSide,
    }));
    waterMesh.rotation.x = -Math.PI / 2;
    waterMesh.position.set(0, waterY, 3000);
    waterMesh.frustumCulled = false;
    root.add(waterMesh);

    // 2) 水面高光层（叠加混合，滚动方向不同）
    waterTex2 = texWaterShimmer(id);
    waterTex2.repeat.set(2, 62);
    const wg2 = new THREE.PlaneGeometry(WW, LEN);
    wg2.userData.owned = true;
    waterShimmer = new THREE.Mesh(wg2, new THREE.MeshBasicMaterial({
      map: waterTex2, color: 0xffffff, transparent: true, opacity: 0.5,
      blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
    }));
    waterShimmer.rotation.x = -Math.PI / 2;
    waterShimmer.position.set(0, waterY + 2.5, 3000);
    waterShimmer.frustumCulled = false;
    root.add(waterShimmer);

    // 3) 水线泡沫（两侧墙面与水面交界）
    const foamMat = new THREE.MeshBasicMaterial({
      color: cfg.waterHi, transparent: true, opacity: 0.75,
      blending: THREE.AdditiveBlending, depthWrite: false, fog: false,
    });
    const fg = new THREE.BoxGeometry(10, 4, LEN);
    fg.userData.owned = true;
    waterFoamL = new THREE.Mesh(fg, foamMat);
    waterFoamL.position.set(-WW * 0.47, waterY + 3, 3000);
    waterFoamL.frustumCulled = false;
    root.add(waterFoamL);
    waterFoamR = new THREE.Mesh(fg, foamMat);
    waterFoamR.position.set(WW * 0.47, waterY + 3, 3000);
    waterFoamR.frustumCulled = false;
    root.add(waterFoamR);

    // 4) 水面之上的空气层微光（far 视角能看出水面分割）
    const tg = new THREE.PlaneGeometry(WW, LEN);
    tg.userData.owned = true;
    skyTint = new THREE.Mesh(tg, new THREE.MeshBasicMaterial({
      color: cfg.skyGlow, transparent: true, opacity: 0.1,
      blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, fog: false,
    }));
    skyTint.rotation.x = -Math.PI / 2;
    skyTint.position.set(0, waterY + 74, 3000);
    skyTint.frustumCulled = false;
    root.add(skyTint);

    // 5) 水面之上：按主题的光柱 + 拱形洞顶 + 倒影
    const airTop = CENTER3 + TR - 20;
    const shaftH = Math.max(60, airTop - waterY);
    const shaftCol = id === 'reef' ? 0x9fe4ff : id === 'abyss' ? 0xffd76a : 0xcaffb0;
    for (let i = 0; i < 3; i++) {
      const ga = new THREE.CylinderGeometry(16 + i * 8, 78 + i * 26, shaftH, 8, 1, true);
      ga.userData.owned = true;
      const m = new THREE.Mesh(ga, new THREE.MeshBasicMaterial({
        color: shaftCol, transparent: true, opacity: 0.11,
        blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, fog: false,
      }));
      m.position.set((i - 1) * 200, waterY + shaftH / 2, 700 + i * 1800);
      m.rotation.z = (i - 1) * 0.05;
      root.add(m);
      surfaceProps.push({ mesh: m, kind: 'shaft', baseOp: 0.11, phase: i * 2.1, span: 5400, x: (i - 1) * 200 });
    }
    // 拱形洞顶肋（上半环）
    const arcGeo = new THREE.TorusGeometry(TR - 46, 9, 4, 20, Math.PI);
    arcGeo.userData.owned = true;
    for (let i = 0; i < 3; i++) {
      const m = new THREE.Mesh(arcGeo, new THREE.MeshBasicMaterial({
        color: cfg.accent, transparent: true, opacity: 0.16,
        blending: THREE.AdditiveBlending, depthWrite: false, fog: false,
      }));
      m.position.set(0, CENTER3, 600 + i * 1600);
      root.add(m);
      surfaceProps.push({ mesh: m, kind: 'arch', span: 4800 });
    }
    // 水面倒影光带（ reef 霓虹 / abyss 金光）
    if (id === 'reef' || id === 'abyss') {
      const cols = id === 'reef' ? [0xff7ac8, 0x6ff3ff, 0xb7ff6a] : [0xffd76a, 0xd9a0ff, 0xff9a3c];
      for (let i = 0; i < 3; i++) {
        const gp = new THREE.PlaneGeometry(90 + i * 26, 1600);
        gp.userData.owned = true;
        const m = new THREE.Mesh(gp, new THREE.MeshBasicMaterial({
          color: cols[i], transparent: true, opacity: 0.16,
          blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, fog: false,
        }));
        m.rotation.x = -Math.PI / 2;
        m.position.set((i - 1) * 170, waterY + 4, 900 + i * 1900);
        root.add(m);
        surfaceProps.push({ mesh: m, kind: 'reflect', span: 5700, baseOp: 0.16, phase: i * 1.7 });
      }
    }
    // 月亮（reef）
    if (id === 'reef') {
      const moon = new THREE.Sprite(new THREE.SpriteMaterial({
        map: texGlow(), color: 0xcfeeff, transparent: true, opacity: 0.85,
        blending: THREE.AdditiveBlending, depthWrite: false, fog: false,
      }));
      moon.scale.set(560, 560, 1);
      moon.position.set(-300, waterY + 110, 2600);
      root.add(moon);
      surfaceProps.push({ mesh: moon, kind: 'moon' });
    }

    // 5.5) 水面浮沫/油膜斑块池（玩家贴水面喷射时冒出）
    foamPatches = [];
    {
      const foamN = quality === 'low' ? 10 : 18;
      for (let i = 0; i < foamN; i++) {
        const mat = new THREE.SpriteMaterial({
          map: texGlow(), color: 0x3a3a12, transparent: true, opacity: 0,
          depthWrite: false, fog: true,
        });
        const m = new THREE.Sprite(mat);
        m.visible = false;
        m.frustumCulled = false;
        root.add(m);
        foamPatches.push({ mesh: m, life: 0, max: 1, size: 90, growth: 200, phase: Math.random() * TAU, baseOp: 0.3, x: 0, z: 0 });
      }
      foamT = 0;
    }

    // 6) 漂浮物：浮标 / 垃圾 / 荷叶 / 灯笼 / 烛火（InstancedMesh，1 draw call）
    const cap = quality === 'low' ? 14 : 26;
    let fgeo, palette;
    if (id === 'sewer') {
      fgeo = geoBox();
      palette = [0x6b5a34, 0x8a7a3c, 0x3f4a2a, 0x7a6a4a];
    } else if (id === 'reef') {
      fgeo = geoSph();
      palette = [0xff9a3c, 0xff5a4d, 0x6ff3ff, 0xff7ac8];
    } else {
      fgeo = geoCyli();
      palette = [0xffd76a, 0xff9a3c, 0xd9b8ff];
    }
    floaters = new THREE.InstancedMesh(fgeo, new THREE.MeshLambertMaterial({ color: 0xffffff }), cap);
    floaters.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    floaters.frustumCulled = false;
    root.add(floaters);
    floaterData = [];
    const fc = new THREE.Color();
    for (let i = 0; i < cap; i++) {
      const d = {
        x: 400 + Math.random() * 4600,
        z: (Math.random() * 2 - 1) * 300,
        phase: Math.random() * TAU,
        s: id === 'abyss' ? 9 + Math.random() * 6 : 10 + Math.random() * 16,
        ry: Math.random() * TAU,
        spin: (Math.random() - 0.5) * 0.8,
        isTrash: id === 'sewer' && Math.random() < 0.5,
      };
      if (d.isTrash) d.s *= 1.6;
      floaterData.push(d);
      floaters.setColorAt(i, fc.setHex(palette[i % palette.length]));
    }
    if (floaters.instanceColor) floaters.instanceColor.needsUpdate = true;
    // 发光 sprites 跟随前几个漂浮物（reef 灯笼 / abyss 烛火）
    if (id !== 'sewer') {
      const glowN = quality === 'low' ? 2 : 5;
      for (let i = 0; i < glowN; i++) {
        const sm = new THREE.SpriteMaterial({
          map: texGlow(), color: id === 'reef' ? 0xffc870 : 0xffb04a,
          transparent: true, opacity: 0.55, blending: THREE.AdditiveBlending,
          depthWrite: false, fog: false,
        });
        const sp = new THREE.Sprite(sm);
        sp.scale.setScalar(id === 'reef' ? 90 : 70);
        root.add(sp);
        floaterGlow.push({ sprite: sp, idx: i });
      }
    }
  }

  /** 在玩家附近水面生成一块屎沫/油膜（污绿/暗黄，不贴镜头） */
  function spawnFoamPatch(p) {
    if (!foamPatches.length) return;
    let slot = null;
    for (let i = 0; i < foamPatches.length; i++) { if (foamPatches[i].life <= 0) { slot = foamPatches[i]; break; } }
    if (!slot) slot = foamPatches[(Math.random() * foamPatches.length) | 0];
    slot.max = rand(2.6, 4.2);
    slot.life = slot.max;
    slot.size = rand(120, 200);
    slot.growth = rand(180, 340);
    slot.phase = Math.random() * TAU;
    slot.baseOp = rand(0.22, 0.36);
    slot.x = (p.z ?? 0) + rand(-300, 300);
    slot.z = (p.x ?? 0) + rand(140, 620);
    slot.mesh.visible = true;
    slot.mesh.material.color.setHSL(0.11 + Math.random() * 0.10, 0.78, 0.42 + Math.random() * 0.14);
  }

  /** 每帧：水面滚动/闪烁、光柱/拱/月亮/倒影回收、漂浮物随波起伏 */
  function updateSurface(viewX, dt) {
    if (!surfaceRoot) return;
    // surfaceY 可能来自 world（关卡切换/Lead 调整）
    const wantY = -(gameRef?.world?.surfaceY ?? gameRef?.level?.surfaceY ?? TUNNEL.SURFACE ?? 250);
    if (Math.abs(wantY - waterY) > 0.5) {
      waterY = wantY;
      if (waterMesh) waterMesh.position.y = waterY;
      if (waterShimmer) waterShimmer.position.y = waterY + 2.5;
      if (waterFoamL) waterFoamL.position.y = waterY + 3;
      if (waterFoamR) waterFoamR.position.y = waterY + 3;
      if (skyTint) skyTint.position.y = waterY + 74;
    }
    const z0 = viewX + 3000;
    if (waterMesh) waterMesh.position.z = z0;
    if (waterShimmer) waterShimmer.position.z = z0;
    if (waterFoamL) waterFoamL.position.z = z0;
    if (waterFoamR) waterFoamR.position.z = z0;
    if (skyTint) skyTint.position.z = z0;
    if (waterTex) waterTex.offset.y = -viewX / 520;
    if (waterTex2) waterTex2.offset.y = -viewX / 340;

    for (let i = 0; i < surfaceProps.length; i++) {
      const pr = surfaceProps[i];
      const m = pr.mesh;
      if (pr.kind === 'moon') { m.position.z = viewX + 2600; continue; }
      if (pr.kind === 'shaft') {
        m.position.x = pr.x;
        if (m.position.z < viewX - 900) m.position.z += pr.span;
        m.material.opacity = pr.baseOp * (0.7 + Math.sin(time * 1.6 + pr.phase) * 0.3);
      } else if (pr.kind === 'arch') {
        if (m.position.z < viewX - 500) m.position.z += pr.span;
      } else if (pr.kind === 'reflect') {
        if (m.position.z < viewX - 900) m.position.z += pr.span;
        m.material.opacity = pr.baseOp * (0.7 + Math.sin(time * 2.1 + pr.phase) * 0.3);
      }
    }

    // 浮沫/油膜：贴水面喷射时持续冒出，缓慢扩散后淡出
    const wp = gameRef?.world?.player;
    if (wp && gameRef?.scene === 'play' && wp.spraying && foamPatches.length) {
      const sysY = gameRef.world.surfaceY ?? gameRef.level?.surfaceY ?? (TUNNEL.SURFACE ?? 250);
      if ((wp.y ?? MIDY) < sysY + 120) {
        foamT -= dt;
        if (foamT <= 0) {
          foamT = 0.16;
          spawnFoamPatch(wp);
        }
      }
    }
    for (let i = 0; i < foamPatches.length; i++) {
      const f = foamPatches[i];
      if (f.life <= 0) { if (f.mesh.visible) f.mesh.visible = false; continue; }
      f.life -= dt;
      if (f.life <= 0) { f.mesh.visible = false; continue; }
      const t = 1 - f.life / f.max;
      const sc = f.size + t * f.growth;
      f.mesh.position.set(f.x, waterY - 10 + Math.sin(time * 1.1 + f.phase) * 4, f.z);
      f.mesh.scale.set(sc, sc * 0.72, 1);
      f.mesh.material.rotation = f.phase + t * 0.35;
      f.mesh.material.opacity = f.baseOp * Math.pow(f.life / f.max, 0.7);
    }

    if (floaters && floaterData.length) {
      const fd = dummy;
      for (let i = 0; i < floaterData.length; i++) {
        const d = floaterData[i];
        if (d.x < viewX - 900) { d.x += 5200; d.z = (Math.random() * 2 - 1) * 300; }
        d.ry += d.spin * dt;
        const bob = Math.sin(time * 1.7 + d.phase) * 9;
        fd.position.set(d.z, waterY + 6 + bob, d.x);
        fd.rotation.set(Math.sin(time * 1.2 + d.phase) * 0.14, d.ry, Math.cos(time * 1.4 + d.phase) * 0.1);
        fd.scale.set(d.s, d.isTrash ? d.s * 0.5 : d.s, d.s * (d.isTrash ? 1.6 : 1));
        fd.updateMatrix();
        floaters.setMatrixAt(i, fd.matrix);
      }
      floaters.instanceMatrix.needsUpdate = true;
      for (let i = 0; i < floaterGlow.length; i++) {
        const fg = floaterGlow[i];
        const d = floaterData[fg.idx];
        if (!d) continue;
        fg.sprite.position.set(d.z, waterY + 44 + Math.sin(time * 1.7 + d.phase) * 12, d.x);
        fg.sprite.material.opacity = 0.4 + Math.sin(time * 2.3 + fg.idx) * 0.15;
      }
    }
  }

  /* ------------------------------ 主题每帧更新 ------------------------------ */
  function updateTheme(viewX, dt) {
    if (themeRoot && segments.length) {
      const base = Math.floor((viewX - 1100) / SEG);
      const camZ = camera.position.z;
      for (let i = 0; i < segments.length; i++) {
        const g = segments[i];
        const target = base + i;
        if (g.userData.seg !== target) {
          g.userData.seg = target;
          g.position.z = target * SEG;
        }
        // 相机附近的“长条/光效”整段隐藏（管道贴脸会挡死镜头）；短道具保留营造速度感
        const start = target * SEG;
        const hideLong = camZ > start - 1200 && camZ < start + SEG + 500;
        const decor = g.userData.decor;
        if (decor) for (let d = 0; d < decor.length; d++) decor[d].visible = !hideLong;
      }
    }
    if (floorMesh) {
      floorMesh.position.z = viewX + 4200;
      if (floorTex) floorTex.offset.y = -viewX / 360;
    }
    if (bubblePoints && bubbleData) {
      const arr = bubblePoints.geometry.attributes.position.array;
      for (let i = 0; i < bubbleData.length; i++) {
        const d = bubbleData[i];
        d.x += (d.sp - 60) * dt;
        d.y += Math.sin(time * 1.5 + d.ph) * d.rise * dt;
        if (d.y > TR - 40) d.y = -TR + 40;
        if (d.y < -TR + 40) d.y = TR - 40;
        if (d.x < viewX - 900) {
          d.x += 4400;
          d.y = (Math.random() * 2 - 1) * (TR - 70);
          d.z = (Math.random() * 2 - 1) * (TR - 70);
        }
        arr[i * 3] = d.z;
        arr[i * 3 + 1] = d.y + CENTER3;
        arr[i * 3 + 2] = d.x;
      }
      bubblePoints.geometry.attributes.position.needsUpdate = true;
    }
    if (trashMesh && trashData) {
      for (let i = 0; i < trashData.length; i++) {
        const d = trashData[i];
        d.x += (d.sp - 40) * dt;
        d.ry += dt * 0.6;
        if (d.x < viewX - 900) {
          d.x += 4400;
          d.y = (Math.random() * 2 - 1) * (TR - 100);
          d.z = (Math.random() * 2 - 1) * (TR - 100);
        }
        trashDummy.position.set(d.z, d.y + CENTER3 + Math.sin(time * 1.3 + i) * 10, d.x);
        trashDummy.scale.set(d.s, d.s * 0.55, d.s * 1.7);
        trashDummy.rotation.set(d.rx, d.ry, d.rz);
        trashDummy.updateMatrix();
        trashMesh.setMatrixAt(i, trashDummy.matrix);
      }
      trashMesh.instanceMatrix.needsUpdate = true;
    }
    if (finishGroup) {
      const s = 1 + Math.sin(time * 3) * 0.03;
      finishGroup.scale.set(s, s, 1);
    }
    updateSurface(viewX, dt);
  }

  /* --------------------------------- 相机 --------------------------------- */
  function updateCamera(game, dt) {
    const w = game.world;
    if (!w) {
      titleX += dt * 230;
      camera.position.set(Math.sin(time * 0.29) * 110, CENTER3 + 96 + Math.sin(time * 0.51) * 26, titleX);
      camLookTarget.set(Math.sin(time * 0.22) * 60, CENTER3 + 10, titleX + 1500);
      camLook.lerp(camLookTarget, 1 - Math.exp(-3 * dt));
      camera.lookAt(camLook);
      camera.fov = damp(camera.fov, TUNNEL.FOV + 3, 3, dt);
      camera.updateProjectionMatrix();
      rimLight.position.set(camera.position.x, camera.position.y + 120, camera.position.z + 420);
      updateTheme(titleX, dt);
      return;
    }
    const p = w.player;
    const px = p.x ?? 0, py = p.y ?? MIDY, pz = p.z ?? 0;

    // ---- 三档视角：near 追尾 / far 远景 / fp 泳镜（各自 damped，约 0.4s 平滑）----
    const wantCam = (urlCam === 'near' || urlCam === 'far' || urlCam === 'fp' || urlCam === 'side') ? urlCam : gameSettings.camera;
    camModeTarget = wantCam === 'far' ? 1 : 0;
    camMode = damp(camMode, camModeTarget, 7, dt);
    camFp = damp(camFp, wantCam === 'fp' ? 1 : 0, 7, dt);
    camSide = damp(camSide, wantCam === 'side' ? 1 : 0, 7, dt);
    const m = camMode, f = camFp, sv = camSide;
    const back = lerp(TUNNEL.CAM_NEAR_BACK ?? TUNNEL.CAM_BACK, TUNNEL.CAM_FAR_BACK ?? 2450, m);
    const up = lerp(TUNNEL.CAM_NEAR_UP ?? TUNNEL.CAM_UP, TUNNEL.CAM_FAR_UP ?? 430, m);
    const lat = lerp(TUNNEL.CAM_LAT, 0.42, m);
    let tx = pz * lat + m * 150;          // far 略侧一点，构图更好看
    let ty = -py + up;
    let tz = px - back;
    // far 视角：玩家贴水面时镜头压在水面下方一点（看得到水面分割/光柱）；
    // 潜得深时允许抬高看风景，避免整屏被水面糊住。
    if (m > 0.001) {
      const sysY = w.surfaceY ?? game.level?.surfaceY ?? (TUNNEL.SURFACE ?? 250);
      const depth = py - sysY;
      const nearSurfK = 1 - clamp01((depth - 70) / 170);
      const uw = waterY - 80;
      ty = lerp(ty, Math.min(ty, uw), clamp01(nearSurfK * m * 1.6));
    }
    // near 视角永远不穿出水面（玩家贴水面时镜头卡在水下，避免整屏变成“镜面地板”）
    if (m < 0.999) ty = lerp(ty, Math.min(ty, waterY - 55), 1 - m);
    // 不穿出洞顶 / 洞底，并保持在圆形隧道截面内（far 抬高+侧移很容易穿墙）
    const ceilY = CENTER3 + TR - 26;
    ty = Math.min(ty, ceilY);
    ty = Math.max(ty, CENTER3 - TR + 80);
    const limR = TR - 44;
    let ddx = tx, ddy = ty - CENTER3;
    const rr = Math.hypot(ddx, ddy);
    if (rr > limR) {
      const k = limR / rr;
      tx = ddx * k;
      ty = CENTER3 + ddy * k;
    }
    // 地平线参考：水面上方时让镜头略向下压，看得到水面分割
    const lam = TUNNEL.CAM_LAMBDA;
    camera.position.x = damp(camera.position.x, tx, lam, dt);
    camera.position.y = damp(camera.position.y, ty, lam, dt);
    camera.position.z = damp(camera.position.z, tz, lam, dt);
    // 爆发瞬间：镜头后坐再弹回（far 视角幅度更大）
    if (camKick > 0.001) {
      const kk = camKick * (1 + m * 0.7);
      camera.position.z -= kk * 190;
      camera.position.y += kk * 22;
    }

    const boss = w.boss;
    if (boss && boss.active && !boss.dead && boss.mouth) {
      const bm = boss.mouth;
      camLookTarget.set(
        (pz + (bm.z ?? 0)) * 0.35,
        (-py + -(bm.y ?? py)) * 0.5 + 40,
        (px + (bm.x ?? px)) * 0.5 + 120,
      );
    } else {
      // far 视角：注视点抬向水面、往前伸，能看到整个人+水面+前方隧道
      camLookTarget.set(
        pz * 0.5 + m * 120,
        -py + lerp(60, 46, m),
        px + lerp(620, 1450, m),
      );
    }
    camLook.lerp(camLookTarget, 1 - Math.exp(-6 * dt));

    // ---- FP 泳镜视角：机位在头部锚点后上方，朝前看隧道/水面（与 near/far 混合）----
    if (f > 0.001 && player.parts.headAnchor) {
      player.parts.headAnchor.getWorldPosition(_fpHead);
      const yaw = player.group.rotation.y;
      const pitch = -0.13 + clamp((p.vy ?? 0) * 0.00022, -0.05, 0.05) - (p.breathe ? 0.1 : 0);
      _fpEuler.set(pitch, yaw, 0);
      _fpFwd.set(0, 0, 1).applyEuler(_fpEuler);
      _fpPos.copy(_fpHead).addScaledVector(_fpFwd, -86);
      _fpPos.y += 76;
      _fpPos.x += clamp((p.vz ?? 0) * 0.0004, -2, 2);
      _fpLook.copy(_fpPos).addScaledVector(_fpFwd, 1400);
      _fpLook.y -= 60;
      camera.position.lerp(_fpPos, f);
      camLook.lerp(_fpLook, f);
    }

    // ---- 3/4 侧后视角：侧后上方看玩家侧面，同时保留隧道纵深 ----
    if (sv > 0.001) {
      const latD = 650, backD = 540, upD = 300;           // 横向 / 后方 / 上方
      // 相机保持在水面以下（否则会透过水面平面看游戏，画面发灰/出现水面边缘切线）
      const sideY = Math.min(-(p.y ?? MIDY) + upD, waterY - 55);
      _sidePos.set((p.z ?? 0) - latD, sideY, (p.x ?? 0) - backD);
      _sideLook.set((p.z ?? 0) + 210, -(p.y ?? MIDY) + 60, (p.x ?? 0) + 430);
      camera.position.lerp(_sidePos, sv);
      camLook.lerp(_sideLook, sv);
      // 隧道壁保持可见（相机在洞外侧，BackSide 会自然露出远端内壁 → 纵深）
      if (tunnelMesh) tunnelMesh.visible = true;
      if (sideBackdrop) sideBackdrop.visible = false;
      // 地面加成光带是贴地平面，3/4 俯视会露出平面边缘切线 → side 下隐藏（隧道底部本身有内壁）
      if (floorMesh) floorMesh.visible = false;
      // 水面是 720 宽的长条平面，侧后机位在洞外侧，会看到水面平面边缘切线 → side 下加宽盖住镜头
      if (waterMesh) waterMesh.scale.x = 2.8;
      if (waterShimmer) waterShimmer.scale.x = 2.8;
      if (skyTint) skyTint.scale.x = 2.8;
      // 水线泡沫是 10x4x16000 的超长亮条，从 3/4 机位会变成一条横贯屏幕的亮线 → side 下隐藏
      if (waterFoamL) waterFoamL.visible = false;
      if (waterFoamR) waterFoamR.visible = false;
      // 只隐藏离镜头最近的那 1~2 段环形装饰，远端环/管道保留做纵深与速度感
      const camZ0 = (p.x ?? 0) - backD;
      if (sv > 0.02) {
        sideSegHidden = true;
        for (let si = 0; si < segments.length; si++) {
          const sg = segments[si];
          sg.visible = !(Math.abs(sg.position.z - camZ0) < 430);
        }
      } else if (sideSegHidden) {
        sideSegHidden = false;
        for (const sg of segments) sg.visible = true;
      }
    } else {
      if (sideSegHidden) {
        sideSegHidden = false;
        for (const sg of segments) sg.visible = true;
      }
      if (floorMesh && !floorMesh.visible) floorMesh.visible = true;
      if (waterMesh) waterMesh.scale.x = 1;
      if (waterShimmer) waterShimmer.scale.x = 1;
      if (skyTint) skyTint.scale.x = 1;
      if (waterFoamL) waterFoamL.visible = true;
      if (waterFoamR) waterFoamR.visible = true;
    }

    // ---- near 电影感：横向侧倾 / 喷射后拉 + 贴地 / 速度感 ----
    const nearW = (1 - m) * (1 - f) * (1 - sv);
    camRollTarget = -clamp((p.vz ?? 0) * 0.00022, -0.1, 0.1) * nearW;
    camRoll = damp(camRoll, camRollTarget, 6, dt);
    camPull = damp(camPull, p.spraying ? 1 : 0, 7, dt);
    if (camPull > 0.01 && nearW > 0.01) {
      camera.position.z -= camPull * 95 * nearW;
      camera.position.y -= camPull * 26 * nearW;
    }
    camera.lookAt(camLook);
    camera.rotation.z += camRoll;

    // FP 视角：自己的手臂缩一点、往外/下让出镜头，避免两坨大肉糊脸
    if (player && player.parts && player.parts.armL && f > 0.01) {
      if (!player._fpArmBase) {
        player._fpArmBase = {
          l: player.parts.armL.position.clone(),
          r: player.parts.armR.position.clone(),
        };
      }
      const sArm = 1 - 0.36 * f;
      player.parts.armL.scale.setScalar(sArm);
      player.parts.armR.scale.setScalar(sArm);
      player.parts.armL.position.copy(player._fpArmBase.l);
      player.parts.armR.position.copy(player._fpArmBase.r);
      player.parts.armL.position.y -= 8 * f;
      player.parts.armR.position.y -= 8 * f;
      player.parts.armL.position.x -= 10 * f;
      player.parts.armR.position.x += 10 * f;
    } else if (player?.parts?.armL && player._fpArmBase) {
      player.parts.armL.scale.setScalar(1);
      player.parts.armR.scale.setScalar(1);
      player.parts.armL.position.copy(player._fpArmBase.l);
      player.parts.armR.position.copy(player._fpArmBase.r);
    }

    if (shake > 0.001) {
      const sh = shake * 0.5;
      camera.position.x += (Math.random() * 2 - 1) * 9 * sh;
      camera.position.y += (Math.random() * 2 - 1) * 9 * sh;
      camera.rotation.z += (Math.random() * 2 - 1) * 0.006 * sh;
      shake = Math.max(0, shake - dt * 4.2 * (1 + shake));
    }
    // 爆发滚转抖动（±3°）+ 冲击波涟漪期的轻微旋转
    if (fx.burst > 0.02) {
      camera.rotation.z += Math.sin(time * 73.0) * 0.055 * fx.burst;
    }
    // FOV：near 60 / far 64 / fp 78 / side 47（长焦横版）；喷射再拉伸；追尾速度越快略增
    let baseFov = lerp(lerp(TUNNEL.FOV, 64, m), 78, f);
    baseFov = lerp(baseFov, 52, sv);
    const speedRatio = clamp01(((p.vx ?? 0) - (TUNNEL.CRUISE_MAX ?? 420)) / 830);
    const sprayExtra = p.spraying ? lerp(lerp(lerp(TUNNEL.FOV_SPRAY - TUNNEL.FOV, 14, m), 8, f), 6, sv) : 0;
    const targetFov = baseFov + sprayExtra + speedRatio * 5 * nearW + fovKick + fx.burst * 3;
    fovKick = Math.max(0, fovKick - dt * 26);
    camera.fov = damp(camera.fov, targetFov, 6, dt);
    camera.updateProjectionMatrix();

    // 风格雾：far 拉远后要放宽，否则人物被雾吃掉
    if (themeCfg) {
      scene.fog.near = lerp(lerp(lerp(themeCfg.fogNear, themeCfg.fogNear * 2.4, m), themeCfg.fogNear * 1.15, f), themeCfg.fogNear * 0.9, sv);
      scene.fog.far = lerp(lerp(lerp(themeCfg.fogFar, themeCfg.fogFar * 1.85, m), themeCfg.fogFar * 1.3, f), themeCfg.fogFar * 1.6, sv);
    }

    // ---- 泳镜遮罩 / 镜头糊屎 / 第一人称隐藏头部 ----
    const fpOn = f > 0.02;
    fpMaskMesh.visible = fpOn;
    fpMaskMat.opacity = f * 0.95;
    fpSpray = damp(fpSpray, (p.spraying && f > 0.5) ? 1 : 0, 6, dt);
    const splatAmt = clamp01((p.spraying ? 0.85 : 0) + fx.burst * 0.6 + fpSpray * 0.2);
    fpSplatMesh.visible = fpOn && splatAmt > 0.02;
    fpSplatMat.opacity = fpOn ? f * splatAmt * 0.72 : 0;
    fpSplatMesh.rotation.z = Math.sin(time * 1.1) * 0.04;
    fpSplatMesh.scale.setScalar(1 + fpSpray * 0.06);
    if (player.parts.headMesh) player.parts.headMesh.visible = !(f > 0.55);
    rimLight.position.set(camera.position.x, camera.position.y + 200, camera.position.z + 520);

    updateTheme(px, dt);
  }

  /* -------------------------------- 玩家 --------------------------------- */
  let playerBulk = 0;
  function updatePlayer(game, dt) {
    const w = game.world;
    if (!w || !w.player) { player.group.visible = false; return; }
    const p = w.player;
    const inv = p.inv ?? 0;
    player.group.visible = !(inv > 0 && Math.floor(time * 22) % 2 === 0);
    playerBulk = clamp01(p.bulk ?? 0);
    setSim(player.group, p.x ?? 0, p.y ?? MIDY, p.z ?? 0);
    const vz = p.vz ?? 0, vy = p.vy ?? 0;
    player.group.rotation.y = clamp(vz * 0.00026, -0.32, 0.32);
    // 不同泳姿的身体姿态：仰泳几乎水平、狗刨头抬高、蛙泳起伏大
    const stroke = gameSettings.stroke;
    player.group.rotation.x = clamp(vy * 0.00034, -0.22, 0.22) + strokePitch(stroke);
    player.group.rotation.z = clamp(-vz * 0.0004, -0.4, 0.4);

    // ---- 沾屎程度：累计喷射时间（体型越大越明显），每关重置 ----
    if (p.spraying) grimeT = Math.min(12, grimeT + dt);
    else grimeT = Math.max(0, grimeT - dt * 0.12);
    const grime = Math.min(1, clamp01(grimeT / 8) * (0.65 + 0.55 * playerBulk));

    // ---- 水面 / 换气（surfaceY 来自 world，兜底 level/TUNNEL）----
    const sysY = w.surfaceY ?? game.level?.surfaceY ?? (TUNNEL.SURFACE ?? 250);
    const surfY3 = -sysY;
    const nearSurf = (p.y ?? MIDY) < sysY + 70;
    let breathe = 0;
    if (typeof p.breathe === 'number') breathe = clamp01(p.breathe);
    else if (p.breathe) breathe = 1;
    else if (nearSurf) breathe = 0.5 + 0.5 * Math.sin(time * 2.2); // 贴水面时自然浮沉换气
    const oxy = typeof p.oxygen === 'number' ? p.oxygen : 100;
    const struggle = oxy < 25 ? clamp01((25 - oxy) / 25) : 0;

    player.update(time, {
      bulk: playerBulk,
      spraying: !!p.spraying,
      overdrive: p.overdrive ?? 0,
      hitFlash: clamp01((p.hitFlash ?? 0) / 0.25),
      stroke,
      breathe,
      struggle,
      grime,
      poopActive: (p.poopT ?? 0) > 0.2 && p.poopTint != null,
      poopTint: p.poopTint,
      briefWear: clamp01(p.briefWear ?? 0),
      briefLost: !!p.briefLost,
      fpArms: camFp,
      camPos: camera.position,
      dt,
    });

    // 呼气水花 / 气泡（头部位置近似：身体中心 + 前进方向偏移）
    breatheFxT -= dt;
    if ((breathe > 0.25 || nearSurf) && breatheFxT <= 0) {
      breatheFxT = 0.1 + Math.random() * 0.12;
      const hx = (p.z ?? 0) + rand(-18, 18);
      const hz = (p.x ?? 0) + 225;
      const hy = -(p.y ?? MIDY) + 62;
      vfx.emit('bubbles', {
        x: hx, y: Math.min(hy, surfY3 + 30), z: hz,
        n: 2, color: 0xdfffe8, spread: 16,
      });
      if (breathe > 0.6 && Math.random() < 0.5) {
        vfx.emit('burst', {
          x: hx, y: Math.min(hy, surfY3 + 20), z: hz,
          n: 5, power: 160, color: 0xe8fff2,
        });
      }
    }
    // 穿越水面：水花 + 轻微震屏
    const aboveNow = (p.y ?? MIDY) < sysY;
    if (aboveNow !== wasAboveWater) {
      wasAboveWater = aboveNow;
      vfx.emit('burst', { x: p.z ?? 0, y: surfY3, z: p.x ?? 0, n: 28, power: 300, color: 0xd8fff0 });
      vfx.emit('bubbles', { x: p.z ?? 0, y: surfY3, z: (p.x ?? 0) + 40, n: 10, color: 0xffffff, spread: 46 });
      addShake(0.14);
    }
  }

  /* -------------------------------- 对手 --------------------------------- */
  function makeNameTag(text, color) {
    const c = document.createElement('canvas');
    c.width = 256; c.height = 64;
    const g = c.getContext('2d');
    g.clearRect(0, 0, 256, 64);
    g.fillStyle = 'rgba(4,10,14,.7)';
    g.strokeStyle = color;
    g.lineWidth = 3;
    g.beginPath();
    g.roundRect ? g.roundRect(28, 10, 200, 44, 12) : g.rect(28, 10, 200, 44);
    g.fill(); g.stroke();
    g.fillStyle = color;
    g.font = 'bold 28px "PingFang SC", "Heiti SC", sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(text || 'RIVAL', 128, 34);
    const tex = new THREE.CanvasTexture(c);
    tex.encoding = THREE.sRGBEncoding;
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({
      map: tex, transparent: true, depthWrite: false, opacity: 0.9,
    }));
    sp.scale.set(104, 26, 1);
    return sp;
  }

  function rebuildRivals(world) {
    for (const m of rivalModels) { rivalRoot.remove(m.model.group); disposeGroup(m.model.group); }
    rivalModels.length = 0;
    if (!world) return;
    const skinKeys = Object.keys(SKINS);
    const hairKeys = Object.keys(HAIRS);
    for (const r of world.rivals) {
      // 对手：保留随机队色，但人种/发色/泳姿也随机，画面更活
      const model = createSwimmer({
        cap: r.color ?? 0x6ff3ff,
        brief: 0x1b2640,
        scale: 2.4,
        phase: Math.random() * 6.28,
        skin: skinKeys[(Math.random() * skinKeys.length) | 0],
        hair: hairKeys[(Math.random() * hairKeys.length) | 0],
        stroke: STROKE_KEYS[(Math.random() * STROKE_KEYS.length) | 0],
      });
      model.group.visible = false;
      rivalRoot.add(model.group);
      const tag = makeNameTag(r.name, r.color ?? '#6ff3ff');
      tag.visible = false;
      rivalRoot.add(tag);
      rivalModels.push({ model, rival: r, tag, stroke: model.stroke || 'free' });
    }
  }

  function updateRivals(game, dt) {
    const w = game.world;
    if (!w) {
      for (const m of rivalModels) { m.model.group.visible = false; m.tag.visible = false; }
      return;
    }
    const p = w.player;
    for (let i = 0; i < rivalModels.length; i++) {
      const item = rivalModels[i];
      const r = item.rival;
      const dx = (r.x ?? 0) - (p.x ?? 0);
      // 太靠近镜头（在玩家身后 620 内）或太远都不显示，避免模型糊脸
      const visible = dx > -200 && dx < 3400;
      item.model.group.visible = visible;
      if (!visible) { item.tag.visible = false; continue; }
      setSim(item.model.group, r.x ?? 0, r.y ?? MIDY, r.z ?? 0);
      item.model.group.rotation.y = clamp((r.vz ?? 0) * 0.00026, -0.32, 0.32);
      item.model.group.rotation.x = clamp((r.vy ?? 0) * 0.00034, -0.22, 0.22) + strokePitch(item.stroke);
      item.model.group.rotation.z = clamp(-(r.vz ?? 0) * 0.0004, -0.4, 0.4);
      item.model.update(time + i * 0.7, {
        bulk: clamp01(r.bulk ?? 0), spraying: !!r.spraying, overdrive: 0, hitFlash: 0,
        stroke: item.stroke, dt,
      });
      // 头顶名字：世界坐标、随距离淡出
      const rx = r.x ?? 0, ry = r.y ?? MIDY, rz = r.z ?? 0;
      item.tag.position.set(rz, -ry + 96, rx);
      const camDist = Math.abs(rx - camera.position.z);
      item.tag.material.opacity = clamp01(1.15 - camDist / 2600) * 0.85;
      item.tag.visible = item.tag.material.opacity > 0.06;
    }
  }

  /* -------------------------------- 食物 --------------------------------- */
  function updateFoods(game, dt) {
    const w = game.world;
    if (!w) {
      for (const k of FOOD_SHAPES) foodItems[k].mesh.count = 0;
      glowGeo.setDrawRange(0, 0);
      return;
    }
    const p = w.player;
    const px = p.x ?? 0;
    const x0 = px - 100, x1 = px + 3700;
    for (const k of FOOD_SHAPES) foodItems[k].n = 0;
    let glowN = 0;
    const foods = w.foods;
    for (let i = 0; i < foods.length; i++) {
      const f = foods[i];
      if (f.eaten || f.x < x0 || f.x > x1) continue;
      const def = f.def || FOODS[f.type] || FOODS.hotpot;
      const shape = foodItems[def.shape] ? def.shape : 'round';
      const slot = foodItems[shape];
      if (slot.n >= FOOD_CAP) continue;
      const r = f.r ?? def.r ?? 26;
      const bob = Math.sin(time * 2.1 + (f.bob ?? 0)) * 10;
      const spin = time * 1.7 + (f.bob ?? 0);
      dummy.position.set(f.z ?? 0, -(f.y ?? MIDY) + bob, f.x);
      dummy.rotation.set(Math.sin(spin) * 0.4, spin, f.falling ? spin * 2 : 0);
      dummy.scale.setScalar(r);
      dummy.updateMatrix();
      slot.mesh.setMatrixAt(slot.n, dummy.matrix);
      tmpCol.set(def.color ?? '#ffffff');
      slot.mesh.setColorAt(slot.n, tmpCol);
      slot.n++;
      if (glowN < MAX_GLOW) {
        const g3 = glowN * 3;
        glowPos[g3] = dummy.position.x;
        glowPos[g3 + 1] = dummy.position.y;
        glowPos[g3 + 2] = dummy.position.z;
        const k = 0.55 + (def.tier ?? 1) * 0.22;
        glowCol[g3] = tmpCol.r * k; glowCol[g3 + 1] = tmpCol.g * k; glowCol[g3 + 2] = tmpCol.b * k;
        glowN++;
      }
    }
    for (const k of FOOD_SHAPES) {
      const slot = foodItems[k];
      slot.mesh.count = slot.n;
      slot.mesh.instanceMatrix.needsUpdate = true;
      if (slot.mesh.instanceColor) slot.mesh.instanceColor.needsUpdate = true;
    }
    glowGeo.setDrawRange(0, glowN);
    glowGeo.attributes.position.needsUpdate = true;
    glowGeo.attributes.color.needsUpdate = true;
  }

  /* -------------------------------- 障碍 --------------------------------- */
  function updateHazards(game, dt) {
    const w = game.world;
    if (!w) {
      for (const k of Object.keys(HAZ)) HAZ[k].mesh.count = 0;
      return;
    }
    const p = w.player;
    const px = p.x ?? 0;
    const x0 = px - 100, x1 = px + 3700;
    for (const k of Object.keys(HAZ)) HAZ[k].n = 0;
    const jets = [];
    for (let i = 0; i < w.hazards.length; i++) {
      const h = w.hazards[i];
      if (h.x < x0 || h.x > x1) continue;
      const slot = HAZ[h.type];
      if (!slot || slot.n >= slot.cap) continue;
      const r = h.r ?? 40;
      dummy.position.set(h.z ?? 0, -(h.y ?? MIDY), h.x);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(1, 1, 1);
      if (h.type === 'rock') {
        dummy.rotation.set(1.1, (h.phase ?? 0) * 0.3, 0.7);
        dummy.scale.setScalar(r * 1.08);
      } else if (h.type === 'trash') {
        dummy.rotation.set(0.3, time * 0.9 + (h.phase ?? 0), 0.2);
        dummy.scale.setScalar(r * 1.3);
      } else if (h.type === 'eel') {
        dummy.rotation.y = Math.sin(time * 7 + (h.phase ?? 0)) * 0.4;
        dummy.scale.setScalar(0.7);
      } else if (h.type === 'filter') {
        dummy.rotation.z = time * 0.6 + (h.phase ?? 0);
        dummy.scale.set(r * 1.8, r * 1.8, 1);
      } else {
        dummy.rotation.set(time * 3, time * 4, 0);
        dummy.scale.setScalar(r * 1.4);
        jets.push(h);
      }
      dummy.updateMatrix();
      slot.mesh.setMatrixAt(slot.n, dummy.matrix);
      // 颜色
      if (slot.mesh.instanceColor) {
        if (h.type === 'rock') tmpCol.setHex(0x5a5244).offsetHSL(0, 0, ((h.phase ?? 0) % 1) * 0.14 - 0.07);
        else if (h.type === 'trash') tmpCol.setHex(0x7a6234);
        else tmpCol.setHex(h.state === 'warn' ? 0xff7a2a : 0x2a6a68);
        slot.mesh.setColorAt(slot.n, tmpCol);
      }
      slot.n++;
    }
    for (const k of Object.keys(HAZ)) {
      const slot = HAZ[k];
      slot.mesh.count = slot.n;
      slot.mesh.instanceMatrix.needsUpdate = true;
      if (slot.mesh.instanceColor) slot.mesh.instanceColor.needsUpdate = true;
    }
    // 冲水弹尾迹
    if (jets.length && Math.random() < 0.6) {
      const h = jets[(Math.random() * jets.length) | 0];
      vfx.emit('bubbles', { x: h.z ?? 0, y: -(h.y ?? MIDY), z: h.x, n: 1, color: 0x9fe8ff, spread: 14 });
    }
  }

  /* -------------------------------- Boss --------------------------------- */
  function ensureBoss(game) {
    const w = game?.world;
    if (!w || !w.boss) {
      if (bossModel) { bossRoot.remove(bossModel.group); disposeGroup(bossModel.group); bossModel = null; }
      bossDeadT = 0;
      return;
    }
    if (!bossModel) {
      bossModel = createBossModel();
      bossRoot.add(bossModel.group);
      bossDeadT = 0;
    }
  }

  function updateBoss(game, dt) {
    const w = game.world;
    const b = w?.boss;
    if (!bossModel || !b) { if (bossModel) bossModel.group.visible = false; return; }
    const g = bossModel.group;
    const m = b.mouth || { x: b.x, y: b.y, z: b.z };
    const p0 = w.player;
    g.visible = !!b.active || !b.dead && Math.abs((m.x ?? 0) - (p0?.x ?? 0)) < 5200;
    setSim(g, m.x ?? 0, m.y ?? MIDY, m.z ?? 0);
    if (b.dead) bossDeadT = Math.min(1, bossDeadT + dt * 0.6);
    const deadK = b.dead ? bossDeadT : 0;
    g.position.y += -deadK * 120;
    g.rotation.z = deadK * 0.35;
    g.rotation.x = deadK * 0.18;

    const open = clamp01(b.mouthOpen ?? 0.5);
    const suck = clamp01(b.suck ?? 0);
    const phase = b.phase ?? 'idle';
    const refs = bossModel.refs;
    refs.mouth.scale.set(150 * (0.92 + open * 0.08), 150 * (0.2 + open * 0.8), 1);
    refs.mouthGlow.scale.setScalar(168 * (0.35 + open * 0.65));
    refs.mouthGlow.material.opacity = 0.25 + open * 0.45 + suck * 0.2;
    refs.teeth.visible = open > 0.2;
    refs.teeth.rotation.z = Math.sin(time * 2) * 0.05;
    refs.vortex.visible = suck > 0.02 || phase === 'suck';
    bossModel.vortexMat.opacity = suck * 0.9;
    refs.vortex.rotation.z += dt * (1.5 + suck * 14);
    refs.vortex.scale.setScalar(260 + suck * 90);
    refs.water.material.opacity = 0.16 + suck * 0.3;
    refs.water.scale.setScalar(170 + Math.sin(time * 3) * 8);
    refs.water.rotation.z -= dt * (0.6 + suck * 4);
    const p = w.player;
    const pz = (p?.z ?? 0) - (m.z ?? 0);
    refs.eyes.rotation.y = clamp(pz * 0.0009, -0.28, 0.28);
    const blink = Math.sin(time * 0.9) > 0.985 ? 0.15 : 1;
    for (let i = 0; i < refs.eyes.children.length; i += 3) {
      refs.eyes.children[i].scale.y = 38 * blink;
      refs.eyes.children[i + 1].scale.y = 18 * blink;
    }
    refs.eyeMat.color.setHex(b.dead ? 0x552222 : (suck > 0.4 ? 0xff7a2a : 0xff4a2a));
    const shaking = phase === 'jets' ? Math.sin(time * 26) * 0.02 : 0;
    refs.tank.rotation.z = shaking;
    refs.lid.rotation.z = shaking * 0.6;
    refs.crown.rotation.y += dt * 0.12;
    const hurt = clamp01((b.hurtT ?? 0) / 0.12);
    for (let i = 0; i < bossModel.flashMats.length; i++) {
      const mat = bossModel.flashMats[i];
      if (!mat.emissive) continue;
      const base = bossModel.baseEmissive[i];
      if (base) mat.emissive.copy(base).lerp(tmpCol.setRGB(1, 1, 1), hurt);
      mat.emissiveIntensity = hurt > 0 ? bossModel.baseIntensity[i] + hurt * 2.2 : bossModel.baseIntensity[i];
    }
    if (suck > 0.15 && Math.random() < 0.5) {
      vfx.emit('suck', { x: g.position.x, y: g.position.y, z: g.position.z });
    }
  }

  /* ------------------------------- VFX 驱动 ------------------------------- */
  /** 吃啥拉啥：把玩家食物色/稀稠整理成 vfx 参数（poopT>0.2 才生效） */
  function poopFx(p) {
    if (!p) return { thin: 0 };
    const active = (p.poopT ?? 0) > 0.2 && p.poopTint != null;
    return {
      thin: p.poopThin ?? 0,
      tint: active ? p.poopTint : null,
      tint2: active ? p.poopTint2 : null,
      tintK: active ? Math.min(1, (p.poopT ?? 0) / 1.5) : 0,
    };
  }
  let sprayAcc = 0;
  let sprayMiniT = 0;
  function driveVfx(game, dt) {
    const w = game.world;
    const p = w?.player;
    if (p) {
      if (p.spraying) {
        sprayAcc += dt;
        const rate = quality === 'low' ? 0.07 : 0.042;
        while (sprayAcc > rate) {
          sprayAcc -= rate;
          player.parts.nozzle.getWorldPosition(tmpV);
          vfx.emit('spray', {
            x: tmpV.x, y: tmpV.y, z: tmpV.z,
            speed: p.vx ?? 0,
            power: 1 + playerBulk * 0.6,
            overdrive: (p.overdrive ?? 0) > 0,
            bulk: p.bulk ?? 0,
            ...poopFx(p),
          });
        }
      } else sprayAcc = 0;
      const fpFast = camFp > 0.5 && (p.vx ?? 0) > 640 ? 0.45 : 0;
      lineIntensity = damp(lineIntensity, p.spraying ? 1 : fpFast, 8, dt);
    } else lineIntensity = damp(lineIntensity, 0, 8, dt);
  }

  function updateScreenFx(game, dt) {
    if (flashV > 0.001) {
      flashV = Math.max(0, flashV - dt * 7.5);
      flashMat.opacity = flashV * 0.55;
      flashMesh.visible = flashMat.opacity > 0.01;
    } else flashMesh.visible = false;

    lineMat.opacity = lineIntensity * 0.42;
    speedLines.visible = lineIntensity > 0.02;
    if (speedLines.visible) {
      const speed = 900 + (game.world?.player?.vx ?? 0) * 1.2;
      for (let i = 0; i < LINE_N; i++) {
        const d = lineData[i];
        d.d -= speed * dt * 0.9;
        if (d.d < 2) { d.d = 60 + Math.random() * 40; d.a = Math.random() * TAU; d.r = 0.7 + Math.random() * 0.7; }
        const depth = d.d;
        const i6 = i * 6;
        linePos[i6] = Math.cos(d.a) * d.r * 1.027 * depth;
        linePos[i6 + 1] = Math.sin(d.a) * d.r * 0.577 * depth;
        linePos[i6 + 2] = -depth;
        const d2 = depth + d.len;
        linePos[i6 + 3] = Math.cos(d.a) * d.r * 1.027 * d2;
        linePos[i6 + 4] = Math.sin(d.a) * d.r * 0.577 * d2;
        linePos[i6 + 5] = -d2;
      }
      lineGeo.attributes.position.needsUpdate = true;
    }
  }

  /* ------------------------------- 事件处理 ------------------------------- */
  /** 裤衩撕裂/爆掉：在胯部喷一把碎布片 */
  function spawnBriefScraps(k) {
    const p = gameRef?.world?.player;
    if (!p) return;
    const n = k >= 0.9 ? (quality === 'low' ? 18 : 36) : (quality === 'low' ? 8 : 16);
    vfx.emit('cloths', {
      x: p.z ?? 0, y: -(p.y ?? MIDY) + 10, z: (p.x ?? 0) - 40,
      n, color: gameSettings.brief ?? 0xff5a1e,
    });
  }

  function handleEvent(ev) {
    if (!ev || !ev.type) return;
    switch (ev.type) {
      case 'eat':
        vfx.emit('eat', { x: ev.z ?? 0, y: -(ev.y ?? MIDY), z: ev.x ?? 0, color: ev.food?.color, tier: ev.food?.tier });
        addShake(0.1);
        break;
      case 'sprayStart': {
        player.parts.nozzle.getWorldPosition(tmpV);
        const od = (game.world?.player?.overdrive ?? 0) > 0;
        vfx.emit('sprayStart', {
          x: tmpV.x, y: tmpV.y, z: tmpV.z,
          speed: game.world?.player?.vx ?? 500,
          overdrive: od,
          bulk: game.world?.player?.bulk ?? 0,
          color: od ? 0xffd76a : 0xeaffb0,
          ...poopFx(game.world?.player),
        });
        // 短促彩色闪白（彩虹感）+ 更狠的 FOV 拉伸/震屏 + 后处理爆发
        const flashCols = [0xd8f0a0, 0xc8e878, 0xe0f0b0, 0xb8d868, 0xd0e890];
        flash(flashCols[Math.floor(time * 9) % flashCols.length], 0.40);
        addShake(1.6);
        fovKick = 4;
        fx.burst = 1;
        fx.flash = 1;
        burstAge = 0;
        camKick = 1;
        break;
      }
      case 'spray': {
        player.parts.nozzle.getWorldPosition(tmpV);
        vfx.emit('spray', {
          x: tmpV.x, y: tmpV.y, z: tmpV.z,
          speed: ev.vx ?? game.world?.player?.vx ?? 500,
          power: 1 + playerBulk * 0.5,
          overdrive: !!ev.overdrive,
          bulk: ev.bulk ?? 0,
          ...poopFx(game.world?.player),
        });
        break;
      }
      case 'briefTear':
        spawnBriefScraps(ev.wear ?? 0.5);
        addShake(0.12);
        break;
      case 'briefLost':
        spawnBriefScraps(1);
        fx.flash = Math.max(fx.flash, 0.22);
        addShake(0.4);
        break;
      case 'sprayEnd':
        player.parts.nozzle.getWorldPosition(tmpV);
        vfx.emit('sprayEnd', { x: tmpV.x, y: tmpV.y, z: tmpV.z });
        break;
      case 'hurt':
        vfx.emit('hit', { x: ev.z ?? 0, y: -(ev.y ?? MIDY), z: ev.x ?? 0 });
        flash(0xff3a2a, 0.32);
        addShake(0.95);
        fx.burst = Math.max(fx.burst, 0.6);
        fx.flash = Math.max(fx.flash, 0.6);
        burstAge = 0;
        camKick = Math.max(camKick, 0.55);
        break;
      case 'death':
        vfx.emit('death', { x: ev.z ?? 0, y: -(ev.y ?? MIDY), z: ev.x ?? 0 });
        flash(0xff2020, 0.48);
        addShake(1.6);
        fx.burst = 1;
        fx.flash = 1;
        burstAge = 0;
        camKick = 1;
        break;
      case 'bossHit':
        vfx.emit('bossHit', { x: ev.z ?? 0, y: -(ev.y ?? MIDY), z: ev.x ?? 0 });
        flash(0xffe08a, 0.16);
        addShake(0.4);
        fx.burst = Math.max(fx.burst, 0.6);
        fx.flash = Math.max(fx.flash, 0.5);
        burstAge = 0;
        break;
      case 'bossDown': {
        const m = ev.boss?.mouth || ev.boss || {};
        vfx.emit('bossDown', { x: m.z ?? 0, y: -(m.y ?? MIDY), z: m.x ?? 0 });
        flash(0xffd76a, 0.42);
        addShake(1.8);
        break;
      }
      case 'bossPhase': addShake(ev.phase === 'suck' ? 0.5 : 0.3); break;
      case 'toiletJet': addShake(0.35); break;
      case 'bossDrop':
        vfx.emit('bubbles', { x: ev.z ?? 0, y: -(ev.y ?? MIDY), z: ev.x ?? 0, n: 6, color: 0xffd76a, spread: 30 });
        break;
      case 'rivalSpray':
        vfx.emit('spray', { x: ev.z ?? 0, y: -(ev.y ?? MIDY), z: (ev.x ?? 0) - 30, speed: ev.vx ?? 400, power: 0.5 });
        break;
      case 'rivalEat':
        vfx.emit('eat', { x: ev.z ?? 0, y: -(ev.y ?? MIDY), z: ev.x ?? 0, color: ev.food?.color ?? 0x6ff3ff, tier: 1 });
        break;
      default: break;
    }
  }

  /* ==========================================================================
   * TITLE CHARGE —— 标题页 3D 演出：一泡大屎朝镜头冲过来
   * 只读 game.titleCharge（main 每帧写入的纯数值），不碰玩法状态。
   * 坐标就是 sim 坐标（x 前进 / y 向下 / z 左右），位置用 (sim.z, -sim.y, sim.x)。
   *
   * titleCharge 携带的「这一发」参数（由 titleAttract 每发抽一次，见那里 TRAJECTORIES）：
   *   lane    'front' 从正前方怼 | 'left' 从左墙横插 | 'right' 从右墙横插 | 'low' 从洞底冲上来
   *   form    'coil' 一长串 | 'lump' 一坨实心 | 'egg' 大蛋 | 'swirl' 螺旋 | 'load' 还没形（只是一股流）
   *   color   0.0~1.0 咖色深浅（新屎偏黄绿，老屎偏深褐）
   *   spin    本发是否乱转
   * ======================================================================== */
  const TITLE_SPEED = 1150;        // sim 单位/秒，约 2 秒从隧道深处怼到脸上
  const TITLE_Y = MIDY - 150;      // 屎的本体中心：对准标题下方那片空白（屏幕中部偏上）
  let titleRoot = null;
  let titleMouth = null;
  let titleBeam = null;
  let titleLump = null;
  let titleCoil = null;
  let titleEyes = [];
  let titleLines = null;
  let titleGrit = null;
  let titleLight = null;
  let titleFogSaved = null;
  let titleForm = '';
  let titleColor = 0.2;

  const TITLE_FORMS = ['coil', 'lump', 'egg', 'swirl', 'load'];
  const BROWN_SET = [0x5a4a14, 0x4a3812, 0x3b2d13, 0x2f2510, 0x43340f, 0x352707, 0x2a220d, 0x1e180a];
  const POOP_MATS = [];
  function titleMat(i) {
    if (!POOP_MATS[i]) {
      POOP_MATS[i] = new THREE.MeshLambertMaterial({
        vertexColors: true, flatShading: true, emissive: 0x5a4620, emissiveIntensity: 1.0,
      });
    }
    return POOP_MATS[i];
  }
  /** 按"新鲜度"取咖色：0 = 刚窜出来偏黄绿，1 = 陈年深褐 */
  function titleBrown(fresh, i) {
    const cols = ['#5e5218', '#54460f', '#4a3c12', '#3f3210', '#352a0e', '#2b220c', '#211a09', '#171206'];
    const idx = Math.round(clamp(fresh, 0, 1) * (cols.length - 1) + (i % 3) * 0.6);
    return cols[clamp(idx, 0, cols.length - 1)];
  }

  /** 按形状重建本体几何（只在 form 变化时做） */
  function buildTitleBody(form, fresh) {
    if (titleLump) { titleRoot.remove(titleLump); titleLump.geometry.dispose(); titleLump = null; }
    if (titleCoil) { titleRoot.remove(titleCoil); titleCoil = null; }
    const kit = createKit();
    if (form === 'coil') {
      // 一长串：从镜头正前方一路连到隧道深处，像被拽出来的一条
      for (let i = 0; i < 22; i++) {
        const a = i * 1.7;
        const r = Math.max(0, 40 - i * 1.6);
        kit.add(geoIco(), M(
          Math.cos(a) * r, Math.sin(a * 1.3) * r * 0.8, -i * 52,
          a * 0.8, a * 1.4, a * 0.5,
          78 - i * 2.2, 72 - i * 2, 70 - i * 2,
        ), titleBrown(fresh, i));
      }
    } else if (form === 'lump') {
      // 一坨实心：几颗大球挤在一起，坑坑洼洼
      for (let i = 0; i < 9; i++) {
        const a = i * 2.1;
        const rr = i === 0 ? 0 : 46 + (i % 3) * 22;
        kit.add(geoIco(), M(
          Math.cos(a) * rr, Math.sin(a * 1.6) * rr * 0.8, -i * 34,
          a, a * 1.7, a * 0.6,
          150 + (i % 3) * 26, 132 + (i % 2) * 24, 140 + (i % 4) * 22,
        ), titleBrown(fresh, i));
      }
    } else if (form === 'egg') {
      // 大蛋：一个又高又圆的巨蛋（外层再糊两层，边缘不规则）
      kit.add(geoIco(), M(0, 0, -60, 0.3, 0.6, 0.2, 190, 230, 190), titleBrown(fresh, 1));
      kit.add(geoIco(), M(-40, 30, 40, 0.8, 0.2, 1.1, 90, 80, 90), titleBrown(fresh, 2));
      kit.add(geoIco(), M(55, -50, 20, 1.4, 0.9, 0.4, 70, 64, 70), titleBrown(fresh, 3));
      kit.add(geoIco(), M(10, -120, 30, 0.2, 1.3, 0.9, 60, 52, 60), titleBrown(fresh, 4));
    } else {
      // 螺旋：一圈圈往上盘，顶端收成小尖
      for (let i = 0; i < 16; i++) {
        const k = i / 15;
        const a = i * 0.9;
        const r = 70 * (1 - k * 0.75);
        const s = 120 - k * 80;
        kit.add(geoIco(), M(
          Math.cos(a) * r, -k * 140 + 40, -k * 120 - 10,
          a * 0.5, a, a * 0.3,
          s, s * 0.82, s,
        ), titleBrown(fresh, i));
      }
    }
    // 'load'：只有那股屎柱，没有成形本体
    titleLump = kit.empty ? null : kit.build(titleMat(0));
    if (titleLump) {
      titleLump.position.z = 0;
      titleRoot.add(titleLump);
    }
    titleForm = form;
    titleColor = fresh;
  }

  function buildTitleCharge() {
    const root = new THREE.Group();
    root.visible = false;
    scene.add(root);

    // 喷口：这一发是从哪冒出来的（井口 / 墙缝 / 地面盖板），画一圈脏色的口子
    const mouth = new THREE.Mesh(geoSph(), new THREE.MeshLambertMaterial({ color: 0x3a2a12, emissive: 0x140d05 }));
    mouth.scale.set(150, 150, 30);
    root.add(mouth);
    titleMouth = mouth;

    // 一道从喷口射出来的屎柱（保证"窜"看得见）
    const beamGeo = new THREE.CylinderGeometry(46, 18, 900, 10, 1, true);
    beamGeo.rotateX(Math.PI / 2);
    titleBeam = new THREE.Mesh(beamGeo, new THREE.MeshLambertMaterial({
      color: 0x4a3812, emissive: 0x241a08, flatShading: true, transparent: true, opacity: 0.96,
    }));
    titleBeam.position.set(0, 0, 430);
    root.add(titleBeam);

    // 一张脸（有些形状干脆不长脸，所以每发按需显隐）
    const eyeW = new THREE.MeshBasicMaterial({ color: 0xfff8ea });
    const eyeB = new THREE.MeshBasicMaterial({ color: 0x080503 });
    const eyeR = new THREE.MeshBasicMaterial({ color: 0x8e1a10 });
    const browM = new THREE.MeshLambertMaterial({ color: 0x1a1208, emissive: 0x0a0702 });
    titleEyes = [];
    for (const side of [-1, 1]) {
      const g = new THREE.Group();
      const rim = new THREE.Mesh(geoSph(), eyeR);
      rim.scale.set(74, 82, 18);
      g.add(rim);
      const w = new THREE.Mesh(geoSph(), eyeW);
      w.scale.set(66, 74, 24);
      g.add(w);
      const b = new THREE.Mesh(geoSph(), eyeB);
      b.position.set(0, 0, 18);
      b.scale.set(26, 30, 12);
      g.add(b);
      const brow = new THREE.Mesh(geoBox(), browM);
      brow.position.set(0, 62, 16);
      brow.scale.set(100, 20, 18);
      brow.rotation.z = side * -0.42;
      g.add(brow);
      g.position.set(side * 88, 70, 250);
      root.add(g);
      titleEyes.push(g);
    }

    // 碎渣
    const NG = 90;
    const gritGeo = new THREE.BufferGeometry();
    gritGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(NG * 3), 3));
    const gritCol = new Float32Array(NG * 3);
    for (let i = 0; i < NG; i++) {
      const c = new THREE.Color(i % 4 === 0 ? 0x8a7a2a : i % 3 === 0 ? 0x5a4a14 : 0x241c0a);
      gritCol.set([c.r, c.g, c.b], i * 3);
    }
    gritGeo.setAttribute('color', new THREE.BufferAttribute(gritCol, 3));
    titleGrit = new THREE.Points(gritGeo, new THREE.PointsMaterial({
      size: 22, vertexColors: true, transparent: true, opacity: 0.92, depthWrite: false,
    }));
    titleGrit.frustumCulled = false;
    root.add(titleGrit);

    // 速度线（挂相机上）
    const NL = 72;
    const lp = new Float32Array(NL * 3 * 2);
    for (let i = 0; i < NL; i++) {
      const a = (i / NL) * Math.PI * 2 + (i % 5) * 0.13;
      const r = 240 + ((i * 61) % 300);
      const x = Math.cos(a) * r, y = Math.sin(a) * r;
      lp.set([x, y, 0, x, y, 300], i * 6);
    }
    const lineGeo = new THREE.BufferGeometry();
    lineGeo.setAttribute('position', new THREE.BufferAttribute(lp, 3));
    titleLines = new THREE.LineSegments(lineGeo, new THREE.LineBasicMaterial({
      color: 0xfff0c0, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false,
    }));
    titleLines.frustumCulled = false;
    titleLines.renderOrder = 998;
    titleLines.position.z = -260;
    camera.add(titleLines);

    titleRoot = root;
    titleForm = '';
    buildTitleBody('coil', 0.3);
  }

  /** 每发开始/更换形状时按 titleCharge 里带的参数重建 */
  function syncTitleLook(tc) {
    const form = TITLE_FORMS.includes(tc.form) ? tc.form : 'coil';
    const fresh = typeof tc.color === 'number' ? tc.color : 0.3;
    if (form !== titleForm || Math.abs(fresh - titleColor) > 0.02) buildTitleBody(form, fresh);
    // 'load' 和 'egg' 不长脸；其余都瞪着你
    const hasFace = form !== 'load' && form !== 'egg' && (tc.lane === 'front' || tc.lane === 'low' || !tc.lane);
    for (const e of titleEyes) e.visible = hasFace;
    titleMouth.visible = form !== 'load' || true;
  }

  function updateTitleCharge(game, dt) {
    const tc = game.titleCharge;
    const on = !!(tc && tc.on);
    if (on && !titleRoot) buildTitleCharge();
    if (!titleRoot) return;
    titleRoot.visible = on;
    titleLines.visible = on;
    if (!on) {
      camera.fov = damp(camera.fov, TUNNEL.FOV - 4, 3, dt);   // 糊完之后镜头稳住（略广角），标题就位
      camera.updateProjectionMatrix();
      if (titleFogSaved && scene.fog) { scene.fog.near = titleFogSaved.near; scene.fog.far = titleFogSaved.far; titleFogSaved = null; }
      if (titleLight) titleLight.visible = false;
      return;
    }
    syncTitleLook(tc);

    const t = tc.t ?? 0;                    // 距离「糊脸」还剩多少秒（负数 = 已经怼上了）
    const lead = Math.max(0, -t);
    const recoil = clamp01(tc.recoil ?? 0); // 怼上后镜头往后一撤
    const lane = tc.lane || 'front';
    const hype = !!tc.hype;

    // 机位：镜头盯着"这一发会从哪来"，被怼的瞬间不再自由漂
    const shake = hype ? 0 : Math.min(1, lead);
    camera.position.set(Math.sin(time * 0.6) * 26, CENTER3 + 16, titleX);
    camLookTarget.set(Math.sin(time * 0.5) * 10, CENTER3 + 4, titleX + 1500);
    if (lane === 'left' || lane === 'right') {
      // 横插：镜头往反方向蹭，眼睛先被拉过去，然后屎从侧面糊过来
      const side = lane === 'left' ? 1 : -1;
      camera.position.x += side * 34 * shake;
      camLookTarget.x += side * 40 * shake;
    }
    camLook.lerp(camLookTarget, 1 - Math.exp(-6 * dt));
    camera.lookAt(camLook);
    const camX = camera.position.z;         // three z = sim x

    // 镜头：一开始广角很紧，越逼近越拉广；怼上后瞬间甩开再收回
    const fovTarget = (hype ? 76 : 56) + Math.min(18, lead * 5.5) + recoil * 18;
    camera.fov = damp(camera.fov, fovTarget, 5, dt);
    camera.updateProjectionMatrix();
    if (recoil > 0.01) {
      camera.position.x += Math.sin(time * 53) * 16 * recoil;
      camera.position.y += Math.cos(time * 47) * 12 * recoil;
    }

    // 本体位置：越近越靠前，怼上时停在镜头前（糊满屏）
    const near = lane === 'front' ? 430 : lane === 'low' ? 300 : 520;
    const sx = camX + near + lead * TITLE_SPEED;
    let px = 0;                               // sim 坐标
    let py = -TITLE_Y;
    let yaw = 0;                              // 让本体前脸(+z)转向镜头
    let roll = 0;
    if (lane === 'left') {
      // 从左边斜推过来：位置从画面左外侧扫向中线，本体仍朝镜头（一眼能认出是屎）
      px = -(90 + lead * 430);
      yaw = -0.55 - 0.35 * Math.min(1, lead);     // 略侧着，能看出"从侧面过来"
      camera.position.x -= 18 * (1 - Math.min(1, lead));
    } else if (lane === 'right') {
      px = 90 + lead * 430;
      yaw = 0.55 + 0.35 * Math.min(1, lead);
      camera.position.x += 18 * (1 - Math.min(1, lead));
    } else if (lane === 'low') {
      py = -TITLE_Y + 90 + lead * 420;            // three y 下降 = sim y 变大 = 从洞底升上来
      roll = Math.PI * 0.55;                      // 仰着脸冲上来
      camera.position.y -= 14 * (1 - Math.min(1, lead));
    }
    titleRoot.position.set(tc.lane === 'left' || tc.lane === 'right' ? px : 0, py, sx);
    const wob = Math.sin(time * 2.1) * (0.04 + lead * 0.16);
    const wob2 = Math.sin(time * 1.7 + 1) * (0.05 + lead * 0.2);
    if (tc.spin) {
      titleRoot.rotation.set(wob + Math.sin(time * 3.1) * 0.5, yaw + Math.sin(time * 2.6) * 0.6, roll + wob2 + Math.sin(time * 2.2) * 0.5);
    } else {
      titleRoot.rotation.set(wob, yaw, roll + wob2);
    }

    // 冲刺时本体一路放大
    const k = (hype ? 1.7 : 2.0) * (1 + Math.min(1.4, lead * 1.2)) * (1 - recoil * 0.55);
    // 左右两发最后是"斜着糊过来"，本体小一档，别整块拍死在镜头上（体积感交给糊脸那一刻）
    const sideK = (lane === 'left' || lane === 'right') ? 0.62 : lane === 'low' ? 1.25 : 1;
    if (titleLump) titleLump.scale.setScalar(k * sideK);
    titleMouth.scale.set(150 * k, 150 * k, 30);
    titleBeam.scale.set(0.6 + Math.min(1.6, lead * 1.2), 0.6 + Math.min(1.6, lead * 1.2), 1);
    // 眼睛（长脸的形状才处理）
    for (const e of titleEyes) {
      if (!e.visible) continue;
      e.scale.setScalar(k * (1 + recoil * 0.6));
      e.lookAt(camera.position);
      e.position.z = 250 * k;
      e.position.x = Math.sign(e.position.x || 1) * 88 * k;
      e.position.y = 70 * k;
    }
    // 碎渣绕本体转
    const gp = titleGrit.geometry.attributes.position;
    for (let i = 0; i < 90; i++) {
      const a = i * 2.4 + time * (1.4 + lead * 2);
      const r = 90 + (i % 7) * 34;
      gp.setXYZ(i, Math.cos(a) * r, Math.sin(a * 1.3) * r * 0.7, -60 - (i % 12) * 30);
    }
    gp.needsUpdate = true;
    // 速度线：冲刺段最亮，糊上后淡掉
    titleLines.material.opacity = clamp01(lead / 0.5) * 0.6 + recoil * 0.15;
    const arr = titleLines.geometry.attributes.position.array;
    const travel = (time * 900) % 300;
    for (let i = 0; i < 72; i++) {
      arr[i * 6 + 2] = -travel;
      arr[i * 6 + 5] = 300 - travel;
    }
    titleLines.geometry.attributes.position.needsUpdate = true;
    // 给标题屎打一盏跟拍的补光：池子的灯是按隧道装饰摆的，照不到主角
    if (!titleLight) {
      titleLight = new THREE.PointLight(0xffe6b0, 0, 2600, 1.2);
      scene.add(titleLight);
    }
    titleLight.visible = on;
    titleLight.position.set(tc.lane === 'left' || tc.lane === 'right' ? px * 0.6 : 0, py + 210, sx + 260);
    titleLight.intensity = (hype ? 3.4 : 2.2) * (1 + Math.min(1, lead));
    titleLight.distance = 2600;
    // 标题屎在雾里会糊成一片，冲刺时把雾往后推，糊完再还原
    if (!titleFogSaved) titleFogSaved = { near: scene.fog?.near ?? 0, far: scene.fog?.far ?? 0 };
    if (scene.fog && titleFogSaved) {
      const push = hype ? 1.6 : 1.5;
      scene.fog.near = Math.max(titleFogSaved.near, 900);
      scene.fog.far = Math.max(titleFogSaved.far, 900) * push;
    }
  }

  /* --------------------------------- reset --------------------------------- */
  function reset(game) {
    gameRef = game || gameRef;
    // 新关卡：同步玩家外观（game.settings）
    syncPlayerStyle(game);
    const level = game?.level || gameRef?.level || { theme: 'sewer', length: 26000 };
    const wantedTheme = level.theme && THEMES[level.theme] ? level.theme : 'sewer';
    const needRebuild = themeId !== wantedTheme || !themeRoot;
    if (needRebuild) buildTheme(level);
    rebuildRivals(game?.world);
    if (bossModel) { bossRoot.remove(bossModel.group); disposeGroup(bossModel.group); bossModel = null; }
    bossDeadT = 0;
    ensureBoss(game);
    if (game?.world) {
      for (const k of FOOD_SHAPES) foodItems[k].mesh.count = 0;
      for (const k of Object.keys(HAZ)) HAZ[k].mesh.count = 0;
      glowGeo.setDrawRange(0, 0);
    }
    titleX = 900;
    shake = 0; flashV = 0; fovKick = 0; lineIntensity = 0; sprayAcc = 0; sprayMiniT = 0;
    fx.burst = 0; fx.flash = 0; fx.kick = 0; burstAge = 0; camKick = 0;
    const startCam = (urlCam === 'near' || urlCam === 'far' || urlCam === 'fp' || urlCam === 'side') ? urlCam : game?.settings?.camera;
    camMode = startCam === 'far' ? 1 : 0;
    camModeTarget = camMode;
    camFp = startCam === 'fp' ? 1 : 0;
    camSide = startCam === 'side' ? 1 : 0;
    sideSegHidden = false;
    for (const sg of segments) sg.visible = true;
    if (tunnelMesh) tunnelMesh.visible = true;
    if (sideBackdrop) { sideBackdrop.visible = false; sideBackdrop.material.opacity = 0; }
    camRoll = 0; camRollTarget = 0; camPull = 0;
    if (fpMaskMesh) fpMaskMesh.visible = false;
    if (fpSplatMesh) fpSplatMesh.visible = false;
    if (player.parts.headMesh) player.parts.headMesh.visible = camFp <= 0.55;
    wasAboveWater = false;
    breatheFxT = 0;
    grimeT = 0;
    foamT = 0;
    for (const f of foamPatches) { f.life = 0; f.mesh.visible = false; }
    camLook.set(0, CENTER3 + 60, 900);
    previewRoot.visible = false;
    vfx.reset();
    if (game?.world?.player) {
      const p = game.world.player;
      const ct = game.camTarget;
      const back0 = camMode > 0.5 ? (TUNNEL.CAM_FAR_BACK ?? 2450) : TUNNEL.CAM_BACK;
      const up0 = camMode > 0.5 ? (TUNNEL.CAM_FAR_UP ?? 430) : TUNNEL.CAM_UP;
      const tx = (ct?.z ?? (p.z ?? 0) * TUNNEL.CAM_LAT) + camMode * 150;
      const ty = Math.min(CENTER3 + TR - 26, -(ct?.y ?? ((p.y ?? MIDY) - up0)));
      const tz = (p.x ?? 0) - back0;
      camera.position.set(tx, ty, tz);
      camLook.set((p.z ?? 0) * 0.5, -(p.y ?? MIDY) + 60, (p.x ?? 0) + 620);
      camera.lookAt(camLook);
    } else {
      camera.position.set(0, CENTER3 + 96, titleX);
      camLook.set(0, CENTER3 + 10, titleX + 1500);
      camera.lookAt(camLook);
    }
    camera.fov = TUNNEL.FOV;
    camera.updateProjectionMatrix();
  }

  /* --------------------------------- draw --------------------------------- */
  function draw(game, dt) {
    if (!dt || dt <= 0) dt = 1 / 60;
    time += dt;
    if (game.quality && game.quality !== quality) applyQuality(game.quality);
    // 爆发参数衰减：burst ~0.35s，flash ~0.08s
    fx.burst = Math.max(0, fx.burst - dt / 0.35);
    fx.flash = Math.max(0, fx.flash - dt / 0.08);
    burstAge += dt;
    camKick = Math.max(0, camKick - dt * 3.4);
    const w = game.world;
    const custom = game.scene === 'customize';
    // 自定义外观：settings 变化 → 重建玩家模型（颜色类）；泳姿变化走动画层过渡
    syncPlayerStyle(game);
    if (!w || custom) {
      player.group.visible = false;
      for (const k of FOOD_SHAPES) foodItems[k].mesh.count = 0;
      for (const k of Object.keys(HAZ)) HAZ[k].mesh.count = 0;
      glowGeo.setDrawRange(0, 0);
      if (bossModel) bossModel.group.visible = false;
      for (const m of rivalModels) { m.model.group.visible = false; m.tag.visible = false; }
      if (custom) {
        previewRoot.visible = false;
        previewLight.visible = false;
        rimLight.intensity = 2.0;
        updateCamera(game, dt);
      }
      if (!custom) updateTitleCharge(game, dt);
    } else {
      if (previewRoot.visible) previewRoot.visible = false;
      if (previewLight.visible) previewLight.visible = false;
      if (titleLines) titleLines.visible = false;
      rimLight.intensity = 2.0;
      updateCamera(game, dt);
      updatePlayer(game, dt);
      updateRivals(game, dt);
      updateFoods(game, dt);
      updateHazards(game, dt);
      updateSprint(game, dt);
      ensureBoss(game);
      updateBoss(game, dt);
    }
    driveVfx(game, dt);
    vfx.update(dt);
    updateScreenFx(game, dt);
    game.project = project;
    fx.shake = shake;
    fx.fovKick = fovKick;
    fx.kick = camKick;
    renderComposite();
  }

  function applyQuality(q) {
    quality = q === 'low' ? 'low' : 'high';
    renderer.setPixelRatio(quality === 'low' ? 0.8 : 1);
    renderer.setSize(W, H, false);
    vfx.setQuality(quality);
    buildPost();
    if (themeRoot) buildTheme(gameRef?.level || { theme: themeId, length: 26000 });
  }

  function setQuality(q) { applyQuality(q); }
  function resize() {
    renderer.setPixelRatio(quality === 'low' ? 0.8 : 1);
    renderer.setSize(W, H, false);
    buildPost();
  }

  // 初始：标题页也有一整个世界
  buildTheme({ theme: 'sewer', length: 26000 });
  camera.position.set(0, CENTER3 + 96, titleX);
  camera.lookAt(camLook);

  return {
    camera, scene, renderer, vfx,
    draw, handleEvent, reset, setQuality, resize, project,
    get quality() { return quality; },
    get camMode() { return camMode; },
    get camFp() { return camFp; },
    get camSide() { return camSide; },
    get sprintDebug() {
      const vis = (arr) => arr.filter((v) => v.grp.visible).length;
      const fpos = (arr) => { const v = arr.find((x) => x.grp.visible); return v ? [Math.round(v.grp.position.x), Math.round(v.grp.position.y), Math.round(v.grp.position.z), +v.grp.scale.x.toFixed(0)] : null; };
      return { pipes: pipeVisuals.length, pipesVis: vis(pipeVisuals), pipePos: fpos(pipeVisuals), rats: ratVisuals.length, ratsVis: vis(ratVisuals), ratPos: fpos(ratVisuals), mh: manholeVisuals.length, mhVis: vis(manholeVisuals), mhPos: fpos(manholeVisuals), cur: currentVisuals.length, curVis: vis(currentVisuals), boosts: boostVisuals.length, gates: gateVisuals.length, gatesVis: vis(gateVisuals), cam: [Math.round(camera.position.x), Math.round(camera.position.y), Math.round(camera.position.z)] };
    },
    fx,
    get surfaceRoot() { return surfaceRoot; },
  };
}
