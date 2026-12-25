// 붉은 전선 M4-B — 160×160m 대형 전장 (100 대 100) + v14-B3 이식 데이터 (단일 진실 원천)
//
// 좌표계: world x -80(서)..+80(동), y -80(북)..+80(남). 배경 bg_normandy.jpg(2048×1568)와 1:1 대응.
//   world x = (px/2048 - 0.5) * 160 ,  world y = (py/1568 - 0.5) * 160
// M4-A 120×120m 설계 좌표를 배경 이미지 비율 그대로 1.3333배(160/120) 확장했다 — 지형·거점·도로·강·장애물·
//   엄폐구역·초기 배치를 모두 같은 계수 K 로 환산해 배경 위 위치가 100% 일치하고, 거점 간 거리·우회 공간·강/다리
//   병목이 1.33배 시원해졌다. 0.35× 조감은 fitScale = 화면폭/160 로 여전히 160m 전체가 한눈에 들어온다.

export const SIN50 = Math.sin(50 * Math.PI / 180);   // 0.76604
export const COS50 = Math.cos(50 * Math.PI / 180);   // 0.64279
export const WORLD_W = 160;                          // 160 m (M4-A 120m → 1.3333×)
export const WORLD_H = 160;
export const MAP_SCALE = WORLD_W / 120;              // 1.33333 — config 좌표 확장 계수
const K = MAP_SCALE;
const sc = (v) => Math.round(v * K * 100) / 100;
const scP = (p) => [sc(p[0]), sc(p[1])];

// 5개 전략 거점 — 원하는 순서대로 자유 점령
// claim: +100 아군 완전 점령 · 0 중립 · -100 적군 완전 점령
export const OBJECTIVES = [
  { id: "hq",         name: "아군 본진",       short: "본진",   x: sc(0),   y: sc(46),  r: sc(10.0), start: 100,  income: 1.5, cover: false, desc: "병력 충원 · 회복 보급" },
  { id: "orchard",    name: "과수원 참호",     short: "과수원", x: sc(-39), y: sc(6),   r: sc(8.5),  start: 0,    income: 2.5, cover: true,  desc: "우회 루트 · 방어 보너스" },
  { id: "crossroads", name: "중앙 마을 교차로", short: "교차로", x: sc(-2),  y: sc(2),   r: sc(8.5),  start: 0,    income: 3.5, cover: false, desc: "핵심 병목" },
  { id: "bridge",     name: "강변 다리 벙커",  short: "다리",   x: sc(40),  y: sc(2),   r: sc(8.0),  start: -100, income: 5.5, cover: false, desc: "강·다리 지형 · 높은 CP" },
  { id: "axis",       name: "독일군 사령부",   short: "사령부", x: sc(-4),  y: sc(-43), r: sc(9.0),  start: -100, income: 5.0, cover: false, desc: "최종 목표 · 방어 두터움" },
];

// 도로망 (지프 자동 주행 경로 그래프 · 배경 지도 위 실제 도로를 그대로 따름)
export const ROADS = [
  // 남북 본도로: 본진 → 교차로 → 사령부 앞 → 북측 출구
  [[1, 58], [0, 48], [-1, 38], [-1, 28], [0, 18], [-1, 10], [-2, 4], [-1, -4], [1, -12], [3, -20], [6, -28], [9, -36], [10, -44], [12, -52], [14, -60]].map(scP),
  // 동쪽 도로: 교차로 → 다리 → 동쪽 출구
  [[-2, 4], [4, 3], [12, 4], [20, 4], [28, 4], [33, 4], [37, 5], [41, 5], [46, 4], [52, 2], [60, 0]].map(scP),
  // 서북 우회로: 교차로 → 과수원 북쪽 → 서쪽 출구
  [[-2, 4], [-8, -2], [-16, -6], [-24, -10], [-32, -14], [-40, -18], [-50, -22], [-60, -26]].map(scP),
  // 사령부 진입 지선
  [[-32, -14], [-27, -24], [-19, -31], [-11, -35], [-6, -39], [-4, -43]].map(scP),
  // 동편 강둑 길
  [[46, 4], [50, -4], [52, -14], [52, -24], [50, -34], [47, -44], [44, -54], [42, -60]].map(scP),
];

// 강(도하 불가) — y별 중심 x와 물 반폭(hm). 다리 사각형 안에서만 건널 수 있다.
export const RIVER = [
  [-60, 58.0, 3.0], [-50, 55.0, 2.8], [-40, 50.5, 2.8], [-30, 45.5, 2.8], [-20, 38.5, 2.8],
  [-12, 32.5, 3.2], [-6, 32.5, 2.8], [0, 34.5, 2.2], [5, 35.5, 2.2], [12, 38.0, 2.4],
  [20, 42.0, 2.5], [30, 45.5, 2.6], [40, 49.0, 2.6], [50, 52.0, 2.7], [60, 56.0, 3.0],
].map(([y, cx, hw]) => [sc(y), sc(cx), sc(hw)]);
export const BRIDGE = { x0: sc(33.0), x1: sc(40.5), y0: sc(2.4), y1: sc(8.6) };

