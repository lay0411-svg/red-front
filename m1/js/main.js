// 붉은 전선 M2 — 플레이어블 진입점 (핀치 줌·팬 · 탭 명령 · HUD · 루프)
//
// 입력 요약
//   · 두 손가락 핀치: 0.55×~2.2× 확대/축소 (두 손가락 중점 아래 월드 지점 고정), 즉시 수동 줌 전환
//   · 한 손가락 드래그: 카메라 이동 (경계 클램프) · 마우스 휠: 커서 기준 확대/축소
//   · 더블탭: 기본 A안(40px, 1.00×) 복귀
//   · 땅 짧게 탭: 분대 이동 / 적 탭: 집중 사격 / 수류탄·박격포 버튼 탭 후 위치 탭

import { loadAtlas, loadImage } from "./atlas.js";
import { Renderer, WEATHER, SIN50, COS50, WORLD_W, WORLD_H } from "./renderer.js";
import { Sim, PROPS } from "./sim.js";
import { Fallback2D } from "./fallback2d.js";

const canvas = document.getElementById("gl");
const $ = (id) => document.getElementById(id);
const el = {
  badge: $("badge"),
  perf: $("perfRow"),
  gameLine: $("gameLine"),
  objRow: $("objRow"),
  objLabel: $("objLabel"),
  objFill: $("objFill"),
  weatherBtns: [...document.querySelectorAll("#weatherRow button")],
  zoomBtns: [...document.querySelectorAll("#zoomRow button")],
  btnGrenade: $("btnGrenade"),
  btnMortar: $("btnMortar"),
  btnMedic: $("btnMedic"),
  aimBanner: $("aimBanner"),
  overlay: $("overlay"),
  overTitle: $("overTitle"),
  overSub: $("overSub"),
  btnContinue: $("btnContinue"),
  btnRestart: $("btnRestart"),
};

const PX_A = 36;               // A안: 1m = 36 CSS px (병사 ≈ 40 CSS px) → zoom 1.00×
const ZOOM_A = 1.0;
const ZOOM_B = 22 / 36;        // B안: 1m = 22 CSS px (병사 ≈ 25 CSS px) → zoom 0.611×
const ZOOM_MIN = 0.55, ZOOM_MAX = 2.2;
const ZOOM_DUR = 0.6;          // A↔B/자동 전환 0.6초 smoothstep
const TAP_SLOP = 8;            // 이하로 움직이면 탭
const TAP_MAX_MS = 450;
const DOUBLE_TAP_MS = 320;
const DOUBLE_TAP_SLOP = 28;
const TAP_DELAY_MS = 240;      // 더블탭과 구분하기 위한 짧은 지연

const state = {
  ready: false,
  error: null,
  backend: "webgl2",
  weather: "day",
  weatherPrev: "day",
  wMix: 1,
  zoomMode: "A",               // 'A' | 'B' | 'auto' | 'manual'
  zoom: ZOOM_A,                // 1.0 = A안, 0.55 ~ 2.2
  zoomTarget: ZOOM_A,
  zoomFrom: ZOOM_A,
  zoomAnimT: ZOOM_DUR,
  zoomAnimDur: ZOOM_DUR,
  camX: 0, camY: 0,            // 카메라 중심 (world m)
  time: 0,
  paused: false,
  frames: 0,
  ring: [],
  lastMs: 16.7,
  pxPerM: PX_A,
  atlasSource: "placeholder",
  aim: null,                   // null | 'grenade' | 'mortar'
  lastTap: null,
  pendingTap: null,
};

const sim = new Sim();
let atlas = null;
let renderer = null;
let backend2d = false;

