# 《粪涌向前》DEEP SEA DELUGE —— 3D 版开发契约（唯一权威接口文档）

> 用户 2026-11-12 定的新方向：**3D 第三人称追尾视角；主人公是人类；喷射效果要炸裂。**
> 原 2D 横版方案作废（旧 render.js / vfx.js 不再使用）。

---

## 0. 运行 / 验证

```bash
python3 scripts/serve.py 8123      # 本地服务（no-store）
open http://localhost:8123/

node test/smoke.mjs                # 模拟层冒烟测试（无浏览器）
node scripts/playtest.mjs          # bot 自动试玩三关
node scripts/verify.mjs            # 无头 Chrome 集成验证 + 截图（/tmp/swm-verify/）
node scripts/build.mjs             # 打包单文件 dist/粪涌向前.html
```

规则：零外部素材（three.js 是唯一第三方库，已 vendor 到 `vendor/three.min.js`，全局 `THREE`）；
所有贴图/模型用代码程序化生成；目标 60fps。

---

## 1. 坐标系统（最重要）

模拟层（sim）用一套 3D 坐标，渲染层负责映射到 Three.js：

```
       前进方向 x ───────────────────────────────▶
                 （0 → level.length，单位 px）

       y：垂直（屏幕上下）   150 = 隧道顶，830 = 隧道底
       z：横向（屏幕左右）   -340 = 左墙，0 = 隧道中线，+340 = 右墙

   Three.js 场景映射（render3d 负责）：
       sceneObject.position.set(sim.z, -sim.y, sim.x)   // three 的 Y 向上，所以要取负
       相机同样用 (sim.z, -sim.y, sim.x)，在 -x 方向看向 +x
       （也就是 sim 的 x 轴 = three 的 z 轴；sim 的 y 向下 = three 的 y 向上取负）
```

- 玩家**自动向前游**（基础巡航速度），`A/D` 左右（z），`W/S` 上下（y），`空格` 喷射加速。
- 食物、障碍、对手、Boss 都分布在隧道的三维空间里：要边走位边吃。
- 隧道横截面是圆形（半径约 360），但模拟层用矩形钳制：`y∈[150,830]`、`z∈[-340,340]`。

### 输入映射（input.js 已给好）
```js
input = { axisX: -1..1,  // 左右（z 方向）
          axisY: -1..1,  // 上下（y 方向）
          spray: bool }  // 喷射
```

---

## 2. 模拟层数据结构（sim.js）

```js
game = { scene, levelIndex, level, world, player, time, score, progress,
         camTarget:{x,y,z}, camera:{x,y,z,shake,zoom}, events:[], stats, flags,
         result, dead, muted, fps, quality,
         settings:{ skin, hair, cap, brief, stroke, camera } }   // 选手自定义（camera:'near'|'far'）
```

### 选手自定义 `game.settings`
```js
{
  skin:  'fair' | 'tan' | 'bronze' | 'deep',
  hair:  'black' | 'brown' | 'blond' | 'red' | 'silver',
  cap:   '#rrggbb',                        // 泳帽 / 队色
  brief: '#rrggbb',                        // 泳裤
  stroke:'free' | 'breast' | 'fly' | 'back' | 'dog',
  camera:'near' | 'far',                  // 近景追尾 / 远景全身（C 键切换）
}
```
- 渲染层按 settings 构建/重建玩家模型（颜色变化重建，泳姿变化 0.25s 混合）。
- 模拟层按 stroke 给手感修正（巡航/转向/喷射小幅差异，见 main.js `STROKE_INFO` 与 sim.js `STROKE_MUL`）。
- `game.scene === 'customize'` 时渲染层画 3/4 侧面预览（无 world 也要能画）。

```js
world = {
  level, length, finishX,
  bounds: { top:150, bottom:830, zMin:-340, zMax:340 },
  player: { x,y,z, vx,vy,vz, r, fuel, bulk, hp, inv, spraying,
            oxygen, oxygenLow, breathe,       // 换气：贴水面回氧，潜深耗氧
            totalEaten, combo, comboTimer, overdrive, hitFlash, name },
  rivals: [{ name,x,y,z, vx,vy,vz, r, fuel, bulk, color, skill, spraying, finishTime, totalEaten }],
  foods:  [{ id,type,def,x,y,z,r,bob,eaten }],
  hazards:[{ id,type:'rock'|'filter'|'eel'|'trash'|'jet', x,y,z,r,dmg,vx,vy,vz,... }],
  surfaceY,                 // 水面高度（sim y，约 250）；水面之上是天空/洞顶
  boss: null | { def,name,x,y,z, hp,hpMax, active,dead, phase,phaseT,
                 mouth:{x,y,z,r}, mouthOpen, suck, ... },
  elapsed, finished, raceOver, eatenCount,
}
```

- `game.camTarget = { x: p.x - 1100, y: p.y - 150, z: p.z * 0.55 }`（注意 sim 里 y 向下为正，所以「相机在玩家上方」= y 减 150；渲染层平滑跟随，别写 game.camera）
- 事件载荷在原有基础上补 `z`：`eat/hurt/spray/combo/bossHit/...` 都带 `{x,y,z}`。
- 结算 `result` 结构不变（UI 直接渲染）。

