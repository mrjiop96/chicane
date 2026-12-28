// Son du moteur calculé en direct (AudioWorklet) : petit 4 cylindres rond et grave.
// Paramètres : rpm (tr/min), load (0 = pied levé, 1 = à fond), size (1 = citadine, > 1 = plus aigu).
const CODE = `
class Moteur extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [{ name: 'rpm', defaultValue: 900, minValue: 300, maxValue: 9000, automationRate: 'k-rate' },
            { name: 'load', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
            { name: 'size', defaultValue: 1, minValue: 0.5, maxValue: 2, automationRate: 'k-rate' }];
  }
  constructor() {
    super();
    this.ph = 0; this.rpm = 900; this.load = 0; this.lp1 = 0; this.lp2 = 0; this.hp = 0; this.hx = 0; this.nz = 0;
    this.amp = [1, 0.86, 0.95, 0.80]; this.jit = 1; this.cyl = -1;
    this.res = [[110, 2, 0.5], [230, 3, 0.95], [460, 3.5, 1.0], [950, 3, 0.7], [1900, 2.5, 0.28]].map(([f, q, g]) => {
      const w = 2 * Math.PI * f / sampleRate, a = Math.sin(w) / (2 * q), n = 1 + a;
      return { b: a / n, a1: -2 * Math.cos(w) / n, a2: (1 - a) / n, g, x1: 0, x2: 0, y1: 0, y2: 0 };
    });
  }
  process(_, outs, P) {
    const o = outs[0][0]; if (!o) return true;
    for (let i = 0; i < o.length; i++) {
      this.rpm += (P.rpm[0] - this.rpm) * 0.0006; this.load += (P.load[0] - this.load) * 0.0006;
      this.ph += this.rpm * P.size[0] / 120 / sampleRate; if (this.ph >= 1) this.ph -= 1;
      const c = this.ph * 4, k = c | 0, p = c - k;
      if (k !== this.cyl) { this.cyl = k; this.jit = 1 + (Math.random() - 0.5) * 0.10; }
      // explosion : poussée puis aspiration, départ et fin à zéro (aucun clic)
      const e = Math.sin(2 * Math.PI * p) * Math.exp(-6 * p) * 1.7 * this.amp[k] * this.jit;
      this.nz += (Math.random() * 2 - 1 - this.nz) * 0.18;
      const s = e * (0.75 + 0.45 * this.load) + this.nz * Math.sin(Math.PI * p) * (0.05 + 0.10 * this.load);
      let y = s * 0.3;
      for (const r of this.res) {
        const v = r.b * (s - r.x2) - r.a1 * r.y1 - r.a2 * r.y2;
        r.x2 = r.x1; r.x1 = s; r.y2 = r.y1; r.y1 = v; y += v * r.g;
      }
      y = Math.tanh(y * (0.95 + 0.6 * this.load));
      const cut = Math.min(0.5, (800 + 1900 * this.load + this.rpm * 0.30) * 6.283 / sampleRate);
      this.lp1 += (y - this.lp1) * cut; this.lp2 += (this.lp1 - this.lp2) * cut;
      this.hp = 0.985 * (this.hp + this.lp2 - this.hx); this.hx = this.lp2;
      o[i] = this.hp * 0.8;
    }
    return true;
  }
}
registerProcessor('moteur', Moteur);`;

export async function creerMoteur(ctx) {
  const url = URL.createObjectURL(new Blob([CODE], { type: 'text/javascript' }));
  try { await ctx.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
  return new AudioWorkletNode(ctx, 'moteur', { numberOfInputs: 0, outputChannelCount: [1] });
}

// Régime selon la vitesse (0..1) : 5 rapports, l'aiguille retombe à chaque passage.
const RAPPORTS = [0, 0.20, 0.38, 0.57, 0.78, 1.01];
export function regime(sf, rapport) {
  let g = rapport;
  if (g < 4 && sf > RAPPORTS[g + 1]) g++;
  else if (g > 0 && sf < RAPPORTS[g] - 0.05) g--;          // marge : pas d'hésitation entre deux rapports
  const a = RAPPORTS[g], t = Math.max(0, Math.min(1.1, (sf - a) / (RAPPORTS[g + 1] - a)));
  return { g, rpm: g === 0 ? 950 + 3450 * t : 2700 + g * 130 + (1750 + g * 60) * t };
}

// Boucle de bruit doux (vent, gravier) sans raccord audible.
export function bruit(ctx, sec = 3) {
  const n = ctx.sampleRate * sec | 0, x = ctx.sampleRate * 0.3 | 0, b = ctx.createBuffer(1, n, ctx.sampleRate), d = b.getChannelData(0);
  const t = new Float32Array(n + x); for (let i = 0; i < n + x; i++) t[i] = Math.random() * 2 - 1;
  for (let i = 0; i < n; i++) d[i] = i < x ? t[i] * Math.sqrt(i / x) + t[n + i] * Math.sqrt(1 - i / x) : t[i];
  return b;
}
