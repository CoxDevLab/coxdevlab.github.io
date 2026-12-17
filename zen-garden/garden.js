// A small rock garden. The sand is a height field: each rake stroke
// combs a row of grooves into it, and later strokes replace whatever
// they pass over. Lighting is done on the GPU from that height.

import { createSound } from "./audio.js";

const RANGE = 1;
const ROCK_DEFS = [
  { nx: 0.3, ny: 0.23, nrx: 0.112, nry: 0.082, rot: -0.55, seed: 2.2, moss: false },
  { nx: 0.44, ny: 0.305, nrx: 0.06, nry: 0.046, rot: 0.75, seed: 5.1, moss: false },
  { nx: 0.35, ny: 0.365, nrx: 0.028, nry: 0.02, rot: 0.2, seed: 8.4, moss: false },
  { nx: 0.72, ny: 0.7, nrx: 0.074, nry: 0.056, rot: 0.3, seed: 3.7, moss: false },
];

const sound = createSound();
const sand = document.getElementById("sand");
const overlay = document.getElementById("overlay");
const hint = document.getElementById("hint");
const soundBtn = document.getElementById("sound");
const watchBtn = document.getElementById("watch");
const smoothBtn = document.getElementById("smooth");
const status = document.getElementById("status");
const octx = overlay.getContext("2d");

const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

let gl = null;
let isGL2 = false;
let program = null;
let heightTex = null;
let grainTex = null;
let uHeight = null;
let uGrain = null;
let uInvRes = null;
let uRange = null;
let quadBuf = null;

let W = 2;
let H = 2;
let cssW = 2;
let cssH = 2;
let metrics = { spacing: 16, tines: 5, depth: 0.58, scale: 1 };
let base = new Float32Array(4);
let groove = new Float32Array(4);
let bytes = new Uint8Array(16);
let rocks = [];
let rockLayer = null;
let dirty = null;
let undo = null;
let anim = null;
let userRaked = false;

const pen = {
  id: null,
  x: 0,
  y: 0,
  angle: -0.2,
  down: false,
  lastT: 0,
  touch: false,
};
const rake = { x: 0, y: 0, angle: -0.2, alpha: 0, target: 0 };

// A finger's raw samples wobble by a few pixels. Orienting the rake from each
// tiny delta turns that wobble into broken, stair-stepped grooves. This trail
// keeps a smoothed path and a heading taken from a short stretch of it.
const trail = {
  smX: 0,
  smY: 0,
  ready: false,
  touch: false,
  pts: [],
  span: 0,
  carved: false,
  haveHeading: false,
};

const auto = {
  on: false,
  phase: "idle",
  strokes: [],
  stroke: 0,
  i: 0,
  u: 0,
  wait: 0,
  x: 0,
  y: 0,
  primed: false,
};

let running = false;
let lastFrame = 0;

function smoothstep(edge0, edge1, x) {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function lerpAngle(a, b, t) {
  let d = b - a;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return a + d * t;
}

function enc(h) {
  let t = (h + RANGE) / (2 * RANGE);
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  return (t * 255 + 0.5) | 0;
}

function mulberry32(seed) {
  let a = seed | 0;
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function markDirty(x, y) {
  if (!dirty) dirty = { x0: x, y0: y, x1: x + 1, y1: y + 1 };
  else {
    if (x < dirty.x0) dirty.x0 = x;
    if (y < dirty.y0) dirty.y0 = y;
    if (x + 1 > dirty.x1) dirty.x1 = x + 1;
    if (y + 1 > dirty.y1) dirty.y1 = y + 1;
  }
}

function dirtyFull() {
  dirty = { x0: 0, y0: 0, x1: W, y1: H };
}

function writeSurface(i, surface) {
  groove[i] = surface - base[i];
  const e = enc(surface);
  const o = i << 2;
  bytes[o] = e;
  bytes[o + 1] = e;
  bytes[o + 2] = e;
  bytes[o + 3] = 255;
}

function encodeAll() {
  const n = W * H;
  for (let i = 0; i < n; i++) {
    const e = enc(base[i] + groove[i]);
    const o = i << 2;
    bytes[o] = e;
    bytes[o + 1] = e;
    bytes[o + 2] = e;
    bytes[o + 3] = 255;
  }
  dirtyFull();
}

function placeRocks() {
  const m = Math.min(W, H);
  rocks = ROCK_DEFS.map((r) => {
    const rx = r.nrx * m;
    const ry = r.nry * m;
    return {
      x: r.nx * W,
      y: r.ny * H,
      rx,
      ry,
      rot: r.rot,
      seed: r.seed,
      moss: r.moss,
      rmax: Math.max(rx, ry),
      c: Math.cos(-r.rot),
      s: Math.sin(-r.rot),
    };
  });
}

function rockDistance(x, y) {
  let best = 99;
  for (let i = 0; i < rocks.length; i++) {
    const r = rocks[i];
    const dx = x - r.x;
    const dy = y - r.y;
    if (dx > r.rmax || dx < -r.rmax || dy > r.rmax || dy < -r.rmax) continue;
    const lx = dx * r.c - dy * r.s;
    const ly = dx * r.s + dy * r.c;
    const e = Math.hypot(lx / r.rx, ly / r.ry);
    if (e < best) best = e;
  }
  return best;
}

function imprintRocks() {
  for (let k = 0; k < rocks.length; k++) {
    const r = rocks[k];
    const pad = r.rmax * 1.6;
    const x0 = Math.max(0, Math.floor(r.x - pad));
    const x1 = Math.min(W - 1, Math.ceil(r.x + pad));
    const y0 = Math.max(0, Math.floor(r.y - pad));
    const y1 = Math.min(H - 1, Math.ceil(r.y + pad));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const dx = x - r.x;
        const dy = y - r.y;
        const lx = dx * r.c - dy * r.s;
        const ly = dx * r.s + dy * r.c;
        const e = Math.hypot(lx / r.rx, ly / r.ry);
        const i = y * W + x;
        if (e < 1) {
          const bowl = -0.055 * (1 - e);
          if (bowl < base[i]) base[i] = bowl;
        } else if (e < 1.4) {
          const t = (e - 1) / 0.4;
          const lip = Math.sin(t * Math.PI) * 0.085;
          if (lip > base[i]) base[i] = lip;
        }
      }
    }
  }
}

