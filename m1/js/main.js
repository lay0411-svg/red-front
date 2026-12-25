// 붉은 전선 M1 — WebGL2 수직 슬라이스 진입점 (HUD·카메라·날씨 전환·루프)

import { loadAtlas, loadImage } from "./atlas.js";
import { Renderer, WEATHER, SIN50, COS50, WORLD_W, WORLD_H } from "./renderer.js";
import { Sim, PROPS } from "./sim.js";
import { Fallback2D } from "./fallback2d.js";

const canvas = document.getElementById("gl");
const el = {
  badge: document.getElementById("badge"),
  perf: document.getElementById("perfRow"),
  weatherBtns: [...document.querySelectorAll("#weatherRow button")],
  zoomBtns: [...document.querySelectorAll("#zoomRow button")],
  combatBtn: document.getElementById("combatBtn"),
};

const PX_A = 36;   // A안: 1m = 36 CSS px (병사 ≈ 40 CSS px)
const PX_B = 22;   // B안: 1m = 22 CSS px (병사 ≈ 25 CSS px, Hark '약 26')
const ZOOM_A = 0, ZOOM_B = 1;
const ZOOM_DUR = 0.6;  // A↔B 전환 0.6초

const state = {
  ready: false,
  error: null,
  backend: "webgl2",
  weather: "day",
  weatherPrev: "day",
  wMix: 1,
  zoomMode: "auto",      // 'A' | 'B' | 'auto' (기본: A안 + 교전 시 B안 자동 줌아웃)
  zoomT: ZOOM_A,         // 0=A ... 1=B
  zoomTarget: ZOOM_A,
  zoomFrom: ZOOM_A,
  zoomAnimT: ZOOM_DUR,
  panX: 0, panY: 0,      // 드래그 카메라 이동 (m)
  time: 0,
  paused: false,
  frames: 0,
  ring: [],              // 최근 프레임 시간(ms)
  lastMs: 16.7,
  pxPerM: PX_A,
  atlasSource: "placeholder",
  combatActive: false,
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

// ---------------------------------------------------------------- 날씨 보간
function mixWeather() {
  const A = WEATHER[state.weatherPrev], B = WEATHER[state.weather];
  const k = state.wMix * state.wMix * (3 - 2 * state.wMix);   // smoothstep
  const p = {};
  for (const key of ["rain", "cloud", "vig", "grain", "fog", "lightPre", "lightPost", "bloom", "night"]) {
    p[key] = A[key] + (B[key] - A[key]) * k;
  }
  p.fogColor = [0, 1, 2].map((i) => A.fogColor[i] + (B.fogColor[i] - A.fogColor[i]) * k);
  return {
    prev: state.weatherPrev, cur: state.weather, lutMix: k, params: p,
    rainAmt: p.rain, wetAmt: p.rain, nightAmt: p.night, cloudAmt: p.cloud,
  };
}

// ---------------------------------------------------------------- 상태 전환 API
function setWeather(w) {
  if (!WEATHER[w] || w === state.weather) { syncButtons(); return; }
  state.weatherPrev = state.weather;
  state.weather = w;
  state.wMix = 0;
  syncButtons();
}

function setZoomMode(z) {
  if (!["A", "B", "auto"].includes(z)) return;
  state.zoomMode = z;
  if (z !== "auto") { state.panX = 0; state.panY = 0; }
  syncButtons();
}

function snapZoom() {
  const t = state.zoomMode === "A" ? ZOOM_A : state.zoomMode === "B" ? ZOOM_B : (sim.combat ? ZOOM_B : ZOOM_A);
  state.zoomTarget = t; state.zoomFrom = t; state.zoomT = t; state.zoomAnimT = ZOOM_DUR;
}

function startCombat() {
  sim.startCombat();
  state.combatActive = true;
  syncButtons();
}

function setCalm() {
  sim.setCalm();
  state.combatActive = false;
  syncButtons();
}

function syncButtons() {
  for (const b of el.weatherBtns) b.classList.toggle("on", b.dataset.w === state.weather);
  for (const b of el.zoomBtns) b.classList.toggle("on", b.dataset.z === state.zoomMode);
  el.combatBtn.classList.toggle("active", sim.combat);
  el.combatBtn.textContent = sim.combat ? "⚔ 교전 중… (다시 누르면 새 교전)" : "⚔ 교전 발동";
}

// ---------------------------------------------------------------- 카메라
function computeCam() {
  const S = PX_A + (PX_B - PX_A) * state.zoomT;
  const halfW = (canvas.clientWidth || 390) / 2 / S;
  const halfH = (canvas.clientHeight || 844) / 2 / (S * SIN50);
  const maxPanX = Math.max(0, WORLD_W / 2 - halfW);
  const baseY0 = 4.3 * (1 - state.zoomT);  // A안: 적·아군이 HUD 위 화면 중앙에 오도록 +4.3m, B안: 배경 전체
  const maxPanY = Math.max(0, WORLD_H / 2 - halfH - Math.abs(baseY0));
  state.panX = Math.max(-maxPanX, Math.min(maxPanX, state.panX));
  state.panY = Math.max(-maxPanY, Math.min(maxPanY, state.panY));
  const baseY = 4.3 * (1 - state.zoomT);
  const tr = sim.trauma;
  const s = tr * tr;
  const t = state.time;
  return {
    x: state.panX,
    y: baseY + state.panY,
    S,
    shakeX: 6.0 * s * vnoise(t * 18, 1.3),
    shakeY: 6.0 * s * vnoise(t * 18, 7.7),
    shakeRot: (0.6 * Math.PI / 180) * s * vnoise(t * 15, 4.2),
  };
}

// ---------------------------------------------------------------- 프레임 조립/갱신
function update(dt) {
  state.time += dt;
  if (state.wMix < 1) state.wMix = Math.min(1, state.wMix + dt / 0.35);

  // 줌 목표: A/B 고정 또는 자동(교전 시 B안까지 줌아웃) → 0.6초 smoothstep 전환
  const target = state.zoomMode === "A" ? ZOOM_A : state.zoomMode === "B" ? ZOOM_B : (sim.combat ? ZOOM_B : ZOOM_A);
  if (target !== state.zoomTarget) {
    state.zoomTarget = target; state.zoomFrom = state.zoomT; state.zoomAnimT = 0;
  }
  if (state.zoomAnimT < ZOOM_DUR) {
    state.zoomAnimT = Math.min(ZOOM_DUR, state.zoomAnimT + dt);
    const u = state.zoomAnimT / ZOOM_DUR;
    const e = u * u * (3 - 2 * u);
    state.zoomT = state.zoomFrom + (state.zoomTarget - state.zoomFrom) * e;
  }

  state.pxPerM = PX_A + (PX_B - PX_A) * state.zoomT;
  sim.update(dt, state.pxPerM);
  state.combatActive = sim.combat;

  // 비 입자 갱신 (렌더 전)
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
      role: u.role, x: u.x, y: u.y, facing: u.facing,
      moving: u.moving, walkPhase: u.walkPhase, muzzleT: u.muzzleT,
      dead: !u.alive, hitT: u.hitT, alpha: u.alpha, tint: u.tint, scale: u.scale,
    })),
    props: PROPS,
    particles: sim.particles,
    decals: sim.decals,
    lights: sim.lights,
    tracers: sim.tracers,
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
function updateHud(now) {
  const ms = avgMs();
  const fps = ms > 0 ? 1000 / ms : 0;
  const soldierPx = 1.75 * state.pxPerM * COS50;
  const zmode = state.zoomMode === "A" ? "A안" : state.zoomMode === "B" ? "B안" : (sim.combat ? "자동→B안" : "자동→A안");
  const c = sim.counts();
  el.perf.textContent =
    `FPS ${fps.toFixed(0)} · ${ms.toFixed(1)} ms · ` +
    `${zmode} ${soldierPx.toFixed(0)}px · zoom ${(state.pxPerM / PX_A).toFixed(2)}× · ` +
    `아군 ${c.alliesAlive} : 적 ${c.enemiesAlive}`;
  state.lastHud = performance.now();
}

