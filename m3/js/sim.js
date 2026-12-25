// 붉은 전선 M3 — 대형 오픈맵(120×120m) 자유도 전술 시뮬레이션
//
// · 모든 유저 입력은 명령 함수(cmd*)로만 들어온다:
//     cmdMoveSquad, cmdFocusTarget, cmdThrowGrenade, cmdCallMortar, cmdMedicHeal,
//     cmdReinforce(kind,x,y), cmdBuildSandbag(x,y), cmdJeepMove(x,y), cmdJeepBoard, cmdJeepUnboard
//   → applyCommand({type,...}) 하나로 네트워크(멀티플레이) 명령 디스패치를 교체할 수 있는 구조 유지.
// · 렌더링 의존성 없음 — Node 헤드리스 시뮬레이션 가능.
// · 5개 거점 자유 점령(claim -100..+100) · CP 경제 · 증원/건설 · 지프 주행/탑승 · 적 전선 반응 AI · 승리/패배.

import {
  SIN50, COS50, WORLD_W, WORLD_H, MAP_SCALE, OBJECTIVES, ROADS, RIVER, BRIDGE, OBSTACLES, COVER_ZONES,
  ALLY_SPAWNS, ALLY_SLOTS, JEEP_START, REINFORCE, SQUAD_MAX, SANDBAG_MAX, CP_START,
  CP_CAPTURE, AXIS_EDGE_SPAWNS,
  RESPAWN_DELAY, SPAWN_QUEUE, SANDBAG_HP, SANDBAG_SMALL_DMG, SANDBAG_BLAST_DMG,
  HASH_CELL, HASH_MAX_RANGE, FSM_STATES, AI_TICK_HZ,
  // M4-B
  BATTALION_SIZE, ALLY_TOTAL, AXIS_TOTAL, ALLY_COMPANIES, AXIS_GARRISON, AXIS_PATROLS, AXIS_SUPPORT,
  HQ_PASSIVE, KILL_REWARD, KILL_PERSONAL, KILL_HQ, AXIS_FUND_START, AXIS_PASSIVE, FUND_RESERVE, MONEY_START,
  SHOP_ITEMS, SHOP_BY_KEY, STAMINA_DRAIN_S, EXHAUST_S, EXHAUST_SPEED_MUL, STAMINA_RECOVER_PER_S,
  MORTAR_COST, FLARE, AIRSTRIKE, JEEP, TENT, FORT, TENT_MAX_PER_TEAM,
} from "./config.js";
import { Director, M4C, CHARGE, SMOKE, axisRoleFor, AXIS_ROLE_PLAN } from "./m4c_director.js";
import {
  MOTION, updateFacing, separate, steerWhisker, advanceWalk, triggerRecoil, applyKnockback, updateExtras, corpseAlpha,
} from "./m4c_motion.js";

export {
  RESPAWN_DELAY, SPAWN_QUEUE, SANDBAG_HP, HASH_CELL, HASH_MAX_RANGE, FSM_STATES, AI_TICK_HZ,
  BATTALION_SIZE, ALLY_TOTAL, AXIS_TOTAL, SHOP_ITEMS, STAMINA_DRAIN_S, EXHAUST_S, FLARE, AIRSTRIKE, JEEP, TENT, FORT,
  HQ_PASSIVE, CP_CAPTURE, KILL_PERSONAL, KILL_HQ, MORTAR_COST,
  M4C, CHARGE, SMOKE, MOTION, AXIS_ROLE_PLAN,
};
export const AI_TICK_DT = 1 / AI_TICK_HZ;

// ============================================================================
// M4-A 8m 공간 해시 그리드 — M4-B 100v100 코어 인터페이스 동결
//   · 셀 크기 8m 균일 그리드 · rebuild(units) → query3x3(x,y) / query(x,y,r)
//   · 3×3 이웃 조회: 셀 8m × 3 = 24m 블록(셀 중심 기준 반경 ±12m, 대각 16.97m)
//   · 최장 사거리 22m: 같은 query(x,y,r)가 반경에 닿는 셀만(최대 7×7) 정확히 순회 → O(1) 셀 조회
// ============================================================================
export class SpatialHash {
  constructor(cell = HASH_CELL) {
    this.cell = cell;
    this.cells = new Map();
    this.rebuildCount = 0;
    this.queryCount = 0;
    this.lastCellsVisited = 0;
    this.dirty = true;
  }
  _key(cx, cy) { return (cx + 128) * 4096 + (cy + 128); }
  cellOf(x, y) { return [Math.floor(x / this.cell), Math.floor(y / this.cell)]; }
  clear() { this.cells.clear(); }
  insert(u) {
    const cx = Math.floor(u.x / this.cell), cy = Math.floor(u.y / this.cell);
    const k = this._key(cx, cy);
    let a = this.cells.get(k);
    if (!a) { a = []; this.cells.set(k, a); }
    a.push(u);
  }
  rebuild(units) {
    this.clear();
    for (const u of units) if (u.alive) this.insert(u);
    this.rebuildCount++;
    this.dirty = false;
    return this;
  }
  // 3×3 이웃 셀 조회 (반경 ≤ 8m 근거리: 의무병·엄폐·폭발 등)
  query3x3(x, y, out) {
    out.length = 0;
    const cx = Math.floor(x / this.cell), cy = Math.floor(y / this.cell);
    let visited = 0;
    for (let ix = cx - 1; ix <= cx + 1; ix++) {
      for (let iy = cy - 1; iy <= cy + 1; iy++) {
        visited++;
        const a = this.cells.get(this._key(ix, iy));
        if (a) for (let i = 0; i < a.length; i++) out.push(a[i]);
      }
    }
    this.lastCellsVisited = visited; this.queryCount++;
    return out;
  }
  // 반경 r 원 안 유닛 조회 — r ≤ 8m면 3×3 이하, 최장 사거리 22m까지 정확 커버
  query(x, y, r, out) {
    out.length = 0;
    const c0x = Math.floor((x - r) / this.cell), c1x = Math.floor((x + r) / this.cell);
    const c0y = Math.floor((y - r) / this.cell), c1y = Math.floor((y + r) / this.cell);
    const r2 = r * r;
    let visited = 0;
    for (let ix = c0x; ix <= c1x; ix++) {
      for (let iy = c0y; iy <= c1y; iy++) {
        visited++;
        const a = this.cells.get(this._key(ix, iy));
        if (!a) continue;
        for (let i = 0; i < a.length; i++) {
          const u = a[i];
          const dx = u.x - x, dy = u.y - y;
          if (dx * dx + dy * dy <= r2) out.push(u);
        }
      }
    }
    this.lastCellsVisited = visited; this.queryCount++;
    return out;
  }
  stats() {
    return { cell: this.cell, cells: this.cells.size, rebuilds: this.rebuildCount, queries: this.queryCount, lastCellsVisited: this.lastCellsVisited };
  }
}

export const GRENADE_CD = 6;          // 수류탄 쿨다운 6초
export const GRENADE_FUSE = 1.0;      // 투척 후 1.0초 지연 폭발
export const MORTAR_CD = 14;          // 박격포 쿨다운 14초 (무전병 부재)
export const MORTAR_CD_RADIO = 9;     // 무전병 생존 시 단축
export const MORTAR_WARN = 1.6;       // 1.6초 예고 후 3연발
export const MORTAR_SHELLS = 3;
export const MORTAR_SHELL_GAP = 0.3;
export const MEDIC_HEAL_CD = 8;       // 응급치료 쿨다운 8초
export const MEDIC_HEAL_AMOUNT = 22;  // 즉시 소량 회복
export const MEDIC_HEAL_RADIUS = 6.0;
export const HQ_HEAL_RATE = 2.5;      // 본진 반경 내 초당 회복

export const JEEP_SPEED = 11.5;       // m/s (보병의 4~5배)
export const JEEP_TURN = 2.8;         // rad/s
export const JEEP_CAPACITY = 5;       // M4-B: 운전병 포함 최대 5명 동승

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const hypot = Math.hypot;

export function claimOwner(claim) {
  if (claim >= 99.5) return 0;
  if (claim <= -99.5) return 1;
  return -1;
}

// ---------------------------------------------------------------- 지형 판정
export function riverAt(y) {
  const T = RIVER;
  if (y <= T[0][0]) return { cx: T[0][1], hw: T[0][2] };
  for (let i = 1; i < T.length; i++) {
    if (y <= T[i][0]) {
      const a = T[i - 1], b = T[i];
      const k = (y - a[0]) / (b[0] - a[0]);
      return { cx: a[1] + (b[1] - a[1]) * k, hw: a[2] + (b[2] - a[2]) * k };
    }
  }
  const z = T[T.length - 1];
  return { cx: z[1], hw: z[2] };
}

export function inRiver(x, y) {
  const r = riverAt(y);
  if (Math.abs(x - r.cx) >= r.hw) return false;
  if (x >= BRIDGE.x0 && x <= BRIDGE.x1 && y >= BRIDGE.y0 && y <= BRIDGE.y1) return false;
  return true;
}

// 도로 그래프 (지프 경로 탐색)
function buildRoadGraph() {
  const pts = [];
  const key = new Map();
  const addPt = (x, y) => {
    const k = x.toFixed(2) + "," + y.toFixed(2);
    if (key.has(k)) return key.get(k);
    const i = pts.length;
    pts.push([x, y]);
    key.set(k, i);
    return i;
  };
  const edges = [];
  for (const line of ROADS) {
    let prev = -1;
    for (const [x, y] of line) {
      const i = addPt(x, y);
      if (prev >= 0 && prev !== i) edges.push([prev, i]);
      prev = i;
    }
  }
  const adj = pts.map(() => []);
  for (const [a, b] of edges) {
    const d = hypot(pts[a][0] - pts[b][0], pts[a][1] - pts[b][1]);
    adj[a].push([b, d]);
    adj[b].push([a, d]);
  }
  return { pts, adj };
}
const ROAD = buildRoadGraph();

function segBlocked(ax, ay, bx, by) {
  const d = hypot(bx - ax, by - ay);
  const n = Math.max(1, Math.ceil(d / 1.0));
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    if (inRiver(ax + (bx - ax) * t, ay + (by - ay) * t)) return true;
  }
  return false;
}

function rangeOfBase(u) {
  if (u.team === 0) return u.kind === "mg" ? 22 : u.kind === "radio" ? 19 : u.kind === "medic" ? 0 : 18;
  return u.kind === "mg" ? 21 : 16;
}

export class Sim {
  constructor() {
    this.reset();
  }

  reset() {
    this.time = 0;
    this.phase = "play";           // 'play' | 'victory' | 'defeat'
    this.defeatReason = null;      // 'wipe' | 'hq'
    this.endless = false;
    this.score = 0;
    this.kills = 0;
    this.cp = CP_START;            // 본진 자금 (팀·지원·병력·진지·텐트·무전·지프 수리/탄환)
    this.cpEarned = 0;
    this.cpSpent = 0;
    this.playerMoney = MONEY_START;   // 개인 돈($) — 상점 개인 물품 6종 전용
    this.moneyEarned = 0;
    this.axisFund = AXIS_FUND_START;  // 적 본진 자금 (적 NPC 자율 구축)
    this.upgrades = { ammo: 0, grenade: 0, armor: 0, boots: 0, binoculars: 0 };
    this.night = 0;                   // main.js가 날씨 밤 강도(0..1)를 넣어준다 (텐트 쿨다운 단축·조명탄 판정)
    this.objectives = OBJECTIVES.map((o) => ({
      id: o.id, name: o.name, short: o.short, desc: o.desc, x: o.x, y: o.y, r: o.r,
      claim: o.start, income: o.income, cover: o.cover,
      owner: claimOwner(o.start), alliesInside: 0, enemiesInside: 0,
      captureFlash: 0, lastReactT: -99,
      // 스폰 큐: 본진(hq·axis) 2자리·3초 / 점점 거점 1자리·6초
      spawnCd: 0, spawnCount: 0,
    }));
    this.cooldown = { grenade: 0, mortar: 0, medic: 0, flare: 0, airstrike: 0, charge: 0, smoke: 0 };
    this.grenades = [];
    this.mortarCalls = [];
    this.healMarks = [];
    this.flares = [];
    this.airstrikes = [];
    this.bombs = [];
    // M4-C 연막 · 피드 · 배너 · 전군 버프 타이머
    this.smokes = [];
    this.killFeed = [];
    this.banners = [];
    this.chargeT = 0;          // cmdCharge +25% 속도 지속
    this.surgeBuffT = 0;       // Charge Surge +25% 속도 지속
    this.moveMarker = null;
    this.focusId = null;
    this.trauma = 0;
    this.units = [];
    this.sandbags = [];
    this.tents = [];
    this.tentSeq = 1;
    this.particles = [];
    this.decals = [];
    this.lights = [];
    this.tracers = [];
    this.events = [];
    this.sfx = [];                 // 렌더링 독립 사운드 이벤트 큐 → main.js 가 audio.play 로 소생
    this.impactMarks = [];         // 탄착 충격파·물보라 파문
    this.respawnQueue = [];        // 리스폰 큐 (양군 동일 공정)
    this.hash = new SpatialHash(HASH_CELL);   // 8m 공간 해시 (20Hz AI 틱마다 rebuild)
    this.aiAcc = 0;
    this.aiTicks = 0;
    this._qbuf = [];
    this._qbuf2 = [];
    // M4-B 자율 대대 3개 중대 (M4-C: 목표 큐·상태기계는 Director 가 초기화)
    this.companies = ALLY_COMPANIES.map((c, i) => ({
      id: c.id, objId: c.objId, anchor: { x: c.anchor.x, y: c.anchor.y },
      members: [], route: null, routeGoal: null, holdAng: Math.PI / 2 + (i - 1) * 0.8, seed: i * 2.7 + 0.4, start: { x: c.anchor.x, y: c.anchor.y },
    }));
    this.bnAcc = 0;
    this.director = new Director(this);
    this.buildCd = { allyFort: 0, axisFort: 0, allyTent: 10, axisTent: 10, allyTentLock: 0, axisTentLock: 0 };
    this.jeep = {
      x: JEEP_START.x, y: JEEP_START.y, heading: JEEP_START.heading,
      speed: 0, path: [], dest: null, moving: false, dustT: 0, stuckT: 0,
      hp: JEEP.hp, maxHp: JEEP.hp, mgAmmo: JEEP.mgMax, mgMax: JEEP.mgMax, mgGap: 0, mgBurst: 0, mgPause: 0,
      hitT: 0, destroyed: false, respawnT: 0, serviceT: 0.3, mgShots: 0,
    };
    this.axisDirector = { waves: [], nextReinforce: 24, nextProbe: 50, endlessT: 6 };
    this.nextId = 1;
    this.stats = {
      shots: 0, hits: 0, kills: 0, explosions: 0, captures: 0, axisCaptures: 0, axisWaves: 0,
      heals: 0, grenades: 0, mortars: 0, sandbags: 0, reinforcements: 0, jeepDrives: 0, jeepDistance: 0,
      commands: { move: 0, focus: 0, grenade: 0, mortar: 0, medic: 0, reinforce: 0, sandbag: 0, jeep: 0, flare: 0, airstrike: 0, shop: 0, charge: 0, smoke: 0 },
      // M4-A 동결 기능
      sandbagsDestroyed: 0, sandbagHits: 0,
      impacts: { ground: 0, water: 0, ricochet: 0 },
      respawns: 0, allyRespawns: 0, axisRespawns: 0, queuedReinforce: 0,
      radioSupport: 0, autoHeals: 0,
      fsmTransitions: 0, fsmByState: { idle: 0, advance: 0, cover: 0, flank: 0, suppress: 0, retreat: 0, need_heal: 0, defend: 0 },
      sfx: {},
      // M4-B v14-B3 이식
      fortsBuilt: 0, fortCancels: 0, tentsBuilt: 0, tentsDestroyed: 0, tentsCancelled: 0, refunds: 0, dismantles: 0,
      shopBuys: 0, flareCalls: 0, airstrikes: 0, airstrikeBombs: 0, strafeRounds: 0,
      jeepMgShots: 0, jeepRepairs: 0, jeepRearms: 0, jeepDestroyed: 0, jeepRespawns: 0,
      staminaExhaust: 0, tentRespawns: 0, hqFromKills: 0, personalFromKills: 0, battalionRespawns: 0,
      // M4-C
      surges: 0, surgeMortars: 0, surgeFlanks: 0, supportMortars: 0, smokeClouds: 0, charges: 0, smokeCalls: 0,
      counterWaves: 0, reserveWaves: 0, companyTransitions: 0, companyRepaths: 0,
      companyStates: { MARCH: 0, ASSAULT: 0, CAPTURE: 0, REGROUP: 0, REDEPLOY: 0 },
    };
    this._spawnAllies();
    this._spawnBattalion();
    this._spawnAxisInitial();
    this.hash.rebuild(this.units);
  }

  // ---------------------------------------------------------------- 상태 getter
  get combat() { return this.phase === "play" && this.units.some((u) => u.team === 1 && u.alive); }
  getObjective(id) { return this.objectives.find((o) => o.id === id); }
  ownedObjectives(team) { return this.objectives.filter((o) => o.owner === team); }
  hasRadio() { return this.units.some((u) => u.team === 0 && u.squad && u.kind === "radio" && u.alive); }
  hasMedic() { return this.units.some((u) => u.team === 0 && u.squad && u.kind === "medic" && u.alive); }
  mortarCdMax() { return this.hasRadio() ? MORTAR_CD_RADIO : MORTAR_CD; }
  rangeOf(u) {
    let rg = rangeOfBase(u);
    if (u.team === 0 && u.squad) rg *= 1 + 0.10 * (this.upgrades.binoculars || 0);
    return rg;
  }
  alliesAlive() { return this.units.filter((u) => u.team === 0 && u.alive).length; }
  squadAlive() { return this.units.filter((u) => u.team === 0 && u.alive && u.squad).length; }
  battalionAlive() { return this.units.filter((u) => u.team === 0 && u.alive && u.battalion).length; }
  axisAlive() { return this.units.filter((u) => u.team === 1 && u.alive).length; }
  jeepBoarded() { return this.units.filter((u) => u.team === 0 && u.alive && u.inJeep); }
  cpRate() { return HQ_PASSIVE + this.objectives.reduce((s, o) => s + (o.owner === 0 ? o.income : 0), 0); }
  grenadeCdMax() { return Math.max(1.5, GRENADE_CD - 2 * (this.upgrades.grenade || 0)); }

  // ---------------------------------------------------------------- 유닛 생성
  _mkUnit(o) {
    return Object.assign({
      id: this.nextId++, team: 0, role: "allied_rifle", kind: "rifle", slot: 0,
      squad: false, battalion: false, company: null,
      x: 0, y: 0, homeX: 0, homeY: 0, orderX: 0, orderY: 0,
      vx: 0, vy: 0, alive: true, hp: 100, maxHp: 100,
      facing: 0, aimAngle: 0,
      fireTimer: 0.35 + Math.random() * 0.9, burstLeft: 0, burstGap: 0,
      muzzleT: 0, hitT: 0, deadAge: 0, moving: false, walkPhase: Math.random() * 3,
      state: "hold", healTimer: 1.2 + Math.random() * 1.0,
      barT: 0, selected: false,
      tint: [1, 1, 1], scale: 1.0, alpha: 1,
      // 적 AI / 분쫜 상태
      ai: null, objId: null, postX: 0, postY: 0, patrol: null, patrolIdx: 0,
      route: [], assaultId: null, pauseT: 0, stuckT: 0, inJeep: false,
      // 8상태 FSM (idle·advance·cover·flank·suppress·retreat·need_heal·defend) · 20Hz 틱
      fsm: "idle", fsmCd: 0, fsmT: 0, fsmReason: "spawn", fsmX: null, fsmY: null,
      targetId: null, _tgt: null, flankT: 0, flankDir: 1, retreat: false, needHealCall: false,
      autoCd: 12,
      // M4-B 보병 스태미나·탈진 (v14-A2)
      stamina: 100, maxStamina: 100, exhausted: false, exhT: 0,
      // M4-C 모션 필드
      recoilT: 0, knockT: 0, knockVx: 0, knockVy: 0, crouch: false, dir8: null, deathDir: 1, blockedWalk: false, axRole: null,
    }, o);
  }

  _spawnAllies() {
    ALLY_SPAWNS.forEach((s, i) => {
      const def = REINFORCE[s.kind] || REINFORCE.rifle;
      const hp = def.hp || 100;
      this.units.push(this._mkUnit({
        team: 0, squad: true, role: s.role, kind: s.kind, slot: i,
        x: s.x, y: s.y, homeX: s.x, homeY: s.y, orderX: s.x, orderY: s.y,
        hp, maxHp: hp, facing: Math.PI, aimAngle: Math.PI,
        tint: [1.0, 0.995, 0.96], state: "hold", fsm: "idle",
      }));
    });
  }

