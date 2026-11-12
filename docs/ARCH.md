# 《粪涌向前》DEEP SEA DELUGE —— 开发契约（唯一权威接口文档）

> 一句话：**国产3A大作，横版喷屎游泳竞速。吃得越多，喷得越多，也越沉。**
> 本文是模块之间的唯一接口契约。改接口 = 先改本文 + 通知 Lead，不许各自发明。

---

## 0. 怎么跑、怎么验

```bash
# 起本地服务（必须走 http；scripts/serve.py 带 no-store，改 JS 不用清缓存）
python3 scripts/serve.py 8123
open http://localhost:8123/

# 模拟层冒烟测试（纯 Node，不需要浏览器）
node test/smoke.mjs

# bot 自动试玩三关（用时/评级/受击）
node scripts/playtest.mjs

# 真实无头 Chrome 集成验证（39 项检查 + 截图到 /tmp/swm-verify/）
node scripts/verify.mjs        # 由 scripts/cdp.mjs 驱动（Node 内置 WebSocket，零依赖）

# 直接看某些画面
?fast=1&screen=title          标题页
?fast=1&screen=play&level=1   第2关直接开游
?fast=1&screen=boss           第3关 Boss 战
?fast=1&screen=results        结算界面
?fast=1&screen=play&sim=300   先空跑 300 帧再截图（HUD 有数据）
?mute=1                       静音
```

**硬规矩**

- 零依赖、零构建、零外部素材：所有美术用 Canvas 代码画，所有声音用 WebAudio 合成。不引 npm 包、不引图片/字体/音频文件。
- 逻辑层（`sim.js`、`levels.js`）不许碰 DOM；渲染/UI 不许改模拟状态（摄像机平滑除外，见 §4）。
- 只改自己负责的文件（见 §1 归属表）。跨文件需求 → 找 Lead。
- 60fps 是底线：粒子有上限、`shadowBlur` 少用、每帧别反复 `createLinearGradient`（缓存）。

---

## 1. 文件归属（谁改哪个文件）

```
swm/
├── index.html          Lead      舞台骨架（不要动，需要新挂载点找 Lead）
├── styles.css          Lead      全局舞台/刘海/竖屏提示
├── package.json        Lead
├── docs/ARCH.md        Lead      本文
├── README.md           Lead      玩家说明书
├── src/
│   ├── main.js         Lead      主循环 / 场景机 / 事件分发 / 集成
│   ├── config.js       Lead      所有手感数值（改数值只改这里）
│   ├── util.js         Lead      纯函数工具
│   ├── input.js        Lead      键盘/触屏 → axisX/axisY/spray
│   ├── levels.js       Lead      关卡 + 食物图鉴（内容数据）
│   ├── sim.js          模拟       物理/吃喷/对手AI/障碍/Boss逻辑 ← 模拟负责人
│   ├── render.js       渲染       世界、角色、背景、Boss 画法 ← 渲染负责人
│   ├── vfx.js          渲染       粒子/震屏/后处理 ← 渲染负责人
│   ├── audio.js        音频       WebAudio 音乐+音效 ← 音频负责人
│   ├── ui.js           UI        DOM 覆盖层/HUD/菜单 ← UI 负责人
│   └── ui.css          UI        UI 皮肤 ← UI 负责人
└── test/ scripts/      Lead
```

---

## 2. 游戏设计一句话 + 核心循环

```
        ┌─────────┐   吃    ┌──────────┐   按空格    ┌──────────┐
        │ 粪能 0  │ ──────▶ │ 粪能↑体型↑│ ────────▶  │ 喷射加速 │
        └─────────┘         └──────────┘            └────┬─────┘
             ▲                                            │
             │                 变沉 / 撞障碍受伤            │
             └────────────────────────────────────────────┘
```

- **目标**：1 → 2 → 3 关，第 3 关打 Boss「抽水马桶大帝」。
- **吃**：回粪能、涨体型、叠连吃倍率（最高 ×3）、加分。
- **喷**（空格按住）：消耗粪能，向前猛冲；体型越大喷得越猛，但阻力/受击体积也越大。
- **风险**：净化网抽粪能、垃圾减速、礁石/电鳗掉血。
- **输赢**：先到终点（或 Boss 死）结算；血空 = 失败。对手是 2~3 只 AI 水怪。

---

## 3. 数据结构（跨模块唯一真相）

