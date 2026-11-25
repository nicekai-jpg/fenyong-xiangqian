// ============================================================================
// quiz.js —— 「下水道拷问」题库（纯数据，零依赖）
//
// 设计要点（见 docs/设计-拷问.md）：
//   1. 每题自带两套结果：yes（我承认）/ no（我不认），奖励惩罚**不固定绑在承认上**，
//      玩家没法靠背口诀通关，只能凭胆。
//   2. 结果全部是「即时效果」，同帧生效，不引新的持续状态。
//   3. 同一个存档出过的题不再出现（localStorage 记 used 池）。
//
//   4. 带 action 字段的是「动作题」：不选答案，得用鼠标真把那坨东西擦掉，
//      擦干净 = 承认（yes），擦不干净/放弃/超时 = 不认（no）。
//
// 结果字段（四个全填，由 main.js 的 applyPunish 执行）：
//   fuel   粪能增减（正加负减，单位同 FUEL_MAX=100）
//   hp     血量增减（单位同 HP_MAX=100）
//   filth  屏幕屎渍增减（0~100 的百分比，正数=糊屏）
//   splash 是否被喷一脸（画面特效）
// ============================================================================

/** 每题：id / q（问题）/ hot（问题里高亮的脏词片段，可空）/ yes / no / tag（结算统计用） */
export const QUIZ = [
  /* ── 一档：舌头 / 嘴（比「手抠 + 舔手」更脏一档） ── */
  {
    id: 'tongue-wipe',
    q: '擦屁股最后一下没纸了，你是不是伸出舌头，直接把那一圈舔干净？',
    hot: '伸出舌头',
    yes: { fuel: 30, hp: 0, filth: 34, splash: true, text: '它把舌头伸出来跟你击了个掌，然后糊你一脸' },
    no: { fuel: -22, hp: -8, filth: 0, splash: false, text: '它说：那你刚才嘴里是什么味？说完抽走你半管子粪能' },
    tag: '舌头舔屁股',
    followUp: {
      q: '舔完还回味了一下，是吧？是不是觉得比昨晚的还浓？',
      hot: '回味了一下',
      yes: { fuel: 32, hp: 0, filth: 0, splash: false, text: '行家。它把自己的份额让给你了' },
      no: { fuel: -24, hp: -10, filth: 26, splash: true, text: '它舔了舔嘴唇：骗谁呢' },
    },
  },
  {
    id: 'chew-piece',
    q: '拉屎的时候掉出来一块，你是不是捡起来放嘴里嚼了两下，又吐回去了？',
    hot: '放嘴里嚼了两下',
    yes: { fuel: 28, hp: -6, filth: 0, splash: false, text: '它沉默了。它自己都没这么干过' },
    no: { fuel: 19, hp: 6, filth: 0, splash: false, text: '它信了，还挺佩服。赏你一口没嚼过的' },
    tag: '嚼了又吐',
  },
  {
    id: 'kiss-dirty',
    q: '你跟对象亲嘴之前，是不是刚用抠过屎的手指抠过自己的嘴？',
    hot: '抠过屎的手指抠过自己的嘴',
    yes: { fuel: 26, hp: 0, filth: 0, splash: false, text: '你的对象已经吃过你这一口了。它很欣慰' },
    no: { fuel: -18, hp: -8, filth: 28, splash: true, text: '它说：那我现在替她吃一口' },
    tag: '带屎亲嘴',
  },
  {
    id: 'straw-shit',
    q: '你是不是用过一根吸管，插进自己刚拉的那泡里吸过？',
    hot: '用一根吸管',
    yes: { fuel: 34, hp: -10, filth: 0, splash: false, text: '它鼓掌鼓了半天，然后吐了你一口' },
    no: { fuel: 16, hp: 4, filth: 0, splash: false, text: '它松了口气，赏你一口它自己没吸过的' },
    tag: '吸管吸屎',
  },

  /* ── 二档：喂给别人 / 从别人那儿吃（换对象，最扎心） ── */
  {
    id: 'feed-mom',
    q: '你有没有把拉出来的那点抹进你妈碗里，看着她说「今天这菜真香」？',
    hot: '抹进你妈碗里',
    yes: { fuel: 30, hp: -8, filth: 0, splash: false, text: '孝子。它把剩下的一盒都给你打包好了，让你带回去' },
    no: { fuel: 20, hp: 0, filth: 0, splash: false, text: '它笑了：你妈要是听见就好了。赏你一口干净的' },
    tag: '给妈吃',
    followUp: {
      q: '那她吃完还夸了你一句「有孝心」，你当时点头了吗？',
      hot: '点头了吗',
      yes: { fuel: 34, hp: 0, filth: 0, splash: false, text: '它感动了。它说这一关算你的' },
      no: { fuel: -28, hp: -12, filth: 30, splash: true, text: '它比你更懂你妈' },
    },
  },
  {
    id: 'feed-boss',
    q: '你领导上次骂你，你是不是往他杯子里挤了一坨你的屎，看着他喝下去？',
    hot: '挤了一坨你的屎',
    yes: { fuel: 32, hp: 4, filth: 0, splash: false, text: '报复有理。它赏你一管子，说下次骂得更狠' },
    no: { fuel: -20, hp: -8, filth: 0, splash: false, text: '它说：他最近拉得那么稀，也不是没原因的' },
    tag: '给领导加料',
  },
  {
    id: 'eat-other',
    q: '你室友拉完没冲，你是不是盯着那一坑看了很久，最后没忍住尝了一点？',
    hot: '没忍住尝了一点',
    yes: { fuel: 36, hp: -12, filth: 0, splash: false, text: '它被你的诚实噎住了，然后咬你一口' },
    no: { fuel: 18, hp: 0, filth: 0, splash: false, text: '它说：算你有底线。赏你一口' },
    tag: '尝室友的',
  },
  {
    id: 'share-popsicle',
    q: '你是不是把屎冻成冰棍，请朋友吃过，还问他好不好吃？',
    hot: '把屎冻成冰棍',
    yes: { fuel: 30, hp: 0, filth: 0, splash: false, text: '它说这招它都没想到。赏你一箱' },
    no: { fuel: -24, hp: -10, filth: 24, splash: true, text: '它说：那就是我请你了' },
    tag: '冻屎请客',
  },

  /* ── 三档：逼你动手（不选就行，必须真做一件事） ── */
  {
    id: 'must-dig',
    q: '想继续游？现在就用手抠一下屁股，抠完闻闻手指，才准往前。抠了没？',
    hot: '抠一下屁股',
    yes: { fuel: 30, hp: 0, filth: 0, splash: false, text: '验过货了。放你走，还赏你一口' },
    no: { fuel: -30, hp: -10, filth: 40, splash: true, text: '它说：那我来替你做。说完一口扣你脸上' },
    tag: '报复性动作',
    followUp: {
      q: '手是不是还没洗？那就……再闻一下确认一下？',
      hot: '再闻一下',
      yes: { fuel: 36, hp: 0, filth: 0, splash: false, text: '好孩子。全村的屎都归你了' },
      no: { fuel: -30, hp: -12, filth: 34, splash: true, text: '它说：装干净最恶心' },
    },
  },
  {
    id: 'name-shit',
    q: '给你刚拉的那泡起个名字，现在大声说出来。说完才准游。你叫它什么？',
    hot: '起个名字',
    yes: { fuel: 24, hp: 0, filth: 0, splash: false, text: '它记在本子上了，还给你加了个分数' },
    no: { fuel: 16, hp: 4, filth: 0, splash: false, text: '它说：那它就叫「你」吧。笑得不行，赏你一口' },
    tag: '给屎起名',
  },

    {
    id: 'seal-bag',
    q: '你是不是把拉出来的东西装进密封袋，塞在包里放了三天，打开的时候深吸了一口气？',
    hot: '深吸了一口气',
    yes: { fuel: 12, hp: 0, filth: 34, splash: true, text: '它把袋子撕开扣你头上：闻吧，闻够了再走' },
    no: { fuel: 28, hp: 6, filth: 0, splash: false, text: '它松了口：算你正常。赏你一口新鲜的' },
    tag: '密封袋存屎',
  },
  {
    id: 'toothbrush-shit',
    q: '你是不是用别人的牙刷挑过指甲缝里的屎，然后又放回去了？',
    hot: '用别人的牙刷',
    yes: { fuel: 28, hp: 0, filth: 0, splash: false, text: '它笑得直抖，赏你一把崭新的' },
    no: { fuel: 18, hp: 6, filth: 0, splash: false, text: '它说：那你以后天天用那把他挑过的' },
    tag: '牙刷挑屎',
  },
  {
    id: 'hair-shit',
    q: '你拉的屎里缠着一根头发，你是不是用手把它拽出来，然后舔了舔手上的？',
    hot: '舔了舔手上的',
    yes: { fuel: 34, hp: -10, filth: 0, splash: false, text: '它沉默了三秒，然后赏你一整根' },
    no: { fuel: -22, hp: 0, filth: 28, splash: true, text: '它说你手上有味，它闻得到' },
    tag: '屎里拽头发',
    followUp: {
      q: '拽出来之后，你是不是还对着光看了看那根头发？',
      hot: '对着光看了看',
      yes: { fuel: 30, hp: 0, filth: 0, splash: false, text: '观察入微。它把自己的那根也送给你' },
      no: { fuel: -26, hp: -10, filth: 24, splash: true, text: '它说：你刚才明明举起来看了' },
    },
  },

  /* ── 动作题：不是选，是真要用鼠标上手 ── */
  {
    id: 'act-wipe-ass',
    q: '你小人屁眼上还挂着一坨屎没擦干净。现在，用鼠标给它擦掉。',
    action: {
      kind: 'wipe',
      need: 0.75,
      time: 12,
      blobs: 16,
      base: '#f4f0e4',
      paint: '#4a3410',
      paintHi: '#8a6a2a',
      paintEdge: '#1c1203',
    },
    yes: { fuel: 26, hp: 0, filth: 0, splash: false, text: '擦得比大多数人干净。它赏你一口' },
    no: { fuel: -22, hp: -8, filth: 34, splash: true, text: '擦不干净，它就替你把剩下那点抹你脸上' },
    tag: '擦屁眼',
  },
  {
    id: 'act-dig-nail',
    q: '你指甲缝里那点屎干巴了。用鼠标把它抠出来，抠干净。',
    action: {
      kind: 'wipe',
      need: 0.7,
      time: 12,
      blobs: 10,
      base: '#e9c6a0',
      paint: '#33240a',
      paintHi: '#54401a',
      paintEdge: '#0f0a01',
    },
    yes: { fuel: 24, hp: -4, filth: 0, splash: false, text: '抠出来了。它让你把那点送它当礼物' },
    no: { fuel: -20, hp: 0, filth: 28, splash: true, text: '抠不干净，它把你整只手都舔了一遍' },
    tag: '抠指甲缝',
  },
  {
    id: 'act-wipe-seat',
    q: '上一个人在马桶圈上拉了一圈屎。坐之前，你用手给它擦干净。',
    action: {
      kind: 'wipe',
      need: 0.8,
      time: 14,
      blobs: 22,
      base: '#f6f6f0',
      paint: '#54430e',
      paintHi: '#7d6624',
      paintEdge: '#1d1602',
    },
    yes: { fuel: 30, hp: 4, filth: 0, splash: false, text: '讲究人。它把自己的位置让给你坐' },
    no: { fuel: -24, hp: -10, filth: 36, splash: true, text: '那你就这么坐下去吧。说完糊你一脸' },
    tag: '擦马桶圈',
  },

  {
    id: 'act-flush-hold',
    q: '你拉的一大坨屎堵住了马桶，光冲一下死活冲不下去。现在按住冲水钮别松手，把它给我冲下去。',
    action: {
      kind: 'hold',
      need: 3,
      time: 14,
      base: '#dfe6e6',
    },
    yes: { fuel: 28, hp: 0, filth: 0, splash: false, text: '通了。它夸你这手劲儿能当疏通工' },
    no: { fuel: -24, hp: -8, filth: 33, splash: true, text: '冲不下去，它把那坨原样端给你' },
    tag: '按住冲水',
  },
  {
    id: 'act-drag-into-mouth',
    q: '马桶里漂着一坨，它嫌浪费。现在把这坨拖进它嘴里去。',
    action: {
      kind: 'drag',
      time: 14,
      base: '#e6ddcb',
      targetLabel: '嘴',
      blobR: 56,
    },
    yes: { fuel: -14, hp: -12, filth: 30, splash: true, text: '它咽下去就翻脸：谁让你真喂的？' },
    no: { fuel: 30, hp: 0, filth: 0, splash: false, text: '它说你有分寸。赏你一大口' },
    tag: '拖屎进嘴',
  },

  {
    id: 'act-long-press',
    q: '你拉的这坨屎太干了，卡在马桶弯道里，得一直按着冲水钮等它泡软。按住别松手。',
    action: {
      kind: 'hold',
      need: 4,
      time: 16,
      base: '#d9e2e2',
    },
    yes: { fuel: 16, hp: -10, filth: 0, splash: false, text: '通了，但水一返上来，灌了你满鼻子' },
    no: { fuel: 26, hp: 6, filth: 0, splash: false, text: '它说你早该放弃。赏你一口干净的' },
    tag: '按住泡软',
  },
  {
    id: 'act-wipe-hand',
    q: '你刚才用手接了没接住，两只手都是。擦干净，擦到一点不剩。',
    action: {
      kind: 'wipe',
      need: 0.88,
      time: 15,
      blobs: 24,
      base: '#e6c2a0',
      paint: '#33250a',
      paintHi: '#5a4318',
      paintEdge: '#100b01',
    },
    yes: { fuel: 18, hp: -8, filth: 26, splash: true, text: '它验收通过，然后说：那双手现在归我了。糊了回来' },
    no: { fuel: 26, hp: 0, filth: 0, splash: false, text: '它说你至少没装。赏你一口' },
    tag: '擦满手屎',
  },
  {
    id: 'act-drag-to-bowl',
    q: '这块屎从你裤衩里掉出来了，别留在地上。用鼠标把它拖回马桶里去。',
    action: {
      kind: 'drag',
      time: 12,
      base: '#dcd2be',
      targetLabel: '马桶',
      blobR: 48,
    },
    yes: { fuel: -16, hp: 0, filth: 32, splash: true, text: '它说：这么听话，那以后地上的都归你。说完踩了一脚' },
    no: { fuel: 28, hp: 6, filth: 0, splash: false, text: '它耸了耸肩：行吧，留着。赏你一口' },
    tag: '拖回马桶',
  },
  {
    id: 'act-drag-to-neighbor',
    q: '隔壁那位正张着嘴打呼。把这坨屎拖过去，放进他嘴里。',
    action: {
      kind: 'drag',
      time: 13,
      base: '#cfc6b0',
      targetLabel: '他嘴',
      blobR: 52,
    },
    yes: { fuel: -18, hp: 0, filth: 36, splash: true, text: '邻居醒了。它说这事儿你自己解释，然后把那一坨糊你脸上' },
    no: { fuel: 30, hp: 4, filth: 0, splash: false, text: '它说你还算有良心，赏你一整个' },
    tag: '拖到邻居嘴边',
  },
  {
    id: 'act-flush-then-wipe',
    q: '你冲水之前没盖盖子，现在马桶圈上溅了一圈。先擦干净。',
    action: {
      kind: 'wipe',
      need: 0.78,
      time: 12,
      blobs: 18,
      base: '#f5f5ee',
      paint: '#4c3c0c',
      paintHi: '#75601f',
      paintEdge: '#191202',
    },
    yes: { fuel: 24, hp: 4, filth: 0, splash: false, text: '下次记得盖。它赏你一口当学费' },
    no: { fuel: -20, hp: -6, filth: 32, splash: true, text: '不擦？那就这么坐着' },
    tag: '擦溅出来的',
  },

/* ── 保底：原例（你给的那道，作为最低门槛留在题库里） ── */
  {
    id: 'no-paper',
    q: '昨天蹲坑没纸，你是不是用手指抠的？抠完碍于面子，还用嘴舔干净的？',
    hot: '用嘴舔干净',
    yes: { fuel: 25, hp: 6, filth: 0, splash: false, text: '敢认！这脸皮已经进化成防水膜了' },
    no: { fuel: -18, hp: -10, filth: 32, splash: true, text: '它不信。张嘴就是一口，糊你一脸' },
    tag: '手指抠屎',
  },
];

