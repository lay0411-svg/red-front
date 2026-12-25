// 붉은 전선 M3 — 대형 오픈맵(120×120m) 전장 데이터 (단일 진실 원천)
//
// 좌표계: world x -60(서)..+60(동), y -60(북)..+60(남). 배경 bg_normandy.jpg(2048×1568)와 1:1 대응.
//   world x = (px/2048 - 0.5) * 120 ,  world y = (py/1568 - 0.5) * 120
// 배경 이미지의 실제 지형(마을 교차로·과수원·다리·사령부·본진)에 맞춰 좌표를 잡았다.

export const SIN50 = Math.sin(50 * Math.PI / 180);   // 0.76604
export const COS50 = Math.cos(50 * Math.PI / 180);   // 0.64279
export const WORLD_W = 120;                          // 120 m
export const WORLD_H = 120;                          // 120 m

// 5개 전략 거점 — 원하는 순서대로 자유 점령
// claim: +100 아군 완전 점령 · 0 중립 · -100 적군 완전 점령
export const OBJECTIVES = [
  { id: "hq",         name: "아군 본진",       short: "본진",   x: 0,   y: 46,  r: 10.0, start: 100,  income: 1.5, cover: false, desc: "병력 충원 · 회복 보급" },
  { id: "orchard",    name: "과수원 참호",     short: "과수원", x: -39, y: 6,   r: 8.5,  start: 0,    income: 2.5, cover: true,  desc: "우회 루트 · 방어 보너스" },
  { id: "crossroads", name: "중앙 마을 교차로", short: "교차로", x: -2,  y: 2,   r: 8.5,  start: 0,    income: 3.5, cover: false, desc: "핵심 병목" },
  { id: "bridge",     name: "강변 다리 벙커",  short: "다리",   x: 40,  y: 2,   r: 8.0,  start: -100, income: 5.5, cover: false, desc: "강·다리 지형 · 높은 CP" },
  { id: "axis",       name: "독일군 사령부",   short: "사령부", x: -4,  y: -43, r: 9.0,  start: -100, income: 5.0, cover: false, desc: "최종 목표 · 방어 두터움" },
];

// 도로망 (지프 자동 주행 경로 그래프 · 배경 지도 위 실제 도로를 그대로 따름)
export const ROADS = [
  // 남북 본도로: 본진 → 교차로 → 사령부 앞 → 북측 출구
  [[1, 58], [0, 48], [-1, 38], [-1, 28], [0, 18], [-1, 10], [-2, 4], [-1, -4], [1, -12], [3, -20], [6, -28], [9, -36], [10, -44], [12, -52], [14, -60]],
  // 동쪽 도로: 교차로 → 다리 → 동쪽 출구
  [[-2, 4], [4, 3], [12, 4], [20, 4], [28, 4], [33, 4], [37, 5], [41, 5], [46, 4], [52, 2], [60, 0]],
  // 서북 우회로: 교차로 → 과수원 북쪽 → 서쪽 출구
  [[-2, 4], [-8, -2], [-16, -6], [-24, -10], [-32, -14], [-40, -18], [-50, -22], [-60, -26]],
  // 사령부 진입 지선
  [[-32, -14], [-27, -24], [-19, -31], [-11, -35], [-6, -39], [-4, -43]],
  // 동편 강둑 길
  [[46, 4], [50, -4], [52, -14], [52, -24], [50, -34], [47, -44], [44, -54], [42, -60]],
];

// 강(도하 불가) — y별 중심 x와 물 반폭(hm). 다리 사각형 안에서만 건널 수 있다.
export const RIVER = [
  [-60, 58.0, 3.0], [-50, 55.0, 2.8], [-40, 50.5, 2.8], [-30, 45.5, 2.8], [-20, 38.5, 2.8],
  [-12, 32.5, 3.2], [-6, 32.5, 2.8], [0, 34.5, 2.2], [5, 35.5, 2.2], [12, 38.0, 2.4],
  [20, 42.0, 2.5], [30, 45.5, 2.6], [40, 49.0, 2.6], [50, 52.0, 2.7], [60, 56.0, 3.0],
];
export const BRIDGE = { x0: 33.0, x1: 40.5, y0: 2.4, y1: 8.6 };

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
];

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
];

// 아군 시작 위치 — 본진 안뜰
export const ALLY_SPAWNS = [
  { role: "allied_rifle", kind: "rifle", x: -3.0, y: 45.0 },
  { role: "allied_medic", kind: "medic", x: -1.4, y: 46.4 },
  { role: "allied_rifle", kind: "rifle", x: 0.4,  y: 45.2 },
  { role: "allied_mg",    kind: "mg",    x: 2.2,  y: 46.2 },
  { role: "allied_radio", kind: "radio", x: 3.4,  y: 44.6 },
];

// 분대 대형 오프셋 (최대 12명) — 탭 지점 기준
export const ALLY_SLOTS = [
  [-1.5, 0.9], [0.5, 1.0], [2.4, 0.8], [-2.6, -0.3],
  [-0.6, -0.2], [1.5, -0.2], [3.4, -0.4], [-1.8, -1.5],
  [0.3, -1.5], [2.3, -1.6], [-3.6, -1.2], [4.3, -1.3],
];

