// 붉은 전선 M3 — 대형 오픈맵(120×120m) 진입점 (핀치 줌 0.35×~2.2× · 미니맵 · 증원/건설 · 지프 · HUD · 루프)
//
// 입력 요약
//   · 두 손가락 핀치: 0.35×~2.2× (0.35× = 120m 전장 전체 조감, 2.2× = 병사 디테일 40px/m), 즉시 수동 줌
//   · 한 손가락 드래그: 카메라 이동(경계 클램프) · 마우스 휠: 커서 기준 확대/축소
//   · 더블탭: 현재 아군 분대로 복귀 (기본 1.6× 전술 시야)
//   · 땅 짧게 탭: 분대 이동 / 적 탭: 집중 사격 / 지프 탭: 지프 선택 → 목적지 탭(도로 주행)
//   · 미니맵(우상단 96×96): 탭 → 카메라 즉시 점프 · ⤢ → 확대 미니맵
//   · 하단: 수류탄 · 박격포 · 응급치료 · 증원/건설(드로어) · 지프

import { loadAtlas, loadImage } from "./atlas.js";
import { Renderer, WEATHER, SIN50, COS50, WORLD_W, WORLD_H } from "./renderer.js";
import { Sim, RESPAWN_DELAY, SPAWN_QUEUE, SANDBAG_HP, HASH_CELL, HASH_MAX_RANGE, FSM_STATES, AI_TICK_HZ, JEEP_CAPACITY, M4C, CHARGE, SMOKE, MOTION } from "./sim.js";
import {
  OBJECTIVES, SQUAD_MAX, SANDBAG_MAX, CP_START, REINFORCE, MAP_SCALE, ALLY_TOTAL, AXIS_TOTAL, BATTALION_SIZE,
  SHOP_ITEMS, SHOP_BY_KEY, FLARE, AIRSTRIKE, JEEP, TENT, FORT, MORTAR_COST, HQ_PASSIVE, CP_CAPTURE,
  KILL_PERSONAL, KILL_HQ, STAMINA_DRAIN_S, EXHAUST_S, MONEY_START,
} from "./config.js";
import { audio, AUDIO_CAPS, AUDIO_MIN_GAP_MS, AUDIO_RANGE_M, SOUND_KINDS } from "./audio.js";
import { Fallback2D } from "./fallback2d.js";

const canvas = document.getElementById("gl");
const $ = (id) => document.getElementById(id);
const el = {
  badge: $("badge"),
  perf: $("perfRow"),
  gameLine: $("gameLine"),
  respawnLine: $("respawnLine"),
  staminaLine: $("staminaLine"),
  respawnTags: $("respawnTags"),
  btnMute: $("btnMute"),
  objChips: $("objChips"),
  weatherBtns: [...document.querySelectorAll("#weatherRow button[data-w]")],
  zoomBtns: [...document.querySelectorAll("#zoomRow button")],
  minimap: $("minimap"),
  miniExpand: $("miniExpand"),
  miniBigWrap: $("miniBigWrap"),
  miniBig: $("miniBig"),
  btnGrenade: $("btnGrenade"),
  btnMortar: $("btnMortar"),
  btnFlare: $("btnFlare"),
  btnAirstrike: $("btnAirstrike"),
  btnMedic: $("btnMedic"),
  btnCharge: $("btnCharge"),
  btnSmoke: $("btnSmoke"),
  frontBar: $("frontBar"),
  frontFill: $("frontFill"),
  frontPct: $("frontPct"),
  killFeed: $("killFeed"),
  banner: $("banner"),
  bannerText: $("bannerText"),
  btnReinforce: $("btnReinforce"),
  btnShop: $("btnShop"),
  btnJeep: $("btnJeep"),
  aimBanner: $("aimBanner"),
  jeepBar: $("jeepBar"),
  jeepInfo: $("jeepInfo"),
  btnBoard: $("btnBoard"),
  btnUnboard: $("btnUnboard"),
  btnJeepExit: $("btnJeepExit"),
  drawer: $("drawer"),
  drawerCP: $("drawerCP"),
  drawerNewCost: $("drawerNewCost"),
  drawerClose: $("drawerClose"),
  drawerCards: [...document.querySelectorAll("#drawerGrid button")],
  shop: $("shop"),
  shopMoney: $("shopMoney"),
  shopBadge: $("shopBadge"),
  shopClose: $("shopClose"),
  shopCards: [...document.querySelectorAll("#shopGrid button")],
  overlay: $("overlay"),
  overTitle: $("overTitle"),
  overSub: $("overSub"),
  btnContinue: $("btnContinue"),
  btnRestart: $("btnRestart"),
};

// ---------------------------------------------------------------- 줌 모델 (0.35× ~ 2.2×)
// 0.35× = 화면 폭에 120m 전장이 꼭 들어오는 '전장 조감' 배율(기기 화면 크기에 맞춰 자동)
// 2.2×  = 40 CSS px/m (M2.5 A안과 같은 병사 ≈ 40~45px 디테일)
const ZOOM_MIN = 0.35, ZOOM_MAX = 2.2, ZOOM_DEFAULT = 1.6;
const ZOOM_PRESETS = { min: ZOOM_MIN, mid: ZOOM_DEFAULT, max: ZOOM_MAX };
const PX_AT_MAX = 40;
const ZOOM_DUR = 0.35;
const TAP_SLOP = 8;
const TAP_MAX_MS = 450;
const DOUBLE_TAP_MS = 320;
const DOUBLE_TAP_SLOP = 28;
const TAP_DELAY_MS = 240;

function fitScale() {
  const vw = canvas.clientWidth || window.innerWidth || 390;
  const vh = canvas.clientHeight || window.innerHeight || 844;
  return Math.min(vw / WORLD_W, vh / (WORLD_H * SIN50));
}
function scaleForZoom(z) {
  const sMin = fitScale(), sMax = PX_AT_MAX;
  const t = clamp((z - ZOOM_MIN) / (ZOOM_MAX - ZOOM_MIN), 0, 1);
  return sMin * Math.pow(sMax / sMin, t);
}

const state = {
  ready: false,
  error: null,
  backend: "webgl2",
  weather: "day",
  weatherPrev: "day",
  wMix: 1,
  zoom: ZOOM_DEFAULT,
  zoomTarget: ZOOM_DEFAULT,
  zoomFrom: ZOOM_DEFAULT,
  zoomAnimT: ZOOM_DUR,
  zoomAnimDur: ZOOM_DUR,
  zoomAnimating: false,
  zoomAnimCenter: null,
  camX: 0,
  camY: 46,
  time: 0,
  paused: false,
  frames: 0,
  ring: [],
  lastMs: 16.7,
  pxPerM: 17.7,
  atlasSource: "placeholder",
  aim: null,                 // null | 'grenade' | 'mortar' | 'flare' | 'airstrike' | 'reinforce' | 'jeep'
  reinforceKind: null,
  drawerOpen: false,
  shopOpen: false,
  miniExpanded: false,
  lastTap: null,
  pendingTap: null,
  needsRender: false,
  tickRing: [],
  frontHist: [],
};

const sim = new Sim();
let atlas = null;
let renderer = null;
let bgImage = null;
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
  const eA = A.envTint || [1, 1, 1], eB = B.envTint || [1, 1, 1];
  p.envTint = [0, 1, 2].map((i) => eA[i] + (eB[i] - eA[i]) * k);
  return {
    prev: state.weatherPrev, cur: state.weather, lutMix: k, params: p,
    rainAmt: p.rain, wetAmt: p.rain, nightAmt: p.night, cloudAmt: p.cloud, envTint: p.envTint,
  };
}

function setWeather(w) {
  if (!WEATHER[w] || w === state.weather) { syncButtons(); return; }
  state.weatherPrev = state.weather;
  state.weather = w;
  state.wMix = 0;
  syncButtons();
}

// ---------------------------------------------------------------- 줌·카메라
function startZoomAnim(target, dur = ZOOM_DUR, center = null) {
  state.zoomFrom = state.zoom;
  state.zoomTarget = target;
  state.zoomAnimT = 0;
  state.zoomAnimDur = dur;
  state.zoomAnimating = true;
  state.zoomAnimCenter = center;
}

function setZoomPreset(name) {
  const target = ZOOM_PRESETS[name];
  if (target === undefined) return;
  let center;
  if (name === "min") {
    // 전망: 전장 전체가 보이도록 카메라 중앙
    center = { x: 0, y: 0 };
  } else if (state.zoom <= 0.45) {
    // 조감 상태에서 확대 시작 → 분대 중심으로
    const c = sim.allyCentroid();
    center = { x: c.x, y: c.y };
  } else {
    center = { x: state.camX, y: state.camY };
  }
  startZoomAnim(target, ZOOM_DUR, center);
  syncZoomButtons();
}

