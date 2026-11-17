// 关卡与食物内容表 —— 数据驱动（Lead 维护内容设计）。
// 所有食物/关卡数值都在这里，sim.js 只消费，不硬编码。

/**
 * 食物图鉴
 * fuel   : 吃下去回多少粪能
 * bulk   : 长多少体型（默认取 PHYS.EAT_BULK）
 * points : 基础分
 * r      : 半径（也决定碰撞与画面大小）
 * shape  : 渲染用的形状提示 round|blob|can|cup|slice|carton
 * tier   : 1 常见 / 2 稀有 / 3 传说
 * special: 特殊效果（可选）'overdrive' 超载 | 'heal' 回血 | 'power' 立刻满能
 */
export const FOODS = {
  hotpot:   { id: 'hotpot',   name: '麻辣火锅', short: '火锅', fuel: 26, bulk: 0.030, points: 120, r: 30, color: '#ff5a3c', color2: '#ffd76a', shape: 'blob',  tier: 1 },
  luosifen: { id: 'luosifen', name: '螺蛳粉',   short: '螺蛳粉', fuel: 30, bulk: 0.034, points: 160, r: 28, color: '#c8ff4a', color2: '#6a8f1f', shape: 'cup',   tier: 1 },
  choudoufu:{ id: 'choudoufu',name: '臭豆腐',   short: '臭豆腐', fuel: 18, bulk: 0.022, points: 90,  r: 24, color: '#ffb347', color2: '#7a4a2a', shape: 'slice', tier: 1 },
  durian:   { id: 'durian',   name: '榴莲',     short: '榴莲',   fuel: 34, bulk: 0.055, points: 220, r: 34, color: '#e8d24a', color2: '#8a7a1f', shape: 'blob',  tier: 2 },
  leekbox:  { id: 'leekbox',  name: '韭菜盒子', short: '韭菜盒', fuel: 16, bulk: 0.018, points: 80,  r: 22, color: '#b7ff6a', color2: '#d9c27a', shape: 'blob',  tier: 1 },
  feichang: { id: 'feichang', name: '卤肥肠',   short: '肥肠',   fuel: 24, bulk: 0.026, points: 110, r: 26, color: '#d99b6a', color2: '#7a4a2a', shape: 'round', tier: 1 },
  pidan:    { id: 'pidan',    name: '皮蛋',     short: '皮蛋',   fuel: 12, bulk: 0.014, points: 60,  r: 20, color: '#5a6b4a', color2: '#20261a', shape: 'slice', tier: 1 },
  hula:     { id: 'hula',     name: '麻辣烫',   short: '麻辣烫', fuel: 22, bulk: 0.024, points: 100, r: 26, color: '#ff8b3d', color2: '#c2251b', shape: 'cup',   tier: 1 },
  surstrom: { id: 'surstrom', name: '鲱鱼罐头', short: '鲱鱼罐', fuel: 40, bulk: 0.062, points: 260, r: 30, color: '#c7d3d9', color2: '#6f7f88', shape: 'can',   tier: 2 },
  boba:     { id: 'boba',     name: '珍珠奶茶', short: '奶茶',   fuel: 20, bulk: 0.040, points: 130, r: 26, color: '#e6c9a8', color2: '#3b2416', shape: 'cup',   tier: 1 },
  xigua:    { id: 'xigua',    name: '冰西瓜',   short: '西瓜',   fuel: 14, bulk: 0.016, points: 70,  r: 30, color: '#ff5470', color2: '#2a7a3a', shape: 'slice', tier: 1 },
  chouguei: { id: 'chouguei', name: '臭鳜鱼',   short: '臭鳜鱼', fuel: 32, bulk: 0.038, points: 190, r: 30, color: '#a9b7a0', color2: '#4a5a44', shape: 'round', tier: 2 },
  soggy:    { id: 'soggy',    name: '泔水桶',   short: '泔水',   fuel: 46, bulk: 0.070, points: 320, r: 36, color: '#8a7a4a', color2: '#3b2e1a', shape: 'round', tier: 3 },
  probiotic:{ id: 'probiotic',name: '益生菌',   short: '益生菌', fuel: 10, bulk: 0.000, points: 100, r: 22, color: '#7affd6', color2: '#1fa88a', shape: 'carton', tier: 2, special: 'heal' },
  yogurt:   { id: 'yogurt',   name: '老酸奶',   short: '酸奶',   fuel: 10, bulk: 0.005, points: 90,  r: 22, color: '#f7f1e0', color2: '#7ac8ff', shape: 'cup',   tier: 2, special: 'power' },
  laxative: { id: 'laxative', name: '泻药胶囊', short: '泻药',   fuel: 60, bulk: 0.010, points: 60,  r: 20, color: '#ff7ac8', color2: '#7a4aff', shape: 'carton', tier: 3, special: 'overdrive' },
};

