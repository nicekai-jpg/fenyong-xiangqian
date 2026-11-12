// 全局常量与手感参数 —— 所有模块共享的唯一数值来源（Lead 维护）。
// 改手感只改这里；不要在各模块里散落魔法数字。

/** 逻辑分辨率（16:9）。canvas 固定 1600x900，CSS 只做等比缩放。 */
export const VIEW = { W: 1600, H: 900 };

/** 水体纵向范围：水面上方是天空/洞顶，下方是河床。实体都在这条带子里活动。 */
export const WATER = { top: 132, bottom: 838 };

/** 玩家手感参数（调这里就等于调游戏手感） */
export const PHYS = {
  // 基础游动
  SWIM_ACC: 1250,          // 左右方向键加速度 px/s^2
  SWIM_ACC_Y: 1550,        // 上下方向键加速度 px/s^2
  MAX_VX: 640,             // 常规最大水平速度
  MAX_VY: 620,             // 常规最大垂直速度
  DRAG: 1.45,              // 水体阻尼系数（速度按 exp(-DRAG*dt) 衰减）
  MIN_SPEED: 0,

  // 喷射（空格键）：吃得越多，喷得越强，但阻力也越大
  SPRAY_ACC: 2500,         // 喷屎推进加速度
  SPRAY_FUEL: 34,          // 每秒消耗粪能
  SPRAY_MIN_FUEL: 2,       // 低于这个粪能就喷不动
  SPRAY_FX_CD: 0.045,      // 喷射粒子生成间隔（秒）
  SPRAY_OVERHEAT: 0,       // 预留

  // 体型 / 饱腹度：bulk 0..1
  EAT_BULK: 1 / 42,        // 每吃一个食物涨多少体型
  BULK_MAX: 1,
  BULK_DRAG: 0,            // 体型对阻力的加成（暂不叠阻力，重感由加速度惩罚体现）
  BULK_THRUST: 0.95,       // 体型对喷射推力的加成（1 + 0.95*bulk）
  BULK_SWIM: 0.38,         // 体型对普通游动的惩罚（1 - 0.38*bulk）
  SPRAY_VX_BONUS: 0.35,    // 喷射时最高速加成：MAX_VX*(1.35 + 0.35*bulk)
  BULK_DRAG_MUL: 0.05,     // 体型对普通最高速的小幅惩罚
  BULK_RADIUS: 0.34,       // 体型对碰撞半径的加成

  // 粪能（燃料）
  FUEL_MAX: 100,
  FUEL_DECAY: 0.8,         // 每秒自然消耗（消化）
  FUEL_START: 55,
  FUEL_EAT_SCALE: 1,       // 吃食物回能的倍率

  // 生命
  HP_MAX: 100,
  HIT_DMG: 16,             // 撞一次障碍掉多少血
  INV_TIME: 0.85,          // 受击后无敌时间
  COMBO_WINDOW: 2.2,       // 连吃窗口（秒）
  BOUND_BOUNCE: 0.55,      // 撞水体上下边界的反弹系数

  PLAYER_X0: 300,          // 出生点
  PLAYER_R: 34,            // 基础碰撞半径

  // ---- 3D 追尾版新增 ----
  CRUISE_ACC: 900,        // 自动向前的加速（收敛到 CRUISE_MAX）
  CRUISE_MAX: 420,        // 基础巡航速度
  LAT_MAX: 620,           // 左右最大速度
  LAT_LAMBDA: 10,         // 左右响应（越大越跟手）
  VERT_MAX: 520,          // 上下最大速度
  VERT_LAMBDA: 10,
  SPRAY_ACC3: 2600,       // 喷射加速度
  SPRAY_MAX: 1250,        // 喷射时最高速
  SPRAY_DRAG3: 1.9,       // 松开喷射后的速度回落
  BULK_LAT: 0.30,         // 体型对左右速度的惩罚
  BULK_VERT: 0.24,        // 体型对上下速度的惩罚
  EAT_RADIUS3: 1.02,      // 3D 吃食物判定倍率
  HIT_RADIUS3: 0.96,
};