function resetView(instant = false) {
  // 더블탭 → 현재 아군 분대로 복귀 (기본 1.6× 전술 시야)
  const c = sim.allyCentroid();
  state.camX = c.x; state.camY = c.y;
  if (instant) {
    state.zoom = ZOOM_DEFAULT; state.zoomTarget = ZOOM_DEFAULT; state.zoomFrom = ZOOM_DEFAULT;
    state.zoomAnimating = false; state.zoomAnimCenter = null;
    state.pxPerM = scaleForZoom(state.zoom);
    clampCam();
  } else {
    startZoomAnim(ZOOM_DEFAULT, 0.24, { x: c.x, y: c.y });
  }
  syncZoomButtons();
}

function clampCam() {
  const S = state.pxPerM;
  const vw = canvas.clientWidth || 390, vh = canvas.clientHeight || 844;
  const halfW = vw / 2 / S;
  const halfH = vh / 2 / (S * SIN50);
  const maxX = Math.max(0, WORLD_W / 2 - halfW);
  const maxY = Math.max(0, WORLD_H / 2 - halfH);
  state.camX = clamp(state.camX, -maxX, maxX);
  state.camY = clamp(state.camY, -maxY, maxY);
}

// 손가락/커서 중점 아래 월드 지점을 고정한 채 zoom 변경
function pinchZoomAt(cx, cy, newZoom) {
  const z = clamp(newZoom, ZOOM_MIN, ZOOM_MAX);
  const rect = canvas.getBoundingClientRect();
  const px = cx - rect.left - rect.width / 2, py = cy - rect.top - rect.height / 2;
  const wx = state.camX + px / state.pxPerM;
  const wy = state.camY + py / (state.pxPerM * SIN50);
  state.zoom = z; state.zoomTarget = z; state.zoomFrom = z;
  state.zoomAnimating = false; state.zoomAnimCenter = null;
  state.pxPerM = scaleForZoom(z);
  state.camX = wx - px / state.pxPerM;
  state.camY = wy - py / (state.pxPerM * SIN50);
  clampCam();
  syncZoomButtons();
  return z;
}

function syncZoomButtons() {
  let active = null;
  if (Math.abs(state.zoom - ZOOM_MIN) < 0.03) active = "min";
  else if (Math.abs(state.zoom - ZOOM_MAX) < 0.03) active = "max";
  else if (Math.abs(state.zoom - ZOOM_DEFAULT) < 0.04) active = "mid";
  for (const b of el.zoomBtns) b.classList.toggle("on", b.dataset.z === active);
}
function syncButtons() {
  for (const b of el.weatherBtns) b.classList.toggle("on", b.dataset.w === state.weather);
  syncZoomButtons();
}

function jumpCam(wx, wy) {
  state.camX = wx; state.camY = wy;
  clampCam();
  if (state.zoomAnimating) { state.zoomTarget = state.zoom; state.zoomAnimating = false; state.zoomAnimCenter = null; }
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

  if (state.zoomAnimating) {
    state.zoomAnimT = Math.min(state.zoomAnimDur, state.zoomAnimT + dt);
    const u = state.zoomAnimDur > 0 ? state.zoomAnimT / state.zoomAnimDur : 1;
    const e = u * u * (3 - 2 * u);
    state.zoom = state.zoomFrom + (state.zoomTarget - state.zoomFrom) * e;
    if (state.zoomAnimCenter) { state.camX = state.zoomAnimCenter.x; state.camY = state.zoomAnimCenter.y; }
    if (state.zoomAnimT >= state.zoomAnimDur) { state.zoomAnimating = false; state.zoomAnimCenter = null; }
  }
  state.pxPerM = scaleForZoom(state.zoom);
  clampCam();

  const wf = mixWeather();
  sim.night = wf.nightAmt;
  const t0 = (typeof performance !== "undefined" ? performance.now() : 0);
  sim.update(dt, state.pxPerM);
  if (t0) {
    state.tickRing.push(performance.now() - t0);
    if (state.tickRing.length > 120) state.tickRing.shift();
  }

  if (renderer && renderer._updateRain) renderer._updateRain(dt, wf.rainAmt);
  // M4-A 사운드: sim 이벤트 큐 소비 + 리스너(카메라 중심)·날씨·지프 엔진 루프 갱신
  drainSfx();
  audio.setListener(state.camX, state.camY);
  audio.setWeather(state.weather, wf.rainAmt, wf.nightAmt);
  audio.setEngine(sim.jeep.speed, sim.jeep.moving);
  audio.frame();
}

function drainSfx() {
  if (!sim.sfx.length) return;
  const evs = sim.sfx.splice(0);
  for (const ev of evs) audio.play(ev.kind, ev.x, ev.y, ev.vol !== undefined ? { vol: ev.vol } : undefined);
}