export const FOOD_LIST = Object.values(FOODS);

/** 关卡主题 id（render.js 按这个选背景画法）：sewer | reef | abyss */
export const LEVELS = [
  {
    id: 'sewer',
    index: 0,
    name: '臭水大坝',
    enName: 'THE GREAT STINK DAM',
    theme: 'sewer',
    accent: '#b7ff6a',
    fogColor: 'rgba(58,74,38,.45)',
    objective: '游到闸口，吃够喷够，别被净化网吸干',
    tagline: '第一泡，总是最猛的。',
    length: 26000,
    parTime: 38,
    water: { top: 132, bottom: 838 },
    surfaceY: 250,
    bgm: 'race1',
    seed: 20261111,
    foodRate: 1 / 108,        // 每 108px 生成一个食物的概率基准
    foodTable: [
      { type: 'hotpot', weight: 10 }, { type: 'luosifen', weight: 10 },
      { type: 'choudoufu', weight: 14 }, { type: 'leekbox', weight: 10 },
      { type: 'feichang', weight: 9 }, { type: 'pidan', weight: 8 },
      { type: 'hula', weight: 8 }, { type: 'xigua', weight: 7 },
      { type: 'boba', weight: 6 }, { type: 'durian', weight: 3 },
      { type: 'yogurt', weight: 2 }, { type: 'probiotic', weight: 2 },
      { type: 'laxative', weight: 1 },
    ],
    hazardTable: [
      { type: 'rock', weight: 10, density: 1 / 520 },
      { type: 'filter', weight: 8, density: 1 / 900 },
      { type: 'trash', weight: 9, density: 1 / 620 },
      { type: 'eel', weight: 3, density: 1 / 1600 },
    ],
    rivalNames: ['河童老张', '水猴子阿强'],
    rivalSkill: 0.88,
    boss: null,
    intro: [
      '市政公告：三号臭水大坝因降雨过量，库存告急。',
      '你的任务：吃空沿途一切，用最猛烈的喷射冲过闸口。',
    ],
    tip: '吃得越多，喷得越猛，但身子也更沉。空的粪能条 = 喷不动。',
  },
  {
    id: 'reef',
    index: 1,
    name: '暗流生鲜市场',
    enName: 'MIDNIGHT SEAFOOD MARKET',
    theme: 'reef',
    accent: '#ff7ac8',
    fogColor: 'rgba(40,80,96,.38)',
    objective: '穿过生鲜市场暗流，抢在对手前头抵达出口',
    tagline: '这里的海鲜，比你还臭。',
    length: 32000,
    parTime: 46,
    water: { top: 132, bottom: 838 },
    surfaceY: 235,
    bgm: 'race2',
    seed: 77123,
    foodRate: 1 / 100,
    foodTable: [
      { type: 'luosifen', weight: 10 }, { type: 'chouguei', weight: 9 },
      { type: 'surstrom', weight: 6 }, { type: 'hotpot', weight: 9 },
      { type: 'hula', weight: 8 }, { type: 'feichang', weight: 8 },
      { type: 'boba', weight: 7 }, { type: 'durian', weight: 5 },
      { type: 'soggy', weight: 2 }, { type: 'yogurt', weight: 2 },
      { type: 'probiotic', weight: 2 }, { type: 'laxative', weight: 1 },
    ],
    hazardTable: [
      { type: 'eel', weight: 12, density: 1 / 700 },
      { type: 'rock', weight: 8, density: 1 / 700 },
      { type: 'trash', weight: 10, density: 1 / 560 },
      { type: 'filter', weight: 8, density: 1 / 1000 },
    ],
    rivalNames: ['鲶鱼精翠花', '电鳗哥', '水鬼老王'],
    rivalSkill: 0.97,
    boss: null,
    intro: [
      '午夜两点，生鲜市场下水道准时开闸。',
      '本次对手：鲶鱼精翠花、电鳗哥，还有一位不肯透露姓名的水鬼。',
    ],
    tip: '连吃能叠倍率；但别一头撞进净化网——它会抽干你的粪能。',
  },
  {
    id: 'abyss',
    index: 2,
    name: '马桶神殿',
    enName: 'TEMPLE OF THE TOILET EMPEROR',
    theme: 'abyss',
    accent: '#ffd76a',
    fogColor: 'rgba(52,32,74,.50)',
    objective: '喷穿抽水马桶大帝，夺回下水道王座',
    tagline: '万物终将归于马桶。',
    length: 24000,
    parTime: 52,
    water: { top: 132, bottom: 838 },
    surfaceY: 265,
    bgm: 'race3',
    seed: 995511,
    foodRate: 1 / 96,
    foodTable: [
      { type: 'soggy', weight: 6 }, { type: 'surstrom', weight: 8 },
      { type: 'chouguei', weight: 9 }, { type: 'hotpot', weight: 8 },
      { type: 'luosifen', weight: 8 }, { type: 'durian', weight: 6 },
      { type: 'feichang', weight: 7 }, { type: 'boba', weight: 6 },
      { type: 'yogurt', weight: 3 }, { type: 'probiotic', weight: 3 },
      { type: 'laxative', weight: 2 },
    ],
    hazardTable: [
      { type: 'rock', weight: 8, density: 1 / 640 },
      { type: 'filter', weight: 10, density: 1 / 820 },
      { type: 'eel', weight: 8, density: 1 / 1000 },
      { type: 'trash', weight: 8, density: 1 / 600 },
    ],
    rivalNames: ['河童老张', '鲶鱼精翠花'],
    rivalSkill: 1.0,
    boss: {
      kind: 'toilet',
      name: '抽水马桶大帝',
      enName: 'THE TOILET EMPEROR',
      x: 21600,
      y: 470,
      triggerX: 20400,
      hpMax: 480,
      mouth: { dx: -190, dy: 30, r: 74 },
      hitRange: 520,
      damagePerSec: 46,
      phaseTime: { idle: 1.2, suck: 2.8, rain: 3.2, jets: 3.0 },
      dropInterval: 2.0,
      taunts: [
        '你吃的，都是我冲下去的。',
        '跪下，接受冲水。',
        '下水道的王，只有一个。',
      ],
    },
    intro: [
      '下水道的尽头，供奉着一尊会呼吸的马桶。',
      '它吞掉了所有前任食神。现在，轮到你了。',
    ],
    tip: 'Boss 吸气时按住 ← 往回游；它张嘴时对着嘴喷屎才算伤害。',
  },
];


