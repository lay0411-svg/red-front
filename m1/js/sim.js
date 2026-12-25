// 붉은 전선 M2 — 플레이어블 분대 전술 시뮬레이션 (교차로 거점 방어 웨이브)
//
// · 모든 유저 입력은 명령 함수(cmd*)로만 들어온다:
//     cmdMoveSquad(x, y), cmdFocusTarget(enemyId), cmdThrowGrenade(x, y), cmdCallMortar(x, y), cmdMedicHeal()
//   나중에 Cloudflare Durable Objects + WebSocket 으로 바꿀 때 이 명령들을 그대로 네트워크에 싣고,
//   각 클라이언트가 같은 sim 을 같은 순서로 돌리는 구조를 목표로 한다 (applyCommand 참고).
// · 렌더링 의존성 없음 — Node 에서 그대로 import 해 헤드리스 시뮬레이션도 가능.

export const SIN50 = Math.sin(50 * Math.PI / 180);
export const WORLD_W = 780 / 44;                     // 17.727 m
export const WORLD_H = 1688 / (44 * SIN50);          // 50.082 m

// 중앙 교차로 거점 (배경 780×1688 기준 도로 교차점 부근)
export const OBJECTIVE = { x: 0.5, y: 5.8, r: 3.1, name: "중앙 교차로" };

// 윌리스 지프(험비 아님) — M2.5: 코볼 도로 가장자리(교차로 좌측 도로변)로 이동.
// 지면 아래 중앙 앵커, 도로 축 우상향 10° 회전 + x-scale 0.95 (renderer._drawProp).
export const JEEP = { key: "jeep", x: -3.55, y: 4.45, angleDeg: 10, xScale: 0.95, flipY: false, tint: [1.0, 1.0, 1.0] };
export const PROPS = [JEEP];

// 규칙 상수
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
export const MAX_WAVE = 3;            // 웨이브 3 클리어 = 승리

// 아군 5명: 소총수 ×2 · 의무병(흰 완장) · 기관총수 · 무전병
export const ALLY_SPAWNS = [
  { role: "allied_rifle", kind: "rifle", x: -3.10, y: -0.62 },
  { role: "allied_medic", kind: "medic", x: -1.70, y: -0.92 },
  { role: "allied_rifle", kind: "rifle", x: -0.30, y: -0.62 },
  { role: "allied_mg", kind: "mg", x: 1.05, y: -0.52 },
  { role: "allied_radio", kind: "radio", x: 2.25, y: -0.38 },
];
// 분대 이동 명령 시 대형 오프셋(월드 m) — 의무병은 뒤쪽, MG·무전병은 앞쪽 어깨
export const ALLY_SLOTS = [
  [-1.15, -0.25], [0.0, -0.90], [1.15, -0.25], [0.62, 0.42], [-0.62, 0.42],
];

const FRONT_SPAWNS = [[0.95, 10.85], [2.15, 10.05], [3.40, 9.25], [4.55, 8.55], [-0.4, 10.6], [-1.6, 10.15]];
const LEFT_SPAWNS = [[-7.9, 8.1], [-8.1, 6.2], [-7.6, 4.4]];
const RIGHT_SPAWNS = [[7.9, 8.2], [8.1, 6.4], [7.6, 4.6]];

const COVER_FRONT = [[1.0, 8.4], [2.3, 7.8], [3.4, 8.6], [-1.2, 8.2], [-2.6, 7.4], [4.6, 7.0], [0.0, 9.4], [-3.9, 8.8], [5.4, 8.4]];
const COVER_LEFT = [[-4.6, 6.2], [-3.6, 4.4], [-5.4, 3.8], [-2.6, 2.8], [-6.3, 5.2], [-4.3, 1.6]];
const COVER_RIGHT = [[5.0, 6.0], [4.0, 4.2], [5.8, 3.4], [3.2, 2.8], [6.4, 5.2], [4.8, 1.6]];
const COVER_PUSH = [[1.6, 6.2], [-1.0, 6.0], [2.6, 5.4], [-2.0, 5.0], [0.6, 4.6], [3.0, 6.8], [-2.8, 6.6]];

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const hypot = Math.hypot;

export class Sim {
  constructor() {
    this.reset();
  }

  reset() {
    this.time = 0;
    this.phase = "play";           // 'play' | 'victory' | 'defeat'
    this.wave = 0;
    this.waveBreak = 0;
    this.waveClearPending = false;
    this.victoryShown = false;
    this.score = 0;
    this.kills = 0;
    this.objective = { x: OBJECTIVE.x, y: OBJECTIVE.y, r: OBJECTIVE.r, control: 50, armed: true, alliesInside: 0, enemiesInside: 0 };
    this.cooldown = { grenade: 0, mortar: 0, medic: 0 };
    this.grenades = [];
    this.mortarCalls = [];
    this.healMarks = [];
    this.moveMarker = null;
    this.focusId = null;
    this.trauma = 0;
    this.units = [];
    this.particles = [];
    this.decals = [];
    this.lights = [];
    this.tracers = [];
    this.events = [];
    this.nextId = 1;
    this.stats = {
      shots: 0, hits: 0, kills: 0, explosions: 0, waves: 0, wavesCleared: 0,
      heals: 0, grenades: 0, mortars: 0, captures: 0,
      commands: { move: 0, focus: 0, grenade: 0, mortar: 0, medic: 0 },
    };
    this._spawnAllies();
    this._nextWave();
  }