function carveSegment(x0, y0, x1, y1, capStart, capEnd) {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len = Math.hypot(dx, dy);
  if (len < 0.25) return;
  const tx = dx / len;
  const ty = dy / len;
  const nx = -ty;
  const ny = tx;
  const spacing = metrics.spacing;
  const depth = metrics.depth;
  const n = (metrics.tines - 1) / 2;
  const fullUntil = (n + 0.02) * spacing;
  const outer = (n + 1.2) * spacing;
  const cap = spacing * 1.25;
  // Half a pixel so neighboring stamps overlap. A wider step leaves a
  // hairline gap between cross-sections, which reads as a crack across the ridges.
  const step = 0.5;

  const stamps = [];
  if (capStart) {
    const count = Math.ceil(cap / step);
    for (let s = count; s >= 1; s--) {
      const d = (s / count) * cap;
      stamps.push([x0 - tx * d, y0 - ty * d, 1 - s / count]);
    }
  }
  const count = Math.max(1, Math.ceil(len / step));
  for (let s = 0; s <= count; s++) {
    const t = s / count;
    stamps.push([x0 + dx * t, y0 + dy * t, 1]);
  }
  if (capEnd) {
    const ccount = Math.ceil(cap / step);
    for (let s = 1; s <= ccount; s++) {
      const d = (s / ccount) * cap;
      stamps.push([x1 + tx * d, y1 + ty * d, 1 - s / ccount]);
    }
  }

  for (let s = 0; s < stamps.length; s++) {
    const cx = stamps[s][0];
    const cy = stamps[s][1];
    const alongFade = stamps[s][2];
    for (let side = -outer; side <= outer; side += step) {
      const as = side < 0 ? -side : side;
      const sideFade = as > fullUntil ? smoothstep(outer, fullUntil, as) : 1;
      const fade = sideFade * alongFade;
      if (fade < 0.02) continue;
      const x = Math.round(cx + nx * side);
      const y = Math.round(cy + ny * side);
      if (x < 0 || y < 0 || x >= W || y >= H) continue;
      if (rockDistance(x, y) < 1) continue;
      const wave = -depth * Math.cos((Math.PI * 2 * side) / spacing);
      const i = y * W + x;
      writeSurface(i, wave * fade);
      markDirty(x, y);
    }
  }
}

function stroke(points) {
  for (let i = 1; i < points.length; i++) {
    carveSegment(
      points[i - 1].x,
      points[i - 1].y,
      points[i].x,
      points[i].y,
      i === 1,
      i === points.length - 1
    );
  }
}

function arcPoints(cx, cy, radius, a0, a1) {
  const len = Math.abs(a1 - a0) * Math.max(1, radius);
  const n = Math.max(2, Math.ceil(len / 4));
  const pts = new Array(n + 1);
  for (let i = 0; i <= n; i++) {
    const a = a0 + ((a1 - a0) * i) / n;
    pts[i] = { x: cx + Math.cos(a) * radius, y: cy + Math.sin(a) * radius };
  }
  return pts;
}

function wavePoints(x0, x1, y, amp, cycles) {
  const n = Math.max(2, Math.ceil(Math.abs(x1 - x0) / 4));
  const pts = new Array(n + 1);
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    pts[i] = {
      x: x0 + (x1 - x0) * t,
      y: y + Math.sin(t * Math.PI * 2 * cycles) * amp,
    };
  }
  return pts;
}

function composeGarden() {
  // A few separate passes, running off the sides so they don't end in a hard edge.
  const margin = metrics.spacing * 3;
  const band = metrics.spacing * (metrics.tines + 1.5);
  let y = H * 0.58;
  for (let i = 0; i < 3; i++) {
    stroke(wavePoints(-margin, W + margin, y, Math.min(W, H) * 0.02, 1.05));
    y += band;
    if (y > H + margin) break;
  }
  const main = rocks[0];
  const companion = rocks[1];
  const cx = main.x * 0.58 + companion.x * 0.42;
  const cy = main.y * 0.55 + companion.y * 0.45;
  const reach = Math.max(main.rx, main.ry);
  for (let i = 0; i < 5; i++) {
    stroke(arcPoints(cx, cy, reach * (1.7 + i * 0.55), 0.3, 2.5));
  }
  const solo = rocks[3];
  const sr = Math.max(solo.rx, solo.ry);
  for (let i = 0; i < 3; i++) {
    stroke(arcPoints(solo.x, solo.y, sr * (1.55 + i * 0.52), -0.35, 2.2));
  }
}