### 物理建议（sim3d-dev 可调，但保持手感）
- 巡航：`vx` 向 `CRUISE_MAX` 收敛（约 420），喷射时加速度约 2400、最高约 1250，松开后阻尼回落。
- 左右/上下：用「速度目标」方式自适应（`vz → axisX * 620`，`vy → axisY * 520`，lambda≈10），比加速度积分更好操作。
- 体型 bulk 0..1：喷射更强，但左右/上下最高速下降、吃饱了碰撞半径变大。
- 食物在隧道横截面里随机分布（z 与 y 都随机），密度与 2D 版一致。

---

## 3. 渲染层 API（src/render3d.js）

```js
export function createRenderer(canvas) -> {
  draw(game, dt),        // 每帧：读 game/world，更新相机/角色/特效后 renderer.render(scene,camera)
  handleEvent(ev),       // 消费 game.events（吃/喷射/受伤/Boss）
  reset(game),           // 新关卡：重建主题场景、清空角色/物件
  setQuality('high'|'low'),
  resize(w, h),
  project(x, y, z),      // 世界坐标 -> {x, y, scale, visible}（1600x900 屏幕像素，UIC 飘字用）
  camera,                // THREE.PerspectiveCamera
}
```
- `draw()` 每帧把 `game.project = project` 挂上，UI 用 `game.project` 算飘字位置（没有就退化为屏幕中心）。
- `reset(game)` 里按 `level.theme` 构建三套隧道：`sewer` 臭水大坝 / `reef` 生鲜市场 / `abyss` 马桶神殿。
- 相机：追尾在玩家后方 1100、上方 150，平滑跟随 `game.camTarget`；喷射时 FOV 从 60 拉到 72，震屏。
- **人物**：程序化低多边形人类游泳选手（第三人称背面：后脑勺、肩膀、躯干、手臂、腿、泳裤、泳镜带），
  腹部随 `player.bulk` 变大；蝶泳/自由泳腿摆动动画；喷射时臀部喷出巨大粒子流。
- **喷射要炸裂**：至少包含——膨胀冲击波环、数百颗粒子/污物块、气泡云、屏幕闪光、震屏、
  相机 FOV 拉伸、近处速度线；低画质降粒子数但仍保留冲击波和震屏。
- **Boss**：隧道尽头巨型马桶（王冠/眼睛/开合嘴/冲水漩涡），三阶段（吸/落食/冲水弹）动画与受击闪白。
- 性能：粒子用 `THREE.Points` 单 buffer；污物块用 `InstancedMesh`；贴图最多 256×256；
  灯光 ≤4 盏；`?quality=low` 时关闭阴影/后处理/减半粒子。

## 4. VFX（src/vfx3d.js）

```js
export function createVFX(scene, opts) -> {
  emit(kind, opts),      // 'spray'|'burst'|'eat'|'hit'|'shock'|'bubbles'|'bossHit'|'death'
  update(dt),
  reset(),
  setQuality(q),
}
```
- 由 render3d 持有/调用，不直接碰 game。
- 粒子池上限：high 1500 / low 600；超出复用最老的。

---

## 4.0 打击感（juice stack，喷屎爆发时）

```
sprayStart 事件
   ├─ main.js       hit-stop 65ms（sim 暂停，画面继续）
   ├─ main.js       慢镜 150ms（sim 时间 ×0.38）
   ├─ splat.js      整屏彩色闪白 + 大污渍/溅点 + HUD screen-kick
   ├─ render3d.js   fx.burst=1 → 色差 / zoom blur / 径向涟漪 / 彩色分级；
   │                相机后坐 + roll ±3° + FOV 60→79；150 碎块（拉伸）+ 64 朝镜头液滴 + 彩色冲击波
   ├─ vfx3d.js      glitter / 气泡 / 持续喷射每 0.1s 小爆发
   └─ audio.js      爆炸核 + 慢镜下坠 + 顿帧解冻音
```
- `renderer.fx = { burst, flash, shake, fovKick, kick }`（burst 0.35s、flash 0.08s 衰减）。
- `game.fx = { hitstop, slow }`；`splat.flash/flashCount` 供测试。
- 低画质：后处理降采样 + 粒子减半，但顿帧/慢镜/闪白/冲击波保留。

## 4.05 标题页开场演出（src/titleAttract.js + ui + render3d + splat）

用户 2026-11-25 定的调子：**一进游戏就要炸，哪怕一上来就有人窜稀喷观众一脸**。