/** 新手教程关：短、安全、食物多，用来教操作（不进战役） */
export const TUTORIAL = {
  id: 'tutorial',
  index: -1,
  tutorial: true,
  name: '新手池',
  enName: 'TUTORIAL POOL',
  theme: 'sewer',
  accent: '#b7ff6a',
  fogColor: 'rgba(58,74,38,.45)',
  objective: '跟着提示走一遍：游动、吃东西、喷射、换气、切视角',
  tagline: '先别急着吃，先学会换气。',
  length: 7200,
  parTime: 45,
  water: { top: 132, bottom: 838 },
  surfaceY: 250,
  bgm: 'race1',
  seed: 424242,
  foodRate: 1 / 100,
  foodTable: [
    { type: 'hotpot', weight: 10 }, { type: 'choudoufu', weight: 14 },
    { type: 'leekbox', weight: 12 }, { type: 'pidan', weight: 10 },
    { type: 'xigua', weight: 10 }, { type: 'boba', weight: 8 },
    { type: 'yogurt', weight: 3 }, { type: 'probiotic', weight: 3 },
    { type: 'laxative', weight: 2 },
  ],
  hazardTable: [],
  rivalNames: [],
  rivalSkill: 0.6,
  boss: null,
  intro: [
    '欢迎来到新手池。没有对手，没有礁石，只有你和一池子吃的。',
    '跟着画面上的提示做一遍，就算出师。',
  ],
  tip: '按 C 切视角，按 P 暂停；贴水面会自动换气。',
};

