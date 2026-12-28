// Son du moteur calculé en direct : une somme de notes douces (les « ordres » d'un vrai moteur), sans rien d'aigu ni de métallique.
// Chaque voiture a son moteur (MOTEURS) ; creerConduite traduit la façon de rouler en régime et en effort.
const CODE = `
class Moteur extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    const p = (name, defaultValue, minValue, maxValue) => ({ name, defaultValue, minValue, maxValue, automationRate: 'k-rate' });
    return [p('rpm', 800, 200, 16000), p('load', 0, 0, 1), p('coupe', 0, 0, 1)];
  }
  constructor() {
    super(); this.rpm = 800; this.load = 0; this.m = null; this.nz = 0; this.nz2 = 0; this.ph = 0; this.lp = 0; this.gros = 0; this.grosC = 0; this.t = 0; this.h1 = 0; this.h2 = 0;
    this.port.onmessage = e => { const m = e.data; this.m = m; this.o = m.ordres.map(([k, a], i) => ({ k, a, p: (i * 0.381) % 1, v: 1, c: 1 })); };
  }
  process(_, outs, P) {
    const L = outs[0][0], m = this.m; if (!L || !m) return true;
    // Chaque note respire un peu, indépendamment des autres : c'est ce qui évite le son « machine ».
    if ((this.t -= L.length) < 0) { this.t = sampleRate * 0.07; for (const o of this.o) o.c = 1 + (Math.random() - 0.5) * m.vie; this.grosC = (Math.random() - 0.5) * 0.010; }
    const charge = P.load[0] * (1 - 0.75 * P.coupe[0]);
    for (let i = 0; i < L.length; i++) {
      this.rpm += (P.rpm[0] - this.rpm) * 0.0007; this.load += (charge - this.load) * 0.0009; this.gros += (this.grosC - this.gros) * 0.0002;
      const f0 = this.rpm / 60 * (1 + this.gros), fc = m.doux + (m.ouvert - m.doux) * this.load; let y = 0;
      for (const o of this.o) {
        const f = f0 * o.k; o.p += f / sampleRate; if (o.p >= 1) o.p -= 1; o.v += (o.c - o.v) * 0.0004;
        const x = f / fc; y += Math.sin(6.2831853 * o.p) * o.a * o.v / (1 + x * x);          // plus c'est aigu, plus c'est effacé
      }
      this.ph += f0 * m.allumage / sampleRate; if (this.ph >= 1) this.ph -= 1;
      this.nz += (Math.random() * 2 - 1 - this.nz) * 0.045; this.nz2 += (this.nz - this.nz2) * 0.045;      // souffle d'admission, très sourd
      y += this.nz2 * m.souffle * (0.25 + this.load) * (0.6 + 0.4 * Math.cos(6.2831853 * this.ph));
      y *= 0.42 + 0.58 * this.load; this.lp += (y - this.lp) * 0.22;
      if (m.sansGrave) { const a = 6.2831853 * m.sansGrave / sampleRate; this.h1 += (this.lp - this.h1) * a; const z = this.lp - this.h1; this.h2 += (z - this.h2) * a; L[i] = Math.tanh((z - this.h2) * 0.9); continue; }
      L[i] = Math.tanh(this.lp * 0.9);
    }
    return true;
  }
}
registerProcessor('moteur', Moteur);`;

