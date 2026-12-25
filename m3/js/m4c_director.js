// 붉은 전선 M4-C — 전선 디렉터 · 중대 상태기계 · 적군 개편(정적/기동예비/공세) · 연막 · 플레이어 전군 명령
// Sim 인스턴스를 받아 동작하는 순수 로직 모듈 (렌더링 의존성 없음)

import { ALLY_COMPANIES, AXIS_TOTAL } from "./config.js";

export const M4C = {
  // 중대 목표 큐 (점령 후 다음 목표로 자동 전진 — 영구 주둔 금지)
  COMPANY_QUEUES: {
    A1: [{ objId: "orchard", side: "south" }, { objId: "axis", side: "west" }],
    A2: [{ objId: "crossroads", side: "south" }, { objId: "axis", side: "south" }],
    A3: [{ objId: "crossroads", side: "east" }, { objId: "bridge", side: "west" }, { objId: "axis", side: "east" }],
  },
  STATES: ["MARCH", "ASSAULT", "CAPTURE", "REGROUP", "REDEPLOY"],
  ANCHOR_SPEED: 2.1,              // m/s (60Hz 연속 적분)
  CAPTURE_CONFIRM_S: 1.0,
  REGROUP_S: 8.0,
  REGROUP_HP_RATIO: 0.6,
  CONTACT_RADIUS: 14.0,
  CONTACT_HOLD_S: 3.0,            // "반경 안 아군 < 적" 3초 지속 시에만 접적 정지
  SUPPORT_COOLDOWN_S: 14.0,
  // 전선 전진도 F (-1..+1, 5거점 claim 가중합 정규화)
  FRONTLINE_WEIGHTS: { hq: 1.0, orchard: 1.0, crossroads: 1.5, bridge: 1.5, axis: 2.0 },
  SURGE: {
    windowS: 12, deltaF: 0.05, cooldown: 20, speedMul: 1.25, buffS: 8,
    flankDist: 30, mortarShells: 2, smokeR: 6, smokeLife: 8,
  },
  // 플레이어 명령
  CHARGE: { cost: 30, cd: 25, speedMul: 1.25, buffS: 8 },
  SMOKE: { cost: 20, radius: 6, life: 8, cd: 15, hitMul: 0.5 },
  // 적군 개편: 정적 56 + 기동예비 16 + 공세 28 (전체 100 기준)
  AXIS: {
    static: 56, reserve: 16, assault: 28,
    reserveRatio: 0.70, reserveRadius: 15, reserveWaveMin: 8, reserveWaveMax: 10, reserveCooldownS: 12,
    counterDelayS: 8, counterMin: 8, counterMax: 10,
    retreatHealPerS: 8, retreatHealMaxFrac: 0.6, retreatHealRadius: 8,
  },
};

// 적 역할 배분: defend 88명(수비 80 + 전선 지원 8) 중 정적 56 + 기동예비 16 + 공세 16, 순찰 12도 공세 풀
export const CHARGE = M4C.CHARGE;
export const SMOKE = M4C.SMOKE;

export const AXIS_ROLE_PLAN = {
  bridge:     { static: 13, reserve: 5, assault: 2 },
  crossroads: { static: 12, reserve: 0, assault: 4 },
  orchard:    { static: 6,  reserve: 5, assault: 3 },
  axis:       { static: 18, reserve: 6, assault: 6 },
  support:    { static: 7,  reserve: 0, assault: 1 },
};
export function axisRoleFor(group, i) {
  const p = AXIS_ROLE_PLAN[group];
  if (!p) return "static";
  if (i < p.static) return "static";
  if (i < p.static + p.reserve) return "reserve";
  return "assault";
}
export const AXIS_RESERVE_ZONES = ["axis", "bridge", "orchard"];

const SIDE_VEC = {
  south: [0, 1], front: [0, 1], north: [0, -1], west: [-1, 0], east: [1, 0],
};

const OBJ_BANNER = {
  crossroads: "중앙 교차로 함락!",
  bridge: "강변 다리 돌파!",
  orchard: "과수원 참호 점령!",
  axis: "독일군 사령부 함락!",
};