### 3.1 `game`（main.js 创建，所有模块只读；sim 可写带 ★ 的字段）

```js
game = {
  scene: 'boot'|'title'|'intro'|'play'|'pause'|'bossIntro'|'bossDown'|'results'|'gameover'|'victory',
  sceneT,                // 当前场景已持续秒数
  levelIndex,            // 0-based
  level,                 // levels.js 里的关卡对象
  world,                 // sim.createWorld() 的返回值（见 3.2）
  player,                // === world.player
  time,                  // ★ 本关已用时间（秒）
  score,                 // ★ 本关得分
  progress,              // ★ 0..1 玩家赛道进度
  camTarget: {x,y},      // ★ 摄像机期望位置（世界坐标，屏幕左上角）
  camera: {x,y,shake,zoom}, // 渲染层平滑后写回
  events: [],            // ★ sim 每帧 push 的事件（见 §5），main 消费后清空
  stats: {eaten, sprayedLiters, maxCombo, hits, foodsByType}, // ★
  flags: {bossIntro:false, bossDown:false}, // ★ 一次性标记，main 消费后置 false
  result: null,          // ★ 完赛后由 sim 写入（见 3.6）
  dead: false,           // ★ 血空
  muted, fps, quality,
}
```

### 3.2 `world`（`createWorld(level)` 返回）

```js
world = {
  level, length, finishX,
  bounds: {top, bottom},      // 水体上下沿（逻辑 y）
  player: { x,y,vx,vy,r, fuel(0..100), bulk(0..1), hp, inv, spraying,
            totalEaten, combo, comboTimer, overdrive, hitFlash, name:'你' },
  rivals: [{ name,x,y,vx,vy,r,fuel,bulk,color,skill,spraying,finishTime,totalEaten }],
  foods:  [{ id,type,def,x,y,r,bob,eaten }],     // def === FOODS[type]
  hazards:[{ id,type:'rock'|'filter'|'eel'|'trash'|'jet', x,y,r, dmg, vx,vy, phase, baseY, ... }],
  boss: null | {
    def, name, enName, x,y, hp, hpMax, active, dead,
    phase:'idle'|'suck'|'rain'|'jets'|'dead', phaseT, cycle, hurtT,
    mouth:{x,y,r}, mouthOpen: 0..1, suck: 0..1,
  },
  elapsed, finished, raceOver, eatenCount,
}
```

### 3.3 食物图鉴（`src/levels.js#FOODS`）

```js
FOODS[id] = { id,name,short, fuel, bulk, points, r, color,color2, shape, tier,
              special?: 'heal'|'power'|'overdrive' }
```

### 3.4 关卡（`src/levels.js#LEVELS`）

```js
LEVELS[i] = {
  id, index, name, enName, theme:'sewer'|'reef'|'abyss', accent, fogColor,
  objective, tagline, length, parTime, water:{top,bottom}, bgm, seed,
  foodRate, foodTable:[{type,weight}], hazardTable:[{type,weight,density}],
  rivalNames:[], rivalSkill, boss:null|{...}, intro:[], tip,
}
```

### 3.5 数值唯一来源 `src/config.js`

`PHYS`（玩家手感）、`RIVAL`、`CAM`、`SCORE`、`RATINGS`、`PALETTE`、`WATER`、`VIEW(1600x900)`。
**任何硬编码的数值都必须能对上这里的量级**；要调手感，先跟 Lead 说，改 config 而不是改自己文件里的魔法数。

### 3.6 `result`（结算数据，UI 直接渲染）

```js
result = {
  cause: 'finish'|'boss',
  levelId, levelIndex, levelName,
  time, timeBonus, score, baseScore,
  place, totalRacers,
  rating: { key:'3A'|'S'|'A'|'B'|'C', label, color },
  ranking: [{ rank, name, isPlayer, timeText, eaten, color }],
  stats: { eaten, sprayedLiters, maxCombo, hits, foodsByType },
}
```

---

## 4. 模块 API（exact signature，不许改名）

### `src/sim.js`（模拟负责人）

```js
export function createWorld(level) -> world        // 建玩家/食物/障碍/对手/Boss
export function updateSim(game, input, dt)         // 只改 world/game 的 ★ 字段，push game.events
export function comboMult(n) -> number
export function bossActive(game) -> boolean
```