function buildFrame(dt) {
  const wf = mixWeather();
  const props = [{
    key: "jeep", x: sim.jeep.x, y: sim.jeep.y,
    angleDeg: -sim.jeep.heading * 180 / Math.PI,
    heading: sim.jeep.heading,
    xScale: 0.95, tint: [1, 1, 1],
  }];
  for (const s of sim.sandbags) {
    const building = s.build !== undefined && s.build < 1;
    const k = s.maxHp > 0 ? Math.max(0, Math.min(1, s.hp / s.maxHp)) : 1;
    const hitK = s.hitT > 0 ? s.hitT / 0.12 : 0;
    props.push({
      key: "sandbag", x: s.x + (hitK ? (Math.random() - 0.5) * 0.14 : 0), y: s.y,
      worldW: building ? 1.9 * (0.55 + 0.45 * s.build) : 1.9 * (1 - 0.07 * (1 - k)),
      tint: building ? [0.72, 0.68, 0.58] : [0.50 + 0.50 * k, 0.50 + 0.50 * k, 0.48 + 0.52 * k],
      hpFrac: building ? s.build : k, barT: building ? 1 : (s.barT || 0), team: 2,
    });
  }
  // M4-B 야전 텐트 3단계 (0 뼈대 · 1 반완성 · 2 완성) — 팀별 색 스프라이트
  for (const t of sim.tents) {
    const stage = t.build >= 1 ? 2 : t.build >= 0.5 ? 1 : 0;
    const k = t.maxHp > 0 ? Math.max(0, Math.min(1, t.hp / t.maxHp)) : 1;
    const hitK = t.hitT > 0 ? t.hitT / 0.12 : 0;
    props.push({
      key: `tent_${t.team === 0 ? "ally" : "axis"}_${stage}`,
      x: t.x + (hitK ? (Math.random() - 0.5) * 0.12 : 0), y: t.y, worldW: 3.2,
      tint: stage < 2 ? [0.80 + 0.20 * t.build, 0.80 + 0.20 * t.build, 0.78 + 0.18 * t.build]
        : (hitK ? [1.25, 1.14, 1.04] : [1, 1, 1]),
      hpFrac: stage < 2 ? Math.max(0, Math.min(1, t.build)) : k, barT: stage < 2 ? 1 : (t.barT || 0), team: t.team,
    });
  }
  const flares = sim.flares.map((f) => {
    const k = f.t < f.rise ? f.t / f.rise : f.t > f.life - 1.5 ? Math.max(0, (f.life - f.t) / 1.5) : 1;
    return { x: f.x, y: f.y, t: f.t, rise: f.rise, r: f.r, k };
  });
  const planes = [];
  for (const a of sim.airstrikes) {
    if (a.t >= a.warn) planes.push({ x: a.px, y: a.py, z: a.alt, heading: Math.atan2(a.uy, a.ux) });
  }
  return {
    time: state.time,
    dt,
    cam: computeCam(),
    weather: { ...wf, flareAmt: sim.flareAmount() },
    flares,
    planes,
    units: sim.units.map((u) => ({
      role: u.role, team: u.team, kind: u.kind,
      x: u.x, y: u.y, facing: u.facing,
      moving: u.moving, walkPhase: u.walkPhase, muzzleT: u.muzzleT,
      dead: !u.alive, deadAge: u.deadAge, hitT: u.hitT, alpha: u.alpha, tint: u.tint, scale: u.scale,
      selected: u.selected, barT: u.barT, hpFrac: u.maxHp > 0 ? u.hp / u.maxHp : 0,
      inJeep: u.inJeep,
      // M4-C 모션
      recoilT: u.recoilT, crouch: u.crouch, dir8: u.dir8, deathDir: u.deathDir,
    })),
    props,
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
let lastChipsHtml = "";
function updateHud(now) {
  const ms = avgMs();
  const fps = ms > 0 ? 1000 / ms : 0;
  el.perf.textContent = `FPS ${fps.toFixed(0)} · ${state.zoom.toFixed(2)}× · ${state.pxPerM.toFixed(1)}px/m · +${sim.cpRate().toFixed(1)}/s`;

  const c = sim.counts();
  // M4-B: 본진 자금(🏛 CP) vs 개인 돈(👛 $) 분리 표시 · 100 대 100
  el.gameLine.innerHTML = `<span class="hudCp">🏛 CP ${c.cp}</span> · <span class="hudMoney">👛 $${c.money}</span> · 분대 ${c.squadAlive}/${SQUAD_MAX}`;
  el.respawnLine.textContent = `아군 ${c.alliesAlive}/${ALLY_TOTAL} : 적 ${c.enemiesAlive}/${AXIS_TOTAL} · 새 병사 2 CP`;

  // M4-A 리스폰 대기열 + M4-B 보병 스태미나·탈진 HUD
  let qAlly = 0, qMin = 99;
  for (const e of sim.respawnQueue) {
    if (e.team !== 0 || e.squad === false) continue;
    qAlly++;
    const t = e.ready ? 0 : e.t;
    if (t < qMin) qMin = t;
  }
  let stSum = 0, stN = 0, exN = 0, exMin = 99;
  for (const u of sim.units) {
    if (u.team !== 0 || !u.alive || !u.squad) continue;
    stSum += u.stamina; stN++;
    if (u.exhausted) { exN++; if (u.exhT < exMin) exMin = u.exhT; }
  }
  const stPct = stN ? Math.round(stSum / stN) : 0;
  el.staminaLine.textContent = `스태미나 ${stPct}%` + (exN ? ` · 탈진 ${exN}명 ${exMin.toFixed(1)}s` : ``) + (qAlly ? ` · 리스폰 대기 ${qAlly} · ${qMin.toFixed(1)}s` : ` · 리스폰 0`);
  el.staminaLine.classList.toggle("exhausted", exN > 0);
  updateRespawnTags();

  // 거점 칩 5개
  let html = "";
  for (const o of sim.objectives) {
    const pct = Math.round(Math.abs(o.claim));
    const cls = o.owner === 0 ? "ally" : o.owner === 1 ? "axis" : "neutral";
    html += `<div class="chip ${cls}${o.id === "hq" ? " hq" : ""}" data-id="${o.id}"><span class="nm">${o.short}<i>${pct}%</i></span><span class="bar"><s style="width:${pct}%"></s></span></div>`;
  }
  if (html !== lastChipsHtml) { el.objChips.innerHTML = html; lastChipsHtml = html; }

  updateFrontBar();
  updateKillFeed();
  updateBanner();
  updateActionButtons();
  updateDrawerState();
  updateShopState();
  syncOverlay();
  drawMinimap();
  lastHudAt = typeof now === "number" ? now : performance.now();
}
function refreshHudNow() { updateHud(performance.now()); }

// M4-C 전선 게이지 — 전진이면 초록 펄스, 후퇴면 빨간 깜박임
let lastFrontHistT = 0;
function updateFrontBar() {
  const F = sim.director ? sim.director.F : 0;
  const t = sim.time;
  state.frontHist.push({ t, F });
  while (state.frontHist.length > 2 && state.frontHist[1].t <= t - 1.0) state.frontHist.shift();
  const prev = state.frontHist[0].F;
  const dF = F - prev;
  const pct = Math.round(F * 100);
  if (F >= 0) {
    el.frontFill.style.left = "50%";
    el.frontFill.style.width = `${Math.min(50, F * 50)}%`;
  } else {
    el.frontFill.style.left = `${50 + F * 50}%`;
    el.frontFill.style.width = `${Math.min(50, -F * 50)}%`;
  }
  el.frontPct.textContent = (pct > 0 ? "+" : "") + pct + "%";
  el.frontBar.classList.toggle("push", dF > 0.004);
  el.frontBar.classList.toggle("lose", dF < -0.004);
  el.frontBar.dataset.f = F.toFixed(3);
  lastFrontHistT = t;
}

// M4-C 킬피드 — 최대 5줄, 3초 유지 후 페이드
let lastFeedHtml = "";
function updateKillFeed() {
  const now = sim.time;
  const recent = sim.killFeed.filter((k) => now - k.t <= 3.2).slice(-5);
  let html = "";
  for (const k of recent) {
    const age = now - k.t;
    const cls = age > 2.6 ? " fade" : "";
    const side = k.killerTeam === 0 ? " ally" : (k.killerTeam === 1 ? " axis" : "");
    html += `<div class="kf-line${side}${cls}">${k.text}</div>`;
  }
  if (html !== lastFeedHtml) { el.killFeed.innerHTML = html; lastFeedHtml = html; }
}

// M4-C 돌파/반격 배너 (2.5초)
let bannerShownId = -1;
function updateBanner() {
  const now = sim.time;
  let cur = null;
  for (let i = sim.banners.length - 1; i >= 0; i--) {
    const b = sim.banners[i];
    if (now - b.t >= 0 && now - b.t < b.life) { cur = b; break; }
  }
  if (!cur) {
    if (!el.banner.hidden) { el.banner.hidden = true; el.banner.classList.remove("show"); }
    bannerShownId = -1;
    return;
  }
  if (bannerShownId !== cur.id) {
    bannerShownId = cur.id;
    el.bannerText.textContent = cur.text;
    el.banner.hidden = false;
    el.banner.className = "kind-" + (cur.kind || "info");
    // reflow 후 show → 애니메이션 재생
    void el.banner.offsetWidth;
    el.banner.classList.add("show");
  } else if (!el.banner.classList.contains("show")) {
    el.banner.classList.add("show");
  }
  el.banner.dataset.text = cur.text;
}

function updateActionButtons() {
  const play = sim.phase === "play";
  const g = sim.cooldown.grenade, m = sim.cooldown.mortar, h = sim.cooldown.medic;
  const fl = sim.cooldown.flare, ai = sim.cooldown.airstrike;
  const ch = sim.cooldown.charge || 0, sm = sim.cooldown.smoke || 0;
  const radio = sim.hasRadio(), medic = sim.hasMedic();
  // M4-C 전군 돌격 · 연막탄 버튼
  el.btnCharge.textContent = ch > 0 ? `돌격 ${ch.toFixed(1)}s` : "전군 돌격";
  el.btnCharge.classList.toggle("cooling", ch > 0 || !play || sim.cp < CHARGE.cost);
  el.btnCharge.classList.toggle("armed", sim.chargeT > 0);
  el.btnSmoke.textContent = state.aim === "smoke" ? "연막 · 탭…" : sm > 0 ? `연막 ${sm.toFixed(1)}s` : "연막탄";
  el.btnSmoke.classList.toggle("armed", state.aim === "smoke");
  el.btnSmoke.classList.toggle("cooling", sm > 0 || !play || sim.cp < SMOKE.cost);

  el.btnGrenade.textContent = state.aim === "grenade" ? "수류탄 · 탭…" : g > 0 ? `수류탄 ${g.toFixed(1)}s` : "수류탄";
  el.btnGrenade.classList.toggle("armed", state.aim === "grenade");
  el.btnGrenade.classList.toggle("cooling", g > 0 || !play);

  el.btnMortar.textContent = state.aim === "mortar" ? "박격포 · 탭…" : m > 0 ? `박격포 ${m.toFixed(1)}s` : `박격포 ${radio ? "9s" : "14s"}`;
  el.btnMortar.classList.toggle("armed", state.aim === "mortar");
  el.btnMortar.classList.toggle("cooling", m > 0 || !play);

  el.btnFlare.textContent = state.aim === "flare" ? "조명탄 · 탭…" : fl > 0 ? `조명탄 ${fl.toFixed(1)}s` : `조명탄 ${FLARE.cd}s`;
  el.btnFlare.classList.toggle("armed", state.aim === "flare");
  el.btnFlare.classList.toggle("cooling", fl > 0 || !play || !radio);

  el.btnAirstrike.textContent = state.aim === "airstrike" ? "전투기 · 탭…" : ai > 0 ? `전투기 ${ai.toFixed(1)}s` : `전투기 ${AIRSTRIKE.cd}s`;
  el.btnAirstrike.classList.toggle("armed", state.aim === "airstrike");
  el.btnAirstrike.classList.toggle("cooling", ai > 0 || !play || !radio);

  el.btnMedic.textContent = !medic ? "응급치료 ✕" : h > 0 ? `응급치료 ${h.toFixed(1)}s` : "응급치료";
  el.btnMedic.classList.toggle("cooling", h > 0 || !medic || !play);

  el.btnReinforce.classList.toggle("armed", state.aim === "reinforce" || state.drawerOpen);
  el.btnReinforce.classList.toggle("cooling", !play);

  el.btnShop.classList.toggle("armed", state.shopOpen);
  el.btnShop.classList.toggle("cooling", !play);

  el.btnJeep.textContent = state.aim === "jeep" ? "지프 · 목적지 탭" : "지프";
  el.btnJeep.classList.toggle("armed", state.aim === "jeep");
  el.btnJeep.classList.toggle("cooling", !play);

  el.jeepBar.hidden = state.aim !== "jeep";
  if (state.aim === "jeep") {
    const b = sim.jeepBoarded().length, j = sim.jeep;
    el.jeepInfo.textContent = j.destroyed ? `지프 파괴 · 재출고 ${j.respawnT.toFixed(0)}s`
      : `탑승 ${b}/${JEEP_CAPACITY} · HP ${Math.ceil(j.hp)} · 기총 ${j.mgAmmo}`;
  }
}

let lastTagsHtml = "";
function updateRespawnTags() {
  let html = "";
  for (const o of sim.objectives) {
    let cnt = 0, minT = 99;
    for (const e of sim.respawnQueue) {
      if (e.spawnObjId !== o.id || e.team !== o.owner) continue;
      cnt++;
      const t = e.ready ? 0 : e.t;
      if (t < minT) minT = t;
    }
    if (!cnt) continue;
    const p = worldToScreen(o.x, o.y);
    const top = clamp(p.y - (o.r * state.pxPerM * SIN50) - 10, 172, 760);
    const left = clamp(p.x, 36, 354);
    html += `<span class="rtag ${o.owner === 0 ? "ally" : "axis"}" style="left:${left.toFixed(0)}px;top:${top.toFixed(0)}px">↻${cnt} · ${minT.toFixed(1)}s</span>`;
  }
  // M4-B 야전 텐트 스폰 대기열 태그
  for (const t of sim.tents) {
    if (t.build < 1) continue;
    let cnt = 0, minT = 99;
    for (const e of sim.respawnQueue) {
      if (e.tentId !== t.id || e.team !== t.team) continue;
      cnt++;
      const tt = e.ready ? 0 : e.t;
      if (tt < minT) minT = tt;
    }
    if (!cnt) continue;
    const p = worldToScreen(t.x, t.y);
    const top = clamp(p.y - 34, 172, 760);
    const left = clamp(p.x, 36, 354);
    html += `<span class="rtag ${t.team === 0 ? "ally" : "axis"}" style="left:${left.toFixed(0)}px;top:${top.toFixed(0)}px">⛺↻${cnt} · ${minT.toFixed(1)}s</span>`;
  }
  if (html !== lastTagsHtml) { el.respawnTags.innerHTML = html; lastTagsHtml = html; }
}

function updateDrawerState() {
  if (!state.drawerOpen) return;
  el.drawerCP.textContent = `🏛 CP ${Math.floor(sim.cp)}`;
  const alive = sim.squadAlive() + sim.queuedAllyCount();
  for (const b of el.drawerCards) {
    const k = b.dataset.k;
    const def = REINFORCE[k];
    let dis = sim.cp < def.cost;
    if (k === "sandbag") dis = dis || sim.sandbags.length >= SANDBAG_MAX;
    else dis = dis || alive >= SQUAD_MAX;
    b.classList.toggle("disabled", dis);
  }
}

// ---------------------------------------------------------------- M4-B 개인 상점 시트 (개인 돈 $ 전용 · z-index 9)
function updateShopState() {
  if (!state.shopOpen) return;
  el.shopMoney.textContent = `👛 $${Math.floor(sim.playerMoney)}`;
  for (const b of el.shopCards) {
    const def = SHOP_BY_KEY[b.dataset.k];
    if (!def) continue;
    const lv = sim.upgrades[def.key] || 0;
    let dis = sim.playerMoney < def.price;
    if (def.key !== "medkit" && lv >= def.max) dis = true;
    b.classList.toggle("disabled", dis);
    if (def.key !== "medkit") {
      const small = b.querySelector("small");
      if (small) small.textContent = `Lv${lv}/${def.max} · $${def.price} · ${def.desc}`;
    }
  }
}

function openShop() {
  if (sim.phase !== "play") return;
  clearAim();
  if (state.drawerOpen) closeDrawer();
  state.shopOpen = true;
  el.shop.hidden = false;
  updateShopState();
  updateActionButtons();
}
function closeShop() {
  state.shopOpen = false;
  el.shop.hidden = true;
  updateActionButtons();
}
function chooseShopItem(key) {
  const r = sim.cmdBuyItem(key);
  const def = SHOP_BY_KEY[key];
  if (!r.ok) flashHint(reasonText(r));
  else if (key === "medkit") flashHint(`구급 킷 사용 — 분대 ${r.healed}명 +40 HP ($${def.price})`);
  else flashHint(`${def.label} Lv${r.level} 구매 ($${def.price}) — ${def.desc}`);
  refreshHudNow();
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
  const c = sim.counts();
  if (phase === "victory") {
    el.overTitle.textContent = "승리 — 독일군 사령부 함락";
    el.overSub.textContent = `점수 ${sim.score} · 처치 ${sim.kills} · 거점 ${c.ownedAlly}/5 · 분대 ${c.alliesAlive}/${SQUAD_MAX} — 계속 플레이하면 적 반격이 무한히 이어집니다.`;
    el.btnContinue.hidden = false;
    el.btnContinue.textContent = "계속 플레이 (무한 반격)";
  } else {
    el.overTitle.textContent = sim.defeatReason === "hq" ? "패배 — 본진 함락" : "패배 — 분대 전멸";
    el.overSub.textContent = `점수 ${sim.score} · 처치 ${sim.kills} · 거점 ${c.ownedAlly}/5 — 다시 시작하면 본진에서 새 출발입니다.`;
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

function reasonText(r) {
  if (!r) return "";
  switch (r.reason) {
    case "cooldown": return `준비 중 ${r.remain.toFixed(1)}초`;
    case "no_medic": return "의무병이 없습니다";
    case "no_allies": return "생존한 아군이 없습니다";
    case "full": return "회복이 필요한 아군이 없습니다";
    case "no_cp": return `본진 자금 부족 (${r.need} CP 필요 · 보유 ${r.cp})`;
    case "no_money": return `개인 돈 부족 ($${r.need} 필요 · 보유 $${r.money})`;
    case "maxed": return `최대 단계까지 구매했습니다 (${r.max}단계)`;
    case "no_radio": return "무전병이 없습니다";
    case "bad_item": return "알 수 없는 상점 항목";
    case "jeep_destroyed": return "지프가 파괴되어 재출고 대기 중입니다";
    case "not_in_ally_zone": return "아군 소유 거점(본진 포함) 반경 안에만 배치할 수 있습니다";
    case "squad_full": return `분대 최대 ${SQUAD_MAX}명`;
    case "sandbag_full": return `모래주머니 최대 ${SANDBAG_MAX}개`;
    case "blocked": return "이 위치에는 배치할 수 없습니다";
    case "too_close": return "다른 모래주머니와 너무 가깝습니다";
    case "river": return "강에는 지프를 보낼 수 없습니다";
    case "no_route": return "지프 경로를 찾지 못했습니다";
    case "no_nearby": return "지프 주변에 탑승할 아군이 없습니다";
    case "none": return "탑승한 아군이 없습니다";
    case "phase": return "게임이 끝났습니다";
    default: return "";
  }
}

// ---------------------------------------------------------------- 조준 상태
function clearAim() {
  state.aim = null;
  state.reinforceKind = null;
  el.aimBanner.classList.remove("show");
  el.aimBanner.textContent = "";
  el.jeepBar.hidden = true;
  clearTimeout(hintTimer);
}

function setAimBanner(text) {
  el.aimBanner.textContent = text;
  el.aimBanner.classList.add("show");
  clearTimeout(hintTimer);
  updateActionButtons();
}

function onAction(kind) {
  if (sim.phase !== "play") return;
  if (state.drawerOpen) closeDrawer();
  if (state.shopOpen) closeShop();
  // M4-C: 전군 돌격 · 연막탄
  if (kind === "charge") {
    const r = sim.cmdCharge();
    if (!r.ok) flashHint(reasonText(r));
    else flashHint(`전군 돌격! ${CHARGE.buffS}초간 전 중대·분대 이동속도 +25% (본진 ${CHARGE.cost} CP · 쿨 ${CHARGE.cd}초)`);
    refreshHudNow();
    return;
  }
  if (kind === "smoke") {
    if (state.aim === "smoke") {
      clearAim();
      const t = sim.nearestEnemyPoint() || sim.allyCentroid();
      if (!t) { flashHint("목표 지점이 없습니다"); refreshHudNow(); return; }
      const r = sim.cmdSmoke(t.x, t.y);
      if (!r.ok) flashHint(reasonText(r)); else flashHint(`연막탄 투척! 반경 ${SMOKE.radius}m · ${SMOKE.life}초`);
      refreshHudNow();
      return;
    }
    if (sim.cooldown.smoke > 0) { flashHint(`연막탄 준비 중 ${sim.cooldown.smoke.toFixed(1)}초`); return; }
    if (sim.cp < SMOKE.cost) { flashHint(`본진 자금 부족 (${SMOKE.cost} CP 필요 · 보유 ${Math.floor(sim.cp)})`); return; }
    state.aim = "smoke";
    state.reinforceKind = null;
    setAimBanner(`연막탄 — 연막 칠 지점을 탭 (본진 ${SMOKE.cost} CP · 쿨 ${SMOKE.cd}초 · 반경 ${SMOKE.radius}m · ${SMOKE.life}초)`);
    return;
  }
  // M4-B: 무전병 조명탄 · 전수기 공수 (본진 자금 지출)
  if (kind === "flare" || kind === "airstrike") {
    if (!sim.hasRadio()) { flashHint("무전병이 없습니다"); refreshHudNow(); return; }
    const cd = kind === "flare" ? sim.cooldown.flare : sim.cooldown.airstrike;
    const cost = kind === "flare" ? FLARE.cost : AIRSTRIKE.cost;
    const label = kind === "flare" ? "조명탄" : "전투기";
    if (state.aim === kind) {
      clearAim();
      const t = kind === "flare" ? (sim.nearestEnemyPoint() || sim.allyCentroid()) : (sim.bestMortarPoint() || sim.nearestEnemyPoint());
      if (!t) { flashHint("목표 지점이 없습니다"); refreshHudNow(); return; }
      const r = sim.applyCommand({ type: kind, x: t.x, y: t.y });
      if (!r.ok) flashHint(reasonText(r));
      else flashHint(kind === "flare" ? "조명탄 발사! 12초간 시야 확보" : "전투기 공수 요청! 1.6초 후 도착");
      refreshHudNow();
      return;
    }
    if (cd > 0) { flashHint(`${label} 준비 중 ${cd.toFixed(1)}초`); return; }
    if (sim.cp < cost) { flashHint(`본진 자금 부족 (${cost} CP 필요 · 보유 ${Math.floor(sim.cp)})`); return; }
    state.aim = kind;
    state.reinforceKind = null;
    if (kind === "flare") setAimBanner(`조명탄 — 밝힐 지점을 탭 (본진 ${FLARE.cost} CP · 쿨 ${FLARE.cd}초 · 12초간 시야 확보)`);
    else setAimBanner(`전투기 공수 — 목표 지점을 탭 (본진 ${AIRSTRIKE.cost} CP · 쿨 ${AIRSTRIKE.cd}초 · 1.6초 후 기총 소사+폭탄)`);
    return;
  }
  if (state.aim === kind) {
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
  state.reinforceKind = null;
  if (kind === "grenade") setAimBanner("수류탄 — 목표 지점을 탭 (버튼을 다시 누르면 가장 가까운 적에게 투척 · 쿨 6초)");
  else setAimBanner(`박격포 — 목표 지점을 탭 (버튼을 다시 누르면 적이 많은 곳에 포격 · 쿨 ${sim.hasRadio() ? "9" : "14"}초)`);
}

// ---------------------------------------------------------------- 증원 · 건설 드로어
function openDrawer() {
  if (sim.phase !== "play") return;
  clearAim();
  if (state.shopOpen) closeShop();
  state.drawerOpen = true;
  el.drawer.hidden = false;
  updateDrawerState();
  updateActionButtons();
}
function closeDrawer() {
  state.drawerOpen = false;
  el.drawer.hidden = true;
  updateActionButtons();
}
function chooseReinforce(k) {
  const def = REINFORCE[k];
  if (!def) return;
  if (sim.cp < def.cost) { flashHint(`CP 부족 (${def.cost} 필요 · 보유 ${Math.floor(sim.cp)})`); return; }
  if (k === "sandbag") {
    if (sim.sandbags.length >= SANDBAG_MAX) { flashHint(`모래주머니 최대 ${SANDBAG_MAX}개`); return; }
  } else if (sim.squadAlive() + sim.queuedAllyCount() >= SQUAD_MAX) {
    flashHint(`분대 최대 ${SQUAD_MAX}명 (대기열 포함)`); return;
  }
  closeDrawer();
  clearAim();
  state.aim = "reinforce";
  state.reinforceKind = k;
  if (k === "sandbag") setAimBanner(`모래주머니 — 설치할 위치를 탭 (아군 거점 안 또는 아군 주변 16m · 15 CP · HP ${SANDBAG_HP})`);
  else setAimBanner(`${def.label} — 배치할 위치를 탭 (새 병사 2 CP · 거점 반경 안 · 리스폰 ${RESPAWN_DELAY[k]}초 후 출현 · 최대 ${SQUAD_MAX}명)`);
}

// ---------------------------------------------------------------- 지프
function enterJeepAim() {
  if (sim.phase !== "play") return;
  if (state.drawerOpen) closeDrawer();
  if (state.shopOpen) closeShop();
  clearAim();
  state.aim = "jeep";
  // 지프가 화면에 보이도록 카메라를 지프 쪽으로
  state.camX = sim.jeep.x; state.camY = sim.jeep.y; clampCam();
  setAimBanner("지프 — 지도 목적지를 탭하면 도로를 따라 주행 (탑승 최대 5명 · 기총 200발 · 본진 정차 시 자동 수리·보급)");
}
function exitJeepAim() {
  if (state.aim === "jeep") { clearAim(); updateActionButtons(); }
}

// ---------------------------------------------------------------- 미니맵
const miniCtx = el.minimap.getContext("2d");
const miniBigCtx = el.miniBig.getContext("2d");

function drawMinimapTo(ctx, size, big) {
  ctx.clearRect(0, 0, size, size);
  if (bgImage) {
    ctx.globalAlpha = 0.92;
    ctx.drawImage(bgImage, 0, 0, size, size);
    ctx.globalAlpha = 1;
  } else {
    ctx.fillStyle = "#20231e"; ctx.fillRect(0, 0, size, size);
  }
  ctx.fillStyle = "rgba(8,10,9,0.22)";
  ctx.fillRect(0, 0, size, size);
  const w2p = (x) => (x / WORLD_W + 0.5) * size;
  const h2p = (y) => (y / WORLD_H + 0.5) * size;
  const k = size / 96;

  // 거점 5개
  for (const o of sim.objectives) {
    const px = w2p(o.x), py = h2p(o.y);
    const pr = Math.max(5 * k, o.r / WORLD_W * size);
    const col = o.owner === 0 ? [168, 208, 122] : o.owner === 1 ? [224, 112, 90] : [208, 206, 196];
    ctx.beginPath(); ctx.arc(px, py, pr, 0, Math.PI * 2);
    ctx.fillStyle = `rgba(${col[0]},${col[1]},${col[2]},0.26)`; ctx.fill();
    ctx.lineWidth = (big ? 2.4 : 1.4); ctx.strokeStyle = `rgba(${col[0]},${col[1]},${col[2]},0.96)`; ctx.stroke();
    if (big) {
      ctx.font = "bold 12px sans-serif"; ctx.textAlign = "center"; ctx.textBaseline = "bottom";
      ctx.fillStyle = "rgba(0,0,0,0.75)"; ctx.fillText(o.short, px + 1, py - pr - 2);
      ctx.fillStyle = "#f3eeda"; ctx.fillText(o.short, px, py - pr - 3);
    }
  }
  // 유닛 점
  for (const u of sim.units) {
    if (!u.alive || u.inJeep) continue;
    const px = w2p(u.x), py = h2p(u.y);
    ctx.beginPath(); ctx.arc(px, py, (big ? 3.0 : 1.9) * k * 0.8, 0, Math.PI * 2);
    ctx.fillStyle = u.team === 0 ? "#d4e8a2" : "#ff745d"; ctx.fill();
  }
  // 지프 아이콘
  const jx = w2p(sim.jeep.x), jy = h2p(sim.jeep.y);
  ctx.save();
  ctx.translate(jx, jy);
  ctx.rotate(sim.jeep.heading);
  ctx.fillStyle = "#ffd35a";
  ctx.fillRect(-3.2 * k, -1.8 * k, 6.4 * k, 3.6 * k);
  ctx.restore();
  // 플레이어 카메라 뷰포트 사각틀
  const vw = canvas.clientWidth || 390, vh = canvas.clientHeight || 844;
  const halfW = vw / 2 / state.pxPerM, halfH = vh / 2 / (state.pxPerM * SIN50);
  const x0 = w2p(clamp(state.camX - halfW, -WORLD_W / 2, WORLD_W / 2));
  const x1 = w2p(clamp(state.camX + halfW, -WORLD_W / 2, WORLD_W / 2));
  const y0 = h2p(clamp(state.camY - halfH, -WORLD_H / 2, WORLD_H / 2));
  const y1 = h2p(clamp(state.camY + halfH, -WORLD_H / 2, WORLD_H / 2));
  ctx.lineWidth = big ? 2.4 : 1.4;
  ctx.strokeStyle = "rgba(255,255,255,0.95)";
  ctx.strokeRect(x0, y0, Math.max(2, x1 - x0), Math.max(2, y1 - y0));
}

function drawMinimap() {
  drawMinimapTo(miniCtx, el.minimap.width, false);
  if (state.miniExpanded) drawMinimapTo(miniBigCtx, el.miniBig.width, true);
}

function minimapJump(fx, fy) {
  const wx = (fx - 0.5) * WORLD_W, wy = (fy - 0.5) * WORLD_H;
  jumpCam(wx, wy);
  refreshHudNow();
}

function toggleMiniExpand(force) {
  state.miniExpanded = force === undefined ? !state.miniExpanded : !!force;
  el.miniBigWrap.hidden = !state.miniExpanded;
  if (state.miniExpanded) drawMinimapTo(miniBigCtx, el.miniBig.width, true);
}

function minimapEventPos(canvasEl, e) {
  const r = canvasEl.getBoundingClientRect();
  return { fx: clamp((e.clientX - r.left) / r.width, 0, 1), fy: clamp((e.clientY - r.top) / r.height, 0, 1) };
}

el.minimap.addEventListener("pointerdown", (e) => {
  e.preventDefault();
  const p = minimapEventPos(el.minimap, e);
  minimapJump(p.fx, p.fy);
  flashHint("미니맵 점프");
});
el.miniExpand.addEventListener("pointerdown", (e) => { e.preventDefault(); e.stopPropagation(); toggleMiniExpand(); });
el.miniBig.addEventListener("pointerdown", (e) => {
  e.preventDefault();
  const p = minimapEventPos(el.miniBig, e);
  minimapJump(p.fx, p.fy);
  toggleMiniExpand(false);
});

// ---------------------------------------------------------------- 버튼 이벤트
el.btnGrenade.addEventListener("click", () => onAction("grenade"));
el.btnMortar.addEventListener("click", () => onAction("mortar"));
el.btnFlare.addEventListener("click", () => onAction("flare"));
el.btnAirstrike.addEventListener("click", () => onAction("airstrike"));
el.btnCharge.addEventListener("click", () => onAction("charge"));
el.btnSmoke.addEventListener("click", () => onAction("smoke"));
el.btnMedic.addEventListener("click", () => {
  const r = sim.cmdMedicHeal();
  flashHint(r.ok ? `응급치료 — ${r.healed}명 회복` : reasonText(r));
  refreshHudNow();
});
el.btnReinforce.addEventListener("click", () => {
  if (state.drawerOpen) closeDrawer(); else openDrawer();
});
el.btnShop.addEventListener("click", () => {
  if (state.shopOpen) closeShop(); else openShop();
});
el.shopClose.addEventListener("click", () => closeShop());
el.shopCards.forEach((b) => b.addEventListener("click", () => chooseShopItem(b.dataset.k)));
el.btnJeep.addEventListener("click", () => {
  if (state.aim === "jeep") { exitJeepAim(); return; }
  enterJeepAim();
});
el.btnBoard.addEventListener("click", () => {
  const r = sim.cmdJeepBoard();
  flashHint(r.ok ? `${r.boarded}명 탑승 (${r.total}/${JEEP_CAPACITY})` : reasonText(r));
  refreshHudNow();
});
el.btnUnboard.addEventListener("click", () => {
  const r = sim.cmdJeepUnboard();
  flashHint(r.ok ? `${r.unboarded}명 하차` : reasonText(r));
  refreshHudNow();
});
el.btnJeepExit.addEventListener("click", () => exitJeepAim());
el.drawerClose.addEventListener("click", () => closeDrawer());
el.drawerCards.forEach((b) => b.addEventListener("click", () => chooseReinforce(b.dataset.k)));
el.btnRestart.addEventListener("click", () => restart());
el.btnContinue.addEventListener("click", () => {
  const r = sim.continuePlay();
  if (r.ok) {
    el.overlay.hidden = true;
    overlayShownFor = null;
    flashHint("계속 플레이 — 적 반격이 무한히 이어집니다");
    refreshHudNow();
  }
});
el.weatherBtns.forEach((b) => b.addEventListener("click", () => setWeather(b.dataset.w)));
el.zoomBtns.forEach((b) => b.addEventListener("click", () => setZoomPreset(b.dataset.z)));

// ---------------------------------------------------------------- M4-A 사운드 (첫 터치 unlock · 음소거 토글 · 백그라운드 suspend)
function syncMuteBtn() {
  el.btnMute.textContent = audio.muted ? "🔇" : "🔊";
  el.btnMute.classList.toggle("off", audio.muted);
  el.btnMute.setAttribute("aria-pressed", audio.muted ? "true" : "false");
}
function unlockAudio() { if (audio.unlock()) syncMuteBtn(); }
window.addEventListener("pointerdown", unlockAudio, { capture: true, passive: true });
window.addEventListener("touchstart", unlockAudio, { capture: true, passive: true });
window.addEventListener("keydown", unlockAudio, { capture: true, passive: true });
el.btnMute.addEventListener("click", (e) => {
  e.stopPropagation();
  unlockAudio();
  audio.toggleMute();
  syncMuteBtn();
  flashHint(audio.muted ? "소리 꺼짐 (🔇)" : "소리 켜짐 (🔊)");
});
document.addEventListener("visibilitychange", () => audio.setHidden(document.hidden));

function restart() {
  sim.reset();
  clearAim();
  closeDrawer();
  closeShop();
  toggleMiniExpand(false);
  state.lastTap = null;
  state.frontHist.length = 0;
  bannerShownId = -1;
  lastFeedHtml = "";
  cancelPendingTap();
  el.overlay.hidden = true;
  overlayShownFor = null;
  resetView(true);          // 기본 1.6× · 분대 중심
  refreshHudNow();
}

// ---------------------------------------------------------------- 탭 처리
function cancelPendingTap() {
  if (state.pendingTap && state.pendingTap.timer) clearTimeout(state.pendingTap.timer);
  state.pendingTap = null;
}

function dispatchTap(cx, cy) {
  if (sim.phase !== "play") return;
  if (state.drawerOpen) closeDrawer();
  const wp = screenToWorld(cx, cy);
  const pickR = Math.max(1.6, 26 / state.pxPerM);
  const pick = sim.pickEnemyAt(wp.x, wp.y, pickR);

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
  if (state.aim === "flare") {
    clearAim();
    const r = sim.cmdFlare(pick ? pick.x : wp.x, pick ? pick.y : wp.y);
    if (!r.ok) flashHint(reasonText(r)); else flashHint(`조명탄 발사! 본진 ${FLARE.cost} CP · 12초간 시야 확보`);
    refreshHudNow();
    return;
  }
  if (state.aim === "airstrike") {
    clearAim();
    const r = sim.cmdAirstrike(pick ? pick.x : wp.x, pick ? pick.y : wp.y);
    if (!r.ok) flashHint(reasonText(r)); else flashHint(`전투기 공수 요청! 본진 ${AIRSTRIKE.cost} CP · 1.6초 후 도착`);
    refreshHudNow();
    return;
  }
  if (state.aim === "smoke") {
    clearAim();
    const r = sim.cmdSmoke(wp.x, wp.y);
    if (!r.ok) flashHint(reasonText(r)); else flashHint(`연막탄 투척! 본진 ${SMOKE.cost} CP · 반경 ${SMOKE.radius}m · ${SMOKE.life}초`);
    refreshHudNow();
    return;
  }
  if (state.aim === "reinforce") {
    const k = state.reinforceKind;
    const r = k === "sandbag" ? sim.cmdBuildSandbag(wp.x, wp.y) : sim.cmdReinforce(k, wp.x, wp.y);
    if (r.ok) {
      clearAim();
      flashHint(k === "sandbag" ? `모래주머니 설치 완료 (-15 CP · HP ${SANDBAG_HP})` : `${REINFORCE[k].label} 증원 예약 (-2 CP · ${r.delay}초 후 ${r.spawnObjId === "hq" ? "본진" : "거점"}에서 출현)`);
    } else {
      flashHint(reasonText(r));
      if (!["not_in_ally_zone", "blocked", "too_close"].includes(r.reason)) clearAim();
    }
    refreshHudNow();
    return;
  }
  if (state.aim === "jeep") {
    const r = sim.cmdJeepMove(wp.x, wp.y);
    if (!r.ok) flashHint(reasonText(r));
    else flashHint("지프 출발 — 도로를 따라 주행");
    refreshHudNow();
    return;
  }
  if (pick) { sim.cmdFocusTarget(pick.id); refreshHudNow(); return; }
  const jr = Math.max(2.2, 30 / state.pxPerM);
  if (sim.pickJeepAt(wp.x, wp.y, jr)) { enterJeepAim(); refreshHudNow(); return; }
  sim.cmdMoveSquad(wp.x, wp.y);
  refreshHudNow();
}

function handleTap(cx, cy) {
  const now = performance.now();
  const last = state.lastTap;
  if (last && now - last.t <= DOUBLE_TAP_MS && Math.hypot(cx - last.x, cy - last.y) <= DOUBLE_TAP_SLOP) {
    state.lastTap = null;
    cancelPendingTap();
    resetView(false);              // 더블탭 → 현재 아군 분대로 복귀 (기본 전술 시야)
    flashHint("분대 위치로 복귀");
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
const pointers = new Map();
let gesture = null;

function startPinch() {
  const pts = [...pointers.entries()].slice(0, 2);
  const a = pts[0][1], b = pts[1][1];
  const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
  const rect = canvas.getBoundingClientRect();
  const px = mx - rect.left - rect.width / 2, py = my - rect.top - rect.height / 2;
  state.zoomAnimating = false;
  state.zoomAnimCenter = null;
  state.pxPerM = scaleForZoom(state.zoom);
  gesture = {
    type: "pinch",
    ids: [pts[0][0], pts[1][0]],
    d0: Math.max(10, Math.hypot(a.x - b.x, a.y - b.y)),
    z0: state.zoom,
    wx: state.camX + px / state.pxPerM,
    wy: state.camY + py / (state.pxPerM * SIN50),
  };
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
    state.zoom = z; state.zoomTarget = z; state.zoomFrom = z;
    state.pxPerM = scaleForZoom(z);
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
    if (!gesture.panning && Math.hypot(dx, dy) > TAP_SLOP) {
      gesture.panning = true; gesture.moved = true;
      if (state.zoomAnimating) { state.zoomTarget = state.zoom; state.zoomAnimating = false; state.zoomAnimCenter = null; }
    }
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
      const [id, q] = [...pointers.entries()][0];
      gesture = { type: "down", id, x0: q.x, y0: q.y, t0: 0, camX0: state.camX, camY0: state.camY, moved: true, panning: true };
      syncZoomButtons();
    } else if (pointers.size === 0) {
      gesture = null;
      syncZoomButtons();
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

canvas.addEventListener("wheel", (e) => {
  e.preventDefault();
  const k = Math.exp(-e.deltaY * 0.0016);
  pinchZoomAt(e.clientX, e.clientY, state.zoom * k);
}, { passive: false });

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
  } else if (state.needsRender) {
    // 일시정지 중에는 advance() 가 그린 프레임을 유지 (매 프레임 재렌더 없음 — 배터리/발열 절약)
    state.needsRender = false;
    renderOnce(0);
  }
  if (now - lastHudAt > 150) updateHud(now);
  requestAnimationFrame(loop);
}

function advance(sec) {
  const n = Math.max(0, Math.round(sec * 60));
  for (let i = 0; i < n; i++) update(1 / 60);
  renderOnce(0);
  state.needsRender = true;
  updateHud(performance.now());
}

// ---------------------------------------------------------------- 시작
async function init() {
  const M3 = (window.__M3 = window.__M3 || {});
  M3.state = state;
  M3.sim = sim;
  M3.audio = audio;
  M3.consts = {
    RESPAWN_DELAY, SPAWN_QUEUE, SANDBAG_HP, HASH_CELL, HASH_MAX_RANGE, FSM_STATES, AI_TICK_HZ,
    REINFORCE, AUDIO_CAPS, AUDIO_MIN_GAP_MS, AUDIO_RANGE_M, SOUND_KINDS,
    MAP_SCALE, WORLD_W, WORLD_H, ALLY_TOTAL, AXIS_TOTAL, BATTALION_SIZE, SQUAD_MAX, SANDBAG_MAX,
    SHOP_ITEMS, FLARE, AIRSTRIKE, JEEP, TENT, FORT, MORTAR_COST, HQ_PASSIVE, CP_CAPTURE,
    KILL_PERSONAL, KILL_HQ, STAMINA_DRAIN_S, EXHAUST_S, MONEY_START, JEEP_CAPACITY, CP_START,
    M4C, CHARGE, SMOKE, MOTION,
  };
  M3.audioInfo = () => audio.info();
  M3.setMuted = (m) => { const v = audio.setMuted(m); syncMuteBtn(); return v; };
  M3.toggleMute = () => { const v = audio.toggleMute(); syncMuteBtn(); return v; };
  M3.drainSfx = drainSfx;
  syncMuteBtn();
  audio.preload("./assets/audio/").catch(() => {});
  M3.world = { W: WORLD_W, H: WORLD_H, ZOOM_MIN, ZOOM_MAX, ZOOM_DEFAULT, ZOOM_PRESETS, PX_AT_MAX };
  M3.scaleForZoom = scaleForZoom;
  M3.fitScale = fitScale;
  M3.setWeather = setWeather;
  M3.setZoomPreset = setZoomPreset;
  M3.resetView = resetView;
  M3.restart = restart;
  M3.pinchZoomAt = pinchZoomAt;
  M3.advance = advance;
  M3.pause = (p) => { state.paused = !!p; state.needsRender = true; lastNow = 0; };
  M3.screenToWorld = screenToWorld;
  M3.worldToScreen = worldToScreen;
  M3.dispatchTapClient = dispatchTap;
  M3.onAction = onAction;
  M3.enterJeepAim = enterJeepAim;
  M3.exitJeepAim = exitJeepAim;
  M3.openDrawer = openDrawer;
  M3.closeDrawer = closeDrawer;
  M3.chooseReinforce = chooseReinforce;
  M3.openShop = openShop;
  M3.closeShop = closeShop;
  M3.chooseShopItem = chooseShopItem;
  M3.toggleMiniExpand = toggleMiniExpand;
  M3.minimapJump = minimapJump;
  M3.jumpCam = jumpCam;
  M3.cmdMoveSquad = (x, y) => sim.cmdMoveSquad(x, y);
  M3.cmdFocusTarget = (id) => sim.cmdFocusTarget(id);
  M3.cmdThrowGrenade = (x, y) => sim.cmdThrowGrenade(x, y);
  M3.cmdCallMortar = (x, y) => sim.cmdCallMortar(x, y);
  M3.cmdMedicHeal = () => sim.cmdMedicHeal();
  M3.cmdReinforce = (kind, x, y) => sim.cmdReinforce(kind, x, y);
  M3.cmdBuildSandbag = (x, y) => sim.cmdBuildSandbag(x, y);
  M3.cmdJeepMove = (x, y) => sim.cmdJeepMove(x, y);
  M3.cmdJeepBoard = () => sim.cmdJeepBoard();
  M3.cmdJeepUnboard = () => sim.cmdJeepUnboard();
  M3.cmdFlare = (x, y) => sim.cmdFlare(x, y);
  M3.cmdAirstrike = (x, y) => sim.cmdAirstrike(x, y);
  M3.cmdBuyItem = (key) => sim.cmdBuyItem(key);
  M3.cmdCharge = () => sim.cmdCharge();
  M3.cmdSmoke = (x, y) => sim.cmdSmoke(x, y);
  M3.forceExplosion = (x, y) => sim.explode(x === undefined ? 3.2 : x, y === undefined ? 9.4 : y, "grenade");
  M3.getStats = () => {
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
        props: atlas ? Object.keys(atlas.manifest.props || {}) : [],
      },
      weather: state.weather,
      weatherPrev: state.weatherPrev,
      wMix: state.wMix,
      zoom: state.zoom,
      zoomTarget: state.zoomTarget,
      zoomAnimating: state.zoomAnimating,
      pxPerM: state.pxPerM,
      soldierCssPx: 1.75 * state.pxPerM * COS50,
      camX: state.camX, camY: state.camY, cam: [state.camX, state.camY],
      time: state.time,
      aim: state.aim,
      reinforceKind: state.reinforceKind,
      drawerOpen: state.drawerOpen,
      miniExpanded: state.miniExpanded,
      phase: sim.phase,
      defeatReason: sim.defeatReason,
      endless: sim.endless,
      score: sim.score,
      kills: sim.kills,
      cp: sim.cp,
      cpRate: sim.cpRate(),
      objectives: sim.objectives.map((o) => ({
        id: o.id, x: o.x, y: o.y, r: o.r, claim: o.claim, owner: o.owner,
        alliesInside: o.alliesInside, enemiesInside: o.enemiesInside, income: o.income,
      })),
      cooldown: { ...sim.cooldown },
      grenades: sim.grenades.length,
      mortarCalls: sim.mortarCalls.length,
      focusId: sim.focusId,
      combat: sim.combat,
      counts: sim.counts(),
      world: { W: WORLD_W, H: WORLD_H, scale: MAP_SCALE },
      money: Math.floor(sim.playerMoney), moneyEarned: sim.moneyEarned, axisFund: Math.floor(sim.axisFund),
      upgrades: { ...sim.upgrades },
      shop: {
        open: state.shopOpen,
        items: SHOP_ITEMS.map((i) => ({ key: i.key, label: i.label, price: i.price, max: i.max, level: sim.upgrades[i.key] || 0 })),
      },
      flares: sim.flares.map((f) => ({ x: f.x, y: f.y, t: +f.t.toFixed(2), life: f.life, r: f.r })),
      flareAmt: sim.flareAmount(),
      airstrikes: sim.airstrikes.map((a) => ({ x: a.x, y: a.y, t: +a.t.toFixed(2), warn: a.warn, px: +a.px.toFixed(1), py: +a.py.toFixed(1), dropped: a.dropped, strafeLeft: a.strafeLeft })),
      bombs: sim.bombs.length,
      tents: sim.tents.map((t) => ({ id: t.id, team: t.team, x: t.x, y: t.y, build: +t.build.toFixed(2), hp: Math.round(t.hp), maxHp: t.maxHp, barT: +(t.barT || 0).toFixed(2), dismantleT: +(t.dismantleT || 0).toFixed(2), spawnCd: +(t.spawnCd || 0).toFixed(2) })),
      companies: sim.companies.map((c) => ({ id: c.id, objId: c.objId, alive: c.members.filter((m) => m.alive).length, anchor: [+c.anchor.x.toFixed(1), +c.anchor.y.toFixed(1)], state: c.state, qi: c.qi, queue: c.queue.map((q) => q.objId), dist: +(c.dist || 0).toFixed(1), stalled: !!c.stalled, contactT: +(c.contactT || 0).toFixed(2) })),
      // M4-C 전선 디렉터 · 모션 · 피드백
      frontline: {
        F: +(sim.director ? sim.director.F : 0).toFixed(4),
        surges: sim.director ? sim.director.surges : 0,
        lastSurgeT: sim.director ? +sim.director.lastSurgeT.toFixed(1) : -99,
        surgeCd: sim.director ? +sim.director.surgeCd.toFixed(1) : 0,
        ownerChanges: sim.director ? sim.director.ownerChanges.slice(-12) : [],
        allyHeld: sim.director ? [...sim.director.allyHeld] : [],
        counterPending: sim.director ? sim.director.counterWaves.length : 0,
        counterScheduled: sim.director ? sim.director.counterScheduled : 0,
        supportCalls: sim.director ? sim.director.supportCalls : 0,
        reserveWaves: sim.director ? sim.director.reserveWaves : 0,
        chargeT: +sim.chargeT.toFixed(2),
        surgeBuffT: +sim.surgeBuffT.toFixed(2),
      },
      smokes: sim.smokes.map((s) => ({ x: s.x, y: s.y, r: s.r, t: +s.t.toFixed(2), life: s.life, src: s.src })),
      banners: sim.banners.slice(-4).map((b) => ({ text: b.text, kind: b.kind, t: +b.t.toFixed(2), life: b.life })),
      bannerShown: !el.banner.hidden && el.banner.classList.contains("show") ? el.bannerText.textContent : null,
      killFeed: sim.killFeed.slice(-6).map((k) => ({ text: k.text, t: +k.t.toFixed(2), killerTeam: k.killerTeam, victimTeam: k.victimTeam })),
      killFeedDom: [...document.querySelectorAll("#killFeed .kf-line")].map((e) => e.textContent),
      stamina: (() => {
        const sq = sim.units.filter((u) => u.team === 0 && u.alive && u.squad);
        const avg = sq.length ? sq.reduce((s2, u) => s2 + u.stamina, 0) / sq.length : 0;
        const ex = sq.filter((u) => u.exhausted);
        return { avg: +avg.toFixed(1), exhausted: ex.length, maxExhT: ex.length ? Math.max(...ex.map((u) => u.exhT)) : 0 };
      })(),
      tick: (() => {
        const r = state.tickRing.slice().sort((a, b) => a - b);
        const avg = r.length ? r.reduce((s2, v) => s2 + v, 0) / r.length : 0;
        const p95 = r.length ? r[Math.min(r.length - 1, Math.floor(r.length * 0.95))] : 0;
        return { avgMs: +avg.toFixed(3), p95Ms: +p95.toFixed(3), samples: r.length };
      })(),
      respawn: {
        total: sim.respawnQueue.length,
        ally: sim.respawnQueue.filter((e) => e.team === 0).length,
        axis: sim.respawnQueue.filter((e) => e.team === 1).length,
        ready: sim.respawnQueue.filter((e) => e.ready).length,
        entries: sim.respawnQueue.slice(0, 12).map((e) => ({
          kind: e.kind, team: e.team, t: +e.t.toFixed(2), delay: e.delay, ready: e.ready,
          spawnObjId: e.spawnObjId, manual: e.manual, assault: e.assault,
        })),
        queues: sim.objectives.map((o) => ({
          id: o.id, spawnCd: +o.spawnCd.toFixed(2), spawnCount: o.spawnCount,
          slots: (o.id === "hq" || o.id === "axis") ? SPAWN_QUEUE.hqSlots : SPAWN_QUEUE.objSlots,
          interval: (o.id === "hq" || o.id === "axis") ? SPAWN_QUEUE.hqInterval : SPAWN_QUEUE.objInterval,
        })),
      },
      sandbagInfo: sim.sandbags.map((s) => ({ x: s.x, y: s.y, hp: s.hp, maxHp: s.maxHp, barT: +(s.barT || 0).toFixed(2) })),
      impacts: { ...sim.stats.impacts },
      impactMarks: sim.impactMarks.length,
      particleKinds: sim.particles.reduce((acc, p) => { acc[p.kind] = (acc[p.kind] || 0) + 1; return acc; }, {}),
      fsm: {
        states: FSM_STATES,
        counts: sim.units.filter((u) => u.alive).reduce((acc, u) => { acc[u.fsm] = (acc[u.fsm] || 0) + 1; return acc; }, {}),
        byState: { ...sim.stats.fsmByState }, transitions: sim.stats.fsmTransitions,
      },
      ai: { ticks: sim.aiTicks, hz: AI_TICK_HZ, acc: sim.aiAcc, hash: sim.hash.stats() },
      sfx: { ...sim.stats.sfx },
      audio: audio.info(),
      jeep: {
        x: sim.jeep.x, y: sim.jeep.y, heading: sim.jeep.heading, speed: sim.jeep.speed,
        moving: sim.jeep.moving, pathLen: sim.jeep.path.length, dest: sim.jeep.dest,
        boarded: sim.jeepBoarded().length, capacity: JEEP_CAPACITY, distance: sim.stats.jeepDistance,
        hp: Math.round(sim.jeep.hp), maxHp: sim.jeep.maxHp, mgAmmo: sim.jeep.mgAmmo, mgMax: sim.jeep.mgMax,
        destroyed: sim.jeep.destroyed, respawnT: +sim.jeep.respawnT.toFixed(1),
      },
      sandbags: sim.sandbags.length,
      tracers: sim.tracers.length,
      particles: sim.particles.length,
      lights: sim.lights.length,
      markers: sim.getMarkers().length,
      trauma: sim.trauma,
      simStats: { ...sim.stats, commands: { ...sim.stats.commands } },
      pendingWaves: sim.axisDirector.waves.length,
      avgMs: avgMs(),
      p95Ms: p95Ms(),
      fps: 1000 / Math.max(0.001, avgMs()),
      frames: state.frames,
      paused: state.paused,
      overlayVisible: !el.overlay.hidden,
      overlayTitle: el.overTitle.textContent,
      canvas: [canvas.width, canvas.height],
      css: [canvas.clientWidth, canvas.clientHeight],
      dpr: window.devicePixelRatio || 1,
    };
  };

  try {
    atlas = await loadAtlas("assets/sprites/");
    state.atlasSource = atlas.source;
    const images = {
      bg: await loadImage("assets/bg_normandy.jpg"),
      detail: await loadImage("assets/detail_ground.jpg"),
      lut: {
        day: await loadImage("assets/lut_day.png"),
        rain: await loadImage("assets/lut_rain.png"),
        night: await loadImage("assets/lut_night.png"),
      },
    };
    bgImage = images.bg;
    M3.images = images;

    try {
      renderer = new Renderer(canvas, atlas, images);
      backend2d = false;
      state.backend = "webgl2";
    } catch (e) {
      console.warn("[M3] WebGL2 초기화 실패 → Canvas2D 폴백:", e && e.message);
      renderer = new Fallback2D(canvas, atlas, images);
      backend2d = true;
      state.backend = "canvas2d";
    }
    M3.renderer = renderer;

    if (atlas.isBlender) {
      el.badge.textContent = "Blender 아틀라스 렌더 적용됨";
      el.badge.classList.add("blender");
    } else if (atlas.source === "ai") {
      el.badge.textContent = "AI 실사 스프라이트 · Blender 최종 교체 전" + (backend2d ? " · Canvas2D 폴백" : "");
    } else {
      el.badge.textContent = "임시 스프라이트 · 플레이스홀더" + (backend2d ? " · Canvas2D 폴백" : "");
    }

    // 초기 카메라: 분대(본진) 중심 · 1.6× 전술 시야
    state.pxPerM = scaleForZoom(state.zoom);
    state.camX = sim.jeep.x; state.camY = sim.jeep.y - 2;
    clampCam();

    window.addEventListener("resize", () => {
      if (renderer && renderer.resize) renderer.resize(true);
      state.pxPerM = scaleForZoom(state.zoom);
      clampCam();
    });

    syncButtons();
    refreshHudNow();
    state.ready = true;
    M3.ready = true;
    requestAnimationFrame(loop);
  } catch (e) {
    state.error = String(e && e.stack ? e.stack : e);
    el.perf.textContent = "초기화 오류: " + (e && e.message ? e.message : e);
    console.error("[M3] init error:", e);
  }
}

init();