// ---------------------------------------------------------------- 값 노이즈 (카메라 트라우마²)
function hash1(n) {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return (s - Math.floor(s)) * 2 - 1;
}
function vnoise(x, seed) {
  const i = Math.floor(x), f = x - i;
  const a = hash1(i + seed * 13.7), b = hash1(i + 1 + seed * 13.7);
  const u = f * f * (3 - 2 * f);
  return a + (b - a) * u;
}
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// ---------------------------------------------------------------- 날씨 보간
function mixWeather() {
  const A = WEATHER[state.weatherPrev], B = WEATHER[state.weather];
  const k = state.wMix * state.wMix * (3 - 2 * state.wMix);
  const p = {};
  for (const key of ["rain", "cloud", "vig", "grain", "fog", "lightPre", "lightPost", "bloom", "night"]) {
    p[key] = A[key] + (B[key] - A[key]) * k;
  }
  p.fogColor = [0, 1, 2].map((i) => A.fogColor[i] + (B.fogColor[i] - A.fogColor[i]) * k);
  // M2.5 환경 틴트(vertex color 곱) — 낮 [0.96,0.94,0.88] · 비 [0.82,0.86,0.86] · 밤 [0.45,0.50,0.60]
  const eA = A.envTint || [1, 1, 1], eB = B.envTint || [1, 1, 1];
  p.envTint = [0, 1, 2].map((i) => eA[i] + (eB[i] - eA[i]) * k);
  return {
    prev: state.weatherPrev, cur: state.weather, lutMix: k, params: p,
    rainAmt: p.rain, wetAmt: p.rain, nightAmt: p.night, cloudAmt: p.cloud, envTint: p.envTint,
  };
}

// ---------------------------------------------------------------- 날씨 · 줌 상태 전환
function setWeather(w) {
  if (!WEATHER[w] || w === state.weather) { syncButtons(); return; }
  state.weatherPrev = state.weather;
  state.weather = w;
  state.wMix = 0;
  syncButtons();
}

function autoTargetZoom() {
  // 자동줌: 교전(웨이브 적 생존) 시 B안까지 줌아웃, 정리되면 A안
  return sim.combat ? ZOOM_B : ZOOM_A;
}

function startZoomAnim(target, dur = ZOOM_DUR) {
  state.zoomFrom = state.zoom;
  state.zoomTarget = target;
  state.zoomAnimT = 0;
  state.zoomAnimDur = dur;
}

function setZoomMode(z) {
  if (!["A", "B", "auto", "manual"].includes(z)) return;
  if (z === "manual") {
    state.zoomMode = "manual";
    state.zoomTarget = state.zoom; state.zoomFrom = state.zoom; state.zoomAnimT = state.zoomAnimDur;
    syncButtons();
    return;
  }
  state.zoomMode = z;
  if (z === "A" || z === "B") { state.camX = 0; state.camY = 0; }
  startZoomAnim(z === "A" ? ZOOM_A : z === "B" ? ZOOM_B : autoTargetZoom(), ZOOM_DUR);
  syncButtons();
}

function snapZoom() {
  if (state.zoomMode === "manual") { state.zoomTarget = state.zoom; state.zoomFrom = state.zoom; state.zoomAnimT = state.zoomAnimDur; clampCam(); return; }
  const t = state.zoomMode === "A" ? ZOOM_A : state.zoomMode === "B" ? ZOOM_B : autoTargetZoom();
  state.zoom = t; state.zoomTarget = t; state.zoomFrom = t; state.zoomAnimT = state.zoomAnimDur;
  state.pxPerM = PX_A * state.zoom;
  clampCam();
}

// 더블탭 → 기본 A안(40px) · 카메라 중앙 복귀
function resetView(instant = false) {
  state.zoomMode = "A";
  state.camX = 0; state.camY = 0;
  if (instant) {
    state.zoom = ZOOM_A; state.zoomTarget = ZOOM_A; state.zoomFrom = ZOOM_A;
    state.zoomAnimT = ZOOM_DUR; state.zoomAnimDur = ZOOM_DUR;
    state.pxPerM = PX_A * state.zoom;
    clampCam();
  } else {
    startZoomAnim(ZOOM_A, 0.24);
  }
  syncButtons();
}

function clampCam() {
  const S = PX_A * state.zoom;
  const halfW = (canvas.clientWidth || 390) / 2 / S;
  const halfH = (canvas.clientHeight || 844) / 2 / (S * SIN50);
  const maxX = Math.max(0, WORLD_W / 2 - halfW);
  const maxY = Math.max(0, WORLD_H / 2 - halfH);
  state.camX = clamp(state.camX, -maxX, maxX);
  state.camY = clamp(state.camY, -maxY, maxY);
}

