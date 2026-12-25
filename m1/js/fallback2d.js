// 붉은 전선 M2 — WebGL2 미지원 기기용 간단 Canvas2D 폴백 (조명·LUT 없이 표시만)
// M2: 지면 마커(거점/이동/수류탄/박격포 예고/치료) · 미니 체력바 · 집중 조준 틱도 동일 규칙으로 그린다.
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

  _ellipseRing(ctx, sx, sy, rx, ry, color, lw) {
    ctx.strokeStyle = color;
    ctx.lineWidth = lw;
    ctx.beginPath();
    ctx.ellipse(sx, sy, Math.max(1, rx), Math.max(1, ry), 0, 0, Math.PI * 2);
    ctx.stroke();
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
    const bgW = WORLD_W * cam.S;
    const bgH = WORLD_H * cam.S * SIN50;
    const tl = w2s(-WORLD_W / 2, -WORLD_H / 2, 0);
    if (bg) ctx.drawImage(bg, tl[0], tl[1], bgW, bgH);

    // ---------- 지면 마커 ----------
    for (const m of (frame.markers || [])) {
      const [sx, sy] = w2s(m.x, m.y, m.z || 0);
      if (m.kind === "objective") {
        const v = Math.max(0, Math.min(1, m.v));
        const col = `rgba(${Math.round(255 * (0.62 - 0.10 * v))},${Math.round(255 * (0.24 + 0.44 * v))},${Math.round(255 * (0.18 + 0.16 * v))},0.34)`;
        this._ellipseRing(ctx, sx, sy, m.r * cam.S, m.r * cam.S * SIN50, col, 2.2);
        this._ellipseRing(ctx, sx, sy, Math.max(0.22, m.r * v) * cam.S, Math.max(0.22, m.r * v) * cam.S * SIN50, col, 1.8);
      } else if (m.kind === "move") {
        ctx.fillStyle = `rgba(133,219,117,${0.35 * Math.min(1, m.ttl / 0.4)})`;
        ctx.beginPath(); ctx.ellipse(sx, sy, 0.58 * cam.S, 0.58 * cam.S * SIN50, 0, 0, Math.PI * 2); ctx.fill();
        this._ellipseRing(ctx, sx, sy, 0.58 * cam.S, 0.58 * cam.S * SIN50, "rgba(133,219,117,0.62)", 2);
      } else if (m.kind === "grenade") {
        this._ellipseRing(ctx, sx, sy, m.r * cam.S, m.r * cam.S * SIN50, "rgba(255,168,71,0.28)", 1.8);
        ctx.fillStyle = `rgba(255,168,71,${0.3 + 0.3 * Math.sin(m.t * 34)})`;
        ctx.beginPath(); ctx.ellipse(sx, sy, 0.36 * cam.S, 0.36 * cam.S * SIN50, 0, 0, Math.PI * 2); ctx.fill();
      } else if (m.kind === "grenadeDot") {
        ctx.fillStyle = "rgba(20,22,20,0.85)";
        ctx.beginPath(); ctx.arc(sx, sy, 3, 0, Math.PI * 2); ctx.fill();
      } else if (m.kind === "mortarWarn") {
        const k = m.active ? Math.max(0, m.ttl / m.life) : 0;
        const pulse = 0.5 + 0.5 * Math.sin(m.t * (12 + 18 * (1 - k)));
        this._ellipseRing(ctx, sx, sy, m.r * (1 - 0.28 * k) * cam.S, m.r * (1 - 0.28 * k) * cam.S * SIN50, `rgba(242,92,51,${(0.26 + 0.42 * pulse).toFixed(2)})`, 2.4);
        this._ellipseRing(ctx, sx, sy, m.r * 0.42 * cam.S, m.r * 0.42 * cam.S * SIN50, `rgba(242,92,51,${(0.24 + 0.25 * pulse).toFixed(2)})`, 1.6);
      } else if (m.kind === "heal") {
        const t = 1 - m.ttl / m.life;
        this._ellipseRing(ctx, sx, sy, m.r * (0.35 + 0.9 * t) * cam.S, m.r * (0.35 + 0.9 * t) * cam.S * SIN50, `rgba(217,240,209,${(0.42 * (1 - t)).toFixed(2)})`, 2.2);
      }
    }

    // M2.5 접지 AO + 315° 방향 그림자 (2D 폴백 — 반지름·알파는 WebGL2 와 동일 수치)
    const aoEllipse = (cx, cy, rx, ry, col, a) => {
      if (a <= 0.004 || rx <= 0) return;
      ctx.save();
      ctx.translate(cx, cy); ctx.scale(1, Math.max(0.05, ry / rx));
      const g = ctx.createRadialGradient(0, 0, 0, 0, 0, rx);
      g.addColorStop(0, `rgba(${col[0]},${col[1]},${col[2]},${a.toFixed(3)})`);
      g.addColorStop(0.55, `rgba(${col[0]},${col[1]},${col[2]},${(a * 0.30).toFixed(3)})`);
      g.addColorStop(1, `rgba(${col[0]},${col[1]},${col[2]},0)`);
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.arc(0, 0, rx, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    };
    const shA = 0.32 * (1 + 0.1 * (w.rainAmt || 0)) * (1 - 0.5 * (w.nightAmt || 0));
    for (const u of frame.units) {
      const [sx, sy] = w2s(u.x, u.y, 0);
      const sc = u.scale || 1;
      aoEllipse(sx, sy, 0.42 * sc * cam.S, 0.42 * sc * cam.S * SIN50, [8, 8, 7], 0.45 * (u.dead ? 0.8 : 1) * (u.alpha === undefined ? 1 : u.alpha));
      const [tx, ty] = w2s(u.x + 0.18 * sc, u.y + 0.10 * sc, 0);
      aoEllipse(tx, ty, 0.30 * sc * cam.S, 0.14 * sc * cam.S, [5, 6, 7], shA);
    }
    for (const p of frame.props || []) {
      const prop = (this.manifest.props || {})[p.key]; if (!prop) continue;
      const [sx, sy] = w2s(p.x, p.y + (prop.aoDyM || 0), 0);
      const prx = (prop.aoRxM || 1.85) * cam.S, pry = (prop.aoRyM || 0.62) * cam.S;
      aoEllipse(sx, sy, prx, pry, [8, 8, 7], 0.45);
      const [tx, ty] = w2s(p.x + 0.18, p.y + (prop.aoDyM || 0) + 0.10, 0);
      aoEllipse(tx, ty, prx * 0.9, pry * 0.9, [5, 6, 7], shA);
    }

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
        const h = (this.cell / this.cellBodyPx) * (role.heightM || 1.75) * cam.S * COS50 * (u.scale || 1);
        let [sx, sy] = w2s(u.x, u.y, 0);
        if (u.moving && !u.dead) { sx += Math.sin(u.walkPhase * 5.2) * 0.9; sy -= Math.abs(Math.sin(u.walkPhase * 5.2)) * 1.15; }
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
        ctx.globalAlpha = (u.alpha === undefined ? 1 : u.alpha) * (u.dead ? 0.8 : 1);
        ctx.drawImage(sheet, d8 * this.cell, (m.mode === "split" ? d8 : row) * this.cell, this.cell, this.cell, x0, y0, h, h);
        ctx.globalAlpha = 1;
        if (!u.dead && u.hitT > 0) {
          ctx.fillStyle = `rgba(255,240,220,${(0.35 * Math.min(1, u.hitT / 0.1)).toFixed(2)})`;
          ctx.fillRect(x0, y0, h, h);
        }
      } else {
        const prop = (m.props || {})[it.p.key];
        if (!prop || !prop.image) continue;
        const [sx, sy] = w2s(it.p.x, it.p.y, 0);
        const img = prop.image;
        const aspect = (img.naturalWidth || img.width || 384) / (img.naturalHeight || img.height || 218);
        if (prop.angleDeg === undefined) {
          const wpx = (prop.worldW || 1.9) * cam.S, hpx = (prop.worldL || 3.5) * cam.S * SIN50;
          ctx.drawImage(prop.image, sx - wpx / 2, sy - hpx, wpx, hpx);
        } else {
          const rad = prop.angleDeg * Math.PI / 180;
          const wpx = (prop.worldL || 3.5) * cam.S * (prop.xScale || 1);
          const hpx = wpx / aspect;
          ctx.save();
          ctx.translate(sx, sy); ctx.rotate(-rad);
          ctx.drawImage(prop.image, -wpx / 2, -hpx, wpx, hpx);
          ctx.restore();
        }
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

    // ---------- UI 오버레이: 미니 체력바 · 집중 조준 틱 ----------
    for (const u of frame.units) {
      if (u.dead) continue;
      if ((u.barT || 0) > 0) {
        const [sx, syHead] = w2s(u.x, u.y, 1.84);
        const bw = 22, bh = 3;
        const a = Math.min(1, u.barT / 0.25);
        const x0 = Math.round(sx - bw / 2), y0 = Math.round(syHead - 8);
        ctx.fillStyle = `rgba(8,9,8,${0.62 * a})`;
        ctx.fillRect(x0 - 1, y0 - 1, bw + 2, bh + 2);
        ctx.fillStyle = u.team === 0 ? `rgba(173,194,117,${0.92 * a})` : `rgba(199,92,71,${0.92 * a})`;
        ctx.fillRect(x0, y0, Math.max(0.5, (bw - 2) * Math.max(0, Math.min(1, u.hpFrac === undefined ? 1 : u.hpFrac))), bh);
      }
      if (u.selected) {
        const [sx, sy] = w2s(u.x, u.y, 0.92);
        const R = 15, len = 6, th = 2;
        ctx.fillStyle = "rgba(224,84,69,0.92)";
        ctx.fillRect(sx - th / 2, sy - R - len, th, len);
        ctx.fillRect(sx - th / 2, sy + R, th, len);
        ctx.fillRect(sx - R - len, sy - th / 2, len, th);
        ctx.fillRect(sx + R, sy - th / 2, len, th);
      }
    }
  }

  info() {
    return { webgl2: false, fallback: "canvas2d", canvas: [this.canvas.width, this.canvas.height], css: [this.cssW, this.cssH], dpr: this.dpr };
  }
}
