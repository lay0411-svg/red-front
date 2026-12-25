// 붉은 전선 M3 — 자체 경량 WebGL2 렌더러 (외부 라이브러리 0) · 대형 120×120m 오픈맵
//
// 파이프라인 (매 프레임 · M2.5 계승)
//   1) scene FBO : 배경(2048×1568 노르망디 전장 베이크 + 디테일 타일 + 구름 그림자) → 지면 데칼 → 지면 마커 → 스프라이트(y정렬) → 파티클
//   2) light FBO : 가산 합성 — 동적 점광원(총구화염·폭발·전조등·등불·불티), 젖은 반사 글로우, 예광탄 스트릭
//   3) post      : 16³ LUT 색보정(낮/비/밤) + 조명 + 블룸 + 안개 + 비네트 + 24Hz 그레인
//   4) rain pass : 비 2레이어(원경 140 + 근경 80) + 빗방울 파문
//   5) UI overlay: 피격/선택 시 미니 체력바 · 집중 사격 조준 틱(2px)
//
// 좌표계: 1m = S CSS px (가로), 세로(지면 깊이) = S·sin50°, 높이(z) = S·cos50°.
//   M3 줌: 0.35× (전체 전장 조감, S=화면에 120m가 들어오는 fit) ~ 2.2× (S=40 px/m, 병사 ≈ 45px)

import { dir8FromAngle, dir16FromAngle } from "./atlas.js";
import { WORLD_W, WORLD_H, SIN50, COS50 } from "./config.js";
import { MOTION } from "./m4c_motion.js";
export { WORLD_W, WORLD_H, SIN50, COS50 };

// 날씨 프리셋 (M2.5 그대로)
export const WEATHER = {
  day:   { rain: 0.0, cloud: 1.00, vig: 0.28, grain: 0.045, fog: 0.18, fogColor: [0.725, 0.737, 0.706], lightPre: 0.42, lightPost: 0.90, bloom: 0.32, night: 0.0, envTint: [0.96, 0.94, 0.88] },
  rain:  { rain: 1.0, cloud: 0.85, vig: 0.38, grain: 0.060, fog: 0.35, fogColor: [0.494, 0.522, 0.502], lightPre: 0.40, lightPost: 1.00, bloom: 0.34, night: 0.0, envTint: [0.82, 0.86, 0.86] },
  night: { rain: 1.0, cloud: 0.35, vig: 0.48, grain: 0.070, fog: 0.30, fogColor: [0.102, 0.129, 0.149], lightPre: 0.68, lightPost: 0.95, bloom: 0.30, night: 1.0, envTint: [0.60, 0.64, 0.74] },
};

// M2.5 동화(Blending) 상수
export const BLEND = {
  ao: { rxM: 0.42, ryRatio: 0.76604, alpha: 0.45 },
  shadow: { offX: 0.18, offY: 0.10, rxM: 0.30, ryM: 0.14, alpha: 0.32, nightMul: 0.5, rainMul: 1.1 },
};

export const DETAIL_SCALE = 9.0;   // 디테일 타일 1회 반복 = 9m

// ------------------------------------------------------------------ GLSL
const VS_QUAD = `#version 300 es
precision highp float;
layout(location=0) in vec2 aPos;    // CSS px (x 오른쪽, y 아래)
layout(location=1) in vec2 aUV;
layout(location=2) in vec4 aColor;
uniform vec2 uRes;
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
out vec2 vUV;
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
uniform float uDetailAmt; uniform float uDetailScale;
uniform sampler2D uBG;
uniform sampler2D uDetail;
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
  // 전장 경계 밖(조감 시 위·아래 여백): 가장자리 픽셀 늘어짐 대신 어두운 지도 밖 배경으로
  vec2 oob = abs(uv - 0.5) - 0.5;
  float outside = smoothstep(0.0, 0.012, max(oob.x, oob.y));
  // M3 디테일 타일: 확대할수록 지면 미세 질감(풀·흙)으로 고해상도 베이스의 부드러움을 보강
  vec3 det = texture(uDetail, world / uDetailScale).rgb;
  float dl = dot(det, vec3(0.299, 0.587, 0.114));
  float al = max(dot(col, vec3(0.299, 0.587, 0.114)), 0.08);
  float k = clamp(dl / al, 0.68, 1.42);
  col *= mix(1.0, k, uDetailAmt * (1.0 - outside));
  col = mix(col, vec3(0.050, 0.058, 0.054), outside);
  // 구름 그림자
  float n = fbm(world * 0.085 + vec2(uTime * 0.14, uTime * 0.035));
  float cl = smoothstep(0.50, 0.70, n);
  col *= mix(1.0, 0.80, cl * uCloud);
  o = vec4(col, 1.0);
}`;