  // M4-B 자율 AI 아군 대대 88명 (3개 중대 × 28~30명) — 본진 주변 시작 → 각자 거점으로 진격
  _spawnBattalion() {
    for (const c of this.companies) {
      const cfg = ALLY_COMPANIES.find((x) => x.id === c.id);
      let idx = 0;
      for (const [kind, count] of Object.entries(cfg.kinds)) {
        const def = REINFORCE[kind];
        for (let k = 0; k < count; k++) {
          const ang = idx * 2.399963 + c.seed;
          const rad = 1.2 + 1.15 * Math.sqrt(idx);
          let x = c.anchor.x + Math.cos(ang) * rad, y = c.anchor.y + Math.sin(ang) * rad * 0.8;
          x = clamp(x, -WORLD_W / 2 + 1, WORLD_W / 2 - 1); y = clamp(y, -WORLD_H / 2 + 1, WORLD_H / 2 - 1);
          if (this.blockedAt(x, y)) { const p = this._nearestFree(x, y, 5); if (p) { x = p.x; y = p.y; } }
          const hp = def.hp || 100;
          const u = this._mkUnit({
            team: 0, squad: false, battalion: true, company: c.id, role: def.role, kind, slot: 0,
            x, y, homeX: x, homeY: y, orderX: x, orderY: y,
            hp, maxHp: hp, facing: Math.PI, aimAngle: Math.PI,
            tint: [1.0, 0.995, 0.96], state: "hold", fsm: "idle",
            autoCd: kind === "radio" ? 18 + Math.random() * 10 : 12,
          });
          this.units.push(u);
          c.members.push(u);
          idx++;
        }
      }
    }
  }

  _spawnAxisDefender(objId, x, y, kind = "rifle", hpBonus = 0, axRole = "static") {
    const isMg = kind === "mg";
    const hp = (isMg ? 112 : 82) + hpBonus;
    const u = this._mkUnit({
      team: 1, role: "enemy_rifle", kind: isMg ? "mg" : "rifle",
      x, y, homeX: x, homeY: y, orderX: x, orderY: y,
      hp, maxHp: hp, facing: 0, aimAngle: 0, tint: [0.93, 0.97, 1.0], state: "hold", fsm: "defend",
    });
    u.ai = "defend"; u.objId = objId; u.postX = x; u.postY = y; u.route = [];
    u.axRole = axRole;
    this.units.push(u);
    this.hash.dirty = true;
    return u;
  }

  // 적군 초기 100명: 5개 거점 수비(80) + 순찰(12) + 전선 지원(8)
  _spawnAxisInitial() {
    for (const [objId, g] of Object.entries(AXIS_GARRISON)) {
      const o = this.getObjective(objId);
      if (!o) continue;
      for (let i = 0; i < g.total; i++) {
        const kind = i < g.mg ? "mg" : "rifle";
        const ang = i * 2.399963 + o.x * 0.37;
        const rad = o.r * (0.28 + 0.62 * ((i * 0.6180339) % 1));
        let x = clamp(o.x + Math.cos(ang) * rad, -WORLD_W / 2 + 1.5, WORLD_W / 2 - 1.5);
        let y = clamp(o.y + Math.sin(ang) * rad * 0.9, -WORLD_H / 2 + 1.5, WORLD_H / 2 - 1.5);
        if (this.blockedAt(x, y)) { const q = this._nearestFree(x, y, 6, o); if (q) { x = q.x; y = q.y; } else { x = o.x; y = o.y; } }
        this._spawnAxisDefender(objId, x, y, kind, 0, axisRoleFor(objId, i));
      }
    }
    for (const p of AXIS_PATROLS) {
      p.kinds.forEach((kind, i) => {
        const idx = (1 + i) % p.route.length;
        const [x, y] = p.route[idx];
        const u = this._spawnAxisDefender("axis", x + (i - 1) * 0.8, y + 0.7, kind, 0, "assault");
        u.ai = "patrol"; u.patrol = p.route; u.patrolIdx = (idx + 1) % p.route.length;
        u.pauseT = 0.6 + i * 0.7; u.postX = 0; u.postY = 0; u.objId = null;
        u.fsm = "advance"; u.fsmReason = "patrol";
      });
    }
    const so = this.getObjective(AXIS_SUPPORT.objId);
    if (so) {
      for (let i = 0; i < AXIS_SUPPORT.total; i++) {
        const kind = i < AXIS_SUPPORT.mg ? "mg" : "rifle";
        const ang = Math.PI / 2 + (i - (AXIS_SUPPORT.total - 1) / 2) * 0.32;
        const rad = so.r * 1.05;
        let x = clamp(so.x + Math.cos(ang) * rad * 0.9, -WORLD_W / 2 + 1.5, WORLD_W / 2 - 1.5);
        let y = clamp(so.y + Math.sin(ang) * rad, -WORLD_H / 2 + 1.5, WORLD_H / 2 - 1.5);
        if (this.blockedAt(x, y)) { const q = this._nearestFree(x, y, 6); if (q) { x = q.x; y = q.y; } }
        this._spawnAxisDefender(AXIS_SUPPORT.objId, x, y, kind, 0, axisRoleFor("support", i));
      }
    }
  }

  // ---------------------------------------------------------------- 지형 · 경로 도우미
  _tileBlocked(x, y, ignoreSandbag = false) {
    if (inRiver(x, y)) return true;
    for (const o of OBSTACLES) {
      const dx = x - o.x, dy = y - o.y;
      if (dx * dx + dy * dy < o.r * o.r) return true;
    }
    if (!ignoreSandbag) {
      for (const s of this.sandbags) {
        if (s.build !== undefined && s.build < 1) continue;   // 건설 중인 진지는 아직 장애물이 아니다
        const dx = x - s.x, dy = y - s.y;
        if (dx * dx + dy * dy < 0.95 * 0.95) return true;
      }
    }
    return false;
  }

  blockedAt(x, y, ignoreSandbag = false) {
    if (Math.abs(x) > WORLD_W / 2 - 0.6 || Math.abs(y) > WORLD_H / 2 - 0.6) return true;
    return this._tileBlocked(x, y, ignoreSandbag);
  }

