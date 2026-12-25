// 붉은 전선 M4-A — 실감나는 WW2 전투 사운드 엔진 (Web Audio API · 절차 합성 + 경량 CC0 단발 샘플 하이브리드)
//
// · 경량 CC0 1.0 샘플(assets/audio/*.mp3, 16종 약 65KB · v14-A2 검증분 재사용)을 먼저 시도하고,
//   미로드·디코드 실패 시 노이즈 셰이핑·엔벨로프·밴드패스·피치 변조 절차 합성으로 자동 폴백.
// · 아이폰 Safari: 첫 터치/포인터다운에서 AudioContext 생성·resume(unlock), 백그라운드(visibilitychange) 시 suspend.
// · 동시 발음 상한: 총성 4 · 기관총 3 · 폭발 3 · 환경음 2 (sfx 4) — 초과 시 가장 오래된 노드 정리(evict).
// · 최소 발음 간격 80ms(같은 소리 유형) · 25m 거리 감쇠(Distance Attenuation) · 마스터 DynamicsCompressorNode 리미터.
// · 효과음 8종: rifle(M1 개런드) / kar98(Kar98 저음 톤) / mg(M1919 연사) / grenade / mortarWhistle+mortarBoom /
//   jeep(저음 엔진 루프) / rain·wind(날씨 연동 환경음) / capture(거점 점령) / reinforce(병력 증원) + ricochet·thud(도탄·흙)

export const AUDIO_CAPS = { gun: 4, mg: 3, explosion: 3, ambient: 2, sfx: 4 };
export const AUDIO_MIN_GAP_MS = 80;
export const AUDIO_RANGE_M = 25;
export const LIMITER = { threshold: -18, knee: 12, ratio: 12, attack: 0.003, release: 0.18 };
export const SOUND_KINDS = [
  "rifle", "kar98", "mg", "grenade", "mortarWhistle", "mortarBoom",
  "jeep", "rain", "wind", "capture", "reinforce", "ricochet", "thud", "flare", "airstrike",
  "charge", "smoke",
];
export const SAMPLE_FILES = [
  "gun_rifle_1", "gun_rifle_2", "gun_sniper_1", "gun_mg_1", "gun_mg_2",
  "boom_1", "boom_2", "boom_far", "ric_1", "ric_2", "ric_3",
  "hit_dirt_1", "hit_dirt_2", "veh_idle", "rain_loop", "wind_loop",
];
const SAMPLE_MAP = {
  rifle: ["gun_rifle_1", "gun_rifle_2"],
  kar98: ["gun_sniper_1"],
  mg: ["gun_mg_1", "gun_mg_2"],
  grenade: ["boom_1"],
  mortarBoom: ["boom_2", "boom_far"],
  ricochet: ["ric_1", "ric_2", "ric_3"],
  thud: ["hit_dirt_1", "hit_dirt_2"],
};
const CATEGORY = {
  rifle: "gun", kar98: "gun", mg: "mg", grenade: "explosion", mortarBoom: "explosion", mortarWhistle: "explosion",
  airstrike: "explosion",
  ricochet: "sfx", thud: "sfx", capture: "sfx", reinforce: "sfx", flare: "sfx", charge: "sfx", smoke: "sfx",
};
const NO_DIST = new Set(["capture", "reinforce", "charge"]);

const rnd = (a, b) => a + Math.random() * (b - a);
const pick = (a) => a[Math.floor(Math.random() * a.length)];
const nowMs = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