// 커서/손가락 중점 아래 월드 지점을 고정한 채 zoom 변경 (휠·핀치 공용 수학)
function pinchZoomAt(cx, cy, newZoom, switchManual = true) {
  const z = clamp(newZoom, ZOOM_MIN, ZOOM_MAX);
  const rect = canvas.getBoundingClientRect();
  const px = cx - rect.left - rect.width / 2, py = cy - rect.top - rect.height / 2;
  const wx = state.camX + px / state.pxPerM;
  const wy = state.camY + py / (state.pxPerM * SIN50);
  if (switchManual) {
    state.zoomMode = "manual";
    state.zoomTarget = z; state.zoomFrom = z; state.zoomAnimT = state.zoomAnimDur;
  }
  state.zoom = z;
  state.pxPerM = PX_A * z;
  state.camX = wx - px / state.pxPerM;
  state.camY = wy - py / (state.pxPerM * SIN50);
  clampCam();
  syncButtons();
  return z;
}

function syncButtons() {
  for (const b of el.weatherBtns) b.classList.toggle("on", b.dataset.w === state.weather);
  for (const b of el.zoomBtns) b.classList.toggle("on", b.dataset.z === state.zoomMode);
}

// ---------------------------------------------------------------- 화면 ↔ 월드 좌표
function screenToWorld(clientX, clientY) {
  const rect = canvas.getBoundingClientRect();
  const px = clientX - rect.left - rect.width / 2;
  const py = clientY - rect.top - rect.height / 2;
  return { x: state.camX + px / state.pxPerM, y: state.camY + py / (state.pxPerM * SIN50) };
}
function worldToScreen(x, y) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: rect.left + rect.width / 2 + (x - state.camX) * state.pxPerM,
    y: rect.top + rect.height / 2 + (y - state.camY) * state.pxPerM * SIN50,
  };
}

// ---------------------------------------------------------------- 카메라
function computeCam() {
  const tr = sim.trauma;
  const s = tr * tr;
  const t = state.time;
  return {
    x: state.camX,
    y: state.camY,
    S: state.pxPerM,
    shakeX: 6.0 * s * vnoise(t * 18, 1.3),
    shakeY: 6.0 * s * vnoise(t * 18, 7.7),
    shakeRot: (0.6 * Math.PI / 180) * s * vnoise(t * 15, 4.2),
  };
}

// ---------------------------------------------------------------- 프레임 갱신
function update(dt) {
  state.time += dt;
  if (state.wMix < 1) state.wMix = Math.min(1, state.wMix + dt / 0.35);

  // 줌 애니메이션: A/B/자동 모드만. 수동(manual)은 사용자가 정한 값을 유지
  if (state.zoomMode !== "manual") {
    const target = state.zoomMode === "A" ? ZOOM_A : state.zoomMode === "B" ? ZOOM_B : autoTargetZoom();
    if (target !== state.zoomTarget) startZoomAnim(target, ZOOM_DUR);
    if (state.zoomAnimT < state.zoomAnimDur) {
      state.zoomAnimT = Math.min(state.zoomAnimDur, state.zoomAnimT + dt);
      const u = state.zoomAnimT / state.zoomAnimDur;
      const e = u * u * (3 - 2 * u);
      state.zoom = state.zoomFrom + (state.zoomTarget - state.zoomFrom) * e;
    }
  }
  state.pxPerM = PX_A * state.zoom;
  clampCam();

  sim.update(dt, state.pxPerM);

  const wf = mixWeather();
  if (renderer && renderer._updateRain) renderer._updateRain(dt, wf.rainAmt);
}

function buildFrame(dt) {
  const wf = mixWeather();
  return {
    time: state.time,
    dt,
    cam: computeCam(),
    weather: wf,
    units: sim.units.map((u) => ({
      role: u.role, team: u.team, kind: u.kind,
      x: u.x, y: u.y, facing: u.facing,
      moving: u.moving, walkPhase: u.walkPhase, muzzleT: u.muzzleT,
      dead: !u.alive, deadAge: u.deadAge, hitT: u.hitT, alpha: u.alpha, tint: u.tint, scale: u.scale,
      selected: u.selected, barT: u.barT, hpFrac: u.maxHp > 0 ? u.hp / u.maxHp : 0,
    })),
    props: PROPS,
    particles: sim.particles,
    decals: sim.decals,
    lights: sim.lights,
    tracers: sim.tracers,
    markers: sim.getMarkers(),
  };
}

function renderOnce(dt) {
  if (!renderer) return;
  const frame = buildFrame(dt);
  state.lastFrame = frame;
  renderer.render(frame);
}

