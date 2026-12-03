// 输入层：键盘 + 指针/触屏，输出给 sim 的是纯数据（无 DOM 依赖的消费方）。
// 约定：axisX/axisY ∈ [-1,1]，spray 为布尔；pressed 边沿检测在每帧末尾清空。

const KEY_MAP = {
  ArrowLeft: 'left', KeyA: 'left',
  ArrowRight: 'right', KeyD: 'right',
  ArrowUp: 'up', KeyW: 'up',
  ArrowDown: 'down', KeyS: 'down',
  Space: 'spray', KeyJ: 'spray', KeyK: 'spray',
  ShiftLeft: 'dash', ShiftRight: 'dash',
  KeyP: 'pause', Escape: 'pause',
  KeyM: 'mute', KeyR: 'restart',
  Enter: 'confirm', NumpadEnter: 'confirm',
  KeyF: 'fullscreen',
  KeyC: 'camera',
  Digit1: 'opt1', Digit2: 'opt2', Digit3: 'opt3', Digit4: 'opt4',
  KeyN: 'next',
};

export function createInput(win, canvas) {
  const down = new Set();       // 逻辑动作
  const raw = new Set();        // 原始 code
  const pressed = new Set();    // 本帧新按下（边沿）
  let enabled = true;
  let touchAxis = { x: 0, y: 0 };
  let touchSpray = false;
  let pointer = { x: 0, y: 0, down: false, active: false };
  let pointerId = null;

  const api = {
    axisX: 0,
    axisY: 0,
    spray: false,
    pointer,
    /** 只读：本帧新按下的动作 */
    justPressed(action) { return pressed.has(action); },
    /** 消费型边沿检测：读到就清除 */
    consume(action) {
      if (!pressed.has(action)) return false;
      pressed.delete(action);
      return true;
    },
    setEnabled(v) { enabled = !!v; if (!v) { api.axisX = api.axisY = 0; api.spray = false; } },
    isDown(action) { return enabled && down.has(action); },
    /** 每帧末调用，清空边沿 */
    endFrame() { pressed.clear(); },
    destroy() {
      win.removeEventListener('keydown', onKeyDown);
      win.removeEventListener('keyup', onKeyUp);
      win.removeEventListener('blur', onBlur);
      canvas.removeEventListener('pointerdown', onPointerDown);
      win.removeEventListener('pointermove', onPointerMove);
      win.removeEventListener('pointerup', onPointerUp);
      win.removeEventListener('pointercancel', onPointerUp);
    },
  };

  function onKeyDown(e) {
    // 空格/方向键默认会滚动页面
    if (e.code === 'Space' || e.code.startsWith('Arrow')) e.preventDefault();
    if (e.repeat) return;
    raw.add(e.code);
    const action = KEY_MAP[e.code];
    if (!action) return;
    if (!down.has(action)) pressed.add(action);
    down.add(action);
  }

  function onKeyUp(e) {
    const action = KEY_MAP[e.code];
    raw.delete(e.code);
    if (action) down.delete(action);
  }

  function onBlur() {
    down.clear();
    raw.clear();
    api.axisX = api.axisY = 0;
    api.spray = false;
    touchSpray = false;
    pointer.down = false;
  }

  function localPointer(e) {
    const r = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - r.left) / r.width) * 1600,
      y: ((e.clientY - r.top) / r.height) * 900,
    };
  }

  function onPointerDown(e) {
    pointerId = e.pointerId;
    const p = localPointer(e);
    pointer.x = p.x; pointer.y = p.y; pointer.down = true; pointer.active = e.pointerType !== 'mouse';
    if (e.pointerType !== 'mouse') {
      // 触屏：左半屏拖动 = 方向，右半屏按住 = 喷射
      pointer.touchMode = p.x < 800 ? 'move' : 'spray';
      pointer.origin = { x: p.x, y: p.y };
      if (pointer.touchMode === 'spray') touchSpray = true;
    } else {
      pressed.add('spray');
      down.add('spray');
    }
    canvas.setPointerCapture?.(e.pointerId);
  }

  function onPointerMove(e) {
    const p = localPointer(e);
    pointer.x = p.x; pointer.y = p.y;
    if (!pointer.down) return;
    if (pointer.touchMode === 'move' && pointer.origin) {
      const dx = p.x - pointer.origin.x;
      const dy = p.y - pointer.origin.y;
      const dead = 18;
      touchAxis.x = Math.abs(dx) > dead ? Math.max(-1, Math.min(1, dx / 90)) : 0;
      touchAxis.y = Math.abs(dy) > dead ? Math.max(-1, Math.min(1, dy / 90)) : 0;
    } else if (pointer.touchMode === 'spray') {
      touchSpray = true;
    }
  }

  function onPointerUp(e) {
    if (pointerId !== null && e.pointerId !== pointerId) return;
    pointer.down = false;
    pointer.touchMode = null;
    touchSpray = false;
    touchAxis.x = 0; touchAxis.y = 0;
    if (e.pointerType === 'mouse') { down.delete('spray'); }
    pointerId = null;
  }

  win.addEventListener('keydown', onKeyDown, { passive: false });
  win.addEventListener('keyup', onKeyUp);
  win.addEventListener('blur', onBlur);
  canvas.addEventListener('pointerdown', onPointerDown);
  win.addEventListener('pointermove', onPointerMove);
  win.addEventListener('pointerup', onPointerUp);
  win.addEventListener('pointercancel', onPointerUp);

  /** 每帧开头调用：把集合状态折算成轴值 */
  api.poll = function poll() {
    if (!enabled) { api.axisX = 0; api.axisY = 0; api.spray = false; return api; }
    let x = 0, y = 0;
    if (down.has('left')) x -= 1;
    if (down.has('right')) x += 1;
    if (down.has('up')) y -= 1;
    if (down.has('down')) y += 1;
    x += touchAxis.x; y += touchAxis.y;
    api.axisX = Math.max(-1, Math.min(1, x));
    api.axisY = Math.max(-1, Math.min(1, y));
    api.spray = down.has('spray') || touchSpray;
    return api;
  };

  /** 供测试/自动化：直接注入一帧输入 */
  api.inject = function inject({ x = 0, y = 0, spray = false, press = [] } = {}) {
    touchAxis.x = x; touchAxis.y = y; touchSpray = !!spray;
    for (const a of press) pressed.add(a);
  };

  return api;
}