/** 竞速对手 AI 参数 */
export const RIVAL = {
  ACC: 1150,
  ACC_Y: 1400,
  DRAG: 1.5,
  MAX_VX: 740,
  MAX_VY: 560,
  SPRAY_ACC: 2050,
  SPRAY_FUEL: 30,
  FUEL_MAX: 100,
  SIGHT: 1000,             // 找食物的视野
  EAT_RADIUS_K: 1.18,
};

/** 3D 隧道参数（追尾视角） */
export const TUNNEL = {
  RADIUS: 360,          // 隧道横截面半径（视觉）
  Z_MIN: -340,          // 横向（左右）钳制
  Z_MAX: 340,
  TOP: 150,             // 垂直上限（屏幕上方）
  BOTTOM: 830,          // 垂直下限
  CAM_BACK: 1100,       // 相机在玩家后方多远
  CAM_UP: 150,          // 相机比玩家高多少
  CAM_LAT: 0.55,        // 相机横向跟随比例
  CAM_LAMBDA: 5.0,      // 相机平滑系数
  FOV: 60,              // 基础视野
  FOV_SPRAY: 72,        // 喷射时视野（拉伸速度感）
  SURFACE: 250,         // 默认水面高度（y 越小越靠上）
  OXYGEN_MAX: 100,      // 氧气
  OXYGEN_NEAR: 70,      // 离水面多近算“能换气”
  OXYGEN_REFILL: 46,    // 换气回氧速度 /s
  OXYGEN_DRAIN: 2.2,    // 水下耗氧 /s
  DROWN_DPS: 5,         // 没氧后的掉血 /s
  CAM_FAR_BACK: 2050,   // 远景视角：相机更远
  CAM_FAR_UP: 390,
  CAM_NEAR_BACK: 1100,
  CAM_NEAR_UP: 150,
};

/** 摄像机 */
export const CAM = {
  LOOK_AHEAD: 0.36,        // 玩家在屏幕上的横向位置（0..1）
  LAMBDA: 6.5,             // 跟随阻尼
  SHAKE_DECAY: 4.2,
  BASE_ZOOM: 1,
};

/** 计分 */
export const SCORE = {
  COMBO_STEP: 0.12,        // 连吃每层加分系数
  COMBO_MAX: 3.0,
  SPRAY_LITER: 1 / 24,     // 喷 24 帧算 1 升（纯噱头统计）
  TIME_BONUS_PER_SEC: 40,  // 剩余时间奖励（按 parTime 算）
  DEATH_PENALTY: 200,
};

/** UI/全局配色（美术渲染另有主题色，见 render.js） */
export const PALETTE = {
  ink: '#05060a',
  paper: '#f4efe3',
  gold: '#ffd76a',
  goldDeep: '#c9962f',
  cyan: '#6ff3ff',
  pink: '#ff7ac8',
  lime: '#b7ff6a',
  danger: '#ff5a4d',
  brown: '#7a4a2a',
  brownDark: '#3b2416',
  water: '#123a4a',
  uiDim: 'rgba(244,239,227,.62)',
};

/** 评价档位：按「用时 / parTime」与死亡次数综合给星 */
export const RATINGS = [
  { key: '3A', min: 0.92, label: '真·国产3A', color: '#ffd76a' },
  { key: 'S',  min: 1.05, label: 'S 级食神',   color: '#6ff3ff' },
  { key: 'A',  min: 1.22, label: 'A 级好胃口', color: '#b7ff6a' },
  { key: 'B',  min: 1.55, label: 'B 级新手',   color: '#ffb066' },
  { key: 'C',  min: Infinity, label: 'C 级漏水王', color: '#ff8b8b' },
];
