# 《粪涌向前》DEEP SEA DELUGE · 3D

> **国产3A大作 · 3D 第三人称追尾喷屎游泳竞速 · 吃得越多，喷得越炸。**
> Three.js + WebGL，单文件可离线运行；没有一张图片素材、没有一个音频文件——所有模型/贴图/音乐/音效都是代码现场生成的。

![标题页](screenshots/01-title.png)

```
                追尾视角
        ┌──────────────────────┐
        │      隧道深处（雾）     │
        │   ● 食物   ▲ 障碍     │
        │        ╲  │  ╱        │
        │         🏊 人（背面）   │
        │          ╲│╱           │
        │      相机（你）          │
        └──────────────────────┘

   自动前进 ──▶  方向键左右走位 / 上下浮动
                 按住空格 = 喷射加速（喷屎炸裂）
```

## 新手教程（第一次玩先点这个）

标题页点 **「新手教程」**，会进一关没有对手、没有礁石的「新手池」，一步步教你：

```
  1 左右走位  →  2 吃 6 个食物  →  3 按住空格喷射
        ↓
  4 浮上水面换气  →  5 按 C 切换视角  →  6 冲到终点
```

每一步都有卡片提示，完成后弹「出师了」，可以直接开始正式战役。教程里也能随时点「跳过教程」。

| 教程提示 | 出师面板 |
|---|---|
| ![教程](screenshots/18-tutorial.png) | ![出师](screenshots/19-tutorial-done.png) |

## 快速开始

```bash
cd swm
python3 scripts/serve.py 8123
open http://127.0.0.1:8123/
```

或者直接双击打包好的 **`dist/粪涌向前.html`**（单文件、离线、不用装东西）。

## 选手自定义（人种 / 肤色 / 泳姿）

开始游戏后先进「选手配置」：

| 可选项 | 内容 |
|---|---|
| 人种 / 肤色 | 白皙、小麦、古铜、深棕 |
| 发色 | 黑、棕、金、红、银 |
| 泳帽 | 6 种颜色 |
| 泳裤 | 6 种颜色 |
| 泳姿 | 自由泳、蛙泳、蝶泳、仰泳、狗刨 |

不同泳姿手感略有差异（自由泳均衡、蛙泳转向灵活、蝶泳喷射最猛、仰泳巡航快、狗刨灵活但慢），设置自动保存。

## 操作

| 操作 | 键盘 | 触屏 |
|---|---|---|
| 前进 | 自动 | 自动 |
| 左右走位 | `A` / `D` 或 `←` / `→` | 左半屏左右拖 |
| 上浮 / 下潜 | `W` / `S` 或 `↑` / `↓` | 左半屏上下拖 |
| 切换视角 | `C` | 暂停页按钮 |
| 喷射加速 | 按住 `空格`（或 `J`） | 按住右半屏 |
| 暂停 | `P` / `Esc` | 暂停按钮 |
| 静音 | `M` | 标题页/暂停页按钮 |
| 重开本关 | `R`（暂停/失败界面） | — |
| 全屏 | `F` | — |

## 换气与水面

人是游泳的，得换气：贴近水面会自动抬头换气，HUD 左上角的 **O₂ 氧气条**会回满；潜太深会持续耗氧，氧气见底会掉血。水面上方有天空/洞顶/浮标/月光/灯笼，水面还飘着不少食物——**边吃边换气**是这版的正确游法。

| 近景追尾 | 远景全身（C 键） |
|---|---|
| ![近景](screenshots/02-play-sewer.png) | ![远景](screenshots/14-far.png) |

| 水面换气 | 生鲜市场水面 |
|---|---|
| ![换气](screenshots/15-surface.png) | ![市场水面](screenshots/16-surface-reef.png) |

## 玩法

3D 隧道里，你是人类游泳选手，一路吃、一路喷：

1. **臭水大坝** —— 教学关：认食物、认障碍、认净化网。
2. **暗流生鲜市场** —— 对手更多更快，障碍更密。
3. **马桶神殿** —— 终点是「抽水马桶大帝」：它吸气时往回游对抗吸力，张嘴时对准嘴部喷屎才掉血。

**核心取舍**：吃 = 粪能（燃料）+ 体型。体型越大喷射推力越强，但左右/上下更笨重、碰撞体积更大。
所以「无脑吃」和「无脑喷」都不行——**吃一口，喷一口，边吃边喷才是食神**。

- 连吃有倍率（最高 ×3），连击会断。
- 特殊食物：益生菌回血 / 老酸奶立刻满能 / 泻药胶囊 = 3 秒超载喷射。
- 障碍：礁石掉血、电鳗会巡逻扑咬、净化网持续抽粪能、垃圾减速、Boss 冲水弹。
- 结算按「用时 / 标准时间」给评级：**真·国产3A > S > A > B > C**。
- **双视角**：`C` 键在「近景追尾」和「远景全身」之间平滑切换，远景能看清整个泳姿和水面风景。
- **喷射会把屎溅到屏幕上**：屏幕空间脏污层会留下污渍并往下淌，过几秒淡掉。

