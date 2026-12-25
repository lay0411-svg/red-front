// 붉은 전선 M1 — 자체 경량 WebGL2 렌더러 (외부 라이브러리 0)
//
// 파이프라인 (매 프레임)
//   1) scene FBO : 배경(오프스크린 베이스 + 구름 그림자) → 지면 데칼 → 스프라이트(y정렬) → 파티클(연기·흙)
//   2) light FBO : 가산 합성 — 동적 점광원(총구화염·폭발·전조등·텐트 등불·불티), 젖은 반사 글로우, 예광탄 스트릭
//   3) post      : 16³ LUT 색보정(낮/비/밤, A→B 보간) + 점광원 프리/포스트 조명 + 블룸 + 안개 + 비네트 + 24Hz 필름 그레인
//   4) rain pass : 화면 위 비 2레이어(원경 140 + 근경 80) + 빗방울 파문(링)
//
// 좌표계: 1m = S CSS px (가로), 세로(지면 깊이) = S·sin50°, 높이(z) = S·cos50°.
//   A안 S=36 (병사 ≈40 CSS px), B안 S=22 (병사 ≈26 CSS px) → zoom 0.611~1.0

import { dir8FromAngle, dir16FromAngle } from "./atlas.js";

export const SIN50 = Math.sin(50 * Math.PI / 180);   // 0.76604
export const COS50 = Math.cos(50 * Math.PI / 180);   // 0.64279
export const WORLD_W = 780 / 44;                     // 17.727 m  (배경 780px ÷ 44 device px/m)
export const WORLD_H = 1688 / (44 * SIN50);          // 50.082 m

// 날씨 프리셋 수치는 Hark/Claude 설계안 + generate_luts.py 주석 기준
// M2.5: envTint — 유닛·지프 vertex color 에 곱하는 환경광 보정(장면 LUT 와 이중 보정 금지, scene FBO 안에서 LUT 를 먼저 받음)
export const WEATHER = {
  day:   { rain: 0.0, cloud: 1.00, vig: 0.28, grain: 0.045, fog: 0.18, fogColor: [0.725, 0.737, 0.706], lightPre: 0.42, lightPost: 0.90, bloom: 0.32, night: 0.0, envTint: [0.96, 0.94, 0.88] },
  rain:  { rain: 1.0, cloud: 0.85, vig: 0.38, grain: 0.060, fog: 0.35, fogColor: [0.494, 0.522, 0.502], lightPre: 0.40, lightPost: 1.00, bloom: 0.34, night: 0.0, envTint: [0.82, 0.86, 0.86] },
  night: { rain: 1.0, cloud: 0.35, vig: 0.48, grain: 0.070, fog: 0.30, fogColor: [0.102, 0.129, 0.149], lightPre: 0.68, lightPost: 0.95, bloom: 0.30, night: 1.0, envTint: [0.60, 0.64, 0.74] },
};
// ※ 밤 envTint: 합의값 [0.45,0.50,0.60] 은 실화면에서 유닛이 순흑 실루엣으로 죽어 2026-12-25 검수에서 [0.60,0.64,0.74] 로 미세 보정.

// M2.5 동화(Blending) 상수 — room 0c7c82ce3f5c 합의 수치
export const BLEND = {
  ao: { rxM: 0.42, ryRatio: 0.76604, alpha: 0.45 },
  shadow: { offX: 0.18, offY: 0.10, rxM: 0.30, ryM: 0.14, alpha: 0.32, nightMul: 0.5, rainMul: 1.1 },
};

// ------------------------------------------------------------------ GLSL
const VS_QUAD = `#version 300 es
precision highp float;
layout(location=0) in vec2 aPos;    // CSS px (x 오른쪽, y 아래)
layout(location=1) in vec2 aUV;
layout(location=2) in vec4 aColor;
uniform vec2 uRes;                  // CSS 크기
out vec2 vUV; out vec4 vColor;
void main(){
  vec2 p = aPos / uRes;
  gl_Position = vec4(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);
  vUV = aUV; vColor = aColor;
}`;

const FS_SPRITE = `#version 300 es
precision highp float;
uniform sampler2D uTex;
in vec2 vUV; in vec4 vColor; out vec4 o;
void main(){
  vec4 t = texture(uTex, vUV);
  o = vec4(t.rgb * vColor.rgb, t.a * vColor.a);
}`;

const FS_SOFT = `#version 300 es
precision highp float;
in vec2 vUV; in vec4 vColor; out vec4 o;
void main(){
  float r = length(vUV - 0.5) * 2.0;
  float a = pow(max(0.0, 1.0 - r), 1.55);
  o = vec4(vColor.rgb, vColor.a * a);
}`;

const VS_FULL = `#version 300 es
precision highp float;
out vec2 vUV;      // v=0 아래(표준 GL uv)
void main(){
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
  vUV = p;
}`;

const FS_BG = `#version 300 es
precision highp float;
uniform vec2 uRes; uniform float uDpr;
uniform vec2 uCam; uniform float uPxPerM;
uniform vec2 uShake; uniform float uShakeRot;
uniform vec2 uWorld;
uniform float uTime; uniform float uCloud;
uniform sampler2D uBG;
in vec2 vUV; out vec4 o;
float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float vnoise(vec2 p){
  vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  float a = hash(i), b = hash(i + vec2(1.0, 0.0)), c = hash(i + vec2(0.0, 1.0)), d = hash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
float fbm(vec2 p){ return 0.62 * vnoise(p) + 0.38 * vnoise(p * 2.07 + 11.3); }
void main(){
  vec2 css = vec2(gl_FragCoord.x / uDpr, uRes.y - gl_FragCoord.y / uDpr);
  vec2 p = css - (uRes * 0.5 + uShake);
  float c = cos(-uShakeRot), s = sin(-uShakeRot);
  p = vec2(p.x * c - p.y * s, p.x * s + p.y * c);
  vec2 world = uCam + vec2(p.x / uPxPerM, p.y / (uPxPerM * 0.766044));
  vec2 uv = world / uWorld + 0.5;
  vec3 col = texture(uBG, clamp(uv, 0.0, 1.0)).rgb;
  // 구름 그림자: 화면 위를 약 8 CSS px/s 로 흐른다 (α 0.18 → ×0.80)
  float n = fbm(world * 0.085 + vec2(uTime * 0.14, uTime * 0.035));
  float cl = smoothstep(0.50, 0.70, n);
  col *= mix(1.0, 0.80, cl * uCloud);
  o = vec4(col, 1.0);
}`;

const FS_LIGHT = `#version 300 es
precision highp float;
uniform float uMode;   // 0 = 점광원 글로우, 1 = 젖은 반사 글로우
uniform float uTime;
in vec2 vUV; in vec4 vColor; out vec4 o;
void main(){
  float a;
  if (uMode < 0.5) {
    float r = length(vUV);
    a = pow(max(0.0, 1.0 - r), 2.6);
  } else {
    float r = length(vec2(vUV.x * 1.9, vUV.y));
    float bands = 0.62 + 0.38 * sin(vUV.y * 17.0 + uTime * 9.0 + vColor.r * 7.0);
    a = pow(max(0.0, 1.0 - r), 2.4) * bands;
  }
  o = vec4(vColor.rgb * vColor.a * a, 1.0);
}`;

const FS_SOLID = `#version 300 es
precision highp float;
in vec4 vColor; out vec4 o;
void main(){ o = vColor; }`;