// ---------------------------------------------------------------- HUD
function avgMs() {
  if (!state.ring.length) return state.lastMs;
  let s = 0; for (const x of state.ring) s += x;
  return s / state.ring.length;
}
function p95Ms() {
  if (!state.ring.length) return state.lastMs;
  const a = [...state.ring].sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.floor(a.length * 0.95))];
}

let hudAcc = 0;
let lastHudAt = 0;
function updateHud(now) {
  const ms = avgMs();
  const fps = ms > 0 ? 1000 / ms : 0;
  const soldierPx = 1.75 * state.pxPerM * COS50;
  const zmode = state.zoomMode === "A" ? "A안" : state.zoomMode === "B" ? "B안"
    : state.zoomMode === "manual" ? "수동" : (sim.combat ? "자동→B안" : "자동→A안");
  el.perf.textContent = `FPS ${fps.toFixed(0)} · ${zmode} ${soldierPx.toFixed(0)}px · zoom ${state.zoom.toFixed(2)}×`;

  const c = sim.counts();
  el.gameLine.textContent = `웨이브 ${c.wave}${c.wave <= 3 ? "/3" : ""} · 처치 ${c.kills} · 점수 ${c.score} · 아군 ${c.alliesAlive}/${c.alliesTotal}`;
  const ctrl = Math.round(c.control);
  el.objFill.style.width = ctrl + "%";
  el.objLabel.textContent = ctrl < 35 ? `거점 위협 ${ctrl}%` : `거점 ${ctrl}%`;
  el.objRow.classList.toggle("threat", ctrl < 35);

  updateActionButtons();
  syncOverlay();
  lastHudAt = typeof now === "number" ? now : performance.now();
}
function refreshHudNow() { updateHud(performance.now()); }

function updateActionButtons() {
  const play = sim.phase === "play";
  const g = sim.cooldown.grenade, m = sim.cooldown.mortar, h = sim.cooldown.medic;
  const radio = sim.hasRadio(), medic = sim.hasMedic();

  el.btnGrenade.textContent = state.aim === "grenade" ? "수류탄 · 위치 탭…" : g > 0 ? `수류탄 ${g.toFixed(1)}s` : "수류탄";
  el.btnGrenade.classList.toggle("armed", state.aim === "grenade");
  el.btnGrenade.classList.toggle("cooling", g > 0 || !play);

  el.btnMortar.textContent = state.aim === "mortar" ? "박격포 · 위치 탭…" : m > 0 ? `박격포 ${m.toFixed(1)}s` : `박격포 ${radio ? "9s" : "14s"}`;
  el.btnMortar.classList.toggle("armed", state.aim === "mortar");
  el.btnMortar.classList.toggle("cooling", m > 0 || !play);

  el.btnMedic.textContent = !medic ? "응급치료 ✕" : h > 0 ? `응급치료 ${h.toFixed(1)}s` : "응급치료";
  el.btnMedic.classList.toggle("cooling", h > 0 || !medic || !play);
}

let overlayShownFor = null;
function syncOverlay() {
  const phase = sim.phase;
  if (phase === "play") {
    if (!el.overlay.hidden) el.overlay.hidden = true;
    overlayShownFor = null;
    return;
  }
  if (overlayShownFor === phase && !el.overlay.hidden) return;
  overlayShownFor = phase;
  if (phase === "victory") {
    el.overTitle.textContent = "승리 — 웨이브 3 클리어";
    el.overSub.textContent = `점수 ${sim.score} · 처치 ${sim.kills} · 아군 ${sim.counts().alliesAlive}/5 생존 — 계속 플레이하면 웨이브 4부터 이어집니다.`;
    el.btnContinue.hidden = false;
    el.btnContinue.textContent = `계속 플레이 (웨이브 ${sim.wave + 1})`;
  } else {
    el.overTitle.textContent = "분대 전멸 — 패배";
    el.overSub.textContent = `웨이브 ${sim.wave} · 점수 ${sim.score} · 처치 ${sim.kills} — 다시 시작하면 웨이브 1부터입니다.`;
    el.btnContinue.hidden = true;
  }
  el.overlay.hidden = false;
}

let hintTimer = null;
function flashHint(text) {
  if (state.aim) return;
  el.aimBanner.textContent = text;
  el.aimBanner.classList.add("show");
  clearTimeout(hintTimer);
  hintTimer = setTimeout(() => { if (!state.aim) el.aimBanner.classList.remove("show"); }, 1800);
}