export class Director {
  constructor(sim) {
    this.sim = sim;
    this.reset();
  }

  reset() {
    const sim = this.sim;
    this.F = this._computeF();
    this.Fhist = [];
    this.ownerChangeCount = 0;
    this.ownerChanges = [];
    this.allyHeld = new Set();
    this.lastOwnerChangeT = -99;
    this.surges = 0;
    this.surgeCd = 0;
    this.lastSurgeT = -99;
    this.counterWaves = [];
    this.counterScheduled = 0;
    this.counterDeployed = 0;
    this.bundleSeq = 0;
    this.reserveAcc = 0;
    this.reserveCd = {};
    this.reserveWaves = 0;
    this.supportCalls = 0;
    this.flankSeq = 0;
    this._buf = [];
    if (sim.companies) {
      for (const c of sim.companies) {
        const q = M4C.COMPANY_QUEUES[c.id] || [{ objId: c.objId, side: "south" }];
        c.queue = q.map((x) => ({ ...x }));
        c.qi = 0;
        c.objId = c.queue[0].objId;
        c.side = c.queue[0].side;
        c.state = "MARCH";
        c.stateT = 0;
        c.stateHist = ["MARCH"];
        c.route = null;
        c.routeGoal = null;
        c.stuckT = 0;
        c.contactT = 0;
        c.stalled = false;
        c.supportCd = 0;
        c.regroupT = 0;
        c.flankPoint = null;
        c.flankT = 0;
        c.dist = 0;
        const cfg = ALLY_COMPANIES.find((x) => x.id === c.id);
        c.roster = cfg ? Object.values(cfg.kinds).reduce((a, b) => a + b, 0) : 30;
      }
    }
  }

  // ------------------------------------------------------------ 전선 전진도 F
  _computeF() {
    const sim = this.sim;
    let num = 0, den = 0;
    for (const o of sim.objectives) {
      const w = M4C.FRONTLINE_WEIGHTS[o.id] || 1;
      num += w * (o.claim / 100);
      den += w;
    }
    return den ? num / den : 0;
  }

  frontline() { return this.F; }

  banner(text, kind) {
    const sim = this.sim;
    sim.banners.push({ id: (sim._bannerSeq = (sim._bannerSeq || 0) + 1), text, kind: kind || "info", t: sim.time, life: 2.5 });
    if (sim.banners.length > 8) sim.banners.shift();
  }

  // ------------------------------------------------------------ 메인 갱신 (매 프레임 60Hz)
  update(dt) {
    const sim = this.sim;
    if (sim.phase !== "play") {
      // 전투 종료 후에도 대형 슬롯은 앵커를 따라 정지 유지
      for (const c of sim.companies) this._assignSlots(c, dt);
      return;
    }
    this._updateFrontline(dt);
    this._updateCounterWaves();
    this._updateReserves(dt);
    this._updateRetreatHeal(dt);
    for (const c of sim.companies) this._updateCompany(c, dt);
  }

  _updateFrontline(dt) {
    const sim = this.sim;
    if (this.surgeCd > 0) this.surgeCd = Math.max(0, this.surgeCd - dt);
    this.F = this._computeF();
    const now = sim.time;
    this.Fhist.push({ t: now, F: this.F, oc: this.ownerChangeCount });
    while (this.Fhist.length > 2 && this.Fhist[1].t <= now - M4C.SURGE.windowS - 0.5) this.Fhist.shift();
    // 교착 감지: 최근 12초 |ΔF| < 5% & owner 변화 0 → Charge Surge
    if (this.surgeCd <= 0 && now >= M4C.SURGE.windowS) {
      const cutoff = now - M4C.SURGE.windowS;
      let sample = null;
      for (let i = this.Fhist.length - 1; i >= 0; i--) {
        if (this.Fhist[i].t <= cutoff) { sample = this.Fhist[i]; break; }
      }
      if (sample) {
        const dF = Math.abs(this.F - sample.F);
        const changes = this.ownerChangeCount - sample.oc;
        if (dF < M4C.SURGE.deltaF && changes === 0) this.triggerSurge(sample.F);
      }
    }
  }

