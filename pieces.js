// Circuits en blocs, façon Trackmania : une liste de pièces posées bout à bout
// → une suite de points { x, z, h } que le moteur de route transforme en piste.
// Module pur (ni DOM ni Three.js) : partagé par l'éditeur, la campagne et les tests.

export const R_SERRE = 20, R_LARGE = 38;
const STEP = 5.5;                       // écart visé entre deux points (m)

// len : longueur droite · turn : angle (+ = gauche) · r : rayon · dh : dénivelé
export const PIECES = {
  S:    { name: 'Droite',        icon: 'straight', len: 22 },
  L:    { name: 'Longue droite', icon: 'long',     len: 44 },
  T:    { name: 'Turbo',         icon: 'turbo',    len: 22, pad: true },
  g:    { name: 'Léger gauche',  icon: 'left45',   turn:  Math.PI / 4, r: R_LARGE },
  d:    { name: 'Léger droite',  icon: 'right45',  turn: -Math.PI / 4, r: R_LARGE },
  G:    { name: 'Virage gauche', icon: 'left90',   turn:  Math.PI / 2, r: R_SERRE },
  D:    { name: 'Virage droite', icon: 'right90',  turn: -Math.PI / 2, r: R_SERRE },
  GG:   { name: 'Grande courbe gauche', icon: 'leftWide',  turn:  Math.PI / 2, r: R_LARGE },
  DD:   { name: 'Grande courbe droite', icon: 'rightWide', turn: -Math.PI / 2, r: R_LARGE },
  U:    { name: 'Épingle gauche', icon: 'uLeft',   turn:  Math.PI, r: R_SERRE },
  V:    { name: 'Épingle droite', icon: 'uRight',  turn: -Math.PI, r: R_SERRE },
  M:    { name: 'Montée',        icon: 'up',       len: 33, dh: 4.5 },
  B:    { name: 'Descente',      icon: 'down',     len: 33, dh: -4.5 },
  J:    { name: 'Tremplin',      icon: 'jump',     len: 44, jump: true },
  O:    { name: 'Bosses',        icon: 'bumps',    len: 44, bumps: true },
};

const smooth = t => t * t * (3 - 2 * t);

// cur = { x, z, a, h } ; avance de ds en tournant de da.
// Cap a : 0 = +z, positif = vers la gauche (même convention que la voiture).
function advance(cur, ds, da) {
  const mid = cur.a + da / 2;
  const chord = Math.abs(da) > 1e-6 ? 2 * (ds / da) * Math.sin(da / 2) : ds;
  cur.x += Math.sin(mid) * chord;
  cur.z += Math.cos(mid) * chord;
  cur.a += da;
}

function addPiece(def, cur, pts, pads) {
  const len = def.len || Math.abs(def.turn) * def.r;
  const n = Math.max(2, Math.round(len / STEP));
  const h0 = cur.h;
  for (let i = 1; i <= n; i++) {
    const t = i / n;
    advance(cur, len / n, (def.turn || 0) / n);
    let h = h0 + (def.dh || 0) * smooth(t);
    if (def.jump)  h += t <= 0.5 ? 2.3 * Math.pow(t / 0.5, 1.5) : 0;     // rampe puis vide
    if (def.bumps) h += 1.15 * Math.pow(Math.sin(t * Math.PI * 2), 2);
    pts.push({ x: cur.x, z: cur.z, h });
    if (def.pad && i === Math.floor(n / 2)) pads.push({ x: cur.x, z: cur.z, a: cur.a, h });
  }
  cur.h = h0 + (def.dh || 0);
}

// Plus court chemin arc + droite + arc entre deux poses (raccord automatique).
export function connect(from, to, r = R_SERRE) {
  const TAU = Math.PI * 2, mod = a => ((a % TAU) + TAU) % TAU;
  const center = (p, s) => ({ x: p.x + s * r * Math.cos(p.a), z: p.z - s * r * Math.sin(p.a) });
  let best = null;
  for (const s1 of [1, -1]) for (const s2 of [1, -1]) {
    const c1 = center(from, s1), c2 = center(to, s2);
    const dx = c2.x - c1.x, dz = c2.z - c1.z, D = Math.hypot(dx, dz);
    let dirA, L;
    if (s1 === s2) {
      if (D < 1e-6) { dirA = from.a; L = 0; } else { dirA = Math.atan2(dx, dz); L = D; }
    } else {
      if (D < 2 * r) continue;
      L = Math.sqrt(D * D - 4 * r * r);
      dirA = Math.atan2(dx, dz) + s1 * Math.asin((2 * r) / D);
    }
    let t1 = mod(s1 * (dirA - from.a)), t2 = mod(s2 * (to.a - dirA));
    if (TAU - t1 < 1e-3) t1 = 0;
    if (TAU - t2 < 1e-3) t2 = 0;
    const total = r * (t1 + t2) + L;
    if (!best || total < best.total) best = { total, parts: [[r * t1, s1 * t1], [L, 0], [r * t2, s2 * t2]] };
  }
  return best;
}