// ---------------------------------------------------------------- 액션 버튼 (수류탄·박격포·응급치료)
function reasonText(r) {
  if (!r) return "";
  if (r.reason === "cooldown") return `준비 중 ${r.remain.toFixed(1)}초`;
  if (r.reason === "no_medic") return "의무병이 없습니다";
  if (r.reason === "no_allies") return "생존한 아군이 없습니다";
  if (r.reason === "full") return "회복이 필요한 아군이 없습니다";
  return "";
}

function clearAim() {
  state.aim = null;
  el.aimBanner.classList.remove("show");
  el.aimBanner.textContent = "";
}

function onAction(kind) {
  if (sim.phase !== "play") return;
  if (state.aim === kind) {
    // 같은 버튼을 다시 누르면: 가장 가까운 적(수류탄) / 적이 많은 곳(박격포)으로 즉시 시전
    clearAim();
    const t = kind === "grenade" ? sim.nearestEnemyPoint() : sim.bestMortarPoint();
    if (!t) { flashHint("목표로 삼을 적군이 없습니다"); refreshHudNow(); return; }
    const r = sim.applyCommand({ type: kind, x: t.x, y: t.y });
    if (!r.ok) flashHint(reasonText(r));
    else flashHint(kind === "grenade" ? "수류탄 투척!" : "박격포 요청! 1.6초 후 착탄");
    refreshHudNow();
    return;
  }
  const cd = kind === "grenade" ? sim.cooldown.grenade : sim.cooldown.mortar;
  if (cd > 0) { flashHint(kind === "grenade" ? `수류탄 준비 중 ${cd.toFixed(1)}초` : `박격포 준비 중 ${cd.toFixed(1)}초`); return; }
  state.aim = kind;
  el.aimBanner.textContent = kind === "grenade"
    ? "수류탄 — 목표 지점을 탭 (버튼을 다시 누르면 가장 가까운 적에게 투척 · 쿨 6초)"
    : `박격포 — 목표 지점을 탭 (버튼을 다시 누르면 적이 많은 곳에 포격 · 쿨 ${sim.hasRadio() ? "9" : "14"}초)`;
  el.aimBanner.classList.add("show");
  clearTimeout(hintTimer);
  updateActionButtons();
}

el.btnGrenade.addEventListener("click", () => onAction("grenade"));
el.btnMortar.addEventListener("click", () => onAction("mortar"));
el.btnMedic.addEventListener("click", () => {
  const r = sim.cmdMedicHeal();
  flashHint(r.ok ? `응급치료 — ${r.healed}명 회복` : reasonText(r));
  refreshHudNow();
});
el.btnRestart.addEventListener("click", () => restart());
el.btnContinue.addEventListener("click", () => {
  const r = sim.continuePlay();
  if (r.ok) {
    el.overlay.hidden = true;
    overlayShownFor = null;
    flashHint(`웨이브 ${sim.wave} 시작`);
    refreshHudNow();
  }
});

el.weatherBtns.forEach((b) => b.addEventListener("click", () => setWeather(b.dataset.w)));
el.zoomBtns.forEach((b) => b.addEventListener("click", () => setZoomMode(b.dataset.z)));

function restart() {
  sim.reset();
  state.aim = null;
  el.aimBanner.classList.remove("show");
  el.aimBanner.textContent = "";
  state.lastTap = null;
  cancelPendingTap();
  el.overlay.hidden = true;
  overlayShownFor = null;
  resetView(true);                 // 기본 A안(40px) · 카메라 중앙
  refreshHudNow();
}

// ---------------------------------------------------------------- 탭 처리
function cancelPendingTap() {
  if (state.pendingTap && state.pendingTap.timer) clearTimeout(state.pendingTap.timer);
  state.pendingTap = null;
}

function dispatchTap(cx, cy) {
  if (sim.phase !== "play") return;
  const wp = screenToWorld(cx, cy);
  const pick = sim.pickEnemyAt(wp.x, wp.y);
  if (state.aim === "grenade") {
    clearAim();
    const r = pick ? sim.cmdThrowGrenade(pick.x, pick.y) : sim.cmdThrowGrenade(wp.x, wp.y);
    if (!r.ok) flashHint(reasonText(r)); else flashHint("수류탄 투척! 1.0초 후 폭발");
    refreshHudNow();
    return;
  }
  if (state.aim === "mortar") {
    clearAim();
    const r = pick ? sim.cmdCallMortar(pick.x, pick.y) : sim.cmdCallMortar(wp.x, wp.y);
    if (!r.ok) flashHint(reasonText(r)); else flashHint("박격포 요청! 1.6초 후 착탄");
    refreshHudNow();
    return;
  }
  if (pick) { sim.cmdFocusTarget(pick.id); refreshHudNow(); return; }
  sim.cmdMoveSquad(wp.x, wp.y);
  refreshHudNow();
}