  triggerSurge(fAtWindowStart) {
    const sim = this.sim;
    const S = M4C.SURGE;
    this.surges++;
    this.surgeCd = S.cooldown;
    this.lastSurgeT = sim.time;
    sim.stats.surges++;
    // 1) 교착 거점: 아군이 밀고 있는 적/중립 거점 중 중대가 가장 가까운 곳
    let target = null, bestC = null, bestD = 1e9;
    for (const c of sim.companies) {
      const q = c.queue && c.queue[c.qi];
      if (!q) continue;
      const o = sim.getObjective(q.objId);
      if (!o || o.owner === 0) continue;
      const alive = c.members.filter((m) => m.alive && !m.inJeep).length;
      if (alive < 4) continue;
      const d = Math.hypot(c.anchor.x - o.x, c.anchor.y - o.y);
      if (d < bestD) { bestD = d; target = o; bestC = c; }
    }
    if (!target) {
      for (const o of sim.objectives) {
        if (o.owner === 1) { target = o; break; }
      }
    }
    const tx = target ? target.x : 0, ty = target ? target.y : 0;
    // 2) 우회 중대 측면 30m 강습
    if (bestC && target) {
      bestC.flankPoint = this._flankPoint(bestC, target, S.flankDist);
      bestC.flankT = 22;
      this.flankSeq++;
      sim.stats.surgeFlanks = (sim.stats.surgeFlanks || 0) + 1;
    }
    // 3) 박격포 2발
    const ep = this._enemyClusterPoint(target);
    sim.mortarCalls.push({
      x: ep.x, y: ep.y, t: 0, warn: 1.6, shotsLeft: S.mortarShells, nextAt: 1.6, gap: 0.3,
      r: 2.7, radio: true, auto: true, surge: true, offsets: [[0, 0], [0.65, -0.45], [-0.55, 0.5]],
    });
    sim.stats.mortars++;
    sim.stats.surgeMortars = (sim.stats.surgeMortars || 0) + S.mortarShells;
    sim._sfx("mortarWhistle", ep.x, ep.y);
    // 4) 연막 (반경 6m · 8초)
    sim.spawnSmoke(tx, ty, S.smokeR, S.smokeLife, "surge");
    // 5) 전 중대 +25% 속도 8초
    sim.surgeBuffT = Math.max(sim.surgeBuffT, S.buffS);
    sim._sfx("charge");
    this.banner("Charge Surge!", "surge");
  }

  _flankPoint(c, o, dist) {
    const sim = this.sim;
    const side = c.queue && c.queue[c.qi] ? c.queue[c.qi].side : "south";
    const v = SIDE_VEC[side] || [0, 1];
    // 접근 축에 수직인 좌우 방향으로 30m 우회
    const px = -v[1], py = v[0];
    for (const sgn of [c.id.endsWith("3") ? 1 : -1, c.id.endsWith("3") ? -1 : 1]) {
      const fx = o.x + px * sgn * dist + v[0] * o.r * 0.3;
      const fy = o.y + py * sgn * dist + v[1] * o.r * 0.3;
      if (Math.abs(fx) > 78 || Math.abs(fy) > 78) continue;
      if (sim.blockedAt(fx, fy, true)) continue;
      if (sim._segClear(c.anchor.x, c.anchor.y, fx, fy, true)) return { x: fx, y: fy };
      return { x: fx, y: fy };
    }
    return { x: o.x + px * 18, y: o.y + py * 18 };
  }

  _enemyClusterPoint(o) {
    const sim = this.sim;
    if (!o) return { x: 0, y: 0 };
    let sx = 0, sy = 0, n = 0;
    const buf = sim.hash.query(o.x, o.y, o.r + 6, this._buf);
    for (let i = 0; i < buf.length; i++) {
      const u = buf[i];
      if (u.team === 1 && u.alive) { sx += u.x; sy += u.y; n++; }
    }
    if (n > 0) return { x: sx / n, y: sy / n };
    return { x: o.x, y: o.y };
  }

