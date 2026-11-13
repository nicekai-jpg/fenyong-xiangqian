// ============================================================================
// vfx3d.js —— 3D 粒子 / 污物块 / 冲击波 / 气泡（正式实现，art3d-dev）
// 契约（docs/ARCH.md §4）：createVFX(scene, opts) -> { emit, update, reset, setQuality }
// 说明：
//   * 只由 render3d 调用；所有坐标都是 Three.js 世界坐标（render3d 负责 sim→three）。
//   * 粒子池上限：high 1500 / low 600；污物块 InstancedMesh：high 160 / low 60。
//   * 低画质（?quality=low）粒子减半，但冲击波/闪光/震屏由 render3d 保留。
// ============================================================================
import { clamp, lerp, rand } from './util.js';

const POOL = { high: 1500, low: 600 };
const CHUNKS = { high: 160, low: 60 };
const RINGS = 10;
const MAXP = POOL.high;
const MAXC = CHUNKS.high;

// 粒子颜色（0..1 RGB），避免每帧 new THREE.Color
const COL = {
  filth: [0.30, 0.30, 0.11],      // 深墨绿褐（主色）
  filthDark: [0.16, 0.15, 0.06],  // 黑褐
  filthGreen: [0.20, 0.28, 0.09], // 墨绿
  acid: [0.36, 0.48, 0.10],
  acidBright: [0.54, 0.70, 0.18],
  gold: [1.00, 0.83, 0.34],
  cyan: [0.45, 0.95, 1.00],
  white: [1.00, 0.98, 0.92],
  red: [1.00, 0.28, 0.20],
  pink: [1.00, 0.48, 0.80],
  purple: [0.68, 0.44, 1.00],
};

function toRGB(c) {
  if (Array.isArray(c)) return c;
  if (typeof c === 'number') {
    return [((c >> 16) & 255) / 255, ((c >> 8) & 255) / 255, (c & 255) / 255];
  }
  if (c && typeof c === 'object' && 'r' in c) return [c.r, c.g, c.b];
  return COL.acid;
}
function pick(list) { return list[(Math.random() * list.length) | 0]; }

/* ---- 彩虹/霓虹光谱（预计算，避免每帧 new Color）---- */
const RAINBOW = (() => {
  const out = [];
  const c = new THREE.Color();
  for (let i = 0; i < 18; i++) {
    c.setHSL(i / 18, 0.95, 0.62);
    out.push([c.r, c.g, c.b]);
    c.setHSL((i + 0.5) / 18, 1.0, 0.80);
    out.push([c.r, c.g, c.b]);
  }
  return out;
})();
const PEARL = [[0.92, 0.99, 1.0], [1.0, 0.95, 0.82], [0.84, 1.0, 0.92], [1.0, 0.88, 1.0]];
const _hslC = new THREE.Color();
function hslHex(h, s, l) { _hslC.setHSL(((h % 1) + 1) % 1, s, l); return _hslC.getHex(); }
function rainbow() { return RAINBOW[(Math.random() * RAINBOW.length) | 0]; }
/** 屎就是屎色：深墨绿褐 / 黑褐 / 墨绿为主，96% 以上不带彩（彩只是反光闪点） */
function filthColor() {
  const r = Math.random();
  return r < 0.45 ? COL.filth : r < 0.80 ? COL.filthGreen : COL.filthDark;
}

/* ---------- 吃啥拉啥：本次喷射的食物色 / 稀稠（render3d 每次 emit 传入）---------- */
let curTintA = null;   // 食物主色 [r,g,b]
let curTintB = null;   // 食物辅色
let curThin = 0;       // -1 干硬 … +1 稀
const _mixA = new THREE.Color();
const _mixB = new THREE.Color();
function hexToArr(hex) {
  if (hex == null) return null;
  _mixA.set(hex);
  return [_mixA.r, _mixA.g, _mixA.b];
}
function mixArr(a, b, t) {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}
function dimArr(a, k) { return [a[0] * k, a[1] * k, a[2] * k]; }
/** 食物色混脏底：保持「脏」，不变成纯彩色 */
function foodMix(base, t) { return curTintA ? mixArr(base, curTintA, t) : base; }
function foodMixB(base, t) { const c = curTintB || curTintA; return c ? mixArr(base, c, t) : base; }
function blendHex(baseHex, tintHex, t) {
  _mixA.set(baseHex); _mixB.set(tintHex);
  return _mixA.lerp(_mixB, t).getHex();
}

function sprayColor(o = {}, filthRatio = 0.92) {
  if (curTintA) {
    const q = Math.random();
    if (q < 0.70) return dimArr(foodMix(filthColor(), 0.55 + Math.random() * 0.06), 0.9);
    if (q < 0.86) return dimArr(foodMixB(filthColor(), 0.46), 0.86);
    // 剩下 14% 保留纯脏色，避免整片变彩色
  }
  const r = Math.random();
  if (r < filthRatio) return filthColor();
  if (r < 0.975) return o.overdrive ? COL.gold : COL.acidBright;
  if (r < 0.995) return PEARL[(Math.random() * PEARL.length) | 0];
  return rainbow(); // 0.5% 反光闪点
}
/** 碎块：几乎全是脏色，只有 1~2% 反光碎屑 */
function sprayChunkColor(o = {}) {
  if (curTintA) {
    const q = Math.random();
    if (q < 0.66) return dimArr(foodMix(filthColor(), 0.52 + Math.random() * 0.06), 0.88);
    if (q < 0.86) return dimArr(foodMixB(filthColor(), 0.45), 0.84);
  }
  const r = Math.random();
  if (r < 0.93) return filthColor();
  if (r < 0.985) return o.overdrive ? COL.gold : [0.40, 0.38, 0.14];
  return PEARL[(Math.random() * PEARL.length) | 0];
}

