// 打包脚本：把所有 ES module + CSS 内联成一个可双击打开的单文件 HTML。
// 用法：node scripts/build.mjs
// 产物：dist/粪涌向前.html（中文名，方便直接发） + dist/FenYongXiangQian.html（ASCII 名，防乱码）
//
// 原理：模块语法只用了「单行 import {a,b} from './x.js'」和「export const/function」，
// 所以用一个小打包器把它们包进 CommonJS 风格的小加载器，避免引入 esbuild 等构建依赖。
import { readFileSync, writeFileSync, mkdirSync, rmSync, statSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(new URL('.', import.meta.url)));
const SRC = join(ROOT, 'src');
const DIST = join(ROOT, 'dist');
const BUILD_DIR = join(DIST, 'share');

const MODULES = ['util', 'config', 'levels', 'quiz', 'vfx3d', 'render3d', 'splat', 'audio', 'input', 'sim', 'titleAttract', 'ui', 'main'];

function transformModule(name) {
  const raw = readFileSync(join(SRC, `${name}.js`), 'utf8');
  const exportsList = [];
  let body = raw;

  // import { a, b as c } from './x.js'  ->  const { a, b: c } = __req('x');
  body = body.replace(/^import\s*\{([^}]+)\}\s*from\s*['"]\.\/([\w.-]+\.js)['"];?/gm, (_m, names, file) => {
    const id = file.replace(/\.js$/, '');
    const list = names.split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
      const parts = s.split(/\s+as\s+/);
      return parts.length > 1 ? `${parts[0].trim()}: ${parts[1].trim()}` : s;
    }).join(', ');
    return `const { ${list} } = __req(${JSON.stringify(id)});`;
  });

  // export const/let/var/function/class Foo  ->  去掉 export，并登记导出
  body = body.replace(/^export\s+(const|let|var|function|async\s+function|class)\s+([A-Za-z_$][\w$]*)/gm, (_m, kind, ident) => {
    exportsList.push(ident);
    return `${kind} ${ident}`;
  });

  // export { a, b as c };  （当前没有，但留个兼容）
  body = body.replace(/^export\s*\{([^}]+)\}\s*;?/gm, (_m, names) => {
    for (const item of names.split(',')) {
      const parts = item.trim().split(/\s+as\s+/);
      if (!parts[0]) continue;
      exportsList.push(parts[1]?.trim() || parts[0].trim());
    }
    return '';
  });

  if (/^export\s/m.test(body)) throw new Error(`[${name}] 还有没处理的 export 语句，请更新打包脚本`);

  const epilogue = exportsList.map((n) => `  __exp.${n} = ${n};`).join('\n');
  return `__mods[${JSON.stringify(name)}] = function (__exp, __req) {\n${body.trim()}\n${epilogue}\n};`;
}

function buildGameJs() {
  return `/* 《粪涌向前》DEEP SEA DELUGE —— 单文件构建产物（由 scripts/build.mjs 生成，勿手改） */
(function () {
  'use strict';
  var __mods = {};
  var __cache = {};
  function __req(id) {
    if (__cache[id]) return __cache[id];
    var exp = {};
    __cache[id] = exp;
    __mods[id](exp, __req);
    return exp;
  }

${MODULES.map(transformModule).join('\n\n')}

  __req('main');
})();`;
}

/* ------------------------------ 组装 HTML ------------------------------ */
let html = readFileSync(join(ROOT, 'index.html'), 'utf8');
const css = [
  readFileSync(join(ROOT, 'styles.css'), 'utf8'),
  readFileSync(join(SRC, 'ui.css'), 'utf8'),
].join('\n\n/* ===================== src/ui.css ===================== */\n\n');