  _segClear(ax, ay, bx, by, ignoreSandbag = false) {
    const d = hypot(bx - ax, by - ay);
    const n = Math.max(1, Math.ceil(d / 0.7));
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      if (this._tileBlocked(ax + (bx - ax) * t, ay + (by - ay) * t, ignoreSandbag)) return false;
    }
    return true;
  }

  _nearestFree(x, y, maxR = 4, zone = null) {
    for (let r = 0.9; r <= maxR; r += 0.7) {
      for (let k = 0; k < 12; k++) {
        const a = k * Math.PI / 6;
        const px = clamp(x + Math.cos(a) * r, -WORLD_W / 2 + 1, WORLD_W / 2 - 1);
        const py = clamp(y + Math.sin(a) * r, -WORLD_H / 2 + 1, WORLD_H / 2 - 1);
        if (this.blockedAt(px, py)) continue;
        if (zone && hypot(px - zone.x, py - zone.y) > zone.r - 0.5) continue;
        return { x: px, y: py };
      }
    }
    return null;
  }

  _allyZoneAt(x, y) {
    for (const o of this.objectives) {
      if (o.owner !== 0) continue;
      if (hypot(x - o.x, y - o.y) <= o.r) return o;
    }
    return null;
  }

  _nextFreeSlot() {
    const used = new Set();
    for (const u of this.units) if (u.team === 0 && u.alive && u.squad) used.add(u.slot);
    for (let i = 0; i < SQUAD_MAX; i++) if (!used.has(i)) return i;
    return 0;
  }

  // ---------------------------------------------------------------- M4-A 사운드 이벤트 · 리스폰 큐 · FSM 도우미
  _sfx(kind, x, y, opt) {
    this.sfx.push({ kind, x: x || 0, y: y || 0, vol: opt && opt.vol, t: this.time });
    this.stats.sfx[kind] = (this.stats.sfx[kind] || 0) + 1;
    if (this.sfx.length > 96) this.sfx.splice(0, this.sfx.length - 96);
  }

  _nearestOwnedObjective(team, x, y) {
    let best = null, bd = 1e9;
    for (const o of this.objectives) {
      if (o.owner !== team) continue;
      const d = hypot(o.x - x, o.y - y);
      if (d < bd) { bd = d; best = o; }
    }
    return best;
  }

  queuedAllyCount() {
    let n = 0;
    for (const e of this.respawnQueue) if (e.team === 0 && e.squad !== false) n++;
    return n;
  }
  queuedBattalionCount() {
    let n = 0;
    for (const e of this.respawnQueue) if (e.team === 0 && e.battalion) n++;
    return n;
  }
  queuedAxisCount() {
    let n = 0;
    for (const e of this.respawnQueue) if (e.team === 1) n++;
    return n;
  }

  // 리스폰 지점 선택: 팀 소유 거점 + 완성된 야전 텐트(전선 리스폰 거점) 중 가장 가까운 곳 (텐트 약간 우선)
  _pickRespawnSource(team, x, y) {
    let best = null, bd = 1e9;
    for (const o of this.objectives) {
      if (o.owner !== team) continue;
      const d = hypot(o.x - x, o.y - y);
      if (d < bd) { bd = d; best = { spawnObjId: o.id, tentId: null }; }
    }
    for (const t of this.tents) {
      if (t.team !== team || t.build < 1 || t.hp <= 0) continue;
      const d = hypot(t.x - x, t.y - y) - 5;
      if (d < bd) { bd = d; best = { spawnObjId: null, tentId: t.id }; }
    }
    return best;
  }

  // 리스폰 큐 등록: 병종별 리스폰 대기(RESPAWN_DELAY) 후 스폰 큐(본진 2자리·3초 / 거점·텐트 1자리·6초)를 거쳐 출현
  _enqueueRespawn(e) {
    const delay = RESPAWN_DELAY[e.kind] !== undefined ? RESPAWN_DELAY[e.kind] : 8;
    const entry = Object.assign({
      id: this.nextId++, team: 0, kind: "rifle", role: "allied_rifle", slot: null,
      delay, t: delay, ready: false, spawnObjId: null, tentId: null, x: null, y: null, hx: null, hy: null,
      manual: false, targetId: null, assault: false, postObjId: null, waveNew: false, bonus: 0,
      squad: true, battalion: false, company: null, bundle: null, axRole: null,
    }, e);
    entry.delay = delay; entry.t = delay; entry.ready = false;
    this.respawnQueue.push(entry);
    return entry;
  }

  _doRespawn(e, o, tent) {
    if (e.team === 0) {
      const isBn = !!e.battalion;
      if (isBn) { if (this.battalionAlive() >= BATTALION_SIZE) return null; }
      else if (this.squadAlive() >= SQUAD_MAX) return null;
      const base = this.objectives[0];
      let obj = o;
      if (!obj || obj.owner !== 0) obj = this._nearestOwnedObjective(0, e.hx === null ? (tent ? tent.x : obj ? obj.x : 0) : e.hx, e.hy === null ? (tent ? tent.y : obj ? obj.y : 0) : e.hy) || base;
      let sx, sy;
      if (tent && tent.build >= 1 && tent.hp > 0) {
        const ang = Math.random() * Math.PI * 2, rr = 1.2 + Math.random() * 1.6;
        sx = tent.x + Math.cos(ang) * rr; sy = tent.y + Math.sin(ang) * rr * 0.8;
        if (this.blockedAt(sx, sy)) { const q = this._nearestFree(tent.x, tent.y, 5.0); if (q) { sx = q.x; sy = q.y; } else { sx = tent.x; sy = tent.y + 1.2; } }
      } else if (!isBn && e.manual && e.x !== null && e.y !== null && !this.blockedAt(e.x, e.y) && hypot(e.x - obj.x, e.y - obj.y) <= obj.r) {
        sx = e.x; sy = e.y;
      } else {
        const ang = Math.random() * Math.PI * 2, rr = Math.random() * Math.max(1.0, obj.r * 0.55);
        sx = obj.x + Math.cos(ang) * rr; sy = obj.y + Math.sin(ang) * rr;
        if (this.blockedAt(sx, sy)) {
          const q = this._nearestFree(obj.x, obj.y, 6.0, obj);
          if (q) { sx = q.x; sy = q.y; } else { sx = obj.x; sy = obj.y; }
        }
      }
      let slot = e.slot;
      if (!isBn) {
        if (slot === null || slot === undefined || this.units.some((u) => u.team === 0 && u.alive && u.squad && u.slot === slot)) slot = this._nextFreeSlot();
      } else slot = 0;
      const def = REINFORCE[e.kind] || REINFORCE.rifle;
      const hp = def.hp || 100;
      const u = this._mkUnit({
        team: 0, squad: !isBn, battalion: isBn, company: isBn ? e.company : null,
        role: e.role || def.role || "allied_rifle", kind: e.kind || "rifle", slot,
        x: sx, y: sy, homeX: sx, homeY: sy, orderX: sx, orderY: sy,
        hp, maxHp: hp, facing: Math.PI, aimAngle: Math.PI,
        tint: [1.0, 0.995, 0.96], state: "hold", fsm: "idle", fsmReason: "respawn",
        autoCd: e.kind === "radio" ? (isBn ? 18 + Math.random() * 10 : 12) : 12,
      });
      this.units.push(u);
      if (isBn) {
        const c = this.companies.find((x) => x.id === e.company);
        if (c) c.members.push(u);
      }
      this.hash.dirty = true;
      this.stats.respawns++; this.stats.allyRespawns++;
      if (isBn) this.stats.battalionRespawns++;
      this.healMarks.push({ x: sx, y: sy, t: 0, life: 0.6, r: 1.1 });
      this._sfx("reinforce", sx, sy, { vol: 0.55 });
      return u;
    }
    // 적군: 같은 규칙(병종 지연 → 거점·텐트 스폰 큐)
    if (this.axisAlive() >= AXIS_TOTAL) return null;
    const obj = (o && o.owner === 1) ? o : (this._nearestOwnedObjective(1, e.hx === null ? (tent ? tent.x : 0) : e.hx, e.hy === null ? (tent ? tent.y : 0) : e.hy) || this.getObjective("axis"));
    let sx, sy;
    if (tent && tent.build >= 1 && tent.hp > 0) {
      const ang = Math.random() * Math.PI * 2, rr = 1.2 + Math.random() * 1.6;
      sx = tent.x + Math.cos(ang) * rr; sy = tent.y + Math.sin(ang) * rr * 0.8;
      if (this.blockedAt(sx, sy)) { const q = this._nearestFree(tent.x, tent.y, 5.0); if (q) { sx = q.x; sy = q.y; } }
    } else if (obj && obj.owner === 1) {
      const ang = Math.random() * Math.PI * 2, rr = 2.0 + Math.random() * Math.max(1.0, obj.r * 0.55);
      sx = obj.x + Math.cos(ang) * rr; sy = obj.y + Math.sin(ang) * rr;
      if (this.blockedAt(sx, sy)) {
        const q = this._nearestFree(obj.x, obj.y, 9.0);
        if (q) { sx = q.x; sy = q.y; } else { sx = obj.x; sy = obj.y; }
      }
    } else {
      const ed = AXIS_EDGE_SPAWNS[(e.id || 0) % AXIS_EDGE_SPAWNS.length];
      sx = ed.x + (Math.random() - 0.5) * 2; sy = ed.y + (Math.random() - 0.5) * 2;
    }
    const u = this._spawnAxisDefender(e.postObjId || (obj ? obj.id : "axis"), sx, sy, e.kind, e.bonus || 0, e.axRole || (e.assault ? "assault" : "static"));
    if (e.assault && e.targetId) this._startAssault(u, e.targetId);
    u.fsm = e.assault ? "advance" : "defend"; u.fsmReason = "respawn";
    this.hash.dirty = true;
    this.stats.axisRespawns++;
    if (e.waveNew) this.stats.axisWaves++;
    return u;
  }

  _processRespawns(dt) {
    const RQ = this.respawnQueue;
    for (const e of RQ) {
      if (!e.ready) { e.t = Math.max(0, e.t - dt); if (e.t <= 0) { e.t = 0; e.ready = true; } }
    }
    // M4-C 묶음 웨이브: 같은 bundle 이 ready 되면 출발지 거점에서 한꺼번에(연속) 출현 — 1명씩 트리클 방지
    if (RQ.some((e) => e.bundle && e.ready)) {
      const groups = new Map();
      for (const e of RQ) {
        if (!e.bundle || !e.ready) continue;
        if (!groups.has(e.bundle)) groups.set(e.bundle, []);
        groups.get(e.bundle).push(e);
      }
      for (const [, list] of groups) {
        const first = list[0];
        let o = first.spawnObjId ? this.getObjective(first.spawnObjId) : null;
        if (o && o.owner !== 1) {
          const no = this._nearestOwnedObjective(1, o.x, o.y) || this.getObjective("axis");
          for (const e of list) e.spawnObjId = no ? no.id : null;
          o = no;
        }
        for (const e of list) {
          const idx = RQ.indexOf(e);
          if (idx >= 0) RQ.splice(idx, 1);
          if (this.axisAlive() + this.queuedAxisCount() > AXIS_TOTAL) continue;
          this._doRespawn(e, o, null);
        }
        if (o) o.spawnCd = Math.max(o.spawnCd, SPAWN_QUEUE.hqInterval);
        this.stats.bundleSpawns = (this.stats.bundleSpawns || 0) + 1;
      }
    }
    for (const o of this.objectives) {
      if (o.spawnCd > 0) o.spawnCd = Math.max(0, o.spawnCd - dt);
      if (o.spawnCd > 0) continue;
      const isBase = o.id === "hq" || o.id === "axis";
      const slots = isBase ? SPAWN_QUEUE.hqSlots : SPAWN_QUEUE.objSlots;
      const interval = isBase ? SPAWN_QUEUE.hqInterval : SPAWN_QUEUE.objInterval;
      let spawned = 0;
      for (let i = 0; i < RQ.length && spawned < slots; ) {
        const e = RQ[i];
        if (!e.ready || e.team !== o.owner || e.spawnObjId !== o.id) { i++; continue; }
        RQ.splice(i, 1);
        const u = this._doRespawn(e, o, null);
        if (u) spawned++; else break;
      }
      if (spawned > 0) { o.spawnCd = interval; o.spawnCount += spawned; }
    }
    // 야전 텐트 스폰 큐: 완성된 텐트 1자리 · 6초 간격 (전선 리스폰 거점)
    for (const t of this.tents) {
      if (t.build < 1 || t.hp <= 0) continue;
      if (t.spawnCd > 0) t.spawnCd = Math.max(0, t.spawnCd - dt);
      if (t.spawnCd > 0) continue;
      const i = RQ.findIndex((e) => e.ready && e.tentId === t.id && e.team === t.team);
      if (i < 0) continue;
      const e = RQ.splice(i, 1)[0];
      const u = this._doRespawn(e, null, t);
      if (u) { t.spawnCd = SPAWN_QUEUE.objInterval; this.stats.tentRespawns++; }
      else { RQ.push(e); t.spawnCd = 1; }
    }
    // 텐트 소실·거점 상실로 유효하지 않은 대기 항목 재배정 (완파 시 리스폰 해제 → 소유 거점으로)
    for (const e of RQ) {
      if (e.tentId !== null && !this.tents.some((t) => t.id === e.tentId && t.build >= 1 && t.hp > 0)) { e.tentId = null; e.spawnObjId = null; }
      if (e.tentId === null) {
        const o = e.spawnObjId !== null ? this.getObjective(e.spawnObjId) : null;
        if (!o || o.owner !== e.team) {
          let no = this._nearestOwnedObjective(e.team, e.hx === null ? 0 : e.hx, e.hy === null ? 0 : e.hy);
          if (!no && e.team === 0) no = this.objectives[0];
          e.spawnObjId = no ? no.id : null;
        }
      }
    }
    // 거점이 없는 측(적 거점 전멸 등) — 준비된 항목은 가장자리에서 직접 출현
    for (let i = 0; i < RQ.length; ) {
      const e = RQ[i];
      if (e.ready && e.tentId === null && e.spawnObjId === null) { RQ.splice(i, 1); this._doRespawn(e, null, null); continue; }
      i++;
    }
  }

  _setFsm(u, state, reason, force = false) {
    if (u.fsm === state) { if (reason) u.fsmReason = reason; return false; }
    if (!force && u.fsmCd > 0) return false;
    u.fsm = state;
    u.fsmT = 0;
    u.fsmReason = reason || state;
    u.fsmCd = state === "flank" ? 1.8 : 0.55 + Math.random() * 0.3;
    this.stats.fsmTransitions++;
    this.stats.fsmByState[state] = (this.stats.fsmByState[state] || 0) + 1;
    return true;
  }

  _aiTick() {
    this.aiTicks++;
    this.hash.rebuild(this.units);
    for (const u of this.units) {
      if (!u.alive || u.inJeep) { u.targetId = null; u._tgt = null; continue; }
      if (u.fsmCd > 0) u.fsmCd = Math.max(0, u.fsmCd - AI_TICK_DT);
      u.fsmT += AI_TICK_DT;
      const tgt = this._pickTargetHash(u);
      u._tgt = tgt; u.targetId = tgt ? tgt.id : null;
      if (u.team === 0) this._decideAllyFsm(u, tgt);
      else this._decideEnemyFsm(u, tgt);
      // M4-C 엄폐 숙임 자세 (20Hz 캐시 — 렌더링 전용)
      const covState = u.fsm === "cover" || u.fsm === "defend" || u.fsm === "suppress" || u.fsm === "need_heal" || u.fsm === "idle";
      u.crouch = !u.moving && covState && this._inCover(u);
    }
  }

  _targetObj(u) {
    const t = u._tgt;
    if (t && t.alive) return t;
    return null;
  }

  _pickTargetHash(u) {
    if (u.kind === "medic" && u.team === 0) return null;
    const rg = this.rangeOf(u);
    const cands = this.hash.query(u.x, u.y, rg, this._qbuf);
    if (u.team === 0) {
      if (this.focusId) {
        for (const e of cands) if (e.id === this.focusId && e.team === 1 && e.alive) return e;
      }
      let best = null, bd = 1e9;
      for (const e of cands) {
        if (e.team !== 1 || !e.alive) continue;
        const d = hypot(e.x - u.x, e.y - u.y);
        if (d <= rg && d < bd) { bd = d; best = e; }
      }
      return best;
    }
    let best = null, bd = 1e9;
    for (const a of cands) {
      if (a.team !== 0 || !a.alive || a.inJeep) continue;
      let d = hypot(a.x - u.x, a.y - u.y);
      if (d > rg) continue;
      if (a.kind === "medic") d -= 0.6;
      if (d < bd) { bd = d; best = a; }
    }
    return best;
  }

  _findCoverPoint(u, radius = 4.5) {
    let best = null, bd = radius;
    const tryPoint = (x, y) => {
      if (this._tileBlocked(x, y)) return;
      const d = hypot(x - u.x, y - u.y);
      if (d < 0.25 || d >= bd) return;
      bd = d; best = { x, y };
    };
    for (const s of this.sandbags) {
      const dx = u.x - s.x, dy = u.y - s.y, d = hypot(dx, dy);
      if (d > radius + 2.4) continue;
      const nx = d > 0.01 ? dx / d : 1, ny = d > 0.01 ? dy / d : 0;
      tryPoint(s.x + nx * 1.75, s.y + ny * 1.75);
      tryPoint(s.x + nx * 1.9 + 0.7, s.y + ny * 1.9 - 0.5);
    }
    for (const z of COVER_ZONES) {
      const dx = u.x - z.x, dy = u.y - z.y, d = hypot(dx, dy);
      if (d > radius + z.r) continue;
      const nx = d > 0.01 ? dx / d : 1, ny = d > 0.01 ? dy / d : 0;
      tryPoint(z.x + nx * z.r * 0.55, z.y + ny * z.r * 0.55);
    }
    for (const o of this.objectives) {
      if (o.owner !== u.team) continue;
      const d0 = hypot(u.x - o.x, u.y - o.y);
      if (d0 > o.r + radius) continue;
      const nx = d0 > 0.01 ? (u.x - o.x) / d0 : 1, ny = d0 > 0.01 ? (u.y - o.y) / d0 : 0;
      tryPoint(o.x + nx * o.r * 0.6, o.y + ny * o.r * 0.6);
    }
    return best;
  }

  _decideAllyFsm(u, tgt) {
    const hpF = u.hp / u.maxHp;
    // 1) 의무병 — 부상 아군에게 6m 접근·자동 치유(+22HP/8s)
    if (u.kind === "medic") {
      let worst = null, wf = 0.62;
      const cands = this.hash.query(u.x, u.y, 22, this._qbuf2);
      for (const a of cands) {
        if (a.team !== 0 || !a.alive || a.inJeep) continue;
        const f = a.hp / a.maxHp;
        if (f < wf) { wf = f; worst = a; }
      }
      if (worst) {
        this._setFsm(u, "need_heal", "medic_tend", true);
        const d = hypot(worst.x - u.x, worst.y - u.y);
        if (d > 4.6) { u.fsmX = worst.x; u.fsmY = worst.y; } else { u.fsmX = null; u.fsmY = null; }
      } else {
        u.fsmX = null; u.fsmY = null;
        const inCov = this._inCover(u);
        if (tgt) this._setFsm(u, inCov ? "cover" : "suppress", "medic_support");
        else if (inCov) this._setFsm(u, "defend", "medic_hold");
        else this._setFsm(u, "idle", "medic_idle");
      }
      return;
    }
    // 2) 저체력 → 후퇴 + 의무병 호출
    if (hpF <= 0.35) u.retreat = true;
    if (u.retreat) {
      if (hpF >= 0.55) { u.retreat = false; u.needHealCall = false; }
      else {
        const o = this._nearestOwnedObjective(0, u.x, u.y) || this.objectives[0];
        u.fsmX = o.x + (u.x - o.x) * 0.2; u.fsmY = o.y + (u.y - o.y) * 0.2;
        u.needHealCall = true;
        this._setFsm(u, "retreat", "low_hp", true);
        return;
      }
    }
    // 3) 플레이어 직접 이동 명령 우선
    if (u.state === "move") { this._setFsm(u, "advance", "order_move", true); u.fsmX = null; u.fsmY = null; return; }
    // 4) 체력 60% 미만 + 의무병 생존 → 치료요청
    if (hpF < 0.6 && this.hasMedic()) {
      u.needHealCall = true; u.fsmX = null; u.fsmY = null;
      this._setFsm(u, "need_heal", "call_medic", true);
      return;
    }
    // 5) 적 없음 — 엄폐/거점 방어/대기
    if (!tgt) {
      u.fsmX = null; u.fsmY = null;
      if (this._inCover(u)) {
        const inOwn = this.objectives.some((o) => o.owner === 0 && hypot(u.x - o.x, u.y - o.y) <= o.r);
        this._setFsm(u, inOwn ? "defend" : "cover", "no_target_cover");
      } else this._setFsm(u, "idle", "no_target");
      return;
    }
    const d = hypot(tgt.x - u.x, tgt.y - u.y);
    const rg = this.rangeOf(u);
    // 6) 기관총수 — 거점·엄폐에서 화력 제압
    if (u.kind === "mg") {
      if (this._inCover(u)) { u.fsmX = null; u.fsmY = null; this._setFsm(u, "suppress", "mg_suppress"); }
      else {
        const cv = u.fsm === "cover" && u.fsmX !== null ? { x: u.fsmX, y: u.fsmY } : this._findCoverPoint(u, 4.5);
        if (cv) { u.fsmX = cv.x; u.fsmY = cv.y; this._setFsm(u, "cover", "mg_to_cover"); }
        else this._setFsm(u, "suppress", "mg_burst");
      }
      return;
    }
    // 7) 무전병 — 쿨다운 시 박격포 지원(제압 상태), 평시 엄폐
    if (u.kind === "radio") {
      u.fsmX = null; u.fsmY = null;
      if (u.autoCd <= 0 && d <= rg) this._setFsm(u, "suppress", "radio_mortar");
      else if (this._inCover(u)) this._setFsm(u, "cover", "radio_cover");
      else this._setFsm(u, "idle", "radio_idle");
      return;
    }
    // 8) 소총수 — 엄폐 탐색 + 우회 기동
    if (d > rg * 1.15) {
      u.fsmX = null; u.fsmY = null;
      this._setFsm(u, this._inCover(u) ? "cover" : "idle", "out_of_range");
      return;
    }
    const inCov = this._inCover(u);
    const tgtCov = this._inCover(tgt);
    if (inCov && tgtCov) {
      // 적이 엄폐 중 → 측면 우회 기동
      if (u.fsm !== "flank" || u.flankT <= 0 || u.fsmX === null) {
        const ang = Math.atan2(tgt.y - u.y, tgt.x - u.x);
        if (u.flankT <= 0) u.flankDir = (u.id % 2 === 0) ? 1 : -1;
        let fx = u.x + Math.cos(ang + Math.PI / 2 * u.flankDir) * 3.0;
        let fy = u.y + Math.sin(ang + Math.PI / 2 * u.flankDir) * 3.0;
        const ax = u.orderX, ay = u.orderY;
        const ad = hypot(fx - ax, fy - ay);
        if (ad > 5.0) { fx = ax + (fx - ax) / ad * 5.0; fy = ay + (fy - ay) / ad * 5.0; }
        if (this._tileBlocked(fx, fy)) { fx = u.x; fy = u.y; }
        u.fsmX = fx; u.fsmY = fy; u.flankT = 2.4;
      }
      this._setFsm(u, "flank", "flank_covered");
      return;
    }
    if (!inCov) {
      const cv = (u.fsm === "cover" && u.fsmX !== null) ? { x: u.fsmX, y: u.fsmY } : this._findCoverPoint(u, 4.5);
      if (cv) { u.fsmX = cv.x; u.fsmY = cv.y; this._setFsm(u, "cover", "seek_cover"); return; }
      if (d <= rg * 0.8) {
        // 엄폐 없이 근접 → 우회 기동
        if (u.fsm !== "flank" || u.flankT <= 0 || u.fsmX === null) {
          const ang = Math.atan2(tgt.y - u.y, tgt.x - u.x);
          if (u.flankT <= 0) u.flankDir = (u.id % 2 === 0) ? 1 : -1;
          let fx = u.x + Math.cos(ang + Math.PI / 2 * u.flankDir) * 3.0;
          let fy = u.y + Math.sin(ang + Math.PI / 2 * u.flankDir) * 3.0;
          const ax = u.orderX, ay = u.orderY, ad = hypot(fx - ax, fy - ay);
          if (ad > 5.0) { fx = ax + (fx - ax) / ad * 5.0; fy = ay + (fy - ay) / ad * 5.0; }
          if (this._tileBlocked(fx, fy)) { fx = u.x; fy = u.y; }
          u.fsmX = fx; u.fsmY = fy; u.flankT = 2.2;
        }
        this._setFsm(u, "flank", "flank_close");
      } else {
        // 거리 좁히기 (진격) — 앵커(명령 지점) 반경 5m 이내
        const ang = Math.atan2(tgt.y - u.y, tgt.x - u.x);
        let ax2 = u.x + Math.cos(ang) * Math.min(d, 3.0), ay2 = u.y + Math.sin(ang) * Math.min(d, 3.0);
        const ax = u.orderX, ay = u.orderY, ad = hypot(ax2 - ax, ay2 - ay);
        if (ad > 5.0) { ax2 = ax + (ax2 - ax) / ad * 5.0; ay2 = ay + (ay2 - ay) / ad * 5.0; }
        if (this._tileBlocked(ax2, ay2)) { ax2 = u.x; ay2 = u.y; }
        u.fsmX = ax2; u.fsmY = ay2;
        this._setFsm(u, "advance", "close_distance");
      }
      return;
    }
    // 엄폐 중 + 적 비엄폐 → 엄폐 사격
    u.fsmX = null; u.fsmY = null;
    this._setFsm(u, "cover", "cover_fire");
  }

  _decideEnemyFsm(u, tgt) {
    const hpF = u.hp / u.maxHp;
    if (hpF <= 0.3) u.retreat = true;
    if (u.retreat) {
      if (hpF >= 0.55) u.retreat = false;
      else {
        const o = this._nearestOwnedObjective(1, u.x, u.y) || this.getObjective("axis");
        u.fsmX = o.x; u.fsmY = o.y;
        this._setFsm(u, "retreat", "axis_low_hp", true);
        return;
      }
    }
    u.fsmX = null; u.fsmY = null;
    if (u.ai === "defend") { this._setFsm(u, "defend", "axis_defend", true); return; }
    if (u.ai === "assault") {
      if (tgt && this._inCover(u)) this._setFsm(u, "suppress", "axis_cover_fire");
      else this._setFsm(u, "advance", "axis_assault");
      return;
    }
    if (u.kind === "mg" && tgt) this._setFsm(u, "suppress", "axis_mg");
    else if (tgt) this._setFsm(u, "advance", "axis_patrol_contact");
    else this._setFsm(u, "advance", "axis_patrol");
  }

  _roadRoute(fromX, fromY, toX, toY, ignoreSandbag = false) {
    const OFFROAD = 1.8;   // 들판 직선 주행은 도로보다 불리하게 (가능하면 도로를 따라 주행)
    const direct = hypot(toX - fromX, toY - fromY);
    if (direct < 10 && this._segClear(fromX, fromY, toX, toY, ignoreSandbag)) return [[toX, toY]];
    const N = ROAD.pts.length;
    const dist = new Array(N).fill(Infinity);
    const prev = new Array(N).fill(-1);
    const done = new Array(N).fill(false);
    for (let i = 0; i < N; i++) {
      const [px, py] = ROAD.pts[i];
      if (this._segClear(fromX, fromY, px, py, ignoreSandbag)) dist[i] = hypot(px - fromX, py - fromY) * OFFROAD;
    }
    for (let it = 0; it < N; it++) {
      let u = -1, best = Infinity;
      for (let i = 0; i < N; i++) if (!done[i] && dist[i] < best) { best = dist[i]; u = i; }
      if (u < 0) break;
      done[u] = true;
      for (const [v, w] of ROAD.adj[u]) {
        if (dist[u] + w < dist[v]) { dist[v] = dist[u] + w; prev[v] = u; }
      }
    }
    let bestJ = -1, bestCost = Infinity;
    for (let j = 0; j < N; j++) {
      if (!Number.isFinite(dist[j])) continue;
      const [px, py] = ROAD.pts[j];
      if (!this._segClear(px, py, toX, toY, ignoreSandbag)) continue;
      const c = dist[j] + hypot(toX - px, toY - py) * OFFROAD;
      if (c < bestCost) { bestCost = c; bestJ = j; }
    }
    if (bestJ < 0) {
      if (this._segClear(fromX, fromY, toX, toY, ignoreSandbag)) return [[toX, toY]];
      return [[toX, toY]];
    }
    const chain = [];
    for (let c = bestJ; c >= 0; c = prev[c]) chain.push(ROAD.pts[c]);
    chain.reverse();
    while (chain.length && hypot(chain[0][0] - fromX, chain[0][1] - fromY) < 2.5) chain.shift();
    const out = chain.map((p) => [p[0], p[1]]);
    if (out.length && hypot(out[out.length - 1][0] - toX, out[out.length - 1][1] - toY) < 2.0) out.pop();
    out.push([toX, toY]);
    return out;
  }

  _moveUnit(u, tx, ty, speed, dt) {
    // M4-B: 스태미나 탈진 시 감속, 개인 상점 전투 군화(분대) 속도 증가 / M4-C: 전군 돌격 +25% (최대 3.5m/s)
    speed *= (u.exhausted ? EXHAUST_SPEED_MUL : 1) * (u.team === 0 && u.squad ? 1 + 0.08 * (this.upgrades.boots || 0) : 1);
    if (u.team === 0 && (this.chargeT > 0 || this.surgeBuffT > 0)) speed *= CHARGE.speedMul;
    if (speed > 3.5) speed = 3.5;
    const dx = tx - u.x, dy = ty - u.y;
    const d = hypot(dx, dy);
    if (d <= 0.12) { u.vx = 0; u.vy = 0; u.moving = false; return true; }
    // M4-C 휘스커 우회 스티어링 (1.0m·1.8m 전방 좌우)
    const dir = steerWhisker(this, u, dx / d, dy / d);
    const k = Math.min(1, dt * 7);
    const ease = Math.min(1, d / 0.5 + 0.22);
    const desVx = dir[0] * speed * ease, desVy = dir[1] * speed * ease;
    u.vx += (desVx - u.vx) * k;
    u.vy += (desVy - u.vy) * k;
    const px = u.x, py = u.y;
    const nx = u.x + u.vx * dt, ny = u.y + u.vy * dt;
    if (!this.blockedAt(nx, ny)) { u.x = nx; u.y = ny; }
    else if (!this.blockedAt(nx, u.y)) { u.x = nx; u.vy *= 0.4; }
    else if (!this.blockedAt(u.x, ny)) { u.y = ny; u.vx *= 0.4; }
    else {
      u.vx *= 0.3; u.vy *= 0.3;
      u.stuckT += dt;
      if (u.stuckT > 0.45) {
        u.stuckT = 0;
        // 옆으로 비켜서기
        const px2 = -(dy / d), py2 = dx / d;
        const side = Math.random() < 0.5 ? 1 : -1;
        const sx2 = u.x + px2 * side * 0.9, sy2 = u.y + py2 * side * 0.9;
        if (!this.blockedAt(sx2, sy2)) { u.x = sx2; u.y = sy2; }
      }
    }
    u.x = clamp(u.x, -WORLD_W / 2 + 0.6, WORLD_W / 2 - 0.6);
    u.y = clamp(u.y, -WORLD_H / 2 + 0.6, WORLD_H / 2 - 0.6);
    const moved = hypot(u.x - px, u.y - py);
    const expect = speed * dt;
    // M4-C: 벽에 막혀 실제 변위가 없으면 walkPhase 증가 정지 (제자리 걷기 완전 제거)
    if (moved > Math.max(0.0008, expect * 0.15)) {
      advanceWalk(u, dt, moved / Math.max(dt, 1e-4));
      u.blockedWalk = false;
      u.moving = true;
    } else {
      u.blockedWalk = true;
      u.moving = moved > 0.0008;
      if (!u.moving) { u.vx *= 0.5; u.vy *= 0.5; }
    }
    if (hypot(tx - u.x, ty - u.y) <= 0.14) { u.vx = 0; u.vy = 0; u.moving = false; return true; }
    return false;
  }

  // ---------------------------------------------------------------- 명령 함수 (유저 입력 → 여기만)
  cmdMoveSquad(x, y) {
    if (this.phase !== "play") return { ok: false, reason: "phase" };
    if (!Number.isFinite(x) || !Number.isFinite(y)) return { ok: false, reason: "bad_args" };
    const tx = clamp(x, -WORLD_W / 2 + 1.5, WORLD_W / 2 - 1.5);
    const ty = clamp(y, -WORLD_H / 2 + 1.5, WORLD_H / 2 - 1.5);
    const allies = this.units.filter((u) => u.team === 0 && u.alive && !u.inJeep && u.squad);
    if (!allies.length) return { ok: false, reason: "no_allies" };
    allies.sort((a, b) => hypot(a.x - tx, a.y - ty) - hypot(b.x - tx, b.y - ty));
    allies.forEach((u, k) => {
      const s = ALLY_SLOTS[k % ALLY_SLOTS.length];
      u.orderX = clamp(tx + s[0], -WORLD_W / 2 + 1.0, WORLD_W / 2 - 1.0);
      u.orderY = clamp(ty + s[1], -WORLD_H / 2 + 1.0, WORLD_H / 2 - 1.0);
      if (this.blockedAt(u.orderX, u.orderY)) {
        const p = this._nearestFree(u.orderX, u.orderY, 3.5);
        if (p) { u.orderX = p.x; u.orderY = p.y; }
      }
      u.state = "move"; u.moving = true; u.stuckT = 0; u.barT = Math.max(u.barT, 1.4);
    });
    this.moveMarker = { x: tx, y: ty, ttl: 1.8, life: 1.8 };
    this.stats.commands.move++;
    return { ok: true, x: tx, y: ty, count: allies.length };
  }

  cmdFocusTarget(enemyId) {
    if (this.phase !== "play") return { ok: false, reason: "phase" };
    const e = this.units.find((u) => u.id === enemyId && u.team === 1 && u.alive);
    if (!e) return { ok: false, reason: "not_found" };
    for (const u of this.units) u.selected = false;
    this.focusId = e.id;
    e.selected = true;
    e.barT = Math.max(e.barT, 3.0);
    this.stats.commands.focus++;
    return { ok: true, id: e.id };
  }

  cmdThrowGrenade(x, y) {
    if (this.phase !== "play") return { ok: false, reason: "phase" };
    if (!Number.isFinite(x) || !Number.isFinite(y)) return { ok: false, reason: "bad_args" };
    if (this.cooldown.grenade > 0) return { ok: false, reason: "cooldown", remain: this.cooldown.grenade };
    const allies = this.units.filter((u) => u.team === 0 && u.alive && !u.inJeep && u.squad);
    if (!allies.length) return { ok: false, reason: "no_allies" };
    const tx = clamp(x, -WORLD_W / 2 + 0.5, WORLD_W / 2 - 0.5);
    const ty = clamp(y, -WORLD_H / 2 + 0.5, WORLD_H / 2 - 0.5);
    let thrower = allies[0], bd = 1e9;
    for (const a of allies) { const d = hypot(a.x - tx, a.y - ty); if (d < bd) { bd = d; thrower = a; } }
    // 사거리 제한(멀리 던지지 않음): 최대 22m — 넘으면 그 방향 22m 지점으로
    let gx = tx, gy = ty;
    if (bd > 22) { gx = thrower.x + (tx - thrower.x) / bd * 22; gy = thrower.y + (ty - thrower.y) / bd * 22; }
    const gcd = this.grenadeCdMax();
    this.cooldown.grenade = gcd;
    this.stats.grenades++;
    this.stats.commands.grenade++;
    this.grenades.push({ x: gx, y: gy, t: 0, fuse: GRENADE_FUSE, fromX: thrower.x, fromY: thrower.y, r: 2.7 });
    this.particles.push(this.mkParticle({
      kind: "smoke", x: thrower.x, y: thrower.y, z: 1.0, vx: 0, vy: 0, vz: 0.3,
      s0: 0.12, s1: 0.5, color: [0.60, 0.60, 0.55], a0: 0.26, life: 0.42,
    }));
    return { ok: true, x: gx, y: gy, cooldown: gcd };
  }

  cmdCallMortar(x, y) {
    if (this.phase !== "play") return { ok: false, reason: "phase" };
    if (!Number.isFinite(x) || !Number.isFinite(y)) return { ok: false, reason: "bad_args" };
    if (this.cooldown.mortar > 0) return { ok: false, reason: "cooldown", remain: this.cooldown.mortar };
    if (this.cp < MORTAR_COST) return { ok: false, reason: "no_cp", need: MORTAR_COST, cp: Math.floor(this.cp) };
    const radio = this.hasRadio();
    const cd = radio ? MORTAR_CD_RADIO : MORTAR_CD;
    const tx = clamp(x, -WORLD_W / 2 + 0.8, WORLD_W / 2 - 0.8);
    const ty = clamp(y, -WORLD_H / 2 + 0.8, WORLD_H / 2 - 0.8);
    this.cp -= MORTAR_COST; this.cpSpent += MORTAR_COST;   // 본진 자금 지출
    this.cooldown.mortar = cd;
    this.stats.mortars++;
    this.stats.commands.mortar++;
    this.mortarCalls.push({
      x: tx, y: ty, t: 0, warn: MORTAR_WARN, shotsLeft: MORTAR_SHELLS,
      nextAt: MORTAR_WARN, gap: MORTAR_SHELL_GAP, r: 2.7, radio, auto: false,
      offsets: [[0, 0], [0.8, -0.5], [-0.7, 0.55]],
    });
    this._sfx("mortarWhistle", tx, ty);
    return { ok: true, x: tx, y: ty, cooldown: cd, radio, cost: MORTAR_COST, cp: Math.floor(this.cp) };
  }

  // M4-B — 무전병 조명탄 (본진 30 CP · 쿨 20초) : 밤·비 시야를 밝히는 동적 광원
  cmdFlare(x, y) {
    if (this.phase !== "play") return { ok: false, reason: "phase" };
    if (!Number.isFinite(x) || !Number.isFinite(y)) return { ok: false, reason: "bad_args" };
    if (!this.hasRadio()) return { ok: false, reason: "no_radio" };
    if (this.cooldown.flare > 0) return { ok: false, reason: "cooldown", remain: this.cooldown.flare };
    if (this.cp < FLARE.cost) return { ok: false, reason: "no_cp", need: FLARE.cost, cp: Math.floor(this.cp) };
    this.cp -= FLARE.cost; this.cpSpent += FLARE.cost;
    const tx = clamp(x, -WORLD_W / 2 + 1, WORLD_W / 2 - 1);
    const ty = clamp(y, -WORLD_H / 2 + 1, WORLD_H / 2 - 1);
    this.flares.push({ x: tx, y: ty, t: 0, life: FLARE.life, rise: FLARE.rise, r: FLARE.radius, emitT: 0 });
    this.cooldown.flare = FLARE.cd;
    this.stats.flareCalls++; this.stats.commands.flare++;
    this._sfx("flare", tx, ty);
    return { ok: true, x: tx, y: ty, life: FLARE.life, radius: FLARE.radius, cooldown: FLARE.cd, cost: FLARE.cost, cp: Math.floor(this.cp) };
  }

  // M4-B — 무전병 전투기 공수·기총 소사 (본진 100 CP · 쿨 35초 · 1.6초 경고 후 서→동/동→서 비행)
  cmdAirstrike(x, y) {
    if (this.phase !== "play") return { ok: false, reason: "phase" };
    if (!Number.isFinite(x) || !Number.isFinite(y)) return { ok: false, reason: "bad_args" };
    if (!this.hasRadio()) return { ok: false, reason: "no_radio" };
    if (this.cooldown.airstrike > 0) return { ok: false, reason: "cooldown", remain: this.cooldown.airstrike };
    if (this.cp < AIRSTRIKE.cost) return { ok: false, reason: "no_cp", need: AIRSTRIKE.cost, cp: Math.floor(this.cp) };
    this.cp -= AIRSTRIKE.cost; this.cpSpent += AIRSTRIKE.cost;
    const tx = clamp(x, -WORLD_W / 2 + 2, WORLD_W / 2 - 2);
    const ty = clamp(y, -WORLD_H / 2 + 2, WORLD_H / 2 - 2);
    const dir = Math.random() < 0.5 ? 1 : -1;
    const ang = (dir > 0 ? 0 : Math.PI) + (Math.random() - 0.5) * 0.3;
    const ux = Math.cos(ang), uy = Math.sin(ang);
    const half = 78;
    this.airstrikes.push({
      x: tx, y: ty, t: 0, warn: AIRSTRIKE.warn, life: AIRSTRIKE.warn + (2 * half) / AIRSTRIKE.planeSpeed + 0.8,
      ux, uy, sx: tx - ux * half, sy: ty - uy * half, ex: tx + ux * half, ey: ty + uy * half,
      speed: AIRSTRIKE.planeSpeed, alt: AIRSTRIKE.planeAlt, half,
      dropped: false, strafeLeft: AIRSTRIKE.strafeRounds, strafeT: 0, px: tx - ux * half, py: ty - uy * half,
    });
    this.cooldown.airstrike = AIRSTRIKE.cd;
    this.stats.airstrikes++; this.stats.commands.airstrike++;
    this._sfx("airstrike", tx, ty);
    return { ok: true, x: tx, y: ty, cooldown: AIRSTRIKE.cd, warn: AIRSTRIKE.warn, cost: AIRSTRIKE.cost, cp: Math.floor(this.cp) };
  }

  // M4-C — 전군 돌격 (본진 30 CP · 쿨 25초 · 8초간 전 중대 88명 + 분대 +25% 속도 · 나팔/호루라기)
  cmdCharge() {
    if (this.phase !== "play") return { ok: false, reason: "phase" };
    if (this.cooldown.charge > 0) return { ok: false, reason: "cooldown", remain: this.cooldown.charge };
    if (this.cp < CHARGE.cost) return { ok: false, reason: "no_cp", need: CHARGE.cost, cp: Math.floor(this.cp) };
    this.cp -= CHARGE.cost; this.cpSpent += CHARGE.cost;
    this.cooldown.charge = CHARGE.cd;
    this.chargeT = Math.max(this.chargeT, CHARGE.buffS);
    // 전 중대 목표 전방 재설정: 재집결 중이던 중대는 즉시 재출발
    for (const c of this.companies) {
      if (c.state === "REGROUP" && c.regroupT > 0) c.regroupT = 0;
    }
    this.stats.charges++;
    this.stats.commands.charge++;
    this.banners.push({ id: (this._bannerSeq = (this._bannerSeq || 0) + 1), text: "전군 돌격!", kind: "charge", t: this.time, life: 2.5 });
    this._sfx("charge");
    return { ok: true, cost: CHARGE.cost, cooldown: CHARGE.cd, buff: CHARGE.buffS, speedMul: CHARGE.speedMul, cp: Math.floor(this.cp) };
  }

  // M4-C — 연막탄 (본진 20 CP · 반경 6m · 8초 · 쿨 15초)
  cmdSmoke(x, y) {
    if (this.phase !== "play") return { ok: false, reason: "phase" };
    if (!Number.isFinite(x) || !Number.isFinite(y)) return { ok: false, reason: "bad_args" };
    if (this.cooldown.smoke > 0) return { ok: false, reason: "cooldown", remain: this.cooldown.smoke };
    if (this.cp < SMOKE.cost) return { ok: false, reason: "no_cp", need: SMOKE.cost, cp: Math.floor(this.cp) };
    this.cp -= SMOKE.cost; this.cpSpent += SMOKE.cost;
    const tx = clamp(x, -WORLD_W / 2 + 1, WORLD_W / 2 - 1);
    const ty = clamp(y, -WORLD_H / 2 + 1, WORLD_H / 2 - 1);
    this.spawnSmoke(tx, ty, SMOKE.radius, SMOKE.life, "player");
    this.cooldown.smoke = SMOKE.cd;
    this.stats.smokeCalls++;
    this.stats.commands.smoke++;
    return { ok: true, x: tx, y: ty, radius: SMOKE.radius, life: SMOKE.life, cooldown: SMOKE.cd, cost: SMOKE.cost, cp: Math.floor(this.cp) };
  }

  spawnSmoke(x, y, r, life, src) {
    this.smokes.push({ x, y, r, life, t: 0, emitT: 0, src: src || "player" });
    this.stats.smokeClouds++;
    this._sfx("smoke", x, y);
    // 초기 연기 덩어리 (즉시 보이도록)
    for (let i = 0; i < 24; i++) {
      const a = Math.random() * Math.PI * 2, rr = Math.sqrt(Math.random()) * r * 0.9;
      this.particles.push(this.mkParticle({
        kind: "smoke", x: x + Math.cos(a) * rr, y: y + Math.sin(a) * rr * 0.8, z: 0.1 + Math.random() * 1.0,
        vx: (Math.random() - 0.5) * 0.25, vy: (Math.random() - 0.5) * 0.18, vz: 0.12 + Math.random() * 0.16,
        s0: 1.1 + Math.random() * 0.7, s1: 1.9 + Math.random() * 0.9, color: [0.93, 0.94, 0.91], a0: 0.62, life: 1.6 + Math.random() * 1.6,
      }));
    }
  }

  _inSmoke(x, y) {
    for (let i = 0; i < this.smokes.length; i++) {
      const s = this.smokes[i];
      const dx = x - s.x, dy = y - s.y;
      if (dx * dx + dy * dy <= s.r * s.r) return true;
    }
    return false;
  }

  _updateSmokes(dt) {
    const sm = this.smokes;
    if (!sm.length) return;
    for (let i = sm.length - 1; i >= 0; i--) {
      const s = sm[i];
      s.t += dt;
      if (s.t >= s.life) { sm.splice(i, 1); continue; }
      s.emitT -= dt;
      if (s.emitT <= 0) {
        s.emitT = 0.12;
        for (let k = 0; k < 2; k++) {
          const a = Math.random() * Math.PI * 2, rr = Math.sqrt(Math.random()) * s.r * 0.85;
          this.particles.push(this.mkParticle({
            kind: "smoke", x: s.x + Math.cos(a) * rr, y: s.y + Math.sin(a) * rr * 0.8, z: 0.1 + Math.random() * 0.8,
            vx: (Math.random() - 0.5) * 0.3, vy: (Math.random() - 0.5) * 0.2, vz: 0.14 + Math.random() * 0.16,
            s0: 1.05 + Math.random() * 0.7, s1: 1.8 + Math.random() * 0.9, color: [0.92, 0.93, 0.90], a0: 0.52, life: 1.3 + Math.random() * 1.2,
          }));
        }
      }
    }
  }

  // M4-B — 개인 상점 (개인 돈 $ 전용 · 6종 개인 물품)
  cmdBuyItem(key) {
    if (this.phase !== "play") return { ok: false, reason: "phase" };
    const def = SHOP_BY_KEY[key];
    if (!def) return { ok: false, reason: "bad_item" };
    if (this.playerMoney < def.price) return { ok: false, reason: "no_money", need: def.price, money: Math.floor(this.playerMoney) };
    const squad = this.units.filter((u) => u.team === 0 && u.alive && u.squad);
    if (key === "medkit") {
      const wounded = squad.filter((u) => u.hp < u.maxHp - 1);
      if (!wounded.length) return { ok: false, reason: "full" };
      this.playerMoney -= def.price;
      for (const u of wounded) { u.hp = Math.min(u.maxHp, u.hp + 40); u.barT = Math.max(u.barT, 2.2); }
      for (const u of wounded) this.healMarks.push({ x: u.x, y: u.y, t: 0, life: 0.5, r: 0.8 });
      this.stats.shopBuys++; this.stats.commands.shop++;
      return { ok: true, key, price: def.price, healed: wounded.length, money: Math.floor(this.playerMoney) };
    }
    const lv = this.upgrades[key] || 0;
    if (lv >= def.max) return { ok: false, reason: "maxed", max: def.max };
    if (!squad.length) return { ok: false, reason: "no_allies" };
    this.playerMoney -= def.price;
    this.upgrades[key] = lv + 1;
    this.stats.shopBuys++; this.stats.commands.shop++;
    return { ok: true, key, price: def.price, level: lv + 1, max: def.max, money: Math.floor(this.playerMoney) };
  }

  cmdMedicHeal() {
    if (this.phase !== "play") return { ok: false, reason: "phase" };
    const medic = this.units.find((u) => u.team === 0 && u.squad && u.kind === "medic" && u.alive && !u.inJeep);
    if (!medic) return { ok: false, reason: "no_medic" };
    if (this.cooldown.medic > 0) return { ok: false, reason: "cooldown", remain: this.cooldown.medic };
    const targets = this.units.filter((u) => u.team === 0 && u.alive && !u.inJeep && u !== medic
      && hypot(u.x - medic.x, u.y - medic.y) <= MEDIC_HEAL_RADIUS && u.hp < u.maxHp - 1);
    if (medic.hp < medic.maxHp - 1) targets.push(medic);
    if (!targets.length) return { ok: false, reason: "full" };
    for (const t of targets) {
      t.hp = Math.min(t.maxHp, t.hp + MEDIC_HEAL_AMOUNT);
      t.barT = Math.max(t.barT, 2.5);
    }
    this.cooldown.medic = MEDIC_HEAL_CD;
    this.stats.heals++;
    this.stats.commands.medic++;
    this.healMarks.push({ x: medic.x, y: medic.y, t: 0, life: 0.6, r: 1.7 });
    for (const t of targets) this.healMarks.push({ x: t.x, y: t.y, t: 0, life: 0.5, r: 0.8 });
    for (let i = 0; i < 8; i++) {
      this.particles.push(this.mkParticle({
        kind: "dirt", x: medic.x + (Math.random() - 0.5) * 1.2, y: medic.y + (Math.random() - 0.5) * 0.9, z: 0.6,
        vx: (Math.random() - 0.5) * 0.4, vy: -0.1, vz: 0.5 + Math.random() * 0.5,
        s0: 0.06, s1: 0.04, color: [0.80, 0.86, 0.74], a0: 0.7, life: 0.5 + Math.random() * 0.3,
      }));
    }
    return { ok: true, healed: targets.length };
  }

  // 증원: 새 병사(전 병종 2 CP) — 본진·아군 거점 반경 안 배치 예약 → 병종 리스폰 대기 → 스폰 큐 출현
  cmdReinforce(kind, x, y) {
    if (this.phase !== "play") return { ok: false, reason: "phase" };
    if (!Number.isFinite(x) || !Number.isFinite(y)) return { ok: false, reason: "bad_args" };
    const def = REINFORCE[kind];
    if (!def || kind === "sandbag") return { ok: false, reason: "bad_kind" };
    const alive = this.squadAlive();
    if (alive + this.queuedAllyCount() >= SQUAD_MAX) return { ok: false, reason: "squad_full", max: SQUAD_MAX };
    if (this.cp < def.cost) return { ok: false, reason: "no_cp", need: def.cost, cp: Math.floor(this.cp) };
    const zone = this._allyZoneAt(x, y);
    if (!zone) return { ok: false, reason: "not_in_ally_zone" };
    let p = { x, y };
    if (this.blockedAt(p.x, p.y)) {
      const q = this._nearestFree(p.x, p.y, 4.0, zone);
      if (!q) return { ok: false, reason: "blocked" };
      p = q;
    }
    this.cp -= def.cost; this.cpSpent += def.cost;
    const entry = this._enqueueRespawn({
      team: 0, kind, role: def.role, slot: null, spawnObjId: zone.id, x: p.x, y: p.y, manual: true,
    });
    this.stats.reinforcements++;
    this.stats.queuedReinforce++;
    this.stats.commands.reinforce++;
    this._sfx("reinforce", p.x, p.y, { vol: 0.7 });
    return {
      ok: true, queued: true, id: entry.id, kind, x: p.x, y: p.y, delay: entry.delay,
      spawnObjId: zone.id, cp: Math.floor(this.cp), squad: alive,
    };
  }

  // 건설: 모래주머니 엄폐물 설치 (아군 거점 내 또는 아군/지프 16m 이내)
  cmdBuildSandbag(x, y) {
    if (this.phase !== "play") return { ok: false, reason: "phase" };
    if (!Number.isFinite(x) || !Number.isFinite(y)) return { ok: false, reason: "bad_args" };
    const def = REINFORCE.sandbag;
    if (this.sandbags.length >= SANDBAG_MAX) return { ok: false, reason: "sandbag_full" };
    if (this.cp < def.cost) return { ok: false, reason: "no_cp", need: def.cost, cp: Math.floor(this.cp) };
    const tx = clamp(x, -WORLD_W / 2 + 1, WORLD_W / 2 - 1);
    const ty = clamp(y, -WORLD_H / 2 + 1, WORLD_H / 2 - 1);
    const zone = this._allyZoneAt(tx, ty);
    let near = false;
    if (!zone) {
      for (const u of this.units) {
        if (u.team === 0 && u.squad && u.alive && !u.inJeep && hypot(u.x - tx, u.y - ty) <= 16) { near = true; break; }
      }
      if (!near && !this.jeep.destroyed && hypot(this.jeep.x - tx, this.jeep.y - ty) <= 16) near = true;
    }
    if (!zone && !near) return { ok: false, reason: "not_in_ally_zone" };
    if (this.blockedAt(tx, ty, true)) return { ok: false, reason: "blocked" };
    for (const s of this.sandbags) if (hypot(s.x - tx, s.y - ty) < 1.9) return { ok: false, reason: "too_close" };
    this.cp -= def.cost; this.cpSpent += def.cost;
    this.sandbags.push({ x: tx, y: ty, t: 0, hp: SANDBAG_HP, maxHp: SANDBAG_HP, hitT: 0, barT: 1.4, team: 0, kind: "sandbag", build: 1, buildT: 0, builders: 0, npc: false });
    this.stats.sandbags++;
    this.stats.commands.sandbag++;
    return { ok: true, x: tx, y: ty, count: this.sandbags.length, cp: Math.floor(this.cp), hp: SANDBAG_HP };
  }

  // 지프 자유 주행 (도로 그래프 경로 → 도로/들판 따라 실제 주행)
  cmdJeepMove(x, y) {
    if (this.phase !== "play") return { ok: false, reason: "phase" };
    if (this.jeep.destroyed) return { ok: false, reason: "jeep_destroyed" };
    if (!Number.isFinite(x) || !Number.isFinite(y)) return { ok: false, reason: "bad_args" };
    const tx = clamp(x, -WORLD_W / 2 + 1.5, WORLD_W / 2 - 1.5);
    const ty = clamp(y, -WORLD_H / 2 + 1.5, WORLD_H / 2 - 1.5);
    if (inRiver(tx, ty)) return { ok: false, reason: "river" };
    let gx = tx, gy = ty;
    if (this.blockedAt(gx, gy)) {
      const q = this._nearestFree(gx, gy, 4.0);
      if (!q) return { ok: false, reason: "blocked" };
      gx = q.x; gy = q.y;
    }
    const path = this._roadRoute(this.jeep.x, this.jeep.y, gx, gy);
    if (!path || !path.length) return { ok: false, reason: "no_route" };
    this.jeep.path = path;
    this.jeep.dest = { x: gx, y: gy };
    this.jeep.moving = true;
    this.jeep.stuckT = 0;
    this.stats.jeepDrives++;
    this.stats.commands.jeep++;
    return { ok: true, x: gx, y: gy, waypoints: path.length };
  }

  cmdJeepBoard() {
    if (this.phase !== "play") return { ok: false, reason: "phase" };
    if (this.jeep.destroyed) return { ok: false, reason: "jeep_destroyed" };
    const cap = JEEP_CAPACITY - this.jeepBoarded().length;
    if (cap <= 0) return { ok: false, reason: "full" };
    const cands = this.units
      .filter((u) => u.team === 0 && u.alive && !u.inJeep && hypot(u.x - this.jeep.x, u.y - this.jeep.y) <= 7.5)
      .sort((a, b) => hypot(a.x - this.jeep.x, a.y - this.jeep.y) - hypot(b.x - this.jeep.x, b.y - this.jeep.y))
      .slice(0, cap);
    if (!cands.length) return { ok: false, reason: "no_nearby" };
    for (const u of cands) {
      u.inJeep = true; u.vx = 0; u.vy = 0; u.moving = false; u.state = "hold";
      u.barT = Math.max(u.barT, 1.2);
    }
    return { ok: true, boarded: cands.length, total: this.jeepBoarded().length };
  }

  cmdJeepUnboard() {
    const list = this.jeepBoarded();
    if (!list.length) return { ok: false, reason: "none" };
    list.forEach((u, i) => {
      const ang = this.jeep.heading + Math.PI + (i - (list.length - 1) / 2) * 0.85;
      let px = clamp(this.jeep.x + Math.cos(ang) * 2.2, -WORLD_W / 2 + 1, WORLD_W / 2 - 1);
      let py = clamp(this.jeep.y + Math.sin(ang) * 2.2, -WORLD_H / 2 + 1, WORLD_H / 2 - 1);
      if (this.blockedAt(px, py)) {
        const q = this._nearestFree(this.jeep.x, this.jeep.y, 4.5);
        if (q) { px = q.x; py = q.y; }
      }
      u.inJeep = false; u.x = px; u.y = py; u.orderX = px; u.orderY = py;
      u.state = "hold"; u.moving = false; u.barT = Math.max(u.barT, 1.4);
    });
    return { ok: true, unboarded: list.length };
  }

  pickJeepAt(x, y, radius = 2.4) {
    const dx = x - this.jeep.x, dy = y - this.jeep.y;
    return (Math.abs(dx) <= radius + 1.0 && Math.abs(dy) <= radius) ? this.jeep : null;
  }

  // 네트워크 명령 디스패처 (Durable Objects + WebSocket 교체 대비)
  applyCommand(cmd) {
    if (!cmd || typeof cmd !== "object") return { ok: false, reason: "bad_cmd" };
    switch (cmd.type) {
      case "move": return this.cmdMoveSquad(cmd.x, cmd.y);
      case "focus": return this.cmdFocusTarget(cmd.id);
      case "grenade": return this.cmdThrowGrenade(cmd.x, cmd.y);
      case "mortar": return this.cmdCallMortar(cmd.x, cmd.y);
      case "medic": return this.cmdMedicHeal();
      case "reinforce": return this.cmdReinforce(cmd.kind, cmd.x, cmd.y);
      case "sandbag": return this.cmdBuildSandbag(cmd.x, cmd.y);
      case "jeepMove": return this.cmdJeepMove(cmd.x, cmd.y);
      case "jeepBoard": return this.cmdJeepBoard();
      case "jeepUnboard": return this.cmdJeepUnboard();
      case "flare": return this.cmdFlare(cmd.x, cmd.y);
      case "airstrike": return this.cmdAirstrike(cmd.x, cmd.y);
      case "buyItem": return this.cmdBuyItem(cmd.key);
      case "charge": return this.cmdCharge();
      case "smoke": return this.cmdSmoke(cmd.x, cmd.y);
      default: return { ok: false, reason: "unknown_cmd" };
    }
  }

  continuePlay() {
    if (this.phase !== "victory") return { ok: false, reason: "phase" };
    this.phase = "play";
    this.endless = true;
    this.axisDirector.endlessT = 6;
    return { ok: true, endless: true };
  }

  // ---------------------------------------------------------------- 탭 판정 도우미
  pickEnemyAt(x, y, radius = 1.8) {
    let best = null, bd = radius;
    for (const u of this.units) {
      if (u.team !== 1 || !u.alive) continue;
      const d = Math.min(hypot(u.x - x, u.y - y), hypot(u.x - x, (u.y - 0.55) - y) + 0.05);
      if (d < bd) { bd = d; best = u; }
    }
    return best;
  }

  _allyCentroid() {
    let sx = 0, sy = 0, n = 0;
    for (const u of this.units) {
      if (u.team === 0 && u.squad && u.alive && !u.inJeep) { sx += u.x; sy += u.y; n++; }
    }
    return n ? { x: sx / n, y: sy / n } : { x: this.jeep.x, y: this.jeep.y };
  }

  allyCentroid() { return this._allyCentroid(); }

  nearestEnemyPoint() {
    const c = this._allyCentroid();
    let best = null, bd = 1e9;
    for (const u of this.units) {
      if (u.team !== 1 || !u.alive) continue;
      const d = hypot(u.x - c.x, u.y - c.y);
      if (d < bd) { bd = d; best = u; }
    }
    return best ? { x: best.x, y: best.y, id: best.id } : null;
  }

  bestMortarPoint() {
    const c = this._allyCentroid();
    let best = null, bestScore = -1e9;
    const out = this._qbuf2;
    for (const u of this.units) {
      if (u.team !== 1 || !u.alive) continue;
      let cnt = 0;
      if (!this.hash.dirty) {
        const near = this.hash.query(u.x, u.y, 2.6, out);
        for (const e of near) if (e.team === 1 && e.alive) cnt++;
      } else {
        for (const e of this.units) if (e.team === 1 && e.alive && hypot(e.x - u.x, e.y - u.y) <= 2.6) cnt++;
      }
      const score = cnt * 10 - hypot(u.x - c.x, u.y - c.y) * 0.4;
      if (score > bestScore) { bestScore = score; best = u; }
    }
    return best ? { x: best.x, y: best.y } : null;
  }

  // ---------------------------------------------------------------- 파티클 / 광원 / 전투
  mkParticle(o) {
    return Object.assign({
      x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, s0: 0.2, s1: 0.4, ttl: 1, life: 1,
      color: [0.5, 0.5, 0.5], a0: 0.5, kind: "smoke", grounded: false,
    }, o, { ttl: o.life || o.ttl || 1 });
  }

  addLight(o) {
    this.lights.push(Object.assign(
      { z: 0.8, radius: 2, color: [1, 0.8, 0.5], intensity: 1, ttl: 0.1, life: 0.1, wet: 1, key: "muzzle" },
      o, { ttl: o.ttl || o.life || 0.1, life: o.life || o.ttl || 0.1 },
    ));
  }

  // 엄폐 판정: 모래주머니 설치물 · 정적 참호/모래주머니 호 · 지프 주변 · 자기 소유 거점 · 과수원 참호
  _inCover(u) {
    for (const s of this.sandbags) {
      if (s.build !== undefined && s.build < 1) continue;
      if (Math.abs(u.x - s.x) <= 2.6 && Math.abs(u.y - s.y) <= 2.2) return true;
    }
    for (const z of COVER_ZONES) {
      const dx = u.x - z.x, dy = u.y - z.y;
      if (dx * dx + dy * dy <= z.r * z.r) return true;
    }
    if (!u.inJeep && Math.abs(u.x - this.jeep.x) <= 3.2 && Math.abs(u.y - this.jeep.y) <= 2.8) return true;
    for (const o of this.objectives) {
      if (o.cover || o.owner === u.team) {
        const dx = u.x - o.x, dy = u.y - o.y;
        if (dx * dx + dy * dy <= o.r * o.r) return true;
      }
    }
    return false;
  }

  // ---------------------------------------------------------------- M4-A 탄착·도탄 연출 · 모래주머니 HP
  _nearbySandbag(x, y, rx = 1.3, ry = 1.2) {
    let best = null, bd = 1e9;
    for (const s of this.sandbags) {
      if (s.build !== undefined && s.build < 1) continue;
      const dx = Math.abs(x - s.x), dy = Math.abs(y - s.y);
      if (dx <= rx && dy <= ry) { const d = dx + dy; if (d < bd) { bd = d; best = s; } }
    }
    return best;
  }

  // M4-B 야전 텐트 피격·파괴 (HP 140 · 완파 시 리스포스 해제)
  _nearbyTent(x, y, rx = 1.8, ry = 1.6) {
    let best = null, bd = 1e9;
    for (const t of this.tents) {
      if (t.build < 1) continue;
      const dx = Math.abs(x - t.x), dy = Math.abs(y - t.y);
      if (dx <= rx && dy <= ry) { const d = dx + dy; if (d < bd) { bd = d; best = t; } }
    }
    return best;
  }

  _hitTent(t, dmg, x, y) {
    if (!t || t.hp <= 0 || t.build < 1) return;
    t.hp = Math.max(0, t.hp - dmg);
    t.hitT = 0.12; t.barT = 1.8;
    for (let i = 0; i < 3; i++) {
      this.particles.push(this.mkParticle({
        kind: "sand", x: (x === undefined ? t.x : x) + (Math.random() - 0.5) * 0.6, y: (y === undefined ? t.y : y) + (Math.random() - 0.5) * 0.3, z: 0.5 + Math.random() * 0.4,
        vx: (Math.random() - 0.5) * 1.0, vy: (Math.random() - 0.5) * 0.6 - 0.1, vz: 0.6 + Math.random() * 0.9,
        s0: 0.09, s1: 0.06, color: [0.82, 0.80, 0.68], a0: 0.9, life: 0.25 + Math.random() * 0.2,
      }));
    }
    if (t.hp <= 0) this._destroyTent(t, "hp");
  }

  _destroyTent(t, reason) {
    const i = this.tents.indexOf(t);
    if (i < 0) return;
    this.tents.splice(i, 1);
    this.stats.tentsDestroyed++;
    for (let k = 0; k < 12; k++) {
      this.particles.push(this.mkParticle({
        kind: "smoke", x: t.x + (Math.random() - 0.5) * 2.2, y: t.y + (Math.random() - 0.5) * 1.2, z: 0.3 + Math.random() * 0.9,
        vx: (Math.random() - 0.5) * 1.4, vy: (Math.random() - 0.5) * 0.9, vz: 0.6 + Math.random() * 1.0,
        s0: 0.3, s1: 1.25, color: [0.66, 0.62, 0.52], a0: 0.42, life: 0.7 + Math.random() * 0.6,
      }));
    }
    for (let k = 0; k < 8; k++) {
      this.particles.push(this.mkParticle({
        kind: "sand", x: t.x + (Math.random() - 0.5) * 1.8, y: t.y + (Math.random() - 0.5) * 1.0, z: 0.25 + Math.random() * 0.5,
        vx: (Math.random() - 0.5) * 2.2, vy: (Math.random() - 0.5) * 1.4, vz: 1.0 + Math.random() * 1.8,
        s0: 0.08, s1: 0.05, color: [0.68, 0.64, 0.52], a0: 0.95, life: 0.5 + Math.random() * 0.4,
      }));
    }
    this.impactMarks.push({ x: t.x, y: t.y, t: 0, life: 0.6, r0: 0.4, r1: 2.0, kind: "ground" });
    this._sfx("thud", t.x, t.y, { vol: 0.85 });
  }

  _ricochetStreak(x, y, ang, len, bright = 1) {
    const x1 = x + Math.cos(ang) * len, y1 = y + Math.sin(ang) * len;
    this.tracers.push({ x0: x, y0: y, x1, y1, t: 0, life: 0.13, alpha: 0.95 * bright, spark: true });
    this.addLight({ x, y, z: 0.35, radius: 0.75, color: [1.0, 0.78, 0.38], intensity: 0.55 * bright, life: 0.07, wet: 0 });
  }

  _ricochetFx(x, y, ang, source = "sandbag") {
    const dir = ang + Math.PI + (Math.random() - 0.5) * 0.9;
    this._ricochetStreak(x, y, dir, 0.9 + Math.random() * 0.6, 1);
    if (Math.random() < 0.55) this._ricochetStreak(x, y, dir + (Math.random() - 0.5) * 1.1, 0.55 + Math.random() * 0.4, 0.85);
    const n = 1 + Math.floor(Math.random() * 2);
    for (let i = 0; i < n; i++) {
      this.particles.push(this.mkParticle({
        kind: "spark", x, y, z: 0.25, vx: Math.cos(dir) * (1.2 + Math.random() * 1.4) + (Math.random() - 0.5),
        vy: Math.sin(dir) * (0.8 + Math.random()) * 0.7 + (Math.random() - 0.5), vz: 0.8 + Math.random() * 1.4,
        s0: 0.085, s1: 0.05, color: [1.0, 0.84, 0.42], a0: 0.95, life: 0.18 + Math.random() * 0.14,
      }));
    }
    this.stats.impacts.ricochet++;
    this._sfx("ricochet", x, y, { vol: 0.62 });
  }

  _groundImpact(x, y, u, ang) {
    const n = 2 + Math.floor(Math.random() * 2);
    const cols = [[0.72, 0.62, 0.47], [0.64, 0.55, 0.41], [0.78, 0.69, 0.53]];
    for (let i = 0; i < n; i++) {
      const c = cols[Math.floor(Math.random() * cols.length)];
      this.particles.push(this.mkParticle({
        kind: "dirt", x: x + (Math.random() - 0.5) * 0.2, y: y + (Math.random() - 0.5) * 0.14, z: 0.03,
        vx: (Math.random() - 0.5) * 1.1, vy: (Math.random() - 0.5) * 0.7 - 0.15, vz: 0.8 + Math.random() * 1.0,
        s0: 0.125, s1: 0.09, color: c, a0: 0.95, life: 0.28 + Math.random() * 0.24,
      }));
    }
    this.impactMarks.push({ x, y, t: 0, life: 0.34, r0: 0.12, r1: 0.85, kind: "ground" });
    if (this.impactMarks.length > 60) this.impactMarks.shift();
    this.stats.impacts.ground++;
    // 일부 탄은 낮은 각도로 도탄 스트릭
    if (Math.random() < 0.38) {
      const a = Math.atan2((Math.random() - 0.5) * 0.8, (Math.random() < 0.5 ? -1 : 1)) + (ang || 0);
      this._ricochetStreak(x, y, a, 0.8 + Math.random() * 0.6, 0.8);
      this.stats.impacts.ricochet++;
    }
    this._sfx("thud", x, y, { vol: 0.45 });
  }

  _waterImpact(x, y) {
    for (let i = 0; i < 4; i++) {
      this.particles.push(this.mkParticle({
        kind: "water", x: x + (Math.random() - 0.5) * 0.25, y: y + (Math.random() - 0.5) * 0.18, z: 0.03,
        vx: (Math.random() - 0.5) * 0.8, vy: (Math.random() - 0.5) * 0.5, vz: 1.1 + Math.random() * 1.3,
        s0: 0.095, s1: 0.06, color: [0.82, 0.90, 0.97], a0: 0.95, life: 0.32 + Math.random() * 0.25,
      }));
    }
    this.impactMarks.push({ x, y, t: 0, life: 0.8, r0: 0.18, r1: 1.2, kind: "water" });
    if (this.impactMarks.length > 60) this.impactMarks.shift();
    this.stats.impacts.water++;
    this._sfx("thud", x, y, { vol: 0.35 });
  }

  _hitSandbag(s, dmg, x, y) {
    if (!s || s.hp <= 0 || (s.build !== undefined && s.build < 1)) return;
    s.hp = Math.max(0, s.hp - dmg);
    s.hitT = 0.12; s.barT = 1.7;
    this.stats.sandbagHits++;
    for (let i = 0; i < 3; i++) {
      this.particles.push(this.mkParticle({
        kind: "sand", x: (x === undefined ? s.x : x) + (Math.random() - 0.5) * 0.6, y: (y === undefined ? s.y : y) + (Math.random() - 0.5) * 0.3, z: 0.25 + Math.random() * 0.3,
        vx: (Math.random() - 0.5) * 1.0, vy: (Math.random() - 0.5) * 0.6 - 0.1, vz: 0.6 + Math.random() * 0.9,
        s0: 0.10, s1: 0.07, color: [0.76, 0.67, 0.48], a0: 0.9, life: 0.25 + Math.random() * 0.2,
      }));
    }
    const hx = x === undefined ? s.x : x, hy = y === undefined ? s.y : y;
    this._ricochetFx(hx, hy, Math.atan2(hy - s.y, hx - s.x) || 0, "sandbag");
    if (s.hp <= 0) this._destroySandbag(s);
  }

  _destroySandbag(s) {
    const i = this.sandbags.indexOf(s);
    if (i < 0) return;
    this.sandbags.splice(i, 1);
    this.stats.sandbagsDestroyed++;
    for (let k = 0; k < 10; k++) {
      this.particles.push(this.mkParticle({
        kind: "sand", x: s.x + (Math.random() - 0.5) * 1.4, y: s.y + (Math.random() - 0.5) * 0.9, z: 0.2 + Math.random() * 0.4,
        vx: (Math.random() - 0.5) * 2.6, vy: (Math.random() - 0.5) * 1.6, vz: 1.0 + Math.random() * 2.0,
        s0: 0.085, s1: 0.06, color: [0.68, 0.58, 0.40], a0: 0.95, life: 0.55 + Math.random() * 0.45,
      }));
    }
    for (let k = 0; k < 4; k++) {
      this.particles.push(this.mkParticle({
        kind: "smoke", x: s.x + (Math.random() - 0.5) * 1.2, y: s.y + (Math.random() - 0.5) * 0.7, z: 0.2 + Math.random() * 0.5,
        vx: (Math.random() - 0.5) * 0.8, vy: (Math.random() - 0.5) * 0.5, vz: 0.4 + Math.random() * 0.6,
        s0: 0.3, s1: 1.1, color: [0.62, 0.56, 0.44], a0: 0.4, life: 0.8 + Math.random() * 0.5,
      }));
    }
    this.impactMarks.push({ x: s.x, y: s.y, t: 0, life: 0.5, r0: 0.3, r1: 1.5, kind: "ground" });
    this._sfx("thud", s.x, s.y, { vol: 0.8 });
  }

  // 빗나간 탄의 지형별 탄착: 강물 물보라 / 모래주머니·폐허·지프 도탄 불꽃 / 평지 흙먼지+충격파
  _impactAt(tx, ty, u) {
    if (inRiver(tx, ty)) { this._waterImpact(tx, ty); return; }
    const sb = this._nearbySandbag(tx, ty, 1.25, 1.1);
    if (sb) { this._hitSandbag(sb, this._rndInt(SANDBAG_SMALL_DMG), tx, ty); return; }
    const tnear = this._nearbyTent(tx, ty, 1.8, 1.5);
    if (tnear) { this._hitTent(tnear, this._rndInt(SANDBAG_SMALL_DMG), tx, ty); return; }
    for (const o of OBSTACLES) {
      if (hypot(tx - o.x, ty - o.y) <= o.r + 0.25) {
        this._ricochetFx(tx, ty, Math.atan2(ty - (u ? u.y : ty - 1), tx - (u ? u.x : tx - 1)), "obstacle");
        // 돌벽 파편 1~2
        for (let i = 0; i < 2; i++) this.particles.push(this.mkParticle({
          kind: "sand", x: tx, y: ty, z: 0.3, vx: (Math.random() - 0.5) * 1.4, vy: (Math.random() - 0.5) * 0.8, vz: 0.7 + Math.random() * 1.0,
          s0: 0.05, s1: 0.04, color: [0.55, 0.53, 0.48], a0: 0.9, life: 0.25,
        }));
        return;
      }
    }
    if (Math.abs(tx - this.jeep.x) <= 2.0 && Math.abs(ty - this.jeep.y) <= 1.6) {
      this._ricochetFx(tx, ty, Math.atan2(ty - this.jeep.y, tx - this.jeep.x), "jeep");
      return;
    }
    const ang = u ? Math.atan2(ty - u.y, tx - u.x) : 0;
    this._groundImpact(tx, ty, u, ang);
  }

  _rndInt(range) { return range[0] + Math.floor(Math.random() * (range[1] - range[0] + 1)); }

  fire(u, tgt, pxPerM) {
    const a = u.aimAngle + (Math.random() - 0.5) * 0.07;
    const mx = u.x + Math.sin(a) * 0.95, my = u.y - Math.cos(a) * 0.95;
    u.muzzleT = 0.09;
    triggerRecoil(u);   // M4-C 사격 반동 0.08m · 0.09s
    this.stats.shots++;
    const ally = u.team === 0;
    if (u.kind === "mg") this._sfx("mg", mx, my);
    else if (ally) this._sfx("rifle", mx, my);
    else this._sfx("kar98", mx, my);
    this.addLight({ x: mx, y: my, z: 0.95, radius: 2.5, color: [1.0, 0.78, 0.42], intensity: 0.62, life: 0.06, wet: 1, key: "muzzle" });
    this.particles.push(this.mkParticle({
      kind: "smoke", x: mx, y: my, z: 0.95,
      vx: Math.sin(a) * 0.35, vy: -Math.cos(a) * 0.35, vz: 0.35,
      s0: 0.16, s1: 0.7, color: [0.60, 0.60, 0.57], a0: 0.30, life: 0.55 + Math.random() * 0.5,
    }));
    const sa = Math.random() * Math.PI * 2, sr = Math.random() * 0.45;
    const tx = tgt.x + Math.cos(sa) * sr, ty = tgt.y + Math.sin(sa) * sr * 0.7;
    const dist = hypot(tx - mx, ty - my);
    const pTracer = u.kind === "mg" ? 0.8 : 0.6;
    if (Math.random() < pTracer) {
      this.tracers.push({
        x0: mx, y0: my, x1: tx, y1: ty, t: 0,
        life: Math.max(0.08, (dist * (pxPerM || 36)) / 900 + 0.05), alpha: 1,
      });
    }
    const base = ally
      ? (u.kind === "mg" ? 0.17 : u.kind === "radio" ? 0.27 : 0.30)
      : (u.kind === "mg" ? 0.15 : 0.24);
    const df = clamp(1.15 - dist * 0.05, 0.45, 1.0);
    const coverNow = this._inCover(tgt);
    const cf = coverNow ? (ally ? 0.60 : 0.80) : 1.0;
    const mf = (tgt.moving ? 0.8 : 1.0) * (u.moving ? 0.78 : 1.0);
    let hitP = clamp(base * df * cf * mf, 0.03, 0.9);
    // M4-C 연막: "밖→안" 사격만 명중 감쏠 50% (양성 영구 정지 방지 — 안→밖은 정상)
    if (this.smokes.length && this._inSmoke(tgt.x, tgt.y) && !this._inSmoke(u.x, u.y)) hitP *= SMOKE.hitMul;
    if (Math.random() < hitP && tgt.alive) {
      // 엄폐 중이면 40% 확률로 근처 모래주머니에 막힌다(도탄 + 모래주머니 4~8 피해)
      const sb = coverNow ? this._nearbySandbag(tgt.x, tgt.y, 2.6, 2.2) : null;
      if (sb && Math.random() < 0.4) {
        this._hitSandbag(sb, this._rndInt(SANDBAG_SMALL_DMG), sb.x + (tgt.x - sb.x) * 0.5, sb.y + (tgt.y - sb.y) * 0.5);
      } else {
        let dmg = ally
          ? (u.kind === "mg" ? 14 + Math.random() * 10 : u.kind === "radio" ? 17 + Math.random() * 11 : 20 + Math.random() * 14)
          : (u.kind === "mg" ? 9 + Math.random() * 8 : 13 + Math.random() * 10);
        if (ally && u.squad) dmg *= 1 + 0.2 * (this.upgrades.ammo || 0);
        if (tgt.team === 0 && tgt.squad) dmg *= Math.max(0.5, 1 - 0.15 * (this.upgrades.armor || 0));
        tgt.hp -= dmg;
        tgt.hitT = 0.1;
        tgt.barT = Math.max(tgt.barT, 1.6);
        applyKnockback(tgt, tgt.x - u.x, tgt.y - u.y);   // M4-C 피격 넉백 0.35m
        this.stats.hits++;
        for (let i = 0; i < 3; i++) {
          this.particles.push(this.mkParticle({
            kind: "blood", x: tgt.x, y: tgt.y, z: 0.9,
            vx: (Math.random() - 0.5) * 0.9, vy: (Math.random() - 0.5) * 0.6, vz: 0.6 + Math.random() * 0.8,
            s0: 0.06, s1: 0.05, color: [0.32, 0.09, 0.08], a0: 0.85, life: 0.28,
          }));
        }
        if (tgt.hp <= 0) this._kill(tgt, u);
      }
    } else {
      this._impactAt(tx, ty, u);
    }
    if (ally) this.trauma = Math.min(1, this.trauma + (u.kind === "mg" ? 0.018 : 0.04));
    // M4-B: 적군의 사격이 지프 주변(8m)이면 일부가 차체를 맞춘다 → 지프 HP 감소
    else if (!this.jeep.destroyed && Math.random() < 0.22 && hypot(this.jeep.x - u.x, this.jeep.y - u.y) <= 8) {
      this._damageJeep(3 + Math.random() * 5, u);
    }
  }

  _unitLabel(u) {
    if (u.team === 0) return u.kind === "mg" ? "아군 기관총수" : u.kind === "medic" ? "아군 의무병" : u.kind === "radio" ? "아군 무전병" : "아군 소총수";
    return u.kind === "mg" ? "적 기관총수" : "적 소총수";
  }

  _kill(u, killer = null) {
    if (!u.alive) return;
    u.alive = false; u.hp = 0; u.deadAge = 0; u.moving = false; u.alpha = 1; u.vx = 0; u.vy = 0; u.barT = 0;
    u.crouch = false; u.recoilT = 0; u.knockT = 0; u.knockVx = 0; u.knockVy = 0; u.blockedWalk = false;
    u.deathDir = (u.id % 2 === 0) ? 1 : -1;
    if (killer && killer.x !== undefined) {
      const ang = Math.atan2(u.x - killer.x, -(u.y - killer.y));
      u.deathDir = Math.sin(ang) >= 0 ? 1 : -1;
    }
    // M4-C 사망 먼지 파티클
    for (let i = 0; i < 5; i++) {
      this.particles.push(this.mkParticle({
        kind: i < 3 ? "smoke" : "sand", x: u.x + (Math.random() - 0.5) * 0.5, y: u.y + (Math.random() - 0.5) * 0.3, z: 0.12 + Math.random() * 0.22,
        vx: (Math.random() - 0.5) * 0.9, vy: (Math.random() - 0.5) * 0.5, vz: 0.25 + Math.random() * 0.5,
        s0: 0.16, s1: 0.5, color: [0.62, 0.60, 0.52], a0: 0.32, life: 0.6 + Math.random() * 0.35,
      }));
    }
    // M4-C 킬피드 (최근 16 유지 → UI 최대 5줄)
    const killerLabel = killer ? this._unitLabel(killer) : "포격";
    this.killFeed.push({ id: this.nextId++, t: this.time, text: `${killerLabel} → ${this._unitLabel(u)}`, killerTeam: killer ? killer.team : 2, victimTeam: u.team });
    if (this.killFeed.length > 16) this.killFeed.shift();
    if (u.selected) u.selected = false;
    if (this.focusId === u.id) this.focusId = null;
    if (u.inJeep) u.inJeep = false;
    u._tgt = null; u.targetId = null;
    this.hash.dirty = true;
    if (u.team === 1) {
      this.kills++; this.stats.kills++; this.score += 100;
      // M4-B v14-B3 킬 보상 70% 개인 / 30% 본진 (합 40)
      this.playerMoney += KILL_PERSONAL; this.moneyEarned += KILL_PERSONAL; this.stats.personalFromKills += KILL_PERSONAL;
      this.cp += KILL_HQ; this.cpEarned += KILL_HQ; this.stats.hqFromKills += KILL_HQ;
    } else {
      this.axisFund = Math.min(999, this.axisFund + KILL_HQ);
    }
    // 리스폰 큐 — 양군 동일 공정: 병종별 지연(8/12/14/14s) → 소유 거점·야전 텐트 스폰 큐
    if (this.phase === "play") {
      if (u.team === 0) {
        const src = this._pickRespawnSource(0, u.x, u.y) || { spawnObjId: "hq", tentId: null };
        if (u.battalion) {
          if (this.battalionAlive() + this.queuedBattalionCount() < BATTALION_SIZE) {
            this._enqueueRespawn({
              team: 0, kind: u.kind, role: u.role, slot: 0, squad: false, battalion: true, company: u.company,
              spawnObjId: src.spawnObjId, tentId: src.tentId, hx: u.x, hy: u.y, manual: false,
            });
          }
        }
        // M4-B 설계: 플레이어 분대(12)는 자동 소환하지 않는다 — 전사한 분대원은 2 CP "증원"으로 복구,
        //   자율 대대(88)와 적군(100)은 자동 리스폰 큐를 유지해 100 대 100 전장이 계속 유지된다.
      } else {
        if (this.axisAlive() + this.queuedAxisCount() < AXIS_TOTAL) {
          const src = this._pickRespawnSource(1, u.x, u.y) || { spawnObjId: null, tentId: null };
          this._enqueueRespawn({
            team: 1, kind: u.kind, role: "enemy_rifle", spawnObjId: src.spawnObjId, tentId: src.tentId, hx: u.x, hy: u.y,
            targetId: u.assaultId || null, assault: !!u.assaultId, postObjId: u.objId || null,
            bonus: this.endless ? 10 : 0,
          });
        }
      }
    }
  }

  explode(x, y, source = "mortar", blastR = 2.7) {
    this.stats.explosions++;
    const big = source === "mortar" ? 1.15 : 1.0;
    this._sfx(source === "mortar" ? "mortarBoom" : "grenade", x, y);
    this.addLight({ x, y, z: 0.5, radius: 6.0 * big, color: [1.0, 0.60, 0.28], intensity: 0.92, life: 0.42, wet: 1, key: "explosion" });
    this.trauma = Math.min(1, this.trauma + 0.6);
    this.decals.push({ x, y, r: 1.5 * big, color: [0.045, 0.04, 0.035], alpha: 0.55, ttl: 18, life: 18 });
    if (this.decals.length > 24) this.decals.shift();
    // 모래주머니 내구도 — 수류탄·박격포 직경은 큰 피해(35~60), 반경 안 거리 감쇠
    for (let i = this.sandbags.length - 1; i >= 0; i--) {
      const s = this.sandbags[i];
      if (s.build !== undefined && s.build < 1) continue;
      const d = hypot(s.x - x, s.y - y);
      if (d > blastR + 0.4) continue;
      const f = 1 - 0.45 * Math.min(1, d / (blastR + 0.4));
      const dmg = Math.round(this._rndInt(SANDBAG_BLAST_DMG) * f);
      s.hp = Math.max(0, s.hp - dmg); s.hitT = 0.14; s.barT = 1.8;
      this.stats.sandbagHits++;
      for (let k = 0; k < 4; k++) this.particles.push(this.mkParticle({
        kind: "sand", x: s.x + (Math.random() - 0.5) * 1.2, y: s.y + (Math.random() - 0.5) * 0.8, z: 0.25 + Math.random() * 0.4,
        vx: (Math.random() - 0.5) * 2.4, vy: (Math.random() - 0.5) * 1.4, vz: 1.0 + Math.random() * 1.6,
        s0: 0.075, s1: 0.05, color: [0.70, 0.60, 0.42], a0: 0.95, life: 0.45 + Math.random() * 0.35,
      }));
      if (s.hp <= 0) this._destroySandbag(s);
    }
    // 야전 텐트 피해 (완성된 텐트만) · 지프 차체 피해
    for (let i = this.tents.length - 1; i >= 0; i--) {
      const t = this.tents[i];
      if (t.build < 1) continue;
      const d = hypot(t.x - x, t.y - y);
      if (d > blastR + 1.6) continue;
      const f = 1 - 0.45 * Math.min(1, d / (blastR + 1.6));
      const dmg = Math.round(this._rndInt(SANDBAG_BLAST_DMG) * 0.55 * f);
      t.hp = Math.max(0, t.hp - dmg); t.hitT = 0.14; t.barT = 1.8;
      if (t.hp <= 0) this._destroyTent(t, "blast");
    }
    if (!this.jeep.destroyed && hypot(this.jeep.x - x, this.jeep.y - y) <= blastR + 1.5) {
      this._damageJeep(blastR > 3 ? 45 : 25);
    }
    for (let i = 0; i < 16; i++) {
      const g = 0.20 + Math.random() * 0.14;
      this.particles.push(this.mkParticle({
        kind: "smoke", x: x + (Math.random() - 0.5) * 2.0, y: y + (Math.random() - 0.5) * 1.4, z: 0.15 + Math.random() * 0.9,
        vx: (Math.random() - 0.5) * 1.6, vy: (Math.random() - 0.5) * 1.0 - 0.25, vz: 0.8 + Math.random() * 1.3,
        s0: 0.32, s1: 1.5 + Math.random() * 1.3, color: [g, g * 0.98, g * 0.94], a0: 0.52, life: 1.5 + Math.random() * 1.5,
      }));
    }
    for (let i = 0; i < 26; i++) {
      const c = 0.26 + Math.random() * 0.16;
      this.particles.push(this.mkParticle({
        kind: "dirt", x: x + (Math.random() - 0.5) * 0.8, y: y + (Math.random() - 0.5) * 0.6, z: 0.05,
        vx: (Math.random() - 0.5) * 4.4, vy: (Math.random() - 0.5) * 2.8, vz: 1.6 + Math.random() * 2.8,
        s0: 0.085, s1: 0.07, color: [c, c * 0.85, c * 0.66], a0: 1.0, life: 0.7 + Math.random() * 0.6,
      }));
    }
    for (let i = 0; i < 8; i++) {
      this.addLight({
        x: x + (Math.random() - 0.5) * 1.3, y: y + (Math.random() - 0.5) * 0.9, z: 0.3 + Math.random() * 1.0,
        radius: 0.34, color: [1.0, 0.72, 0.38], intensity: 0.5, life: 0.22 + Math.random() * 0.2, wet: 0,
      });
    }
  }

  _applyBlast(x, y, r, enemyDmg, allyDmg) {
    for (const u of this.units) {
      if (!u.alive || u.inJeep) continue;
      const d = hypot(u.x - x, u.y - y);
      if (d > r) continue;
      const f = 1 - 0.6 * (d / r);
      let dmg;
      if (u.team === 1) dmg = enemyDmg * f;
      else if (allyDmg > 0) dmg = allyDmg * f * (this._inCover(u) ? 0.5 : 1);
      else continue;
      if (u.team === 0 && u.squad) dmg *= Math.max(0.5, 1 - 0.15 * (this.upgrades.armor || 0));
      u.hp -= dmg;
      u.hitT = 0.14;
      u.barT = Math.max(u.barT, 1.8);
      if (u.hp <= 0) this._kill(u);
    }
  }

  pickTarget(u) {
    if (this.hash.dirty) this.hash.rebuild(this.units);
    return this._pickTargetHash(u);
  }

  _updateShooting(u, tgt, dt, pxPerM) {
    if (u.kind === "mg") {
      if (u.burstLeft > 0) {
        u.burstGap -= dt;
        if (u.burstGap <= 0 && tgt) { this.fire(u, tgt, pxPerM); u.burstLeft--; u.burstGap = 0.11; }
      } else {
        u.fireTimer -= dt;
        if (u.fireTimer <= 0 && tgt) { u.burstLeft = 6; u.burstGap = 0; u.fireTimer = 2.15 + Math.random() * 0.6; }
      }
    } else {
      u.fireTimer -= dt;
      if (u.fireTimer <= 0 && tgt) {
        this.fire(u, tgt, pxPerM);
        u.fireTimer = u.team === 0
          ? (u.kind === "radio" ? 1.30 + Math.random() * 0.8 : 0.95 + Math.random() * 0.7)
          : 1.25 + Math.random() * 0.85;
      }
    }
  }

  _updateAlly(u, dt, pxPerM) {
    if (u.inJeep) { u.moving = false; u.vx = 0; u.vy = 0; return; }
    if (u.flankT > 0) u.flankT = Math.max(0, u.flankT - dt);
    // 1) 플레이어 직접 이동 명령(최우선) / 아니면 FSM 기동(엄폐·우회·후퇴·진격·치료 접근)
    if (u.state === "move") {
      const sp = u.kind === "mg" ? 2.2 : MOTION.advanceSpeed;
      const arrived = this._moveUnit(u, u.orderX, u.orderY, sp, dt);
      if (arrived) { u.x = u.orderX; u.y = u.orderY; u.vx = 0; u.vy = 0; u.moving = false; u.state = "hold"; }
    } else if ((u.fsm === "retreat" || u.fsm === "cover" || u.fsm === "flank" || u.fsm === "advance" || u.fsm === "need_heal") && u.fsmX !== null && u.fsmX !== undefined) {
      const f = u.fsm;
      const sp = f === "retreat" ? 2.9 : f === "flank" ? 2.65 : f === "advance" ? MOTION.advanceSpeed : 2.3;
      const arrived = this._moveUnit(u, u.fsmX, u.fsmY, sp, dt);
      if (arrived) {
        u.vx = 0; u.vy = 0; u.moving = false;
        if (f === "flank") u.flankT = 0.01;
        else if (f !== "advance") { u.fsmX = null; u.fsmY = null; }
      }
    } else {
      u.moving = false;
      u.vx *= 0.75; u.vy *= 0.75;
    }
    // 2) 본진 회복 보급 (아군이 본진 소유 시 반경 내 초당 회복)
    const hq = this.objectives[0];
    if (hq.owner === 0 && u.hp < u.maxHp && hypot(u.x - hq.x, u.y - hq.y) <= hq.r) {
      u.hp = Math.min(u.maxHp, u.hp + HQ_HEAL_RATE * dt);
    }
    // 3) 조준 대상 (20Hz AI 틱 캐시 — 해시 조회) — M4-C: facing 은 motion.updateFacing 이 프레임마다 보간
    const tgt = this._targetObj(u);
    if (tgt) {
      u.aimAngle = Math.atan2(tgt.x - u.x, -(tgt.y - u.y));
    }
    // 4) 의무병: 사격 없음 — 부상 아군 6m 접근·자동 치유 +22HP/8s
    if (u.kind === "medic") {
      u.healTimer -= dt;
      if (u.healTimer <= 0) {
        let worst = null;
        for (const a of this.hash.query3x3(u.x, u.y, this._qbuf2)) {
          if (a.team !== 0 || !a.alive || a.inJeep) continue;
          if (hypot(a.x - u.x, a.y - u.y) > 6.0) continue;
          if (a.hp < a.maxHp - 6 && (!worst || a.hp / a.maxHp < worst.hp / worst.maxHp)) worst = a;
        }
        if (worst) {
          worst.hp = Math.min(worst.maxHp, worst.hp + MEDIC_HEAL_AMOUNT);
          worst.barT = Math.max(worst.barT, 1.6);
          u.healTimer = MEDIC_HEAL_CD;
          this.stats.heals++; this.stats.autoHeals++;
          this.healMarks.push({ x: worst.x, y: worst.y, t: 0, life: 0.5, r: 0.8 });
          for (let i = 0; i < 5; i++) {
            this.particles.push(this.mkParticle({
              kind: "dirt", x: worst.x + (Math.random() - 0.5) * 0.4, y: worst.y, z: 1.1,
              vx: (Math.random() - 0.5) * 0.3, vy: -0.05, vz: 0.5 + Math.random() * 0.5,
              s0: 0.06, s1: 0.04, color: [0.78, 0.86, 0.74], a0: 0.75, life: 0.55,
            }));
          }
        } else {
          u.healTimer = 0.5;
        }
      }
      this._updateStamina(u, dt);
      return;
    }
    // 5) 무전병: 교전 중 쿨다운마다 자동 박격포 지원 (2발 · 1.6초 예고) — 대대 무전병은 22초로 느리게
    if (u.kind === "radio") {
      if (tgt) u.autoCd = Math.max(0, u.autoCd - dt);
      if (u.autoCd <= 0 && tgt) {
        u.autoCd = u.squad ? MORTAR_CD_RADIO : 22;
        const pt = this.bestMortarPoint() || { x: tgt.x, y: tgt.y };
        this.mortarCalls.push({
          x: pt.x, y: pt.y, t: 0, warn: MORTAR_WARN, shotsLeft: 2, nextAt: MORTAR_WARN, gap: MORTAR_SHELL_GAP,
          r: 2.7, radio: true, auto: true, offsets: [[0, 0], [0.7, -0.5]],
        });
        this.stats.mortars++; this.stats.radioSupport++;
        this._sfx("mortarWhistle", pt.x, pt.y);
      }
    }
    // 6) 사격
    this._updateShooting(u, tgt, dt, pxPerM);
    // 7) M4-B 보병 스태미나·탈진 (v14-A2)
    this._updateStamina(u, dt);
  }

  // 질주 상태(직접 이동명령·우회·후퇴)에서 스태미나 소모, 0 → 탈진 3초, 평시 회복
  _updateStamina(u, dt) {
    const sprint = u.moving && (u.state === "move" || u.fsm === "flank" || u.fsm === "retreat");
    const boots = u.team === 0 && u.squad ? 1 + 0.25 * (this.upgrades.boots || 0) : 1;
    if (u.exhausted) {
      u.exhT -= dt;
      if (u.exhT <= 0) { u.exhT = 0; u.exhausted = false; u.stamina = Math.max(u.stamina, 35); }
    } else if (sprint) {
      u.stamina -= (dt * 100 / STAMINA_DRAIN_S) / boots;
      if (u.stamina <= 0) {
        u.stamina = 0; u.exhausted = true; u.exhT = EXHAUST_S;
        this.stats.staminaExhaust++;
      }
    } else if (u.stamina < u.maxStamina) {
      u.stamina = Math.min(u.maxStamina, u.stamina + STAMINA_RECOVER_PER_S * dt);
    }
  }

  _startAssault(u, objId) {
    const o = this.getObjective(objId);
    if (!o) return;
    u.ai = "assault"; u.assaultId = objId;
    u.route = this._roadRoute(u.x, u.y, o.x, o.y);
    u.stuckT = 0;
    u.fsm = "advance"; u.fsmReason = "assault";
  }

  _updateEnemy(u, dt, pxPerM) {
    if (u.pauseT > 0) u.pauseT -= dt;
    const tgt = this._targetObj(u);
    if (tgt) {
      u.aimAngle = Math.atan2(tgt.x - u.x, -(tgt.y - u.y));
    }
    if (u.fsm === "retreat" && u.fsmX !== null) {
      const arrived = this._moveUnit(u, u.fsmX, u.fsmY, 2.4, dt);
      if (arrived) { u.moving = false; u.vx *= 0.6; u.vy *= 0.6; }
    } else if (u.ai === "defend") {
      const o = this.getObjective(u.objId);
      if (o && o.owner === 0) {
        // 수비하던 거점을 빼앗기면 즉시 역습 (재점령)
        this._startAssault(u, o.id);
      } else {
        const d = hypot(u.postX - u.x, u.postY - u.y);
        if (d > 0.8) this._moveUnit(u, u.postX, u.postY, 2.1, dt);
        else { u.moving = false; u.vx *= 0.7; u.vy *= 0.7; }
      }
    } else if (u.ai === "patrol") {
      if (u.pauseT <= 0) {
        const [tx, ty] = u.patrol[u.patrolIdx];
        if (hypot(tx - u.x, ty - u.y) < 1.4) {
          u.patrolIdx = (u.patrolIdx + 1) % u.patrol.length;
          u.pauseT = 0.8 + Math.random() * 0.9;
          u.moving = false;
        } else {
          this._moveUnit(u, tx, ty, 2.0, dt);
        }
      } else { u.moving = false; u.vx *= 0.7; u.vy *= 0.7; }
    } else if (u.ai === "assault") {
      const o = this.getObjective(u.assaultId);
      if (!o) { u.ai = "defend"; u.objId = "axis"; u.postX = u.x; u.postY = u.y; }
      else if (u.route && u.route.length) {
        const [tx, ty] = u.route[0];
        if (hypot(tx - u.x, ty - u.y) < 2.0) u.route.shift();
        else this._moveUnit(u, tx, ty, 2.3, dt);
      } else if (hypot(o.x - u.x, o.y - u.y) <= o.r * 0.78) {
        u.ai = "defend"; u.objId = o.id; u.postX = u.x; u.postY = u.y;
        u.moving = false; u.vx = 0; u.vy = 0;
      } else {
        this._moveUnit(u, o.x, o.y, 2.3, dt);
      }
    }
    this._updateShooting(u, tgt, dt, pxPerM);
    this._updateStamina(u, dt);
  }

  // ---------------------------------------------------------------- 거점 점령 (자유 순서)
  _updateObjectives(dt) {
    for (const o of this.objectives) {
      let a = 0, e = 0;
      for (const u of this.units) {
        if (!u.alive || u.inJeep) continue;
        const dx = u.x - o.x, dy = u.y - o.y;
        if (dx * dx + dy * dy <= o.r * o.r) { if (u.team === 0) a++; else e++; }
      }
      o.alliesInside = a; o.enemiesInside = e;
      const prevOwner = o.owner;
      let moving = 0;
      if (a > e && o.claim < 100) { o.claim = Math.min(100, o.claim + dt * (6.0 + 2.5 * (a - e))); moving = 1; }
      else if (e > a && o.claim > -100) { o.claim = Math.max(-100, o.claim - dt * (6.0 + 2.5 * (e - a))); moving = -1; }
      o.owner = claimOwner(o.claim);
      if (o.captureFlash > 0) o.captureFlash = Math.max(0, o.captureFlash - dt);
      if (o.owner !== prevOwner) { this._onOwnerChange(o, prevOwner); this.director.onOwnerChange(o, prevOwner); }
      // 적 소유 거점을 잠식하기 시작하면 적이 지원/반격 웨이브를 보낸다
      if (moving > 0 && prevOwner === 1 && o.claim < 74 && this.time - o.lastReactT > 26) {
        o.lastReactT = this.time;
        this._scheduleAxisWave(o.id, 7, 4 + Math.min(2, Math.floor((100 - o.claim) / 35)), "contest");
      }
    }
  }

  _onOwnerChange(o, prevOwner) {
    if (o.owner === 0) {
      // 아군 점령
      this.stats.captures++;
      this.score += 300;
      this.cp += CP_CAPTURE; this.cpEarned += CP_CAPTURE;
      o.captureFlash = 1.6;
      this._sfx("capture", o.x, o.y);
      if (o.id === "axis") {
        if (this.phase === "play") { this.phase = "victory"; this.focusId = null; }
        return;
      }
      if (this.phase === "play") {
        // M4-C: 거점 점령 8초 뒤 8~10명 묶음 연속 반격은 Director 가 예약·집행 (기존 4~6명 트리클 폐기)
      }
    } else if (o.owner === 1) {
      this.stats.axisCaptures++;
      o.captureFlash = 1.6;
      if (o.id === "hq" && this.phase === "play") {
        this.phase = "defeat"; this.defeatReason = "hq"; this.focusId = null;
      }
    }
  }

  _scheduleAxisWave(targetId, delay, count, reason) {
    const pending = this.axisDirector.waves.filter((w) => w.targetId === targetId).length;
    if (pending >= 2) return;
    this.axisDirector.waves.push({ t: this.time + delay, targetId, count, reason });
  }

  _spawnAxisWave(targetId, count) {
    const target = this.getObjective(targetId);
    if (!target) return;
    // 출발지: 목표에서 가장 가까운 적 소유 거점 (없으면 가장자리 출현점) — M4-A 부터 리스폰 큐 규칙 적용
    let origin = null, bd = 1e9;
    for (const o of this.objectives) {
      if (o.owner === 1) {
        const d = hypot(o.x - target.x, o.y - target.y);
        if (d < bd) { bd = d; origin = o; }
      }
    }
    for (let k = 0; k < count; k++) {
      const kind = (k === 0 && Math.random() < 0.5) ? "mg" : "rifle";
      let sx = null, sy = null;
      if (!origin) {
        const e = AXIS_EDGE_SPAWNS[k % AXIS_EDGE_SPAWNS.length];
        sx = e.x + (Math.random() - 0.5) * 2; sy = e.y + (Math.random() - 0.5) * 2;
      }
      this._enqueueRespawn({
        team: 1, kind, role: "enemy_rifle", spawnObjId: origin ? origin.id : null, hx: sx, hy: sy,
        targetId, assault: true, postObjId: targetId, bonus: this.endless ? 10 : 0, waveNew: k === 0,
      });
    }
  }

  _updateAxisDirector(dt) {
    const D = this.axisDirector;
    const aliveAxis = this.units.filter((u) => u.team === 1 && u.alive).length;
    for (let i = D.waves.length - 1; i >= 0; i--) {
      const w = D.waves[i];
      if (this.time >= w.t) {
        D.waves.splice(i, 1);
        this._spawnAxisWave(w.targetId, w.count);
        this.stats.axisWaves++;
      }
    }
    if (this.phase !== "play") return;
    // 주기적 사령부 수비대 보강 — 리스폰 큐를 거쳐 출현 (병종 지연 → 사령부 스폰 큐) · 상한 100
    D.nextReinforce -= dt;
    if (D.nextReinforce <= 0) {
      D.nextReinforce = this.endless ? 16 : 30;
      const queuedAxis = this.queuedAxisCount();
      if (aliveAxis + queuedAxis < AXIS_TOTAL) {
        const n = this.endless ? 3 : 2;
        for (let k = 0; k < n; k++) {
          this._enqueueRespawn({
            team: 1, kind: Math.random() < 0.25 ? "mg" : "rifle", role: "enemy_rifle",
            spawnObjId: "axis", postObjId: "axis", bonus: this.endless ? 10 : 0,
          });
        }
      }
    }
    if (this.endless) {
      D.endlessT -= dt;
      if (D.endlessT <= 0 && aliveAxis < AXIS_TOTAL) {
        D.endlessT = 14;
        const targets = this.objectives.filter((o) => o.owner === 0 && o.id !== "axis");
        if (targets.length) {
          const t = targets[Math.floor(Math.random() * targets.length)];
          this._scheduleAxisWave(t.id, 3, 5, "endless");
        }
      }
    } else {
      // 느슨한 정찰 압박
      D.nextProbe -= dt;
      if (D.nextProbe <= 0) {
        D.nextProbe = 42;
        const allyOwned = this.objectives.filter((o) => o.owner === 0 && o.id !== "hq");
        if (allyOwned.length && aliveAxis < AXIS_TOTAL - 6) {
          const t = allyOwned[Math.floor(Math.random() * allyOwned.length)];
          this._scheduleAxisWave(t.id, 4, 3, "probe");
        }
      }
    }
  }

  // ============================================================================
  // M4-B — 자율 AI 아군 대대(3개 중대) · NPC 자율 구축 · 조명탄/전수기 · 지프
  // ============================================================================
  _updateBattalionDirector(dt) {
    // M4-C: 전선 디렉터가 중대 상태기계·60Hz 앵커·적 기동예비/공세·전선 전진도를 총괄한다
    this.director.update(dt);
  }

  _rndRange(range) { return range[0] + Math.random() * (range[1] - range[0]); }

  _nearestEnemyTo(x, y, r) {
    let best = null, bd = r;
    for (const e of this.hash.query(x, y, r, this._qbuf2)) {
      if (e.team !== 1 || !e.alive || e.inJeep) continue;
      const d = hypot(e.x - x, e.y - y);
      if (d < bd) { bd = d; best = e; }
    }
    return best;
  }

  // ---- NPC 자율 모래주머니 진지·야전 텐트 구축 (v14-B2/B3) ----
  _pickBuildSpot(team, type) {
    const pts = [];
    if (type === "tent") {
      for (const o of this.objectives) {
        if (o.id === "hq" && team === 0) continue;
        if (o.owner !== team && !(o.alliesInside > 0 && o.enemiesInside > 0)) continue;
        if (this.tents.some((t) => t.team === team && hypot(t.x - o.x, t.y - o.y) <= o.r + 8)) continue;
        // M4-B: 우선 그 거점 안의 아군 유닛 곁 — 협동 설치 도우미가 바로 있도록
        let added = 0;
        for (const u of this.units) {
          if (u.team !== team || !u.alive || u.inJeep) continue;
          const du = hypot(u.x - o.x, u.y - o.y);
          if (du > o.r || du <= 1.2) continue;
          const c = 1.1 / du;
          pts.push({ x: u.x - (u.x - o.x) * c, y: u.y - (u.y - o.y) * c });
          if (++added >= 10) break;
        }
        for (let k = 0; k < 12; k++) {
          const ang = (k / 12) * Math.PI * 2 + o.x * 0.3;
          const rr = o.r * (k % 2 ? 0.8 : 0.5);
          pts.push({ x: o.x + Math.cos(ang) * rr, y: o.y + Math.sin(ang) * rr });
        }
      }
    } else {
      // 전선에 접한 아군 유닛 앞쪽 1.8m — 대대원 우선
      const pool = this.units.filter((u) => u.team === team && u.alive && !u.inJeep && u.targetId && u.battalion !== undefined);
      const pool2 = pool.length ? pool : this.units.filter((u) => u.team === team && u.alive && !u.inJeep);
      const start = Math.floor(Math.random() * Math.max(1, pool2.length));
      for (let k = 0; k < Math.min(36, pool2.length); k++) {
        const u = pool2[(start + k * 7) % pool2.length];
        if (!u) continue;
        let dx = 0, dy = -1;
        const e = u._tgt && u._tgt.alive ? u._tgt : null;
        if (e) { const d = hypot(e.x - u.x, e.y - u.y) || 1; dx = (e.x - u.x) / d; dy = (e.y - u.y) / d; }
        pts.push({ x: u.x + dx * 1.9, y: u.y + dy * 1.9 });
      }
    }
    for (const p of pts) {
      if (Math.abs(p.x) > WORLD_W / 2 - 2 || Math.abs(p.y) > WORLD_H / 2 - 2) continue;
      if (inRiver(p.x, p.y) || this.blockedAt(p.x, p.y, true)) continue;
      if (this.sandbags.some((s) => hypot(s.x - p.x, s.y - p.y) < 2.6)) continue;
      if (this.tents.some((t) => hypot(t.x - p.x, t.y - p.y) < 3.4)) continue;
      let nearEnemy = false;
      const exR = type === "tent" ? 14 : 6;
      for (const e of this.hash.query(p.x, p.y, exR, this._qbuf2)) { if (e.team !== team && e.alive) { nearEnemy = true; break; } }
      if (nearEnemy) continue;
      return { x: p.x, y: p.y };
    }
    return null;
  }

  _updateNpcBuilders(dt) {
    const B = this.buildCd;
    for (const k of Object.keys(B)) if (B[k] > 0) B[k] = Math.max(0, B[k] - dt);
    this._progressBuilds(dt);
    this._updateTents(dt);
    if (this.phase !== "play") return;
    for (const team of [0, 1]) {
      const fund = team === 0 ? this.cp : this.axisFund;
      const fk = team === 0 ? "allyFort" : "axisFort";
      const tk = team === 0 ? "allyTent" : "axisTent";
      const lk = team === 0 ? "allyTentLock" : "axisTentLock";
      // 1) 모래주머니 진지 — 팀 쿱 12초 · 본진 10 CP · 최소 보유선 100 유지
      if (B[fk] <= 0 && fund - FORT.cost >= FUND_RESERVE && this.sandbags.length < 40) {
        const spot = this._pickBuildSpot(team, "sandbag");
        if (spot) {
          if (team === 0) { this.cp -= FORT.cost; this.cpSpent += FORT.cost; } else this.axisFund -= FORT.cost;
          this.sandbags.push({
            x: spot.x, y: spot.y, t: 0, hp: 0, maxHp: SANDBAG_HP, hitT: 0, barT: 0,
            team, kind: "sandbag", build: 0, buildT: FORT.buildT, builders: 1, npc: true, helperT: 0, noBuildT: 0, cost: FORT.cost,
          });
          B[fk] = FORT.cooldown;
        } else B[fk] = 1.5;
      }
      // 2) 야전 텐트 — 팀 쿱 40초(밤·부상자 다수 15초) · 본진 65 CP · 취소 후 5초 잠금
      const mine = this.tents.filter((t) => t.team === team).length;
      const wounded = this.units.filter((u) => u.team === team && u.alive && u.hp / u.maxHp < 0.6).length;
      const cold = (this.night > 0.5 || wounded >= 6) ? TENT.cooldownNight : TENT.cooldown;
      if (B[tk] <= 0 && B[lk] <= 0 && mine < TENT_MAX_PER_TEAM && fund - TENT.cost >= FUND_RESERVE) {
        const spot = this._pickBuildSpot(team, "tent");
        if (spot) {
          if (team === 0) { this.cp -= TENT.cost; this.cpSpent += TENT.cost; } else this.axisFund -= TENT.cost;
          const t = {
            id: this.tentSeq++, x: spot.x, y: spot.y, team, hp: 0, maxHp: TENT.hp, build: 0, buildT: TENT.buildT,
            spawnCd: 0, barT: 0, hitT: 0, dismantleT: 0, npc: true, cost: TENT.cost, builders: 1, helperT: 0, noBuildT: 0,
          };
          this.tents.push(t);
          B[tk] = cold;
        } else B[tk] = 2.0;
      }
    }
  }

  // 협 동 설치 진행 · 무인 시 취소 환급 · 5초 잠금 · 적 NPC 철거 3.0초
  _progressBuilds(dt) {
    for (let i = this.sandbags.length - 1; i >= 0; i--) {
      const s = this.sandbags[i];
      if (s.build === undefined || s.build >= 1) continue;
      s.helperT -= dt;
      if (s.helperT <= 0) {
        s.helperT = 0.25;
        let n = 0;
        for (const u of this.units) if (u.alive && !u.inJeep && u.team === s.team && hypot(u.x - s.x, u.y - s.y) <= 3.0) n++;
        s.builders = Math.min(5, n);
      }
      if (s.builders > 0) {
        s.noBuildT = 0;
        s.build = Math.min(1, s.build + dt / TENT.helperSec[Math.min(4, s.builders - 1)]);
        if (s.build >= 1) {
          s.build = 1; s.hp = s.maxHp; s.barT = 0.8;
          this.stats.fortsBuilt++;
          for (let k = 0; k < 5; k++) this.particles.push(this.mkParticle({
            kind: "smoke", x: s.x + (Math.random() - 0.5) * 1.2, y: s.y + (Math.random() - 0.5) * 0.6, z: 0.3,
            vx: (Math.random() - 0.5) * 0.6, vy: -0.25, vz: 0.4, s0: 0.24, s1: 0.7, color: [0.68, 0.62, 0.48], a0: 0.3, life: 0.6,
          }));
        }
      } else {
        s.noBuildT += dt;
        if (s.noBuildT >= 3.0) {
          // 무인 지속 → 취소·전액 환급 (진지)
          this.sandbags.splice(i, 1);
          this.stats.fortCancels++;
          this._refundBuild(s.team, s.cost || FORT.cost, s.build);
        }
      }
    }
    for (let i = this.tents.length - 1; i >= 0; i--) {
      const t = this.tents[i];
      t.helperT -= dt;
      if (t.helperT <= 0) {
        t.helperT = 0.25;
        let n = 0;
        for (const u of this.units) if (u.alive && !u.inJeep && u.team === t.team && hypot(u.x - t.x, u.y - t.y) <= 3.0) n++;
        t.builders = Math.min(5, n);
      }
      if (t.build < 1) {
        if (t.builders > 0) {
          t.noBuildT = 0;
          t.build = Math.min(1, t.build + dt / TENT.helperSec[Math.min(4, t.builders - 1)]);
          if (t.build >= 1) {
            t.build = 1; t.hp = t.maxHp; t.barT = 0.8;
            this.stats.tentsBuilt++;
            for (let k = 0; k < 7; k++) this.particles.push(this.mkParticle({
              kind: "smoke", x: t.x + (Math.random() - 0.5) * 1.8, y: t.y + (Math.random() - 0.5) * 0.9, z: 0.3,
              vx: (Math.random() - 0.5) * 0.8, vy: -0.25, vz: 0.5, s0: 0.28, s1: 0.9, color: [0.68, 0.63, 0.5], a0: 0.32, life: 0.7,
            }));
          }
        } else {
          t.noBuildT += dt;
          if (t.noBuildT >= 3.0) {
            // 취소: 진행률 50% 미만 전액 / 이상 50% 환급 + 5초 잠금
            const amt = t.build < 0.5 ? t.cost : Math.floor(t.cost / 2);
            this._refundBuild(t.team, amt, t.build);
            const lockKey = t.team === 0 ? "allyTentLock" : "axisTentLock";
            this.buildCd[lockKey] = TENT.cancelLock;
            this.stats.tentsCancelled++;
            for (let k = 0; k < 5; k++) this.particles.push(this.mkParticle({
              kind: "smoke", x: t.x + (Math.random() - 0.5) * 1.4, y: t.y + (Math.random() - 0.5) * 0.8, z: 0.3,
              vx: (Math.random() - 0.5) * 0.8, vy: -0.2, vz: 0.5, s0: 0.3, s1: 0.95, color: [0.62, 0.6, 0.52], a0: 0.34, life: 0.65,
            }));
            this.tents.splice(i, 1);
            continue;
          }
        }
      }
    }
  }

  _refundBuild(team, amt, progress) {
    if (amt <= 0) return;
    if (team === 0) this.cp = Math.min(999, this.cp + amt); else this.axisFund = Math.min(999, this.axisFund + amt);
    this.stats.refunds += amt;
  }

  // 완성된 텐트: 적 NPC 3.0초 철거 · 내구도 바 · 피격 처리
  _updateTents(dt) {
    for (let i = this.tents.length - 1; i >= 0; i--) {
      const t = this.tents[i];
      if (t.hitT > 0) t.hitT = Math.max(0, t.hitT - dt);
      if (t.barT > 0) t.barT = Math.max(0, t.barT - dt);
      if (t.build < 1) continue;
      let enemyNear = false;
      const cands = this.hash.query(t.x, t.y, 2.5, this._qbuf2);
      for (const u of cands) { if (u.alive && !u.inJeep && u.team !== t.team) { enemyNear = true; break; } }
      if (enemyNear) {
        t.dismantleT += dt; t.barT = Math.max(t.barT, 0.8);
        if (t.dismantleT >= TENT.dismantleT) {
          this.stats.dismantles++;
          this._destroyTent(t, "dismantle");
          continue;
        }
      } else t.dismantleT = Math.max(0, t.dismantleT - dt * 2);
    }
  }

  // ---- 조명탄 · 전수기 공수/기총 소사 (v14-B) ----
  _updateFlares(dt) {
    for (let i = this.flares.length - 1; i >= 0; i--) {
      const f = this.flares[i]; f.t += dt;
      if (f.t >= f.life) { this.flares.splice(i, 1); continue; }
      f.emitT -= dt;
      if (f.emitT <= 0) {
        f.emitT = 0.09;
        const zk = f.t < f.rise ? f.t / f.rise : 1;
        const z = 1 + 7 * zk;
        this.particles.push(this.mkParticle({
          kind: "spark", x: f.x + (Math.random() - 0.5) * 0.2, y: f.y + (Math.random() - 0.5) * 0.2, z,
          vx: (Math.random() - 0.5) * 0.25, vy: (Math.random() - 0.5) * 0.2, vz: -0.25,
          s0: 0.1, s1: 0.05, color: [1.0, 0.95, 0.78], a0: 0.95, life: 0.28,
        }));
        if (Math.random() < 0.45) this.particles.push(this.mkParticle({
          kind: "smoke", x: f.x + (Math.random() - 0.5) * 0.3, y: f.y, z: z - 0.2, vx: 0, vy: 0, vz: 0.5,
          s0: 0.14, s1: 0.55, color: [0.84, 0.84, 0.78], a0: 0.25, life: 0.85,
        }));
      }
    }
  }

  flareAmount() {
    let k = 0;
    for (const f of this.flares) {
      let v;
      if (f.t < f.rise) v = f.t / f.rise;
      else if (f.t > f.life - 1.5) v = Math.max(0, (f.life - f.t) / 1.5);
      else v = 1;
      if (v > k) k = v;
    }
    return k;
  }

  _updateAirstrikes(dt) {
    for (let i = this.airstrikes.length - 1; i >= 0; i--) {
      const a = this.airstrikes[i]; a.t += dt;
      const totalT = a.warn + (2 * a.half) / a.speed;
      if (a.t > totalT + 0.5) { this.airstrikes.splice(i, 1); continue; }
      const runT = a.t - a.warn;
      if (runT < 0) { a.px = a.sx; a.py = a.sy; continue; }
      const dist = runT * a.speed;
      a.px = a.sx + a.ux * dist; a.py = a.sy + a.uy * dist;
      // 1) 기총 소사: 비행기가 목표 30m 안에 있을 때 14발
      if (a.strafeLeft > 0 && hypot(a.px - a.x, a.py - a.y) < 30) {
        a.strafeT -= dt;
        if (a.strafeT <= 0) {
          a.strafeT = 0.06; a.strafeLeft--;
          this.stats.strafeRounds++; this.stats.shots++;
          const tgt = this._nearestEnemyTo(a.x + (Math.random() - 0.5) * 9, a.y + (Math.random() - 0.5) * 9, 10);
          const tx = tgt ? tgt.x + (Math.random() - 0.5) * 0.9 : a.x + (Math.random() - 0.5) * 10;
          const ty = tgt ? tgt.y + (Math.random() - 0.5) * 0.9 : a.y + (Math.random() - 0.5) * 8;
          this.tracers.push({ x0: a.px, y0: a.py, x1: tx, y1: ty, t: 0, life: 0.1, alpha: 1 });
          this._sfx("mg", a.x, a.y, { vol: 0.5 });
          if (tgt && Math.random() < 0.5) {
            const dmg = 22 + Math.random() * 12;
            tgt.hp -= dmg; tgt.hitT = 0.1; tgt.barT = Math.max(tgt.barT, 1.5); this.stats.hits++;
            if (tgt.hp <= 0) this._kill(tgt);
          } else this._impactAt(tx, ty, { x: a.px, y: a.py });
        }
      }
      // 2) 폭탄 2발: 비행기가 목표 최근접 순간 투하 → 0.35초 후 폭발
      const dToTarget = hypot(a.x - a.sx, a.y - a.sy);
      if (!a.dropped && dist >= dToTarget - 7) {
        a.dropped = true;
        for (const [ox, oy] of [[0, 0], [1.8, -1.2]]) {
          this.bombs.push({ x: a.x + ox + (Math.random() - 0.5) * 0.7, y: a.y + oy + (Math.random() - 0.5) * 0.7, t: 0, delay: 0.35, r: AIRSTRIKE.blastR });
        }
        this._sfx("mortarWhistle", a.x, a.y, { vol: 0.8 });
      }
    }
  }

  _updateBombs(dt) {
    for (let i = this.bombs.length - 1; i >= 0; i--) {
      const b = this.bombs[i]; b.t += dt;
      if (b.t >= b.delay) {
        this.bombs.splice(i, 1);
        this.stats.airstrikeBombs++;
        this.explode(b.x, b.y, "mortar", b.r);
        this._applyBlast(b.x, b.y, b.r, 130, 16);
      }
    }
  }

  // ---- 지프: HP · 기총 200발 · 본진 정차 수리/탄약 보급 ----
  _damageJeep(amount) {
    const j = this.jeep;
    if (j.destroyed || this.phase !== "play") return;
    j.hp = Math.max(0, j.hp - amount); j.hitT = 0.12;
    if (j.hp <= 0) this._destroyJeep();
  }

  _destroyJeep() {
    const j = this.jeep;
    if (j.destroyed) return;
    if (this.jeepBoarded().length) this.cmdJeepUnboard();
    j.destroyed = true; j.respawnT = JEEP.respawnT; j.moving = false; j.speed = 0; j.path = []; j.dest = null;
    this.stats.jeepDestroyed++;
    this.explode(j.x, j.y, "grenade", 3.0);
  }

  _updateJeepMg(dt) {
    const j = this.jeep;
    if (j.destroyed || j.mgAmmo <= 0) return;
    if (this.jeepBoarded().length === 0) return;
    if (j.mgPause > 0) { j.mgPause -= dt; return; }
    let tgt = null;
    if (this.focusId) {
      const e = this.units.find((u) => u.id === this.focusId && u.team === 1 && u.alive);
      if (e && hypot(e.x - j.x, e.y - j.y) <= JEEP.mgRange) tgt = e;
    }
    if (!tgt) tgt = this._nearestEnemyTo(j.x, j.y, JEEP.mgRange);
    j._mgTgt = tgt ? tgt.id : null;
    if (!tgt) return;
    j.mgGap -= dt;
    if (j.mgGap > 0) return;
    j.mgGap = 0.11;
    j.mgAmmo--;
    j.mgBurst++;
    this.stats.jeepMgShots++; this.stats.shots++;
    const mx = j.x + Math.cos(j.heading) * 1.2, my = j.y + Math.sin(j.heading) * 1.2;
    const tx = tgt.x + (Math.random() - 0.5) * 0.9, ty = tgt.y + (Math.random() - 0.5) * 0.7;
    this.tracers.push({ x0: mx, y0: my, x1: tx, y1: ty, t: 0, life: 0.12, alpha: 1 });
    this.addLight({ x: mx, y: my, z: 0.9, radius: 2.2, color: [1.0, 0.78, 0.42], intensity: 0.55, life: 0.06, wet: 1, key: "muzzle" });
    this._sfx("mg", mx, my, { vol: 0.8 });
    if (Math.random() < 0.42) {
      const dmg = this._rndRange(JEEP.mgDmg);
      tgt.hp -= dmg; tgt.hitT = 0.1; tgt.barT = Math.max(tgt.barT, 1.5); this.stats.hits++;
      if (tgt.hp <= 0) this._kill(tgt);
    } else this._impactAt(tx, ty, { x: j.x, y: j.y });
    if (j.mgBurst >= 8) { j.mgBurst = 0; j.mgPause = 0.55; }
  }

  // ---------------------------------------------------------------- 지프 주행
  _updateJeep(dt) {
    const j = this.jeep;
    if (j.hitT > 0) j.hitT = Math.max(0, j.hitT - dt);
    if (j.destroyed) {
      j.respawnT -= dt;
      if (j.respawnT <= 0) {
        if (this.cp >= JEEP.respawnCost) { this.cp -= JEEP.respawnCost; this.cpSpent += JEEP.respawnCost; }
        j.destroyed = false; j.x = JEEP_START.x; j.y = JEEP_START.y; j.heading = JEEP_START.heading;
        j.speed = 0; j.path = []; j.moving = false; j.dest = null; j.hp = j.maxHp; j.mgAmmo = j.mgMax; j.hitT = 0;
        j.mgGap = 0; j.mgBurst = 0; j.mgPause = 0; j.serviceT = 0.4;
        this.stats.jeepRespawns = (this.stats.jeepRespawns || 0) + 1;
        this._sfx("reinforce", j.x, j.y, { vol: 0.6 });
      }
      return;
    }
    this._updateJeepMg(dt);
    // 본진 정차 시 자동 수리(30 CP) / 탄약 보급(10 CP) — 본진 자금 차감
    const hq = this.objectives[0];
    const atHq = hq.owner === 0 && hypot(j.x - hq.x, j.y - hq.y) <= hq.r && !j.moving && Math.abs(j.speed) < 0.4;
    if (atHq && this.phase === "play") {
      j.serviceT -= dt;
      if (j.serviceT <= 0) {
        j.serviceT = JEEP.hqServiceInterval;
        if (j.hp < j.maxHp && this.cp >= JEEP.repairCost) {
          this.cp -= JEEP.repairCost; this.cpSpent += JEEP.repairCost; j.hp = j.maxHp; this.stats.jeepRepairs++;
          this._sfx("reinforce", j.x, j.y, { vol: 0.5 });
        } else if (j.mgAmmo <= JEEP.rearmThreshold && j.mgAmmo < j.mgMax && this.cp >= JEEP.rearmCost) {
          this.cp -= JEEP.rearmCost; this.cpSpent += JEEP.rearmCost; j.mgAmmo = j.mgMax; this.stats.jeepRearms++;
          this._sfx("reinforce", j.x, j.y, { vol: 0.5 });
        }
      }
    } else j.serviceT = 0.3;
    if (!j.moving || !j.path.length) {
      j.speed = Math.max(0, j.speed - 14 * dt);
      return;
    }
    const [tx, ty] = j.path[0];
    const dx = tx - j.x, dy = ty - j.y, d = hypot(dx, dy);
    const isLast = j.path.length === 1;
    if (d < (isLast ? 0.9 : 2.0)) {
      j.path.shift();
      if (!j.path.length) {
        j.moving = false; j.speed = 0; j.dest = null;
        if (this.jeepBoarded().length) this.cmdJeepUnboard();
        return;
      }
      return;
    }
    const want = Math.atan2(dy, dx);
    let dh = want - j.heading;
    while (dh > Math.PI) dh -= Math.PI * 2;
    while (dh < -Math.PI) dh += Math.PI * 2;
    j.heading += clamp(dh, -JEEP_TURN * dt, JEEP_TURN * dt);
    const align = Math.max(0.25, Math.cos(clamp(dh, -1.2, 1.2)));
    const targetSpeed = JEEP_SPEED * align;
    j.speed += clamp(targetSpeed - j.speed, -18 * dt, 10 * dt);
    const step = j.speed * dt;
    const nx = j.x + Math.cos(j.heading) * step, ny = j.y + Math.sin(j.heading) * step;
    if (this.blockedAt(nx, ny)) {
      j.speed *= 0.35;
      j.stuckT += dt;
      if (j.stuckT > 0.5) {
        j.stuckT = 0;
        const dest = j.dest || { x: tx, y: ty };
        const p = this._roadRoute(j.x, j.y, dest.x, dest.y);
        if (p && p.length) j.path = p;
      }
      return;
    }
    j.stuckT = 0;
    j.x = nx; j.y = ny;
    this.stats.jeepDistance += step;
    j.dustT -= dt;
    if (j.dustT <= 0) {
      j.dustT = 0.07;
      const bx = j.x - Math.cos(j.heading) * 1.8, by = j.y - Math.sin(j.heading) * 1.8;
      this.particles.push(this.mkParticle({
        kind: "smoke", x: bx + (Math.random() - 0.5) * 0.6, y: by + (Math.random() - 0.5) * 0.6, z: 0.15,
        vx: -Math.cos(j.heading) * 0.5 + (Math.random() - 0.5) * 0.4, vy: -Math.sin(j.heading) * 0.5 + (Math.random() - 0.5) * 0.4,
        vz: 0.35 + Math.random() * 0.3, s0: 0.28, s1: 0.85, color: [0.46, 0.42, 0.34], a0: 0.28, life: 0.75 + Math.random() * 0.5,
      }));
    }
  }

  // ---------------------------------------------------------------- 프레임 갱신
  update(dt, pxPerM) {
    dt = Math.min(0.05, Math.max(0, dt));
    this.time += dt;
    this.trauma = Math.max(0, this.trauma - 1.4 * dt);

    if (this.phase === "play") {
      for (const k of Object.keys(this.cooldown)) {
        if (this.cooldown[k] > 0) this.cooldown[k] = Math.max(0, this.cooldown[k] - dt);
      }
      this.cp += this.cpRate() * dt;
      if (this.cp > 999) this.cp = 999;
      this.axisFund += AXIS_PASSIVE * dt;
      if (this.axisFund > 999) this.axisFund = 999;
      if (this.chargeT > 0) this.chargeT = Math.max(0, this.chargeT - dt);
      if (this.surgeBuffT > 0) this.surgeBuffT = Math.max(0, this.surgeBuffT - dt);
      // M4-A AI 20Hz 틱 (상태 전이·해시 타겟 조회) · 이동·렌더는 60Hz 프레임 dt 적분으로 보간
      this.aiAcc += dt;
      let nTicks = 0;
      while (this.aiAcc >= AI_TICK_DT && nTicks < 4) { this.aiAcc -= AI_TICK_DT; this._aiTick(); nTicks++; }
      if (nTicks === 4 && this.aiAcc > AI_TICK_DT) this.aiAcc = 0;
    }
    // M4-B: 자율 대대 지휘 · NPC 자율 구축 · 조명탄·전수기·폭탄 / M4-C: 연막
    this._updateBattalionDirector(dt);
    this._updateSmokes(dt);
    this._updateFlares(dt);
    this._updateAirstrikes(dt);
    this._updateBombs(dt);
    this._updateNpcBuilders(dt);
    if (this.moveMarker) { this.moveMarker.ttl -= dt; if (this.moveMarker.ttl <= 0) this.moveMarker = null; }
    for (let i = this.healMarks.length - 1; i >= 0; i--) {
      const h = this.healMarks[i]; h.t += dt; if (h.t >= h.life) this.healMarks.splice(i, 1);
    }
    for (let i = this.events.length - 1; i >= 0; i--) {
      if (this.time >= this.events[i].t) { const ev = this.events[i]; this.events.splice(i, 1); ev.fn(); }
    }

    // 수류탄
    for (let i = this.grenades.length - 1; i >= 0; i--) {
      const g = this.grenades[i];
      g.t += dt;
      if (g.t >= g.fuse) {
        this.grenades.splice(i, 1);
        this.explode(g.x, g.y, "grenade", 2.7);
        this._applyBlast(g.x, g.y, 2.7, 85, 22);
      }
    }
    // 박격포
    for (let i = this.mortarCalls.length - 1; i >= 0; i--) {
      const c = this.mortarCalls[i];
      c.t += dt;
      while (c.shotsLeft > 0 && c.t >= c.nextAt) {
        const k = MORTAR_SHELLS - c.shotsLeft;
        const off = c.offsets[k] || [0, 0];
        const jx = (Math.random() - 0.5) * 0.22, jy = (Math.random() - 0.5) * 0.22;
        const hx = c.x + off[0] + jx, hy = c.y + off[1] + jy;
        this.explode(hx, hy, "mortar", 2.8);
        this._applyBlast(hx, hy, 2.8, 95, 26);
        c.shotsLeft--;
        c.nextAt += c.gap;
      }
      if (c.shotsLeft === 0 && c.t >= c.nextAt + 0.15) this.mortarCalls.splice(i, 1);
    }

    this._updateJeep(dt);
    // 탑승자는 지프 이동 뒤 현재 위치에 정확히 동기화
    for (const u of this.units) {
      if (u.team === 0 && u.alive && u.inJeep) { u.x = this.jeep.x; u.y = this.jeep.y; u.moving = false; u.vx = 0; u.vy = 0; }
    }

    // 유닛
    let alive0 = 0, alive1 = 0;
    for (const u of this.units) {
      if (u.muzzleT > 0) u.muzzleT = Math.max(0, u.muzzleT - dt);
      if (u.hitT > 0) u.hitT = Math.max(0, u.hitT - dt);
      if (u.barT > 0) u.barT = Math.max(0, u.barT - dt);
      if (!u.alive) {
        u.deadAge += dt;
        u.alpha = corpseAlpha(u.deadAge);   // M4-C: 쓰러짐 0.5s → 유지 3.5s → 4s 페이드
        continue;
      }
      if (u.team === 0) alive0++; else alive1++;
      if (this.phase !== "play") { u.moving = false; continue; }
      if (u.team === 0) this._updateAlly(u, dt, pxPerM);
      else this._updateEnemy(u, dt, pxPerM);
      // M4-C 모션: 시선 보간·히스테리시스 · 반동/넉백 변위 · 엄폐 숙임 · 유닛 분리
      if (!u.inJeep) {
        const tgt = u._tgt && u._tgt.alive ? u._tgt : null;
        updateFacing(u, dt, !!tgt && u.kind !== "medic");
        updateExtras(this, u, dt);
        separate(this, u, dt);
      }
    }

    if (this.phase === "play") {
      this._updateObjectives(dt);
      this._updateAxisDirector(dt);
      if (this.phase === "play" && alive0 === 0) {
        this.phase = "defeat"; this.defeatReason = "wipe"; this.focusId = null;
      }
      if (this.phase === "play") this._processRespawns(dt);
    }

    // 탄착 충격파·물보라 파문
    for (let i = this.impactMarks.length - 1; i >= 0; i--) {
      const im = this.impactMarks[i];
      im.t += dt;
      if (im.t >= im.life) this.impactMarks.splice(i, 1);
    }

    // 파티클
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.ttl -= dt;
      if (p.ttl <= 0) { this.particles.splice(i, 1); continue; }
      p.x += p.vx * dt; p.y += p.vy * dt; p.z += (p.vz || 0) * dt;
      if (p.kind === "dirt" || p.kind === "blood" || p.kind === "water" || p.kind === "sand" || p.kind === "spark") {
        p.vz -= (p.kind === "spark" ? 4.0 : 6.5) * dt;
        if (p.z < 0) { p.z = 0; p.vx *= 0.25; p.vy *= 0.25; p.vz = 0; }
      } else if (p.kind === "smoke") {
        p.vx *= (1 - 1.1 * dt); p.vy *= (1 - 1.1 * dt);
      }
    }
    if (this.particles.length > 480) this.particles.splice(0, this.particles.length - 480);

    for (let i = this.lights.length - 1; i >= 0; i--) { this.lights[i].ttl -= dt; if (this.lights[i].ttl <= 0) this.lights.splice(i, 1); }
    for (let i = this.tracers.length - 1; i >= 0; i--) {
      const tr = this.tracers[i];
      tr.t += dt;
      if (tr.t >= tr.life) this.tracers.splice(i, 1);
    }
    for (let i = this.decals.length - 1; i >= 0; i--) { this.decals[i].ttl -= dt; if (this.decals[i].ttl <= 0) this.decals.splice(i, 1); }
  }

  // ---------------------------------------------------------------- 렌더러 전달용 마커
  getMarkers() {
    const m = [];
    for (const o of this.objectives) {
      const v = Math.abs(o.claim) / 100;
      const col = o.owner === 0 ? [0.60, 0.80, 0.38] : o.owner === 1 ? [0.88, 0.35, 0.26] : [0.78, 0.78, 0.72];
      m.push({
        kind: "objective", id: o.id, x: o.x, y: o.y, r: o.r, v, owner: o.owner, color: col,
        pulse: 0.5 + 0.5 * Math.sin(this.time * 3.2 + o.x * 0.3), flash: o.captureFlash, contested: o.alliesInside > 0 && o.enemiesInside > 0,
      });
    }
    if (this.moveMarker) {
      m.push({ kind: "move", x: this.moveMarker.x, y: this.moveMarker.y, ttl: this.moveMarker.ttl, life: this.moveMarker.life });
    }
    if (this.jeep.moving && this.jeep.dest) {
      m.push({ kind: "jeepDest", x: this.jeep.dest.x, y: this.jeep.dest.y });
    }
    for (const g of this.grenades) {
      const p = Math.min(1, g.t / 0.42);
      if (p < 1) {
        m.push({
          kind: "grenadeDot", x: g.fromX + (g.x - g.fromX) * p, y: g.fromY + (g.y - g.fromY) * p,
          z: Math.sin(p * Math.PI) * 1.5,
        });
      }
      m.push({ kind: "grenade", x: g.x, y: g.y, r: g.r, t: g.t, ttl: g.fuse - g.t, life: g.fuse });
    }
    for (const c of this.mortarCalls) {
      m.push({ kind: "mortarWarn", x: c.x, y: c.y, r: c.r, t: c.t, ttl: Math.max(0, c.warn - c.t), life: c.warn, active: c.t < c.warn });
    }
    for (const h of this.healMarks) {
      m.push({ kind: "heal", x: h.x, y: h.y, r: h.r, ttl: h.life - h.t, life: h.life });
    }
    // M4-A 탄착 충격파·물보라 파문
    for (const im of this.impactMarks) {
      m.push({
        kind: im.kind === "water" ? "splash" : "impact", x: im.x, y: im.y, t: im.t,
        ttl: im.life - im.t, life: im.life, r0: im.r0, r1: im.r1,
      });
    }
    // M4-A 거점 위 리스폰 대기열 카운트다운 링 + M4-B 텐트 스폰 큐
    for (const o of this.objectives) {
      let cnt = 0, ready = 0, minT = 99;
      for (const e of this.respawnQueue) {
        if (e.spawnObjId !== o.id || e.team !== o.owner) continue;
        cnt++;
        if (e.ready) { ready++; minT = 0; } else if (e.t < minT) minT = e.t;
      }
      if (cnt > 0) m.push({ kind: "respawn", x: o.x, y: o.y, r: o.r * 0.55, count: cnt, ready, ttl: minT, life: 14 });
    }
    for (const t of this.tents) {
      let cnt = 0, ready = 0, minT = 99;
      for (const e of this.respawnQueue) {
        if (e.tentId !== t.id || e.team !== t.team) continue;
        cnt++;
        if (e.ready) { ready++; minT = 0; } else if (e.t < minT) minT = e.t;
      }
      if (cnt > 0 && t.build >= 1) m.push({ kind: "respawn", x: t.x, y: t.y, r: 2.0, count: cnt, ready, ttl: minT, life: 14 });
    }
    // M4-B 조명탄 · 전수기 경고/그림자 · 폭탄
    for (const f of this.flares) {
      const zk = f.t < f.rise ? f.t / f.rise : 1;
      const k = f.t < f.rise ? f.t / f.rise : f.t > f.life - 1.5 ? Math.max(0, (f.life - f.t) / 1.5) : 1;
      m.push({ kind: "flare", x: f.x, y: f.y, z: 1 + 7 * zk, k, r: f.r });
    }
    for (const a of this.airstrikes) {
      if (a.t < a.warn) m.push({ kind: "airstrikeWarn", x: a.x, y: a.y, r: AIRSTRIKE.blastR + 1.4, t: a.t, ttl: a.warn - a.t, life: a.warn });
      const runT = a.t - a.warn;
      if (runT >= 0) m.push({ kind: "planeShadow", x: a.px, y: a.py, heading: Math.atan2(a.uy, a.ux), active: true });
    }
    for (const b of this.bombs) m.push({ kind: "bomb", x: b.x, y: b.y, z: 12 * Math.max(0, 1 - b.t / b.delay) });
    // M4-C 연막 덩어리 마커 (반투명 연기 구름)
    for (const s of this.smokes) {
      const k = s.t < 0.4 ? s.t / 0.4 : s.t > s.life - 1.2 ? Math.max(0, (s.life - s.t) / 1.2) : 1;
      m.push({ kind: "smoke", x: s.x, y: s.y, r: s.r, t: s.t, life: s.life, k });
    }
    return m;
  }

  counts() {
    let a = 0, e = 0, sq = 0, bn = 0;
    for (const u of this.units) {
      if (!u.alive) continue;
      if (u.team === 0) { a++; if (u.squad) sq++; else if (u.battalion) bn++; } else e++;
    }
    let rqA = 0, rqE = 0;
    for (const q of this.respawnQueue) { if (q.team === 0) rqA++; else rqE++; }
    return {
      alliesAlive: a, squadAlive: sq, battalionAlive: bn, squadMax: SQUAD_MAX, allyMax: ALLY_TOTAL, axisMax: AXIS_TOTAL,
      enemiesAlive: e,
      sandbags: this.sandbags.length, fortsBuilding: this.sandbags.filter((s) => s.build !== undefined && s.build < 1).length,
      tents: this.tents.length, tentsReady: this.tents.filter((t) => t.build >= 1).length, boarded: this.jeepBoarded().length,
      ownedAlly: this.objectives.filter((o) => o.owner === 0).length,
      ownedAxis: this.objectives.filter((o) => o.owner === 1).length,
      cp: Math.floor(this.cp), cpRate: this.cpRate(), money: Math.floor(this.playerMoney), axisFund: Math.floor(this.axisFund),
      score: this.score, kills: this.kills,
      phase: this.phase, endless: this.endless,
      frontline: this.director ? this.director.F : 0,
      smokes: this.smokes.length, chargeT: this.chargeT, surgeBuffT: this.surgeBuffT,
      respawnAlly: rqA, respawnAxis: rqE, respawnQueue: this.respawnQueue.length,
    };
  }
}