- `input` 形如 `{axisX:-1..1, axisY:-1..1, spray:boolean}`（`input.js` 已折算好，sim 不许读 DOM/键盘）。
- dt 固定为 1/60，物理必须帧率无关（用 `exp(-k*dt)` / `dt` 积分）。
- 摄像机：sim 只写 `game.camTarget`，不要写 `game.camera`。

### `src/render.js`（渲染负责人）

```js
export function createRenderer(canvas) -> {
  draw(game, dt),          // 每帧：读 game + world，画整个世界（含 Boss/玩家/对手/VFX）
  handleEvent(ev),         // 消费 sim 事件（生成粒子/震屏/闪光）
  setQuality('high'|'low'),
  reset(game),             // 新关卡时清屏/重置平滑量
  resize(w,h),             // 可选
  camera,                  // {x,y,shake,zoom}
}
```

- **摄像机归渲染层**：每帧用 `damp()` 把 `camera.x/y` 平滑到 `game.camTarget`，再写回 `game.camera`。
- 世界坐标 → 屏幕：`ctx.translate(-camera.x, -camera.y)`。抖屏再叠加随机偏移。
- 屏幕空间 UI 只画 canvas 里必须的部分（准星、Boss 血条、字幕）；DOM UI 归 ui.js，别重复。

### `src/vfx.js`（渲染负责人）

```js
export function createVFX() -> {
  emit(kind, opts), update(dt), draw(ctx, camera), shake(amount), flash(alpha, color), reset(),
}
```
只被 render.js 调用。粒子池上限 600，超了就复用最老的。

### `src/audio.js`（音频负责人）

```js
export function createAudio() -> {
  unlock(),                // 首次用户手势后调用；之前所有操作必须安全 no-op
  playEvent(ev),           // 消费 game.events（事件表见 §5）
  startMusic(id),          // 'title'|'race1'|'race2'|'race3'|'boss'
  stopMusic(),
  setIntensity(0..1),      // 音乐/心跳强度
  setMuted(bool), toggleMute() -> bool,
  muted, ready,
}
```
用 `AudioContext` + Oscillator/BufferSource 合成；音乐 = 可循环的小节序列（step sequencer 由 `setTimeout`/`AudioContext.currentTime` 调度），别用 `setInterval` 抖动。启用静音时 `masterGain=0`。

### `src/ui.js` + `src/ui.css`（UI 负责人）

```js
export function createUI(rootEl, handlers) -> {
  showBoot(), showTitle(), showIntro(level), showPlay(game),
  showPause(game), showResults(result, game), showGameOver(game),
  showBossIntro(boss, level), showBossDown(game), showVictory(game),
  update(game, dt),        // 每帧：刷新 HUD（只在值变化时写 DOM）
  handleEvent(ev),         // 消费事件：连击飘字、吃到的食物名、提示
  toast(text, ms), setMuted(bool), setHUDVisible(bool),
}
handlers = { onStartLevel(i), onResume(), onRestart(), onNextLevel(), onTitle(), onToggleMute(), onQuit() }
```

- 覆盖层坐标按 **1600×900 逻辑像素**，`ui.css` 用 `%`/`vmin` 做自适应；字体栈用 `styles.css` 里定义的 CSS 变量。
- 所有可点元素加 class `clickable`（全局 CSS 已给 `pointer-events:auto`）。
- UI 不许写 `game`；只能读。

---

## 5. 事件表（sim 抛 → main 分发 → audio/render/ui 消费）

| type | 载荷 | 谁在意 | 表现要求 |
|---|---|---|---|
| `eat` | `x,y,food,combo,gain,mult,special` | 全部 | 音效音高随 combo 升；粒子爆开；飘 `+分`；食物名飘字 |
| `combo` | `x,y,n` | audio/ui/render | 连击提示 + 音效 |
| `spray` | `x,y,vx,vy,bulk,overdrive` | render/audio | 身后喷屎粒子流；低频噗声 |
| `sprayStart`/`sprayEnd` | `x,y` | audio | 起喷/收喷音 |
| `hurt` | `x,y,dmg,src,hp` | 全部 | 红闪 + 震屏 + 闷响 |
| `death` | `x,y` | 全部 | 慢镜/黑屏 → gameover |
| `rivalSpray`/`rivalEat`/`rivalFinish` | `x,y,...` | render/audio | 对手也有喷射粒子/音效 |
| `bossIntro` | `boss` | main | 切 bossIntro 场景（Boss 登场卡） |
| `bossPhase` | `phase` | render/ui/audio | 吸气/下食物/喷水招式的预警表现 |
| `bossHit` | `x,y,hp,hpMax` | render/ui | 命中反馈 + Boss 血条 |
| `bossDrop` | `x,y,food` | render | 落食预警 |
| `toiletJet` | `x,y,ang` | audio/render | 冲水弹音效 |
| `bossDown` | `boss` | main | 慢镜 + 切 bossDown |
| `finish` | `result` | audio/ui | 冲刺线音效 |
| `flavor` | `text` | ui | 字幕式吐槽（如「十二连吃！」） |