// 지면 마커 링 (원근 타원) — 거점 게이지 · 이동 마커 · 수류탄/박격포 예고 · 치료 링
const FS_RING = `#version 300 es
precision highp float;
uniform float uRx;      // 링 중심선의 가로 반지름 (CSS px)
uniform float uThick;   // 링 두께 (CSS px)
uniform float uFill;    // 안쪽 채움 알파(0..1)
in vec2 vUV; in vec4 vColor; out vec4 o;
void main(){
  float e = length((vUV - 0.5) * 2.0);
  float rad = e * (uRx + 2.0 * uThick);
  float d = abs(rad - uRx) / max(0.001, uThick);
  float band = 1.0 - smoothstep(0.25, 1.0, d);
  float fill = uFill * (1.0 - smoothstep(uRx * 0.80, uRx, rad));
  o = vec4(vColor.rgb, clamp(max(band, fill) * vColor.a, 0.0, 1.0));
}`;

const FS_TRACER = `#version 300 es
precision highp float;
in vec2 vUV; in vec4 vColor; out vec4 o;   // vUV.x = side(-1..1), vUV.y = 꼬리0→머리1
void main(){
  float core = 1.0 - abs(vUV.x);
  float a = smoothstep(0.0, 0.65, core);
  float tail = mix(0.04, 1.0, vUV.y);
  vec3 col = mix(vec3(1.0, 0.54, 0.17), vec3(1.0, 0.906, 0.69), smoothstep(0.35, 0.95, core));
  o = vec4(col * a * tail * vColor.a, 1.0);
}`;