  // ------------------------------------------------------------ 중대 상태기계 + 60Hz 앵커 이동
  _goalFor(c, o) {
    const sim = this.sim;
    const v = SIDE_VEC[c.side] || [0, 1];
    let gx = o.x + v[0] * o.r * 0.72, gy = o.y + v[1] * o.r * 0.72;
    gx = Math.max(-76, Math.min(76, gx)); gy = Math.max(-76, Math.min(76, gy));
    if (sim.blockedAt(gx, gy, true)) {
      const q = sim._nearestFree(gx, gy, 5, o);
      if (q) { gx = q.x; gy = q.y; }
    }
    return { x: gx, y: gy };
  }

  _updateCompany(c, dt) {
    const sim = this.sim;
    c.stateT += dt;
    if (c.supportCd > 0) c.supportCd = Math.max(0, c.supportCd - dt);
    if (c.flankT > 0) {
      c.flankT -= dt;
      if (c.flankT <= 0) c.flankPoint = null;
    }
    let alive = 0;
    for (const m of c.members) if (m.alive && !m.inJeep) alive++;
    const DYNAMIC_SIDE = { orchard: "south", crossroads: "south", bridge: "west", axis: "south" };
    let tgt = c.queue[c.qi];
    let qDone = false;
    if (tgt) {
      const qo = sim.getObjective(tgt.objId);
      qDone = c.qi === c.queue.length - 1 && (!qo || qo.owner === 0);
    }
    if (!tgt || qDone) {
      // 큐 소진(모든 목표 점령) — "점령 후 영구 주둔 금지": 승리 후 계속 플레이(무한 반격)에서는
      //  적이 다시 뺏은 거점이 있으면 그곳으로 즉시 재진출한다.
      let best = null, bd = 1e9;
      if (sim.endless) {
        for (const o of sim.objectives) {
          if (o.owner === 0) continue;
          if (tgt && o.id === tgt.objId) continue;
          const d = Math.hypot(c.anchor.x - o.x, c.anchor.y - o.y);
          if (d < bd) { bd = d; best = o; }
        }
      }
      if (best) tgt = { objId: best.id, side: DYNAMIC_SIDE[best.id] || "south", dynamic: true };
      else if (!tgt) {
        if (c.state !== "CAPTURE") this._setState(c, "CAPTURE");
        this._assignSlots(c, dt);
        return;
      }
    }
    c.objId = tgt.objId; c.side = tgt.side;
    const o = sim.getObjective(tgt.objId);
    if (!o) { c.qi++; return; }
    if (alive === 0) { this._assignSlots(c, dt); return; }

    if (c.state === "CAPTURE") {
      if (c.stateT >= M4C.CAPTURE_CONFIRM_S) {
        this._setState(c, "REGROUP");
        c.regroupT = M4C.REGROUP_S;
      }
      this._assignSlots(c, dt);
      return;
    }
    if (c.state === "REGROUP") {
      c.regroupT -= dt;
      const ratio = alive / Math.max(1, c.roster);
      if (c.regroupT <= 0 && ratio >= M4C.REGROUP_HP_RATIO) {
        if (c.qi + 1 < c.queue.length) {
          c.qi++;
          c.route = null; c.routeGoal = null; c.flankPoint = null; c.stuckT = 0; c.contactT = 0; c.stalled = false;
          this._setState(c, "REDEPLOY");
          c.objId = c.queue[c.qi].objId; c.side = c.queue[c.qi].side;
          const no = sim.getObjective(c.objId);
          if (no) sim._sfx("capture", no.x, no.y, { vol: 0.35 });
        } else if (tgt.dynamic) {
          // 큐 소진 후 무한 반격 모드: 적이 다시 뺏은 거점으로 재진출
          c.route = null; c.routeGoal = null; c.flankPoint = null; c.stuckT = 0; c.contactT = 0; c.stalled = false;
          this._setState(c, "REDEPLOY");
          c.objId = tgt.objId; c.side = tgt.side;
        }
        // 큐 끝 + 되찾을 거점도 없으면 REGROUP 유지(최종 거점 방어)
      }
      this._assignSlots(c, dt);
      return;
    }

    // MARCH / ASSAULT / REDEPLOY
    if (c.state === "REDEPLOY" && c.stateT > 0.4) this._setState(c, "MARCH");
    if (o.owner === 0) {
      this._setState(c, "CAPTURE");
      c.contactT = 0; c.stalled = false;
      this._assignSlots(c, dt);
      return;
    }
    const goal = this._goalFor(c, o);
    // 목표 거점 반경 안 진입 → ASSAULT
    const dObj = Math.hypot(c.anchor.x - o.x, c.anchor.y - o.y);
    if (c.state === "MARCH" && dObj <= o.r * 0.98) this._setState(c, "ASSAULT");
    if (c.state === "ASSAULT" && dObj > o.r * 1.12) this._setState(c, "MARCH");

    // 접적 정지: 먼저 거점 반경 안까지 밀고 들어간 뒤, 거점 반경 안 아군 < 적이 3초 지속일 때만 정지+지원 요청
    const R = Math.max(M4C.CONTACT_RADIUS, o.r);
    if (dObj <= o.r + 1.5) {
      const buf = sim.hash.query(o.x, o.y, R, this._buf);
      let aIn = 0, eIn = 0;
      for (let i = 0; i < buf.length; i++) {
        const u = buf[i];
        if (!u.alive || u.inJeep) continue;
        if (u.team === 0) aIn++; else eIn++;
      }
      if (eIn > 0 && aIn < eIn) c.contactT += dt;
      else c.contactT = Math.max(0, c.contactT - dt * 2);
    } else {
      c.contactT = Math.max(0, c.contactT - dt * 2);
    }
    c.stalled = c.contactT >= M4C.CONTACT_HOLD_S;
    if (c.stalled && c.supportCd <= 0) this._requestSupport(c, o);

    if (c.stalled) { this._assignSlots(c, dt); return; }

    // 이동 목표: 우회 측면 지점 → (도달 시) 실제 목표
    let mg = goal;
    if (c.flankPoint) {
      const fd = Math.hypot(c.flankPoint.x - c.anchor.x, c.flankPoint.y - c.anchor.y);
      if (fd < 2.6) c.flankPoint = null; else mg = c.flankPoint;
    }
    const gd = Math.hypot(mg.x - c.anchor.x, mg.y - c.anchor.y);
    if (gd > 1.3) {
      const goalKey = (c.flankPoint ? "F" : "G") + tgt.objId + ":" + Math.round(mg.x * 2) + ":" + Math.round(mg.y * 2);
      if (c.routeGoal !== goalKey || c.route === null) {
        c.route = sim._roadRoute(c.anchor.x, c.anchor.y, mg.x, mg.y, true);
        c.routeGoal = goalKey;
        c.stuckT = 0;
      }
      if (c.route && c.route.length) {
        let tx = c.route[0][0], ty = c.route[0][1];
        // 중간 경유점은 1.6m 근접 시 넘어가고, 최종 목표점은 0.6m까지 바짝 붙는다
        const wpR = c.route.length > 1 ? 1.6 : 0.6;
        if (Math.hypot(tx - c.anchor.x, ty - c.anchor.y) < wpR) {
          c.route.shift();
          if (c.route.length) { tx = c.route[0][0]; ty = c.route[0][1]; }
        }
        if (c.route.length) {
          const ddx = tx - c.anchor.x, ddy = ty - c.anchor.y;
          const dl = Math.hypot(ddx, ddy) || 1;
          const dx = ddx / dl, dy = ddy / dl;
          let speed = M4C.ANCHOR_SPEED;
          if (sim.chargeT > 0) speed *= M4C.CHARGE.speedMul;
          if (sim.surgeBuffT > 0) speed *= M4C.SURGE.speedMul;
          if (speed > 3.5) speed = 3.5;
          const stepD = speed * dt;
          const nx = c.anchor.x + dx * stepD, ny = c.anchor.y + dy * stepD;
          let moved = 0;
          if (!sim.blockedAt(nx, ny, true)) { c.anchor.x = nx; c.anchor.y = ny; moved = stepD; }
          else if (!sim.blockedAt(nx, c.anchor.y, true)) { c.anchor.x = nx; moved = stepD * 0.7; c.stuckT += dt * 0.5; }
          else if (!sim.blockedAt(c.anchor.x, ny, true)) { c.anchor.y = ny; moved = stepD * 0.7; c.stuckT += dt * 0.5; }
          else { c.stuckT += dt; }
          if (moved > 0) c.dist = (c.dist || 0) + moved;
          if (c.stuckT > 0.5) {
            // 막힘 → 경로 재탐색 + 측면으로 연속 미끄러지기 (순간이동 없음 — 60Hz 연속 적분)
            c.stuckT = 0;
            c.route = null; c.routeGoal = null;
            const px = -dy, py = dx;
            const first = (c.id.charCodeAt(1) % 2 === 0) ? 1 : -1;
            const slide = speed * dt * 1.4;
            for (const s of [first, -first]) {
              const sx2 = c.anchor.x + px * s * slide, sy2 = c.anchor.y + py * s * slide;
              if (!sim.blockedAt(sx2, sy2, true)) { c.anchor.x = sx2; c.anchor.y = sy2; break; }
            }
            sim.stats.companyRepaths = (sim.stats.companyRepaths || 0) + 1;
          }
        }
      }
    }
    this._assignSlots(c, dt);
  }