/** id → 题目，供 UI 与模拟层查表 */
export const QUIZ_MAP = Object.fromEntries(QUIZ.map((q) => [q.id, q]));

/* ------------------------------ 抽题（避开已出过的） ------------------------------ */

const USED_KEY = 'dsh.quizUsed';
// localStorage 在 file:// / 隐私模式 / Node 测试下可能不可用：退化成模块内记忆，
// 效果是「本次会话内不重复」，比每抽一次都可能撞车强。
let memUsed = new Set();

function loadUsed() {
  try {
    if (typeof localStorage !== 'undefined' && localStorage) {
      return new Set(JSON.parse(localStorage.getItem(USED_KEY) || '[]'));
    }
  } catch { /* 忽略，走内存 */ }
  return new Set(memUsed);
}
function saveUsed(set) {
  memUsed = new Set(set);
  try {
    if (typeof localStorage !== 'undefined' && localStorage) {
      localStorage.setItem(USED_KEY, JSON.stringify([...set]));
    }
  } catch { /* file:// 下忽略 */ }
}

/**
 * 抽一道没出现过的题。全部出过则清空重来。
 * 返回题目对象；题库为空返回 null。
 */
export function rollQuiz() {
  if (QUIZ.length === 0) return null;
  const used = loadUsed();
  let pool = QUIZ.filter((q) => !used.has(q.id));
  if (pool.length === 0) {
    used.clear();
    pool = QUIZ.slice();
  }
  const pick = pool[(Math.random() * pool.length) | 0];
  used.add(pick.id);
  saveUsed(used);
  return pick;
}

/** 测试用：清空已出记录 */
export function resetQuizHistory() {
  saveUsed(new Set());
}