// ---------------------------------------------------------------- 입력
el.weatherBtns.forEach((b) => b.addEventListener("click", () => setWeather(b.dataset.w)));
el.zoomBtns.forEach((b) => b.addEventListener("click", () => setZoomMode(b.dataset.z)));
el.combatBtn.addEventListener("click", () => {
  if (sim.combat) startCombat(); else startCombat();
});

// 캔버스 드래그: 카메라 이동
let drag = null;
canvas.addEventListener("pointerdown", (e) => {
  drag = { id: e.pointerId, x: e.clientX, y: e.clientY, panX: state.panX, panY: state.panY };
  try { canvas.setPointerCapture(e.pointerId); } catch (_) { /* noop */ }
});
canvas.addEventListener("pointermove", (e) => {
  if (!drag || e.pointerId !== drag.id) return;
  const S = state.pxPerM;
  const dx = (e.clientX - drag.x) / S;
  const dy = (e.clientY - drag.y) / (S * SIN50);
  state.panX = drag.panX - dx;
  state.panY = drag.panY - dy;
});
const endDrag = (e) => { if (drag && e.pointerId === drag.id) drag = null; };
canvas.addEventListener("pointerup", endDrag);
canvas.addEventListener("pointercancel", endDrag);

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
    // 긴 프레임도 시뮬레이션은 0.05s 이상 한 번에 진행하지 않게 나눠서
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
  if (now - (state.lastHud || 0) > 180) updateHud(now);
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
  const M1 = (window.__M1 = window.__M1 || {});
  M1.state = state;
  M1.sim = sim;
  M1.setWeather = setWeather;
  M1.setZoomMode = setZoomMode;
  M1.snapZoom = snapZoom;
  M1.startCombat = startCombat;
  M1.setCalm = setCalm;
  M1.advance = advance;
  M1.pause = (p) => { state.paused = !!p; };
  M1.forceExplosion = (x, y) => sim.explode(x === undefined ? 3.2 : x, y === undefined ? 9.4 : y);
  M1.getStats = () => {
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
      zoomT: state.zoomT,
      pxPerM: state.pxPerM,
      soldierCssPx: 1.75 * state.pxPerM * COS50,
      combat: sim.combat,
      combatTime: sim.combatTime,
      counts: sim.counts(),
      tracers: sim.tracers.length,
      particles: sim.particles.length,
      lights: sim.lights.length,
      trauma: sim.trauma,
      simStats: { ...sim.stats },
      avgMs: avgMs(),
      p95Ms: p95Ms(),
      fps: 1000 / Math.max(0.001, avgMs()),
      frames: state.frames,
      paused: state.paused,
      canvas: [canvas.width, canvas.height],
      css: [canvas.clientWidth, canvas.clientHeight],
      dpr: window.devicePixelRatio || 1,
    };
  };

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
      console.warn("[M1] WebGL2 초기화 실패 → Canvas2D 폴백:", e && e.message);
      renderer = new Fallback2D(canvas, atlas, images);
      backend2d = true;
      state.backend = "canvas2d";
    }
    M1.renderer = renderer;

    // HUD 배지: 아틀라스 출처를 정직하게 표기
    if (atlas.isBlender) {
      el.badge.textContent = "Blender 아틀라스 렌더 적용됨";
      el.badge.classList.add("blender");
    } else {
      el.badge.textContent = "임시 스프라이트 · 플레이스홀더 (Blender 아틀라스 대기)" + (backend2d ? " · Canvas2D 폴백" : "");
    }

    window.addEventListener("resize", () => {
      if (renderer && renderer.resize) renderer.resize(true);
    });

    syncButtons();
    updateHud(performance.now());
    state.ready = true;
    M1.ready = true;
    requestAnimationFrame(loop);
  } catch (e) {
    state.error = String(e && e.stack ? e.stack : e);
    el.perf.textContent = "초기화 오류: " + (e && e.message ? e.message : e);
    console.error("[M1] init error:", e);
  }
}

init();