function rockSprite(r) {
  const pad = Math.ceil(r.rmax * 0.28) + 2;
  const cw = Math.ceil(r.rx * 2 + pad * 2);
  const ch = Math.ceil(r.ry * 2 + pad * 2);
  const c = document.createElement("canvas");
  c.width = cw;
  c.height = ch;
  const g = c.getContext("2d", { willReadFrequently: true });
  const cx = cw / 2;
  const cy = ch / 2;
  const cos = Math.cos(r.rot);
  const sin = Math.sin(r.rot);
  const steps = 52;
  const pts = [];
  for (let i = 0; i < steps; i++) {
    const a = (i / steps) * Math.PI * 2;
    const wob = 0.94 + 0.05 * Math.sin(a * 3 + r.seed * 2) + 0.03 * Math.sin(a * 8 + r.seed);
    const lx = Math.cos(a) * r.rx * wob;
    const ly = Math.sin(a) * r.ry * wob;
    pts.push([cx + lx * cos - ly * sin, cy + lx * sin + ly * cos]);
  }
  function trace() {
    g.beginPath();
    g.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) g.lineTo(pts[i][0], pts[i][1]);
    g.closePath();
  }
  trace();
  const grd = g.createLinearGradient(cx - r.rx, cy - r.ry, cx + r.rx * 0.85, cy + r.ry);
  grd.addColorStop(0, "#c2bbb2");
  grd.addColorStop(0.34, "#8a847c");
  grd.addColorStop(0.7, "#5e5a54");
  grd.addColorStop(1, "#3c3935");
  g.fillStyle = grd;
  g.fill();

  const img = g.getImageData(0, 0, cw, ch);
  const d = img.data;
  const rnd = mulberry32((r.seed * 9973) | 0);
  for (let p = 0; p < d.length; p += 4) {
    if (d[p + 3] < 8) continue;
    const n = rnd();
    const m = n < 0.07 ? 0.78 : n > 0.94 ? 1.16 : 0.94 + n * 0.09;
    d[p] = Math.min(255, d[p] * m);
    d[p + 1] = Math.min(255, d[p + 1] * m);
    d[p + 2] = Math.min(255, d[p + 2] * m);
  }
  g.putImageData(img, 0, 0);

  g.save();
  trace();
  g.clip();
  const hg = g.createRadialGradient(cx - r.rx * 0.32, cy - r.ry * 0.38, r.rx * 0.08, cx, cy, r.rx * 1.05);
  hg.addColorStop(0, "rgba(255, 250, 242, 0.5)");
  hg.addColorStop(0.42, "rgba(255, 250, 242, 0.06)");
  hg.addColorStop(1, "rgba(255, 250, 242, 0)");
  g.fillStyle = hg;
  g.fillRect(0, 0, cw, ch);
  g.fillStyle = "rgba(24, 18, 14, 0.22)";
  g.beginPath();
  g.ellipse(cx + r.rx * 0.12, cy + r.ry * 0.42, r.rx * 0.66, r.ry * 0.4, r.rot, 0, Math.PI * 2);
  g.fill();
  if (r.moss) {
    g.fillStyle = "rgba(86, 98, 72, 0.32)";
    g.beginPath();
    g.ellipse(cx - r.rx * 0.08, cy - r.ry * 0.32, r.rx * 0.36, r.ry * 0.2, r.rot, 0, Math.PI * 2);
    g.fill();
  }
  g.restore();

  trace();
  g.strokeStyle = "rgba(28, 24, 20, 0.35)";
  g.lineWidth = Math.max(1, r.rmax * 0.025);
  g.stroke();
  return c;
}

function buildRockLayer() {
  rockLayer = document.createElement("canvas");
  rockLayer.width = W;
  rockLayer.height = H;
  const g = rockLayer.getContext("2d");
  for (let i = 0; i < rocks.length; i++) {
    const r = rocks[i];
    g.save();
    g.filter = "blur(" + Math.max(3, r.rmax * 0.22) + "px)";
    g.fillStyle = "rgba(42, 32, 24, 0.4)";
    g.beginPath();
    g.ellipse(
      r.x + r.rx * 0.22,
      r.y + r.ry * 0.48,
      r.rx * 1.02,
      r.ry * 0.78,
      r.rot,
      0,
      Math.PI * 2
    );
    g.fill();
    g.restore();
  }
  for (let i = 0; i < rocks.length; i++) {
    const r = rocks[i];
    const sprite = rockSprite(r);
    g.drawImage(sprite, r.x - sprite.width / 2, r.y - sprite.height / 2 + r.rmax * 0.04);
  }
}

function drawRake(ctx) {
  if (rake.alpha < 0.02) return;
  const scale = metrics.scale;
  const spacing = metrics.spacing;
  const n = (metrics.tines - 1) / 2;
  const head = n * spacing + spacing * 0.15;
  ctx.save();
  ctx.translate(rake.x, rake.y);
  ctx.rotate(rake.angle);
  ctx.globalAlpha = Math.min(1, rake.alpha);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  ctx.strokeStyle = "rgba(50, 36, 24, 0.22)";
  ctx.lineWidth = 7 * scale;
  ctx.beginPath();
  ctx.moveTo(-78 * scale, 5 * scale);
  ctx.lineTo(2 * scale, 5 * scale);
  ctx.stroke();

  ctx.strokeStyle = "#8a6248";
  ctx.lineWidth = 4.2 * scale;
  ctx.beginPath();
  ctx.moveTo(-84 * scale, 0);
  ctx.lineTo(-2 * scale, 0);
  ctx.stroke();
  ctx.strokeStyle = "#e2c2a4";
  ctx.lineWidth = 1.3 * scale;
  ctx.beginPath();
  ctx.moveTo(-80 * scale, -1.3 * scale);
  ctx.lineTo(-6 * scale, -1.3 * scale);
  ctx.stroke();

  ctx.strokeStyle = "#6b4634";
  ctx.lineWidth = 5 * scale;
  ctx.beginPath();
  ctx.moveTo(0, -head);
  ctx.lineTo(0, head);
  ctx.stroke();
  ctx.strokeStyle = "#c9a88a";
  ctx.lineWidth = 1.4 * scale;
  ctx.beginPath();
  ctx.moveTo(-1.6 * scale, -head + 2 * scale);
  ctx.lineTo(-1.6 * scale, head - 2 * scale);
  ctx.stroke();

  ctx.strokeStyle = "#4a3024";
  ctx.lineWidth = Math.max(1.25, 1.7 * scale);
  const tine = 9 * scale;
  for (let k = -n; k <= n; k++) {
    const s = k * spacing;
    ctx.beginPath();
    ctx.moveTo(1 * scale, s);
    ctx.lineTo(tine, s);
    ctx.stroke();
  }
  ctx.restore();
}

function drawOverlay() {
  octx.clearRect(0, 0, W, H);
  if (rockLayer) octx.drawImage(rockLayer, 0, 0);
  drawRake(octx);
}

