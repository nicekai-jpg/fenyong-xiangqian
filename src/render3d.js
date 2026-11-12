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
import { clamp, clamp01, damp, rand, TAU, mulberry32 } from './util.js';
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
const DEFAULT_SETTINGS = { skin: 'tan', hair: 'black', cap: '#ffd76a', brief: '#ff5a1e', stroke: 'free' };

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

  // 静态上半身：胯/泳裤/屁股/肩/脖/头/泳帽/泳镜带
  const kit = createKit();
  kit.add(geoCapsule(19, 16, 4, 9), M(0, 0, 1, Math.PI / 2, 0, 0, 1.16, 1, 0.9), SKIN2);
  kit.add(geoCapsule(21, 20, 4, 9), M(0, 0, 4, Math.PI / 2, 0, 0, 1.14, 1, 0.96), brief);
  kit.add(geoSph(), M(-11, 2, -13, 0, 0, 0, 0.85, 0.9, 0.8), brief);
  kit.add(geoSph(), M(11, 2, -13, 0, 0, 0, 0.85, 0.9, 0.8), brief);
  kit.add(geoSph(), M(-26, 3, 60, 0, 0, 0, 7.0, 6.0, 6.4), SKIN); // 肩头
  kit.add(geoSph(), M(26, 3, 60, 0, 0, 0, 7.0, 6.0, 6.4), SKIN);
  kit.add(geoCapsule(9, 10, 3, 8), M(0, 3, 76, Math.PI / 2, 0, 0), SKIN2);
  // 头（可辨认的五官轮廓，背面能清楚看到后脑勺/泳帽）
  kit.add(geoSph(), M(0, 5, 94, 0, 0, 0, 10.2, 10.4, 10.6), SKIN);
  // 后脑勺深色头发（背面最显眼的辨认特征）
  kit.add(geoSph(), M(0, 6.0, 90.5, 0, 0, 0, 10.5, 10.3, 10.2), hairCol);
  kit.add(geoSph(), M(0, 13.6, 90, 0, 0, 0, 9.6, 4.8, 9.6), hairCol);
  // 泳镜带（深色环带）
  kit.add(geoTorus(12.4, 2.1, 5, 14), M(0, 6, 94, Math.PI / 2, 0, 0), DARK);
  // 泳帽顶盖 + 队色环带（自定义泳帽色一眼可见）
  kit.add(geoSph(), M(0, 12.6, 92, 0, 0, 0, 10.3, 5.4, 10.3), cap);
  kit.add(geoTorus(13.0, 2.6, 4, 16), M(0, 8.2, 92, Math.PI / 2, 0, 0), cap);
  kit.add(geoSph(), M(-4.4, 4.6, 103.2, 0, 0, 0, 2.3, 1.9, 1.1), 0x9fe8ff);
  kit.add(geoSph(), M(4.4, 4.6, 103.2, 0, 0, 0, 2.3, 1.9, 1.1), 0x9fe8ff);
  const upper = kit.build(bodyMat);
  body.add(upper);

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
  function makeArm(side) {
    const k = createKit();
    k.add(geoCapsule(7, 30, 3, 8), M(0, 0, 22, Math.PI / 2, 0, 0), SKIN);
    k.add(geoCapsule(6, 26, 3, 8), M(0, -2, 52, Math.PI / 2 - 0.25, 0, 0), SKIN2);
    k.add(geoSph(), M(0, -5, 74, 0, 0, 0, 3.6, 2.6, 4.0), SKIN);
    const m = k.build(bodyMat);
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
    // 体型
    const b = bulk;
    torso.scale.set(1.18 * (1 + 0.42 * b), 1 * (1 + 0.14 * b), 0.86 * (1 + 0.36 * b));
    belly.visible = b > 0.04;
    belly.scale.set(1.0 * (1 + 0.75 * b), 0.7 * (1 + 0.5 * b), 1.05 * (1 + 0.6 * b));
    root.scale.setScalar((opts.scale ?? 2.9) * (1 + b * 0.12));
    // 超载/喷射光晕
    const od = st.overdrive > 0 ? 1 : 0;
    auraMat.opacity = 0.09 + (spraying ? 0.1 : 0) + od * 0.08 + (st.hitFlash ? st.hitFlash * 0.22 : 0);
    auraMat.color.setHex(st.hitFlash > 0.05 ? 0xff4030 : (spraying ? 0xb7ff6a : 0x8fd7ff));
    jetGlowMat.opacity = spraying ? 0.75 : 0;
    jetGlow.scale.setScalar(spraying ? 92 + Math.sin(t * 35) * 18 : 54);
    if (od) jetGlowMat.color.setHex(0xffd76a);
    else if (spraying) jetGlowMat.color.setHex(0xb7ff6a);
  }

  return {
    group: root,
    parts: { body, torso, belly, armL, armR, legL, legR, aura, jetGlow, nozzle, auraMat, jetGlowMat },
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
    wall: 'sewer', build: buildSewerSegment,
  },
  reef: {
    bg: 0x04121a, fog: 0x081f2b, fogNear: 360, fogFar: 3000,
    hemiSky: 0x9fe4ff, hemiGround: 0x0e2c3a, hemiI: 0.70,
    sun: 0xb8f0ff, sunI: 0.88,
    accent: 0x6ff3ff, bubble: 0x9ff2ff, trash: 0x4a7a80,
    wall: 'reef', build: buildReefSegment,
  },
  abyss: {
    bg: 0x0d0616, fog: 0x180b26, fogNear: 380, fogFar: 3100,
    hemiSky: 0xd4b0ff, hemiGround: 0x221233, hemiI: 0.70,
    sun: 0xffdf9a, sunI: 0.9,
    accent: 0xffd76a, bubble: 0xd9b8ff, trash: 0x6a4a8a,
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

  /* ------------------------------- 状态 ------------------------------- */
  let time = 0;
  let themeId = null;
  let themeCfg = THEMES.sewer;
  let themeRoot = null;
  let themeMats = null;
  let segments = [];
  let tunnelMesh = null;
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

  // 玩家模型可重建（自定义外观变化时）：保持 let，其余 parts 引用一律走 player.parts
  let player = createSwimmer({ cap: DEFAULT_SETTINGS.cap, brief: DEFAULT_SETTINGS.brief, skin: DEFAULT_SETTINGS.skin, hair: DEFAULT_SETTINGS.hair, scale: 2.9 });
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
    player = createSwimmer({ cap: s.cap, brief: s.brief, skin: s.skin, hair: s.hair, stroke: s.stroke, scale: 2.9 });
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
    tunnelMesh = null; floorMesh = null; bubblePoints = null; trashMesh = null; finishGroup = null;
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

    // 隧道内壁
    const wallTex = texWall(cfg.wall);
    wallTex.repeat.set(9, Math.max(12, Math.round(length / 560)));
    wallTex.needsUpdate = true;
    const tunnelGeo = new THREE.CylinderGeometry(TR, TR, length + 5000, 40, 1, true);
    tunnelGeo.userData.owned = true;
    tunnelMesh = new THREE.Mesh(tunnelGeo, new THREE.MeshLambertMaterial({ map: wallTex, color: 0xccd8b8, side: THREE.BackSide }));
    tunnelMesh.rotation.x = Math.PI / 2;
    tunnelMesh.position.set(0, CENTER3, length / 2);
    tunnelMesh.frustumCulled = false;
    root.add(tunnelMesh);

    // 地面水流
    floorTex = texFlow(cfg.wall);
    floorTex.repeat.set(3, 22);
    floorTex.needsUpdate = true;
    const floorGeo = new THREE.PlaneGeometry(680, 9000);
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
      floorMesh.position.z = viewX + 3400;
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
    const back = TUNNEL.CAM_BACK, up = TUNNEL.CAM_UP;
    const ct = game.camTarget;
    let tx, ty, tz;
    if (ct && ct.z !== undefined) {
      tx = ct.z;
      ty = -(ct.y ?? (py - up));
      tz = ct.x ?? (px - back);
    } else {
      tx = pz * TUNNEL.CAM_LAT;
      ty = -py + up;
      tz = px - back;
    }
    const lam = TUNNEL.CAM_LAMBDA;
    camera.position.x = damp(camera.position.x, tx, lam, dt);
    camera.position.y = damp(camera.position.y, ty, lam, dt);
    camera.position.z = damp(camera.position.z, tz, lam, dt);

    const boss = w.boss;
    if (boss && boss.active && !boss.dead && boss.mouth) {
      const m = boss.mouth;
      camLookTarget.set(
        (pz + (m.z ?? 0)) * 0.35,
        (-py + -(m.y ?? py)) * 0.5 + 40,
        (px + (m.x ?? px)) * 0.5 + 120,
      );
    } else {
      camLookTarget.set(pz * 0.5, -py + 60, px + 620);
    }
    camLook.lerp(camLookTarget, 1 - Math.exp(-6 * dt));
    camera.lookAt(camLook);

    if (shake > 0.001) {
      const s = shake * 0.5;
      camera.position.x += (Math.random() * 2 - 1) * 9 * s;
      camera.position.y += (Math.random() * 2 - 1) * 9 * s;
      camera.rotation.z += (Math.random() * 2 - 1) * 0.006 * s;
      shake = Math.max(0, shake - dt * 4.2 * (1 + shake));
    }
    const sprayFov = p.spraying ? (TUNNEL.FOV_SPRAY - TUNNEL.FOV) : 0;
    const targetFov = TUNNEL.FOV + sprayFov + fovKick;
    fovKick = Math.max(0, fovKick - dt * 26);
    camera.fov = damp(camera.fov, targetFov, 6, dt);
    camera.updateProjectionMatrix();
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
    player.update(time, {
      bulk: playerBulk,
      spraying: !!p.spraying,
      overdrive: p.overdrive ?? 0,
      hitFlash: clamp01((p.hitFlash ?? 0) / 0.25),
      stroke,
      dt,
    });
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
  let sprayAcc = 0;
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
          });
        }
      } else sprayAcc = 0;
      lineIntensity = damp(lineIntensity, p.spraying ? 1 : 0, 8, dt);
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
          color: od ? 0xffd76a : 0xeaffb0,
        });
        // 短促闪白 + 更狠的 FOV 拉伸/震屏
        flash(0xf4ffe8, 0.34);
        addShake(1.3);
        fovKick = 12;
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
        });
        break;
      }
      case 'sprayEnd':
        player.parts.nozzle.getWorldPosition(tmpV);
        vfx.emit('sprayEnd', { x: tmpV.x, y: tmpV.y, z: tmpV.z });
        break;
      case 'hurt':
        vfx.emit('hit', { x: ev.z ?? 0, y: -(ev.y ?? MIDY), z: ev.x ?? 0 });
        flash(0xff3a2a, 0.32);
        addShake(0.95);
        break;
      case 'death':
        vfx.emit('death', { x: ev.z ?? 0, y: -(ev.y ?? MIDY), z: ev.x ?? 0 });
        flash(0xff2020, 0.48);
        addShake(1.6);
        break;
      case 'bossHit':
        vfx.emit('bossHit', { x: ev.z ?? 0, y: -(ev.y ?? MIDY), z: ev.x ?? 0 });
        flash(0xffe08a, 0.16);
        addShake(0.4);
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
    shake = 0; flashV = 0; fovKick = 0; lineIntensity = 0; sprayAcc = 0;
    camLook.set(0, CENTER3 + 60, 900);
    previewRoot.visible = false;
    vfx.reset();
    if (game?.world?.player) {
      const p = game.world.player;
      const ct = game.camTarget;
      const tx = ct?.z ?? (p.z ?? 0) * TUNNEL.CAM_LAT;
      const ty = -(ct?.y ?? ((p.y ?? MIDY) - TUNNEL.CAM_UP));
      const tz = ct?.x ?? ((p.x ?? 0) - TUNNEL.CAM_BACK);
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
      if (custom) updateCustomize(game, dt);
      else {
        previewRoot.visible = false;
        previewLight.visible = false;
        rimLight.intensity = 2.0;
        updateCamera(game, dt);
      }
    } else {
      if (previewRoot.visible) previewRoot.visible = false;
      if (previewLight.visible) previewLight.visible = false;
      rimLight.intensity = 2.0;
      updateCamera(game, dt);
      updatePlayer(game, dt);
      updateRivals(game, dt);
      updateFoods(game, dt);
      updateHazards(game, dt);
      ensureBoss(game);
      updateBoss(game, dt);
    }
    driveVfx(game, dt);
    vfx.update(dt);
    updateScreenFx(game, dt);
    game.project = project;
    renderer.render(scene, camera);
  }

  function applyQuality(q) {
    quality = q === 'low' ? 'low' : 'high';
    renderer.setPixelRatio(quality === 'low' ? 0.8 : 1);
    renderer.setSize(W, H, false);
    vfx.setQuality(quality);
    if (themeRoot) buildTheme(gameRef?.level || { theme: themeId, length: 26000 });
  }

  function setQuality(q) { applyQuality(q); }
  function resize() {
    renderer.setPixelRatio(quality === 'low' ? 0.8 : 1);
    renderer.setSize(W, H, false);
  }

  // 初始：标题页也有一整个世界
  buildTheme({ theme: 'sewer', length: 26000 });
  camera.position.set(0, CENTER3 + 96, titleX);
  camera.lookAt(camLook);

  return {
    camera, scene, renderer, vfx,
    draw, handleEvent, reset, setQuality, resize, project,
    get quality() { return quality; },
  };
}