| 关卡 | 画面 |
|---|---|
| 臭水大坝 | ![臭水大坝](screenshots/02-play-sewer.png) |
| 暗流生鲜市场 | ![生鲜市场](screenshots/08-play-reef.png) |
| 马桶神殿 | ![马桶神殿](screenshots/09-play-abyss.png) |

| 选手自定义 | 喷射瞬间（炸裂） |
|---|---|---|
| ![选手配置](screenshots/13-customize.png) | ![喷射](screenshots/11-spray.png) |

| Boss 登场 | Boss 战 |
|---|---|
| ![Boss登场](screenshots/03-boss-intro.png) | ![Boss战](screenshots/12-boss-fight.png) |
|---|---|
| ![喷射](screenshots/11-spray.png) | ![Boss登场](screenshots/03-boss-intro.png) |

| Boss 战 | Boss 冲水 |
|---|---|
| ![Boss战](screenshots/12-boss-fight.png) | ![冲水](screenshots/10-boss-down.png) |

| 结算 | 通关 |
|---|---|
| ![结算](screenshots/04-results.png) | ![通关](screenshots/07-victory.png) |

## 这游戏「3A」在哪（自封）

- 3D 追尾视角、三套主题隧道、程序化人物/食物/马桶神像；
- 喷射冲击波 + 污物块 + 气泡云 + 震屏 + FOV 拉伸的「炸裂」反馈；
- 实时合成的 BGM（竞速三首 + Boss 曲）与 20 多种音效，全部代码生成；
- 伪加载页、电影化 Boss 登场、评级结算、排行榜、三关战役。

## 技术

| 项 | 说明 |
|---|---|
| 依赖 | three.js r149（已 vendor，唯一第三方库） |
| 渲染 | WebGL，逻辑分辨率 1600×900，雾/动态光/程序化贴图 |
| 音频 | WebAudio 振荡器/噪声实时合成 |
| 逻辑 | 固定步长 1/60 s，3D 隧道坐标（x 前进 / y 垂直 / z 左右） |
| 架构 | ES module + 事件驱动：sim 发 `game.events`，渲染/音频/UI 各自消费 |

## 打包发给别人

```bash
npm run build      # 生成单文件 HTML + zip
```

| 产物 | 用途 |
|---|---|
| `dist/粪涌向前.html` | 单文件版（约 830KB，three.js 已内联），双击即玩 |
| `dist/粪涌向前-发给朋友.zip` | 分享包：HTML + 中文玩法说明 |
| `dist/share/` | 拖到 Netlify Drop / GitHub Pages 得到网址，手机也能玩 |

局域网分享（同一 Wi-Fi）：`python3 scripts/serve.py 8123 0.0.0.0`，把打印出来的 `http://192.168.x.x:8123/` 发给朋友。

## 开发与验证

```bash
node test/smoke.mjs          # 模拟层冒烟测试（9 条，3D 版）
node scripts/playtest.mjs    # bot 自动试玩三关：用时/评级/受击/喷射升数
node scripts/verify.mjs      # 无头 Chrome 集成验证 + 截图（当前 50 项）
node scripts/build.mjs       # 打包单文件
```

调试入口（URL 参数）：

```
?fast=1&screen=title            标题页
?fast=1&screen=play&level=1     直接进第 2 关
?fast=1&screen=boss             直接进 Boss 战
?fast=1&screen=results          结算界面
?fast=1&screen=play&sim=600     先空跑 600 帧再截图（HUD 有数据）
?quality=low                    低画质
?mute=1                         静音
```

### 目录

```
index.html / styles.css      舞台与全局样式（加载 vendor/three.min.js）
vendor/three.min.js          three.js r149 UMD（全局 THREE）
src/main.js                  主循环、场景机、模块集成
src/config.js                手感/配色/隧道数值
src/levels.js                三关与食物图鉴数据
src/sim.js                   3D 物理、吃喷、对手 AI、障碍、Boss
src/render3d.js              Three.js 场景/人类角色/隧道/Boss
src/vfx3d.js                 粒子/冲击波/爆炸特效
src/audio.js                 程序化 BGM 与音效
src/ui.js + ui.css           启动/标题/HUD/暂停/结算/胜负界面
docs/ARCH.md                 3D 版接口契约（开发者看）
screenshots/                 成品截图
dist/                        打包产物
test/ scripts/               测试、自动试玩、无头验证、开发服务器
```

## 已知限制

- 需要支持 WebGL 的浏览器（Chrome/Edge/Safari 均可）；老旧设备可能掉帧，用 `?quality=low` 降级。
- 音频需要一次点击/按键才能解锁。
- 无存档：刷新即从第一关开始。
- 本作纯属玩梗，不对应任何真实人物、机构或下水道系统。