html = html.replace(/<link rel="preconnect"[^>]*>\s*/g, '');
html = html.replace(/<link[^>]*href="\.\/styles\.css"[^>]*>\s*/g, `<!-- 全局样式（构建时内联） -->\n<style>\n${readFileSync(join(ROOT, 'styles.css'), 'utf8')}\n</style>\n`);
html = html.replace(/<link[^>]*href="\.\/src\/ui\.css"[^>]*>\s*/g, `<!-- UI 皮肤（构建时内联） -->\n<style>\n${readFileSync(join(SRC, 'ui.css'), 'utf8')}\n</style>\n`);
html = html.replace(
  /<script src="\.\/vendor\/three\.min\.js"><\/script>/,
  `<script>\n${readFileSync(join(ROOT, 'vendor', 'three.min.js'), 'utf8')}\n</script>`,
);
html = html.replace(
  /<script type="module" src="\.\/src\/main\.js"><\/script>/,
  `<script>\n${buildGameJs()}\n</script>`,
);
html = html.replace('<title>粪涌向前 · DEEP SEA DELUGE</title>', '<title>粪涌向前 · DEEP SEA DELUGE（单文件版）</title>');

if (html.includes('./src/') || html.includes('./styles.css')) {
  throw new Error('构建失败：HTML 里还有没内联的资源引用');
}

rmSync(DIST, { recursive: true, force: true });
mkdirSync(BUILD_DIR, { recursive: true });

