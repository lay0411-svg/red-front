// 붉은 전선 M1 — WebGL2 미지원 기기용 간단 Canvas2D 폴백 (조명·LUT 없이 표시만)
import { dir8FromAngle } from "./atlas.js";

const SIN50 = Math.sin(50 * Math.PI / 180);
const COS50 = Math.cos(50 * Math.PI / 180);
const WORLD_W = 780 / 44;
const WORLD_H = 1688 / (44 * SIN50);

export class Fallback2D {
  constructor(canvas, atlas, images) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    if (!this.ctx) throw new Error("Canvas2D 미지원");
    this.atlas = atlas;
    this.manifest = atlas.manifest;
    this.images = images;
    this.cssW = 390; this.cssH = 844; this.dpr = 1;
    this.cell = this.manifest.cell || 128;
    this.anchor = this.manifest.anchor || { x: 64, y: 116 };
    this.cellBodyPx = this.manifest.cellBodyPx || 96;
    this.drops = [];
    this.resize();
  }

  resize() {
    const cl = this.canvas;
    const cw = Math.max(1, cl.clientWidth || window.innerWidth || 390);
    const ch = Math.max(1, cl.clientHeight || window.innerHeight || 844);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.cssW = cw; this.cssH = ch; this.dpr = dpr;
    cl.width = Math.round(cw * dpr); cl.height = Math.round(ch * dpr);
    this.drops = [];
    for (let i = 0; i < 140; i++) this.drops.push({ x: Math.random() * cw, y: Math.random() * ch, sp: 520 + Math.random() * 420, len: 10 + Math.random() * 20, a: 0.12 + Math.random() * 0.25 });
  }

  render(frame) {
    const ctx = this.ctx;
    const cam = frame.cam, w = frame.weather;
    const cw = this.cssW, ch = this.cssH;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.globalAlpha = 1;
    ctx.fillStyle = "#161815";
    ctx.fillRect(0, 0, cw, ch);

    const w2s = (x, y, z = 0) => [
      cw * 0.5 + cam.shakeX + (x - cam.x) * cam.S,
      ch * 0.5 + cam.shakeY + (y - cam.y) * cam.S * SIN50 - z * cam.S * COS50,
    ];

    // 배경 (오프스크린 베이스 레이어)
    const bg = this.images.bg;
    const bgW = WORLD_W * cam.S * Math.cos(0); // 가로: S px/m
    const bgH = WORLD_H * cam.S * SIN50;
    const tl = w2s(-WORLD_W / 2, -WORLD_H / 2, 0);
    if (bg) ctx.drawImage(bg, tl[0], tl[1], bgW, bgH);

    // 스프라이트 (y 정렬)
    const items = [];
    for (const u of frame.units) items.push({ y: u.y, u });
    for (const p of frame.props || []) items.push({ y: p.y, p });
    items.sort((a, b) => a.y - b.y);
    const m = this.manifest;
    for (const it of items) {
      if (it.u) {
        const u = it.u;
        const role = this.atlas.roleByKey[u.role];
        if (!role) continue;
        const h = (this.cell / this.cellBodyPx) * (role.heightM || 1.75) * cam.S * COS50;
        const [sx, sy] = w2s(u.x, u.y, 0);
        const x0 = sx - h * this.anchor.x / this.cell, y0 = sy - h * this.anchor.y / this.cell;
        const d8 = dir8FromAngle(u.facing);
        const frames = m.frames || ["idle", "walkA", "walkB", "fire", "dead"];
        let fi = frames.indexOf("idle");
        if (u.dead) fi = frames.indexOf("dead");
        else if (u.muzzleT > 0) fi = frames.indexOf("fire");
        else if (u.moving) fi = frames.indexOf("walkA") + (Math.floor(u.walkPhase) % 2);
        if (fi < 0) fi = 0;
        const row = (m.mode === "split" ? 0 : role.row) * (m.mode === "split" ? 1 : role.rows) + fi;
        const sheet = this.atlas.images[m.mode === "split" ? "torso" : "soldiers"];
        if (!sheet) continue;
        ctx.globalAlpha = u.alpha === undefined ? 1 : u.alpha;
        ctx.drawImage(sheet, d8 * this.cell, (m.mode === "split" ? d8 : row) * this.cell, this.cell, this.cell, x0, y0, h, h);
        ctx.globalAlpha = 1;
      } else {
        const prop = (m.props || {})[it.p.key];
        if (!prop || !prop.image) continue;
        const wpx = (prop.worldW || 1.9) * cam.S, hpx = (prop.worldL || 3.5) * cam.S * SIN50;
        const [sx, sy] = w2s(it.p.x, it.p.y, 0);
        ctx.drawImage(prop.image, sx - wpx / 2, sy - hpx, wpx, hpx);
      }
    }

    // 예광탄 (단순 선)
    ctx.lineCap = "round";
    for (const tr of frame.tracers) {
      const A = w2s(tr.x0, tr.y0, 0.85), B = w2s(tr.x1, tr.y1, 0.55);
      const dist = Math.hypot(B[0] - A[0], B[1] - A[1]) || 1;
      const head = Math.min(dist, tr.t * 900), tail = Math.max(0, head - 26);
      ctx.strokeStyle = "rgba(255,224,150,0.95)";
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(A[0] + (B[0] - A[0]) * tail / dist, A[1] + (B[1] - A[1]) * tail / dist);
      ctx.lineTo(A[0] + (B[0] - A[0]) * head / dist, A[1] + (B[1] - A[1]) * head / dist);
      ctx.stroke();
    }

    // 날씨 오버레이 (LUT 대신 간단한 색 덧칠)
    if (w.cur === "night" || w.prev === "night") {
      ctx.fillStyle = w.nightAmt > 0.5 ? "rgba(7,10,16,0.62)" : "rgba(7,10,16,0.3)";
      ctx.fillRect(0, 0, cw, ch);
      // 점광원 간단 글로우
      ctx.globalCompositeOperation = "lighter";
      for (const L of frame.lights) {
        const [sx, sy] = w2s(L.x, L.y, L.z || 0);
        const r = L.radius * cam.S;
        const g = ctx.createRadialGradient(sx, sy, 0, sx, sy, r);
        g.addColorStop(0, "rgba(255,190,110,0.55)");
        g.addColorStop(1, "rgba(255,190,110,0)");
        ctx.fillStyle = g;
        ctx.fillRect(sx - r, sy - r, r * 2, r * 2);
      }
      ctx.globalCompositeOperation = "source-over";
    } else if (w.cur === "rain") {
      ctx.fillStyle = "rgba(70,80,85,0.12)";
      ctx.fillRect(0, 0, cw, ch);
    }
    if (w.rainAmt > 0.05) {
      ctx.strokeStyle = "rgba(180,195,205,0.35)";
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      for (const d of this.drops) {
        d.y += d.sp * frame.dt * 0.978; d.x += d.sp * frame.dt * 0.208;
        if (d.y > ch + 20) { d.y = -30; d.x = Math.random() * (cw + 120) - 60; }
        ctx.moveTo(d.x, d.y);
        ctx.lineTo(d.x - 0.21 * d.len, d.y - 0.978 * d.len);
      }
      ctx.stroke();
    }
  }

  info() {
    return { webgl2: false, fallback: "canvas2d", canvas: [this.canvas.width, this.canvas.height], css: [this.cssW, this.cssH], dpr: this.dpr };
  }
}