  // ---------------------------------------------------------------- 상태 getter
  get combat() { return this.phase === "play" && this.units.some((u) => u.team === 1 && u.alive); }
  hasRadio() { return this.units.some((u) => u.team === 0 && u.kind === "radio" && u.alive); }
  hasMedic() { return this.units.some((u) => u.team === 0 && u.kind === "medic" && u.alive); }
  mortarCdMax() { return this.hasRadio() ? MORTAR_CD_RADIO : MORTAR_CD; }

  // ---------------------------------------------------------------- 유닛 생성
  _mkUnit(o) {
    return Object.assign({
      id: this.nextId++, team: 0, role: "allied_rifle", kind: "rifle", slot: 0,
      x: 0, y: 0, homeX: 0, homeY: 0, orderX: 0, orderY: 0,
      vx: 0, vy: 0, alive: true, hp: 100, maxHp: 100,
      facing: 0, aimAngle: 0,
      fireTimer: 0.35 + Math.random() * 0.9, burstLeft: 0, burstGap: 0,
      muzzleT: 0, hitT: 0, deadAge: 0, moving: false, walkPhase: Math.random() * 3,
      state: "hold", goalX: 0, goalY: 0, coverTimer: 0, pauseT: 0, dashTimer: 0.6, side: "front",
      healTimer: 1.2 + Math.random() * 1.0,
      barT: 0, selected: false,
      tint: [1, 1, 1], scale: 1.0, alpha: 1,
    }, o);
  }

  _spawnAllies() {
    ALLY_SPAWNS.forEach((s, i) => {
      this.units.push(this._mkUnit({
        team: 0, role: s.role, kind: s.kind, slot: i,
        x: s.x, y: s.y, homeX: s.x, homeY: s.y, orderX: s.x, orderY: s.y,
        hp: 100, maxHp: 100, facing: Math.PI, aimAngle: Math.PI,
        tint: [1.0, 0.995, 0.96], state: "hold",
      }));
    });
  }

  _waveCount(w) {
    if (w === 1) return 4;
    if (w === 2) return 6;
    if (w === 3) return 8;
    return Math.min(14, 6 + 2 * (w - 1));
  }

  _wavePlan(n) {
    if (n === 4) return ["front", "front", "left", "right"];
    const frontN = Math.ceil(n / 2);
    const rest = n - frontN;
    const leftN = Math.floor(rest / 2);
    const plan = [];
    for (let i = 0; i < frontN; i++) plan.push("front");
    for (let i = 0; i < rest; i++) plan.push(i % 2 === 0 ? "left" : "right");
    return plan;
  }

  _nextWave() {
    this.wave++;
    const w = this.wave;
    const n = this._waveCount(w);
    const plan = this._wavePlan(n);
    let mgLeft = w >= 3 ? 2 : w >= 2 ? 1 : 0;
    const picks = { front: 0, left: 0, right: 0 };
    const spawns = { front: FRONT_SPAWNS, left: LEFT_SPAWNS, right: RIGHT_SPAWNS };
    const covers = { front: COVER_FRONT, left: COVER_LEFT, right: COVER_RIGHT };
    const taken = [];
    for (let i = 0; i < plan.length; i++) {
      const side = plan[i];
      const spArr = spawns[side];
      const sp = spArr[picks[side] % spArr.length];
      picks[side]++;
      const sx = sp[0] + (Math.random() - 0.5) * 0.5;
      const sy = sp[1] + (Math.random() - 0.5) * 0.4;
      let kind = "rifle";
      if (side === "front" && mgLeft > 0) { kind = "mg"; mgLeft--; }
      const hp = kind === "mg" ? 112 + 8 * (w - 1) : 76 + 6 * (w - 1);
      // 엄폐 목표: 같은 측면 후보 중 아직 겹치지 않는 곳
      const cands = covers[side];
      let goal = cands[0];
      for (let k = 0; k < 10; k++) {
        const c = cands[Math.floor(Math.random() * cands.length)];
        if (!taken.some((t) => hypot(t[0] - c[0], t[1] - c[1]) < 0.95)) { goal = c; break; }
      }
      taken.push(goal);
      this.units.push(this._mkUnit({
        team: 1, role: "enemy_rifle", kind, side,
        x: clamp(sx, -WORLD_W / 2 + 0.5, WORLD_W / 2 - 0.5), y: clamp(sy, 0, WORLD_H / 2 - 1.2),
        homeX: sx, homeY: sy, orderX: sx, orderY: sy,
        hp, maxHp: hp, facing: 0, aimAngle: 0,
        tint: [0.93, 0.97, 1.0], state: "advance", goalX: goal[0], goalY: goal[1],
        dashTimer: 0.45 + Math.random() * 0.9, coverTimer: 0,
      }));
    }
    this.stats.waves++;
    this.waveBreak = 0;
  }