```
进入标题页
  │  begin()（?replay=1 或本标签页已看过 → 直接跳到"糊完"，标题立刻可点）
  ▼
塌脸前 1.9 秒  ┌ 3D：一口探井里涌出一泡戴着怒眉的大屎，一路放大冲向镜头（render3d.updateTitleCharge）
               ├ UI：黄黑警报条「⚠ 前方高能 · 有人窜稀」+ 红色危险滤镜 + 顶部台词
               └ 音：titleRumble（低鸣酝酿）
  ▼ t=0（糊脸）
  屏幕：一股屎流糊上来 → 整屏泼屎（splat.faceFull）+ 2.2 秒脏膜 → 全屏闪
  画面：镜头后撤、FOV 猛拉；UI 震一下；音效 titleBlast（低频爆 + 呼啸 + 湿溅）
  ▼ 0.14 秒
  标题「粪涌向前」从屏幕上方砸下来（压扁→回弹），菜单 0.7 秒后浮出
  ▼ 1.25 / 2.05 秒
  再糊两发（splat.faceFull）—— 观众又中奖
  ▼ 每 4~9 秒一波（nextProb 三种节奏：标准 1.9s / 中速 1.5s / 快怼 1.2s 提前量）
玩家点开始/教程/冲刺 → dismiss()：演出收手，进游戏后不再糊屏
```

- 编排层 `createTitleAttract({ rand })` 纯状态机，**不碰 DOM/WebGL**，无定时器（主循环每帧驱动），并可由 `test/smoke.mjs` 直接测。
- **每发不重样**：`rollShot()` 每发抽一次来路（`TRAJECTORIES`：front/left/right/low）、形状（`FORMS`：coil/lump/egg/swirl/load）、
  新鲜度 `color`、是否乱转 `spin`、砸点 `strike{x,y,from}`、四类台词；用洗牌牌堆抽台词（一轮不重复），
  并保证连续两发 lane+form 至少变一个。这些参数每帧写进 `game.titleCharge`，渲染层据此换几何/弹道，
  UI 据 `strike` 决定整屏屎泼在哪、角标怎么写、糊脸音从哪边来（`audio.panDest` 左右声像）。
- UI 每帧 `ui.update()` → `updateTitleAttract`：吃脚本事件（impact/slam/menu/second/caption/warn）落地 DOM 与音效，并把 `game.titleCharge` 写给渲染层。
- 减少动态：`prefers-reduced-motion` 或 `?motion=reduce` → 不冲镜，直接高潮。
- 调试：`__dsh.titleCharge(true)` 立刻怼脸；`__dsh.titleSeek(-1.0, {pause:true})` 冻结在冲刺中段截图。

## 4.1 屏幕脏污层（src/splat.js）

「屎喷到镜头上」的 2D 覆盖层：`<canvas id="splat">` 在 WebGL 之上、UI 之下。

```js
export function createSplat(canvas) -> {
  event(ev, game),   // 吃 sim 事件：spray/sprayStart/hurt/bossHit/bossDown → 生成屏幕污渍
  faceFull(power, strike), // 整屏泼屎（标题页糊观众一脸；strike 决定主要几坨泼在哪）
  wipe(x0, y0),      // 观众抬手抹一把（屎被抹开一条湿痕）
  stream(x0,y0,x1,y1,power), // 一股屎冲向镜头（0.34s）
  update(game, dt),  // 每帧重绘：污渍 + 下淌 + 喷射时的边缘脏污/速度线
  reset(), clear(), setQuality('low'|'high'),
  count, heat,       // 调试/测试用
}
```
- 污渍最多 26 块，3~6 秒淡出；喷射时每 0.045s 的 spray 事件按概率在画面上溅一块。
- 2D 层只做屏幕空间表现，不参与 3D 判定。

## 5. 文件归属

```
index.html / styles.css    Lead     加载 vendor/three.min.js、挂载点
vendor/three.min.js        Lead     three.js r149 UMD（全局 THREE）
src/main.js                Lead     主循环/场景机/集成（camera 改 3D、project 钩子）
src/config.js              Lead     手感数值（新增 3D 常量）
src/levels.js              Lead     关卡与食物数据（基本不变）
src/input.js               Lead     输入（不变）
src/util.js                Lead     工具（不变）
src/ui.js / ui.css         Lead     DOM UI（含选手自定义界面）
src/splat.js               Lead     屏幕脏污层（喷到镜头上的效果 + faceFull 整屏糊）
src/titleAttract.js        Lead     标题页开场演出编排（纯状态机，可无浏览器测试）
src/sim.js                 sim3d-dev   3D 物理/吃喷/对手/Boss（本研究阶段重写）
src/render3d.js            art3d-dev   3D 场景/人类角色/隧道/Boss
src/vfx3d.js               art3d-dev   粒子/冲击波/爆炸特效
src/audio.js               audio-dev   音效（喷射/爆炸音可加强）
docs/ARCH.md               Lead     本文
test/ scripts/             Lead
```

---

## 6. 验收

1. `node test/smoke.mjs` 全绿（3D 版用例：前进、左右移动、吃、喷、Boss、三关可通关）。
   自定义：`?fast=1&screen=customize` 能选肤色/发色/泳帽/泳裤/泳姿，下水后设置生效。
2. `node scripts/playtest.mjs` 三关 bot 可通关，用时 30–60s/关。
3. `node scripts/verify.mjs` 全绿 + 截图里能明显看出：3D 纵深、人类主角、喷射爆炸。
4. 60fps（`game.fps ≥ 55`），无控制台报错。
5. 打包单文件仍可双击玩（three.js 内联进 HTML，体积约 1MB）。