  _setState(c, s) {
    if (c.state === s) return;
    c.state = s;
    c.stateT = 0;
    c.stateHist.push(s);
    if (c.stateHist.length > 32) c.stateHist.shift();
    this.sim.stats.companyTransitions = (this.sim.stats.companyTransitions || 0) + 1;
    this.sim.stats.companyStates[s] = (this.sim.stats.companyStates[s] || 0) + 1;
  }

  _requestSupport(c, o) {
    const sim = this.sim;
    const ep = this._enemyClusterPoint(o);
    sim.mortarCalls.push({
      x: ep.x, y: ep.y, t: 0, warn: 1.6, shotsLeft: 2, nextAt: 1.6, gap: 0.3, r: 2.7,
      radio: true, auto: true, support: true, offsets: [[0, 0], [0.65, -0.45], [-0.55, 0.5]],
    });
    sim.stats.mortars++;
    sim.stats.supportMortars = (sim.stats.supportMortars || 0) + 2;
    sim._sfx("mortarWhistle", ep.x, ep.y);
    sim.spawnSmoke(ep.x, ep.y, 6, 8, "support");
    c.supportCd = M4C.SUPPORT_COOLDOWN_S;
    this.supportCalls++;
  }

  // 중대원 대형 슬롯 (황금각) — 앵커 60Hz 이동을 매 프레임 추종
  _assignSlots(c, dt) {
    const sim = this.sim;
    for (let idx = 0; idx < c.members.length; idx++) {
      const m = c.members[idx];
      if (!m.alive || m.inJeep) continue;
      const ang = idx * 2.399963 + c.seed;
      const rad = 1.4 + 1.15 * Math.sqrt(idx);
      let sx = c.anchor.x + Math.cos(ang) * rad, sy = c.anchor.y + Math.sin(ang) * rad * 0.82;
      sx = Math.max(-78.8, Math.min(78.8, sx)); sy = Math.max(-78.8, Math.min(78.8, sy));
      // 슬롯 좌표 캐시(0.5m 격자): 같은 칸이면 blockedAt 재검사 생략 (매 프레임 비용 절감)
      const key = Math.round(sx * 2) + "," + Math.round(sy * 2);
      if (m._slotKey !== key) {
        m._slotKey = key;
        let qx = sx, qy = sy;
        if (sim.blockedAt(sx, sy)) {
          const q = sim._nearestFree(sx, sy, 3.0);
          if (q) { qx = q.x; qy = q.y; }
        }
        m._slotQX = qx; m._slotQY = qy;
      }
      sx = m._slotQX; sy = m._slotQY;
      m.orderX = sx; m.orderY = sy;
      const d = Math.hypot(sx - m.x, sy - m.y);
      if (d > 1.5) {
        if (m.state !== "move") { m.state = "move"; m.moving = true; m.stuckT = 0; }
      }
    }
  }

