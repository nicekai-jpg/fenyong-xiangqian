// ============================================================================
// splat.js —— 屏幕脏污层：屎喷到「镜头/屏幕」上的 2D 覆盖效果
// 叠在 WebGL 画布之上、UI 之下；由 main 每帧 update，吃到 spray/hurt/bossHit
// 事件时调用 splat.event(ev, game)。
// ============================================================================
const W = 1600;
const H = 900;
const MAX_SPLATS = 20;
const COLORS = ['#2f2a10', '#3a3412', '#241c08', '#46380f', '#2c3a10', '#1e2a08', '#4a3a10', '#33400e', '#3b2c0a'];

export function createSplat(canvas) {
  const ctx = canvas.getContext('2d');
  canvas.width = W;
  canvas.height = H;
  let splats = [];
  let time = 0;
  let dirty = false;
  let sprayHeat = 0;
  let lowQuality = false;
  let flash = 0;
  let flashHue = 60;
  let flashColor = null;
  let flashCount = 0;
  const films = [];            // 整屏脏膜（怼脸时糊住视线）
  let swipe = null;            // 观众抬手抹一把（界线两侧的屎被抹开）
  const streamHits = [];

  function rnd(a = 0, b = 1) { return a + Math.random() * (b - a); }
  function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }
  function hexToRgb(hex) {
    const h = String(hex).replace('#', '');
    const n = parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  function mixColor(a, b, t) {
    const A = hexToRgb(a), B = hexToRgb(b);
    const c = A.map((v, i) => Math.round(v + (B[i] - v) * t));
    return `rgb(${c[0]},${c[1]},${c[2]})`;
  }

  function spawn(x, y, scale, color) {
    const blobs = [];
    const n = 5 + ((Math.random() * 4) | 0);
    const base = (20 + Math.random() * 26) * scale;
    for (let i = 0; i < n; i++) {
      const a = rnd(0, Math.PI * 2);
      const d = rnd(0, base * 0.55);
      blobs.push({
        dx: Math.cos(a) * d,
        dy: Math.sin(a) * d * 0.8,
        r: base * rnd(0.32, 0.72),
      });
    }
    const drips = [];
    const dn = 2 + ((Math.random() * 3) | 0);
    for (let i = 0; i < dn; i++) {
      drips.push({
        dx: rnd(-base * 0.6, base * 0.6),
        len: base * rnd(0.8, 3.2),
        w: base * rnd(0.09, 0.26),
        vy: rnd(14, 46),
        y: 0,
      });
    }
    // 粘液拉丝：从污渍下沿垂下来的细丝（比液滴更慢、更细，末端挂一坨）
    const strands = [];
    const sn = 2 + ((Math.random() * 3) | 0);
    for (let i = 0; i < sn; i++) {
      strands.push({
        dx: rnd(-base * 0.55, base * 0.55),
        len: base * rnd(1.0, 3.4),
        w: base * rnd(0.035, 0.09),
        sway: rnd(-26, 26),
        phase: rnd(0, Math.PI * 2),
        grow: rnd(14, 42),
        t: 0,
        blob: base * rnd(0.06, 0.13),
      });
    }
    // 颗粒渣：嵌在污渍里的细小颗粒（脏感）
    const grains = [];
    for (let i = 0; i < 16; i++) {
      const b = blobs[(Math.random() * blobs.length) | 0];
      grains.push({
        dx: b.dx + rnd(-b.r * 0.8, b.r * 0.8),
        dy: b.dy + rnd(-b.r * 0.8, b.r * 0.8),
        r: Math.max(0.8, base * rnd(0.02, 0.055)),
        dark: Math.random() < 0.62,
      });
    }
    splats.push({
      x, y, base, color: color || COLORS[(Math.random() * COLORS.length) | 0],
      hue: Math.random() * 360,
      blobs, drips, strands, grains,
      vy: (2 + Math.random() * 16) * scale, // 粘住后缓慢下滑
      slide: 0,
      sway: rnd(-6, 6),
      life: 0, maxLife: rnd(6.5, 10), alpha: 0.9,
    });
    if (splats.length > MAX_SPLATS) splats.splice(0, splats.length - MAX_SPLATS);
    dirty = true;
  }

  function project(game, x, y, z) {
    if (typeof game?.project === 'function') {
      const p = game.project(x, y, z ?? 0);
      if (p && p.visible !== false) return [p.x, p.y];
    }
    return [W / 2, H * 0.55];
  }

  /** 把 sim 事件变成屏幕污渍 */
  /** 射向镜头的一坨：从 (x,y) 出发一条喷流落到屏幕上炸开（标题页演出用） */
  function stream(fromX, fromY, toX, toY, power = 1) {
    streamHits.push({ fromX, fromY, toX, toY, t: 0, power });
    dirty = true;
  }

  /** 糊观众一脸：全屏泼，连屎带渣带蛆（power 0..1） */
  /**
   * 糊观众一脸
   * @param power 0.2~1.4
   * @param strike {x,y,from}：砸点（0~1 归一化）与来路；不给就砸画面中间
   *   每发的砸点不同 → 主要那几坨大屎的位置不同，观众"中招方式"也就不同
   */
  function faceFull(power = 1, strike = null) {
    const p = Math.max(0.2, Math.min(1.4, power));
    const cx = (strike?.x ?? 0.5) * W;
    const cy = (strike?.y ?? 0.45) * H;
    const from = strike?.from || 'front';
    // 1) 砸点上最狠的一大坨 + 脚边一坨（观众第一眼看到的就是它）
    spawn(cx + rnd(-60, 60), cy + rnd(-50, 50), 7.5 + p * 5);
    spawn(cx + rnd(-260, 260), cy + rnd(120, 260), 4.5 + p * 3);
    // 2) 冲向砸点的放射状溅射：从来路那一侧最密（像真的被泼到了）
    const bias = from === 'left' ? -1 : from === 'right' ? 1 : 0;
    for (let i = 0; i < 8; i++) {
      const a = Math.random() * Math.PI * 2;
      const d = rnd(120, 520);
      const x = cx + Math.cos(a) * d + bias * rnd(60, 260);
      const y = cy + Math.sin(a) * d * 0.8;
      spawn(clampW(x), clampH(y), rnd(1.6, 4.2) * (0.7 + p * 0.5));
    }
    // 3) 一圈大块（远近交错，避免整屏均匀得像贴纸）
    for (let i = 0; i < 6; i++) spawn(rnd(0.08, 0.92) * W, rnd(0.1, 0.9) * H, rnd(3.4, 6.2) * (0.7 + p * 0.5));
    // 4) 四条边各糊一条厚的（被怼脸之后整块贴在镜头上）
    for (let i = 0; i < 10; i++) {
      const side = i % 4;
      const x = side === 0 ? rnd(0, 0.1) * W : side === 1 ? rnd(0.9, 1) * W : rnd(0, 1) * W;
      const y = side === 2 ? rnd(0, 0.08) * H : side === 3 ? rnd(0.92, 1) * H : rnd(0, 1) * H;
      spawn(x, y, rnd(4.2, 6.6));
    }
    // 5) 从上往下淌的几条粗流
    for (let i = 0; i < 5; i++) spawn(rnd(0.12, 0.88) * W, rnd(-70, 30), rnd(3.4, 5.2));
    // 6) 散落的小溅点
    for (let i = 0; i < 12; i++) spawn(rnd(0.03, 0.97) * W, rnd(0.03, 0.97) * H, rnd(0.8, 1.8));
    // 7) 整屏一层"被糊住"的脏膜：怼脸那下不是闪光，是视线被挡住了（2.2 秒化开）
    films.length = 0;
    films.push({ t: 0, life: 2.2, a: 0.62 * Math.min(1, p + 0.2), seed: Math.random() * 997, cx: cx / W, cy: cy / H });
    flash = 1; flashCount++;
    flashColor = 'rgba(96,72,20,';
    dirty = true;
  }
  const clampW = (v) => (v < 0 ? 0 : v > W ? W : v);
  const clampH = (v) => (v < 0 ? 0 : v > H ? H : v);

  function event(ev, game) {
    if (!ev || !game) return;
    switch (ev.type) {
      case 'spray': {
        if (lowQuality && Math.random() > 0.5) return;
        var tint = (game?.player?.poopT > 0.2 && game.player.poopTint) ? game.player.poopTint : null;
        // 越接近镜头/越快越容易糊屏
        if (Math.random() > 0.065 + sprayHeat * 0.03) return;
        const [sx, sy] = project(game, ev.x, ev.y, ev.z);
        // 往画面边缘偏一点，像溅到镜头上；别糊住画面中心的主角
        let ox = sx + rnd(-260, 260), oy = sy + rnd(-180, 240);
        if (Math.abs(ox - 800) < 260 && Math.abs(oy - 450) < 150) ox += ox > 800 ? 320 : -320;
        spawn(ox, oy, rnd(0.6, 1.3), tint ? mixColor(COLORS[(Math.random() * COLORS.length) | 0], tint, 0.55) : null);
        break;
      }
      case 'sprayStart': {
        sprayHeat = Math.min(1.8, sprayHeat + 0.4);
        flash = 1;
        flashCount++;
        flashHue = Math.random() * 360;
        flashColor = null;
        const [sx, sy] = project(game, ev.x, ev.y, ev.z);
        // 起喷：一圈大污渍 + 边缘溅点，冲击感更猛
        var t0 = (game?.player?.poopT > 0.2 && game.player.poopTint) ? game.player.poopTint : null;
        spawn(sx + rnd(-160, 160), sy + rnd(-80, 160), rnd(1.3, 2.1), t0);
        spawn(sx + rnd(-420, 420), sy + rnd(-180, 300), rnd(0.8, 1.4), t0 ? mixColor(COLORS[0], t0, 0.4) : null);
        spawn(sx + rnd(-420, 420), sy + rnd(-180, 300), rnd(0.8, 1.4));
        spawn(sx + rnd(-500, 500), sy + rnd(-240, 360), rnd(0.6, 1.1));
        spawn(rnd(120, 1480), rnd(100, 800), rnd(0.9, 1.6));
        break;
      }
      case 'hurt':
      case 'death': {
        flash = 0.8; flashCount++; flashHue = 0; flashColor = 'rgba(170,30,20,';
        spawn(rnd(200, 1400), rnd(180, 800), rnd(0.9, 1.6), '#7c1f1a');
        break;
      }
      case 'bossHit': {
        flash = 0.9; flashCount++; flashHue = 40; flashColor = null;
        spawn(rnd(300, 1300), rnd(220, 780), rnd(1.1, 2.0));
        break;
      }
      case 'bossDown': {
        flash = 1; flashCount++;
        // 整屏糊满：Boss 炸开，镜头被屎盖住
        for (let i = 0; i < 22; i++) spawn(rnd(60, 1540), rnd(80, 860), rnd(1.0, 2.6));
        for (let i = 0; i < 10; i++) spawn(rnd(120, 1480), rnd(120, 820), rnd(1.8, 3.2));
        break;
      }
      default:
        break;
    }
  }

  function update(game, dt) {
    if (streamHits.length) {
      for (const h of streamHits) h.t += dt;
      while (streamHits.length && streamHits[0].t > 0.34) streamHits.shift();
      dirty = true;
    }
    time += dt;
    if (films.length) {
      for (const f of films) f.t += dt;
      while (films.length && films[0].t > films[0].life) films.shift();
      dirty = true;
    }
    if (swipe) {
      swipe.t += dt;
      if (swipe.t > swipe.life) swipe = null;
      dirty = true;
    }
    sprayHeat = Math.max(0, sprayHeat - dt * 0.6);
    if (flash > 0) { flash = Math.max(0, flash - dt * 8); dirty = true; }
    const player = game?.player;
    const spraying = !!player?.spraying;

    if (splats.length === 0 && !spraying && !streamHits.length && !films.length && !swipe) {
      if (dirty) { ctx.clearRect(0, 0, W, H); dirty = false; }
      return;
    }
    // 这一帧要重画了：先清屏（清完立刻把 dirty 复位——它只表示「canvas 内容已过期」，
    // 不是「这一帧要不要画」。污渍会下滑/变干/拉丝，所以每帧都重画一遍。）
    dirty = false;
    ctx.clearRect(0, 0, W, H);
    // 先铺脏膜（在屎块下面）：整屏泛黄褐 + 一抹抹擦不干净的手印
    for (const f of films) drawFilm(ctx, f);
    if (swipe) drawSwipe(ctx, swipe);
    if (flash > 0) drawFlash(ctx, flash, flashHue, flashColor);
    if (streamHits.length) drawStream(ctx);
    if (!lowQuality) drawLensDirt(ctx, spraying, player, dt);

    for (let i = splats.length - 1; i >= 0; i--) {
      const s = splats[i];
      s.life += dt;
      const k = s.life / s.maxLife;
      if (k >= 1) { splats.splice(i, 1); continue; }
      const alpha = (k < 0.78 ? 1 : 1 - (k - 0.78) / 0.22) * s.alpha;
      // 粘住后慢慢往下滑，拖出一条长痕；滑出屏幕就清掉
      const dryK = clamp01((k - 0.32) / 0.3);
      s.dry = dryK;
      s.y += s.vy * dt * (1 - dryK * 0.94);
      s.slide += s.vy * dt * (1 - dryK * 0.94);
      s.x += Math.sin(time * 0.9 + s.hue) * s.sway * dt;
      if (s.y > H + 260) { splats.splice(i, 1); continue; }
      drawSplat(ctx, s, alpha, dt);
      for (const d of s.drips) {
        d.y += d.vy * dt;
        d.len += d.vy * dt * 0.35;
      }
      for (const st of s.strands) {
        st.t += dt;
        st.len += st.grow * dt * 0.6;
      }
    }
    dirty = false;
  }


  function blobPath(c, s) {
    c.beginPath();
    for (const b of s.blobs) {
      c.moveTo(s.x + b.dx + b.r, s.y + b.dy);
      c.ellipse(s.x + b.dx, s.y + b.dy, b.r, b.r * 0.88, (b.dx - b.dy) * 0.01, 0, Math.PI * 2);
    }
  }

  function drawSplat(c, s, alpha, dt) {
    c.save();
    const dryK = s.dry || 0;
    const bodyColor = dryK > 0.01 ? mixColor(s.color, '#1a1408', dryK * 0.6) : s.color;
    // 0) 下滑拖痕：粘在屏幕上被重力拖着走，留下一条越来越淡的长痕
    if (s.slide > 4) {
      const top = s.y - s.slide;
      const w = s.base * 0.92;
      const g = c.createLinearGradient(0, top, 0, s.y);
      g.addColorStop(0, 'rgba(20,14,4,0)');
      g.addColorStop(0.35, `rgba(26,18,6,${(0.32 * alpha).toFixed(3)})`);
      g.addColorStop(0.75, `rgba(40,28,10,${(0.5 * alpha).toFixed(3)})`);
      g.addColorStop(1, s.color);
      c.globalAlpha = alpha * 0.85;
      c.fillStyle = g;
      c.fillRect(s.x - w / 2, top, w, s.slide);
      // 拖痕边缘的碎渣
      c.globalAlpha = alpha * 0.5;
      c.fillStyle = '#141004';
      for (let i = 0; i < 6; i++) {
        const yy = top + (i / 6) * s.slide + ((Math.sin(i * 7.1 + s.hue) + 1) * 0.5) * 8;
        const xx = s.x + Math.sin(i * 3.3 + s.hue) * w * 0.32;
        c.beginPath();
        c.arc(xx, yy, Math.max(0.8, s.base * 0.018), 0, Math.PI * 2);
        c.fill();
      }
    }
    // 0) 粘液拉丝：从污渍下沿垂下来，轻轻摆动，末端挂一坨
    c.globalAlpha = alpha * 0.92;
    c.fillStyle = s.color;
    for (const st of s.strands) {
      const x0 = s.x + st.dx;
      const y0 = s.y + s.base * 0.18;
      const sway = Math.sin(time * 1.3 + st.phase) * st.sway;
      const steps = 12;
      for (let i = 0; i <= steps; i++) {
        const k = i / steps;
        const x = x0 + sway * k * k;
        const y = y0 + st.len * k;
        const rr = Math.max(0.7, st.w * (1 - k * 0.72));
        c.beginPath();
        c.arc(x, y, rr, 0, Math.PI * 2);
        c.fill();
      }
      // 末端粘坨
      c.beginPath();
      c.ellipse(x0 + sway, y0 + st.len, st.blob, st.blob * 1.35, 0, 0, Math.PI * 2);
      c.fill();
    }
    c.globalAlpha = alpha;
    // 1) 外圈阴影/边缘（叠一层略大的深色，看起来是糊上去的，不是画的圆）
    c.fillStyle = `rgba(20,14,4,${(0.55 + dryK * 0.2).toFixed(2)})`;
    for (const b of s.blobs) {
      c.beginPath();
      c.ellipse(s.x + b.dx, s.y + b.dy + b.r * 0.08, b.r * 1.14, b.r * 1.02, (b.dx + b.dy) * 0.01, 0, Math.PI * 2);
      c.fill();
    }
    // 1.5) 湿哒哒的边缘：先铺一圈偏亮的湿光（让污渍在暗背景上也看得清）
    c.globalAlpha = alpha * 0.5 * (1 - dryK);
    c.fillStyle = 'rgba(150,132,64,0.55)';
    blobPath(c, s);
    c.strokeStyle = 'rgba(150,132,64,0.55)';
    c.lineWidth = Math.max(2, s.base * 0.035);
    c.stroke();
    // 2) 主体（所有圆一次填充，避免出现“咖啡杯圈”）
    c.globalAlpha = alpha;
    c.fillStyle = bodyColor;
    blobPath(c, s);
    c.fill();
    // 2.1) 彩虹油膜：又脏又绚烂的关键
    c.save();
    blobPath(c, s);
    c.clip();
    c.globalCompositeOperation = 'screen';
    c.globalAlpha = alpha * 0.09 * (1 - dryK);
    const sheen = c.createLinearGradient(s.x - s.base, s.y - s.base, s.x + s.base, s.y + s.base);
    const hue = s.hue + time * 24;
    sheen.addColorStop(0, `hsla(${(hue) % 360}, 100%, 60%, .8)`);
    sheen.addColorStop(0.35, `hsla(${(hue + 80) % 360}, 100%, 62%, .55)`);
    sheen.addColorStop(0.7, `hsla(${(hue + 170) % 360}, 100%, 64%, .5)`);
    sheen.addColorStop(1, `hsla(${(hue + 260) % 360}, 100%, 60%, .7)`);
    c.fillStyle = sheen;
    c.fillRect(s.x - s.base * 1.6, s.y - s.base * 1.6, s.base * 3.2, s.base * 3.2);
    c.restore();
    // 2.2) 彩色 glitter 颗粒
    c.globalCompositeOperation = 'lighter';
    for (let g = 0; g < 2; g++) {
      const b = s.blobs[(Math.random() * s.blobs.length) | 0];
      const a = Math.random() * Math.PI * 2;
      const d = b.r * (0.2 + Math.random() * 1.2);
      c.globalAlpha = alpha * (0.35 + Math.random() * 0.4);
      c.fillStyle = `hsl(${(s.hue + g * 64 + time * 40) % 360}, 100%, 68%)`;
      c.beginPath();
      c.arc(s.x + b.dx + Math.cos(a) * d, s.y + b.dy + Math.sin(a) * d, Math.max(1, b.r * 0.06), 0, Math.PI * 2);
      c.fill();
    }
    c.globalCompositeOperation = 'source-over';
    // 2.5) 颗粒渣（嵌在屎里的小颗粒）
    for (const g of s.grains) {
      c.globalAlpha = alpha * (g.dark ? 0.75 : 0.4);
      c.fillStyle = g.dark ? '#140e04' : 'rgba(190,170,90,0.9)';
      c.beginPath();
      c.arc(s.x + g.dx, s.y + g.dy, g.r, 0, Math.PI * 2);
      c.fill();
    }
    // 3) 零星小溅点
    c.globalAlpha = alpha * 0.85;
    for (const b of s.blobs) {
      if (Math.random() > 0.5) continue;
      for (let k = 0; k < 2; k++) {
        const a = Math.random() * Math.PI * 2;
        const d = b.r * (1.25 + Math.random() * 1.4);
        const rr = b.r * (0.1 + Math.random() * 0.14);
        c.beginPath();
        c.arc(s.x + b.dx + Math.cos(a) * d, s.y + b.dy + Math.sin(a) * d, rr, 0, Math.PI * 2);
        c.fill();
      }
    }
    // 4) 高光（一小条反光，像湿润的）
    c.globalAlpha = alpha * 0.3 * (1 - dryK * 0.7);
    c.fillStyle = '#f0e2b0';
    c.beginPath();
    c.ellipse(s.x - s.base * 0.24, s.y - s.base * 0.26, s.base * 0.26, s.base * 0.11, -0.5, 0, Math.PI * 2);
    c.fill();

    // 4.5) 干裂纹
    if (dryK > 0.25) {
      c.globalAlpha = alpha * dryK * 0.65;
      c.strokeStyle = '#120d04';
      c.lineWidth = Math.max(1, s.base * 0.035);
      const cracks = 4 + ((s.hue / 90) | 0) % 4;
      for (let i = 0; i < cracks; i++) {
        const b = s.blobs[(i + 1) % s.blobs.length];
        const a0 = (i * 1.7 + s.hue) % (Math.PI * 2);
        const x0 = s.x + b.dx * 0.3, y0 = s.y + b.dy * 0.3;
        c.beginPath();
        c.moveTo(x0, y0);
        let cx = x0, cy = y0;
        for (let kk = 1; kk <= 4; kk++) {
          const a = a0 + Math.sin(kk * 2.3 + i) * 0.5;
          cx += Math.cos(a) * b.r * 0.34;
          cy += Math.sin(a) * b.r * 0.34;
          c.lineTo(cx, cy);
        }
        c.stroke();
      }
    }

    // 5) 往下淌的屎痕
    c.globalAlpha = alpha;
    for (const d of s.drips) {
      const top = s.y + s.base * 0.26 + d.y;
      const len = d.len;
      const grad = c.createLinearGradient(0, top, 0, top + len);
      grad.addColorStop(0, s.color);
      grad.addColorStop(0.75, 'rgba(70,48,14,0.75)');
      grad.addColorStop(1, 'rgba(40,26,8,0)');
      c.fillStyle = grad;
      c.beginPath();
      c.roundRect
        ? c.roundRect(s.x + d.dx - d.w / 2, top, d.w, len, d.w / 2)
        : c.rect(s.x + d.dx - d.w / 2, top, d.w, len);
      c.fill();
      c.beginPath();
      c.arc(s.x + d.dx, top + len, d.w * 0.7, 0, Math.PI * 2);
      c.fill();
    }
    c.restore();
  }

  /** 整屏冲击闪：爆发瞬间刷一下（彩色/受伤红），往往只要 100~150ms */
  /** 整屏脏膜：黄褐色一片 + 几道抹痕，随时间化开 */
  function drawFilm(c, f) {
    const k = clamp01(f.t / f.life);
    const a = f.a * Math.pow(1 - k, 1.6);
    if (a <= 0.002) return;
    c.save();
    const fx = (f.cx ?? 0.5) * W, fy = (f.cy ?? 0.5) * H;
    const g = c.createRadialGradient(fx, fy, H * 0.05, fx, fy, H * 0.95);
    g.addColorStop(0, `rgba(52,42,14,${(a * 0.55).toFixed(3)})`);
    g.addColorStop(0.55, `rgba(38,30,10,${(a * 0.8).toFixed(3)})`);
    g.addColorStop(1, `rgba(14,10,4,${(a * 1.0).toFixed(3)})`);
    c.globalCompositeOperation = 'source-over';
    c.fillStyle = g;
    c.fillRect(0, 0, W, H);
    // 抹痕：几道斜向的半透明脏条（像被人用手背抹了一把）
    c.globalAlpha = a * 0.5;
    c.strokeStyle = 'rgba(30,24,8,0.9)';
    c.lineCap = 'round';
    for (let i = 0; i < 5; i++) {
      const y0 = H * (0.12 + i * 0.19) + Math.sin(f.seed + i) * 40;
      c.lineWidth = 30 + i * 8;
      c.beginPath();
      c.moveTo(-40, y0);
      c.bezierCurveTo(W * 0.3, y0 + 60 * Math.sin(f.seed + i), W * 0.7, y0 - 50, W + 40, y0 + 30);
      c.stroke();
    }
    c.globalAlpha = 1;
    c.restore();
  }

  /** 观众抬手抹一把：一条湿亮的"擦过"痕，从现在往下抹到屏幕底边 */
  function wipe(x0, y0, x1 = x0 + 60, y1 = y0 + 420) {
    swipe = { x0, y0, x1, y1, t: 0, life: 0.9, seed: Math.random() * 99 };
    dirty = true;
  }

  function drawSwipe(c, sw) {
    const k = clamp01(sw.t / sw.life);
    const a = (1 - k) * 0.9;
    if (a <= 0.01) return;
    c.save();
    c.globalCompositeOperation = 'source-over';
    // 擦过的地方"擦掉"一点：用稍浅的湿光覆盖（不是真擦干净，是把屎抹开了）
    c.globalAlpha = a * 0.55;
    const g = c.createLinearGradient(sw.x0, sw.y0, sw.x1, sw.y1);
    g.addColorStop(0, 'rgba(190,176,120,0.25)');
    g.addColorStop(0.4, 'rgba(150,136,80,0.5)');
    g.addColorStop(1, 'rgba(60,50,20,0.15)');
    c.strokeStyle = g;
    c.lineCap = 'round';
    c.lineWidth = 70;
    c.beginPath();
    c.moveTo(sw.x0, sw.y0);
    c.bezierCurveTo(sw.x0 + 40, sw.y0 + (sw.y1 - sw.y0) * 0.4, sw.x1 - 30, sw.y0 + (sw.y1 - sw.y0) * 0.7, sw.x1, sw.y1);
    c.stroke();
    // 抹开的碎渣沿痕分布
    c.fillStyle = 'rgba(40,32,12,0.75)';
    for (let i = 0; i < 18; i++) {
      const q = (i / 18) * (0.4 + k * 0.6);
      const x = sw.x0 + (sw.x1 - sw.x0) * q + Math.sin(i * 3 + sw.seed) * 40;
      const y = sw.y0 + (sw.y1 - sw.y0) * q;
      c.globalAlpha = a * 0.6;
      c.beginPath();
      c.arc(x, y, 3 + (i % 4) * 3, 0, Math.PI * 2);
      c.fill();
    }
    c.globalAlpha = 1;
    c.restore();
  }

  /** 冲向镜头的一股屎（0.34 秒，越过屏幕后消失；糊脸那一下由 faceFull 接管） */
  function drawStream(c) {
    c.save();
    for (const h of streamHits) {
      const k = clamp01(h.t / 0.34);
      const u = k * k;
      const x = h.fromX + (h.toX - h.fromX) * u;
      const y = h.fromY + (h.toY - h.fromY) * u;
      const w = (18 + 60 * k) * h.power;
      const a = 1 - k * 0.55;
      // 主体
      c.globalAlpha = a * 0.9;
      c.strokeStyle = '#2e2410';
      c.lineWidth = w;
      c.lineCap = 'round';
      c.beginPath();
      c.moveTo(h.fromX, h.fromY);
      const mx = (h.fromX + x) / 2 + Math.sin(time * 30 + h.power) * 30;
      const my = (h.fromY + y) / 2 + Math.cos(time * 24) * 30;
      c.quadraticCurveTo(mx, my, x, y);
      c.stroke();
      // 亮边 + 渣
      c.globalAlpha = a * 0.5;
      c.strokeStyle = '#5a4a18';
      c.lineWidth = Math.max(2, w * 0.22);
      c.stroke();
      c.fillStyle = '#1c1608';
      for (let i = 0; i < 5; i++) {
        const q = (k * (1 + i * 0.2)) % 1;
        const bx = h.fromX + (h.toX - h.fromX) * q + Math.sin(i * 2.1 + time * 12) * 60;
        const by = h.fromY + (h.toY - h.fromY) * q + Math.cos(i * 1.7 + time * 9) * 60;
        c.beginPath();
        c.arc(bx, by, 5 + i * 3, 0, Math.PI * 2);
        c.fill();
      }
    }
    c.globalAlpha = 1;
    c.restore();
  }

  function drawFlash(c, k, hue, override) {
    c.save();
    const cx = W / 2, cy = H / 2;
    const g = c.createRadialGradient(cx, cy, 0, cx, cy, H * 0.95);
    const base = override || `hsla(${hue}, 100%, 62%, `;
    g.addColorStop(0, 'rgba(255,255,255,' + (0.55 * k).toFixed(3) + ')');
    g.addColorStop(0.25, base + (0.38 * k).toFixed(3) + ')');
    g.addColorStop(0.7, base + (0.16 * k).toFixed(3) + ')');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    c.globalCompositeOperation = 'screen';
    c.fillStyle = g;
    c.fillRect(0, 0, W, H);
    // 爆心白点
    c.globalAlpha = Math.min(1, k * 1.1);
    c.fillStyle = 'rgba(255,255,255,' + (0.5 * k).toFixed(3) + ')';
    c.beginPath();
    c.arc(cx, cy, 90 + (1 - k) * 160, 0, Math.PI * 2);
    c.fill();
    c.globalCompositeOperation = 'source-over';
    c.globalAlpha = 1;
    c.restore();
  }

  /** 镜头脏污 + 喷射时从边缘涌出的速度线（增强“糊到屏幕上”的感觉） */
  function drawLensDirt(c, spraying, player, dt) {
    if (!spraying) return;
    c.save();
    const hueA = (time * 90) % 360;
    // 边缘一圈彩色油膜 + 脏污
    c.globalAlpha = 0.12 + Math.sin(time * 18) * 0.03;
    const g = c.createRadialGradient(W / 2, H / 2, H * 0.3, W / 2, H / 2, H * 0.8);
    g.addColorStop(0, 'rgba(0,0,0,0)');
    g.addColorStop(0.7, 'rgba(120,96,40,0.5)');
    g.addColorStop(1, `hsla(${hueA}, 100%, 60%, 0.55)`);
    c.fillStyle = g;
    c.fillRect(0, 0, W, H);
    // 彩色速度线
    c.globalCompositeOperation = 'lighter';
    c.globalAlpha = 0.3;
    c.strokeStyle = `hsla(${(hueA + 120) % 360}, 100%, 68%, 0.8)`;
    c.lineWidth = 2;
    const cx = W / 2, cy = H / 2;
    for (let i = 0; i < 18; i++) {
      const a = (i / 18) * Math.PI * 2 + time * 0.4;
      const r0 = H * (0.36 + (i % 3) * 0.06);
      const r1 = H * (0.62 + (i % 4) * 0.05);
      c.beginPath();
      c.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0);
      c.lineTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1);
      c.stroke();
    }
    // 边缘彩色反光斑
    c.globalAlpha = 0.16;
    for (let i = 0; i < 5; i++) {
      const a = i * 1.7 + time * 1.2;
      const rr = H * (0.42 + (i % 2) * 0.08);
      const x = W / 2 + Math.cos(a) * rr * 1.6;
      const y = H / 2 + Math.sin(a) * rr;
      c.fillStyle = `hsla(${(hueA + i * 70) % 360}, 100%, 62%, 0.7)`;
      c.beginPath();
      c.arc(x, y, 6 + (i % 3) * 3, 0, Math.PI * 2);
      c.fill();
    }
    c.globalCompositeOperation = 'source-over';
    c.restore();
  }

  return {
    event,
    faceFull,
    stream,
    wipe,
    get streaming() { return streamHits.length; },
    update,
    reset() { splats = []; films.length = 0; swipe = null; sprayHeat = 0; flash = 0; streamHits.length = 0; ctx.clearRect(0, 0, W, H); dirty = false; },
    clear() { this.reset(); },
    setQuality(q) { lowQuality = q === 'low'; },
    get count() { return splats.length; },
    get items() { return splats; },
    get film() { return films.length ? films[0].a * Math.pow(1 - films[0].t / films[0].life, 1.6) : 0; },
    get heat() { return sprayHeat; },
    get flash() { return flash; },
    get flashCount() { return flashCount; },
    get dried() { return splats.filter((s) => (s.dry || 0) > 0.45).length; },
  };
}