消费方必须容忍未知事件类型（`switch` 加 `default: break`）。

---

## 6. 场景机（main.js 已实现，UI 只管每屏长什么样）

```
boot ──1.5s──▶ title ──Enter/点击──▶ intro ──3.2s/点击──▶ play
                  ▲                                  │
                  │                             P/Esc│
                  │                        ┌─────────▼────────┐
                  │                        │      pause       │
                  │                        └─────────┬────────┘
                  │                        P/Esc 继续 │
   victory ◀──results ◀── 完赛 ── play ── Boss 死 ──▶ bossDown ──2.9s──▶ results
                  ▲                        │
                  └── gameover ◀── 血空 ────┘
```

- `bossIntro` / `bossDown` 是全屏电影化过场，sim 暂停；这两屏 `ui` 负责视觉，`sceneT` 到点自动回 play/results。
- 结算页「继续」→ `handlers.onNextLevel()`；最后一关后进 `victory`。

---

## 7. 美术/UI 风格（3A 的味道，很重要）

**总体**：暗色深海电影感 + 高饱和霓虹点缀 + 金属描边；标题用宋体/楷体做「假·国产史诗」质感；HUD 用等宽字体做监控仪表。禁止 emoji 当主视觉（可以放文案里玩梗）。

| 屏 | 必须有的东西 |
|---|---|
| boot | 黑底、金色加载条、伪进度文案（「正在加载 8K 材质……其实没有」）、版权小字 |
| title | 大标题《粪涌向前》+ 英文副标 + 版本号 + 「开始游戏/操作说明/音效开关」；背景要有缓慢流动的粒子和巨大马桶剪影 |
| intro | 关卡序号/关卡名/英文名/目标/一句吐槽；电影黑边（上下 12% 黑条） |
| play HUD | 左上：粪能条（0-100，随喷射闪烁变红）；左下：体型/饱腹度条；上中：赛道进度条（玩家+对手小点）；右上：分数/计时/名次；右下：操作提示（前 6 秒淡出）；Boss 战顶部中央血条 |
| pause | 半透明黑 + 面板：继续/重开/回标题/音效 |
| results | 大字评级（3A/S/A/B/C）+ 用时/排名/得分/吃到数/喷射升数/最高连击 + 排行榜 + 「继续」 |
| gameover | 「你被冲走了」+ 原因 + 重试/回标题 |
| victory | 通关大字 + 三关战绩 + 「再来一遍」 |

- 所有文案用中文大白话，允许玩梗；不要出现真实品牌名。
- 字体大小：标题 120px+，HUD 数值 28-40px，说明 20-24px（按 1600×900 逻辑像素）。
- 颜色统一走 `PALETTE`（config.js）里的金/青/粉/纸白；主题色看 `level.accent`。

---

## 8. 验收清单（自测完再交付）

1. `node test/smoke.mjs` 全绿（模拟层：不 NaN、能前进、能吃、能喷、能结算）。
2. 无头截图至少这 4 张不崩、不黑屏：`?fast=1&screen=title`、`&screen=play&sim=300`、`&screen=boss`、`&screen=results`。
3. 控制台无红字；`window.__dsh.snap()` 里数值有限。
4. 连续玩 3 分钟不掉帧（`game.fps` ≥ 55，`?quality=low` 可降级）。
5. 你负责的那一屏/那一层，**不看代码只看截图**也能让外行看出「这是个游戏」。

---

## 9. 协作约定

- 改接口先改 §4 并 @Lead；不要偷偷加参数。
- 文件顶部写清楚「负责人 / 对外 API / 依赖」，方便别人 review。
- 不提交 node_modules、不装包、不联网下载素材。
- 交付时在消息里写：改了哪些文件 + 自测命令 + 截图路径 + 还差什么。