  // ------------------------------------------------------------ 거점 소유 변화
  onOwnerChange(o, prevOwner) {
    const sim = this.sim;
    // 의미 있는 소유 변화만 집계: 중립→적(초기화)이나 경계 깜빡임(-99.5 부근)은 제외
    const toAlly = o.owner === 0 && prevOwner !== 0;
    // 적 재탈환: 아군이 보유했던 거점이 (중립을 거쳐도) 다시 적 소유가 된 경우
    let retake = false;
    if (o.owner === 1) {
      if (prevOwner === 0) retake = true;
      else if (prevOwner === -1 && this.allyHeld.has(o.id)) retake = true;
    }
    if (toAlly) this.allyHeld.add(o.id);
    if (retake) { this.allyHeld.delete(o.id); sim.stats.axisRetakes = (sim.stats.axisRetakes || 0) + 1; }
    const meaningful = toAlly || retake;
    if (meaningful) {
      this.ownerChangeCount++;
      this.ownerChanges.push({ t: sim.time, id: o.id, to: o.owner, retake });
      if (this.ownerChanges.length > 40) this.ownerChanges.shift();
      this.lastOwnerChangeT = sim.time;
    }
    if (o.owner === 0) {
      // 이 거점을 목표로 밀고 있던 중대만 CAPTURE 로
      for (const c of sim.companies) {
        const q = c.queue && c.queue[c.qi];
        if (!q || q.objId !== o.id) continue;
        const near = Math.hypot(c.anchor.x - o.x, c.anchor.y - o.y) <= o.r + 12
          || c.members.some((m) => m.alive && Math.hypot(m.x - o.x, m.y - o.y) <= o.r + 3);
        if (near && (c.state === "MARCH" || c.state === "ASSAULT" || c.state === "REDEPLOY")) this._setState(c, "CAPTURE");
      }
      if (o.id !== "axis" && sim.phase === "play") {
        const count = M4C.AXIS.counterMin + Math.min(2, Math.max(0, sim.stats.captures - 1));
        this.counterWaves.push({ at: sim.time + M4C.AXIS.counterDelayS, targetId: o.id, count });
        this.counterScheduled++;
      }
      this.banner(OBJ_BANNER[o.id] || `${o.short} 점령!`, "capture");
    } else if (o.owner === 1) {
      if (retake) this.banner(`적 대규모 반격! ${o.short} 탈환`, "axis");
      // 아군이 점령 중이던 중대가 있었다면 다시 공격으로 전환되도록 REGROUP 중인 중대는 다음 목표 확인
    }
  }