export class AudioEngine {
  constructor() {
    this.ctx = null;
    this.limiter = null;
    this.master = null;
    this.bus = null;
    this.muted = false;
    this.unlocked = false;
    this.ready = false;
    this.error = null;
    this.base = "./assets/audio/";
    this.caps = { ...AUDIO_CAPS };
    this.minGapMs = AUDIO_MIN_GAP_MS;
    this.rangeM = AUDIO_RANGE_M;
    this.raw = {};
    this.buffers = {};
    this.fetchOk = 0; this.fetchFail = 0;
    this.sampleOk = 0; this.sampleFail = 0;
    this.lastAt = {};
    this.activeList = { gun: [], mg: [], explosion: [], ambient: [], sfx: [] };
    this.maxActive = { gun: 0, mg: 0, explosion: 0, ambient: 0, sfx: 0 };
    this.listener = { x: 0, y: 0 };
    this.loops = { engine: null, rain: null, wind: null };
    this.weather = { rainAmt: 0, nightAmt: 0, weather: "day" };
    this.engine = { speed: 0, moving: false };
    this._noise = null;
    this._lastFrame = 0;
    this._decoding = false;
    this._decodeDone = false;
    this.stats = {
      total: 0, played: 0, sampled: 0, procedural: 0,
      droppedMuted: 0, droppedLocked: 0, droppedGap: 0, droppedDist: 0, droppedCap: 0,
      byKind: {}, evicted: 0,
    };
  }

  // ---------------------------------------------------------------- 프리로드 (AudioContext 없이 fetch만)
  async preload(base) {
    if (base) this.base = base;
    const jobs = SAMPLE_FILES.map(async (name) => {
      try {
        const url = new URL(this.base + name + ".mp3", document.baseURI).href;
        const r = await fetch(url);
        if (!r.ok) throw new Error("HTTP " + r.status);
        this.raw[name] = await r.arrayBuffer();
        this.fetchOk++;
      } catch (e) {
        this.fetchFail++;
      }
    });
    await Promise.all(jobs);
    if (this.ctx) this._decodeRaw();
    return { fetchOk: this.fetchOk, fetchFail: this.fetchFail };
  }