// 윌리스 지프 시작 위치 (본진 안뜰 남쪽 · 북쪽을 향해 정차)
export const JEEP_START = { x: 1.2, y: 42.6, heading: -Math.PI / 2 };

// 증원 · 건설 비용 (CP) — M4-A: 사용자 확정 "새로운 병사는 본진 금액 소요 됨 2원"
//   · 새 병사(소총수·기관총수·의무병·무전병) 전 병종 2 CP 통일 · 모래주머니 15 CP (회의 40% 인하안)
export const REINFORCE = {
  rifle:   { key: "rifle",   label: "소총수",     cost: 2,  role: "allied_rifle", kind: "rifle", hp: 100 },
  mg:      { key: "mg",      label: "기관총수",   cost: 2,  role: "allied_mg",    kind: "mg",    hp: 115 },
  medic:   { key: "medic",   label: "의무병",     cost: 2,  role: "allied_medic", kind: "medic", hp: 100 },
  radio:   { key: "radio",   label: "무전병",     cost: 2,  role: "allied_radio", kind: "radio", hp: 100 },
  sandbag: { key: "sandbag", label: "모래주머니", cost: 15, kind: "sandbag" },
};

// M4-A 리스폰 큐 (양군 동일 공정) — 전사 시 병종별 리스폰 대기(초)
export const RESPAWN_DELAY = { rifle: 8, mg: 12, medic: 14, radio: 14 };
// 스폰 큐: 본진 2자리 · 3초 간격 / 점령 거점 1자리 · 6초 간격
export const SPAWN_QUEUE = { hqSlots: 2, hqInterval: 3, objSlots: 1, objInterval: 6 };
// M4-A 모래주머니 내구도(HP) — 총탄 도탄·명중 4~8 · 수류탄·박격포 35~60
//   근처(가로 2.6 × 세로 2.2m) 아군·적군 모두 엄폐 피해 경감(유지)
export const SANDBAG_HP = 120;
export const SANDBAG_SMALL_DMG = [4, 8];
export const SANDBAG_BLAST_DMG = [35, 60];
// M4-A 8m 공간 해시 그리드 (M4-B 100v100 코어 인터페이스 동결)
export const HASH_CELL = 8;
export const HASH_MAX_RANGE = 22;
// M4-A 병사 AI 8상태 FSM
export const FSM_STATES = ["idle", "advance", "cover", "flank", "suppress", "retreat", "need_heal", "defend"];
export const AI_TICK_HZ = 20;
export const SQUAD_MAX = 12;
export const SANDBAG_MAX = 14;
export const CP_START = 60;
export const CP_BASE_RATE = 1.0;      // 기본 초당 CP
export const CP_KILL = 8;             // 적 처치 CP
export const CP_CAPTURE = 25;         // 거점 점령 CP

// 적군 초기 배치 (지도 위 사령부 · 다리 벙커 · 순찰)
export const AXIS_INITIAL = {
  defenders: [
    // 다리 벙커 (동쪽)
    { obj: "bridge", kind: "mg",    x: 44.5, y: 8.6 },
    { obj: "bridge", kind: "rifle", x: 38.4, y: -6.6 },
    { obj: "bridge", kind: "rifle", x: 42.0, y: -6.0 },
    { obj: "bridge", kind: "rifle", x: 35.0, y: 8.0 },
    // 독일군 사령부 (북쪽)
    { obj: "axis", kind: "mg",    x: -3.0, y: -52.5 },
    { obj: "axis", kind: "mg",    x: 5.0,  y: -54.5 },
    { obj: "axis", kind: "rifle", x: -10.0, y: -48.0 },
    { obj: "axis", kind: "rifle", x: -14.0, y: -44.0 },
    { obj: "axis", kind: "rifle", x: -10.0, y: -37.5 },
    { obj: "axis", kind: "rifle", x: 3.0,  y: -40.0 },
    { obj: "axis", kind: "rifle", x: 4.0,  y: -47.0 },
    { obj: "axis", kind: "rifle", x: -2.0, y: -36.0 },
  ],
  patrols: [
    { route: [[0, -12], [2, -18], [5, -26], [8, -34], [5, -26], [2, -18], [0, -12]], start: 1, kinds: ["rifle", "rifle", "mg"] },
    { route: [[-14, -5], [-22, -9], [-30, -13], [-22, -9], [-14, -5]], start: 1, kinds: ["rifle", "rifle"] },
    { route: [[12, 4], [20, 4], [28, 4], [20, 4], [12, 4]], start: 1, kinds: ["rifle", "rifle"] },
  ],
};

// 적 지원 병력 출현 지점 (북측·동측 가장자리)
export const AXIS_EDGE_SPAWNS = [
  { x: 14, y: -57 }, { x: 42, y: -57 }, { x: 58, y: -20 }, { x: 58, y: 26 }, { x: -58, y: -30 },
];