  // ---------------------------------------------------------------- 명령 함수 (유저 입력 → 여기만)
  cmdMoveSquad(x, y) {
    if (this.phase !== "play") return { ok: false, reason: "phase" };
    if (!Number.isFinite(x) || !Number.isFinite(y)) return { ok: false, reason: "bad_args" };
    const tx = clamp(x, -WORLD_W / 2 + 1.3, WORLD_W / 2 - 1.3);
    const ty = clamp(y, -WORLD_H / 2 + 2.5, WORLD_H / 2 - 4.5);
    const allies = this.units.filter((u) => u.team === 0 && u.alive);
    if (!allies.length) return { ok: false, reason: "no_allies" };
    for (const u of allies) {
      const s = ALLY_SLOTS[u.slot] || ALLY_SLOTS[0];
      u.orderX = clamp(tx + s[0], -WORLD_W / 2 + 0.6, WORLD_W / 2 - 0.6);
      u.orderY = clamp(ty + s[1], -WORLD_H / 2 + 1.2, WORLD_H / 2 - 1.2);
      u.state = "move";
      u.moving = true;
      u.barT = Math.max(u.barT, 1.4);
    }
    this.moveMarker = { x: tx, y: ty, ttl: 1.8, life: 1.8 };
    this.stats.commands.move++;
    return { ok: true, x: tx, y: ty };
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
    const allies = this.units.filter((u) => u.team === 0 && u.alive);
    if (!allies.length) return { ok: false, reason: "no_allies" };
    const tx = clamp(x, -WORLD_W / 2 + 0.5, WORLD_W / 2 - 0.5);
    const ty = clamp(y, -WORLD_H / 2 + 0.5, WORLD_H / 2 - 0.5);
    let thrower = allies[0], bd = 1e9;
    for (const a of allies) { const d = hypot(a.x - tx, a.y - ty); if (d < bd) { bd = d; thrower = a; } }
    this.cooldown.grenade = GRENADE_CD;
    this.stats.grenades++;
    this.stats.commands.grenade++;
    this.grenades.push({ x: tx, y: ty, t: 0, fuse: GRENADE_FUSE, fromX: thrower.x, fromY: thrower.y, r: 2.7 });
    // 던지는 모션 대용 먼지 한 점
    this.particles.push(this.mkParticle({
      kind: "smoke", x: thrower.x, y: thrower.y, z: 1.0, vx: 0, vy: 0, vz: 0.3,
      s0: 0.12, s1: 0.5, color: [0.60, 0.60, 0.55], a0: 0.26, life: 0.42,
    }));
    return { ok: true, x: tx, y: ty, cooldown: GRENADE_CD };
  }

  cmdCallMortar(x, y) {
    if (this.phase !== "play") return { ok: false, reason: "phase" };
    if (!Number.isFinite(x) || !Number.isFinite(y)) return { ok: false, reason: "bad_args" };
    if (this.cooldown.mortar > 0) return { ok: false, reason: "cooldown", remain: this.cooldown.mortar };
    const radio = this.hasRadio();
    const cd = radio ? MORTAR_CD_RADIO : MORTAR_CD;
    const tx = clamp(x, -WORLD_W / 2 + 0.8, WORLD_W / 2 - 0.8);
    const ty = clamp(y, -WORLD_H / 2 + 0.8, WORLD_H / 2 - 0.8);
    this.cooldown.mortar = cd;
    this.stats.mortars++;
    this.stats.commands.mortar++;
    this.mortarCalls.push({
      x: tx, y: ty, t: 0, warn: MORTAR_WARN, shotsLeft: MORTAR_SHELLS,
      nextAt: MORTAR_WARN, gap: MORTAR_SHELL_GAP, r: 2.7, radio,
      offsets: [[0, 0], [0.8, -0.5], [-0.7, 0.55]],
    });
    return { ok: true, x: tx, y: ty, cooldown: cd, radio };
  }