function handleTap(cx, cy) {
  const now = performance.now();
  const last = state.lastTap;
  if (last && now - last.t <= DOUBLE_TAP_MS && Math.hypot(cx - last.x, cy - last.y) <= DOUBLE_TAP_SLOP) {
    state.lastTap = null;
    cancelPendingTap();
    resetView(false);              // 더블탭 → 기본 A안(40px) 복귀
    flashHint("기본 시야(A안 40px) 복귀");
    return;
  }
  state.lastTap = { t: now, x: cx, y: cy };
  cancelPendingTap();
  state.pendingTap = {
    x: cx, y: cy,
    timer: setTimeout(() => {
      const p = state.pendingTap;
      state.pendingTap = null;
      if (p) dispatchTap(p.x, p.y);
    }, TAP_DELAY_MS),
  };
}

// ---------------------------------------------------------------- 포인터 입력: 핀치 줌 · 팬 · 탭
const pointers = new Map();     // pointerId → {x, y}
let gesture = null;             // {type:'down'|'pinch', ...}

function startPinch() {
  const pts = [...pointers.entries()].slice(0, 2);
  const a = pts[0][1], b = pts[1][1];
  const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
  const rect = canvas.getBoundingClientRect();
  const px = mx - rect.left - rect.width / 2, py = my - rect.top - rect.height / 2;
  // 두 번째 손가락이 닿는 즉시 수동 줌으로 전환 — 자동줌이 확대/축소를 방해하지 않게
  state.zoomMode = "manual";
  state.zoomTarget = state.zoom; state.zoomFrom = state.zoom; state.zoomAnimT = state.zoomAnimDur;
  state.pxPerM = PX_A * state.zoom;
  gesture = {
    type: "pinch",
    ids: [pts[0][0], pts[1][0]],
    d0: Math.max(10, Math.hypot(a.x - b.x, a.y - b.y)),
    z0: state.zoom,
    wx: state.camX + px / state.pxPerM,
    wy: state.camY + py / (state.pxPerM * SIN50),
  };
  syncButtons();
}

canvas.addEventListener("pointerdown", (e) => {
  if (e.pointerType === "mouse" && e.button !== 0) return;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  try { canvas.setPointerCapture(e.pointerId); } catch (_) { /* 합성 이벤트 등 캡처 불가 */ }
  if (pointers.size === 1) {
    gesture = {
      type: "down", id: e.pointerId,
      x0: e.clientX, y0: e.clientY, t0: performance.now(),
      camX0: state.camX, camY0: state.camY,
      moved: false, panning: false,
    };
  } else if (pointers.size === 2) {
    cancelPendingTap();
    startPinch();
  }
});

window.addEventListener("pointermove", (e) => {
  if (!pointers.has(e.pointerId)) return;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  if (gesture && gesture.type === "pinch") {
    const a = pointers.get(gesture.ids[0]), b = pointers.get(gesture.ids[1]);
    if (!a || !b) return;
    const d = Math.max(10, Math.hypot(a.x - b.x, a.y - b.y));
    const z = clamp(gesture.z0 * (d / gesture.d0), ZOOM_MIN, ZOOM_MAX);
    state.zoom = z;
    state.pxPerM = PX_A * z;
    const rect = canvas.getBoundingClientRect();
    const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
    const px = mx - rect.left - rect.width / 2, py = my - rect.top - rect.height / 2;
    state.camX = gesture.wx - px / state.pxPerM;
    state.camY = gesture.wy - py / (state.pxPerM * SIN50);
    clampCam();
    if (e.cancelable) e.preventDefault();
    return;
  }

  if (gesture && gesture.type === "down" && e.pointerId === gesture.id) {
    const dx = e.clientX - gesture.x0, dy = e.clientY - gesture.y0;
    if (!gesture.panning && Math.hypot(dx, dy) > TAP_SLOP) { gesture.panning = true; gesture.moved = true; }
    if (gesture.panning) {
      state.camX = gesture.camX0 - dx / state.pxPerM;
      state.camY = gesture.camY0 - dy / (state.pxPerM * SIN50);
      clampCam();
      if (e.cancelable) e.preventDefault();
    }
  }
}, { passive: false });

