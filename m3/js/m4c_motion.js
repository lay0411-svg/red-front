// 붉은 전선 M4-C — 절차적 병정 모션 · 스티어링 (facing 보간·히스테리시스 · 분리 · 휘스커 · 보행 · 반동·넉백·사망·엄폐)
// 렌더링/시뮬레이션 어느 쪽에서도 import 가능한 순수 모듈 (Node 헤드리스 검증 가능)

export const MOTION = {
  // 시선
  turnRate: 8.0,                    // rad/s (최대 회전 각속도)
  histRad: 7 * Math.PI / 180,       // 8방향 인덱스 히스테리시스 ±7°
  aimPriorityRad: Math.PI / 3,      // 조준 대상 우선 각도 < 60°
  // 유닛 간 분리
  sepRadius: 0.55,                  // m 최소 간격
  sepMargin: 0.05,                  // 경계 미세 진동 방지 여유폭 (실제 분리 목표 0.60m ≥ 최소 0.55m)
  sepStrength: 6.0,                 // /s 밀어내기 강도
  // 장애물 우회(휘스커)
  whiskerNear: 1.0,                 // m
  whiskerFar: 1.8,                  // m
  whiskerAngle: 0.58,               // rad (≈33°) 좌우 회피 각도
  whiskerWeight: 0.72,              // 회피 방향 혼합 가중
  // 보행 애니메이션
  advanceSpeed: 2.8,                // m/s (M4-B 2.45 → 2.8)
  walkHz: 2.4,                      // Hz (기준 속도 2.8m/s일 때 보행 사이클)
  walkHzSpeed: 2.8,
  bounceAmp: 0.07,                  // m
  swayAmp: 0.03,                    // m 좌우 롤
  // 반동 · 피격 · 사망 · 엄폐
  recoilDist: 0.08,                 // m
  recoilTime: 0.09,                 // s
  knockbackDist: 0.35,              // m
  knockTime: 0.12,                  // s
  coverScaleY: 0.92,                // 엄폐 숙임 Y 압축
  deathFallTime: 0.5,               // s 회전 쓰러짐
  corpseHoldS: 3.5,                 // s 쓰러진 뒤 유지
  fadeS: 4.0,                       // s 페이드 (총 7.5초)
};

const TAU = Math.PI * 2;

export function normAngle(a) {
  a = a % TAU;
  if (a > Math.PI) a -= TAU;
  if (a < -Math.PI) a += TAU;
  return a;
}
export function angDiff(a, b) { return normAngle(a - b); }
export function ease(t) { t = Math.max(0, Math.min(1, t)); return t * t * (3 - 2 * t); }

// 이동 속도(월드 vx,vy) → 화면 기준 방향 각(0=북/위, 시계방향). facing 과 같은 규약.
export function velocityAngle(u) { return Math.atan2(u.vx, -u.vy); }

// 시선(facing) 결정: 이동 중이면 속도 방향(조준 대상이 60° 이내일 때만 조준 우선), 정지 시 조준 방향.
// 최대 8 rad/s 보간, 8방향 인덱스는 ±7° 히스테리시스.
export function updateFacing(u, dt, hasTarget) {
  const sp = Math.hypot(u.vx, u.vy);
  const moving = !!u.moving && sp > 0.22;
  let desired = u.facing;
  if (moving) {
    const vel = velocityAngle(u);
    desired = vel;
    if (hasTarget && Math.abs(angDiff(u.aimAngle, vel)) < MOTION.aimPriorityRad) desired = u.aimAngle;
  } else if (hasTarget) {
    desired = u.aimAngle;
  }
  const diff = angDiff(desired, u.facing);
  const maxStep = MOTION.turnRate * dt;
  u.facing = normAngle(u.facing + Math.max(-maxStep, Math.min(maxStep, diff)));
  // 8방향 스프라이트 인덱스 (경계 왕복 깜빡임 제거)
  const sector = Math.PI / 4;
  const idx = Math.round(u.facing / sector);
  if (u.dir8 === undefined || u.dir8 === null) {
    u.dir8 = ((idx % 8) + 8) % 8;
  } else {
    const dCur = Math.abs(angDiff(u.facing, u.dir8 * sector));
    if (dCur > sector / 2 + MOTION.histRad) u.dir8 = ((idx % 8) + 8) % 8;
  }
  return u.dir8;
}