const FS_POST = `#version 300 es
precision highp float;
uniform sampler2D uScene, uLight, uLutA, uLutB;
uniform float uLutMix, uLightPre, uLightPost, uBloom, uVig, uGrain, uFog, uTime, uAspect;
uniform vec3 uFogColor;
in vec2 vUV; out vec4 o;

vec3 applyLut(sampler2D t, vec3 c){
  // 256×16 배열: pixel(x = r + 16*g, y = b), 각 슬라이스가 16×16
  // 2D 텍스처 선형 필터는 r 방향(슬라이스 안)만 보간하고,
  // g·b 는 슬라이스 경계를 넘지 않도록 직접 4번 샘플링해 삼선형 보간한다.
  c = clamp(c, 0.0, 1.0);
  float r = c.r * 15.0;
  float g = c.g * 15.0;
  float b = c.b * 15.0;
  float g0 = floor(g); float fg = g - g0; float g1 = min(g0 + 1.0, 15.0);
  float b0 = floor(b); float fb = b - b0; float b1 = min(b0 + 1.0, 15.0);
  float u0 = (g0 * 16.0 + r + 0.5) / 256.0;
  float u1 = (g1 * 16.0 + r + 0.5) / 256.0;
  float v0 = (b0 + 0.5) / 16.0;
  float v1 = (b1 + 0.5) / 16.0;
  vec3 c00 = texture(t, vec2(u0, v0)).rgb;
  vec3 c10 = texture(t, vec2(u1, v0)).rgb;
  vec3 c01 = texture(t, vec2(u0, v1)).rgb;
  vec3 c11 = texture(t, vec2(u1, v1)).rgb;
  return mix(mix(c00, c10, fg), mix(c01, c11, fg), fb);
}
float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }

void main(){
  vec2 uv = vUV;
  vec3 sc = texture(uScene, uv).rgb;
  vec3 L  = texture(uLight, uv).rgb;
  vec3 pre = clamp(sc + L * uLightPre, 0.0, 1.5);
  vec3 graded;
  if (uLutMix > 0.999) {
    graded = applyLut(uLutB, pre);
  } else if (uLutMix < 0.001) {
    graded = applyLut(uLutA, pre);
  } else {
    graded = mix(applyLut(uLutA, pre), applyLut(uLutB, pre), uLutMix);
  }

  // 가산 광원 블룸 (light FBO 4방향 탭)
  vec3 glow = vec3(0.0);
  vec2 ts = vec2(textureSize(uLight, 0));
  for (int i = 0; i < 4; i++) {
    float a = float(i) * 1.5707963 + 0.7853982;
    vec2 d = vec2(cos(a), sin(a)) * 3.2 / ts;
    glow += texture(uLight, uv + d).rgb;
  }
  glow *= 0.25;

  vec3 col = graded + L * uLightPost + glow * uBloom;

  // 화면 상단 안개 (상단 40% 구간에서 0→최대)
  float topness = 1.0 - uv.y;
  col = mix(col, uFogColor, uFog * smoothstep(0.60, 1.0, topness));

  // 비네트
  vec2 q = (uv - 0.5) * vec2(uAspect, 1.0);
  float vr = length(q) / 0.62;
  col *= 1.0 - uVig * pow(clamp(vr, 0.0, 1.0), 2.2);

  // 필름 그레인 24Hz, 1 device px
  float g = hash(gl_FragCoord.xy + floor(uTime * 24.0) * vec2(13.7, 7.3)) - 0.5;
  col += g * uGrain * (0.55 + 0.45 * (1.0 - clamp(dot(col, vec3(0.3333)), 0.0, 1.0)));

  o = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;

const VS_RAIN = `#version 300 es
precision highp float;
layout(location=0) in vec2 aPos;
layout(location=1) in vec2 aUV;
layout(location=2) in vec4 aColor;
layout(location=3) in float aMode;   // 0 빗줄기, 1 파문 링
layout(location=4) in float aAux;    // 링 진행도
uniform vec2 uRes;
out vec2 vUV; out vec4 vColor; out float vMode; out float vAux;
void main(){
  vec2 p = aPos / uRes;
  gl_Position = vec4(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);
  vUV = aUV; vColor = aColor; vMode = aMode; vAux = aAux;
}`;

const FS_RAIN = `#version 300 es
precision highp float;
uniform float uAmt;
in vec2 vUV; in vec4 vColor; in float vMode; in float vAux; out vec4 o;
void main(){
  float a;
  if (vMode < 0.5) {
    a = pow(max(0.0, 1.0 - abs(vUV.x)), 1.4) * mix(0.15, 1.0, vUV.y);
  } else {
    float r = length(vUV);
    float rr = 0.25 + 0.65 * vAux;
    a = smoothstep(0.16, 0.0, abs(r - rr)) * (1.0 - vAux);
  }
  a *= vColor.a * uAmt;
  o = vec4(vColor.rgb, clamp(a, 0.0, 1.0));
}`;

// ------------------------------------------------------------------ 렌더러
export class Renderer {
  constructor(canvas, atlas, images) {
    this.canvas = canvas;
    this.atlas = atlas;
    this.manifest = atlas.manifest;
    this.images = images;            // {bg: HTMLImageElement}
    const gl = canvas.getContext("webgl2", {
      alpha: false, antialias: false, depth: false, stencil: false,
      premultipliedAlpha: false, preserveDrawingBuffer: false,
      powerPreference: "high-performance",
    });
    if (!gl) throw new Error("WebGL2 미지원");
    this.gl = gl;
    this.dprCap = 2;
    this.cssW = 390; this.cssH = 844; this.dpr = 2;
    this.time = 0;

    // 캔버스 외형
    this.canvas.style.width = "100%"; this.canvas.style.height = "100%";

    this._initPrograms();
    this._initBuffers();
    this._initTextures();
    this._initAtlasHandle();
    this._initRain();
    this.resize(true);
  }

  // ---------- 초기화 ----------
  _initPrograms() {
    const gl = this.gl;
    const mk = (vs, fs, name) => {
      const p = gl.createProgram();
      const s1 = gl.createShader(gl.VERTEX_SHADER); gl.shaderSource(s1, vs); gl.compileShader(s1);
      if (!gl.getShaderParameter(s1, gl.COMPILE_STATUS)) throw new Error(name + " VS: " + gl.getShaderInfoLog(s1));
      const s2 = gl.createShader(gl.FRAGMENT_SHADER); gl.shaderSource(s2, fs); gl.compileShader(s2);
      if (!gl.getShaderParameter(s2, gl.COMPILE_STATUS)) throw new Error(name + " FS: " + gl.getShaderInfoLog(s2));
      gl.attachShader(p, s1); gl.attachShader(p, s2); gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(name + " LINK: " + gl.getProgramInfoLog(p));
      return p;
    };
    this.p = {
      bg: mk(VS_FULL, FS_BG, "bg"),
      sprite: mk(VS_QUAD, FS_SPRITE, "sprite"),
      soft: mk(VS_QUAD, FS_SOFT, "soft"),
      light: mk(VS_QUAD, FS_LIGHT, "light"),
      tracer: mk(VS_QUAD, FS_TRACER, "tracer"),
      post: mk(VS_FULL, FS_POST, "post"),
      rain: mk(VS_RAIN, FS_RAIN, "rain"),
      solid: mk(VS_QUAD, FS_SOLID, "solid"),
      ring: mk(VS_QUAD, FS_RING, "ring"),
    };
  }

  _initBuffers() {
    const gl = this.gl;
    // 8-float 레이아웃 (pos2, uv2, color4) VAO — sprite / soft / light / tracer 공용
    this.MAXV8 = 6000;
    this.arr8 = new Float32Array(this.MAXV8 * 8);
    this.n8 = 0;
    this.dynBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.dynBuf);
    gl.bufferData(gl.ARRAY_BUFFER, this.arr8.byteLength, gl.DYNAMIC_DRAW);
    this.vao8 = gl.createVertexArray();
    gl.bindVertexArray(this.vao8);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.dynBuf);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 32, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 32, 8);
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 32, 16);
    gl.bindVertexArray(null);

    // 10-float 레이아웃 (pos2, uv2, color4, mode1, aux1) — 비 오버레이
    this.MAXV10 = 2400;
    this.arr10 = new Float32Array(this.MAXV10 * 10);
    this.n10 = 0;
    this.rainBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.rainBuf);
    gl.bufferData(gl.ARRAY_BUFFER, this.arr10.byteLength, gl.DYNAMIC_DRAW);
    this.vao10 = gl.createVertexArray();
    gl.bindVertexArray(this.vao10);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.rainBuf);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 40, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 40, 8);
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 40, 16);
    gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3, 1, gl.FLOAT, false, 40, 32);
    gl.enableVertexAttribArray(4); gl.vertexAttribPointer(4, 1, gl.FLOAT, false, 40, 36);
    gl.bindVertexArray(null);

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
  }

  _texFromImage(img, linear = true) {
    const gl = this.gl;
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    const f = linear ? gl.LINEAR : gl.NEAREST;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, f);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, f);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }

  _initTextures() {
    this.tex = {};
    this.tex.bg = this._texFromImage(this.images.bg, true);
    this.tex.bgW = this.images.bg.naturalWidth || 780;
    this.tex.bgH = this.images.bg.naturalHeight || 1688;
    this.luts = {};
    for (const k of ["day", "rain", "night"]) this.luts[k] = this._texFromImage(this.images.lut[k], true);
    // 아틀라스 시트
    this.atlasTex = {};
    for (const [key, img] of Object.entries(this.atlas.images)) this.atlasTex[key] = this._texFromImage(img, true);
    this.atlasSize = {};
    for (const [key, img] of Object.entries(this.atlas.images)) this.atlasSize[key] = [img.naturalWidth || img.width, img.naturalHeight || img.height];
    if (this.manifest.mode === "split") {
      // Blender split 모드도 sheets 키(legs, torso) 그대로 사용
    }
  }

  _initAtlasHandle() {
    const m = this.manifest;
    this.cell = m.cell || 128;
    this.anchor = m.anchor || { x: 64, y: 116 };
    this.cellBodyPx = m.cellBodyPx || 96;
    if (m.mode === "combined") {
      this.sheetSize = this.atlasSize.soldiers || [1024, 2560];
    }
  }

  // ---------- 크기/FBO ----------
  resize(force = false) {
    const cl = this.canvas;
    const cw = Math.max(1, cl.clientWidth || window.innerWidth || 390);
    const ch = Math.max(1, cl.clientHeight || window.innerHeight || 844);
    const dpr = Math.min(window.devicePixelRatio || 1, this.dprCap);
    const w = Math.max(2, Math.round(cw * dpr));
    const h = Math.max(2, Math.round(ch * dpr));
    if (!force && cw === this.cssW && ch === this.cssH && dpr === this.dpr && cl.width === w && cl.height === h) return false;
    this.cssW = cw; this.cssH = ch; this.dpr = dpr;
    cl.width = w; cl.height = h;
    this._makeTargets();
    this._initRain();
    return true;
  }

  _makeTarget(w, h) {
    const gl = this.gl;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const st = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (st !== gl.FRAMEBUFFER_COMPLETE) throw new Error("FBO incomplete: 0x" + st.toString(16));
    return { fb, tex, w, h };
  }

  _makeTargets() {
    const w = this.canvas.width, h = this.canvas.height;
    // 이전 타깃 정리
    for (const t of [this.scene, this.light]) {
      if (t) { this.gl.deleteFramebuffer(t.fb); this.gl.deleteTexture(t.tex); }
    }
    this.scene = this._makeTarget(w, h);
    const lw = Math.max(2, w >> 1), lh = Math.max(2, h >> 1);
    this.light = this._makeTarget(lw, lh);
    this.lightScale = lw / this.cssW;   // css px → light FBO px
  }

  // ---------- 비 파티클 상태 ----------
  _initRain() {
    const w = this.cssW, h = this.cssH;
    const mkDrops = (n, spMin, spMax, lenMin, lenMax, aMin, aMax, wd) => {
      const a = [];
      for (let i = 0; i < n; i++) {
        a.push({
          x: Math.random() * (w + 120) - 60, y: Math.random() * (h + 80) - 80,
          sp: spMin + Math.random() * (spMax - spMin),
          len: lenMin + Math.random() * (lenMax - lenMin),
          a: aMin + Math.random() * (aMax - aMin), w: wd,
        });
      }
      return a;
    };
    // 원경 140 + 근경 80 = 2레이어 220방울 (Hark 빗줄기 250개 기준)
    this.rain = {
      far: mkDrops(140, 520, 660, 9, 16, 0.16, 0.26, 1.4),
      near: mkDrops(80, 820, 1060, 20, 32, 0.34, 0.52, 2.4),
      ripples: [],
    };
  }

  _updateRain(dt, rainAmt) {
    if (rainAmt <= 0.01) {
      this.rain.ripples.length = 0;
      return;
    }
    const w = this.cssW, h = this.cssH;
    // 빗줄기 기울기 12°
    const dx = Math.sin(12 * Math.PI / 180), dy = Math.cos(12 * Math.PI / 180);
    const step = (arr) => {
      for (const d of arr) {
        d.y += dy * d.sp * dt;
        d.x += dx * d.sp * dt;
        if (d.y > h + 40 || d.x > w + 60) {
          d.y = -60 - Math.random() * 80;
          d.x = Math.random() * (w + 160) - 90;
        }
      }
    };
    step(this.rain.far); step(this.rain.near);
    // 빗방울 파문 (초당 ~26개)
    if (Math.random() < dt * 26 * rainAmt) {
      this.rain.ripples.push({
        x: 30 + Math.random() * (w - 60), y: h * 0.32 + Math.random() * (h * 0.62),
        life: 0, ttl: 0.5 + Math.random() * 0.25, size: 9 + Math.random() * 14,
      });
    }
    for (let i = this.rain.ripples.length - 1; i >= 0; i--) {
      const r = this.rain.ripples[i];
      r.life += dt;
      if (r.life >= r.ttl) this.rain.ripples.splice(i, 1);
    }
  }

  // ---------- 버퍼 쓰기 도우미 ----------
  _v8(x, y, u, v, r, g, b, a) {
    const i = this.n8 * 8;
    const A = this.arr8;
    A[i] = x; A[i + 1] = y; A[i + 2] = u; A[i + 3] = v; A[i + 4] = r; A[i + 5] = g; A[i + 6] = b; A[i + 7] = a;
    this.n8++;
  }
  _quad8(x0, y0, x1, y1, u0, v0, u1, v1, r, g, b, a) {
    this._v8(x0, y0, u0, v0, r, g, b, a);
    this._v8(x1, y0, u1, v0, r, g, b, a);
    this._v8(x1, y1, u1, v1, r, g, b, a);
    this._v8(x0, y0, u0, v0, r, g, b, a);
    this._v8(x1, y1, u1, v1, r, g, b, a);
    this._v8(x0, y1, u0, v1, r, g, b, a);
  }
  _uploadDraw8(prog, tex, count) {
    const gl = this.gl;
    gl.useProgram(prog);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.dynBuf);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.arr8.subarray(0, count * 8));
    gl.bindVertexArray(this.vao8);
    if (tex !== undefined) { gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tex); gl.uniform1i(gl.getUniformLocation(prog, "uTex"), 0); }
    gl.drawArrays(gl.TRIANGLES, 0, count);
    this.n8 = 0;
  }
  _v10(x, y, u, v, r, g, b, a, mode, aux) {
    const i = this.n10 * 10;
    const A = this.arr10;
    A[i] = x; A[i + 1] = y; A[i + 2] = u; A[i + 3] = v; A[i + 4] = r; A[i + 5] = g; A[i + 6] = b; A[i + 7] = a; A[i + 8] = mode; A[i + 9] = aux;
    this.n10++;
  }

  // ---------- 메인 렌더 ----------
  render(frame) {
    const gl = this.gl;
    this.resize(false);
    const cam = frame.cam;
    const cssW = this.cssW, cssH = this.cssH;
    const w = frame.weather;
    this.time = frame.time;

    // 월드 → CSS px
    const cR = Math.cos(cam.shakeRot), sR = Math.sin(cam.shakeRot);
    const cxp = cssW * 0.5 + cam.shakeX, cyp = cssH * 0.5 + cam.shakeY;
    const w2s = (x, y, z = 0) => {
      const dx = (x - cam.x) * cam.S;
      const dy = (y - cam.y) * cam.S * SIN50 - z * cam.S * COS50;
      return [cxp + dx * cR - dy * sR, cyp + dx * sR + dy * cR];
    };
    this._w2s = w2s;
    // 환경 틴트(날씨 프리셋 보간값). 없으면 night/rain 양으로 계산.
    this._envTint = w.envTint || this._envTintFor(w);

    // ================= 1) SCENE FBO =================
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.scene.fb);
    gl.viewport(0, 0, this.scene.w, this.scene.h);
    gl.disable(gl.BLEND);
    gl.clearColor(0.08, 0.085, 0.075, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    // 1a) 배경
    gl.useProgram(this.p.bg);
    gl.bindVertexArray(null);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.tex.bg);
    gl.uniform1i(gl.getUniformLocation(this.p.bg, "uBG"), 0);
    gl.uniform2f(gl.getUniformLocation(this.p.bg, "uRes"), cssW, cssH);
    gl.uniform1f(gl.getUniformLocation(this.p.bg, "uDpr"), this.dpr);
    gl.uniform2f(gl.getUniformLocation(this.p.bg, "uCam"), cam.x, cam.y);
    gl.uniform1f(gl.getUniformLocation(this.p.bg, "uPxPerM"), cam.S);
    gl.uniform2f(gl.getUniformLocation(this.p.bg, "uShake"), cam.shakeX, cam.shakeY);
    gl.uniform1f(gl.getUniformLocation(this.p.bg, "uShakeRot"), cam.shakeRot);
    gl.uniform2f(gl.getUniformLocation(this.p.bg, "uWorld"), WORLD_W, WORLD_H);
    gl.uniform1f(gl.getUniformLocation(this.p.bg, "uTime"), frame.time);
    gl.uniform1f(gl.getUniformLocation(this.p.bg, "uCloud"), w.cloudAmt);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // 1b) 지면 데칼 (폭발 그을음·혈흔)
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    if (frame.decals && frame.decals.length) {
      this.n8 = 0;
      for (const d of frame.decals) {
        const [sx, sy] = w2s(d.x, d.y, 0);
        const rx = d.r * cam.S, ry = d.r * cam.S * SIN50;
        const fade = d.ttl > 3 ? 1 : Math.max(0, d.ttl / 3);
        this._quad8(sx - rx, sy - ry, sx + rx, sy + ry, 0, 0, 1, 1, d.color[0], d.color[1], d.color[2], d.alpha * fade);
      }
      gl.useProgram(this.p.soft);
      gl.uniform2f(gl.getUniformLocation(this.p.soft, "uRes"), cssW, cssH);
      this._uploadDraw8(this.p.soft, undefined, this.n8);
    }

    // 1b-2) 지면 마커 — 거점 게이지 · 이동 마커(녹색 α0.35) · 수류탄/박격포 예고 · 치료 링
    if (frame.markers && frame.markers.length) this._drawGroundMarkers(frame.markers, cam, w2s);

    // 1c) 스프라이트 (병사 + 지프) — y(depth) 오름차순
    const items = [];
    for (const u of frame.units) items.push({ kind: "unit", y: u.y, u });
    for (const p of frame.props || []) items.push({ kind: "prop", y: p.y, p });
    items.sort((a, b) => a.y - b.y);

    // 1c-0) M2.5 접지 AO + 315° 방향 그림자 — 스프라이트 y정렬 직전에 지면 쿼드로 깔아 둔다
    this._drawContactShadows(items, frame, cam, w2s);

    gl.useProgram(this.p.sprite);
    gl.uniform2f(gl.getUniformLocation(this.p.sprite, "uRes"), cssW, cssH);
    for (const it of items) {
      if (it.kind === "unit") this._drawUnit(it.u, cam, w2s, items);
      else this._drawProp(it.p, cam, w2s, items);
    }

    // 1d) 파티클 — 연기·흙·혈흔 (soft 원형)
    if (frame.particles && frame.particles.length) {
      this.n8 = 0;
      for (const p of frame.particles) {
        const t = 1 - p.ttl / p.life;
        const [sx, sy] = w2s(p.x, p.y, p.z || 0);
        const rr = Math.max(0.6, (p.s0 + (p.s1 - p.s0) * t) * cam.S);
        let a = p.a0;
        if (p.kind === "smoke") a *= Math.pow(Math.max(0, 1 - t), 1.15) * Math.min(1, t * 7 + 0.25);
        else a *= Math.max(0, 1 - t);
        if (a <= 0.004) continue;
        this._quad8(sx - rr, sy - rr, sx + rr, sy + rr, 0, 0, 1, 1, p.color[0], p.color[1], p.color[2], a);
      }
      gl.useProgram(this.p.soft);
      gl.uniform2f(gl.getUniformLocation(this.p.soft, "uRes"), cssW, cssH);
      this._uploadDraw8(this.p.soft, undefined, this.n8);
    }

    // ================= 2) LIGHT FBO (가산) =================
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.light.fb);
    gl.viewport(0, 0, this.light.w, this.light.h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);

    const ls = this.lightScale;
    const w2sl = (x, y, z = 0) => { const p = w2s(x, y, z); return [p[0] * ls, p[1] * ls]; };
    const lw = this.light.w, lh = this.light.h;

    // 2a) 점광원 목록: 정적(텐트 등불·전조등, 밤에만) + 동적(시뮬)
    const lights = [];
    if (w.nightAmt > 0.02) {
      const fl = 0.92 + 0.05 * Math.sin(frame.time * 11.3) + 0.03 * Math.sin(frame.time * 23.7 + 1.7);
      // 텐트 입구 등불 (2,700K 계열 랜턴)
      lights.push({ x: 3.65, y: -2.55, z: 0.8, radius: 3.2, color: [1.0, 0.68, 0.30], intensity: 0.58 * fl * w.nightAmt, wet: 1 });
      // 윌리스 지프 전조등 (지프 위치·회전에 연동 — 차 앞쪽으로 이동)
      const jp = (frame.props || []).find((p) => p.key === "jeep");
      if (jp) {
        const hl = ((this.manifest.props || {}).jeep || {}).headlight || { dx: 1.45, dy: -0.25, z: 0.5, radius: 2.3 };
        lights.push({ x: jp.x + hl.dx, y: jp.y + hl.dy, z: hl.z || 0.5, radius: hl.radius || 2.3, color: [1.0, 0.90, 0.72], intensity: 0.46 * w.nightAmt, wet: 1 });
      }
    }
    for (const L of frame.lights) {
      const k = Math.max(0, L.ttl / L.life);
      const env = L.key === "explosion" ? Math.pow(k, 0.65) : k;
      const inten = (L.intensity || 1) * env;
      if (inten <= 0.004) continue;
      lights.push({ ...L, intensity: inten });
    }

    // 글로우
    gl.useProgram(this.p.light);
    gl.uniform2f(gl.getUniformLocation(this.p.light, "uRes"), lw, lh);
    gl.uniform1f(gl.getUniformLocation(this.p.light, "uMode"), 0.0);
    gl.uniform1f(gl.getUniformLocation(this.p.light, "uTime"), frame.time);
    this.n8 = 0;
    for (const L of lights) {
      const [sx, sy] = w2sl(L.x, L.y, L.z || 0);
      const r = L.radius * cam.S * ls;
      this._quad8(sx - r, sy - r, sx + r, sy + r, -1, -1, 1, 1, L.color[0], L.color[1], L.color[2], L.intensity);
    }
    this._uploadDraw8(this.p.light, undefined, this.n8);

    // 젖은 반사 글로우 (비/밤일 때만, 광원 아래로 길게 늘어진 물결 반사)
    const wetAmt = w.wetAmt;
    if (wetAmt > 0.02) {
      gl.uniform1f(gl.getUniformLocation(this.p.light, "uMode"), 1.0);
      this.n8 = 0;
      for (const L of lights) {
        if (L.wet === 0) continue;
        const [sx, sy] = w2sl(L.x, L.y, L.z || 0);
        const r = L.radius * cam.S * ls;
        const hw = r * 0.60, cy = sy + r * 1.05, hh = r * 1.75;
        this._quad8(sx - hw, cy - hh, sx + hw, cy + hh, -1, -1, 1, 1, L.color[0], L.color[1], L.color[2], L.intensity * wetAmt * 0.62);
      }
      this._uploadDraw8(this.p.light, undefined, this.n8);
    }

    // 2b) 예광탄 스트릭 (가산)
    if (frame.tracers && frame.tracers.length) {
      gl.useProgram(this.p.tracer);
      gl.uniform2f(gl.getUniformLocation(this.p.tracer, "uRes"), lw, lh);
      this.n8 = 0;
      for (const tr of frame.tracers) {
        const A = w2sl(tr.x0, tr.y0, 0.85);
        const B = w2sl(tr.x1, tr.y1, 0.55);
        const dx = B[0] - A[0], dy = B[1] - A[1];
        const dist = Math.hypot(dx, dy);
        if (dist < 1) continue;
        const ux = dx / dist, uy = dy / dist;
        const head = Math.min(dist, tr.t * 900 * ls);
        const tailLen = 26 * ls;
        const tail = Math.max(0, head - tailLen);
        if (head <= tail) continue;
        const ax = A[0] + ux * tail, ay = A[1] + uy * tail;
        const bx = A[0] + ux * head, by = A[1] + uy * head;
        const nx = -uy, ny = ux;
        const hw = 4.4 * ls;
        const a = tr.alpha === undefined ? 1.0 : tr.alpha;
        const p1 = [ax + nx * hw, ay + ny * hw], p2 = [ax - nx * hw, ay - ny * hw];
        const p3 = [bx + nx * hw, by + ny * hw], p4 = [bx - nx * hw, by - ny * hw];
        this._v8(p1[0], p1[1], 1, 0, 1, 1, 1, a);
        this._v8(p2[0], p2[1], -1, 0, 1, 1, 1, a);
        this._v8(p3[0], p3[1], 1, 1, 1, 1, 1, a);
        this._v8(p1[0], p1[1], 1, 0, 1, 1, 1, a);
        this._v8(p3[0], p3[1], 1, 1, 1, 1, 1, a);
        this._v8(p4[0], p4[1], -1, 1, 1, 1, 1, a);
      }
      this._uploadDraw8(this.p.tracer, undefined, this.n8);
    }

    // ================= 3) POST → 기본 프레임버퍼 =================
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.disable(gl.BLEND);
    const pp = this.p.post;
    gl.useProgram(pp);
    gl.bindVertexArray(null);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.scene.tex);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.light.tex);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, this.luts[w.prev] || this.luts.day);
    gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, this.luts[w.cur] || this.luts.day);
    const U = (n) => gl.getUniformLocation(pp, n);
    gl.uniform1i(U("uScene"), 0); gl.uniform1i(U("uLight"), 1); gl.uniform1i(U("uLutA"), 2); gl.uniform1i(U("uLutB"), 3);
    gl.uniform1f(U("uLutMix"), w.lutMix);
    gl.uniform1f(U("uLightPre"), w.params.lightPre);
    gl.uniform1f(U("uLightPost"), w.params.lightPost);
    gl.uniform1f(U("uBloom"), w.params.bloom);
    gl.uniform1f(U("uVig"), w.params.vig);
    gl.uniform1f(U("uGrain"), w.params.grain);
    gl.uniform1f(U("uFog"), w.params.fog);
    gl.uniform3f(U("uFogColor"), w.params.fogColor[0], w.params.fogColor[1], w.params.fogColor[2]);
    gl.uniform1f(U("uTime"), frame.time);
    gl.uniform1f(U("uAspect"), cssW / cssH);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // ================= 4) RAIN OVERLAY =================
    // (비 입자 위치 갱신은 main.update 에서 renderer._updateRain(dt, rainAmt) 로 수행)
    if (w.rainAmt > 0.02) this._drawRain(w, cam);

    // ================= 5) UI OVERLAY (LUT·안개 영향 없는 미니 체력바 · 집중 조준 틱) =================
    this._drawOverlayHud(frame, cam, w2s);

    gl.bindVertexArray(null);
  }

  // ---------- 지면 마커 (scene FBO 안 — LUT·조명을 함께 받는다) ----------
  _drawGroundMarkers(markers, cam, w2s) {
    const gl = this.gl;
    const cssW = this.cssW, cssH = this.cssH;
    const rings = [];
    this.n8 = 0;
    const soft = (x, y, r, z, color, a) => {
      if (a <= 0.004) return;
      const [sx, sy] = w2s(x, y, z || 0);
      const rx = Math.max(1, r * cam.S), ry = Math.max(1, r * cam.S * SIN50);
      this._quad8(sx - rx, sy - ry, sx + rx, sy + ry, 0, 0, 1, 1, color[0], color[1], color[2], a);
    };
    const ring = (x, y, r, thick, color, a, fill = 0) => {
      if (a <= 0.004) return;
      rings.push({ x, y, r, thick, color, a, fill });
    };
    for (const m of markers) {
      if (m.kind === "objective") {
        const v = Math.max(0, Math.min(1, m.v));
        // 적 위협(붉은 흙빛) → 아군 우세(올리브빛)
        const col = [0.62 + (0.52 - 0.62) * v, 0.24 + (0.68 - 0.24) * v, 0.18 + (0.34 - 0.18) * v];
        soft(m.x, m.y, m.r, 0, col, 0.08 + 0.05 * v);
        ring(m.x, m.y, m.r, 3.0, col, 0.52, 0);
        ring(m.x, m.y, Math.max(0.22, m.r * v), 2.4, col, 0.42 + 0.14 * (m.pulse || 0), 0);
      } else if (m.kind === "move") {
        const k = Math.min(1, m.ttl / 0.4);
        const col = [0.52, 0.86, 0.46];
        soft(m.x, m.y, 0.58, 0, col, 0.35 * k);
        ring(m.x, m.y, 0.58 + 0.05 * Math.sin(m.ttl * 9), 2.4, col, 0.72 * k, 0);
      } else if (m.kind === "grenade") {
        const col = [1.0, 0.66, 0.28];
        ring(m.x, m.y, m.r, 1.8, col, 0.22, 0);
        const blink = 0.55 + 0.45 * Math.sin(m.t * 34);
        soft(m.x, m.y, 0.36, 0, col, 0.55 * blink);
        ring(m.x, m.y, 0.36, 1.6, col, 0.7 * blink, 0);
      } else if (m.kind === "grenadeDot") {
        soft(m.x, m.y, 0.13, m.z || 0, [0.10, 0.11, 0.10], 0.85);
      } else if (m.kind === "mortarWarn") {
        const col = [0.95, 0.36, 0.20];
        const k = m.active ? Math.max(0, m.ttl / m.life) : 0;
        const pulse = 0.5 + 0.5 * Math.sin(m.t * (12 + 18 * (1 - k)));
        soft(m.x, m.y, m.r, 0, col, 0.06 + 0.06 * (1 - k));
        ring(m.x, m.y, m.r * (1 - 0.28 * k), 2.6, col, (0.26 + 0.42 * pulse) * (m.active ? 1 : 0.75), 0);
        ring(m.x, m.y, m.r * 0.42, 1.6, col, 0.24 + 0.25 * pulse, 0);
      } else if (m.kind === "heal") {
        const t = 1 - m.ttl / m.life;
        const col = [0.85, 0.94, 0.82];
        ring(m.x, m.y, m.r * (0.35 + 0.9 * t), 2.2, col, 0.42 * (1 - t), 0);
      }
    }
    // 부드러운 채움 배치
    gl.useProgram(this.p.soft);
    gl.uniform2f(gl.getUniformLocation(this.p.soft, "uRes"), cssW, cssH);
    this._uploadDraw8(this.p.soft, undefined, this.n8);
    // 링은 개별 유니폼으로 하나씩
    if (rings.length) {
      const pr = this.p.ring;
      const uRx = gl.getUniformLocation(pr, "uRx");
      const uTh = gl.getUniformLocation(pr, "uThick");
      const uFill = gl.getUniformLocation(pr, "uFill");
      gl.useProgram(pr);
      gl.uniform2f(gl.getUniformLocation(pr, "uRes"), cssW, cssH);
      for (const q of rings) {
        const [sx, sy] = w2s(q.x, q.y, 0);
        const rx = Math.max(4, q.r * cam.S), ry = Math.max(3, q.r * cam.S * SIN50);
        const pad = q.thick * 2;
        this.n8 = 0;
        this._quad8(sx - rx - pad, sy - ry - pad, sx + rx + pad, sy + ry + pad, 0, 0, 1, 1, q.color[0], q.color[1], q.color[2], q.a);
        gl.useProgram(pr);
        gl.uniform1f(uRx, rx);
        gl.uniform1f(uTh, q.thick);
        gl.uniform1f(uFill, q.fill || 0);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.dynBuf);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.arr8.subarray(0, this.n8 * 8));
        gl.bindVertexArray(this.vao8);
        gl.drawArrays(gl.TRIANGLES, 0, this.n8);
        this.n8 = 0;
      }
    }
  }

  // ---------- M2.5 접지 AO + 방향 그림자 ----------
  _envTintFor(w) {
    // w.day/rain/night 비율 없이 nightAmt·rainAmt 로 보간
    const d = WEATHER.day.envTint, r = WEATHER.rain.envTint, n = WEATHER.night.envTint;
    const ra = Math.max(0, Math.min(1, w.rainAmt || 0));
    const na = Math.max(0, Math.min(1, w.nightAmt || 0));
    const out = [0, 1, 2].map((i) => {
      const t = d[i] + (r[i] - d[i]) * ra;
      return t + (n[i] - t) * na;
    });
    return out;
  }

  _drawContactShadows(items, frame, cam, w2s) {
    const gl = this.gl;
    if (!items.length) return;
    const w = frame.weather;
    const A = BLEND.ao, SH = BLEND.shadow;
    const S = cam.S;
    // 비 오면 젖은 흙 → 그림자 α×1.1, 밤 → α×0.5 (확정 수치)
    const shA = SH.alpha * (1 + (SH.rainMul - 1) * Math.max(0, Math.min(1, w.rainAmt || 0))) * (1 - (1 - SH.nightMul) * Math.max(0, Math.min(1, w.nightAmt || 0)));
    const aoCol = [0.045, 0.045, 0.04];
    const shCol = [0.03, 0.035, 0.04];
    this.n8 = 0;
    // 1) 접지 AO — 유닛 발밑 rx 0.42m×S, ry = rx×0.76604, 중심 α0.45 → 0
    for (const it of items) {
      let x, y, rx, ry, a;
      if (it.kind === "unit") {
        const u = it.u;
        const sc = u.scale || 1;
        x = u.x; y = u.y;
        rx = A.rxM * sc * S;
        ry = rx * A.ryRatio;
        a = A.alpha * (u.dead ? 0.8 : 1) * (u.alpha === undefined ? 1 : u.alpha);
      } else {
        const prop = (this.manifest.props || {})[it.p.key];
        if (!prop) continue;
        x = it.p.x; y = it.p.y + (prop.aoDyM || 0);
        rx = (prop.aoRxM || 1.85) * S; ry = (prop.aoRyM || 0.62) * S;
        a = A.alpha;
      }
      if (a <= 0.004) continue;
      const [sx, sy] = w2s(x, y, 0);
      this._quad8(sx - rx, sy - ry, sx + rx, sy + ry, 0, 0, 1, 1, aoCol[0], aoCol[1], aoCol[2], a);
    }
    // 2) 315° 태양 → 화면 우하단 방향 그림자: 오프셋 (+0.18m, +0.10m), rx 0.30m, ry 0.14m, α0.32
    if (shA > 0.004) {
      for (const it of items) {
        let x, y, rx, ry;
        if (it.kind === "unit") {
          const u = it.u;
          const sc = u.scale || 1;
          x = u.x + SH.offX * sc; y = u.y + SH.offY * sc;
          rx = SH.rxM * sc * S; ry = SH.ryM * sc * S;
        } else {
          const prop = (this.manifest.props || {})[it.p.key];
          if (!prop) continue;
          x = it.p.x + SH.offX; y = it.p.y + (prop.aoDyM || 0) + SH.offY;
          rx = (prop.aoRxM || 1.85) * 0.9 * S; ry = (prop.aoRyM || 0.62) * 0.9 * S;
        }
        const [sx, sy] = w2s(x, y, 0);
        this._quad8(sx - rx, sy - ry, sx + rx, sy + ry, 0, 0, 1, 1, shCol[0], shCol[1], shCol[2], shA);
      }
    }
    if (this.n8 === 0) return;
    gl.useProgram(this.p.soft);
    gl.uniform2f(gl.getUniformLocation(this.p.soft, "uRes"), this.cssW, this.cssH);
    this._uploadDraw8(this.p.soft, undefined, this.n8);
  }

  // ---------- UI 오버레이: 피격/선택 시에만 작은 미니 체력바 + 집중 사격 조준 틱(2px) ----------
  _drawOverlayHud(frame, cam, w2s) {
    const items = [];
    for (const u of frame.units) {
      if (u.dead) continue;
      if ((u.barT || 0) > 0) {
        const [sx, syHead] = w2s(u.x, u.y, 1.84);
        const w = 22, h = 3;
        items.push({
          type: "bar", x0: Math.round(sx - w / 2), y0: Math.round(syHead - 8), w, h,
          frac: Math.max(0, Math.min(1, u.hpFrac === undefined ? 1 : u.hpFrac)),
          team: u.team, a: Math.min(1, u.barT / 0.25),
        });
      }
    }
    // 집중 사격 대상: 원색 큰 링 금지 — 얇은 붉은 조준 틱 4개 (2px)
    for (const u of frame.units) {
      if (u.dead || !u.selected) continue;
      const [sx, sy] = w2s(u.x, u.y, 0.92);
      const R = 15, len = 6, th = 2;
      const col = [0.88, 0.33, 0.27];
      items.push({ type: "rect", x0: sx - th / 2, y0: sy - R - len, x1: sx + th / 2, y1: sy - R, col, a: 0.92 });
      items.push({ type: "rect", x0: sx - th / 2, y0: sy + R, x1: sx + th / 2, y1: sy + R + len, col, a: 0.92 });
      items.push({ type: "rect", x0: sx - R - len, y0: sy - th / 2, x1: sx - R, y1: sy + th / 2, col, a: 0.92 });
      items.push({ type: "rect", x0: sx + R, y0: sy - th / 2, x1: sx + R + len, y1: sy + th / 2, col, a: 0.92 });
    }
    if (!items.length) return;
    const gl = this.gl;
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(this.p.solid);
    gl.uniform2f(gl.getUniformLocation(this.p.solid, "uRes"), this.cssW, this.cssH);
    this.n8 = 0;
    for (const it of items) {
      if (it.type === "bar") {
        this._quad8(it.x0 - 1, it.y0 - 1, it.x0 + it.w + 1, it.y0 + it.h + 1, 0, 0, 1, 1, 0.03, 0.035, 0.03, 0.62 * it.a);
        const fc = it.team === 0 ? [0.68, 0.76, 0.46] : [0.78, 0.36, 0.28];
        const fw = Math.max(0.5, (it.w - 2) * it.frac);
        this._quad8(it.x0, it.y0, it.x0 + fw, it.y0 + it.h, 0, 0, 1, 1, fc[0], fc[1], fc[2], 0.92 * it.a);
      } else {
        this._quad8(it.x0, it.y0, it.x1, it.y1, 0, 0, 1, 1, it.col[0], it.col[1], it.col[2], it.a);
      }
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.dynBuf);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.arr8.subarray(0, this.n8 * 8));
    gl.bindVertexArray(this.vao8);
    gl.drawArrays(gl.TRIANGLES, 0, this.n8);
    this.n8 = 0;
    gl.disable(gl.BLEND);
  }

  // ---------- 병사 스프라이트 ----------
  _drawUnit(u, cam, w2s, items) {
    const gl = this.gl;
    const m = this.manifest;
    // split(Blender) 아틀라스가 소총수 1종만으로 렌더된 경우, 다른 역할도 그 모델로 대체해 그린다
    const role = this.atlas.roleByKey[u.role] || (m.mode === "split" ? (m.roles || [])[0] : null);
    if (!role) return;
    const cell = this.cell;
    let [sx, sy] = w2s(u.x, u.y, 0);
    // 이동 흔들림(걷기 바운스·좌우 기울기) + 피격 순간 살짝 튀는 스케일
    let sc = u.scale || 1;
    if (u.moving && !u.dead) {
      const ph = u.walkPhase * 5.2;
      sx += Math.sin(ph) * 0.9;
      sy -= Math.abs(Math.sin(ph)) * 1.15;
    }
    if (u.hitT > 0 && !u.dead) sc *= 1 + 0.035 * Math.min(1, u.hitT / 0.1);
    const heightPx = (cell / this.cellBodyPx) * (role.heightM || 1.75) * cam.S * COS50 * sc;
    const x0 = sx - heightPx * this.anchor.x / cell;
    const y0 = sy - heightPx * this.anchor.y / cell;
    const x1 = x0 + heightPx, y1 = y0 + heightPx;

    const tint = u.tint || [1, 1, 1];
    const env = this._envTint || [1, 1, 1];        // 날씨 환경 틴트(vertex color 곱, 이중 보정 없음)
    // 피격 플래시(0.1s) · 사망 후에는 어두운 잔류 실루엣
    const flash = u.hitT > 0 && !u.dead ? Math.min(1, u.hitT / 0.1) * 0.5 : 0;
    const dk = u.dead ? 0.72 : 1.0;
    const r = Math.min(1.2, tint[0] * env[0] * dk + flash), g = Math.min(1.2, tint[1] * env[1] * dk + flash * 0.9), b = Math.min(1.2, tint[2] * env[2] * dk + flash * 0.75);
    const alpha = u.alpha === undefined ? 1 : u.alpha;
    if (alpha <= 0.01) return;

    if (m.mode === "split") {
      // Blender 아틀라스: legs(8방향×걷기 프레임) + torso(16방향) 분리 합성
      const legs = this.atlasTex.legs, torso = this.atlasTex.torso;
      const ls = this.atlasSize.legs, ts = this.atlasSize.torso;
      if (!legs || !torso) return;
      const d8 = dir8FromAngle(u.facing), d16 = dir16FromAngle(u.facing);
      const legFrames = m.legs.frames.length || 8, torsoFrames = m.torso.frames.length || 4;
      let lf = 0;
      if (u.moving) lf = Math.floor(u.walkPhase * legFrames) % legFrames;
      let tf = 0;
      const fiDead = m.torso.frames.indexOf("dead");
      const fiFire = m.torso.frames.indexOf("fire");
      if (u.dead && fiDead >= 0) tf = fiDead;
      else if (u.muzzleT > 0 && fiFire >= 0) tf = fiFire;
      // legs 먼저
      this.n8 = 0;
      const lu0 = (d8 * cell) / ls[0], lv0 = (lf * cell) / ls[1];
      this._quad8(x0, y0, x1, y1, lu0, lv0, lu0 + cell / ls[0], lv0 + cell / ls[1], r, g, b, alpha);
      gl.useProgram(this.p.sprite);
      gl.uniform2f(gl.getUniformLocation(this.p.sprite, "uRes"), this.cssW, this.cssH);
      this._uploadDraw8(this.p.sprite, legs, this.n8);
      // torso
      this.n8 = 0;
      const tu0 = (d16 * cell) / ts[0], tv0 = (tf * cell) / ts[1];
      this._quad8(x0, y0, x1, y1, tu0, tv0, tu0 + cell / ts[0], tv0 + cell / ts[1], r, g, b, alpha);
      this._uploadDraw8(this.p.sprite, torso, this.n8);
      return;
    }

    // combined (placeholder)
    const sheet = this.atlasTex.soldiers;
    const sz = this.atlasSize.soldiers;
    if (!sheet) return;
    const d8 = dir8FromAngle(u.facing);
    const frames = m.frames || ["idle", "walkA", "walkB", "fire", "dead"];
    let fi;
    if (u.dead) fi = frames.indexOf("dead");
    else if (u.muzzleT > 0) fi = frames.indexOf("fire");
    else if (u.moving) fi = frames.indexOf("walkA") + (Math.floor(u.walkPhase) % 2);
    else fi = frames.indexOf("idle");
    if (fi < 0) fi = 0;
    const rowIdx = role.row * role.rows + fi;
    const u0 = (d8 * cell) / sz[0], v0 = (rowIdx * cell) / sz[1];
    this.n8 = 0;
    this._quad8(x0, y0, x1, y1, u0, v0, u0 + cell / sz[0], v0 + cell / sz[1], r, g, b, alpha);
    gl.useProgram(this.p.sprite);
    gl.uniform2f(gl.getUniformLocation(this.p.sprite, "uRes"), this.cssW, this.cssH);
    this._uploadDraw8(this.p.sprite, sheet, this.n8);
  }

  // ---------- 소품(윌리스 지프) ----------
  _drawProp(p, cam, w2s, items) {
    const m = this.manifest;
    const prop = (m.props || {})[p.key];
    if (!prop || !prop.image) return;
    const gl = this.gl;
    const [sx, sy] = w2s(p.x, p.y, 0);     // 아래 중앙 앵커 (지면 접지점)
    const env = this._envTint || [1, 1, 1];
    const t = p.tint || [1, 1, 1];
    const cr = Math.min(1.2, t[0] * env[0]), cg = Math.min(1.2, t[1] * env[1]), cb = Math.min(1.2, t[2] * env[2]);
    const img = prop.image;
    const aspect = (img.naturalWidth || img.width || 384) / (img.naturalHeight || img.height || 218);
    let tex = this.atlasTex[p.key];
    if (!tex) {
      if (!this._jeepTex) this._jeepTex = this._texFromImage(prop.image, true);
      tex = this._jeepTex;
    }
    const flip = !!(p.flipY || prop.flipY);
    const v0 = flip ? 1 : 0, v1 = flip ? 0 : 1;
    const angleDeg = p.angleDeg !== undefined ? p.angleDeg : prop.angleDeg;
    this.n8 = 0;
    if (angleDeg === undefined) {
      // 구형(세로 지프) 경로 유지
      const wpx = (prop.worldW || 1.9) * cam.S;
      const hpx = (prop.worldL || 3.5) * cam.S * SIN50;
      this._quad8(sx - wpx / 2, sy - hpx, sx + wpx / 2, sy, 0, v0, 1, v1, cr, cg, cb, 1);
    } else {
      // M2.5 가로 지프: 도로 축 우상향 angleDeg(10°) 회전 + x-scale 0.95 원근 보정
      const xs = (p.xScale !== undefined ? p.xScale : (prop.xScale || 1));
      const rad = angleDeg * Math.PI / 180;
      const wpx = (prop.worldL || 3.5) * cam.S * xs;
      const hpx = wpx / aspect;                     // 스프라이트 원본 비율 유지
      const c = Math.cos(rad), s = Math.sin(rad);
      const rot = (x, y) => [sx + x * c + y * s, sy - x * s + y * c];   // 화면 CCW 회전 (y 아래)
      const TL = rot(-wpx / 2, -hpx), TR = rot(wpx / 2, -hpx), BR = rot(wpx / 2, 0), BL = rot(-wpx / 2, 0);
      this._v8(TL[0], TL[1], 0, v0, cr, cg, cb, 1);
      this._v8(TR[0], TR[1], 1, v0, cr, cg, cb, 1);
      this._v8(BR[0], BR[1], 1, v1, cr, cg, cb, 1);
      this._v8(TL[0], TL[1], 0, v0, cr, cg, cb, 1);
      this._v8(BR[0], BR[1], 1, v1, cr, cg, cb, 1);
      this._v8(BL[0], BL[1], 0, v1, cr, cg, cb, 1);
    }
    gl.useProgram(this.p.sprite);
    gl.uniform2f(gl.getUniformLocation(this.p.sprite, "uRes"), this.cssW, this.cssH);
    this._uploadDraw8(this.p.sprite, tex, this.n8);
  }

  // ---------- 비 오버레이 (기본 FB) ----------
  _drawRain(w, cam) {
    const gl = this.gl;
    const cssW = this.cssW, cssH = this.cssH;
    const night = w.nightAmt;
    // 색: 낮 비 #AAB6BA, 밤 #9FB3C8 계열
    const nr = 0.67 + 0.02 * night, ng = 0.71 + 0.04 * night, nb = 0.73 + 0.05 * night;
    const fr = 0.52, fg = 0.56, fb = 0.58;
    const dx = Math.sin(12 * Math.PI / 180), dy = Math.cos(12 * Math.PI / 180);
    const px = -dy, py = dx;   // 진행 방향의 수직

    this.n10 = 0;
    const pushDrop = (d, cr, cg, cb) => {
      const hx = d.x, hy = d.y;
      const tx = hx - dx * d.len, ty = hy - dy * d.len;
      const hw = d.w * 0.5;
      // 꼬리(t=0) ~ 머리(t=1)
      this._v10(tx + px * hw, ty + py * hw, 1, 0, cr, cg, cb, d.a, 0, 0);
      this._v10(tx - px * hw, ty - py * hw, -1, 0, cr, cg, cb, d.a, 0, 0);
      this._v10(hx + px * hw, hy + py * hw, 1, 1, cr, cg, cb, d.a, 0, 0);
      this._v10(tx + px * hw, ty + py * hw, 1, 0, cr, cg, cb, d.a, 0, 0);
      this._v10(hx + px * hw, hy + py * hw, 1, 1, cr, cg, cb, d.a, 0, 0);
      this._v10(hx - px * hw, hy - py * hw, -1, 1, cr, cg, cb, d.a, 0, 0);
    };
    for (const d of this.rain.far) pushDrop(d, fr, fg, fb);
    for (const d of this.rain.near) pushDrop(d, nr, ng, nb);
    // 파문 링
    for (const r of this.rain.ripples) {
      const t = r.life / r.ttl;
      const s = r.size * (0.5 + t * 0.9);
      const a = 0.30 * (1 - t);
      this._v10(r.x - s, r.y - s * 0.45, -1, -1, nr, ng, nb, a, 1, t);
      this._v10(r.x + s, r.y - s * 0.45, 1, -1, nr, ng, nb, a, 1, t);
      this._v10(r.x + s, r.y + s * 0.45, 1, 1, nr, ng, nb, a, 1, t);
      this._v10(r.x - s, r.y - s * 0.45, -1, -1, nr, ng, nb, a, 1, t);
      this._v10(r.x + s, r.y + s * 0.45, 1, 1, nr, ng, nb, a, 1, t);
      this._v10(r.x - s, r.y + s * 0.45, -1, 1, nr, ng, nb, a, 1, t);
    }
    if (this.n10 === 0) return;

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(this.p.rain);
    gl.uniform2f(gl.getUniformLocation(this.p.rain, "uRes"), cssW, cssH);
    gl.uniform1f(gl.getUniformLocation(this.p.rain, "uAmt"), w.rainAmt);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.rainBuf);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.arr10.subarray(0, this.n10 * 10));
    gl.bindVertexArray(this.vao10);
    gl.drawArrays(gl.TRIANGLES, 0, this.n10);
    this.n10 = 0;
    gl.disable(gl.BLEND);
  }

  // ---------- 정보 ----------
  info() {
    const gl = this.gl;
    const dbg = gl.getExtension("WEBGL_debug_renderer_info");
    return {
      webgl2: true,
      version: gl.getParameter(gl.VERSION),
      renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
      vendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
      canvas: [this.canvas.width, this.canvas.height],
      css: [this.cssW, this.cssH],
      dpr: this.dpr,
      maxTex: gl.getParameter(gl.MAX_TEXTURE_SIZE),
      sceneFbo: [this.scene.w, this.scene.h],
      lightFbo: [this.light.w, this.light.h],
    };
  }
}
