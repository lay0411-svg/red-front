// 붉은 전선 M1 — 4 vs 4 교전 자동 시연 시뮬레이션 (연출용 수직 슬라이스)
// 실제 게임 규칙(자금·점령·보급)은 v14 계열의 것을 나중에 이식하고, 여기서는 M1 룩/손맛 검증용 교전만 다룬다.

export const SIN50 = Math.sin(50 * Math.PI / 180);

// 아군 4명: 모래주머니 진지 뒤 (y ≈ -0.6). 적군 4명: 무너진 돌담 뒤 (y ≈ 8.5~10.9).
export const ALLY_SPAWNS = [
  { role: "allied_rifle", x: -2.85, y: -0.65 },
  { role: "allied_medic", x: -1.65, y: -0.35 },
  { role: "allied_rifle", x: -0.40, y: -0.65 },
  { role: "allied_mg", x: 0.95, y: -0.42 },
];
export const ENEMY_SPAWNS = [
  { role: "enemy_rifle", x: 0.95, y: 10.85 },
  { role: "enemy_rifle", x: 2.15, y: 10.05 },
  { role: "enemy_rifle", x: 3.40, y: 9.25 },
  { role: "enemy_rifle", x: 4.55, y: 8.55 },
];

// 윌리스 지프(험비 아님) — 지면 아래 중앙 앵커. 도로변, 남쪽(전선)을 바라보게 뒤집어 그림.
export const PROPS = [
  { key: "jeep", x: -4.10, y: -4.40, flipY: true, tint: [1.0, 1.0, 0.97] },
];

function kindOf(role) {
  if (role === "allied_medic") return "medic";
  if (role === "allied_mg") return "mg";
  if (role === "enemy_rifle") return "enemy_rifle";
  return "rifle";
}

export class Sim {
  constructor() {
    this.reset();
  }

  reset() {
    this.time = 0;
    this.combat = false;
    this.combatTime = 0;
    this.waveEndAt = 0;
    this.trauma = 0;
    this.units = [];
    this.particles = [];
    this.decals = [];
    this.lights = [];
    this.tracers = [];
    this.events = [];
    this.nextId = 1;
    this.stats = { shots: 0, hits: 0, kills: 0, explosions: 0, waves: 0, heals: 0 };
    this.spawnWave();
  }

  spawnWave() {
    const mk = (tpl, team) => ({
      id: this.nextId++, team, role: tpl.role, kind: kindOf(tpl.role),
      x: tpl.x, y: tpl.y, homeX: tpl.x, homeY: tpl.y,
      alive: true, hp: 100, maxHp: 100,
      facing: team === 0 ? Math.PI : 0, aimAngle: team === 0 ? Math.PI : 0,
      fireTimer: 0.35 + Math.random() * 0.9, burstLeft: 0, burstGap: 0,
      muzzleT: 0, hitT: 0, deadAge: 0, moving: false, walkPhase: 0,
      moveFromX: tpl.x, moveFromY: tpl.y, moveToX: tpl.x, moveToY: tpl.y,
      moveT: 0, moveDur: 0.45, moveBack: false, peekIn: 0.7 + Math.random() * 1.6,
      healTimer: 1.2 + Math.random() * 1.0,
      tint: team === 0 ? [1.0, 0.995, 0.96] : [0.93, 0.97, 1.0],
      scale: 1.0, alpha: 1,
    });
    this.units = [];
    for (const s of ALLY_SPAWNS) this.units.push(mk(s, 0));
    for (const s of ENEMY_SPAWNS) this.units.push(mk(s, 1));
  }

  // ---------- 교전 시작/정지 ----------
  startCombat() {
    this.spawnWave();
    this.tracers.length = 0;
    this.lights.length = 0;
    this.events.length = 0;
    this.trauma = 0;
    this.combat = true;
    this.combatTime = 0;
    this.waveEndAt = 0;
    this.stats.waves++;
    this._scheduleEvents();
  }

  setCalm() {
    this.combat = false;
    this.events.length = 0;
    this.tracers.length = 0;
    this.lights.length = 0;
    this.particles.length = 0;
    this.trauma = 0;
    this.waveEndAt = 0;
    this.spawnWave();
  }

  _scheduleEvents() {
    // 교전 시작 1.0초 뒤 적 진지에 폭발 1발(트라우마·섬광 확인용), 이후 5초 간격
    const t = this.time;
    this.events.push({ t: t + 1.0, fn: () => this.explode(3.2, 9.4) });
    this.events.push({ t: t + 6.2, fn: () => this.explode(1.9, 10.2) });
    this.events.push({ t: t + 11.5, fn: () => this.explode(4.15, 8.95) });
    this.events.push({ t: t + 16.5, fn: () => this.explode(2.6, 9.8) });
  }