  // ---------------------------------------------------------------- 첫 터치 unlock
  unlock() {
    try {
      if (!this.ctx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) { this.error = "no_audiocontext"; return false; }
        this.ctx = new AC();
        const c = this.ctx;
        // 마스터 체인: 소스 → bus → DynamicsCompressorNode 리미터 → master(gain) → destination
        this.limiter = c.createDynamicsCompressor();
        this.limiter.threshold.value = LIMITER.threshold;
        this.limiter.knee.value = LIMITER.knee;
        this.limiter.ratio.value = LIMITER.ratio;
        this.limiter.attack.value = LIMITER.attack;
        this.limiter.release.value = LIMITER.release;
        this.master = c.createGain();
        this.master.gain.value = this.muted ? 0 : 0.85;
        this.bus = c.createGain();
        this.bus.gain.value = 1.0;
        this.bus.connect(this.limiter);
        this.limiter.connect(this.master);
        this.master.connect(c.destination);
        this._decodeRaw();
      }
      if (this.ctx.state === "suspended") {
        const p = this.ctx.resume();
        if (p && p.catch) p.catch(() => {});
      }
      this.unlocked = true;
      return true;
    } catch (e) {
      this.error = String(e && e.message ? e.message : e);
      return false;
    }
  }

  _decodeRaw() {
    if (!this.ctx || this._decoding || this._decodeDone) return;
    this._decoding = true;
    const c = this.ctx;
    const names = Object.keys(this.raw).filter((n) => !this.buffers[n]);
    if (!names.length) { this._decoding = false; this._decodeDone = true; this.ready = this.sampleOk > 0; return; }
    let left = names.length;
    const done = () => {
      if (--left > 0) return;
      this._decoding = false;
      this._decodeDone = true;
      this.ready = this.sampleOk > 0;
      this._ensureLoops();
    };
    for (const n of names) {
      let fin = false;
      const ok = (bf) => { if (fin) return; fin = true; this.buffers[n] = bf; this.sampleOk++; done(); };
      const bad = () => { if (fin) return; fin = true; this.sampleFail++; done(); };
      try {
        const copy = this.raw[n].slice(0);
        const pr = c.decodeAudioData(copy, ok, bad);
        if (pr && pr.catch) pr.catch(() => bad());
      } catch (e) { bad(); }
    }
  }

  setHidden(hidden) {
    if (!this.ctx) return;
    try {
      if (hidden) { const p = this.ctx.suspend(); if (p && p.catch) p.catch(() => {}); }
      else if (this.unlocked) { const p = this.ctx.resume(); if (p && p.catch) p.catch(() => {}); }
    } catch (e) { /* 무음 */ }
  }

  setMuted(m) {
    this.muted = !!m;
    if (this.master && this.ctx) {
      try { this.master.gain.setTargetAtTime(this.muted ? 0 : 0.85, this.ctx.currentTime, 0.02); } catch (e) { this.master.gain.value = this.muted ? 0 : 0.85; }
    }
    return this.muted;
  }
  toggleMute() { return this.setMuted(!this.muted); }

  setListener(x, y) { this.listener.x = x; this.listener.y = y; }
  setWeather(weather, rainAmt, nightAmt) {
    this.weather.weather = weather || "day";
    this.weather.rainAmt = Math.max(0, Math.min(1, rainAmt || 0));
    this.weather.nightAmt = Math.max(0, Math.min(1, nightAmt || 0));
  }
  setEngine(speed, moving) { this.engine.speed = speed || 0; this.engine.moving = !!moving; }

  // ---------------------------------------------------------------- 절차 합성 헬퍼
  _noiseBuf() {
    if (this._noise) return this._noise;
    const c = this.ctx, sr = c.sampleRate, n = Math.floor(sr * 1.0);
    const b = c.createBuffer(1, n, sr), d = b.getChannelData(0);
    for (let i = 0; i < n; i++) d[i] = Math.random() * 2 - 1;
    this._noise = b;
    return b;
  }
  _env(g, t, a, peak, decay, hold = 0) {
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(Math.max(0.0002, peak), t + a);
    if (hold) g.gain.setValueAtTime(Math.max(0.0002, peak * 0.72), t + a + hold);
    g.gain.exponentialRampToValueAtTime(0.0001, t + a + hold + decay);
  }
  _noiseLayer(out, t, dur, type, freq, q, peak, attack, decay, sweepTo) {
    const c = this.ctx;
    const src = c.createBufferSource(); src.buffer = this._noiseBuf();
    const f = c.createBiquadFilter(); f.type = type; f.frequency.setValueAtTime(freq, t); f.Q.value = q || 0.8;
    if (sweepTo) f.frequency.exponentialRampToValueAtTime(sweepTo, t + dur);
    const g = c.createGain();
    this._env(g, t, attack || 0.003, peak, decay || dur);
    src.connect(f); f.connect(g); g.connect(out);
    src.start(t, rnd(0, 0.6), dur + 0.05);
    return src;
  }
  _toneLayer(out, t, type, f0, f1, dur, peak, attack = 0.004, decay = dur) {
    const c = this.ctx;
    const o = c.createOscillator(); o.type = type;
    o.frequency.setValueAtTime(f0, t);
    if (f1 && f1 !== f0) o.frequency.exponentialRampToValueAtTime(Math.max(1, f1), t + dur);
    const g = c.createGain();
    this._env(g, t, attack, peak, decay);
    o.connect(g); g.connect(out);
    o.start(t); o.stop(t + attack + decay + 0.05);
    return o;
  }

  // 절차 합성 단발 (샘플 미사용/실패 시 폴백 및 원거리 레이어) → { src(주 노드), dur }
  _procedural(kind, out, t) {
    let main = null, dur = 0.3;
    switch (kind) {
      case "rifle":   // M1 개런드: 중저역 크랙 + 둔탁한 반동
        main = this._noiseLayer(out, t, 0.24, "bandpass", 1500, 0.7, 0.95, 0.001, 0.2, 520);
        this._toneLayer(out, t, "sine", 135, 52, 0.11, 0.6);
        this._noiseLayer(out, t + 0.01, 0.35, "lowpass", 900, 0.6, 0.22, 0.01, 0.32);
        dur = 0.39; break;
      case "kar98":   // Kar98k: 더 단단하고 높은 크랙 + 낮게 깔리는 저음
        main = this._noiseLayer(out, t, 0.16, "bandpass", 2500, 1.3, 1.0, 0.001, 0.12, 1200);
        this._toneLayer(out, t, "sine", 96, 42, 0.17, 0.78);
        this._noiseLayer(out, t + 0.012, 0.42, "bandpass", 700, 0.8, 0.28, 0.02, 0.4);
        dur = 0.45; break;
      case "mg":      // M1919: 짧고 건조한 연사 1발
        main = this._noiseLayer(out, t, 0.085, "bandpass", 1900, 0.9, 0.82, 0.001, 0.07, 800);
        this._toneLayer(out, t, "sine", 120, 60, 0.07, 0.45);
        dur = 0.12; break;
      case "grenade": // 수류탄 폭발
        main = this._noiseLayer(out, t, 0.62, "lowpass", 2400, 0.5, 1.0, 0.002, 0.55, 160);
        this._toneLayer(out, t, "sine", 82, 30, 0.45, 0.95);
        dur = 0.65; break;
      case "mortarBoom": // 박격포: 더 묵직하고 긴 저역
        main = this._noiseLayer(out, t, 0.95, "lowpass", 1700, 0.5, 1.0, 0.003, 0.88, 90);
        this._toneLayer(out, t, "sine", 68, 24, 0.75, 1.0);
        this._noiseLayer(out, t, 0.05, "highpass", 1800, 0.5, 0.5, 0.001, 0.045);
        dur = 0.98; break;
      case "mortarWhistle": // 낙하 휘슬: 하강 피치 톤 + 바람
        main = this._toneLayer(out, t, "sine", 1560, 430, 1.25, 0.12, 0.08, 1.2);
        this._noiseLayer(out, t, 1.25, "bandpass", 1600, 2.2, 0.08, 0.1, 1.1, 520);
        dur = 1.3; break;
      case "ricochet": // 도탄 핑: 높은 금속성 피치 하강
        main = this._toneLayer(out, t, "triangle", 2700, 880, 0.26, 0.34, 0.002, 0.24);
        this._noiseLayer(out, t, 0.09, "bandpass", 3400, 2.6, 0.3, 0.001, 0.08);
        dur = 0.28; break;
      case "thud":    // 흙·모래 탄착 둔탁음
        main = this._noiseLayer(out, t, 0.12, "lowpass", 520, 0.7, 0.5, 0.002, 0.1);
        this._toneLayer(out, t, "sine", 115, 55, 0.08, 0.32);
        dur = 0.14; break;
      case "capture": // 거점 점령 신호음: 상승 2음 차임
        main = this._toneLayer(out, t, "triangle", 660, 660, 0.12, 0.3, 0.006, 0.12);
        this._toneLayer(out, t + 0.13, "triangle", 880, 990, 0.3, 0.34, 0.008, 0.28);
        dur = 0.46; break;
      case "reinforce": // 병력 증원 클릭음
        main = this._toneLayer(out, t, "square", 520, 520, 0.045, 0.12, 0.002, 0.045);
        this._toneLayer(out, t + 0.05, "square", 780, 780, 0.06, 0.1, 0.002, 0.055);
        dur = 0.13; break;
      case "flare": // 조명탄: 상승하는 밝은 삑- + 바람 하스
        main = this._toneLayer(out, t, "triangle", 720, 1750, 0.55, 0.22, 0.03, 0.55);
        this._noiseLayer(out, t, 0.7, "bandpass", 2400, 2.0, 0.12, 0.05, 0.65, 1400);
        dur = 0.75; break;
      case "airstrike": // 전투기 근접: 저음 프로펠러 통과 + 공기 찢김
        main = this._noiseLayer(out, t, 1.5, "bandpass", 1500, 0.8, 0.7, 0.25, 1.3, 260);
        this._toneLayer(out, t, "sawtooth", 95, 45, 1.3, 0.45, 0.2, 1.2);
        this._toneLayer(out, t + 0.1, "sine", 60, 34, 0.4, 0.35, 0.05, 0.35);
        dur = 1.55; break;
      case "charge": // M4-C 전군 돌격: 나팔 3음(G4-C5-E5) + 호루라기 트릴
        main = this._toneLayer(out, t, "sawtooth", 392, 392, 0.16, 0.2, 0.02, 0.15);
        this._toneLayer(out, t, "triangle", 392, 392, 0.16, 0.24, 0.012, 0.15);
        this._toneLayer(out, t + 0.17, "sawtooth", 523.25, 523.25, 0.16, 0.22, 0.015, 0.15);
        this._toneLayer(out, t + 0.17, "triangle", 523.25, 523.25, 0.16, 0.26, 0.012, 0.15);
        this._toneLayer(out, t + 0.34, "sawtooth", 659.25, 659.25, 0.34, 0.24, 0.015, 0.32);
        this._toneLayer(out, t + 0.34, "triangle", 659.25, 659.25, 0.34, 0.28, 0.01, 0.32);
        this._toneLayer(out, t + 0.42, "sine", 2350, 2600, 0.16, 0.09, 0.01, 0.13);
        this._toneLayer(out, t + 0.56, "sine", 2500, 2200, 0.14, 0.07, 0.01, 0.12);
        this._noiseLayer(out, t, 0.6, "bandpass", 1200, 1.2, 0.12, 0.02, 0.55);
        dur = 0.75; break;
      case "smoke": // M4-C 연막탄: 쉬이익 — 고역 노이즈 하강 + 둔탁한 팝
        main = this._noiseLayer(out, t, 1.15, "bandpass", 3600, 0.9, 0.5, 0.02, 1.05, 1400);
        this._noiseLayer(out, t, 0.9, "highpass", 2000, 0.6, 0.2, 0.05, 0.8);
        this._toneLayer(out, t, "sine", 150, 70, 0.1, 0.28, 0.004, 0.09);
        dur = 1.2; break;
      default:
        main = this._noiseLayer(out, t, 0.15, "bandpass", 1200, 0.8, 0.4, 0.002, 0.14);
    }
    return { src: main, dur };
  }

  // ---------------------------------------------------------------- 단발 재생
  play(kind, x, y, opt) {
    const st = this.stats;
    st.total++;
    if (!CATEGORY[kind]) kind = "rifle";
    if (this.muted) { st.droppedMuted++; return false; }
    const c = this.ctx;
    if (!c || c.state !== "running") { st.droppedLocked++; return false; }
    const cat = CATEGORY[kind];
    const tNow = nowMs();
    if (tNow - (this.lastAt[cat] === undefined ? -1e9 : this.lastAt[cat]) < this.minGapMs) { st.droppedGap++; return false; }
    let vol = 1;
    if (!NO_DIST.has(kind)) {
      const d = Math.hypot((x || 0) - this.listener.x, (y || 0) - this.listener.y);
      if (d >= this.rangeM) { st.droppedDist++; return false; }
      vol = Math.pow(1 - d / this.rangeM, 1.35);
      if (vol <= 0.01) { st.droppedDist++; return false; }
    }
    this.lastAt[cat] = tNow;

    const cap = this.caps[cat] || 4;
    const list = this.activeList[cat];
    if (list.length >= cap) { this._stopOldest(cat); st.droppedCap++; }

    const t = c.currentTime;
    const out = c.createGain();
    out.gain.value = Math.max(0.02, vol * (opt && opt.vol !== undefined ? opt.vol : 1));
    out.connect(this.bus);
    let srcNode = null, dur = 0.3, usedSample = false;
    try {
      const names = SAMPLE_MAP[kind];
      if (names) {
        const avail = names.filter((n) => this.buffers[n]);
        if (avail.length) {
          const nm = pick(avail);
          const bs = c.createBufferSource();
          bs.buffer = this.buffers[nm];
          let rate = 1;
          if (kind === "rifle") rate = rnd(0.96, 1.05);
          else if (kind === "kar98") rate = rnd(0.88, 0.94);
          else if (kind === "mg") rate = rnd(0.82, 0.9);
          else if (kind === "grenade") rate = rnd(0.92, 1.02);
          else if (kind === "mortarBoom") rate = rnd(0.68, 0.78);
          else if (kind === "ricochet") rate = rnd(1.25, 1.65);
          else if (kind === "thud") rate = rnd(0.7, 0.85);
          bs.playbackRate.value = rate;
          bs.connect(out);
          bs.start(t);
          srcNode = bs;
          dur = bs.buffer.duration / Math.max(0.5, rate);
          usedSample = true;
          st.sampled++;
        }
      }
      if (!usedSample) {
        const pr = this._procedural(kind, out, t);
        srcNode = pr.src; dur = pr.dur;
        st.procedural++;
      } else if (kind === "kar98" || kind === "mortarBoom" || kind === "rifle") {
        // 샘플 위에 합성 저역 레이어를 살짝 얹어 톤 구분·묵직함 보강
        try {
          if (kind === "kar98") this._toneLayer(out, t, "sine", 92, 44, 0.15, 0.4);
          else if (kind === "mortarBoom") this._toneLayer(out, t, "sine", 64, 26, 0.6, 0.62);
          else this._toneLayer(out, t, "sine", 128, 56, 0.09, 0.28);
        } catch (e2) { /* 레이어 생략 */ }
      }
    } catch (e) {
      try { out.disconnect(); } catch (e2) { /* 무음 */ }
      st.droppedLocked++;
      return false;
    }
    if (!srcNode) { try { out.disconnect(); } catch (e2) { /* 무음 */ } return false; }

    const entry = { cat, kind, src: srcNode, gain: out, done: false, dur, at: tNow };
    list.push(entry);
    if (list.length > this.maxActive[cat]) this.maxActive[cat] = list.length;
    srcNode.onended = () => this._finish(entry);
    entry.timer = setTimeout(() => this._finish(entry), Math.max(80, dur * 1000 + 600));
    st.played++;
    st.byKind[kind] = (st.byKind[kind] || 0) + 1;
    return true;
  }

  _finish(entry) {
    if (entry.done) return;
    entry.done = true;
    clearTimeout(entry.timer);
    const list = this.activeList[entry.cat];
    const i = list.indexOf(entry);
    if (i >= 0) list.splice(i, 1);
    try { entry.src.onended = null; } catch (e) { /* 무음 */ }
    try { entry.gain.disconnect(); } catch (e) { /* 무음 */ }
  }
  _stopOldest(cat) {
    const list = this.activeList[cat];
    if (!list.length) return;
    const e = list[0];
    if (!e || !e.src) { list.shift(); return; }
    this.stats.evicted++;
    try { e.src.stop(); } catch (err) { /* 이미 종료 */ }
    this._finish(e);
  }

  // ---------------------------------------------------------------- 환경음·엔진 루프 (상한 2)
  _ensureLoops() {
    const c = this.ctx;
    if (!c || !this.bus || !this._decodeDone) return;
    const mkLoop = (name, bufName, type, freq, q) => {
      if (this.loops[name]) return;
      let src;
      const buf = bufName && this.buffers[bufName];
      src = c.createBufferSource();
      if (buf) src.buffer = buf;
      else { src.buffer = this._noiseBuf(); }
      src.loop = true;
      const f = c.createBiquadFilter(); f.type = type; f.frequency.value = freq; f.Q.value = q || 0.7;
      const g = c.createGain(); g.gain.value = 0;
      src.connect(f); f.connect(g); g.connect(this.bus);
      try { src.start(); } catch (e) { return; }
      this.loops[name] = { src, filter: f, gain: g, sampled: !!buf };
    };
    mkLoop("engine", "veh_idle", "lowpass", 340, 0.6);
    mkLoop("rain", "rain_loop", "bandpass", 1700, 0.35);
    mkLoop("wind", "wind_loop", "lowpass", 520, 0.5);
  }

  frame() {
    const c = this.ctx;
    if (!c || c.state !== "running") return;
    const tNow = nowMs();
    if (tNow - this._lastFrame < 90) return;
    this._lastFrame = tNow;
    this._ensureLoops();
    const t = c.currentTime;
    const L = this.loops;
    const setG = (loop, target, tc = 0.12) => {
      if (!loop) return;
      loop.gain.gain.setTargetAtTime(this.muted ? 0 : Math.max(0, target), t, tc);
    };
    const w = this.weather;
    // 비/바람 환경음: 비·밤 날씨(rainAmt 1) → 빗소리 + 바람, 낮 → 옅은 바람만
    setG(L.rain, 0.20 * w.rainAmt);
    setG(L.wind, 0.04 + 0.07 * w.rainAmt);
    // 지프 엔진 저음: 정차 시 낮게, 주행 시 상승
    const sp = this.engine.moving ? this.engine.speed : 0;
    setG(L.engine, 0.035 + 0.13 * Math.min(1, sp / 8));
    if (L.engine) { try { L.engine.src.playbackRate.setTargetAtTime(0.72 + 0.028 * Math.min(12, sp), t, 0.15); } catch (e) { /* 무음 */ } }
    this.activeList.ambient.length = 0;
    if (L.rain && 0.20 * w.rainAmt > 0.002) this.activeList.ambient.push({ loop: "rain" });
    if (L.wind && (0.04 + 0.07 * w.rainAmt) > 0.002) this.activeList.ambient.push({ loop: "wind" });
    if (this.activeList.ambient.length > this.maxActive.ambient) this.maxActive.ambient = this.activeList.ambient.length;
  }

  info() {
    const c = this.ctx;
    const L = this.loops;
    return {
      available: typeof window !== "undefined" && !!(window.AudioContext || window.webkitAudioContext),
      ctxState: c ? c.state : null,
      sampleRate: c ? c.sampleRate : null,
      unlocked: this.unlocked,
      muted: this.muted,
      ready: this.ready,
      error: this.error,
      fetchOk: this.fetchOk, fetchFail: this.fetchFail,
      sampleOk: this.sampleOk, sampleFail: this.sampleFail,
      caps: { ...this.caps },
      minGapMs: this.minGapMs,
      rangeM: this.rangeM,
      active: {
        gun: this.activeList.gun.length, mg: this.activeList.mg.length,
        explosion: this.activeList.explosion.length, ambient: this.activeList.ambient.length,
        sfx: this.activeList.sfx.length,
      },
      maxActive: { ...this.maxActive },
      limiter: this.limiter ? {
        node: "DynamicsCompressorNode", threshold: this.limiter.threshold.value, knee: this.limiter.knee.value,
        ratio: this.limiter.ratio.value, attack: this.limiter.attack.value, release: this.limiter.release.value,
        connected: !!(this.master && this.bus),
      } : null,
      loops: {
        engine: L.engine ? +L.engine.gain.gain.value.toFixed(3) : null,
        rain: L.rain ? +L.rain.gain.gain.value.toFixed(3) : null,
        wind: L.wind ? +L.wind.gain.gain.value.toFixed(3) : null,
        sampled: { engine: L.engine ? L.engine.sampled : null, rain: L.rain ? L.rain.sampled : null, wind: L.wind ? L.wind.sampled : null },
      },
      listener: { ...this.listener },
      weather: { ...this.weather },
      engine: { ...this.engine },
      stats: { ...this.stats, byKind: { ...this.stats.byKind } },
    };
  }

  // 테스트용: 활성 목록·통계 초기화 (실제 오디오 노드는 정상 종료)
  _resetStats() {
    for (const cat of Object.keys(this.activeList)) {
      if (cat === "ambient") { this.activeList.ambient.length = 0; continue; }
      while (this.activeList[cat].length) this._stopOldest(cat);
    }
    this.stats.total = 0; this.stats.played = 0; this.stats.sampled = 0; this.stats.procedural = 0;
    this.stats.droppedMuted = 0; this.stats.droppedLocked = 0; this.stats.droppedGap = 0;
    this.stats.droppedDist = 0; this.stats.droppedCap = 0; this.stats.evicted = 0;
    this.stats.byKind = {};
    this.lastAt = {};
    for (const k of Object.keys(this.maxActive)) this.maxActive[k] = 0;
  }
}

export const audio = new AudioEngine();
export default audio;