// 이동 불가 장애물 (배경 지도의 폐허 가옥·텐트·벙커 위치)
export const OBSTACLES = [
  // 마을 폐허
  { x: -8.5, y: -10.5, r: 2.4 }, { x: -1.5, y: -13.0, r: 2.2 }, { x: 8.5, y: -8.0, r: 2.6 },
  { x: -9.5, y: 8.5, r: 2.2 }, { x: 3.5, y: 9.5, r: 2.4 }, { x: 11.5, y: -1.5, r: 2.0 },
  { x: -4.5, y: 12.5, r: 1.8 },
  // 독일군 사령부
  { x: -0.5, y: -46.5, r: 3.4 }, { x: -6.5, y: -40.0, r: 2.8 },
  { x: -1.0, y: -32.5, r: 2.6 }, { x: 12.5, y: -33.0, r: 2.2 },
  // 다리 벙커
  { x: 43.5, y: 10.0, r: 2.6 },
  // 아군 본진 텐트
  { x: -16, y: 37, r: 2.1 }, { x: -11, y: 37, r: 2.1 }, { x: -6, y: 37, r: 2.1 },
  { x: 3, y: 37, r: 2.1 }, { x: 8, y: 37, r: 2.1 }, { x: 13, y: 37, r: 2.3 },
  { x: -16, y: 51, r: 2.1 }, { x: -11, y: 51, r: 2.1 }, { x: -6, y: 51, r: 2.1 },
  { x: 3, y: 51, r: 2.1 }, { x: 8, y: 51, r: 2.1 }, { x: 13, y: 51, r: 2.3 },
  { x: -22, y: 37, r: 2.3 },
].map((o) => ({ x: sc(o.x), y: sc(o.y), r: sc(o.r) }));

// 정적 엄폐 구역 (배경 지도에 그려진 모래주머니·참호 호 위치)
export const COVER_ZONES = [
  { x: 37.5, y: -6.5, r: 3.2 },    // 다리 북쪽 모래주머니 호
  { x: 46.5, y: 8.0, r: 3.2 },     // 벙커 모래주머니
  { x: -3.0, y: -53.5, r: 3.6 },   // 사령부 북쪽 참호
  { x: 5.0, y: -55.5, r: 3.2 },
  { x: -25.0, y: -42.0, r: 3.0 },  // 사령부 서쪽 포진지
  { x: -12.0, y: 31.5, r: 3.6 },   // 본진 북벽 서
  { x: 10.0, y: 31.5, r: 3.6 },    // 본진 북벽 동
  { x: -27.0, y: 42.0, r: 3.0 },   // 본진 서벽
  { x: 24.0, y: 42.0, r: 3.0 },    // 본진 동벽
].map((z) => ({ x: sc(z.x), y: sc(z.y), r: sc(z.r) }));

// 아군 플레이어 분대 시작 위치 — 본진 안뜰 (M4-B: 최대 12명 정원으로 시작 → 12 + 대대 88 = 100)
export const ALLY_SPAWNS = [
  { role: "allied_rifle", kind: "rifle", x: sc(-3.0), y: sc(45.0) },
  { role: "allied_medic", kind: "medic", x: sc(-1.4), y: sc(46.4) },
  { role: "allied_rifle", kind: "rifle", x: sc(0.4),  y: sc(45.2) },
  { role: "allied_mg",    kind: "mg",    x: sc(2.2),  y: sc(46.2) },
  { role: "allied_radio", kind: "radio", x: sc(3.4),  y: sc(44.6) },
  { role: "allied_rifle", kind: "rifle", x: sc(-4.6), y: sc(43.8) },
  { role: "allied_rifle", kind: "rifle", x: sc(4.9),  y: sc(45.6) },
  { role: "allied_mg",    kind: "mg",    x: sc(1.4),  y: sc(43.6) },
  { role: "allied_medic", kind: "medic", x: sc(-3.2), y: sc(47.2) },
  { role: "allied_rifle", kind: "rifle", x: sc(5.4),  y: sc(43.4) },
  { role: "allied_rifle", kind: "rifle", x: sc(-5.2), y: sc(46.0) },
  { role: "allied_rifle", kind: "rifle", x: sc(0.8),  y: sc(47.4) },
];

// 분대 대형 오프셋 (최대 12명) — 탭 지점 기준
export const ALLY_SLOTS = [
  [-1.5, 0.9], [0.5, 1.0], [2.4, 0.8], [-2.6, -0.3],
  [-0.6, -0.2], [1.5, -0.2], [3.4, -0.4], [-1.8, -1.5],
  [0.3, -1.5], [2.3, -1.6], [-3.6, -1.2], [4.3, -1.3],
].map(([dx, dy]) => [sc(dx), sc(dy)]);