  cmdMedicHeal() {
    if (this.phase !== "play") return { ok: false, reason: "phase" };
    const medic = this.units.find((u) => u.team === 0 && u.kind === "medic" && u.alive);
    if (!medic) return { ok: false, reason: "no_medic" };
    if (this.cooldown.medic > 0) return { ok: false, reason: "cooldown", remain: this.cooldown.medic };
    const targets = this.units.filter((u) => u.team === 0 && u.alive && u !== medic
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

  // 네트워크 명령 디스패처 (Durable Objects + WebSocket 교체 대비)
  applyCommand(cmd) {
    if (!cmd || typeof cmd !== "object") return { ok: false, reason: "bad_cmd" };
    switch (cmd.type) {
      case "move": return this.cmdMoveSquad(cmd.x, cmd.y);
      case "focus": return this.cmdFocusTarget(cmd.id);
      case "grenade": return this.cmdThrowGrenade(cmd.x, cmd.y);
      case "mortar": return this.cmdCallMortar(cmd.x, cmd.y);
      case "medic": return this.cmdMedicHeal();
      default: return { ok: false, reason: "unknown_cmd" };
    }
  }

  continuePlay() {
    if (this.phase !== "victory") return { ok: false, reason: "phase" };
    this.phase = "play";
    this.waveClearPending = false;
    this.waveBreak = 0;
    this._nextWave();
    return { ok: true, wave: this.wave };
  }

  // ---------------------------------------------------------------- 탭 판정 도우미
  pickEnemyAt(x, y, radius = 1.3) {
    let best = null, bd = radius;
    for (const u of this.units) {
      if (u.team !== 1 || !u.alive) continue;
      // 발밑 좌표 기준 + 몸통 높이(화면상 위) 보정: 몬드 y 를 약간 위로 당겨 판정
      const d = Math.min(hypot(u.x - x, u.y - y), hypot(u.x - x, (u.y - 0.55) - y) + 0.05);
      if (d < bd) { bd = d; best = u; }
    }
    return best;
  }

  _allyCentroid() {
    let sx = 0, sy = 0, n = 0;
    for (const u of this.units) { if (u.team === 0 && u.alive) { sx += u.x; sy += u.y; n++; } }
    return n ? { x: sx / n, y: sy / n } : { x: 0, y: 0 };
  }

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
    for (const u of this.units) {
      if (u.team !== 1 || !u.alive) continue;
      let cnt = 0;
      for (const e of this.units) {
        if (e.team === 1 && e.alive && hypot(e.x - u.x, e.y - u.y) <= 2.6) cnt++;
      }
      const score = cnt * 10 - hypot(u.x - c.x, u.y - c.y) * 0.4;
      if (score > bestScore) { bestScore = score; best = u; }
    }
    return best ? { x: best.x, y: best.y } : null;
  }

  // ---------------------------------------------------------------- 파티클 / 광원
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

  // 엄폐 판정: 아군 = 모래주머니 라인 뒤 · 지프 뒤 / 적군 = 엄폐 상태
  _inCover(u) {
    if (u.team === 0) {
      const sandbag = u.y <= 0.9 && u.y >= -2.2 && Math.abs(u.x) <= 4.9;
      const jeep = Math.abs(u.x - JEEP.x) <= 1.85 && u.y <= JEEP.y - 2.7 && u.y >= JEEP.y - 5.6;   // 지프 뒤(북쪽) 엄폐 띠 — JEEP 좌표 연동 이동
      return sandbag || jeep;
    }
    return u.state === "cover";
  }

  fire(u, tgt, pxPerM) {
    const a = u.aimAngle + (Math.random() - 0.5) * 0.07;
    const mx = u.x + Math.sin(a) * 0.95, my = u.y - Math.cos(a) * 0.95;
    u.muzzleT = 0.09;
    this.stats.shots++;

    // 총구 화염 점광원 (반경 2.5m, 60ms)
    this.addLight({ x: mx, y: my, z: 0.95, radius: 2.5, color: [1.0, 0.78, 0.42], intensity: 0.62, life: 0.06, wet: 1, key: "muzzle" });
    // 총구 연기
    this.particles.push(this.mkParticle({
      kind: "smoke", x: mx, y: my, z: 0.95,
      vx: Math.sin(a) * 0.35, vy: -Math.cos(a) * 0.35, vz: 0.35,
      s0: 0.16, s1: 0.7, color: [0.60, 0.60, 0.57], a0: 0.30, life: 0.55 + Math.random() * 0.5,
    }));

    // 조준점(분산)
    const sa = Math.random() * Math.PI * 2, sr = Math.random() * 0.45;
    const tx = tgt.x + Math.cos(sa) * sr, ty = tgt.y + Math.sin(sa) * sr * 0.7;
    const dist = hypot(tx - mx, ty - my);

    // 예광탄
    const pTracer = u.kind === "mg" ? 0.8 : 0.6;
    if (Math.random() < pTracer) {
      this.tracers.push({
        x0: mx, y0: my, x1: tx, y1: ty, t: 0,
        life: Math.max(0.08, (dist * (pxPerM || 36)) / 900 + 0.05), alpha: 1,
      });
    }

    // 명중 판정: 거리 · 엄폐 · 이동 · 사격자 이동 페널티
    const ally = u.team === 0;
    const base = ally
      ? (u.kind === "mg" ? 0.17 : u.kind === "radio" ? 0.27 : 0.30)
      : (u.kind === "mg" ? 0.13 : 0.21);
    const df = clamp(1.15 - dist * 0.035, 0.5, 1.0);
    const cf = this._inCover(tgt) ? (ally ? 0.60 : 0.80) : 1.0;
    const mf = (tgt.moving ? 0.8 : 1.0) * (u.moving ? 0.78 : 1.0);
    const hitP = clamp(base * df * cf * mf, 0.03, 0.9);

    if (Math.random() < hitP && tgt.alive) {
      const dmg = ally
        ? (u.kind === "mg" ? 14 + Math.random() * 10 : u.kind === "radio" ? 17 + Math.random() * 11 : 20 + Math.random() * 14)
        : (u.kind === "mg" ? 8 + Math.random() * 8 : 11 + Math.random() * 9);
      tgt.hp -= dmg;
      tgt.hitT = 0.1;
      tgt.barT = Math.max(tgt.barT, 1.6);
      this.stats.hits++;
      for (let i = 0; i < 3; i++) {
        this.particles.push(this.mkParticle({
          kind: "blood", x: tgt.x, y: tgt.y, z: 0.9,
          vx: (Math.random() - 0.5) * 0.9, vy: (Math.random() - 0.5) * 0.6, vz: 0.6 + Math.random() * 0.8,
          s0: 0.06, s1: 0.05, color: [0.32, 0.09, 0.08], a0: 0.85, life: 0.28,
        }));
      }
      if (tgt.hp <= 0) this._kill(tgt);
    } else {
      // 착탄 흙파편 + 먼지 (+ 엄폐물 근처면 작은 스파크)
      const n = 3 + Math.floor(Math.random() * 3);
      for (let i = 0; i < n; i++) {
        this.particles.push(this.mkParticle({
          kind: "dirt", x: tx, y: ty, z: 0.02,
          vx: (Math.random() - 0.5) * 1.2, vy: (Math.random() - 0.5) * 0.8 - 0.2, vz: 0.7 + Math.random() * 1.1,
          s0: 0.07, s1: 0.05, color: [0.34, 0.29, 0.22], a0: 0.95, life: 0.3 + Math.random() * 0.25,
        }));
      }
      this.particles.push(this.mkParticle({
        kind: "smoke", x: tx, y: ty, z: 0.1, vx: 0, vy: 0, vz: 0.25,
        s0: 0.15, s1: 0.45, color: [0.42, 0.39, 0.33], a0: 0.30, life: 0.5,
      }));
    }

    if (ally) this.trauma = Math.min(1, this.trauma + (u.kind === "mg" ? 0.018 : 0.04));
  }

  _kill(u) {
    if (!u.alive) return;
    u.alive = false; u.hp = 0; u.deadAge = 0; u.moving = false; u.alpha = 1; u.vx = 0; u.vy = 0; u.barT = 0;
    if (u.selected) u.selected = false;
    if (this.focusId === u.id) this.focusId = null;
    if (u.team === 1) { this.kills++; this.stats.kills++; this.score += 100; }
  }

  explode(x, y, source = "mortar") {
    this.stats.explosions++;
    const big = source === "mortar" ? 1.15 : 1.0;
    // 폭발 섬광 점광원 (반경 6m)
    this.addLight({ x, y, z: 0.5, radius: 6.0 * big, color: [1.0, 0.60, 0.28], intensity: 0.92, life: 0.42, wet: 1, key: "explosion" });
    this.trauma = Math.min(1, this.trauma + 0.6);
    this.decals.push({ x, y, r: 1.5 * big, color: [0.045, 0.04, 0.035], alpha: 0.55, ttl: 18, life: 18 });
    if (this.decals.length > 24) this.decals.shift();

    // 연기 16
    for (let i = 0; i < 16; i++) {
      const g = 0.20 + Math.random() * 0.14;
      this.particles.push(this.mkParticle({
        kind: "smoke", x: x + (Math.random() - 0.5) * 2.0, y: y + (Math.random() - 0.5) * 1.4, z: 0.15 + Math.random() * 0.9,
        vx: (Math.random() - 0.5) * 1.6, vy: (Math.random() - 0.5) * 1.0 - 0.25, vz: 0.8 + Math.random() * 1.3,
        s0: 0.32, s1: 1.5 + Math.random() * 1.3, color: [g, g * 0.98, g * 0.94], a0: 0.52, life: 1.5 + Math.random() * 1.5,
      }));
    }
    // 흙파편 26
    for (let i = 0; i < 26; i++) {
      const c = 0.26 + Math.random() * 0.16;
      this.particles.push(this.mkParticle({
        kind: "dirt", x: x + (Math.random() - 0.5) * 0.8, y: y + (Math.random() - 0.5) * 0.6, z: 0.05,
        vx: (Math.random() - 0.5) * 4.4, vy: (Math.random() - 0.5) * 2.8, vz: 1.6 + Math.random() * 2.8,
        s0: 0.085, s1: 0.07, color: [c, c * 0.85, c * 0.66], a0: 1.0, life: 0.7 + Math.random() * 0.6,
      }));
    }
    // 불티 (작은 점광원)
    for (let i = 0; i < 8; i++) {
      this.addLight({
        x: x + (Math.random() - 0.5) * 1.3, y: y + (Math.random() - 0.5) * 0.9, z: 0.3 + Math.random() * 1.0,
        radius: 0.34, color: [1.0, 0.72, 0.38], intensity: 0.5, life: 0.22 + Math.random() * 0.2, wet: 0,
      });
    }
  }

  _applyBlast(x, y, r, enemyDmg, allyDmg) {
    for (const u of this.units) {
      if (!u.alive) continue;
      const d = hypot(u.x - x, u.y - y);
      if (d > r) continue;
      const f = 1 - 0.6 * (d / r);
      let dmg;
      if (u.team === 1) dmg = enemyDmg * f;
      else if (allyDmg > 0) dmg = allyDmg * f * (this._inCover(u) ? 0.5 : 1);
      else continue;
      u.hp -= dmg;
      u.hitT = 0.14;
      u.barT = Math.max(u.barT, 1.8);
      if (u.hp <= 0) this._kill(u);
    }
  }

  // ---------------------------------------------------------------- 타겟 선택
  pickTarget(u) {
    if (u.team === 0) {
      if (this.focusId) {
        const f = this.units.find((e) => e.id === this.focusId);
        if (f && f.alive) return f;
      }
      let best = null, bd = 1e9;
      for (const e of this.units) {
        if (e.team === 0 || !e.alive) continue;
        let d = hypot(e.x - u.x, e.y - u.y);
        if (hypot(e.x - OBJECTIVE.x, e.y - OBJECTIVE.y) < OBJECTIVE.r) d *= 0.85; // 거점 안의 적 우선
        if (d < bd) { bd = d; best = e; }
      }
      return best;
    }
    let best = null, bd = 1e9;
    for (const a of this.units) {
      if (a.team !== 0 || !a.alive) continue;
      let d = hypot(a.x - u.x, a.y - u.y);
      if (a.kind === "medic") d -= 0.6;
      if (d < bd) { bd = d; best = a; }
    }
    return best;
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
    // 1) 이동 명령: 부드럽게 가속/감속하며 대형 자리로 이동 (이동 중에도 사격)
    if (u.state === "move") {
      const dx = u.orderX - u.x, dy = u.orderY - u.y;
      const d = hypot(dx, dy);
      const sp = u.kind === "mg" ? 2.05 : u.kind === "medic" ? 2.5 : 2.45;
      if (d <= 0.06) {
        u.x = u.orderX; u.y = u.orderY; u.vx = 0; u.vy = 0; u.moving = false; u.state = "hold";
      } else {
        const k = Math.min(1, dt * 7);
        const ease = Math.min(1, d / 0.45 + 0.2);
        u.vx += ((dx / d) * sp * ease - u.vx) * k;
        u.vy += ((dy / d) * sp * ease - u.vy) * k;
        u.x += u.vx * dt; u.y += u.vy * dt;
        u.walkPhase += dt * 3.1;
        u.moving = true;
        if (hypot(u.orderX - u.x, u.orderY - u.y) <= 0.07) {
          u.x = u.orderX; u.y = u.orderY; u.vx = 0; u.vy = 0; u.moving = false; u.state = "hold";
        }
      }
    } else {
      u.moving = false;
      u.vx *= 0.75; u.vy *= 0.75;
    }
    u.x = clamp(u.x, -WORLD_W / 2 + 0.5, WORLD_W / 2 - 0.5);
    u.y = clamp(u.y, -WORLD_H / 2 + 1.2, WORLD_H / 2 - 1.2);

    // 2) 조준 대상
    const tgt = this.pickTarget(u);
    if (tgt) {
      u.aimAngle = Math.atan2(tgt.x - u.x, -(tgt.y - u.y));
      u.facing = u.aimAngle;
    }

    // 3) 의무병: 사격 없음 — 주변(6m) 아군 자동 회복 + 흰 먼지 표시
    if (u.kind === "medic") {
      u.healTimer -= dt;
      if (u.healTimer <= 0) {
        u.healTimer = 3.0 + Math.random() * 1.2;
        let worst = null;
        for (const a of this.units) {
          if (a.team !== 0 || !a.alive) continue;
          if (hypot(a.x - u.x, a.y - u.y) > 6.0) continue;
          if (a.hp < a.maxHp - 6 && (!worst || a.hp / a.maxHp < worst.hp / worst.maxHp)) worst = a;
        }
        if (worst) {
          worst.hp = Math.min(worst.maxHp, worst.hp + 7);
          worst.barT = Math.max(worst.barT, 1.4);
          this.stats.heals++;
          this.healMarks.push({ x: worst.x, y: worst.y, t: 0, life: 0.45, r: 0.75 });
          for (let i = 0; i < 3; i++) {
            this.particles.push(this.mkParticle({
              kind: "dirt", x: worst.x + (Math.random() - 0.5) * 0.3, y: worst.y, z: 1.2,
              vx: (Math.random() - 0.5) * 0.3, vy: 0, vz: 0.4 + Math.random() * 0.4,
              s0: 0.06, s1: 0.04, color: [0.78, 0.82, 0.74], a0: 0.7, life: 0.5,
            }));
          }
        }
      }
      return;
    }

    // 4) 사격
    this._updateShooting(u, tgt, dt, pxPerM);
  }

  _pickNextGoal(u) {
    const occupied = (x, y) => this.units.some((e) => e !== u && e.team === 1 && e.alive && hypot(e.goalX - x, e.goalY - y) < 0.95);
    const sideCovers = u.side === "left" ? COVER_LEFT : u.side === "right" ? COVER_RIGHT : COVER_FRONT;
    if (Math.random() < 0.62) {
      const cands = [...COVER_PUSH, ...sideCovers].filter((c) => !occupied(c[0], c[1]))
        .map((c) => ({ c, k: hypot(c[0] - OBJECTIVE.x, c[1] - OBJECTIVE.y) + Math.random() * 1.8 }))
        .sort((a, b) => a.k - b.k);
      if (cands.length) { u.goalX = cands[0].c[0]; u.goalY = cands[0].c[1]; return; }
    }
    const cands = sideCovers.filter((c) => !occupied(c[0], c[1]) && hypot(c[0] - u.x, c[1] - u.y) > 1.2);
    if (cands.length) {
      const c = cands[Math.floor(Math.random() * cands.length)];
      u.goalX = c[0]; u.goalY = c[1];
      return;
    }
    u.goalX = clamp(OBJECTIVE.x + (Math.random() - 0.5) * 3.2, -WORLD_W / 2 + 0.8, WORLD_W / 2 - 0.8);
    u.goalY = clamp(OBJECTIVE.y + (Math.random() - 0.5) * 3.2, 1.5, WORLD_H / 2 - 2);
  }

  _updateEnemy(u, dt, pxPerM) {
    const tgt = this.pickTarget(u);
    if (tgt) {
      u.aimAngle = Math.atan2(tgt.x - u.x, -(tgt.y - u.y));
      u.facing = u.aimAngle;
    }

    if (u.state === "advance") {
      if (u.pauseT > 0) {
        u.pauseT -= dt; u.moving = false; u.vx = 0; u.vy = 0;
      } else {
        const dx = u.goalX - u.x, dy = u.goalY - u.y;
        const d = hypot(dx, dy);
        const sp = u.kind === "mg" ? 1.5 : 1.85;
        if (d <= 0.16) {
          u.state = "cover"; u.coverTimer = 2.4 + Math.random() * 2.6; u.moving = false; u.vx = 0; u.vy = 0;
        } else {
          const k = Math.min(1, dt * 6);
          u.vx += ((dx / d) * sp - u.vx) * k;
          u.vy += ((dy / d) * sp - u.vy) * k;
          u.x += u.vx * dt; u.y += u.vy * dt;
          u.moving = true; u.walkPhase += dt * 3.0;
          u.dashTimer -= dt;
          if (u.dashTimer <= 0) {
            // 엄폐 이동: 짧게 뛰다가 멈춰서 사격
            u.dashTimer = 1.35 + Math.random() * 1.25;
            if (tgt) u.pauseT = 0.42 + Math.random() * 0.35;
          }
        }
      }
    } else { // cover
      u.moving = false; u.vx = 0; u.vy = 0;
      u.coverTimer -= dt;
      if (u.coverTimer <= 0) {
        this._pickNextGoal(u);
        u.state = "advance"; u.dashTimer = 0.35 + Math.random() * 0.6; u.pauseT = 0;
      }
    }

    // 사격: 엄폐 중이거나, 이동 중 멈춰 선 짧은 틈에만
    const canFire = u.state === "cover" || u.pauseT > 0;
    if (canFire) this._updateShooting(u, tgt, dt, pxPerM);

    u.x = clamp(u.x, -WORLD_W / 2 + 0.45, WORLD_W / 2 - 0.45);
    u.y = clamp(u.y, -WORLD_H / 2 + 1.0, WORLD_H / 2 - 1.0);
  }

  _updateObjective(dt) {
    const o = this.objective;
    let a = 0, e = 0;
    for (const u of this.units) {
      if (!u.alive) continue;
      if (hypot(u.x - o.x, u.y - o.y) <= o.r) { if (u.team === 0) a++; else e++; }
    }
    o.alliesInside = a; o.enemiesInside = e;
    if (a > e) o.control += dt * (5.5 + 2.5 * (a - e));
    else if (e > a) o.control -= dt * (7.5 + 3.0 * (e - a));
    else {
      const d = 50 - o.control;
      if (Math.abs(d) > 0.01) o.control += Math.sign(d) * Math.min(Math.abs(d), dt * 3.0);
    }
    o.control = clamp(o.control, 0, 100);
    if (o.control >= 100 && o.armed) { o.armed = false; this.score += 300; this.stats.captures++; }
    if (o.control <= 68) o.armed = true;
  }

  _waveClearReward() {
    for (const u of this.units) {
      if (u.team === 0 && u.alive && u.hp < u.maxHp) {
        u.hp = Math.min(u.maxHp, u.hp + 10);
        u.barT = Math.max(u.barT, 1.6);
      }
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
    }
    if (this.moveMarker) { this.moveMarker.ttl -= dt; if (this.moveMarker.ttl <= 0) this.moveMarker = null; }
    for (let i = this.healMarks.length - 1; i >= 0; i--) {
      const h = this.healMarks[i]; h.t += dt; if (h.t >= h.life) this.healMarks.splice(i, 1);
    }

    // 예약 이벤트 (호환용)
    for (let i = this.events.length - 1; i >= 0; i--) {
      if (this.time >= this.events[i].t) { const ev = this.events[i]; this.events.splice(i, 1); ev.fn(); }
    }

    // 수류탄: 1.0초 지연 후 폭발
    for (let i = this.grenades.length - 1; i >= 0; i--) {
      const g = this.grenades[i];
      g.t += dt;
      if (g.t >= g.fuse) {
        this.grenades.splice(i, 1);
        this.explode(g.x, g.y, "grenade");
        this._applyBlast(g.x, g.y, 2.7, 85, 22);
      }
    }

    // 박격포: 1.6초 예고 후 3연발
    for (let i = this.mortarCalls.length - 1; i >= 0; i--) {
      const c = this.mortarCalls[i];
      c.t += dt;
      while (c.shotsLeft > 0 && c.t >= c.nextAt) {
        const k = MORTAR_SHELLS - c.shotsLeft;
        const off = c.offsets[k] || [0, 0];
        const jx = (Math.random() - 0.5) * 0.22, jy = (Math.random() - 0.5) * 0.22;
        const hx = c.x + off[0] + jx, hy = c.y + off[1] + jy;
        this.explode(hx, hy, "mortar");
        this._applyBlast(hx, hy, 2.8, 95, 26);
        c.shotsLeft--;
        c.nextAt += c.gap;
      }
      if (c.shotsLeft === 0 && c.t >= c.nextAt + 0.15) this.mortarCalls.splice(i, 1);
    }

    // 유닛
    let alive0 = 0, alive1 = 0;
    for (const u of this.units) {
      if (u.muzzleT > 0) u.muzzleT = Math.max(0, u.muzzleT - dt);
      if (u.hitT > 0) u.hitT = Math.max(0, u.hitT - dt);
      if (u.barT > 0) u.barT = Math.max(0, u.barT - dt);
      if (!u.alive) {
        u.deadAge += dt;
        u.alpha = u.deadAge > 14 ? Math.max(0, 1 - (u.deadAge - 14) / 4) : 1;
        continue;
      }
      if (u.team === 0) alive0++; else alive1++;
      if (this.phase !== "play") { u.moving = false; continue; }
      if (u.team === 0) this._updateAlly(u, dt, pxPerM);
      else this._updateEnemy(u, dt, pxPerM);
    }

    // 웨이브 / 승패
    if (this.phase === "play") {
      this._updateObjective(dt);
      if (alive0 === 0) {
        this.phase = "defeat";
        this.focusId = null;
      } else if (alive1 === 0) {
        if (!this.waveClearPending) {
          this.waveClearPending = true;
          this.waveBreak = 2.6;
          this.stats.wavesCleared = this.wave;
          this.score += 150 * this.wave;
          this._waveClearReward();
          if (this.wave >= MAX_WAVE && !this.victoryShown) {
            this.phase = "victory";
            this.victoryShown = true;
          }
        } else {
          this.waveBreak -= dt;
          if (this.waveBreak <= 0) {
            this.waveClearPending = false;
            this.waveBreak = 0;
            this._nextWave();
          }
        }
      }
    }

    // 파티클
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.ttl -= dt;
      if (p.ttl <= 0) { this.particles.splice(i, 1); continue; }
      p.x += p.vx * dt; p.y += p.vy * dt; p.z += (p.vz || 0) * dt;
      if (p.kind === "dirt" || p.kind === "blood") {
        p.vz -= 6.5 * dt;
        if (p.z < 0) { p.z = 0; p.vx *= 0.25; p.vy *= 0.25; p.vz = 0; }
      } else if (p.kind === "smoke") {
        p.vx *= (1 - 1.1 * dt); p.vy *= (1 - 1.1 * dt);
      }
    }
    if (this.particles.length > 320) this.particles.splice(0, this.particles.length - 320);

    // 광원·예광탄·데칼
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
    const o = this.objective;
    m.push({ kind: "objective", x: o.x, y: o.y, r: o.r, v: o.control / 100, pulse: 0.5 + 0.5 * Math.sin(this.time * 3.2) });
    if (this.moveMarker) {
      m.push({ kind: "move", x: this.moveMarker.x, y: this.moveMarker.y, ttl: this.moveMarker.ttl, life: this.moveMarker.life });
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
    return m;
  }

  counts() {
    let a = 0, e = 0;
    for (const u of this.units) { if (u.alive) { if (u.team === 0) a++; else e++; } }
    return {
      alliesAlive: a, enemiesAlive: e, alliesTotal: ALLY_SPAWNS.length,
      wave: this.wave, score: this.score, kills: this.kills,
      control: this.objective.control, phase: this.phase,
    };
  }
}