  // ------------------------------------------------------------ 적 공세 28: 묶음 반격
  _updateCounterWaves() {
    const sim = this.sim;
    if (!this.counterWaves.length) return;
    for (let i = this.counterWaves.length - 1; i >= 0; i--) {
      const w = this.counterWaves[i];
      if (sim.time < w.at) continue;
      this.counterWaves.splice(i, 1);
      this._deployCounterWave(w);
    }
  }

  _deployCounterWave(w) {
    const sim = this.sim;
    const target = sim.getObjective(w.targetId);
    if (!target || target.owner === 1) return;
    // 출발지: 목표에서 가장 가까운 적 소유 거점
    let origin = null, bd = 1e9;
    for (const o of sim.objectives) {
      if (o.owner !== 1) continue;
      const d = Math.hypot(o.x - target.x, o.y - target.y);
      if (d < bd) { bd = d; origin = o; }
    }
    // 1) 같은 출발지에서 8~10명 묶음 연속 스폰 (상한 100 안에서)
    const capacity = Math.max(0, AXIS_TOTAL - sim.axisAlive() - sim.queuedAxisCount());
    const spawnN = Math.min(w.count, capacity);
    const remaining = w.count - spawnN;
    let bundleId = null;
    if (spawnN > 0) {
      bundleId = "cw" + (++this.bundleSeq);
      for (let k = 0; k < spawnN; k++) {
        const kind = k === 0 ? "mg" : "rifle";
        const e = sim._enqueueRespawn({
          team: 1, kind, role: "enemy_rifle", spawnObjId: origin ? origin.id : null,
          targetId: w.targetId, assault: true, postObjId: w.targetId,
          waveNew: k === 0, bonus: sim.endless ? 10 : 0,
        });
        e.bundle = bundleId;
        e.axRole = "assault";
        e.t = 0.15; e.delay = 0.15;   // 점령 8초 뒤 바로 묶음 출현 (병종 리스폰 지연 별도 없음)
      }
    }
    // 2) 상한에 걸려 새로 스폰할 자리가 없으면 대기 중인 공세 풀(ai=defend & axRole=assault)을 같은 출발지 위주로 편성
    if (remaining > 0) {
      const pool = sim.units
        .filter((u) => u.team === 1 && u.alive && !u.inJeep && u.axRole === "assault" && u.ai === "defend")
        .sort((a, b) => {
          const oa = (origin && a.objId === origin.id) ? 0 : 1, ob = (origin && b.objId === origin.id) ? 0 : 1;
          if (oa !== ob) return oa - ob;
          return Math.hypot(a.x - target.x, a.y - target.y) - Math.hypot(b.x - target.x, b.y - target.y);
        });
      const take = Math.min(remaining, pool.length);
      for (let i = 0; i < take; i++) {
        const u = pool[i];
        u.ai = "assault";
        sim._startAssault(u, w.targetId);
        u.fsm = "advance"; u.fsmReason = "counter_wave";
        u.assaultBundle = w.id || w.at;
      }
    }
    sim.stats.counterWaves++;
    sim.stats.axisWaves++;
    this.counterDeployed++;
    this.banner("적 대규모 반격!", "axis");
    sim._sfx("charge", target.x, target.y, { vol: 0.6 });
  }