const FS_LIGHT = `#version 300 es
precision highp float;
uniform float uMode;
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

const FS_RING = `#version 300 es
precision highp float;
uniform float uRx;
uniform float uThick;
uniform float uFill;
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
in vec2 vUV; in vec4 vColor; out vec4 o;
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
uniform float uLutMix, uLightPre, uLightPost, uBloom, uVig, uGrain, uFog, uTime, uAspect, uFlare;
uniform vec3 uFogColor;
in vec2 vUV; out vec4 o;
vec3 applyLut(sampler2D t, vec3 c){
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
  if (uLutMix > 0.999) graded = applyLut(uLutB, pre);
  else if (uLutMix < 0.001) graded = applyLut(uLutA, pre);
  else graded = mix(applyLut(uLutA, pre), applyLut(uLutB, pre), uLutMix);
  vec3 glow = vec3(0.0);
  vec2 ts = vec2(textureSize(uLight, 0));
  for (int i = 0; i < 4; i++) {
    float a = float(i) * 1.5707963 + 0.7853982;
    vec2 d = vec2(cos(a), sin(a)) * 3.2 / ts;
    glow += texture(uLight, uv + d).rgb;
  }
  glow *= 0.25;
  vec3 col = graded + L * uLightPost + glow * uBloom;
  // M4-B 조명탄: 밤·비 시야를 밝히는 전역 필 라이트 (과노출 방지 — 완만한 상승)
  col = col * (1.0 + 0.08 * uFlare) + vec3(0.90, 0.88, 0.78) * (0.026 * uFlare);
  float topness = 1.0 - uv.y;
  col = mix(col, uFogColor, uFog * smoothstep(0.60, 1.0, topness));
  vec2 q = (uv - 0.5) * vec2(uAspect, 1.0);
  float vr = length(q) / 0.62;
  col *= 1.0 - uVig * pow(clamp(vr, 0.0, 1.0), 2.2);
  float g = hash(gl_FragCoord.xy + floor(uTime * 24.0) * vec2(13.7, 7.3)) - 0.5;
  col += g * uGrain * (0.55 + 0.45 * (1.0 - clamp(dot(col, vec3(0.3333)), 0.0, 1.0)));
  o = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;

const VS_RAIN = `#version 300 es
precision highp float;
layout(location=0) in vec2 aPos;
layout(location=1) in vec2 aUV;
layout(location=2) in vec4 aColor;
layout(location=3) in float aMode;
layout(location=4) in float aAux;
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
    this.images = images;            // {bg, detail, lut:{day,rain,night}}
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
    this.canvas.style.width = "100%"; this.canvas.style.height = "100%";

    this._initPrograms();
    this._initBuffers();
    this._initTextures();
    this._initAtlasHandle();
    this._initRain();
    this.resize(true);
  }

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
    this.MAXV8 = 9000;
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

  _texFromImage(img, linear = true, repeat = false) {
    const gl = this.gl;
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    const f = linear ? gl.LINEAR : gl.NEAREST;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, f);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, f);
    const w = repeat ? gl.REPEAT : gl.CLAMP_TO_EDGE;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, w);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, w);
    return t;
  }

  _initTextures() {
    this.tex = {};
    this.tex.bg = this._texFromImage(this.images.bg, true);
    this.tex.bgW = this.images.bg.naturalWidth || 2048;
    this.tex.bgH = this.images.bg.naturalHeight || 1568;
    this.tex.detail = this._texFromImage(this.images.detail, true, true);
    this.luts = {};
    for (const k of ["day", "rain", "night"]) this.luts[k] = this._texFromImage(this.images.lut[k], true);
    this.atlasTex = {};
    for (const [key, img] of Object.entries(this.atlas.images)) this.atlasTex[key] = this._texFromImage(img, true);
    this.atlasSize = {};
    for (const [key, img] of Object.entries(this.atlas.images)) this.atlasSize[key] = [img.naturalWidth || img.width, img.naturalHeight || img.height];
    this._propTex = {};
    for (const [key, prop] of Object.entries(this.manifest.props || {})) {
      if (prop.image) {
        const t = this._texFromImage(prop.image, true);
        this._propTex[key] = t;
        this.atlasTex[key] = t;
      }
    }
  }

  _initAtlasHandle() {
    const m = this.manifest;
    this.cell = m.cell || 128;
    this.anchor = m.anchor || { x: 64, y: 116 };
    this.cellBodyPx = m.cellBodyPx || 96;
    if (m.mode === "combined") this.sheetSize = this.atlasSize.soldiers || [1024, 3200];
  }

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
    for (const t of [this.scene, this.light]) {
      if (t) { this.gl.deleteFramebuffer(t.fb); this.gl.deleteTexture(t.tex); }
    }
    this.scene = this._makeTarget(w, h);
    const lw = Math.max(2, w >> 1), lh = Math.max(2, h >> 1);
    this.light = this._makeTarget(lw, lh);
    this.lightScale = lw / this.cssW;
  }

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
    this.rain = {
      far: mkDrops(140, 520, 660, 9, 16, 0.16, 0.26, 1.4),
      near: mkDrops(80, 820, 1060, 20, 32, 0.34, 0.52, 2.4),
      ripples: [],
    };
  }

  _updateRain(dt, rainAmt) {
    if (rainAmt <= 0.01) { this.rain.ripples.length = 0; return; }
    const w = this.cssW, h = this.cssH;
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
  // M4-C 회전 쿼드 (발 위치 기준 앵커, 사망 쓰러짐 회전용)
  _quad8Rot(cx, cy, w, h, rot, u0, v0, u1, v1, r, g, b, a) {
    const c = Math.cos(rot), s = Math.sin(rot);
    const pt = (lx, ly) => [cx + lx * c - ly * s, cy + lx * s + ly * c];
    const TL = pt(-w / 2, -h), TR = pt(w / 2, -h), BR = pt(w / 2, 0), BL = pt(-w / 2, 0);
    this._v8(TL[0], TL[1], u0, v0, r, g, b, a);
    this._v8(TR[0], TR[1], u1, v0, r, g, b, a);
    this._v8(BR[0], BR[1], u1, v1, r, g, b, a);
    this._v8(TL[0], TL[1], u0, v0, r, g, b, a);
    this._v8(BR[0], BR[1], u1, v1, r, g, b, a);
    this._v8(BL[0], BL[1], u0, v1, r, g, b, a);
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

    const cR = Math.cos(cam.shakeRot), sR = Math.sin(cam.shakeRot);
    const cxp = cssW * 0.5 + cam.shakeX, cyp = cssH * 0.5 + cam.shakeY;
    const w2s = (x, y, z = 0) => {
      const dx = (x - cam.x) * cam.S;
      const dy = (y - cam.y) * cam.S * SIN50 - z * cam.S * COS50;
      return [cxp + dx * cR - dy * sR, cyp + dx * sR + dy * cR];
    };
    this._w2s = w2s;
    this._envTint = w.envTint || this._envTintFor(w);
    // 프러스텀 컬링: 화면 밖(여유 포함) 유닛·소품·파티클 그리기 스킵
    const viewPadX = cssW * 0.5 + 3.2 * cam.S + 70, viewPadY = cssH * 0.5 + 3.2 * cam.S + 90;
    const vis = (x, y) => Math.abs((x - cam.x) * cam.S) <= viewPadX && Math.abs((y - cam.y) * cam.S * SIN50) <= viewPadY;
    this._vis = vis;
    this._detailAmt = Math.max(0.08, Math.min(0.36, 0.06 + (cam.S - 6) / 130));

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
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.tex.detail);
    gl.uniform1i(gl.getUniformLocation(this.p.bg, "uDetail"), 1);
    gl.uniform2f(gl.getUniformLocation(this.p.bg, "uRes"), cssW, cssH);
    gl.uniform1f(gl.getUniformLocation(this.p.bg, "uDpr"), this.dpr);
    gl.uniform2f(gl.getUniformLocation(this.p.bg, "uCam"), cam.x, cam.y);
    gl.uniform1f(gl.getUniformLocation(this.p.bg, "uPxPerM"), cam.S);
    gl.uniform2f(gl.getUniformLocation(this.p.bg, "uShake"), cam.shakeX, cam.shakeY);
    gl.uniform1f(gl.getUniformLocation(this.p.bg, "uShakeRot"), cam.shakeRot);
    gl.uniform2f(gl.getUniformLocation(this.p.bg, "uWorld"), WORLD_W, WORLD_H);
    gl.uniform1f(gl.getUniformLocation(this.p.bg, "uTime"), frame.time);
    gl.uniform1f(gl.getUniformLocation(this.p.bg, "uCloud"), w.cloudAmt);
    gl.uniform1f(gl.getUniformLocation(this.p.bg, "uDetailAmt"), this._detailAmt);
    gl.uniform1f(gl.getUniformLocation(this.p.bg, "uDetailScale"), DETAIL_SCALE);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // 1b) 지면 데칼
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    if (frame.decals && frame.decals.length) {
      this.n8 = 0;
      for (const d of frame.decals) {
        if (!vis(d.x, d.y)) continue;
        const [sx, sy] = w2s(d.x, d.y, 0);
        const rx = d.r * cam.S, ry = d.r * cam.S * SIN50;
        const fade = d.ttl > 3 ? 1 : Math.max(0, d.ttl / 3);
        this._quad8(sx - rx, sy - ry, sx + rx, sy + ry, 0, 0, 1, 1, d.color[0], d.color[1], d.color[2], d.alpha * fade);
      }
      gl.useProgram(this.p.soft);
      gl.uniform2f(gl.getUniformLocation(this.p.soft, "uRes"), cssW, cssH);
      this._uploadDraw8(this.p.soft, undefined, this.n8);
    }

    // 1b-2) 지면 마커
    if (frame.markers && frame.markers.length) this._drawGroundMarkers(frame.markers, cam, w2s);

    // 1c) 스프라이트 (병사 + 지프 + 모래주머니)
    const items = [];
    for (const u of frame.units) { if (u.inJeep) continue; if (vis(u.x, u.y)) items.push({ kind: "unit", y: u.y, u }); }
    for (const p of frame.props || []) { if (vis(p.x, p.y)) items.push({ kind: "prop", y: p.y, p }); }
    items.sort((a, b) => a.y - b.y);

    this._drawContactShadows(items, frame, cam, w2s);
    this._drawSprites(items, frame, cam, w2s);
    // M4-B 전수기 공수: 비행기 실루엣 (고도 z — 그림자는 지면 마커로 따로)
    if (frame.planes && frame.planes.length) this._drawPlanes(frame.planes, cam, w2s);

    // 1d) 파티클
    if (frame.particles && frame.particles.length) {
      this.n8 = 0;
      for (const p of frame.particles) {
        if (!vis(p.x, p.y)) continue;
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

    const lights = [];
    if (w.nightAmt > 0.02) {
      const fl = 0.92 + 0.05 * Math.sin(frame.time * 11.3) + 0.03 * Math.sin(frame.time * 23.7 + 1.7);
      // 아군 본진 모닥불 · 독일군 사령부 등불
      lights.push({ x: 0.0, y: 44.6, z: 0.8, radius: 5.0, color: [1.0, 0.68, 0.30], intensity: 0.55 * fl * w.nightAmt, wet: 1 });
      lights.push({ x: -4.0, y: -42.5, z: 0.8, radius: 4.6, color: [1.0, 0.68, 0.30], intensity: 0.50 * fl * w.nightAmt, wet: 1 });
      // 윌리스 지프 전조등 2개 — 지프 진행 방향(heading)에 연동해 회전
      const jp = (frame.props || []).find((p) => p.key === "jeep");
      if (jp) {
        const h = jp.heading === undefined ? (-10 * Math.PI / 180) : jp.heading;
        const fx = Math.cos(h), fy = Math.sin(h);
        const lx = -fy, ly = fx;
        for (const side of [0.55, -0.55]) {
          lights.push({
            x: jp.x + fx * 1.5 + lx * side, y: jp.y + fy * 1.5 + ly * side, z: 0.5,
            radius: 2.8, color: [1.0, 0.90, 0.72], intensity: 0.52 * w.nightAmt, wet: 1,
          });
        }
      }
    }
    for (const L of frame.lights) {
      if (!vis(L.x, L.y)) continue;
      const k = Math.max(0, L.ttl / L.life);
      const env = L.key === "explosion" ? Math.pow(k, 0.65) : k;
      const inten = (L.intensity || 1) * env;
      if (inten <= 0.004) continue;
      lights.push({ ...L, intensity: inten });
    }
    // M4-B 조명탄: 지면 확산광 + 공중 발광
    if (frame.flares && frame.flares.length) {
      for (const f of frame.flares) {
        const k = f.k || 0;
        if (k <= 0.01) continue;
        const zk = Math.min(1, f.t < f.rise ? f.t / f.rise : 1);
        lights.push({ x: f.x, y: f.y, z: 0.4, radius: (f.r || 22) * 0.9, color: [1.0, 0.95, 0.8], intensity: 0.16 * k, wet: 1 });
        lights.push({ x: f.x, y: f.y, z: 1 + 7 * zk, radius: 2.8, color: [1.0, 0.98, 0.88], intensity: 0.34 * k, wet: 0 });
      }
    }
    // M4-B 야전 텐트 랜턴·모닥불 야간 발광
    if (w.nightAmt > 0.02) {
      const fl2 = 0.9 + 0.08 * Math.sin(frame.time * 9.1);
      for (const p of (frame.props || [])) {
        if (typeof p.key !== "string" || !p.key.startsWith("tent_") || !p.key.endsWith("_2")) continue;
        if (!vis(p.x, p.y)) continue;
        lights.push({ x: p.x + 0.5, y: p.y - 0.2, z: 0.5, radius: 3.4, color: [1.0, 0.72, 0.36], intensity: 0.44 * fl2 * w.nightAmt, wet: 1 });
      }
    }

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

    // 2b) 예광탄
    if (frame.tracers && frame.tracers.length) {
      gl.useProgram(this.p.tracer);
      gl.uniform2f(gl.getUniformLocation(this.p.tracer, "uRes"), lw, lh);
      this.n8 = 0;
      for (const tr of frame.tracers) {
        if (!vis(tr.x0, tr.y0) && !vis(tr.x1, tr.y1)) continue;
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
    gl.uniform1f(U("uFlare"), w.flareAmt || 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // ================= 4) RAIN OVERLAY =================
    if (w.rainAmt > 0.02) this._drawRain(w, cam);

    // ================= 5) UI OVERLAY =================
    this._drawOverlayHud(frame, cam, w2s);

    gl.bindVertexArray(null);
  }

  // ---------- 지면 마커 ----------
  _drawGroundMarkers(markers, cam, w2s) {
    const gl = this.gl;
    const cssW = this.cssW, cssH = this.cssH;
    const vis = this._vis || (() => true);
    const rings = [];
    this.n8 = 0;
    const soft = (x, y, r, z, color, a) => {
      if (a <= 0.004 || !vis(x, y)) return;
      const [sx, sy] = w2s(x, y, z || 0);
      const rx = Math.max(1, r * cam.S), ry = Math.max(1, r * cam.S * SIN50);
      this._quad8(sx - rx, sy - ry, sx + rx, sy + ry, 0, 0, 1, 1, color[0], color[1], color[2], a);
    };
    const ring = (x, y, r, thick, color, a, fill = 0) => {
      if (a <= 0.004 || !vis(x, y)) return;
      rings.push({ x, y, r, thick, color, a, fill });
    };
    for (const m of markers) {
      if (m.kind === "objective") {
        const v = Math.max(0, Math.min(1, m.v));
        const col = m.color || [0.78, 0.78, 0.72];
        soft(m.x, m.y, m.r, 0, col, 0.07 + 0.05 * v);
        ring(m.x, m.y, m.r, 3.0, col, 0.55, 0);
        ring(m.x, m.y, Math.max(0.22, m.r * v), 2.4, col, 0.42 + 0.14 * (m.pulse || 0), 0);
        if (m.flash > 0) {
          const f = m.flash / 1.6;
          ring(m.x, m.y, m.r * (1.12 + (1 - f) * 0.7), 3.2, [1.0, 0.95, 0.75], 0.55 * f, 0);
        }
      } else if (m.kind === "move") {
        const k = Math.min(1, m.ttl / 0.4);
        const col = [0.52, 0.86, 0.46];
        soft(m.x, m.y, 0.62, 0, col, 0.35 * k);
        ring(m.x, m.y, 0.62 + 0.05 * Math.sin(m.ttl * 9), 2.4, col, 0.72 * k, 0);
      } else if (m.kind === "jeepDest") {
        const col = [1.0, 0.84, 0.42];
        soft(m.x, m.y, 0.5, 0, col, 0.22);
        ring(m.x, m.y, 1.15, 2.2, col, 0.62, 0);
        ring(m.x, m.y, 0.42, 1.8, col, 0.5, 0);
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
      } else if (m.kind === "impact") {
        // M4-A 평지 탄착: 바닥 순간 충격파 링 + 흙먼지 확산
        const t = 1 - Math.max(0, m.ttl) / m.life;
        const r = m.r0 + (m.r1 - m.r0) * t;
        soft(m.x, m.y, r * 1.05, 0, [0.62, 0.54, 0.40], 0.28 * (1 - t));
        ring(m.x, m.y, r, 2.3, [0.88, 0.80, 0.64], 0.88 * (1 - t), 0);
      } else if (m.kind === "splash") {
        // M4-A 강물 탄착: 흰/연청색 동심원 파문
        const t = 1 - Math.max(0, m.ttl) / m.life;
        const r = m.r0 + (m.r1 - m.r0) * t;
        soft(m.x, m.y, m.r1 * 0.9, 0, [0.55, 0.72, 0.86], 0.24 * (1 - t));
        ring(m.x, m.y, r, 2.5, [0.86, 0.93, 0.99], 0.92 * (1 - t), 0);
        ring(m.x, m.y, r * 0.55, 1.8, [0.86, 0.93, 0.99], 0.68 * (1 - t), 0);
      } else if (m.kind === "respawn") {
        // M4-A 거점 위 리스폰 대기열 카운트다운 링 (M4-B 텐트 포함)
        ring(m.x, m.y, m.r, 2.2, [1.0, 0.86, 0.50], 0.55 + 0.25 * Math.sin((this.time || 0) * 6.0), 0);
      } else if (m.kind === "flare") {
        // M4-B 조명탄: 공중 발광 구체 + 지면 밝힘 범위 링
        const k = m.k || 1;
        soft(m.x, m.y, m.r * 0.95, 0, [0.95, 0.92, 0.78], 0.05 * k);
        soft(m.x, m.y, 0.62, m.z || 6, [1.0, 0.96, 0.8], 0.55 * k);
        soft(m.x, m.y, 0.24, (m.z || 6) + 0.2, [1.0, 1.0, 0.95], 0.85 * k);
        ring(m.x, m.y, m.r * 0.92, 2.6, [1.0, 0.95, 0.78], 0.36 * k, 0);
      } else if (m.kind === "airstrikeWarn") {
        // M4-B 전수기 공수 경고: 붉은 이중 링
        const col = [1.0, 0.42, 0.24];
        const k = Math.max(0, m.ttl / m.life);
        const pulse = 0.5 + 0.5 * Math.sin(m.t * 22);
        ring(m.x, m.y, m.r, 3.0, col, (0.35 + 0.45 * pulse) * (0.6 + 0.4 * k), 0);
        ring(m.x, m.y, m.r * 0.45, 2.0, col, 0.4 + 0.3 * pulse, 0);
      } else if (m.kind === "planeShadow") {
        soft(m.x + 0.7, m.y + 0.4, 3.4, 0, [0.02, 0.02, 0.02], 0.42);
      } else if (m.kind === "bomb") {
        soft(m.x, m.y, 0.13, m.z || 6, [0.10, 0.10, 0.09], 0.95);
      } else if (m.kind === "smoke") {
        // M4-C 연막: 반투명 회백색 구름 (반경 6m)
        const k = m.k || 1;
        soft(m.x - m.r * 0.28, m.y - m.r * 0.15, m.r * 0.84, 0.9, [0.93, 0.94, 0.91], 0.68 * k);
        soft(m.x + m.r * 0.3, m.y + m.r * 0.12, m.r * 0.80, 1.3, [0.88, 0.90, 0.87], 0.64 * k);
        soft(m.x, m.y, m.r * 1.06, 0.5, [0.82, 0.84, 0.82], 0.50 * k);
      }
    }
    gl.useProgram(this.p.soft);
    gl.uniform2f(gl.getUniformLocation(this.p.soft, "uRes"), cssW, cssH);
    this._uploadDraw8(this.p.soft, undefined, this.n8);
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

  // ---------- 접지 AO + 방향 그림자 ----------
  _envTintFor(w) {
    const d = WEATHER.day.envTint, r = WEATHER.rain.envTint, n = WEATHER.night.envTint;
    const ra = Math.max(0, Math.min(1, w.rainAmt || 0));
    const na = Math.max(0, Math.min(1, w.nightAmt || 0));
    return [0, 1, 2].map((i) => {
      const t = d[i] + (r[i] - d[i]) * ra;
      return t + (n[i] - t) * na;
    });
  }

  _drawContactShadows(items, frame, cam, w2s) {
    const gl = this.gl;
    if (!items.length) return;
    const w = frame.weather;
    const A = BLEND.ao, SH = BLEND.shadow;
    const S = cam.S;
    const shA = SH.alpha * (1 + (SH.rainMul - 1) * Math.max(0, Math.min(1, w.rainAmt || 0))) * (1 - (1 - SH.nightMul) * Math.max(0, Math.min(1, w.nightAmt || 0)));
    const aoCol = [0.045, 0.045, 0.04];
    const shCol = [0.03, 0.035, 0.04];
    this.n8 = 0;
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
        const wsc = (it.p.worldW || prop.worldW || 1.9) / 1.9;
        rx = (prop.aoRxM || 1.85) * wsc * S; ry = (prop.aoRyM || 0.62) * wsc * S;
        a = A.alpha;
      }
      if (a <= 0.004) continue;
      const [sx, sy] = w2s(x, y, 0);
      this._quad8(sx - rx, sy - ry, sx + rx, sy + ry, 0, 0, 1, 1, aoCol[0], aoCol[1], aoCol[2], a);
    }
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
          const wsc = (it.p.worldW || prop.worldW || 1.9) / 1.9;
          x = it.p.x + SH.offX; y = it.p.y + (prop.aoDyM || 0) + SH.offY;
          rx = (prop.aoRxM || 1.85) * 0.9 * wsc * S; ry = (prop.aoRyM || 0.62) * 0.9 * wsc * S;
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

  // ---------- UI 오버레이: 미니 체력바 + 집중 조준 틱 (2px) ----------
  _drawOverlayHud(frame, cam, w2s) {
    const items = [];
    for (const u of frame.units) {
      if (u.dead || u.inJeep) continue;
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
    // M4-A 모래주머니 피격 시 작은 내구도(HP) 바 + M4-B 야전 텐트 HP·건설 진행 바
    for (const p of (frame.props || [])) {
      if (!(p.barT > 0)) continue;
      const isTent = typeof p.key === "string" && p.key.startsWith("tent_");
      if (p.key !== "sandbag" && !isTent) continue;
      const [sx, sy] = w2s(p.x, p.y, isTent ? 2.1 : 1.15);
      const w = isTent ? 32 : 20, h = isTent ? 3.4 : 2.8;
      items.push({
        type: "bar", x0: Math.round(sx - w / 2), y0: Math.round(sy - 6), w, h,
        frac: Math.max(0, Math.min(1, p.hpFrac === undefined ? 1 : p.hpFrac)), team: isTent ? p.team : 2, a: Math.min(1, p.barT / 0.25),
      });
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
        const fc = it.team === 0 ? [0.68, 0.76, 0.46] : it.team === 1 ? [0.78, 0.36, 0.28] : [0.88, 0.76, 0.46];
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

  // ---------- M4-B 스프라이트 배치 (200명 → 드로우콜 1) ----------
  _drawSprites(items, frame, cam, w2s) {
    const gl = this.gl;
    const m = this.manifest;
    // 1) 병사: 같은 soldiers 시트 → 한 번에 업로드·드로우 (M4-B 100v100 최적화)
    if (m.mode === "combined" && this.atlasTex.soldiers) {
      const sheet = this.atlasTex.soldiers, sz = this.atlasSize.soldiers;
      const frames = m.frames || ["idle", "walkA", "walkB", "fire", "dead"];
      const cell = this.cell;
      const env = this._envTint || [1, 1, 1];
      this.n8 = 0;
      for (const it of items) {
        if (it.kind !== "unit") continue;
        const u = it.u;
        const role = this.atlas.roleByKey[u.role];
        if (!role) continue;
        let [sx, sy] = w2s(u.x, u.y, 0);
        let sc = u.scale || 1;
        const TAU = Math.PI * 2;
        if (!u.dead) {
          if (u.moving) {
            // M4-C 보행 바운스 0.07m · 2.4Hz(속도 비례, walkPhase 사이클과 위상 통일) + 좌우 롤
            const ph = (u.walkPhase || 0) * TAU;
            sy -= (0.5 - 0.5 * Math.cos(ph)) * MOTION.bounceAmp * cam.S * COS50;
            const sway = Math.sin(ph * 0.5) * MOTION.swayAmp * cam.S;
            sx += Math.cos(u.facing || 0) * sway; sy += Math.sin(u.facing || 0) * sway * SIN50;
          }
          if (u.recoilT > 0) {
            // 사격 반동 0.08m · 0.09s 후방 킥
            const k = Math.min(1, u.recoilT / MOTION.recoilTime) * MOTION.recoilDist;
            sx += -Math.sin(u.facing || 0) * k * cam.S; sy += Math.cos(u.facing || 0) * k * cam.S * SIN50;
          }
          if (u.hitT > 0) sc *= 1 + 0.035 * Math.min(1, u.hitT / 0.1);
        }
        const heightPx = (cell / this.cellBodyPx) * (role.heightM || 1.75) * cam.S * COS50 * sc;
        const tint = u.tint || [1, 1, 1];
        const flash = u.hitT > 0 && !u.dead ? Math.min(1, u.hitT / 0.1) * 0.5 : 0;
        const dk = u.dead ? 0.72 : 1.0;
        const r = Math.min(1.2, tint[0] * env[0] * dk + flash), g = Math.min(1.2, tint[1] * env[1] * dk + flash * 0.9), b = Math.min(1.2, tint[2] * env[2] * dk + flash * 0.75);
        const alpha = u.alpha === undefined ? 1 : u.alpha;
        if (alpha <= 0.01) continue;
        const d8 = (u.dir8 !== undefined && u.dir8 !== null) ? u.dir8 : dir8FromAngle(u.facing);
        let fi;
        if (u.dead) fi = frames.indexOf("dead");
        else if (u.muzzleT > 0) fi = frames.indexOf("fire");
        else if (u.moving) fi = frames.indexOf("walkA") + (((Math.floor((u.walkPhase || 0) * 2) % 2) + 2) % 2);
        else fi = frames.indexOf("idle");
        if (fi < 0) fi = 0;
        const rowIdx = role.row * role.rows + fi;
        const u0 = (d8 * cell) / sz[0], v0 = (rowIdx * cell) / sz[1];
        const u1 = u0 + cell / sz[0], v1 = v0 + cell / sz[1];
        if (u.dead) {
          // M4-C 사망: 0.5초 회전 쓰러짐 → 쓰러진 자세로 4초 페이드
          const t = Math.min(1, (u.deadAge || 0) / MOTION.deathFallTime);
          const e = t * t * (3 - 2 * t);
          const rot = e * (Math.PI / 2) * (u.deathDir || 1);
          this._quad8Rot(sx, sy, heightPx, heightPx, rot, u0, v0, u1, v1, r, g, b, alpha);
        } else {
          const x0 = sx - heightPx * this.anchor.x / cell;
          const y1 = sy + heightPx * (1 - this.anchor.y / cell);
          let y0 = y1 - heightPx;
          if (u.crouch) y0 = y1 - heightPx * MOTION.coverScaleY;   // 엄폐 숙임 Y 0.92 압축 (발 위치 고정)
          this._quad8(x0, y0, x0 + heightPx, y1, u0, v0, u1, v1, r, g, b, alpha);
        }
      }
      if (this.n8 > 0) {
        gl.useProgram(this.p.sprite);
        gl.uniform2f(gl.getUniformLocation(this.p.sprite, "uRes"), this.cssW, this.cssH);
        this._uploadDraw8(this.p.sprite, sheet, this.n8);
      }
    } else {
      for (const it of items) if (it.kind === "unit") this._drawUnit(it.u, cam, w2s, items);
    }
    // 2) 소품: 키(텍스처)별 배치 — 지프 · 모래주머니 · 야전 텐트 3단계
    const groups = new Map();
    for (const it of items) {
      if (it.kind !== "prop") continue;
      const k = it.p.key;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(it.p);
    }
    for (const [key, list] of groups) {
      const tex = this.atlasTex[key];
      if (!tex) continue;
      this.n8 = 0;
      for (const p of list) this._emitProp(p, cam, w2s);
      if (this.n8 > 0) {
        gl.useProgram(this.p.sprite);
        gl.uniform2f(gl.getUniformLocation(this.p.sprite, "uRes"), this.cssW, this.cssH);
        this._uploadDraw8(this.p.sprite, tex, this.n8);
      }
    }
  }

  // ---------- M4-B 전투기 실루엣 (고도 z, 진행 방향 회전) ----------
  _drawPlanes(planes, cam, w2s) {
    const tex = this.atlasTex.fighter;
    if (!tex) return;
    const gl = this.gl;
    gl.useProgram(this.p.sprite);
    gl.uniform2f(gl.getUniformLocation(this.p.sprite, "uRes"), this.cssW, this.cssH);
    this.n8 = 0;
    for (const pl of planes) {
      const [sx, sy] = w2s(pl.x, pl.y, pl.z || 16);
      const wpx = 6.8 * cam.S * 1.1, hpx = wpx;
      const rad = pl.heading || 0;
      const c = Math.cos(rad), s = Math.sin(rad);
      const rot = (x, y) => [sx + x * c - y * s, sy + x * s + y * c];
      const TL = rot(-wpx / 2, -hpx / 2), TR = rot(wpx / 2, -hpx / 2), BR = rot(wpx / 2, hpx / 2), BL = rot(-wpx / 2, hpx / 2);
      this._v8(TL[0], TL[1], 0, 0, 1, 1, 1, 0.95);
      this._v8(TR[0], TR[1], 1, 0, 1, 1, 1, 0.95);
      this._v8(BR[0], BR[1], 1, 1, 1, 1, 1, 0.95);
      this._v8(TL[0], TL[1], 0, 0, 1, 1, 1, 0.95);
      this._v8(BR[0], BR[1], 1, 1, 1, 1, 1, 0.95);
      this._v8(BL[0], BL[1], 0, 1, 1, 1, 1, 0.95);
    }
    if (this.n8 > 0) this._uploadDraw8(this.p.sprite, tex, this.n8);
  }

  // ---------- 병사 스프라이트 (split 모드 폴백 — combined 은 _drawSprites 가 배치) ----------
  _drawUnit(u, cam, w2s, items) {
    const gl = this.gl;
    const m = this.manifest;
    const role = this.atlas.roleByKey[u.role] || (m.mode === "split" ? (m.roles || [])[0] : null);
    if (!role) return;
    const cell = this.cell;
    let [sx, sy] = w2s(u.x, u.y, 0);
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
    const env = this._envTint || [1, 1, 1];
    const flash = u.hitT > 0 && !u.dead ? Math.min(1, u.hitT / 0.1) * 0.5 : 0;
    const dk = u.dead ? 0.72 : 1.0;
    const r = Math.min(1.2, tint[0] * env[0] * dk + flash), g = Math.min(1.2, tint[1] * env[1] * dk + flash * 0.9), b = Math.min(1.2, tint[2] * env[2] * dk + flash * 0.75);
    const alpha = u.alpha === undefined ? 1 : u.alpha;
    if (alpha <= 0.01) return;

    if (m.mode === "split") {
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
      this.n8 = 0;
      const lu0 = (d8 * cell) / ls[0], lv0 = (lf * cell) / ls[1];
      this._quad8(x0, y0, x1, y1, lu0, lv0, lu0 + cell / ls[0], lv0 + cell / ls[1], r, g, b, alpha);
      gl.useProgram(this.p.sprite);
      gl.uniform2f(gl.getUniformLocation(this.p.sprite, "uRes"), this.cssW, this.cssH);
      this._uploadDraw8(this.p.sprite, legs, this.n8);
      this.n8 = 0;
      const tu0 = (d16 * cell) / ts[0], tv0 = (tf * cell) / ts[1];
      this._quad8(x0, y0, x1, y1, tu0, tv0, tu0 + cell / ts[0], tv0 + cell / ts[1], r, g, b, alpha);
      this._uploadDraw8(this.p.sprite, torso, this.n8);
      return;
    }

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

  // ---------- 소품 quad 방출 (텍스처는 _drawSprites 가 키별로 묶어 드로우) ----------
  _emitProp(p, cam, w2s) {
    const m = this.manifest;
    const prop = (m.props || {})[p.key];
    if (!prop || !prop.image) return;
    const [sx, sy] = w2s(p.x, p.y, 0);
    const env = this._envTint || [1, 1, 1];
    const t = p.tint || [1, 1, 1];
    const cr = Math.min(1.2, t[0] * env[0]), cg = Math.min(1.2, t[1] * env[1]), cb = Math.min(1.2, t[2] * env[2]);
    const img = prop.image;
    const aspect = (img.naturalWidth || img.width || 384) / (img.naturalHeight || img.height || 218);
    const flip = !!(p.flipY || prop.flipY);
    const v0 = flip ? 1 : 0, v1 = flip ? 0 : 1;
    const angleDeg = p.angleDeg !== undefined ? p.angleDeg : prop.angleDeg;
    if (angleDeg === undefined) {
      // 수평 소품: 아래 중앙 앵커 (모래주머니 · 야전 텐트)
      const worldW = p.worldW || prop.worldW || 1.9;
      const wpx = worldW * cam.S;
      const hpx = wpx / aspect;
      this._quad8(sx - wpx / 2, sy - hpx, sx + wpx / 2, sy, 0, v0, 1, v1, cr, cg, cb, 1);
    } else {
      // 회전 소품: 윌리스 지프 (차 앞 = 오른쪽, angleDeg 만큼 화면 CCW 회전)
      const xs = (p.xScale !== undefined ? p.xScale : (prop.xScale || 1));
      const rad = angleDeg * Math.PI / 180;
      const wpx = (p.worldL || prop.worldL || 3.5) * cam.S * xs;
      const hpx = wpx / aspect;
      const c = Math.cos(rad), s = Math.sin(rad);
      const rot = (x, y) => [sx + x * c + y * s, sy - x * s + y * c];
      const TL = rot(-wpx / 2, -hpx), TR = rot(wpx / 2, -hpx), BR = rot(wpx / 2, 0), BL = rot(-wpx / 2, 0);
      this._v8(TL[0], TL[1], 0, v0, cr, cg, cb, 1);
      this._v8(TR[0], TR[1], 1, v0, cr, cg, cb, 1);
      this._v8(BR[0], BR[1], 1, v1, cr, cg, cb, 1);
      this._v8(TL[0], TL[1], 0, v0, cr, cg, cb, 1);
      this._v8(BR[0], BR[1], 1, v1, cr, cg, cb, 1);
      this._v8(BL[0], BL[1], 0, v1, cr, cg, cb, 1);
    }
  }


  // ---------- 비 오버레이 ----------
  _drawRain(w, cam) {
    const gl = this.gl;
    const cssW = this.cssW, cssH = this.cssH;
    const night = w.nightAmt;
    const nr = 0.67 + 0.02 * night, ng = 0.71 + 0.04 * night, nb = 0.73 + 0.05 * night;
    const fr = 0.52, fg = 0.56, fb = 0.58;
    const dx = Math.sin(12 * Math.PI / 180), dy = Math.cos(12 * Math.PI / 180);
    const px = -dy, py = dx;

    this.n10 = 0;
    const pushDrop = (d, cr, cg, cb) => {
      const hx = d.x, hy = d.y;
      const tx = hx - dx * d.len, ty = hy - dy * d.len;
      const hw = d.w * 0.5;
      this._v10(tx + px * hw, ty + py * hw, 1, 0, cr, cg, cb, d.a, 0, 0);
      this._v10(tx - px * hw, ty - py * hw, -1, 0, cr, cg, cb, d.a, 0, 0);
      this._v10(hx + px * hw, hy + py * hw, 1, 1, cr, cg, cb, d.a, 0, 0);
      this._v10(tx + px * hw, ty + py * hw, 1, 0, cr, cg, cb, d.a, 0, 0);
      this._v10(hx + px * hw, hy + py * hw, 1, 1, cr, cg, cb, d.a, 0, 0);
      this._v10(hx - px * hw, hy - py * hw, -1, 1, cr, cg, cb, d.a, 0, 0);
    };
    for (const d of this.rain.far) pushDrop(d, fr, fg, fb);
    for (const d of this.rain.near) pushDrop(d, nr, ng, nb);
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