/** 分享落点页：朋友点开链接 → 先看到一张"糊了一脸的标题"预览 + 开始玩按钮 + 说明入口 */
const sharePage = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
<meta name="theme-color" content="#05060a" />
<title>粪涌向前 · DEEP SEA DELUGE</title>
<meta property="og:title" content="粪涌向前 DEEP SEA DELUGE" />
<meta property="og:description" content="国产3A喷屎游泳竞速。一进游戏就有人窜稀喷你一脸，糊了还能擦。开声音服用效果更佳。" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    min-height: 100vh; display: grid; place-items: center; background: #05060a; color: #f4efe3;
    font-family: "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, sans-serif;
    padding: 24px; background-image: radial-gradient(120% 80% at 50% 0%, #16211a 0%, #05060a 60%);
  }
  .card { width: min(720px, 100%); }
  .kicker { color: #ffd76a; letter-spacing: .3em; font-size: 13px; }
  h1 {
    font-family: "Songti SC", "STSong", "SimSun", serif; font-weight: 900; font-size: clamp(56px, 12vw, 108px);
    line-height: 1.02; letter-spacing: .06em; margin: 10px 0 6px;
    background: linear-gradient(180deg, #fffaea 0%, #ffd76a 40%, #d3a03a 72%, #7d5713 100%);
    -webkit-background-clip: text; background-clip: text; color: transparent;
  }
  .en { color: rgba(255, 215, 106, .6); letter-spacing: .4em; font-size: 14px; }
  .pitch { margin-top: 22px; line-height: 1.9; color: rgba(244, 239, 227, .8); font-size: 16px; }
  .pitch b { color: #ffd76a; }
  .btns { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 28px; }
  a.btn {
    display: inline-block; padding: 14px 28px; text-decoration: none; color: #171004; font-weight: 700;
    background: linear-gradient(180deg, #ffe7a3, #ffd76a); letter-spacing: .06em;
    clip-path: polygon(0 0, calc(100% - 12px) 0, 100% 12px, 100% 100%, 12px 100%, 0 calc(100% - 12px));
  }
  a.link { color: rgba(244, 239, 227, .7); font-size: 14px; align-self: center; }
  .tips { margin-top: 26px; font-size: 13px; line-height: 1.8; color: rgba(244, 239, 227, .45); }
  .tips kbd { border: 1px solid rgba(255, 215, 106, .4); padding: 1px 6px; border-radius: 3px; color: #ffd76a; }
</style>
</head>
<body>
  <div class="card">
    <div class="kicker">国产3A · 喷屎游泳竞速</div>
    <h1>粪涌向前</h1>
    <div class="en">DEEP SEA DELUGE</div>
    <p class="pitch">
      一进游戏就<b>有人窜稀喷你一脸</b> —— 1.9 秒怼到镜头，糊满屏幕，标题砸下来；
      之后每隔几秒再来一发，每发来路、形状、台词都不重样。糊了可以<b>擦一把</b>。<br />
      吃，就是一切。吃得越多，喷得越炸，也越沉。
    </p>
    <div class="btns">
      <a class="btn" href="./FenYongXiangQian.html">开始玩</a>
      <a class="link" href="./HOW-TO-PLAY.txt">怎么玩（说明）</a>
    </div>
    <p class="tips">
      建议用电脑 Chrome / Edge 打开，<b>开声音</b>。第一次玩先点标题页的「新手教程」，约 30 秒出师。<br />
      操作：<kbd>←</kbd><kbd>→</kbd> 走位 · <kbd>空格</kbd> 喷射 · <kbd>C</kbd> 切视角 · <kbd>P</kbd> 暂停 · <kbd>M</kbd> 静音
    </p>
  </div>
</body>
</html>`;

const playerGuide = `《粪涌向前》DEEP SEA DELUGE —— 玩家说明
========================================

怎么玩：
  双击 FenYongXiangQian.html，用 Chrome / Edge / Safari 打开即可（不需要装任何东西、不需要联网）。

操作（3D 第三人称追尾视角）：
  自动前进 ............. 不用按方向键，角色自己往前游
  方向键 / WASD ....... 左右走位 + 上浮下潜
  按住空格 ............ 喷射加速（吃掉食物回“粪能”，喷得越猛画面越炸）
  C ................... 切换视角（近景追尾 / 远景全身 / 第一人称泳镜 / 侧视横版）
  P / Esc ............. 暂停
  M ................... 静音
  F ................... 全屏

裤衩子：
  喷射会磨裤衩子，喷久了会破洞、最后喷飞（打码）。每关重置；
  游完的结算页会出一份「裤衩子报告」：原味出厂 / 微瑕不议价 / 伊拉克战损版 / 开裆通风限定款 / 光腚战神。

换气：
  人是游泳的，得换气。贴近水面会自动抬头换气、氧气条（HUD 左上的 O₂）会回满；
  潜太深会耗氧，氧气耗尽会掉血。水面附近飘着很多食物，边吃边换气。

有两种玩法：
  「勇闯下水道」：横版侧视，60 秒比距离；喷得越快屏幕越脏，上浮换气能擦屏。
    三段下水道：排污主管道 / 生鲜市场下水口 / 神殿马桶井，各有最好成绩。
  「开始游戏」：三关战役 + 新手教程 + 关间进化词条。

第一次玩：
  标题页点「新手教程」→ 跟着卡片提示走一遍（左右、吃、喷射、换气、切视角、冲线），
  约 30 秒出师，然后再点「开始游戏」进正式战役。

选手自定义：
  开始游戏后先进入「选手配置」：
    人种/肤色（白皙/小麦/古铜/深棕）
    发色（黑/棕/金/红/银）
    泳帽、泳裤颜色
    泳姿（自由泳/蛙泳/蝶泳/仰泳/狗刨）
  不同泳姿手感略有差异：自由泳均衡、蛙泳转向灵活、蝶泳喷射最猛、仰泳巡航快、狗刨灵活但慢。
  设置会自动记住（下次打开还是你上次选的样子）。

喷射的时候，屎会真的溅到「屏幕/镜头」上，过几秒会自己往下淌掉。

进化词条（代替原来的随机道具）：
  每关结束后「三选一」进化，词条本局永久叠加；都不要就换 300 分。
    🚀 窜天炮：喷射推力 +18% / 级
    🌊 滑水：巡航速度 +8% / 级
    🛢 大粪量：喷射耗粪 -25% / 级
    🍽 大胃王：吃食物得分 +20% / 级
    🫁 铁肺：氧气上限 +25、回氧 +30% / 级
    🧲 磁铁鼻：附近食物自动吸过来
    🛡 防溅皮：受击伤害 -30% / 级

玩法：
  吃食物 = 回粪能 + 涨体型。体型越大喷得越猛、最高速越高，但游得更慢、更容易被吸走。
  1 → 臭水大坝   2 → 暗流生鲜市场   3 → 马桶神殿（Boss 战）
  Boss 吸气时按住“←”往回游，它张嘴时对着嘴喷，才掉血。

一进游戏会先被糊一脸（这是故意的）：
  标题页一进来，下水道里就有一泡大屎朝你冲过来 —— 1.9 秒怼到镜头，
  屏幕糊满、标题从天上砸下来，后面还会隔几秒再来一发，每发的来路/形状/台词都不一样。
  糊完之后右上角会写「#07 · 从左墙横插过来 · 螺旋」，右下角有「✋ 擦一把」可以抹一下视线。
  不想看就按 Enter / 点「开始游戏」，进游戏后就不再糊屏。

常见问题：
  · 打不开 / 白屏：换 Chrome 或 Edge 打开；Safari 也可以。
  · 没声音：先点一下画面或按任意键（浏览器要求先交互才允许放声音）。
  · 手机上：把 html 文件发到手机用浏览器打开也可以玩，但触屏手感一般；更推荐用电脑。

祝吃得开心，喷得尽兴。
`;

// 更新说明：docs/RELEASE-NOTES-v*.md 里版本号最大的那份，打进分享包（ASCII 名，防乱码）
let notesPath = null;
try {
  const notes = readdirSync(join(ROOT, 'docs')).filter((f) => /^RELEASE-NOTES-v[\d.]+/i.test(f) && f.endsWith('.md'));
  notes.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  if (notes.length) notesPath = join(ROOT, 'docs', notes[0]);
} catch { /* 没有 docs 目录就算了 */ }

const single = html;
writeFileSync(join(DIST, '粪涌向前.html'), single);
writeFileSync(join(DIST, 'FenYongXiangQian.html'), single);
writeFileSync(join(BUILD_DIR, 'FenYongXiangQian.html'), single);
writeFileSync(join(BUILD_DIR, 'index.html'), sharePage); // Netlify Drop / GitHub Pages：落地页链接
writeFileSync(join(BUILD_DIR, 'HOW-TO-PLAY.txt'), '\ufeff' + playerGuide, 'utf8');
if (notesPath) writeFileSync(join(BUILD_DIR, 'RELEASE-NOTES.md'), readFileSync(notesPath, 'utf8'), 'utf8');

// 打成 zip（ASCII 文件名，Windows 解压不乱码）
const zipPath = join(DIST, '粪涌向前-发给朋友.zip');
try {
  const zipFiles = [join(BUILD_DIR, 'FenYongXiangQian.html'), join(BUILD_DIR, 'HOW-TO-PLAY.txt')];
  if (notesPath) zipFiles.push(join(BUILD_DIR, 'RELEASE-NOTES.md'));
  execFileSync('zip', ['-q', '-j', zipPath, ...zipFiles]);
  console.log(`✓ dist/粪涌向前-发给朋友.zip      ${(statSync(zipPath).size / 1024).toFixed(0)} KB`);
} catch (e) {
  console.log('! zip 打包跳过（系统没有 zip 命令）:', e.message);
}

const kb = (n) => `${(n / 1024).toFixed(0)} KB`;
console.log(`✓ dist/粪涌向前.html              ${kb(Buffer.byteLength(single))}`);
console.log(`✓ dist/FenYongXiangQian.html      ${kb(Buffer.byteLength(single))}`);
console.log(`✓ dist/share/FenYongXiangQian.html`);
console.log(`✓ dist/share/index.html            分享落点页（拖到 Netlify Drop 就把这个目录变成网址）`);
console.log(`✓ dist/share/HOW-TO-PLAY.txt`);
