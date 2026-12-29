// Ligne de course des adversaires : large, corde, large, comme un vrai pilote, et la vitesse tenable en chaque point,
// freinage compris. Module pur (ni DOM ni Three.js). Les points sont régulièrement espacés, dans le sens de la marche.

// pts : [{ x, z, heading }] ; boucle : circuit fermé ; demi : écart maximal au milieu de la route (m) → écart en chaque point
export function ligneDeCourse(pts, boucle, demi) {
  const n = pts.length, off = new Float32Array(n), px = pts.map(p => Math.cos(p.heading)), pz = pts.map(p => -Math.sin(p.heading));
  const i_ = i => boucle ? ((i % n) + n) % n : Math.max(0, Math.min(n - 1, i)), X = i => pts[i].x + px[i] * off[i], Z = i => pts[i].z + pz[i] * off[i];
  for (const pas of [10, 6, 3, 2, 1]) for (let tour = 0; tour < 50; tour++) for (let i = 0; i < n; i++) {
    // Le point qui rend la courbe la plus régulière entre ses voisins, ramené sur la largeur de la route.
    const a = i_(i - 2 * pas), b = i_(i - pas), c = i_(i + pas), d = i_(i + 2 * pas);
    const x = (4 * (X(b) + X(c)) - X(a) - X(d)) / 6, z = (4 * (Z(b) + Z(c)) - Z(a) - Z(d)) / 6;
    const but = (x - pts[i].x) * px[i] + (z - pts[i].z) * pz[i];
    off[i] = Math.max(-demi, Math.min(demi, off[i] + 0.6 * (but - off[i])));
  }
  return off;
}

// adh : adhérence en virage ; frein : freinage (m/s²) ; ds : écart entre deux points → { v : vitesse maximale en chaque point, c : courbure (1/m, signée) }
export function vitessesDeCourse(pts, off, boucle, ds, adh, frein, vmax = 60) {
  const n = pts.length, v = new Float32Array(n), c = new Float32Array(n), i_ = i => boucle ? ((i % n) + n) % n : Math.max(0, Math.min(n - 1, i)), k = Math.max(1, Math.round(4 / ds));
  const P = i => { const p = pts[i_(i)], o = off[i_(i)]; return [p.x + Math.cos(p.heading) * o, p.z - Math.sin(p.heading) * o]; };
  for (let i = 0; i < n; i++) {
    const [ax, az] = P(i - k), [bx, bz] = P(i), [cx, cz] = P(i + k), t = Math.atan2(cx - bx, cz - bz) - Math.atan2(bx - ax, bz - az);
    c[i] = Math.atan2(Math.sin(t), Math.cos(t)) / Math.max(1, (Math.hypot(bx - ax, bz - az) + Math.hypot(cx - bx, cz - bz)) / 2);
    v[i] = Math.min(vmax, Math.sqrt(adh / Math.max(1e-4, Math.abs(c[i]))));
  }
  for (let j = (boucle ? 2 : 1) * n - 1; j >= 0; j--) { const i = i_(j), s = boucle || j < n - 1 ? v[i_(j + 1)] : v[i]; v[i] = Math.min(v[i], Math.sqrt(s * s + 2 * frein * ds)); }
  return { v, c };
}