function onPointerEnd(e) {
  if (!pointers.has(e.pointerId)) return;
  const p = pointers.get(e.pointerId);
  pointers.delete(e.pointerId);

  if (gesture && gesture.type === "pinch") {
    if (pointers.size === 1) {
      // 한 손가락만 남으면 탭 없이 그대로 팬 계속
      const [id, q] = [...pointers.entries()][0];
      gesture = { type: "down", id, x0: q.x, y0: q.y, t0: 0, camX0: state.camX, camY0: state.camY, moved: true, panning: true };
    } else if (pointers.size === 0) {
      gesture = null;
    }
    return;
  }

  if (gesture && gesture.type === "down" && e.pointerId === gesture.id) {
    const dur = performance.now() - gesture.t0;
    const dist = Math.hypot((p ? p.x : e.clientX) - gesture.x0, (p ? p.y : e.clientY) - gesture.y0);
    const isTap = !gesture.moved && dur <= TAP_MAX_MS && dist <= TAP_SLOP;
    gesture = null;
    if (isTap) handleTap(e.clientX, e.clientY);
  }
}
window.addEventListener("pointerup", onPointerEnd);
window.addEventListener("pointercancel", onPointerEnd);

// 마우스 휠 확대/축소 (커서 아래 지점 고정)
canvas.addEventListener("wheel", (e) => {
  e.preventDefault();
  const k = Math.exp(-e.deltaY * 0.0016);
  pinchZoomAt(e.clientX, e.clientY, state.zoom * k, true);
}, { passive: false });

// iOS Safari 기본 페이지 줌·제스처 방지
["gesturestart", "gesturechange", "gestureend"].forEach((t) => {
  document.addEventListener(t, (e) => e.preventDefault(), { passive: false });
});
canvas.addEventListener("touchmove", (e) => { if (e.cancelable) e.preventDefault(); }, { passive: false });
document.addEventListener("dblclick", (e) => e.preventDefault(), { passive: false });
canvas.addEventListener("contextmenu", (e) => e.preventDefault());

// ---------------------------------------------------------------- 루프
let lastNow = 0;
function loop(now) {
  if (!lastNow) lastNow = now;
  let dt = (now - lastNow) / 1000;
  lastNow = now;
  if (!(dt > 0)) dt = 1 / 60;
  if (dt > 0.1) dt = 0.1;
  state.lastMs = dt * 1000;
  state.ring.push(dt * 1000);
  if (state.ring.length > 90) state.ring.shift();
  state.frames++;

  if (!state.paused) {
    let remain = dt;
    while (remain > 0) {
      const step = Math.min(0.05, remain);
      update(step);
      remain -= step;
    }
    renderOnce(dt);
  } else {
    renderOnce(0);
  }
  if (now - lastHudAt > 150) updateHud(now);
  requestAnimationFrame(loop);
}

// 테스트/디버그용 고정 스텝 진행
function advance(sec) {
  const n = Math.max(0, Math.round(sec * 60));
  for (let i = 0; i < n; i++) update(1 / 60);
  renderOnce(0);
  updateHud(performance.now());
}