// 윌리스 지프 시작 위치 (본진 안뜰 남쪽 · 북쪽을 향해 정차)
export const JEEP_START = { x: sc(1.2), y: sc(42.6), heading: -Math.PI / 2 };

// 증원 · 건설 비용 (본진 CP) — M4-A 확정 "새로운 병사는 본진 금액 2원" 유지 · 모래주머니 15 CP
export const REINFORCE = {
  rifle:   { key: "rifle",   label: "소총수",     cost: 2,  role: "allied_rifle", kind: "rifle", hp: 100 },
  mg:      { key: "mg",      label: "기관총수",   cost: 2,  role: "allied_mg",    kind: "mg",    hp: 115 },
  medic:   { key: "medic",   label: "의무병",     cost: 2,  role: "allied_medic", kind: "medic", hp: 100 },
  radio:   { key: "radio",   label: "무전병",     cost: 2,  role: "allied_radio", kind: "radio", hp: 100 },
  sandbag: { key: "sandbag", label: "모래주머니", cost: 15, kind: "sandbag" },
};

// 리스폰 큐 (양군 동일 공정) — 전사 시 병종별 리스폰 대기(초)
export const RESPAWN_DELAY = { rifle: 8, mg: 12, medic: 14, radio: 14 };
// 스폰 큐: 본진 2자리 · 3초 간격 / 점령 거점·야전 텐트 1자리 · 6초 간격
export const SPAWN_QUEUE = { hqSlots: 2, hqInterval: 3, objSlots: 1, objInterval: 6 };
// 모래주머니 내구도(HP) — 총탄 도탄·명중 4~8 · 수류탄·박격포 35~60
export const SANDBAG_HP = 120;
export const SANDBAG_SMALL_DMG = [4, 8];
export const SANDBAG_BLAST_DMG = [35, 60];
// 8m 공간 해시 그리드
export const HASH_CELL = 8;
export const HASH_MAX_RANGE = 22;
// 병사 AI 8상태 FSM
export const FSM_STATES = ["idle", "advance", "cover", "flank", "suppress", "retreat", "need_heal", "defend"];
export const AI_TICK_HZ = 20;
export const SQUAD_MAX = 12;
export const SANDBAG_MAX = 14;

// ============================================================================
// M4-B — 100 대 100 대대 구조
// ============================================================================
export const BATTALION_SIZE = 88;                       // 자율 AI 아군 대대 (3개 중대)
export const ALLY_TOTAL = SQUAD_MAX + BATTALION_SIZE;   // 100
export const AXIS_TOTAL = 100;                          // 적군 100 (5개 거점 수비·순찰·전선 지원·반격)

// 아군 자율 대대 3개 중대 — 각자 거점을 향해 도로를 따라 진격·교전·점령 후 사수
export const ALLY_COMPANIES = [
  { id: "A1", objId: "orchard",    anchor: { x: sc(-4.5), y: sc(45.0) }, kinds: { rifle: 20, mg: 4, medic: 3, radio: 3 } },
  { id: "A2", objId: "crossroads", anchor: { x: sc(0.0),  y: sc(43.2) }, kinds: { rifle: 20, mg: 4, medic: 3, radio: 3 } },
  { id: "A3", objId: "bridge",     anchor: { x: sc(4.5),  y: sc(45.0) }, kinds: { rifle: 19, mg: 4, medic: 3, radio: 2 } },
];

// 적군 초기 배치 — 5개 거점 수비(80) + 순찰(12) + 전선 지원(8) = 100
export const AXIS_GARRISON = {
  bridge:     { total: 20, mg: 4 },
  crossroads: { total: 16, mg: 3 },
  orchard:    { total: 14, mg: 2 },
  axis:       { total: 30, mg: 5 },
};
export const AXIS_PATROLS = [
  { route: [[0, -12], [2, -18], [5, -26], [8, -34], [5, -26], [2, -18], [0, -12]].map(scP), kinds: ["rifle", "rifle", "mg", "rifle"] },
  { route: [[-14, -5], [-22, -9], [-30, -13], [-22, -9], [-14, -5]].map(scP), kinds: ["rifle", "mg", "rifle", "rifle"] },
  { route: [[12, 4], [20, 4], [28, 4], [20, 4], [12, 4]].map(scP), kinds: ["rifle", "rifle", "mg", "rifle"] },
];
export const AXIS_SUPPORT = { total: 8, mg: 2, objId: "crossroads" };