/** v4.0 横版冲刺：3 张 60 秒关卡 */
export const SPRINT_LEVELS = [
  {
    id: 'sprint-sewer', index: -1, sprint: true,
    name: '排污主管道', enName: 'MAIN SEWER PIPE',
    theme: 'sewer', accent: '#ffd76a', fogColor: 'rgba(58,74,38,.45)',
    objective: '60 秒内游得越远越好；喷得越快，屏幕越脏',
    tagline: '下水道第一段：主管道。又宽又脏，冲就完了。',
    length: 90000, parTime: 60, sprintTime: 60, target: 3000,
    water: { top: 132, bottom: 838 }, surfaceY: 250, bgm: 'race1', seed: 90210,
    foodRate: 1 / 85,
    foodTable: [{ type: 'hotpot', weight: 10 }, { type: 'luosifen', weight: 10 }, { type: 'choudoufu', weight: 12 }, { type: 'leekbox', weight: 10 }, { type: 'pidan', weight: 8 }, { type: 'boba', weight: 8 }, { type: 'xigua', weight: 8 }, { type: 'yogurt', weight: 3 }],
    hazardTable: [
      { type: 'rock', weight: 40, density: 1 / 240 },
      { type: 'mine', weight: 16, density: 1 / 900 },
      { type: 'gate', weight: 12, density: 1 / 1500 },
      { type: 'filter', weight: 14, density: 1 / 800 },
      { type: 'trash', weight: 18, density: 1 / 700 },
    ],
    boostEvery: 4200, boostCount: 12,
    rivalNames: [], boss: null,
    intro: ['60 秒，能游多远游多远。', '喷得越狠越快，但屏幕会被屎糊住；上浮换气能擦屏。'],
    tip: '加速带穿过会直接加速，不用喷也能冲。',
  },
  {
    id: 'sprint-reef', index: -1, sprint: true,
    name: '生鲜市场下水口', enName: 'MARKET DRAIN',
    theme: 'reef', accent: '#6ff3ff', fogColor: 'rgba(20,60,80,.45)',
    objective: '60 秒内游得越远越好；喷得越快，屏幕越脏',
    tagline: '下水道第二段：市场下水口。鱼腥味混着屎味。',
    length: 90000, parTime: 60, sprintTime: 60, target: 3400,
    water: { top: 132, bottom: 838 }, surfaceY: 235, bgm: 'race2', seed: 51244,
    foodRate: 1 / 95,
    foodTable: [{ type: 'luosifen', weight: 12 }, { type: 'surstrom', weight: 6 }, { type: 'chouguei', weight: 10 }, { type: 'choudoufu', weight: 10 }, { type: 'pidan', weight: 8 }, { type: 'boba', weight: 8 }, { type: 'xigua', weight: 8 }, { type: 'probiotic', weight: 3 }],
    hazardTable: [
      { type: 'eel', weight: 20, density: 1 / 500 },
      { type: 'filter', weight: 22, density: 1 / 520 },
      { type: 'mine', weight: 18, density: 1 / 800 },
      { type: 'gate', weight: 14, density: 1 / 1400 },
      { type: 'trash', weight: 14, density: 1 / 700 },
    ],
    boostEvery: 3600, boostCount: 14,
    rivalNames: [], boss: null,
    intro: ['第二张冲刺：鱼比你先到终点。'],
    tip: '电鳗会提前亮红灯，看见就别喷了。',
  },
  {
    id: 'sprint-abyss', index: -1, sprint: true,
    name: '神殿马桶井', enName: 'TEMPLE MANHOLE',
    theme: 'abyss', accent: '#a98bff', fogColor: 'rgba(50,20,60,.5)',
    objective: '60 秒内游得越远越好；喷得越快，屏幕越脏',
    tagline: '下水道第三段：神殿马桶井。直通马桶大帝的坑位。',
    length: 90000, parTime: 60, sprintTime: 60, target: 3800,
    water: { top: 132, bottom: 838 }, surfaceY: 265, bgm: 'race3', seed: 777001,
    foodRate: 1 / 105,
    foodTable: [{ type: 'durian', weight: 12 }, { type: 'surstrom', weight: 10 }, { type: 'soggy', weight: 6 }, { type: 'laxative', weight: 5 }, { type: 'chouguei', weight: 10 }, { type: 'boba', weight: 8 }, { type: 'yogurt', weight: 3 }],
    hazardTable: [
      { type: 'mine', weight: 26, density: 1 / 620 },
      { type: 'gate', weight: 22, density: 1 / 900 },
      { type: 'rock', weight: 24, density: 1 / 700 },
      { type: 'filter', weight: 16, density: 1 / 900 },
    ],
    boostEvery: 3000, boostCount: 16,
    rivalNames: [], boss: null,
    intro: ['最后一张：神殿的闸门会夹人。'],
    tip: '闸门上下移动，等它升起来再穿。',
  },
];
export const SPRINT = SPRINT_LEVELS[0];

export const getLevel = (i) => LEVELS[Math.max(0, Math.min(LEVELS.length - 1, i | 0))];
export const levelCount = () => LEVELS.length;