export function parsePieces(p) {
  const list = Array.isArray(p) ? p : String(p || '').trim().split(/\s+/);
  return list.filter(k => Object.prototype.hasOwnProperty.call(PIECES, k));
}

// Construit le tracé. origin = pose de départ. close = raccorde la fin au départ.
export function buildTrack(pieces, origin = { x: 0, z: 0, a: 0, h: 1.2 }, close = true) {
  const cur = { ...origin };
  const pts = [{ x: cur.x, z: cur.z, h: cur.h }], pads = [];
  for (const k of parsePieces(pieces)) addPiece(PIECES[k], cur, pts, pads);
  const end = { ...cur };
  let closed = false, joinLen = 0;
  if (close && pts.length > 6) {
    const gap = Math.hypot(cur.x - origin.x, cur.z - origin.z);
    const da = Math.atan2(Math.sin(cur.a - origin.a), Math.cos(cur.a - origin.a));
    if (gap > 1.5 || Math.abs(da) > 0.05) {
      const link = connect(cur, origin);
      joinLen = link.total;
      const h0 = cur.h;
      let done = 0;
      for (const [len, turn] of link.parts) {
        if (len < 0.5) continue;
        const n = Math.max(1, Math.round(len / STEP));
        for (let i = 0; i < n; i++) {
          advance(cur, len / n, turn / n);
          done += len / n;
          pts.push({ x: cur.x, z: cur.z, h: h0 + (origin.h - h0) * smooth(Math.min(1, done / link.total)) });
        }
      }
    }
    // Le dernier point retombe sur le départ : la boucle le referme toute seule.
    while (pts.length > 4 && Math.hypot(pts[pts.length - 1].x - pts[0].x, pts[pts.length - 1].z - pts[0].z) < STEP * 0.6) pts.pop();
    closed = true;
  }
  return { pts, pads, closed, end, joinLen };
}

export function trackBounds(pts) {
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const p of pts) { x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); z0 = Math.min(z0, p.z); z1 = Math.max(z1, p.z); }
  return { x0, x1, z0, z1, cx: (x0 + x1) / 2, cz: (z0 + z1) / 2, w: x1 - x0, d: z1 - z0 };
}

export function trackLength(pts, closed = true) {
  let L = 0;
  for (let i = 1; i < pts.length; i++) L += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
  if (closed) L += Math.hypot(pts[0].x - pts[pts.length - 1].x, pts[0].z - pts[pts.length - 1].z);
  return L;
}

// Défauts d'un tracé : pentes trop fortes, routes qui se touchent au même niveau.
export function checkTrack(pts, width = 11) {
  const out = [];
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const a = pts[i];
    for (let j = i + 6; j < n; j++) {
      if (n - (j - i) < 6) continue;
      const b = pts[j], d = Math.hypot(a.x - b.x, a.z - b.z), dh = Math.abs(a.h - b.h);
      if (d < width + 2 && dh < 4) out.push({ type: 'contact', i, j, d: +d.toFixed(1), dh: +dh.toFixed(1) });
    }
  }
  return out;
}

// Dessin du tracé en SVG (vignettes de la campagne, aperçu de l'éditeur).
export function trackSVG(pts, { stroke = '#fff', w = 220, h = 130, pad = 14, line = 7 } = {}) {
  const b = trackBounds(pts);
  const k = Math.min((w - pad * 2) / Math.max(1, b.w), (h - pad * 2) / Math.max(1, b.d));
  const X = p => (w / 2 + (p.x - b.cx) * k).toFixed(1), Y = p => (h / 2 + (p.z - b.cz) * k).toFixed(1);
  const d = pts.map((p, i) => (i ? 'L' : 'M') + X(p) + ' ' + Y(p)).join('') + 'Z';
  return `<svg viewBox="0 0 ${w} ${h}" aria-hidden="true"><path d="${d}" fill="none" stroke="rgba(0,0,0,.35)" stroke-width="${line + 4}" stroke-linejoin="round"/>`
    + `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="${line}" stroke-linejoin="round"/>`
    + `<circle cx="${X(pts[0])}" cy="${Y(pts[0])}" r="${line * 0.75}" fill="#ffd23a" stroke="#14181f" stroke-width="2"/></svg>`;
}