// 적 지원 병력 출현 지점 (북측·동측 가장자리)
export const AXIS_EDGE_SPAWNS = [
  { x: 14, y: -57 }, { x: 42, y: -57 }, { x: 58, y: -20 }, { x: 58, y: 26 }, { x: -58, y: -30 },
].map((p) => ({ x: sc(p.x), y: sc(p.y) }));

// ============================================================================
// M4-B — v14-B3 경제 구조: 본진 자금(CP) vs 개인 돈($) 완전 분리
//   v14-B3 수치(패시브 25/s · 점령 +300 · 진지 100 · 텐트 650 · 무전 1000 · 수리 300 · 탄환 100 …)를
//   M4-A의 "새 병사 2 CP" 스케일과 충돌하지 않게 1/10 비례 환산(+ 병사 2 CP는 사용자 확정대로 유지).
// ============================================================================
export const CP_START = 60;             // 본진 자금 시작 (변경 없음)
export const HQ_PASSIVE = 2.5;          // 본진 패시브 수입 CP/s (v14-B3 25/s ÷ 10)
export const CP_CAPTURE = 30;           // 거점 점령 본진 보상 (v14-B3 +300 ÷ 10)
export const KILL_REWARD = 40;          // 킬 보상 총액 → 70% 개인 / 30% 본진
export const KILL_PERSONAL = 28;        // 70% 개인 돈($)
export const KILL_HQ = 12;              // 30% 본진 CP
export const AXIS_FUND_START = 600;     // 적 본진 자금 (적 NPC 자율 구축용)
export const AXIS_PASSIVE = 2.5;        // 적 본진 패시브 CP/s
export const FUND_RESERVE = 100;        // NPC 자율 구축 최소 보유선 (v14-B3 1,000 ÷ 10)
export const MONEY_START = 200;         // 개인 시작 돈($) — 상점 체험용

// 개인 상점 6종 (개인 돈 전용 · 본진 자금으로는 절대 못 사게 분리)
export const SHOP_ITEMS = [
  { key: "medkit",     label: "구급 킷",   icon: "🩹", price: 150, max: 99, desc: "분대 전원 +40 HP" },
  { key: "ammo",       label: "강화 탄약", icon: "🎯", price: 200, max: 3,  desc: "분대 피해 +20%" },
  { key: "grenade",    label: "수류탄 팩", icon: "💣", price: 250, max: 2,  desc: "수류탄 쿨 −2초" },
  { key: "armor",      label: "방탄 조끼", icon: "🛡", price: 300, max: 2,  desc: "분대 피해 −15%" },
  { key: "boots",      label: "전투 군화", icon: "🥾", price: 250, max: 2,  desc: "스태미나·속도 +8%" },
  { key: "binoculars", label: "쌍안경",    icon: "🔭", price: 300, max: 2,  desc: "사거리 +10%" },
];
export const SHOP_BY_KEY = Object.fromEntries(SHOP_ITEMS.map((i) => [i.key, i]));

// 보병 스태미나 & 탈진 (v14-A2)
export const STAMINA_DRAIN_S = 7.1;       // 전력 질주 지속 시간
export const EXHAUST_S = 3.0;             // 탈진 지속 시간
export const EXHAUST_SPEED_MUL = 0.55;    // 탈진 시 속도 배율
export const STAMINA_RECOVER_PER_S = 14;  // 비질주 시 초당 회복

// 본진 자금 지출: 무전 지원 (박격포 3연발 · 조명탄 · 전투기 공수/기총 소사)
export const MORTAR_COST = 30;            // 박격포 3연발 (v14-B3 1000 ÷ 10 비례 · 시작 60 CP로 1회 가능)
export const FLARE = { cost: 30, cd: 20, life: 12, rise: 0.8, radius: 22 };
export const AIRSTRIKE = { cost: 100, cd: 35, warn: 1.6, blastR: 4.2, strafeRounds: 14, planeAlt: 16, planeSpeed: 48 };

// 윌리스 지프 (v14-B/B2): 5인 동승 · 기총 200발 · HP 300 · 본진 정차 자동 수리/탄약 보급
export const JEEP = {
  hp: 300, mgMax: 200, mgRange: 26, mgDmg: [10, 16],
  repairCost: 30, rearmCost: 10, respawnCost: 50, respawnT: 10,
  hqServiceInterval: 0.8, rearmThreshold: 100,
};

// NPC 자율 모래주머니 진지 · 야전 텐트 (v14-B2/B3)
export const TENT = {
  cost: 65, hp: 140, buildT: 5.5, cooldown: 40, cooldownNight: 15,
  cancelLock: 5, dismantleT: 3.0, helperSec: [5.5, 4.0, 3.0, 2.4, 2.0], cancelRadius: 2.2,
};
export const FORT = { cost: 10, hp: SANDBAG_HP, cooldown: 12, dismantleT: 2.0, buildT: 5.5 };
export const TENT_MAX_PER_TEAM = 3;