  // ------------------------------------------------------------ 적 기동예비 16: 15m 내 아군 ≥ 적×0.70 → 8~10명 묶음 출격
  _updateReserves(dt) {
    const sim = this.sim;
    this.reserveAcc += dt;
    if (this.reserveAcc < 0.25) return;
    this.reserveAcc = 0;
    for (const zid of AXIS_RESERVE_ZONES) {
      const o = sim.getObjective(zid);
      if (!o || o.owner !== 1) continue;
      if ((this.reserveCd[zid] || 0) > sim.time) continue;
      const buf = sim.hash.query(o.x, o.y, M4C.AXIS.reserveRadius, this._buf);
      let allies = 0, axis = 0;
      for (let i = 0; i < buf.length; i++) {
        const u = buf[i];
        if (!u.alive || u.inJeep) continue;
        if (u.team === 0) allies++; else axis++;
      }
      if (allies < 3 || allies < axis * M4C.AXIS.reserveRatio) continue;
      // 전장 기동예비 풀에서 가까운 순으로 8~10명 묶음
      const pool = sim.units
        .filter((u) => u.team === 1 && u.alive && !u.inJeep && u.axRole === "reserve")
        .sort((a, b) => Math.hypot(a.x - o.x, a.y - o.y) - Math.hypot(b.x - o.x, b.y - o.y));
      if (pool.length < 4) continue;
      const take = Math.min(M4C.AXIS.reserveWaveMax, pool.length);
      for (let i = 0; i < take; i++) {
        const u = pool[i];
        u.axRole = "assault";
        u.ai = "assault";
        sim._startAssault(u, zid);
        u.fsm = "advance"; u.fsmReason = "reserve_wave";
        u.reserveLaunched = true;
      }
      this.reserveCd[zid] = sim.time + M4C.AXIS.reserveCooldownS;
      this.reserveWaves++;
      sim.stats.reserveWaves++;
      this.banner("적 기동예비 출격!", "axis");
      break;
    }
  }

  // ------------------------------------------------------------ 적 후퇴군 회복: 소유 거점 8m 내 +8HP/s (최대 60%)
  _updateRetreatHeal(dt) {
    const sim = this.sim;
    const A = M4C.AXIS;
    for (const u of sim.units) {
      if (u.team !== 1 || !u.alive || u.inJeep) continue;
      const cap = u.maxHp * A.retreatHealMaxFrac;
      if (u.hp >= cap) continue;
      for (const o of sim.objectives) {
        if (o.owner !== 1) continue;
        if (Math.hypot(u.x - o.x, u.y - o.y) <= A.retreatHealRadius) {
          u.hp = Math.min(cap, u.hp + A.retreatHealPerS * dt);
          break;
        }
      }
    }
  }
}

export default Director;