// 유닛 간 분리(Separation) — 해시 3×3 조회만 사용, 0.55m·6/s
export function separate(sim, u, dt) {
  const buf = sim._sepBuf || (sim._sepBuf = []);
  sim.hash.query3x3(u.x, u.y, buf);
  let px = 0, py = 0, hits = 0;
  const R = MOTION.sepRadius + MOTION.sepMargin;
  for (let i = 0; i < buf.length; i++) {
    const o = buf[i];
    if (o === u || !o.alive || o.inJeep) continue;
    const dx = u.x - o.x, dy = u.y - o.y;
    const d2 = dx * dx + dy * dy;
    if (d2 >= R * R) continue;
    if (d2 < 1e-6) {
      const a = (u.id * 2.399963) % TAU;
      px += Math.cos(a); py += Math.sin(a); hits++; continue;
    }
    const d = Math.sqrt(d2);
    const ov = (R - d);            // 겹친 거리(m)
    px += (dx / d) * ov; py += (dy / d) * ov; hits++;
  }
  if (!hits) return 0;
  const pl = Math.hypot(px, py);
  if (pl < 1e-5) return 0;
  // 밀어내기 강도 6/s = 최대 6 m/s 속도(프레임당 sepStrength·dt)로 겹침을 해소
  const k = Math.min(pl, MOTION.sepStrength * dt);
  const mx = (px / pl) * k, my = (py / pl) * k;
  const nx = u.x + mx, ny = u.y + my;
  if (!sim.blockedAt(nx, ny)) { u.x = nx; u.y = ny; }
  else if (!sim.blockedAt(nx, u.y)) u.x = nx;
  else if (!sim.blockedAt(u.x, ny)) u.y = ny;
  return k;
}

// 휘스커 우회 스티어링: 1.0m·1.8m 전방 좌우 감지 → 막혀 있으면 열린 쪽으로 회피 방향 혼합
export function steerWhisker(sim, u, ux, uy) {
  const near = MOTION.whiskerNear, far = MOTION.whiskerFar;
  const nBlocked = sim.blockedAt(u.x + ux * near, u.y + uy * near);
  const fBlocked = sim.blockedAt(u.x + ux * far, u.y + uy * far);
  if (!nBlocked && !fBlocked) return [ux, uy];
  const a = MOTION.whiskerAngle;
  const rot = (vx, vy, s) => { const c = Math.cos(a * s), sn = Math.sin(a * s); return [vx * c - vy * sn, vx * sn + vy * c]; };
  const probe = (vx, vy) => {
    if (sim.blockedAt(u.x + vx * near, u.y + vy * near)) return 0;
    if (sim.blockedAt(u.x + vx * far, u.y + vy * far)) return 1;
    return 2;
  };
  const L = rot(ux, uy, 1), R = rot(ux, uy, -1);
  const sl = probe(L[0], L[1]), sr = probe(R[0], R[1]);
  if (sl === 0 && sr === 0) return [ux, uy];
  let chosen;
  if (sl > sr) chosen = L;
  else if (sr > sl) chosen = R;
  else chosen = (u.id % 2 === 0) ? L : R;
  const w = MOTION.whiskerWeight;
  let vx = ux * (1 - w) + chosen[0] * w, vy = uy * (1 - w) + chosen[1] * w;
  const l = Math.hypot(vx, vy) || 1;
  return [vx / l, vy / l];
}

// 보행 위상: 실제 변위가 있을 때만 증가 (프레임 전환·바운스 위상 완전 통일 — cycles 단위, 2.4Hz 속도 비례)
export function advanceWalk(u, dt, speedActual) {
  const hz = MOTION.walkHz * Math.max(0.25, Math.min(1.35, speedActual / MOTION.walkHzSpeed));
  u.walkPhase += dt * hz;
  if (u.walkPhase > 10000) u.walkPhase -= 10000;
}

// 사격 반동
export function triggerRecoil(u) { u.recoilT = MOTION.recoilTime; }

// 피격 넉백 (총 0.35m / 0.12s)
export function applyKnockback(u, dirx, diry) {
  if (!u || !u.alive) return;
  const d = Math.hypot(dirx, diry) || 1;
  u.knockVx = (dirx / d) * (MOTION.knockbackDist / MOTION.knockTime);
  u.knockVy = (diry / d) * (MOTION.knockbackDist / MOTION.knockTime);
  u.knockT = MOTION.knockTime;
}

// 매 프레임 부가 모션(반동 타이머·넉백 변위)
export function updateExtras(sim, u, dt) {
  if (u.recoilT > 0) u.recoilT = Math.max(0, u.recoilT - dt);
  if (u.knockT > 0) {
    u.knockT = Math.max(0, u.knockT - dt);
    const nx = u.x + u.knockVx * dt, ny = u.y + u.knockVy * dt;
    if (!sim.blockedAt(nx, ny)) { u.x = nx; u.y = ny; }
    else if (!sim.blockedAt(nx, u.y)) u.x = nx;
    else if (!sim.blockedAt(u.x, ny)) u.y = ny;
    if (u.knockT <= 0) { u.knockVx = 0; u.knockVy = 0; }
  }
}

// 사망 페이드 알파 (쓰러짐 0.5s → 유지 3.5s → 4s 페이드 = 총 7.5s)
export function corpseAlpha(deadAge) {
  if (deadAge <= MOTION.corpseHoldS) return 1;
  if (deadAge >= MOTION.corpseHoldS + MOTION.fadeS) return 0;
  return 1 - (deadAge - MOTION.corpseHoldS) / MOTION.fadeS;
}