function hash2(ix, iy) {
  const n = Math.sin(ix * 127.1 + iy * 311.7) * 43758.5453;
  return n - Math.floor(n);
}

function makeGrain() {
  const size = 512;
  const c = document.createElement("canvas");
  c.width = size;
  c.height = size;
  const g = c.getContext("2d", { willReadFrequently: true });
  const img = g.createImageData(size, size);
  const d = img.data;
  function fade(t) {
    return t * t * (3 - 2 * t);
  }
  function vnoise(x, y, period) {
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const fx = fade(x - x0);
    const fy = fade(y - y0);
    function h(ix, iy) {
      const wx = ((ix % period) + period) % period;
      const wy = ((iy % period) + period) % period;
      return hash2(wx, wy);
    }
    const v00 = h(x0, y0);
    const v10 = h(x0 + 1, y0);
    const v01 = h(x0, y0 + 1);
    const v11 = h(x0 + 1, y0 + 1);
    return (v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy;
  }
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const grit = hash2(x + 19, y + 3);
      const speck = hash2(x * 3 + 4, y * 5 + 11);
      let fine = 0.46 + grit * 0.2;
      if (speck > 0.93) fine = 0.14 + hash2(x + 8, y) * 0.12;
      else if (speck > 0.86) fine = 0.84 + hash2(x, y + 9) * 0.16;
      const mid = vnoise(x / 32, y / 32, 16);
      const broad = vnoise(x / 64, y / 64, 8) * 0.65 + vnoise(x / 32, y / 32, 16) * 0.35;
      const i = (y * size + x) * 4;
      d[i] = Math.max(0, Math.min(255, fine * 255));
      d[i + 1] = Math.max(0, Math.min(255, mid * 255));
      d[i + 2] = Math.max(0, Math.min(255, broad * 255));
      d[i + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  return c;
}

const VS = `
attribute vec2 aPos;
void main() {
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

const FS = `
precision highp float;
uniform sampler2D uHeight;
uniform sampler2D uGrain;
uniform vec2 uInvRes;
uniform float uRange;

float heightAt(vec2 uv) {
  return texture2D(uHeight, uv).r * (uRange * 2.0) - uRange;
}

void main() {
  vec2 uv = vec2(gl_FragCoord.x * uInvRes.x, 1.0 - gl_FragCoord.y * uInvRes.y);
  float h = heightAt(uv);
  float hR = heightAt(uv + vec2(uInvRes.x, 0.0));
  float hL = heightAt(uv - vec2(uInvRes.x, 0.0));
  float hD = heightAt(uv + vec2(0.0, uInvRes.y));
  float hU = heightAt(uv - vec2(0.0, uInvRes.y));
  float dx = (hR - hL) * 0.5;
  float dy = (hD - hU) * 0.5;

  float relief = 5.5;
  vec3 N = vec3(-dx * relief, -dy * relief, 1.0);

  vec2 guv = gl_FragCoord.xy / 512.0;
  float gC = texture2D(uGrain, guv).r;
  float gR = texture2D(uGrain, guv + vec2(1.0 / 512.0, 0.0)).r;
  float gL = texture2D(uGrain, guv - vec2(1.0 / 512.0, 0.0)).r;
  float gU = texture2D(uGrain, guv + vec2(0.0, 1.0 / 512.0)).r;
  float gDn = texture2D(uGrain, guv - vec2(0.0, 1.0 / 512.0)).r;
  N += vec3((gL - gR) * 0.62, (gDn - gU) * 0.62, 0.0);
  N = normalize(N);

  vec3 L = normalize(vec3(-0.78, 0.42, 0.46));
  vec3 fillL = normalize(vec3(0.32, -0.18, 0.93));
  float lambert = clamp(dot(N, L), 0.0, 1.0);
  float fill = clamp(dot(N, fillL), 0.0, 1.0);
  float shade = lambert * 0.82 + fill * 0.14 + 0.12;

  float g2 = texture2D(uGrain, gl_FragCoord.xy / 512.0 * 2.35 + vec2(0.37, 0.18)).r;
  float fine = mix(gC, g2, 0.42);
  vec3 grainTile = texture2D(uGrain, gl_FragCoord.xy / 512.0).rgb;
  float mid = grainTile.g;
  float broad = grainTile.b;

  vec3 deep = vec3(0.471, 0.427, 0.369);
  vec3 body = vec3(0.757, 0.714, 0.639);
  vec3 lit = vec3(0.925, 0.890, 0.820);
  float tone = clamp(0.5 + (broad - 0.5) * 0.2 + (mid - 0.5) * 0.16, 0.0, 1.0);
  vec3 albedo = mix(deep, body, tone);
  albedo = mix(albedo, lit, tone * 0.22);
  albedo *= 0.82 + 0.36 * fine;

  vec3 col = albedo * (0.48 + 0.95 * shade);
  col *= mix(vec3(0.84, 0.89, 0.98), vec3(1.07, 1.02, 0.93), lambert);

  float avg = (hR + hL + hU + hD) * 0.25;
  float cavity = clamp((avg - h) * 6.0, 0.0, 1.0);
  col *= 1.0 - cavity * 0.33;

  vec3 halfV = normalize(L + vec3(0.0, 0.0, 1.0));
  float spec = pow(max(dot(N, halfV), 0.0), 42.0);
  col += spec * vec3(0.20, 0.18, 0.14) * (0.25 + 0.75 * fine);

  float sun = 0.92 + 0.11 * (1.0 - uv.x) * (1.0 - uv.y);
  col *= sun;
  vec2 q = uv - 0.5;
  col *= 1.0 - dot(q, q) * 0.26;

  float dither = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
  col += (dither - 0.5) / 255.0;
  gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`;

function compile(type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(log || "shader");
  }
  return shader;
}

function initGL() {
  gl = sand.getContext("webgl2", {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    preserveDrawingBuffer: true,
    powerPreference: "low-power",
  });
  isGL2 = !!gl;
  if (!gl) {
    gl = sand.getContext("webgl", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: true,
    });
  }
  if (!gl) throw new Error("no webgl");

  const vs = compile(gl.VERTEX_SHADER, VS);
  const fs = compile(gl.FRAGMENT_SHADER, FS);
  program = gl.createProgram();
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.bindAttribLocation(program, 0, "aPos");
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(gl.getProgramInfoLog(program) || "link");
  }
  gl.useProgram(program);
  uHeight = gl.getUniformLocation(program, "uHeight");
  uGrain = gl.getUniformLocation(program, "uGrain");
  uInvRes = gl.getUniformLocation(program, "uInvRes");
  uRange = gl.getUniformLocation(program, "uRange");

  quadBuf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

  heightTex = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, heightTex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  grainTex = gl.createTexture();
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, grainTex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, makeGrain());

  gl.uniform1i(uHeight, 0);
  gl.uniform1i(uGrain, 1);
  gl.uniform1f(uRange, RANGE);
}

function allocHeightTexture() {
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, heightTex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, W, H, 0, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
  dirty = null;
}

function uploadDirty() {
  if (!dirty) return;
  let x0 = Math.max(0, dirty.x0 - 1);
  let y0 = Math.max(0, dirty.y0 - 1);
  let x1 = Math.min(W, dirty.x1 + 1);
  let y1 = Math.min(H, dirty.y1 + 1);
  const w = x1 - x0;
  const h = y1 - y0;
  dirty = null;
  if (w <= 0 || h <= 0) return;
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, heightTex);
  if (isGL2 && w !== W) {
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, W);
    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, x0);
    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, y0);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, x0, y0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
  } else if (w === W && x0 === 0) {
    const start = y0 * W * 4;
    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0,
      0,
      y0,
      W,
      h,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      bytes.subarray(start, start + W * h * 4)
    );
  } else {
    const sub = new Uint8Array(w * h * 4);
    for (let row = 0; row < h; row++) {
      const src = ((y0 + row) * W + x0) * 4;
      sub.set(bytes.subarray(src, src + w * 4), row * w * 4);
    }
    gl.texSubImage2D(gl.TEXTURE_2D, 0, x0, y0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, sub);
  }
}

function drawSand() {
  uploadDirty();
  gl.viewport(0, 0, W, H);
  gl.useProgram(program);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, heightTex);
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, grainTex);
  gl.uniform1i(uHeight, 0);
  gl.uniform1i(uGrain, 1);
  gl.uniform1f(uRange, RANGE);
  gl.uniform2f(uInvRes, 1 / W, 1 / H);
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
}

function sampleField(src, sw, sh, x, y) {
  const x0 = Math.max(0, Math.min(sw - 1, Math.floor(x)));
  const y0 = Math.max(0, Math.min(sh - 1, Math.floor(y)));
  const x1 = Math.min(sw - 1, x0 + 1);
  const y1 = Math.min(sh - 1, y0 + 1);
  const tx = x - Math.floor(x);
  const ty = y - Math.floor(y);
  const i00 = y0 * sw + x0;
  const i10 = y0 * sw + x1;
  const i01 = y1 * sw + x0;
  const i11 = y1 * sw + x1;
  return (
    src[i00] * (1 - tx) * (1 - ty) +
    src[i10] * tx * (1 - ty) +
    src[i01] * (1 - tx) * ty +
    src[i11] * tx * ty
  );
}

function resample(oldBase, oldGroove, sw, sh) {
  const nextB = new Float32Array(W * H);
  const nextG = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    const gy = ((y + 0.5) / H) * sh - 0.5;
    for (let x = 0; x < W; x++) {
      const gx = ((x + 0.5) / W) * sw - 0.5;
      const i = y * W + x;
      nextB[i] = sampleField(oldBase, sw, sh, gx, gy);
      nextG[i] = sampleField(oldGroove, sw, sh, gx, gy);
    }
  }
  base = nextB;
  groove = nextG;
}

function metricsFor() {
  const scale = W / cssW;
  const spacingCss = Math.max(13, Math.min(18, Math.min(cssW, cssH) * 0.04));
  metrics = { spacing: spacingCss * scale, tines: 5, depth: 0.6, scale };
}

function rebuild(keepPattern) {
  if (keepPattern && auto.on) stopAuto("resize");
  const prevW = W;
  const prevH = H;
  const prevBase = base;
  const prevGroove = groove;
  const rect = sand.getBoundingClientRect();
  cssW = Math.max(1, rect.width);
  cssH = Math.max(1, rect.height);
  let ratio = Math.min(window.devicePixelRatio || 1, 2);
  let nextW = Math.max(2, Math.round(cssW * ratio));
  let nextH = Math.max(2, Math.round(cssH * ratio));
  const long = Math.max(nextW, nextH);
  if (long > 1600) {
    const s = 1600 / long;
    nextW = Math.max(2, Math.round(nextW * s));
    nextH = Math.max(2, Math.round(nextH * s));
  }
  if (keepPattern && nextW === prevW && nextH === prevH && prevW > 2) return;
  W = nextW;
  H = nextH;
  sand.width = W;
  sand.height = H;
  overlay.width = W;
  overlay.height = H;

  metricsFor();
  placeRocks();
  if (keepPattern && prevBase && prevBase.length === prevW * prevH && prevW > 2) {
    resample(prevBase, prevGroove, prevW, prevH);
    undo = null;
    anim = null;
    smoothBtn.dataset.mode = "smooth";
    smoothBtn.textContent = "Smooth sand";
  } else {
    base = new Float32Array(W * H);
    groove = new Float32Array(W * H);
    imprintRocks();
    composeGarden();
  }
  bytes = new Uint8Array(W * H * 4);
  encodeAll();
  allocHeightTexture();
  buildRockLayer();
  drawSand();
  drawOverlay();
  sand.dataset.ready = "yes";
}

function requestDraw() {
  if (running) return;
  running = true;
  requestAnimationFrame(frame);
}

function frame(now) {
  running = false;
  const dt = lastFrame ? Math.min(0.05, (now - lastFrame) / 1000) : 0.016;
  lastFrame = now;
  stepAnim(dt);
  stepAuto(dt);
  if (pen.down && trail.haveHeading) {
    const k = 1 - Math.exp(-dt * 18);
    rake.angle = lerpAngle(rake.angle, pen.angle, k);
  }
  const follow = 1 - Math.exp(-dt * 12);
  rake.alpha += (rake.target - rake.alpha) * follow;
  if (Math.abs(rake.alpha - rake.target) < 0.01) rake.alpha = rake.target;
  drawSand();
  drawOverlay();
  const rakeMoving = Math.abs(rake.alpha - rake.target) > 0.01 || rake.alpha > 0.02;
  if (anim || auto.on || pen.down || rakeMoving) requestDraw();
}

function stepAnim(dt) {
  if (!anim) return;
  anim.t += dt / anim.dur;
  const t = anim.t > 1 ? 1 : anim.t;
  const e = t * t * (3 - 2 * t);
  const from = anim.from;
  const to = anim.to;
  for (let i = 0; i < groove.length; i++) {
    const dest = to ? to[i] : 0;
    groove[i] = from[i] + (dest - from[i]) * e;
  }
  encodeAll();
  if (t >= 1) {
    const mode = anim.mode;
    anim = null;
    if (mode === "auto-smooth") {
      if (auto.on) {
        auto.phase = "rest";
        auto.wait = reduceMotion ? 0.45 : 1.6;
        rake.target = 0;
        sound.setRaking(0);
      }
    } else if (mode === "smooth") status.textContent = "The sand is smooth again.";
    else status.textContent = "Grooves restored.";
  }
}

function cancelAnim() {
  if (!anim) return;
  anim = null;
}

function beginUserStroke() {
  if (auto.on) stopAuto("hand");
  cancelAnim();
  if (undo) {
    undo = null;
    smoothBtn.dataset.mode = "smooth";
    smoothBtn.textContent = "Smooth sand";
  }
  if (!userRaked) {
    userRaked = true;
    hint.classList.add("hide");
  }
}

function pointerPos(e) {
  const rect = sand.getBoundingClientRect();
  const sx = W / rect.width;
  const sy = H / rect.height;
  let x = (e.clientX - rect.left) * sx;
  let y = (e.clientY - rect.top) * sy;
  if (e.pointerType === "touch" || e.pointerType === "pen") y -= 30 * sy;
  return { x, y };
}

function resetTrail(x, y, touch) {
  trail.smX = x;
  trail.smY = y;
  trail.ready = true;
  trail.touch = touch;
  trail.pts = [{ x, y }];
  trail.span = 0;
  trail.carved = false;
  trail.haveHeading = false;
}

function crPoint(p0, p1, p2, p3, t) {
  const t2 = t * t;
  const t3 = t2 * t;
  return {
    x: 0.5 * ((2 * p1.x) + (-p0.x + p2.x) * t + (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 + (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3),
    y: 0.5 * ((2 * p1.y) + (-p0.y + p2.y) * t + (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 + (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3),
  };
}

// Sample the curve densely. A single straight stamp at one heading leaves a
// seam wherever the next stamp turns: the outer ridges jump sideways and the
// overwrite cuts a crack across them.
function carveCurve(p0, p1, p2, p3, capStart, capEnd) {
  const rough = Math.hypot(p2.x - p1.x, p2.y - p1.y);
  if (rough < 0.3) return;
  const steps = Math.max(1, Math.ceil(rough / 0.65));
  let prev = crPoint(p0, p1, p2, p3, 0);
  for (let s = 1; s <= steps; s++) {
    const p = crPoint(p0, p1, p2, p3, s / steps);
    carveSegment(prev.x, prev.y, p.x, p.y, capStart && s === 1, capEnd && s === steps);
    prev = p;
  }
}

function carveSpans(flush) {
  const pts = trail.pts;
  const last = flush ? pts.length - 2 : pts.length - 3;
  while (trail.span <= last) {
    const i = trail.span;
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    carveCurve(p0, p1, p2, p3, i === 0 && !trail.carved, flush && i === pts.length - 2);
    trail.carved = true;
    trail.span = i + 1;
    const ang = Math.atan2(p2.y - p1.y, p2.x - p1.x);
    pen.angle = ang;
    if (!trail.haveHeading) {
      rake.angle = ang;
      trail.haveHeading = true;
    }
  }
}

function ingest(x, y) {
  if (!trail.ready) {
    resetTrail(x, y, trail.touch);
    return;
  }
  const jump = Math.hypot(x - trail.smX, y - trail.smY);
  if (jump > 160 * metrics.scale) return;
  const alpha = trail.touch ? 0.3 : 0.58;
  trail.smX += (x - trail.smX) * alpha;
  trail.smY += (y - trail.smY) * alpha;
  rake.x = trail.smX;
  rake.y = trail.smY;

  // Points sit on the smoothed finger path. The curve through them bends
  // with the finger, instead of running straight along one frozen heading.
  const minD = (trail.touch ? 2.4 : 1.8) * metrics.scale;
  let guard = 0;
  while (guard++ < 32) {
    const pts = trail.pts;
    const last = pts[pts.length - 1];
    const dx = trail.smX - last.x;
    const dy = trail.smY - last.y;
    const dist = Math.hypot(dx, dy);
    if (dist < minD) break;
    let wx = dx / dist;
    let wy = dy / dist;
    if (pts.length >= 2) {
      const prev = pts[pts.length - 2];
      const hx = last.x - prev.x;
      const hy = last.y - prev.y;
      const hl = Math.hypot(hx, hy) || 1;
      // Keep most of the previous direction so a pixel of finger noise
      // cannot kink the path. A real curve still turns, a little behind the finger.
      const turn = trail.touch ? 0.28 : 0.45;
      wx = (hx / hl) * (1 - turn) + wx * turn;
      wy = (hy / hl) * (1 - turn) + wy * turn;
      const wl = Math.hypot(wx, wy) || 1;
      wx /= wl;
      wy /= wl;
    }
    pts.push({ x: last.x + wx * minD, y: last.y + wy * minD });
  }
  carveSpans(false);

  const now = performance.now();
  const dt = pen.lastT ? Math.max(8, now - pen.lastT) : 16;
  const moved = Math.hypot(trail.smX - pen.x, trail.smY - pen.y);
  sound.setRaking(Math.min(1, moved / metrics.scale / (dt / 1000) / 520));
  pen.lastT = now;
  pen.x = trail.smX;
  pen.y = trail.smY;
}

function finishStroke() {
  if (!trail.ready) {
    trail.ready = false;
    return;
  }
  const pts = trail.pts;
  const last = pts[pts.length - 1];
  const dx = trail.smX - last.x;
  const dy = trail.smY - last.y;
  if (pts.length >= 2) {
    const prev = pts[pts.length - 2];
    const hx = last.x - prev.x;
    const hy = last.y - prev.y;
    const hl = Math.hypot(hx, hy) || 1;
    const along = (dx * hx + dy * hy) / hl;
    if (along > 0.8 * metrics.scale) {
      pts.push({ x: last.x + (hx / hl) * along, y: last.y + (hy / hl) * along });
    }
  } else if (Math.hypot(dx, dy) > 0.8 * metrics.scale) {
    pts.push({ x: trail.smX, y: trail.smY });
  }
  carveSpans(true);
  trail.ready = false;
}

function ellipseStroke(cx, cy, rx, ry) {
  const circ = Math.PI * (3 * (rx + ry) - Math.sqrt((3 * rx + ry) * (rx + 3 * ry)));
  const n = Math.max(36, Math.ceil(circ / 4));
  const pts = new Array(n + 1);
  for (let i = 0; i <= n; i++) {
    const a = -Math.PI / 2 + (i / n) * Math.PI * 2;
    pts[i] = { x: cx + Math.cos(a) * rx, y: cy + Math.sin(a) * ry };
  }
  return pts;
}

function buildWatchStrokes() {
  const scale = metrics.scale;
  const left = 28 * scale;
  const right = W - 28 * scale;
  const top = 58 * scale;
  const bottom = H - 86 * scale;
  const cx = (left + right) / 2;
  const cy = (top + bottom) / 2;
  let rx = Math.max(24, (right - left) / 2);
  let ry = Math.max(24, (bottom - top) / 2);
  if (ry < 40) {
    rx = Math.min(W, H) * 0.28;
    ry = rx * 1.15;
  }
  return [ellipseStroke(cx, cy, rx, ry), ellipseStroke(cx, cy, rx * 0.7, ry * 0.7)];
}

function resetSmoothButton() {
  undo = null;
  smoothBtn.dataset.mode = "smooth";
  smoothBtn.textContent = "Smooth sand";
}

function stopAuto(reason) {
  if (!auto.on && auto.phase === "idle") return;
  auto.on = false;
  auto.phase = "idle";
  if (anim && anim.mode === "auto-smooth") cancelAnim();
  watchBtn.textContent = "Watch";
  watchBtn.setAttribute("aria-pressed", "false");
  if (!pen.down) {
    rake.target = 0;
    sound.setRaking(0);
  }
  if (reason !== "hand") resetSmoothButton();
}

function beginAutoStroke() {
  const pts = auto.strokes[auto.stroke];
  auto.i = 0;
  auto.u = 0;
  auto.phase = "rake";
  auto.primed = false;
  const a = pts[0];
  const b = pts[Math.min(1, pts.length - 1)];
  pen.angle = Math.atan2(b.y - a.y, b.x - a.x);
  rake.angle = pen.angle;
  rake.x = a.x;
  rake.y = a.y;
  auto.x = a.x;
  auto.y = a.y;
  rake.target = 0.92;
}

function beginAutoSmooth() {
  auto.phase = "smooth";
  rake.target = 0;
  sound.setRaking(0);
  anim = {
    from: new Float32Array(groove),
    to: null,
    dur: reduceMotion ? 1.15 : 4.8,
    t: 0,
    mode: "auto-smooth",
  };
}

function startWatch() {
  if (pen.down) return;
  cancelAnim();
  resetSmoothButton();
  auto.on = true;
  auto.strokes = buildWatchStrokes();
  auto.stroke = 0;
  beginAutoStroke();
  watchBtn.textContent = "Stop";
  watchBtn.setAttribute("aria-pressed", "true");
  hint.classList.add("hide");
  status.textContent = "Watching the garden. It rakes slowly, smooths the sand, then starts again. Touch the sand to stop.";
  requestDraw();
}

function stepAuto(dt) {
  if (!auto.on) return;
  if (auto.phase === "lift" || auto.phase === "rest") {
    auto.wait -= dt;
    if (auto.wait > 0) return;
    if (auto.phase === "rest") {
      auto.strokes = buildWatchStrokes();
      auto.stroke = 0;
    }
    beginAutoStroke();
    return;
  }
  if (auto.phase !== "rake") return;

  const pts = auto.strokes[auto.stroke];
  const speed = (reduceMotion ? 120 : 64) * metrics.scale;
  let budget = speed * dt;
  while (budget > 0 && auto.i < pts.length - 1) {
    const a = pts[auto.i];
    const b = pts[auto.i + 1];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 0.0001;
    const remain = len - auto.u;
    const step = Math.min(remain, budget);
    const t1 = (auto.u + step) / len;
    const x1 = a.x + dx * t1;
    const y1 = a.y + dy * t1;
    carveSegment(auto.x, auto.y, x1, y1, !auto.primed, false);
    auto.primed = true;
    auto.x = x1;
    auto.y = y1;
    auto.u += step;
    budget -= step;
    rake.x = x1;
    rake.y = y1;
    pen.angle = Math.atan2(dy, dx);
    rake.angle = pen.angle;
    if (auto.u >= len - 0.001) {
      auto.i += 1;
      auto.u = 0;
    }
  }
  sound.setRaking(0.42);
  if (auto.i >= pts.length - 1) {
    auto.stroke += 1;
    if (auto.stroke >= auto.strokes.length) beginAutoSmooth();
    else {
      auto.phase = "lift";
      auto.wait = reduceMotion ? 0.3 : 0.9;
      rake.target = 0;
      sound.setRaking(0);
    }
  }
}

sand.addEventListener("pointerdown", (e) => {
  if (e.button !== 0 || pen.id !== null) return;
  e.preventDefault();
  try { sand.setPointerCapture(e.pointerId); } catch (err) { /* synthetic or already released */ }
  sound.resume();
  const p = pointerPos(e);
  beginUserStroke();
  pen.id = e.pointerId;
  pen.down = true;
  pen.touch = e.pointerType === "touch" || e.pointerType === "pen";
  pen.x = p.x;
  pen.y = p.y;
  pen.lastT = performance.now();
  resetTrail(p.x, p.y, pen.touch);
  rake.x = p.x;
  rake.y = p.y;
  rake.target = 0.95;
  requestDraw();
}, { passive: false });

sand.addEventListener("pointermove", (e) => {
  if (pen.down) e.preventDefault();
  if (pen.id !== null && e.pointerId !== pen.id) return;
  const coalesced = e.pointerType === "mouse" && e.getCoalescedEvents ? e.getCoalescedEvents() : null;
  if (!pen.down) {
    if (e.pointerType !== "mouse" || auto.on) return;
    const p = pointerPos(e);
    const dx = p.x - rake.x;
    const dy = p.y - rake.y;
    if (dx * dx + dy * dy > 4) {
      pen.angle = Math.atan2(dy, dx);
      rake.angle = pen.angle;
    }
    rake.x = p.x;
    rake.y = p.y;
    rake.target = 0.55;
    requestDraw();
    return;
  }
  if (coalesced) {
    for (let i = 0; i < coalesced.length; i++) ingest(pointerPos(coalesced[i]).x, pointerPos(coalesced[i]).y);
  } else {
    const p = pointerPos(e);
    ingest(p.x, p.y);
  }
  requestDraw();
}, { passive: false });

function endPen(e) {
  if (pen.id === null || (e && e.pointerId !== pen.id)) return;
  if (pen.down) finishStroke();
  pen.id = null;
  pen.down = false;
  pen.lastT = 0;
  rake.target = 0;
  sound.setRaking(0);
  requestDraw();
}

sand.addEventListener("pointerup", endPen);
sand.addEventListener("pointercancel", endPen);
sand.addEventListener("lostpointercapture", endPen);
sand.addEventListener("pointerleave", () => {
  if (!pen.down) {
    rake.target = 0;
    requestDraw();
  }
});
sand.addEventListener("contextmenu", (e) => e.preventDefault());

function setSoundLabel(on) {
  soundBtn.textContent = on ? "Mute" : sound.ready ? "Unmute" : "Play sounds";
  soundBtn.setAttribute("aria-pressed", on ? "true" : "false");
}

soundBtn.addEventListener("click", () => {
  if (!sound.ready) {
    const ok = sound.start();
    if (!ok) {
      status.textContent = "Sounds aren't available in this browser.";
      return;
    }
    setSoundLabel(true);
    status.textContent = "Sounds on.";
    return;
  }
  const on = sound.toggle();
  setSoundLabel(on);
  status.textContent = on ? "Sounds on." : "Sounds off.";
});

watchBtn.addEventListener("click", () => {
  if (auto.on) {
    stopAuto("button");
    status.textContent = "Stopped.";
    requestDraw();
    return;
  }
  startWatch();
});

smoothBtn.addEventListener("click", () => {
  sound.resume();
  if (auto.on) stopAuto("button");
  if (smoothBtn.dataset.mode === "restore" && undo) {
    cancelAnim();
    anim = {
      from: new Float32Array(groove),
      to: undo,
      dur: reduceMotion ? 0.18 : 0.7,
      t: 0,
      mode: "restore",
    };
    smoothBtn.dataset.mode = "smooth";
    smoothBtn.textContent = "Smooth sand";
    requestDraw();
    return;
  }
  let peak = 0;
  for (let i = 0; i < groove.length; i += 17) {
    const a = groove[i] < 0 ? -groove[i] : groove[i];
    if (a > peak) peak = a;
  }
  if (peak < 0.01) return;
  undo = new Float32Array(groove);
  cancelAnim();
  anim = {
    from: undo,
    to: null,
    dur: reduceMotion ? 0.2 : 1.15,
    t: 0,
    mode: "smooth",
  };
  smoothBtn.dataset.mode = "restore";
  smoothBtn.textContent = "Restore";
  requestDraw();
});

document.addEventListener("visibilitychange", () => {
  if (document.hidden) sound.suspend();
  else sound.resume();
});

let resizeTimer = 0;
function onResize() {
  window.clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => {
    rebuild(true);
    requestDraw();
  }, 120);
}
window.addEventListener("resize", onResize);
if (window.visualViewport) window.visualViewport.addEventListener("resize", onResize);

function boot() {
  const rect = sand.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) {
    requestAnimationFrame(boot);
    return;
  }
  try {
    initGL();
    rebuild(false);
    requestDraw();
  } catch (err) {
    octx.fillStyle = "#d4cbbd";
    octx.fillRect(0, 0, overlay.width, overlay.height);
    status.textContent = "This garden needs WebGL, which this browser didn't provide.";
  }
}

boot();