// ordres : [multiple du vilebrequin, force]. Les demis donnent le « glouglou », les entiers la note claire.
// doux / ouvert : jusqu'où montent les notes (Hz), pied levé et à fond ; vie : irrégularité ;
// calme : voiture ordinaire, qui ronronne sans monter dans les tours ; sansGrave : enlève tout ce qui est sous cette fréquence (Hz).
export const MOTEURS = {
  classique: { nom: 'Citadine', quoi: 'petite voiture tranquille', ralenti: 1500, maxi: 3300, allumage: 2, ordres: [[2, 0.40], [4, 0.75], [6, 0.10]], doux: 210, ouvert: 290, souffle: 0.9, vie: 0.12, calme: 1, sansGrave: 50, vol: 1.1 },
  taxi:      { nom: 'Taxi', quoi: 'ronron de ville', ralenti: 1350, maxi: 2850, allumage: 2, ordres: [[1, 0.06], [2, 0.50], [4, 0.70], [6, 0.08]], doux: 200, ouvert: 260, souffle: 0.9, vie: 0.12, calme: 1, sansGrave: 50, vol: 1.15 },
  sport:     { nom: 'Sport', quoi: '4 cylindres qui monte', ralenti: 800, maxi: 5600, allumage: 2, ordres: [[1, 0.16], [2, 0.75], [3, 0.10], [4, 0.40], [6, 0.24], [8, 0.12]], doux: 238, ouvert: 812, souffle: 1.6, vie: 0.35, vol: 0.9 },
  suv:       { nom: '4×4', quoi: 'gros V8 grave', ralenti: 620, maxi: 4300, allumage: 4, ordres: [[0.5, 0.26], [1, 0.20], [1.5, 0.34], [2.5, 0.26], [4, 0.72], [5.5, 0.16], [8, 0.24]], doux: 170, ouvert: 430, souffle: 1.8, vie: 0.6, vol: 1.05 },
  police:    { nom: 'Police', quoi: 'V8 nerveux', ralenti: 720, maxi: 5600, allumage: 4, ordres: [[0.5, 0.16], [1.5, 0.26], [2.5, 0.18], [4, 0.78], [6, 0.16], [8, 0.28]], doux: 200, ouvert: 560, souffle: 1.6, vie: 0.4, vol: 1 },
  pompier:   { nom: 'Pompier', quoi: 'gros camion feutré', ralenti: 560, maxi: 2700, allumage: 3, ordres: [[0.5, 0.14], [1, 0.16], [1.5, 0.30], [3, 0.85], [6, 0.50], [9, 0.28]], doux: 136, ouvert: 230, souffle: 2.4, vie: 0.5, vol: 1.25 },
  kart:      { nom: 'Kart', quoi: 'petit moteur aigu', ralenti: 3600, maxi: 14500, allumage: 1, ordres: [[1, 0.30], [2, 0.75], [3, 0.55], [4, 0.36], [5, 0.20], [6, 0.12]], doux: 420, ouvert: 950, souffle: 0.6, vie: 0.25, sansGrave: 260, vol: 0.62 },
};
// ton : 0.8 plus grave et étouffé, 1 normal, 1.2 plus sportif.
export function reglerMoteur(noeud, cle, ton = 1) {
  const m = MOTEURS[cle] || MOTEURS.classique; noeud.port.postMessage({ ...m, doux: m.doux * ton, ouvert: m.ouvert * ton * ton });
  return m;
}
export async function creerMoteur(ctx) {
  const url = URL.createObjectURL(new Blob([CODE], { type: 'text/javascript' }));
  try { await ctx.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
  return new AudioWorkletNode(ctx, 'moteur', { numberOfInputs: 0, outputChannelCount: [1] });
}

// Façon de rouler → moteur. sf = vitesse / vitesse max (dépasse 1 sous turbo) ; rend le régime (0 à 1) et l'effort.
// Conduite nerveuse (gaz à fond, freinages, dérapages) : rapports tirés longtemps. Conduite calme : passages tôt, moteur feutré.
const RAPPORTS = [0, 0.16, 0.32, 0.50, 0.70, 1.42];
export function creerConduite() {
  let g = 0, coupe = 0, rappel = 0, tension = 0, charge = 0, nerf = 0.4, attente = 0, reg = 0;
  return function (dt, { sf, gaz, frein = false, pente = 0, volant = 0, glisse = 0, boost = 0, air = false, calme = 0 }) {
    if (calme) { glisse *= 0.4; boost *= 0.4; }
    volant = Math.abs(volant); const vers = (v, c, s) => v + (c - v) * (1 - Math.exp(-dt / s));
    nerf = vers(nerf, Math.min(1, (gaz ? 0.62 : 0) + (frein ? 0.8 : 0) + glisse * 0.8 + boost * 0.4), 4);
    attente -= dt; const haut = k => RAPPORTS[k] * (0.86 + 0.20 * nerf);
    if (attente < 0) {
      if (g < 4 && sf > haut(g + 1) && !glisse) { g++; coupe = 0.14; attente = 0.35; }
      else if (g > 0 && sf < haut(g) - (frein ? 0.03 : 0.07)) { g--; attente = 0.22; if (frein || gaz) rappel = calme ? 0 : 1; }          // petit coup de gaz en rétrogradant
    }
    coupe = Math.max(0, coupe - dt); rappel = vers(rappel, 0, 0.12);
    const effort = gaz && !air ? 1 - Math.min(1, volant * 0.7 + glisse) : 0;
    tension = vers(tension, sf > 0.75 && !calme ? effort : 0, effort > tension ? 3.5 : 0.4);
    const voulu = gaz ? 0.58 + 0.22 * nerf + 0.20 * Math.min(1, Math.max(0, pente * 5) + boost) - volant * 0.18 : frein ? 0.10 : 0.04;
    charge = vers(charge, Math.max(voulu, rappel * 0.5), gaz ? 0.12 : 0.18);
    const a = RAPPORTS[g], b = RAPPORTS[g + 1], t = Math.max(0, Math.min(1.1, (sf - a) / (b - a)));
    let r = g === 0 ? 0.04 + 0.66 * t : 0.38 + 0.03 * g + 0.34 * t;
    r += tension * 0.16 - volant * (g ? 0.06 : 0) - pente * 0.25 + glisse * 0.13 + boost * 0.10 + rappel * 0.10 + (air && gaz ? 0.14 : 0) + (gaz && sf < 0.02 ? 0.20 : 0) - (gaz ? 0 : 0.03);
    // Voiture calme : le régime suit surtout la vitesse, en douceur, et les passages de rapport se sentent à peine.
    if (calme) r = 0.10 + 0.62 * Math.min(1.1, sf) + 0.22 * (r - 0.45);
    reg = vers(reg, Math.max(0, Math.min(1, r)), calme ? 0.30 : 0.001);
    return { g, regime: reg, load: Math.max(0, Math.min(1, calme ? 0.35 + 0.45 * charge : charge)), coupe: coupe > 0 && !calme ? 1 : 0, tension, nerf };
  };
}

// Boucle de bruit doux (vent, gravier) sans raccord audible.
export function bruit(ctx, sec = 3) {
  const n = ctx.sampleRate * sec | 0, x = ctx.sampleRate * 0.3 | 0, b = ctx.createBuffer(1, n, ctx.sampleRate), d = b.getChannelData(0);
  const t = new Float32Array(n + x); for (let i = 0; i < n + x; i++) t[i] = Math.random() * 2 - 1;
  for (let i = 0; i < n; i++) d[i] = i < x ? t[i] * Math.sqrt(i / x) + t[n + i] * Math.sqrt(1 - i / x) : t[i];
  return b;
}