export function createVFX(scene, opts = {}) {
  const camera = opts.camera || null;
  let quality = opts.quality === 'low' ? 'low' : 'high';
  let poolSize = POOL[quality];
  let chunkCap = CHUNKS[quality];
  let head = 0;

  /* ------------------------------ 粒子 Points ------------------------------ */
  const pos = new Float32Array(MAXP * 3);
  const col = new Float32Array(MAXP * 3);
  const aSize = new Float32Array(MAXP);
  const aAlpha = new Float32Array(MAXP);
  const vel = new Float32Array(MAXP * 3);
  const life = new Float32Array(MAXP);
  const maxLife = new Float32Array(MAXP);
  const sz0 = new Float32Array(MAXP);
  const sz1 = new Float32Array(MAXP);
  const drag = new Float32Array(MAXP);
  const grav = new Float32Array(MAXP);
  const alpha0 = new Float32Array(MAXP);

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
  geo.setAttribute('aColor', new THREE.BufferAttribute(col, 3).setUsage(THREE.DynamicDrawUsage));
  geo.setAttribute('aSize', new THREE.BufferAttribute(aSize, 1).setUsage(THREE.DynamicDrawUsage));
  geo.setAttribute('aAlpha', new THREE.BufferAttribute(aAlpha, 1).setUsage(THREE.DynamicDrawUsage));
  geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);

  const pointsMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: THREE.AdditiveBlending,
    vertexShader: `
      attribute vec3 aColor;
      attribute float aSize;
      attribute float aAlpha;
      varying vec3 vColor;
      varying float vAlpha;
      void main() {
        vColor = aColor;
        vAlpha = aAlpha;
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        gl_PointSize = min(aSize * (780.0 / max(1.0, -mv.z)), 170.0);
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: `
      varying vec3 vColor;
      varying float vAlpha;
      void main() {
        vec2 c = gl_PointCoord - vec2(0.5);
        float d = length(c);
        float a = smoothstep(0.5, 0.06, d) * vAlpha;
        if (a < 0.012) discard;
        gl_FragColor = vec4(vColor, a);
      }`,
  });
  const points = new THREE.Points(geo, pointsMat);
  points.frustumCulled = false;
  points.renderOrder = 5;
  scene.add(points);

  /* --------------------------- 污物块 InstancedMesh --------------------------- */
  const chunkGeo = new THREE.BoxGeometry(1, 1, 1);
  const chunkMat = new THREE.MeshLambertMaterial({ flatShading: true });
  const chunkMesh = new THREE.InstancedMesh(chunkGeo, chunkMat, MAXC);
  chunkMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  chunkMesh.frustumCulled = false;
  chunkMesh.renderOrder = 4;
  scene.add(chunkMesh);
  const cPos = new Float32Array(MAXC * 3);
  const cVel = new Float32Array(MAXC * 3);
  const cLife = new Float32Array(MAXC);
  const cMax = new Float32Array(MAXC);
  const cSize = new Float32Array(MAXC);
  const cGrow = new Uint8Array(MAXC); // 1 = 朝镜头飞来的碎块：越飞越大（近平面处淡出）
  const cStretch = new Float32Array(MAXC); // >1 = 沿速度方向拉长（motion streak）
  const cThin = new Float32Array(MAXC);    // 拉长块横截面比例（拉丝极细）
  const cGrav = new Float32Array(MAXC);    // 每块重力（粘块更沉）
  const cSplat = new Uint8Array(MAXC);     // 1 = 朝镜头粘块：近平面变扁变大
  const cUndig = new Uint8Array(MAXC);     // 1 = 未消化残渣：近镜头拉长
  const cRot = new Float32Array(MAXC * 3);
  const cRotV = new Float32Array(MAXC * 3);
  let cHead = 0;
  let colorDirty = false;
  const dummy = new THREE.Object3D();
  const tmpColor = new THREE.Color();

  /* ------------------------ 未消化残渣（不规则大块） ------------------------ */
  const resDummy = new THREE.Object3D();
  const resCol = new THREE.Color();
  const RES_CAP = quality === 'low' ? 8 : 20;
  const resGeo = new THREE.IcosahedronGeometry(1, 1);
  const resMat = new THREE.MeshLambertMaterial({ color: 0xffffff, flatShading: true, emissive: 0x4a3416, emissiveIntensity: 0.55 });
  const resMesh = new THREE.InstancedMesh(resGeo, resMat, RES_CAP);
  resMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  resMesh.frustumCulled = false;
  resMesh.renderOrder = 4;
  scene.add(resMesh);
  const rPos = new Float32Array(RES_CAP * 3);
  const rVel = new Float32Array(RES_CAP * 3);
  const rLife = new Float32Array(RES_CAP);
  const rMax = new Float32Array(RES_CAP);
  const rSize = new Float32Array(RES_CAP);
  const rRot = new Float32Array(RES_CAP * 3);
  const rRotV = new Float32Array(RES_CAP * 3);
  const rStretch = new Float32Array(RES_CAP);
  let rHead = 0;
  let resColorDirty = false;
  for (let i = 0; i < RES_CAP; i++) {
    resDummy.position.set(0, -100000, 0);
    resDummy.scale.setScalar(0.0001);
    resDummy.updateMatrix();
    resMesh.setMatrixAt(i, resDummy.matrix);
    resMesh.setColorAt(i, resCol.setRGB(0.16, 0.15, 0.06));
  }
  resMesh.instanceMatrix.needsUpdate = true;
  if (resMesh.instanceColor) resMesh.instanceColor.needsUpdate = true;

  function spawnResidue(o) {
    const i = rHead;
    rHead = (rHead + 1) % RES_CAP;
    const i3 = i * 3;
    rPos[i3] = o.x; rPos[i3 + 1] = o.y; rPos[i3 + 2] = o.z;
    rVel[i3] = o.vx || 0; rVel[i3 + 1] = o.vy || 0; rVel[i3 + 2] = o.vz || 0;
    rLife[i] = o.life;
    rMax[i] = o.life;
    rSize[i] = o.size ?? 70;
    rStretch[i] = o.stretch ?? 1.6;
    rRot[i3] = rand(0, 6.28); rRot[i3 + 1] = rand(0, 6.28); rRot[i3 + 2] = rand(0, 6.28);
    rRotV[i3] = rand(-3, 3); rRotV[i3 + 1] = rand(-3, 3); rRotV[i3 + 2] = rand(-3, 3);
    const c = toRGB(o.color ?? COL.filthDark);
    resMesh.setColorAt(i, resCol.setRGB(c[0], c[1], c[2]));
    resColorDirty = true;
  }

  // 初始全隐藏 & 默认颜色
  for (let i = 0; i < MAXC; i++) {
    dummy.position.set(0, -100000, 0);
    dummy.scale.setScalar(0.0001);
    dummy.updateMatrix();
    chunkMesh.setMatrixAt(i, dummy.matrix);
    chunkMesh.setColorAt(i, tmpColor.setRGB(0.5, 0.4, 0.2));
  }
  chunkMesh.instanceMatrix.needsUpdate = true;
  if (chunkMesh.instanceColor) chunkMesh.instanceColor.needsUpdate = true;

  /* ------------------------------- 冲击波环 ------------------------------- */
  const rings = [];
  const ringGeo = new THREE.RingGeometry(0.74, 1.0, 40);
  for (let i = 0; i < RINGS; i++) {
    const m = new THREE.Mesh(
      ringGeo,
      new THREE.MeshBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0,
        side: THREE.DoubleSide,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }),
    );
    m.visible = false;
    m.frustumCulled = false;
    m.renderOrder = 6;
    scene.add(m);
    rings.push({ mesh: m, life: 0, max: 1, radius: 100, color: new THREE.Color(), thin: 1 });
  }
  let ringHead = 0;

  /* ------------------------------ 冲击球（线框） ------------------------------ */
  const balls = [];
  const ballGeo = new THREE.SphereGeometry(1, 14, 8);
  for (let i = 0; i < 4; i++) {
    const m = new THREE.Mesh(
      ballGeo,
      new THREE.MeshBasicMaterial({
        color: 0xffffff,
        wireframe: true,
        transparent: true,
        opacity: 0,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }),
    );
    m.visible = false;
    m.frustumCulled = false;
    m.renderOrder = 6;
    scene.add(m);
    balls.push({ mesh: m, life: 0, max: 1, radius: 100 });
  }
  let ballHead = 0;

  /* -------------------------------- 发射内核 -------------------------------- */
  const tmpV = new THREE.Vector3();

  function spawn(o) {
    const i = head;
    head = (head + 1) % poolSize;
    const i3 = i * 3;
    pos[i3] = o.x; pos[i3 + 1] = o.y; pos[i3 + 2] = o.z;
    vel[i3] = o.vx || 0; vel[i3 + 1] = o.vy || 0; vel[i3 + 2] = o.vz || 0;
    const c = toRGB(o.color);
    col[i3] = c[0]; col[i3 + 1] = c[1]; col[i3 + 2] = c[2];
    life[i] = o.life;
    maxLife[i] = o.life;
    sz0[i] = o.s0 ?? 10;
    sz1[i] = o.s1 ?? o.s0 ?? 10;
    drag[i] = o.drag ?? 1.0;
    grav[i] = o.grav ?? -220;
    alpha0[i] = o.alpha ?? 1;
    aSize[i] = sz0[i];
    aAlpha[i] = alpha0[i];
  }

  function spawnChunk(o) {
    const i = cHead;
    cHead = (cHead + 1) % chunkCap;
    const i3 = i * 3;
    cPos[i3] = o.x; cPos[i3 + 1] = o.y; cPos[i3 + 2] = o.z;
    cVel[i3] = o.vx || 0; cVel[i3 + 1] = o.vy || 0; cVel[i3 + 2] = o.vz || 0;
    cLife[i] = o.life;
    cMax[i] = o.life;
    cSize[i] = o.size ?? 14;
    cGrow[i] = o.grow ? 1 : 0;
    const st = o.stretch ?? 1;
    cStretch[i] = st;
    cThin[i] = o.thin ?? (st > 1.2 ? 0.5 : 1);
    cGrav[i] = o.grav ?? 900;
    cSplat[i] = o.splat ? 1 : 0;
    cUndig[i] = o.undig ? 1 : 0;
    if (st > 1.2) {
      // 拉长的碎块：长轴对准速度方向
      const sp = Math.hypot(cVel[i3], cVel[i3 + 1], cVel[i3 + 2]) || 1;
      cRot[i3] = -Math.atan2(cVel[i3 + 1], Math.hypot(cVel[i3], cVel[i3 + 2]));
      cRot[i3 + 1] = Math.atan2(cVel[i3], cVel[i3 + 2]);
      cRot[i3 + 2] = rand(0, 6.28);
      cRotV[i3] = rand(-1.2, 1.2); cRotV[i3 + 1] = rand(-1.2, 1.2); cRotV[i3 + 2] = rand(-4, 4);
    } else {
      cRot[i3] = rand(0, 6.28); cRot[i3 + 1] = rand(0, 6.28); cRot[i3 + 2] = rand(0, 6.28);
      cRotV[i3] = rand(-7, 7); cRotV[i3 + 1] = rand(-7, 7); cRotV[i3 + 2] = rand(-7, 7);
    }
    const c = toRGB(o.color ?? COL.filth);
    chunkMesh.setColorAt(i, tmpColor.setRGB(c[0], c[1], c[2]));
    colorDirty = true;
  }

  function emitRing(o) {
    const r = rings[ringHead];
    ringHead = (ringHead + 1) % RINGS;
    r.life = o.life ?? 0.7;
    r.max = r.life;
    r.radius = o.radius ?? 200;
    r.thin = o.thin ?? 1;
    r.mesh.visible = true;
    r.mesh.position.set(o.x, o.y, o.z);
    r.mesh.material.color.copy(tmpColor.set(o.color ?? 0xffffff));
    r.mesh.material.opacity = o.alpha ?? 0.9;
    r.mesh.scale.setScalar(r.radius * 0.18);
    r.mesh.quaternion.copy(camera ? camera.quaternion : new THREE.Quaternion());
  }

  function emitBall(o) {
    const b = balls[ballHead];
    ballHead = (ballHead + 1) % balls.length;
    b.life = o.life ?? 0.6;
    b.max = b.life;
    b.radius = o.radius ?? 260;
    b.mesh.visible = true;
    b.mesh.position.set(o.x, o.y, o.z);
    b.mesh.material.color.copy(tmpColor.set(o.color ?? 0xffffff));
    b.mesh.material.opacity = o.alpha ?? 0.7;
    b.mesh.scale.setScalar(o.start ?? 40);
    b.mesh.rotation.set(rand(0, 3), rand(0, 3), rand(0, 3));
  }

  function emitBubbles(x, y, z, n, color, spread = 40) {
    const cnt = Math.max(1, Math.round(n * (quality === 'low' ? 0.55 : 1)));
    for (let i = 0; i < cnt; i++) {
      spawn({
        x: x + rand(-spread, spread),
        y: y + rand(-spread, spread),
        z: z + rand(-spread, spread),
        vx: rand(-30, 30), vy: rand(20, 90), vz: rand(-40, 40),
        life: rand(0.5, 1.4),
        s0: rand(8, 18), s1: rand(18, 54),
        color: color ?? COL.cyan,
        drag: 0.7, grav: 55, alpha: 0.5,
      });
    }
  }

  /**
   * 「喷到屏幕上」：朝镜头（three 的 -z）甩一批液滴 + 大碎块。
   * 负 z 速度 → 越飞越近、尺寸越来越大、靠近近平面时自动淡出/缩小消失；
   * 碎块带 grow 标记，在 update 里随时间放大，到近平面被 d2 衰减吃掉。
   */
  function spawnToward(x, y, z, o = {}) {
    const n = Math.max(0, Math.round(o.n ?? 8));
    const spd = o.speed ?? 2400;
    const spread = o.spread ?? 70;
    const col = o.color;
    for (let i = 0; i < n; i++) {
      const a = rand(0, 6.283), r = Math.sqrt(Math.random());
      spawn({
        x: x + Math.cos(a) * r * spread,
        y: y + Math.sin(a) * r * spread * 0.8,
        z: z + rand(-30, 30),
        vx: Math.cos(a) * rand(40, 300),
        vy: Math.sin(a) * rand(30, 240),
        vz: -spd * rand(0.55, 1.35),
        life: rand(0.34, 0.68),
        s0: rand(4, 14),
        s1: rand(90, 220), // 越大 → 越像糊了一脸
        color: col ?? pick([COL.filth, COL.filthDark, COL.acidBright]),
        drag: 0.32,
        grav: -30,
        alpha: 0.94,
      });
    }
    const cn = Math.max(0, Math.round(o.chunks ?? 0));
    for (let i = 0; i < cn; i++) {
      const a = rand(0, 6.283), r = Math.sqrt(Math.random());
      spawnChunk({
        x: x + Math.cos(a) * r * spread * 0.8,
        y: y + Math.sin(a) * r * spread * 0.8,
        z: z + rand(-20, 20),
        vx: Math.cos(a) * rand(40, 240),
        vy: Math.sin(a) * rand(30, 200),
        vz: -spd * rand(0.4, 1.1),
        life: rand(0.4, 0.9),
        size: rand(o.chunkMin ?? 7, o.chunkMax ?? 18),
        grow: true,
        color: Math.random() < 0.22 ? COL.acid : COL.filthDark,
      });
    }
  }

  /** 空中彩色 glitter（荧光小火花） */
  function emitGlitter(x, y, z, n, o = {}) {
    const cnt = Math.max(0, Math.round(n * (quality === 'low' ? 0.4 : 1)));
    for (let i = 0; i < cnt; i++) {
      const a = rand(0, 6.283);
      const sparkle = Math.random() < 0.04; // 只有 4% 是反光闪点
      spawn({
        x: x + rand(-30, 30), y: y + rand(-24, 24), z: z + rand(-14, 14),
        vx: Math.cos(a) * rand(80, 520),
        vy: Math.sin(a) * rand(60, 460) + (o.vy || 0),
        vz: -rand(120, 900) + (o.vz || 0),
        life: rand(0.3, 0.85),
        s0: sparkle ? rand(3, 7) : rand(2, 5), s1: sparkle ? rand(2, 5) : rand(1.5, 3.5),
        color: sparkle ? (Math.random() < 0.5 ? COL.white : PEARL[(Math.random() * PEARL.length) | 0]) : filthColor(),
        drag: sparkle ? 0.6 : 1.2, grav: 120, alpha: sparkle ? 1 : 0.8,
      });
    }
  }

  /** 粘液拉丝：细长（8~15:1）、慢速、重力下坠、存活 0.5~0.8s */
  function emitStrands(x, y, z, o = {}) {
    const n = Math.max(0, Math.round(o.n ?? (quality === 'low' ? 2 : 4)));
    const spd = o.speed ?? 400;
    const wet = curThin > 0.25, hard = curThin < -0.1;
    for (let i = 0; i < n; i++) {
      const a = rand(0, 6.283);
      const base = Math.random() < 0.55 ? COL.filthDark : COL.filthGreen;
      let c = dimArr(foodMix(base, 0.46), 0.88);
      if (hard) c = mixArr(c, COL.filthDark, 0.4);
      spawnChunk({
        x: x + rand(-12, 12), y: y + rand(-12, 12), z: z + rand(-8, 8),
        vx: Math.sin(a) * rand(20, 90) + (o.vx || 0),
        vy: rand(-50, 40) + (o.vy || 0),
        vz: -(rand(260, 520) + spd * 0.22) * (wet ? 1.25 : hard ? 0.72 : 1),
        life: rand(0.5, 0.8) * (wet ? 1.3 : hard ? 0.68 : 1),
        size: rand(5, 11) * (hard ? 1.55 : 1),
        stretch: rand(8, 15) * (wet ? 1.45 : hard ? 0.5 : 1),
        thin: rand(0.10, 0.18) * (wet ? 0.68 : hard ? 2.2 : 1),
        grav: 620,
        color: c,
      });
    }
  }

  /** 粘块：低初速 + 大重力 + 拉伸，比普通碎块更大更暗 */
  function emitStickyBlobs(x, y, z, o = {}) {
    const wet = curThin > 0.25, hard = curThin < -0.1;
    const n = Math.max(0, Math.round((o.n ?? (quality === 'low' ? 4 : 10)) * (hard ? 1.25 : wet ? 0.8 : 1)));
    for (let i = 0; i < n; i++) {
      const a = rand(0, 6.283), r = rand(0.1, 1);
      const base = Math.random() < 0.6 ? COL.filthDark : filthColor();
      let c = dimArr(foodMix(base, 0.48), 0.86);
      if (hard) c = mixArr(c, COL.filthDark, 0.38);
      spawnChunk({
        x: x + rand(-22, 22), y: y + rand(-22, 22), z: z + rand(-14, 14),
        vx: Math.cos(a) * r * rand(60, 260) * (hard ? 0.65 : 1),
        vy: Math.sin(a) * r * rand(40, 220) + rand(-30, 90),
        vz: -rand(140, 480) * (hard ? 0.7 : wet ? 1.15 : 1),
        life: rand(0.7, 1.2),
        size: rand(26, 54) * (hard ? 1.7 : wet ? 0.62 : 1),
        stretch: rand(1.8, 3.6),
        thin: 0.62,
        grav: 1450 * (hard ? 1.25 : 1),
        color: c,
      });
    }
  }

  /** 颗粒渣：极小的深色颗粒，随机抖动下坠 */
  function emitSpecks(x, y, z, n) {
    const cnt = Math.max(0, Math.round(n * (quality === 'low' ? 0.5 : 1)));
    for (let i = 0; i < cnt; i++) {
      spawn({
        x: x + rand(-26, 26), y: y + rand(-26, 26), z: z + rand(-16, 16),
        vx: rand(-160, 160), vy: rand(-120, 140), vz: -rand(80, 460),
        life: rand(0.4, 1.0),
        s0: rand(2, 5), s1: rand(1.5, 4),
        color: foodMix(filthColor(), 0.38),
        drag: 1.4, grav: -300, alpha: 0.9,
      });
    }
  }

  /** 朝镜头大粘块：低初速、越飞越大，近平面变扁铺开再消失 */
  function emitTowardBlobs(x, y, z, n) {
    const cnt = Math.max(0, Math.round(n));
    for (let i = 0; i < cnt; i++) {
      const a = rand(0, 6.283), r = Math.sqrt(Math.random());
      spawnChunk({
        x: x + Math.cos(a) * r * 40, y: y + Math.sin(a) * r * 34, z: z + rand(-10, 10),
        vx: rand(-90, 90), vy: rand(-70, 70),
        vz: -rand(1500, 2300),
        life: rand(0.7, 1.0),
        size: rand(30, 50),
        grow: true,
        splat: true,
        grav: 300,
        color: foodMix(Math.random() < 0.6 ? COL.filthDark : COL.filth, 0.45),
      });
    }
  }

  /** 未消化大块残渣：不规则大块（普通粘块 2~3 倍），褐色主体 + 食物色斑，低初速高重力 */
  function emitUndigested(x, y, z, o = {}) {
    const cnt = Math.max(1, Math.round(o.n ?? 1));
    const foodCols = [[1.0, 0.82, 0.28], [0.88, 0.26, 0.16], [0.52, 0.9, 0.24], [0.9, 0.62, 0.18]];
    for (let i = 0; i < cnt; i++) {
      const px = x + rand(-20, 20), py = y + rand(-18, 18), pz = z + rand(-12, 12);
      const vx0 = rand(-80, 80), vy0 = rand(-70, 110), vz0 = -rand(90, 280);
      spawnResidue({
        x: px, y: py, z: pz,
        vx: vx0, vy: vy0, vz: vz0,
        life: rand(0.95, 1.5),
        size: rand(80, 130),
        stretch: rand(1.5, 2.1),
        color: foodMix(Math.random() < 0.6 ? COL.filthDark : COL.filth, 0.38),
      });
      // 嵌在残渣上的食物色斑（黄/红/绿小颗粒，与残渣同速下落）
      const sn = quality === 'low' ? 3 : 7;
      for (let k = 0; k < sn; k++) {
        spawn({
          x: px + rand(-18, 18), y: py + rand(-16, 16), z: pz + rand(-14, 14),
          vx: vx0 + rand(-20, 20), vy: vy0 + rand(-20, 20), vz: vz0 + rand(-30, 30),
          life: rand(0.9, 1.4),
          s0: rand(10, 20), s1: rand(8, 16),
          color: foodCols[(Math.random() * foodCols.length) | 0],
          drag: 0.5, grav: -1500, alpha: 0.95,
        });
      }
    }
  }

  function emitSpray(x, y, z, o = {}) {
    const boost = o.power ?? 1;
    const speed = 430 + (o.speed ?? 0) * 0.42 + (o.burst ? 420 : 0);
    // 稀 → 液滴更多更小；干硬 → 液滴更少更大更慢
    const wet = curThin > 0.25, hard = curThin < -0.1;
    const dropMul = wet ? 1.55 : hard ? 0.62 : 1;
    const dropSz = wet ? 0.62 : hard ? 1.6 : 1;
    const n = Math.round((quality === 'low' ? 5 : 10) * boost * dropMul);
    for (let i = 0; i < n; i++) {
      const c = sprayColor(o);
      spawn({
        x: x + rand(-12, 12),
        y: y + rand(-14, 14),
        z: z + rand(-8, 8),
        vx: rand(-110, 110) + (o.vx || 0),
        vy: rand(-90, 120) + (o.vy || 0),
        vz: -speed * rand(0.55, 1.3) * (hard ? 0.8 : 1),
        life: rand(0.28, 0.7),
        s0: rand(7, 18) * (1 + boost * 0.12) * dropSz,
        s1: rand(18, 52) * (1 + boost * 0.12) * dropSz,
        color: c,
        drag: 1.05,
        grav: -240,
        alpha: 0.72,
      });
    }
    // 污物块：稀 → 更小更多；干硬 → 更大更沉更暗
    const chunkMul = wet ? 0.7 : hard ? 1.45 : 1;
    const chunkSz = wet ? 0.6 : hard ? 1.8 : 1;
    const cn = Math.round((quality === 'low' ? 1 : 3) * boost * chunkMul);
    for (let i = 0; i < cn; i++) {
      spawnChunk({
        x: x + rand(-18, 18),
        y: y + rand(-18, 18),
        z: z + rand(-10, 10),
        vx: rand(-140, 140) * (hard ? 0.7 : 1),
        vy: rand(-120, 160),
        vz: -speed * rand(0.5, 1.0) * (hard ? 0.7 : wet ? 1.1 : 1),
        life: rand(0.45, 1.1),
        size: rand(9, 26) * (1 + (o.bulk || 0) * 0.6) * chunkSz,
        grav: hard ? 1250 : 900,
        color: sprayChunkColor(o),
      });
    }
    if (Math.random() < 0.45) emitBubbles(x, y, z, 2, COL.acid, 26);
    emitGlitter(x, y, z, quality === 'low' ? 0 : 3, { vz: -speed * 0.5 });
    // 粘稠：持续喷射也拉丝 + 掉渣，偶发一大坨朝镜头糊
    if (Math.random() < 0.55) emitStrands(x, y, z, { n: quality === 'low' ? 0 : 1, speed });
    emitSpecks(x, y, z, quality === 'low' ? 3 : 7);
    if (Math.random() < 0.05) emitTowardBlobs(x, y, z, 1);
    // 越胖越可能混入未消化残渣（连续喷射里小概率）
    const blk = o.bulk ?? 0;
    if (blk > 0.55) {
      const pUn = 0.08 + clamp((blk - 0.55) / 0.45, 0, 1) * 0.17;
      if (Math.random() < pUn * 0.18) emitUndigested(x, y, z, { n: 1 });
    }
    // 持续喷射：每波也甩几颗朝镜头飞，形成“迎面喷来”的尾流压迫感
    const towardChunks = (o.power ?? 1) >= 0.9 ? (quality === 'low' ? 0 : 1) : 0;
    spawnToward(x, y, z, {
      n: quality === 'low' ? 2 : 4,
      chunks: towardChunks,
      speed: 1750 + (o.speed ?? 0) * 0.25,
      spread: 46,
      color: undefined,
    });
  }

  /* --------------------------------- emit --------------------------------- */
  function emit(kind, o = {}) {
    if (!kind) return;
    const tintK = o.tintK ?? (o.tint != null ? 1 : 0);
    curTintA = (o.tint != null && tintK > 0.1) ? hexToArr(o.tint) : null;
    curTintB = (o.tint2 != null && tintK > 0.1) ? hexToArr(o.tint2) : null;
    curThin = o.thin ?? 0;
    const x = o.x ?? 0, y = o.y ?? 0, z = o.z ?? 0;
    switch (kind) {
      case 'spray':
        emitSpray(x, y, z, o);
        break;

      case 'sprayStart': {
        // 稀稠：稀 → 液滴更多更小/碎块更小；干硬 → 液滴更少/碎块更大更沉
        const wet = curThin > 0.25, hard = curThin < -0.1;
        const dropMul = wet ? 1.35 : hard ? 0.7 : 1;
        const dropSz = wet ? 0.65 : hard ? 1.55 : 1;
        const n = Math.round((quality === 'low' ? 100 : 190) * dropMul);
        const speed = 520 + (o.speed ?? 0) * 0.5;
        const hue0 = 0.19 + ((time * 0.035) % 1) * 0.13; // 70°~120° 脏绿金
        for (let i = 0; i < n; i++) {
          const a = rand(0, 6.283), r = rand(0, 1);
          const c = sprayColor(o, 0.94);
          spawn({
            x: x + rand(-20, 20), y: y + rand(-20, 20), z: z + rand(-14, 14),
            vx: Math.cos(a) * r * 520,
            vy: Math.sin(a) * r * 480,
            vz: -speed * rand(0.35, 1.45) * (hard ? 0.78 : 1),
            life: rand(0.35, 0.9),
            s0: rand(8, 22) * dropSz, s1: rand(22, 68) * dropSz,
            color: c, drag: 1.25, grav: -180, alpha: 0.72,
          });
        }
        // 污物块爆发（大中小混 + motion streak）
        const cn = Math.round((quality === 'low' ? 48 : 150) * (wet ? 0.7 : hard ? 1.4 : 1));
        const chunkSz = wet ? 0.6 : hard ? 1.7 : 1;
        for (let i = 0; i < cn; i++) {
          const a = rand(0, 6.283), r = rand(0.12, 1);
          const sp = rand(0.9, 1.8) * (hard ? 0.7 : 1);
          const big = Math.random() < 0.18;
          spawnChunk({
            x: x + rand(-30, 30), y: y + rand(-30, 30), z: z + rand(-20, 20),
            vx: Math.cos(a) * r * 760 * sp,
            vy: Math.sin(a) * r * 680 * sp,
            vz: -speed * rand(0.45, 1.7) * sp,
            life: rand(0.6, 1.25),
            size: (big ? rand(34, 62) : rand(8, 30)) * chunkSz,
            stretch: Math.random() < 0.45 ? rand(1.7, 2.8) : 1,
            grav: hard ? 1250 : 900,
            color: sprayChunkColor(o),
          });
        }
        emitBubbles(x, y, z, quality === 'low' ? 20 : 52, COL.acid, 60);
        emitGlitter(x, y, z, quality === 'low' ? 6 : 26, { vy: 120, vz: -speed * 0.4 });
        // ★ 粘稠三件套：拉丝 + 粘块 + 颗粒渣
        emitStrands(x, y, z, { n: quality === 'low' ? 3 : 6, speed });
        emitStickyBlobs(x, y, z, { n: quality === 'low' ? 4 : 10 });
        emitSpecks(x, y, z, quality === 'low' ? 12 : 30);
        emitTowardBlobs(x, y, z, quality === 'low' ? 1 : 2);
        // 未消化残渣：bulk>0.55 时 8%~25% 概率（越胖越高）
        const bulk0 = o.bulk ?? 0;
        if (bulk0 > 0.55) {
          const pUn = 0.08 + clamp((bulk0 - 0.55) / 0.45, 0, 1) * 0.17;
          if (Math.random() < pUn) emitUndigested(x, y, z, { n: Math.random() < 0.35 ? 2 : 1 });
        }
        // ★ 朝镜头甩：液滴 + 大碎块（负 z、变大、近平面淡出）
        spawnToward(x, y, z, {
          n: quality === 'low' ? 30 : 64,
          chunks: quality === 'low' ? 6 : 18,
          speed: 3100,
          spread: 130,
          chunkMin: 12,
          chunkMax: 34,
          color: undefined,
        });
        // 冲击波环：脏绿底，吃食物后轻微带食物色（不艳）
        const tintHex = curTintA ? o.tint : null;
        const ring = (h, s, l, extra = 0) => (!tintHex || o.overdrive) ? hslHex(h, s, l) : blendHex(hslHex(h, s, l), tintHex, 0.22 + extra);
        emitRing({ x, y, z, radius: 540, life: 0.55, color: o.overdrive ? 0xffd76a : ring(hue0, 0.85, 0.52), alpha: 1 });
        emitRing({ x, y, z, radius: 360, life: 0.72, color: o.overdrive ? 0xffd76a : ring(hue0 + 0.05, 0.7, 0.42), alpha: 0.9 });
        emitRing({ x, y, z, radius: 220, life: 0.9, color: ring(hue0 - 0.04, 0.55, 0.62), alpha: 0.75 });
        // 更靠镜头的一环：正对镜头炸开，铺满屏幕的“糊脸”冲击
        emitRing({ x, y, z: z - 300, radius: 1000, life: 0.46, color: o.overdrive ? 0xffd76a : ring(hue0 + 0.02, 0.75, 0.48, 0.06), alpha: 0.75 });
        emitRing({ x, y, z: z - 170, radius: 720, life: 0.34, color: ring(hue0 - 0.03, 0.5, 0.7, 0.04), alpha: 0.62 });
        emitRing({ x, y, z: z - 460, radius: 1600, life: 0.42, color: ring(hue0 - 0.06, 0.8, 0.45), alpha: 0.5 });
        emitBall({ x, y, z, radius: 460, life: 0.5, color: ring(hue0, 0.8, 0.5, 0.05), alpha: 0.62 });
        break;
      }

      case 'sprayEnd': {
        emitBubbles(x, y, z, quality === 'low' ? 8 : 20, COL.acid, 44);
        emitGlitter(x, y, z, quality === 'low' ? 0 : 10, { vz: -240 });
        for (let i = 0; i < (quality === 'low' ? 6 : 14); i++) {
          spawn({
            x: x + rand(-16, 16), y: y + rand(-16, 16), z: z + rand(-10, 10),
            vx: rand(-70, 70), vy: rand(-60, 90), vz: -180 * rand(0.3, 1),
            life: rand(0.3, 0.7), s0: rand(10, 22), s1: rand(24, 52),
            color: foodMix(Math.random() < 0.85 ? COL.filthDark : filthColor(), 0.4), drag: 1.4, grav: -220,
          });
        }
        break;
      }

      case 'burst': {
        const n = Math.round((o.n ?? 60) * (quality === 'low' ? 0.5 : 1));
        const power = o.power ?? 420;
        for (let i = 0; i < n; i++) {
          const a = rand(0, 6.283), e = rand(-0.6, 1);
          const c = o.spectrum ? sprayColor(o, 0.92) : (o.color ?? COL.filth);
          spawn({
            x, y, z,
            vx: Math.cos(a) * power * rand(0.2, 1),
            vy: Math.sin(a) * power * rand(0.2, 1) + e * power * 0.4,
            vz: rand(-power, power) * 0.7,
            life: rand(0.3, 0.9),
            s0: rand(8, 22), s1: rand(20, 60),
            color: c, drag: 1.6, grav: -140,
          });
        }
        if (o.spectrum) {
          const cn2 = Math.round((o.chunks ?? 0) * (quality === 'low' ? 0.5 : 1));
          for (let i = 0; i < cn2; i++) {
            const a = rand(0, 6.283), e = rand(-0.4, 1);
            spawnChunk({
              x, y, z,
              vx: Math.cos(a) * power * rand(0.3, 1.1),
              vy: Math.sin(a) * power * rand(0.3, 1) + e * power * 0.3,
              vz: rand(-power, power) * 0.8,
              life: rand(0.4, 0.9), size: rand(8, 22),
              stretch: Math.random() < 0.5 ? rand(1.6, 2.4) : 1,
              color: sprayChunkColor(o),
            });
          }
        }
        break;
      }

      case 'eat': {
        const c = toRGB(o.color ?? COL.gold);
        const n = quality === 'low' ? 10 : 22;
        for (let i = 0; i < n; i++) {
          spawn({
            x: x + rand(-14, 14), y: y + rand(-14, 14), z: z + rand(-10, 10),
            vx: rand(-160, 160), vy: rand(-140, 200), vz: rand(-120, 120),
            life: rand(0.25, 0.6), s0: rand(8, 18), s1: rand(16, 44),
            color: Math.random() < 0.4 ? COL.white : c, drag: 2.2, grav: -60, alpha: 0.75,
          });
        }
        if (o.tier >= 2) emitRing({ x, y, z, radius: 90 + (o.tier || 0) * 40, life: 0.38, color: o.color ?? 0xffd76a, alpha: 0.6 });
        break;
      }

      case 'hit': {
        for (let i = 0; i < (quality === 'low' ? 18 : 44); i++) {
          const a = rand(0, 6.283);
          spawn({
            x, y, z,
            vx: Math.cos(a) * rand(60, 460), vy: Math.sin(a) * rand(60, 420), vz: rand(-260, 260),
            life: rand(0.25, 0.7), s0: rand(10, 24), s1: rand(24, 70),
            color: Math.random() < 0.45 ? COL.red : (Math.random() < 0.6 ? COL.gold : rainbow()),
            drag: 2.0, grav: -120, alpha: 1,
          });
        }
        emitGlitter(x, y, z, quality === 'low' ? 0 : 12, { vy: 160 });
        // 受击溅出碎块（低画质也给几块）
        for (let i = 0; i < (quality === 'low' ? 3 : 9); i++) {
          spawnChunk({
            x: x + rand(-24, 24), y: y + rand(-24, 24), z: z + rand(-16, 16),
            vx: rand(-320, 320), vy: rand(-280, 340), vz: rand(-340, 340),
            life: rand(0.35, 0.8), size: rand(8, 20),
            color: Math.random() < 0.5 ? COL.red : COL.filth,
          });
        }
        emitRing({ x, y, z, radius: 190, life: 0.4, color: 0xff5a4d, alpha: 0.8 });
        emitRing({ x, y, z, radius: 340, life: 0.3, color: 0xffffff, alpha: 0.5 });
        break;
      }

      case 'death': {
        for (let i = 0; i < (quality === 'low' ? 60 : 140); i++) {
          const a = rand(0, 6.283), e = rand(-1, 1);
          spawn({
            x, y, z,
            vx: Math.cos(a) * rand(100, 700), vy: Math.sin(a) * rand(100, 600) + e * 180,
            vz: rand(-500, 500), life: rand(0.5, 1.5),
            s0: rand(14, 34), s1: rand(40, 120),
            color: pick([COL.red, COL.filth, COL.filthDark]), drag: 1.2, grav: -260, alpha: 1,
          });
        }
        emitRing({ x, y, z, radius: 620, life: 0.8, color: 0xff3020, alpha: 0.9 });
        break;
      }

      case 'bossHit': {
        for (let i = 0; i < (quality === 'low' ? 24 : 58); i++) {
          const a = rand(0, 6.283);
          spawn({
            x: x + rand(-40, 40), y: y + rand(-40, 40), z: z + rand(-20, 20),
            vx: Math.cos(a) * rand(80, 560), vy: Math.sin(a) * rand(80, 500), vz: rand(-360, 360),
            life: rand(0.25, 0.85), s0: rand(10, 28), s1: rand(30, 100),
            color: pick([COL.white, COL.gold, COL.acidBright, rainbow()]), drag: 1.6, grav: -40, alpha: 1,
          });
        }
        emitGlitter(x, y, z, quality === 'low' ? 0 : 18, { vy: 180 });
        // Boss 受击：碎块 + 二次冲击环，读感更重
        for (let i = 0; i < (quality === 'low' ? 4 : 12); i++) {
          spawnChunk({
            x: x + rand(-52, 52), y: y + rand(-52, 52), z: z + rand(-28, 28),
            vx: rand(-420, 420), vy: rand(-380, 440), vz: rand(-380, 380),
            life: rand(0.45, 1.0), size: rand(12, 30),
            color: Math.random() < 0.5 ? COL.gold : COL.filth,
          });
        }
        emitRing({ x, y, z, radius: 300, life: 0.45, color: hslHex(time * 0.11, 1, 0.7), alpha: 0.9 });
        emitRing({ x, y, z, radius: 520, life: 0.3, color: 0xffffff, alpha: 0.6 });
        emitBubbles(x, y, z, 10, COL.gold, 80);
        break;
      }

      case 'undigested':
        emitUndigested(x, y, z, o);
        break;

      case 'cloths': {
        // 碎布片：裤衩撕裂/爆掉时喷出的小布片 + 纤维
        const n = Math.round((o.n ?? 24) * (quality === 'low' ? 0.5 : 1));
        _mixA.set(o.color ?? 0xff5a1e);
        const base = [_mixA.r, _mixA.g, _mixA.b];
        for (let i = 0; i < n; i++) {
          const a = rand(0, 6.283), e = rand(-0.4, 1);
          const col = Math.random() < 0.35
            ? [0.12, 0.10, 0.06]
            : mixArr(base, [0.14, 0.12, 0.07], 0.15 + Math.random() * 0.4);
          spawnChunk({
            x: x + rand(-26, 26), y: y + rand(-20, 20), z: z + rand(-16, 16),
            vx: Math.cos(a) * rand(40, 340), vy: rand(20, 280) + e * 80, vz: -rand(40, 480),
            life: rand(0.9, 1.7), size: rand(6, 16),
            stretch: rand(1.1, 1.9), thin: 0.13,
            grav: 300, color: col,
          });
        }
        for (let i = 0; i < (quality === 'low' ? 4 : 10); i++) {
          spawn({
            x: x + rand(-20, 20), y: y + rand(-16, 16), z: z + rand(-12, 12),
            vx: rand(-90, 90), vy: rand(-40, 120), vz: -rand(60, 300),
            life: rand(0.5, 1.0), s0: rand(2, 5), s1: rand(1, 3),
            color: base, drag: 1.6, grav: 60, alpha: 0.9,
          });
        }
        break;
      }

      case 'shock':
        emitRing({ x, y, z, radius: o.radius ?? 260, life: o.life ?? 0.5, color: o.color ?? 0x6ff3ff, alpha: 0.85 });
        break;

      case 'bubbles':
        emitBubbles(x, y, z, o.n ?? 18, o.color ?? COL.cyan, o.spread ?? 60);
        break;

      case 'suck': {
        // Boss 吸气：粒子从四周被吸进嘴（three：+z 方向朝嘴）
        const n = quality === 'low' ? 3 : 7;
        for (let i = 0; i < n; i++) {
          const a = rand(0, 6.283), r = rand(180, 420);
          spawn({
            x: x + Math.cos(a) * r,
            y: y + Math.sin(a) * r * 0.8,
            z: z - rand(160, 520),
            vx: -Math.cos(a) * rand(120, 260),
            vy: -Math.sin(a) * rand(120, 220) * 0.8,
            vz: rand(220, 560),
            life: rand(0.4, 0.8), s0: rand(10, 20), s1: rand(4, 10),
            color: pick([COL.cyan, COL.acidBright, COL.white]), drag: 0.2, grav: 0, alpha: 0.8,
          });
        }
        break;
      }

      case 'bossDown': {
        for (let i = 0; i < (quality === 'low' ? 80 : 200); i++) {
          const a = rand(0, 6.283), e = rand(-0.4, 1);
          spawn({
            x: x + rand(-120, 120), y: y + rand(-120, 120), z: z + rand(-80, 80),
            vx: Math.cos(a) * rand(80, 720), vy: Math.sin(a) * rand(80, 640) + e * 200,
            vz: rand(-600, 600), life: rand(0.6, 1.8),
            s0: rand(12, 34), s1: rand(40, 140),
            color: pick([COL.gold, COL.white, COL.cyan, COL.acidBright]), drag: 1.0, grav: -80, alpha: 1,
          });
        }
        emitRing({ x, y, z, radius: 900, life: 1.2, color: 0xffd76a, alpha: 1 });
        emitRing({ x, y, z, radius: 600, life: 0.9, color: 0xffffff, alpha: 0.8 });
        emitBall({ x, y, z, radius: 900, life: 1.0, color: 0xffd76a, alpha: 0.6 });
        emitBubbles(x, y, z, quality === 'low' ? 40 : 90, COL.gold, 160);
        break;
      }

      default:
        break;
    }
  }

  /* -------------------------------- 每帧更新 -------------------------------- */
  let time = 0;
  function update(dt) {
    time += dt;
    if (dt > 0.1) dt = 0.1;
    let anyAlive = false;
    for (let i = 0; i < MAXP; i++) {
      if (life[i] <= 0) {
        if (aAlpha[i] !== 0) { aAlpha[i] = 0; aSize[i] = 0; }
        continue;
      }
      life[i] -= dt;
      if (life[i] <= 0) {
        aAlpha[i] = 0; aSize[i] = 0;
        continue;
      }
      anyAlive = true;
      const i3 = i * 3;
      const f = Math.exp(-drag[i] * dt);
      vel[i3] *= f;
      vel[i3 + 1] = vel[i3 + 1] * f + grav[i] * dt;
      vel[i3 + 2] *= f;
      pos[i3] += vel[i3] * dt;
      pos[i3 + 1] += vel[i3 + 1] * dt;
      pos[i3 + 2] += vel[i3 + 2] * dt;
      // 太靠近镜头就淡出，否则会变成糊满屏的大色块
      let nearFade = 1;
      if (camera) {
        const dx = pos[i3] - camera.position.x;
        const dy = pos[i3 + 1] - camera.position.y;
        const dz = pos[i3 + 2] - camera.position.z;
        const d2 = dx * dx + dy * dy + dz * dz;
        const R2 = 340 * 340;
        if (d2 < R2) nearFade = d2 / R2;
      }
      const t = 1 - life[i] / maxLife[i];
      const fadeIn = t < 0.12 ? t / 0.12 : 1;
      aAlpha[i] = alpha0[i] * fadeIn * (1 - t) * (1 - t * 0.3) * nearFade;
      aSize[i] = lerp(sz0[i], sz1[i], t);
    }
    if (anyAlive || geo.attributes.position.needsUpdate !== false) {
      geo.attributes.position.needsUpdate = true;
      geo.attributes.aColor.needsUpdate = true;
      geo.attributes.aSize.needsUpdate = true;
      geo.attributes.aAlpha.needsUpdate = true;
    }

    // 污物块
    let chunkAlive = false;
    for (let i = 0; i < MAXC; i++) {
      if (cLife[i] <= 0) {
        if (i < MAXC) {
          dummy.position.set(0, -100000, 0);
          dummy.scale.setScalar(0.0001);
          dummy.rotation.set(0, 0, 0);
          dummy.updateMatrix();
          chunkMesh.setMatrixAt(i, dummy.matrix);
        }
        continue;
      }
      cLife[i] -= dt;
      if (cLife[i] <= 0) {
        dummy.position.set(0, -100000, 0);
        dummy.scale.setScalar(0.0001);
        dummy.updateMatrix();
        chunkMesh.setMatrixAt(i, dummy.matrix);
        continue;
      }
      chunkAlive = true;
      const i3 = i * 3;
      cVel[i3 + 1] -= cGrav[i] * dt;
      cVel[i3] *= Math.exp(-0.8 * dt);
      cVel[i3 + 2] *= Math.exp(-0.8 * dt);
      cPos[i3] += cVel[i3] * dt;
      cPos[i3 + 1] += cVel[i3 + 1] * dt;
      cPos[i3 + 2] += cVel[i3 + 2] * dt;
      let sc;
      if (cGrow[i]) {
        // 朝镜头飞的碎块：越飞越大（0.35x → 约 2.6x）；靠近近平面时被下面的 d2 衰减收掉
        sc = cSize[i] * (0.35 + (1 - cLife[i] / cMax[i]) * 2.25);
      } else {
        sc = cSize[i] * Math.min(1, (cLife[i] / cMax[i]) * 1.6);
      }
      dummy.position.set(cPos[i3], cPos[i3 + 1], cPos[i3 + 2]);
      dummy.rotation.set(
        cRot[i3] + cRotV[i3] * (cMax[i] - cLife[i]),
        cRot[i3 + 1] + cRotV[i3 + 1] * (cMax[i] - cLife[i]),
        cRot[i3 + 2] + cRotV[i3 + 2] * (cMax[i] - cLife[i]),
      );
      let sx = sc, sy = sc, sz = sc;
      if (cStretch[i] > 1.05) {
        const th = cThin[i];
        sx = sc * th; sy = sc * th; sz = sc * cStretch[i];
      }
      if (camera) {
        const dx = cPos[i3] - camera.position.x, dy = cPos[i3 + 1] - camera.position.y, dz = cPos[i3 + 2] - camera.position.z;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (cSplat[i]) {
          // 朝镜头粘块：到近平面时越变越扁、越铺越大，然后穿过去消失
          const f = clamp(d2 / (300 * 300), 0.05, 1);
          const grow = 1 + (1 - f) * 3.4;
          sx = sc * grow;
          sy = sc * grow * 0.85;
          sz = sc * 0.14;
        } else if (cUndig[i] && d2 < 900 * 900) {
          // 未消化残渣：靠近镜头时沿速度方向拉长
          const f = clamp(d2 / (150 * 150), 0.08, 1);
          sz *= 1 + (1 - f) * 2.6;
          sx *= 1 + (1 - f) * 0.25;
          sy *= 1 + (1 - f) * 0.25;
        } else if (d2 < 220 * 220) {
          const k2 = Math.max(0, d2 / (220 * 220));
          sx *= k2; sy *= k2; sz *= k2;
        }
      }
      dummy.scale.set(Math.max(0.001, sx), Math.max(0.001, sy), Math.max(0.001, sz));
      dummy.updateMatrix();
      chunkMesh.setMatrixAt(i, dummy.matrix);
    }
    if (chunkAlive) chunkMesh.instanceMatrix.needsUpdate = true;
    if (colorDirty && chunkMesh.instanceColor) {
      chunkMesh.instanceColor.needsUpdate = true;
      colorDirty = false;
    }

    // 未消化残渣（不规则大块）：重力大、近镜头拉长
    let resAlive = false;
    for (let i = 0; i < RES_CAP; i++) {
      if (rLife[i] <= 0) {
        dummy.position.set(0, -100000, 0);
        dummy.scale.setScalar(0.0001);
        dummy.updateMatrix();
        resMesh.setMatrixAt(i, dummy.matrix);
        continue;
      }
      rLife[i] -= dt;
      if (rLife[i] <= 0) {
        dummy.position.set(0, -100000, 0);
        dummy.scale.setScalar(0.0001);
        dummy.updateMatrix();
        resMesh.setMatrixAt(i, dummy.matrix);
        continue;
      }
      resAlive = true;
      const i3 = i * 3;
      rVel[i3 + 1] -= 1500 * dt;
      rVel[i3] *= Math.exp(-0.5 * dt);
      rVel[i3 + 2] *= Math.exp(-0.5 * dt);
      rPos[i3] += rVel[i3] * dt;
      rPos[i3 + 1] += rVel[i3 + 1] * dt;
      rPos[i3 + 2] += rVel[i3 + 2] * dt;
      let s0 = rSize[i] * Math.min(1, (rLife[i] / rMax[i]) * 1.8);
      let sz = s0 * rStretch[i];
      if (camera) {
        const dx = rPos[i3] - camera.position.x, dy = rPos[i3 + 1] - camera.position.y, dz = rPos[i3 + 2] - camera.position.z;
        const d2 = dx * dx + dy * dy + dz * dz;
        const f = clamp(d2 / (160 * 160), 0.12, 1);
        if (d2 < 900 * 900) sz *= 1 + (1 - f) * 2.2;
        if (d2 < 120 * 120) s0 *= Math.max(0, d2 / (120 * 120));
      }
      dummy.position.set(rPos[i3], rPos[i3 + 1], rPos[i3 + 2]);
      dummy.rotation.set(
        rRot[i3] + rRotV[i3] * (rMax[i] - rLife[i]),
        rRot[i3 + 1] + rRotV[i3 + 1] * (rMax[i] - rLife[i]),
        rRot[i3 + 2] + rRotV[i3 + 2] * (rMax[i] - rLife[i]),
      );
      dummy.scale.set(Math.max(0.001, s0), Math.max(0.001, s0 * 0.82), Math.max(0.001, sz));
      dummy.updateMatrix();
      resMesh.setMatrixAt(i, dummy.matrix);
    }
    if (resAlive) resMesh.instanceMatrix.needsUpdate = true;
    if (resColorDirty && resMesh.instanceColor) {
      resMesh.instanceColor.needsUpdate = true;
      resColorDirty = false;
    }

    // 冲击波环
    for (let i = 0; i < RINGS; i++) {
      const r = rings[i];
      if (r.life <= 0) { if (r.mesh.visible) r.mesh.visible = false; continue; }
      r.life -= dt;
      if (r.life <= 0) { r.mesh.visible = false; continue; }
      const t = 1 - r.life / r.max;
      const e = 1 - Math.pow(1 - t, 2.4);
      r.mesh.scale.setScalar(r.radius * (0.12 + e * 1.05) * r.thin);
      r.mesh.material.opacity = (1 - t) * (1 - t) * 0.95;
      if (camera) r.mesh.quaternion.copy(camera.quaternion);
    }

    // 冲击球
    for (let i = 0; i < balls.length; i++) {
      const b = balls[i];
      if (b.life <= 0) { if (b.mesh.visible) b.mesh.visible = false; continue; }
      b.life -= dt;
      if (b.life <= 0) { b.mesh.visible = false; continue; }
      const t = 1 - b.life / b.max;
      b.mesh.scale.setScalar(b.radius * (0.05 + (1 - Math.pow(1 - t, 2)) * 0.9));
      b.mesh.material.opacity = (1 - t) * 0.7;
      b.mesh.rotation.y += dt * 1.4;
      b.mesh.rotation.x += dt * 0.9;
    }
  }

  function reset() {
    for (let i = 0; i < MAXP; i++) { life[i] = 0; aAlpha[i] = 0; aSize[i] = 0; }
    for (let i = 0; i < MAXC; i++) { cLife[i] = 0; }
    for (const r of rings) { r.life = 0; r.mesh.visible = false; }
    for (const b of balls) { b.life = 0; b.mesh.visible = false; }
    for (let i = 0; i < RES_CAP; i++) rLife[i] = 0;
    geo.attributes.position.needsUpdate = true;
    geo.attributes.aAlpha.needsUpdate = true;
    geo.attributes.aSize.needsUpdate = true;
  }

  function setQuality(q) {
    const nq = q === 'low' ? 'low' : 'high';
    if (nq === quality) return;
    quality = nq;
    poolSize = POOL[quality];
    chunkCap = CHUNKS[quality];
    if (poolSize < head) head = 0;
    if (chunkCap < cHead) cHead = 0;
    reset();
  }

  return {
    emit,
    update,
    reset,
    setQuality,
    get quality() { return quality; },
    get particleCount() { return poolSize; },
    get chunkCount() { return chunkCap; },
    /** 调试：当前存活粒子数 */
    alive() {
      let n = 0;
      for (let i = 0; i < poolSize; i++) if (life[i] > 0) n++;
      return n;
    },
  };
}
