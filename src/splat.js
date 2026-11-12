// ============================================================================
// splat.js —— 屏幕脏污层：屎喷到「镜头/屏幕」上的 2D 覆盖效果
// 叠在 WebGL 画布之上、UI 之下；由 main 每帧 update，吃到 spray/hurt/bossHit
// 事件时调用 splat.event(ev, game)。
// ============================================================================
const W = 1600;
const H = 900;
const MAX_SPLATS = 26;
const COLORS = ['#5a3a18', '#6b4a20', '#7d5a24', '#4a3a14', '#8a6a2a', '#6f5a1c'];

export function createSplat(canvas) {
  const ctx = canvas.getContext('2d');
  canvas.width = W;
  canvas.height = H;
  let splats = [];
  let time = 0;
  let dirty = false;
  let sprayHeat = 0;
  let lowQuality = false;

  function rnd(a = 0, b = 1) { return a + Math.random() * (b - a); }

  function spawn(x, y, scale, color) {
    const blobs = [];
    const n = 5 + ((Math.random() * 4) | 0);
    const base = (26 + Math.random() * 34) * scale;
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
    const dn = 1 + ((Math.random() * 3) | 0);
    for (let i = 0; i < dn; i++) {
      drips.push({
        dx: rnd(-base * 0.5, base * 0.5),
        len: base * rnd(0.5, 2.2),
        w: base * rnd(0.1, 0.22),
        vy: rnd(18, 60),
        y: 0,
      });
    }
    splats.push({
      x, y, base, color: color || COLORS[(Math.random() * COLORS.length) | 0],
      blobs, drips, life: 0, maxLife: rnd(3.2, 5.6), alpha: 0.92,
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
  function event(ev, game) {
    if (!ev || !game) return;
    switch (ev.type) {
      case 'spray': {
        if (lowQuality && Math.random() > 0.5) return;
        // 越接近镜头/越快越容易糊屏
        if (Math.random() > 0.09 + sprayHeat * 0.04) return;
        const [sx, sy] = project(game, ev.x, ev.y, ev.z);
        // 往画面边缘偏一点，像溅到镜头上
        spawn(sx + rnd(-260, 260), sy + rnd(-180, 240), rnd(0.6, 1.35));
        break;
      }
      case 'sprayStart': {
        sprayHeat = Math.min(1.6, sprayHeat + 0.25);
        const [sx, sy] = project(game, ev.x, ev.y, ev.z);
        spawn(sx + rnd(-120, 120), sy + rnd(-60, 120), rnd(1.1, 1.7));
        spawn(sx + rnd(-320, 320), sy + rnd(-120, 260), rnd(0.7, 1.2));
        break;
      }
      case 'hurt':
      case 'death': {
        spawn(rnd(200, 1400), rnd(180, 800), rnd(0.8, 1.4), '#7c1f1a');
        break;
      }
      case 'bossHit': {
        spawn(rnd(300, 1300), rnd(220, 780), rnd(1.0, 1.8));
        break;
      }
      case 'bossDown': {
        for (let i = 0; i < 6; i++) spawn(rnd(150, 1450), rnd(150, 820), rnd(0.8, 1.6));
        break;
      }
      default:
        break;
    }
  }

  function update(game, dt) {
    time += dt;
    sprayHeat = Math.max(0, sprayHeat - dt * 0.6);
    const player = game?.player;
    const spraying = !!player?.spraying;

    if (splats.length === 0 && !spraying) {
      if (dirty) { ctx.clearRect(0, 0, W, H); dirty = false; }
      return;
    }
    dirty = true;
    ctx.clearRect(0, 0, W, H);
    if (!lowQuality) drawLensDirt(ctx, spraying, player, dt);

    for (let i = splats.length - 1; i >= 0; i--) {
      const s = splats[i];
      s.life += dt;
      const k = s.life / s.maxLife;
      if (k >= 1) { splats.splice(i, 1); continue; }
      const alpha = (k < 0.7 ? 1 : 1 - (k - 0.7) / 0.3) * s.alpha;
      drawSplat(ctx, s, alpha, dt);
      for (const d of s.drips) {
        d.y += d.vy * dt;
        d.len += d.vy * dt * 0.35;
      }
    }
  }

  function drawSplat(c, s, alpha, dt) {
    c.save();
    c.globalAlpha = alpha;
    // 1) 外圈阴影/边缘（叠一层略大的深色，看起来是糊上去的，不是画的圆）
    c.fillStyle = 'rgba(28,18,6,0.55)';
    for (const b of s.blobs) {
      c.beginPath();
      c.ellipse(s.x + b.dx, s.y + b.dy + b.r * 0.08, b.r * 1.14, b.r * 1.02, (b.dx + b.dy) * 0.01, 0, Math.PI * 2);
      c.fill();
    }
    // 2) 主体（所有圆一次填充，避免出现“咖啡杯圈”）
    c.fillStyle = s.color;
    c.beginPath();
    for (const b of s.blobs) {
      c.moveTo(s.x + b.dx + b.r, s.y + b.dy);
      c.ellipse(s.x + b.dx, s.y + b.dy, b.r, b.r * 0.88, (b.dx - b.dy) * 0.01, 0, Math.PI * 2);
    }
    c.fill();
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
    c.globalAlpha = alpha * 0.4;
    c.fillStyle = '#f0e2b0';
    c.beginPath();
    c.ellipse(s.x - s.base * 0.24, s.y - s.base * 0.26, s.base * 0.26, s.base * 0.11, -0.5, 0, Math.PI * 2);
    c.fill();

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

  /** 镜头脏污 + 喷射时从边缘涌出的速度线（增强“糊到屏幕上”的感觉） */
  function drawLensDirt(c, spraying, player, dt) {
    if (!spraying) return;
    c.save();
    c.globalAlpha = 0.10 + Math.sin(time * 18) * 0.02;
    c.fillStyle = '#9a7a2a';
    // 边缘一圈淡淡的脏污
    const g = c.createRadialGradient(W / 2, H / 2, H * 0.32, W / 2, H / 2, H * 0.78);
    g.addColorStop(0, 'rgba(0,0,0,0)');
    g.addColorStop(1, 'rgba(120,96,40,0.55)');
    c.fillStyle = g;
    c.fillRect(0, 0, W, H);
    // 速度线
    c.globalAlpha = 0.22;
    c.strokeStyle = 'rgba(190,220,120,0.65)';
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
    c.restore();
  }

  return {
    event,
    update,
    reset() { splats = []; sprayHeat = 0; ctx.clearRect(0, 0, W, H); dirty = false; },
    clear() { this.reset(); },
    setQuality(q) { lowQuality = q === 'low'; },
    get count() { return splats.length; },
    get heat() { return sprayHeat; },
  };
}