  // ---------- 파티클/광원 만들기 ----------
  mkParticle(o) {
    return Object.assign({
      x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, s0: 0.2, s1: 0.4, ttl: 1, life: 1,
      color: [0.5, 0.5, 0.5], a0: 0.5, kind: "smoke", grounded: false,
    }, o, { ttl: o.life || o.ttl || 1 });
  }

  addLight(o) {
    this.lights.push(Object.assign({ z: 0.8, radius: 2, color: [1, 0.8, 0.5], intensity: 1, ttl: 0.1, life: 0.1, wet: 1, key: "muzzle" }, o, { ttl: o.ttl || o.life || 0.1, life: o.life || o.ttl || 0.1 }));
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
    const dist = Math.hypot(tx - mx, ty - my);

    // 예광탄 (기관총 80%, 소총 60% — 시연에서 잘 보이도록 높게)
    const pTracer = u.kind === "mg" ? 0.8 : 0.6;
    if (Math.random() < pTracer) {
      this.tracers.push({
        x0: mx, y0: my, x1: tx, y1: ty, t: 0,
        life: Math.max(0.08, (dist * (pxPerM || 36)) / 900 + 0.05), alpha: 1,
      });
    }

    // 명중 판정
    const hitP = u.kind === "mg" ? 0.20 : 0.30;
    if (Math.random() < hitP && tgt.alive) {
      tgt.hp -= 18 + Math.random() * 16;
      tgt.hitT = 0.1;
      this.stats.hits++;
      for (let i = 0; i < 3; i++) {
        this.particles.push(this.mkParticle({
          kind: "blood", x: tgt.x, y: tgt.y, z: 0.9,
          vx: (Math.random() - 0.5) * 0.9, vy: (Math.random() - 0.5) * 0.6, vz: 0.6 + Math.random() * 0.8,
          s0: 0.06, s1: 0.05, color: [0.32, 0.09, 0.08], a0: 0.85, life: 0.28,
        }));
      }
      if (tgt.hp <= 0) {
        tgt.alive = false; tgt.deadAge = 0; tgt.moving = false; tgt.alpha = 1;
        this.stats.kills++;
      }
    } else {
      // 착탄 흙파편 + 먼지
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

    if (u.team === 0) this.trauma = Math.min(1, this.trauma + (u.kind === "mg" ? 0.018 : 0.04));
  }

  explode(x, y) {
    this.stats.explosions++;
    // 폭발 섬광 점광원 (반경 6m)
    this.addLight({ x, y, z: 0.5, radius: 6.0, color: [1.0, 0.60, 0.28], intensity: 0.92, life: 0.42, wet: 1, key: "explosion" });
    this.trauma = Math.min(1, this.trauma + 0.6);
    this.decals.push({ x, y, r: 1.5, color: [0.045, 0.04, 0.035], alpha: 0.55, ttl: 18, life: 18 });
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

  pickTarget(u) {
    let best = null, bd = 1e9;
    for (const e of this.units) {
      if (e.team === u.team || !e.alive) continue;
      const d = (e.x - u.x) * (e.x - u.x) + (e.y - u.y) * (e.y - u.y);
      if (d < bd) { bd = d; best = e; }
    }
    return best;
  }

  // ---------- 프레임 갱신 ----------
  update(dt, pxPerM) {
    dt = Math.min(0.05, Math.max(0, dt));
    this.time += dt;
    this.trauma = Math.max(0, this.trauma - 1.4 * dt);

    // 예약 이벤트
    for (let i = this.events.length - 1; i >= 0; i--) {
      if (this.time >= this.events[i].t) { const ev = this.events[i]; this.events.splice(i, 1); ev.fn(); }
    }

    if (this.combat) this.combatTime += dt;

    let alive0 = 0, alive1 = 0;
    for (const u of this.units) {
      if (u.muzzleT > 0) u.muzzleT = Math.max(0, u.muzzleT - dt);
      if (u.hitT > 0) u.hitT = Math.max(0, u.hitT - dt);
      if (!u.alive) {
        u.deadAge += dt;
        u.alpha = u.deadAge > 14 ? Math.max(0, 1 - (u.deadAge - 14) / 4) : 1;
        continue;
      }
      if (u.team === 0) alive0++; else alive1++;
      if (!this.combat) { u.moving = false; continue; }

      // 조준 대상
      const tgt = this.pickTarget(u);
      if (tgt) {
        const dx = tgt.x - u.x, dy = tgt.y - u.y;
        u.aimAngle = Math.atan2(dx, -dy);
      }
      // 전투 중 좌우로 살짝 몸을 내밀며 이동(걷기 프레임 확인용)
      u.peekIn -= dt;
      if (!u.moving && u.peekIn <= 0) {
        const perp = (Math.random() < 0.5 ? 1 : -1) * (0.22 + Math.random() * 0.14);
        const pxv = Math.cos(u.aimAngle), pyv = Math.sin(u.aimAngle); // 지면 기준 수직
        u.moveFromX = u.x; u.moveFromY = u.y;
        u.moveToX = u.homeX + pxv * perp; u.moveToY = u.homeY + pyv * perp * 0.8;
        u.moveBack = false; u.moveT = 0; u.moveDur = 0.42; u.moving = true;
        u.peekIn = 1.2 + Math.random() * 1.8;
      } else if (!u.moving && u.peekIn > 0 && (Math.abs(u.x - u.homeX) > 0.03 || Math.abs(u.y - u.homeY) > 0.03) && Math.random() < dt * 2.0) {
        u.moveFromX = u.x; u.moveFromY = u.y;
        u.moveToX = u.homeX; u.moveToY = u.homeY;
        u.moveT = 0; u.moveDur = 0.42; u.moving = true;
      }
      if (u.moving) {
        u.moveT += dt;
        const k = Math.min(1, u.moveT / u.moveDur);
        const e = k * k * (3 - 2 * k);
        u.x = u.moveFromX + (u.moveToX - u.moveFromX) * e;
        u.y = u.moveFromY + (u.moveToY - u.moveFromY) * e;
        u.walkPhase += dt * 2.4;
        if (k >= 1) { u.moving = false; }
      }
      // 조준 방향 고정
      u.facing = u.aimAngle;

      if (u.kind === "medic") {
        // 의무병: 사격 없음 — 가장 다친 아군을 주기적으로 치료
        u.healTimer -= dt;
        if (u.healTimer <= 0) {
          u.healTimer = 2.4 + Math.random() * 1.2;
          let worst = null;
          for (const a of this.units) {
            if (a.team !== u.team || !a.alive || a === u) continue;
            if (a.hp < 75 && (!worst || a.hp < worst.hp)) worst = a;
          }
          if (worst) {
            worst.hp = Math.min(worst.maxHp, worst.hp + 16);
            this.stats.heals++;
            for (let i = 0; i < 4; i++) {
              this.particles.push(this.mkParticle({
                kind: "dirt", x: worst.x + (Math.random() - 0.5) * 0.3, y: worst.y, z: 1.2,
                vx: (Math.random() - 0.5) * 0.3, vy: 0, vz: 0.4 + Math.random() * 0.4,
                s0: 0.06, s1: 0.04, color: [0.78, 0.78, 0.70], a0: 0.7, life: 0.5,
              }));
            }
          }
        }
      } else if (u.kind === "mg") {
        if (u.burstLeft > 0) {
          u.burstGap -= dt;
          if (u.burstGap <= 0 && tgt) {
            this.fire(u, tgt, pxPerM);
            u.burstLeft--; u.burstGap = 0.11;
          }
        } else {
          u.fireTimer -= dt;
          if (u.fireTimer <= 0 && tgt) { u.burstLeft = 6; u.burstGap = 0; u.fireTimer = 1.9 + Math.random() * 0.6; }
        }
      } else {
        u.fireTimer -= dt;
        if (u.fireTimer <= 0 && tgt) {
          this.fire(u, tgt, pxPerM);
          u.fireTimer = 0.95 + Math.random() * 0.75;
        }
      }
    }

    // 한쪽 전멸 시 4.5초 뒤 새 웨이브로 계속 시연
    if (this.combat && (alive0 === 0 || alive1 === 0)) {
      if (!this.waveEndAt) this.waveEndAt = this.time + 4.5;
    } else if (this.waveEndAt) {
      this.waveEndAt = 0;
    }
    if (this.waveEndAt && this.time >= this.waveEndAt) {
      this.waveEndAt = 0;
      this.spawnWave();
      this.tracers.length = 0;
      this.lights.length = 0;
      this.events.length = 0;
      this.combatTime = 0;
      this.stats.waves++;
      this._scheduleEvents();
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

  counts() {
    let a = 0, e = 0;
    for (const u of this.units) { if (u.alive) { if (u.team === 0) a++; else e++; } }
    return { alliesAlive: a, enemiesAlive: e };
  }
}