// ---------------------------------------------------------------- 시작
async function init() {
  const M2 = (window.__M2 = window.__M2 || {});
  M2.state = state;
  M2.sim = sim;
  M2.world = { W: WORLD_W, H: WORLD_H, PX_A, ZOOM_MIN, ZOOM_MAX, ZOOM_A, ZOOM_B };
  M2.setWeather = setWeather;
  M2.setZoomMode = setZoomMode;
  M2.snapZoom = snapZoom;
  M2.resetView = resetView;
  M2.restart = restart;
  M2.pinchZoomAt = pinchZoomAt;
  M2.advance = advance;
  M2.pause = (p) => { state.paused = !!p; };
  M2.screenToWorld = screenToWorld;
  M2.worldToScreen = worldToScreen;
  M2.dispatchTapClient = dispatchTap;
  M2.onAction = onAction;
  M2.cmdMoveSquad = (x, y) => sim.cmdMoveSquad(x, y);
  M2.cmdFocusTarget = (id) => sim.cmdFocusTarget(id);
  M2.cmdThrowGrenade = (x, y) => sim.cmdThrowGrenade(x, y);
  M2.cmdCallMortar = (x, y) => sim.cmdCallMortar(x, y);
  M2.cmdMedicHeal = () => sim.cmdMedicHeal();
  M2.forceExplosion = (x, y) => sim.explode(x === undefined ? 3.2 : x, y === undefined ? 9.4 : y, "grenade");
  M2.getStats = () => {
    const info = renderer ? renderer.info() : {};
    return {
      ready: state.ready,
      error: state.error,
      backend: state.backend,
      ...info,
      atlas: {
        source: atlas ? atlas.source : null,
        mode: atlas ? atlas.mode : null,
        isBlender: atlas ? atlas.isBlender : null,
        roles: atlas ? atlas.manifest.roles.length : 0,
        frames: atlas ? atlas.manifest.frames : null,
      },
      weather: state.weather,
      weatherPrev: state.weatherPrev,
      wMix: state.wMix,
      zoomMode: state.zoomMode,
      zoom: state.zoom,
      zoomTarget: state.zoomTarget,
      pxPerM: state.pxPerM,
      soldierCssPx: 1.75 * state.pxPerM * COS50,
      camX: state.camX, camY: state.camY, cam: [state.camX, state.camY],
      time: state.time,
      aim: state.aim,
      phase: sim.phase,
      wave: sim.wave,
      score: sim.score,
      kills: sim.kills,
      objective: { ...sim.objective },
      cooldown: { ...sim.cooldown },
      grenades: sim.grenades.length,
      mortarCalls: sim.mortarCalls.length,
      focusId: sim.focusId,
      combat: sim.combat,
      counts: sim.counts(),
      tracers: sim.tracers.length,
      particles: sim.particles.length,
      lights: sim.lights.length,
      markers: sim.getMarkers().length,
      trauma: sim.trauma,
      simStats: { ...sim.stats, commands: { ...sim.stats.commands } },
      avgMs: avgMs(),
      p95Ms: p95Ms(),
      fps: 1000 / Math.max(0.001, avgMs()),
      frames: state.frames,
      paused: state.paused,
      overlayVisible: !el.overlay.hidden,
      canvas: [canvas.width, canvas.height],
      css: [canvas.clientWidth, canvas.clientHeight],
      dpr: window.devicePixelRatio || 1,
    };
  };
  window.__M1 = M2;   // 이전 이름 호환

  try {
    atlas = await loadAtlas("assets/sprites/");
    state.atlasSource = atlas.source;
    const images = {
      bg: await loadImage("assets/bg_crossroads.png"),
      lut: {
        day: await loadImage("assets/lut_day.png"),
        rain: await loadImage("assets/lut_rain.png"),
        night: await loadImage("assets/lut_night.png"),
      },
    };

    try {
      renderer = new Renderer(canvas, atlas, images);
      backend2d = false;
      state.backend = "webgl2";
    } catch (e) {
      console.warn("[M2] WebGL2 초기화 실패 → Canvas2D 폴백:", e && e.message);
      renderer = new Fallback2D(canvas, atlas, images);
      backend2d = true;
      state.backend = "canvas2d";
    }
    M2.renderer = renderer;

    // HUD 배지: 아틀라스 출처를 정직하게 표기
    if (atlas.isBlender) {
      el.badge.textContent = "Blender 아틀라스 렌더 적용됨";
      el.badge.classList.add("blender");
    } else if (atlas.source === "ai") {
      el.badge.textContent = "AI 실사 스프라이트 · Blender 최종 교체 전" + (backend2d ? " · Canvas2D 폴백" : "");
    } else {
      el.badge.textContent = "임시 스프라이트 · 플레이스홀더" + (backend2d ? " · Canvas2D 폴백" : "");
    }

    window.addEventListener("resize", () => {
      if (renderer && renderer.resize) renderer.resize(true);
    });

    syncButtons();
    refreshHudNow();
    state.ready = true;
    M2.ready = true;
    requestAnimationFrame(loop);
  } catch (e) {
    state.error = String(e && e.stack ? e.stack : e);
    el.perf.textContent = "초기화 오류: " + (e && e.message ? e.message : e);
    console.error("[M2] init error:", e);
  }
}

init();
