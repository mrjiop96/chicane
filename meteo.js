// Météo des courses (les deux styles) : pluie, orage, neige, brouillard, tempête de sable.
// La conduite change aussi (seul ou contre les bots) ; jamais mieux que par temps sec, donc les médailles restent honnêtes.
// cote : tenue en virage ; gaz, frein, vmax ; mou : lenteur de réponse du volant ; glisse : l'arrière qui part ; rafale : vent de côté (m/s)
export const ROUTE_SECHE = { cote: 1, gaz: 1, frein: 1, vmax: 1, mou: 1, glisse: 0, rafale: 0 };
import * as THREE from 'three';

// soleil / ciel : force de la lumière ; gris, couvert : ciel ; brume [début, fin] en proportion ; teinte de brume
// temps : de combien les tours s'allongent (mesuré, docs/outils/essai-route.mjs) ; allonge aussi les temps des médailles
// chute : ce qui tombe (n grains, vitesse, longueur, largeur, vent) ; mouille / blanc : état du sol
export const METEO = {
  sec:        { nom: 'Beau temps', emoji: '☀️' },
  pluie:      { nom: 'Pluie', emoji: '🌧️', temps: 1.105, route: { cote: 0.80, gaz: 0.95, frein: 0.80, vmax: 0.98, mou: 0.95, glisse: 0.15, rafale: 0 },
                soleil: 0.16, ciel: 1.0, gris: 0.85, couvert: 0.26, brume: [0.35, 0.62], teinte: 0x7f8b96, mouille: 1, gouttes: 0.6, vent: 0.35, son: 'pluie',
                chute: { n: 7000, v: 17, long: 0.020, larg: 0.007, vent: 2, col: 0xb9c8d6, a: 0.34, boite: 26 } },
  orage:      { nom: 'Orage', emoji: '⛈️', temps: 1.145, route: { cote: 0.75, gaz: 0.92, frein: 0.75, vmax: 0.96, mou: 0.93, glisse: 0.19, rafale: 0.6 },
                soleil: 0.06, ciel: 0.52, gris: 0.9, couvert: 0.34, brume: [0.2, 0.48], teinte: 0x48525e, mouille: 1, gouttes: 1, vent: 0.8, son: 'pluie', eclairs: true,
                chute: { n: 11000, v: 20, long: 0.024, larg: 0.008, vent: 7, col: 0xa9bccd, a: 0.36, boite: 26 } },
  neige:      { nom: 'Neige', emoji: '🌨️', temps: 1.19, route: { cote: 0.70, gaz: 0.85, frein: 0.66, vmax: 0.94, mou: 0.90, glisse: 0.23, rafale: 0 },
                soleil: 0.32, ciel: 1.25, gris: 0.8, couvert: 0.24, brume: [0.22, 0.5], teinte: 0xb4bfcb, blanc: 1, vent: 0.3, son: 'vent',
                chute: { n: 7000, v: 2.4, long: 0.004, larg: 0.05, vent: 1.6, col: 0xffffff, a: 0.9, boite: 26, danse: 1 } },
  brouillard: { nom: 'Brouillard', emoji: '🌫️', temps: 1.045, route: { cote: 0.90, gaz: 0.98, frein: 0.90, vmax: 1, mou: 0.96, glisse: 0.06, rafale: 0 },
                soleil: 0.22, ciel: 0.95, gris: 0.85, couvert: 0.3, brume: [0.015, 0.115], teinte: 0xa7afb5, mouille: 0.35, voile: 1, vent: 0.15, son: 'vent' },
  sable:      { nom: 'Tempête de sable', emoji: '🏜️', temps: 1.13, route: { cote: 0.79, gaz: 0.88, frein: 0.85, vmax: 0.93, mou: 0.94, glisse: 0.16, rafale: 1.1 },
                soleil: 0.42, ciel: 0.85, gris: 0.3, couvert: 0.2, brume: [0.05, 0.27], teinte: 0xb98a55, voile: 1, vent: 1, son: 'vent', poudre: 0.55,
                chute: { n: 8000, v: 0.6, long: 0.012, larg: 0.018, vent: 24, col: 0xe0b67c, a: 0.5, boite: 26, danse: 0.4 } },
};

const MAX = 11000;
export function creerMeteo(scene) {
  // Grains : un seul maillage, tout le mouvement est calculé par la carte graphique autour de la caméra.
  const g = new THREE.InstancedBufferGeometry(), base = new Float32Array(MAX * 4);
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, 0, 0, 1, 0, 0, 1, 1, 0, -1, 1, 0]), 3)); g.setIndex([0, 1, 2, 0, 2, 3]);
  for (let i = 0; i < base.length; i++) base[i] = Math.random();
  g.setAttribute('aG', new THREE.InstancedBufferAttribute(base, 4));
  const u = { uT: { value: new THREE.Vector3() }, uCam: { value: new THREE.Vector3() }, uB: { value: 26 }, uV: { value: new THREE.Vector3() }, uL: { value: 0.02 }, uW: { value: 0.01 },
    uC: { value: new THREE.Color() }, uA: { value: 0 }, uD: { value: 0 }, uTps: { value: 0 } };
  const m = new THREE.ShaderMaterial({ uniforms: u, transparent: true, depthWrite: false, side: THREE.DoubleSide,
    vertexShader: `attribute vec4 aG; uniform vec3 uT, uCam, uV; uniform float uB, uL, uW, uD, uTps; varying vec2 vQ; varying float vF;
      void main() {
        vec3 p = aG.xyz * uB + uT * (0.8 + 0.4 * aG.w);
        p += uD * vec3(sin(uTps * 1.3 + aG.w * 40.0), 0.0, cos(uTps * 1.1 + aG.x * 40.0)) * 0.45;
        p = mod(p - uCam, uB) - uB * 0.5;                                   // boîte qui suit la caméra
        vec3 ax = uV * uL; float l = length(ax); float larg = uW * (0.6 + 0.8 * aG.w); if (l < larg * 2.0) { ax = normalize(ax + vec3(0.0, 1e-4, 0.0)) * larg * 2.0; }
        vec3 co = normalize(cross(ax, p) + 1e-5);
        float d = length(p); larg = max(larg, d * 0.0011);                  // jamais plus fin qu'un pixel
        vF = smoothstep(uB * 0.5, uB * 0.32, d) * smoothstep(0.7, 2.2, d); vQ = position.xy;
        gl_Position = projectionMatrix * viewMatrix * vec4(uCam + p + ax * (position.y - 0.5) + co * position.x * larg, 1.0);
      }`,
    fragmentShader: `uniform vec3 uC; uniform float uA; varying vec2 vQ; varying float vF;
      void main() { float a = (1.0 - vQ.x * vQ.x) * smoothstep(0.0, 0.35, vQ.y) * smoothstep(1.0, 0.65, vQ.y) * vF * uA; if (a < 0.004) discard; gl_FragColor = vec4(uC, a);
        #include <colorspace_fragment>
      }` });
  const grains = new THREE.Mesh(g, m); grains.frustumCulled = false; grains.renderOrder = 20; grains.visible = false; scene.add(grains);

  // Éclair : ruban lumineux tracé au hasard, loin derrière le décor.
  const foudre = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({ color: new THREE.Color(9, 10, 14), fog: false, side: THREE.DoubleSide, transparent: true, depthWrite: false }));
  foudre.frustumCulled = false; foudre.visible = false; scene.add(foudre);
  function tracer(cam) {
    const a = Math.random() * 6.283, D = 300, cx = cam.position.x + Math.cos(a) * D, cz = cam.position.z + Math.sin(a) * D, tx = -Math.sin(a), tz = Math.cos(a), pos = [];
    const branche = (x, y, l, w, n) => { for (let i = 0; i < n && y > 0; i++) {
      const nx = x + (Math.random() - 0.5) * l * 1.3, ny = y - l * (0.6 + Math.random() * 0.6), P = (u, v) => [cx + tx * u, v, cz + tz * u], A = P(x - w, y), B = P(x + w, y), C = P(nx - w * 0.9, ny), E = P(nx + w * 0.9, ny);
      pos.push(...A, ...C, ...B, ...B, ...C, ...E); if (w > 0.35 && Math.random() < 0.28) branche(nx, ny, l * 0.7, w * 0.45, 7); x = nx; y = ny; w *= 0.97; } };
    branche(0, 190, 13, 0.75, 30);
    foudre.geometry.dispose(); foudre.geometry = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  }

  let M = METEO.sec, prochain = 4, age = 9; const v = new THREE.Vector3(), vc = new THREE.Vector3(), av = new THREE.Vector3(), t0 = u.uT.value;
  const S = { flash: 0,
    choisir(cle) {
      M = METEO[cle] || METEO.sec; const c = M.chute; grains.visible = !!c; age = 9; prochain = 2.5; S.flash = 0; foudre.visible = false;
      if (c) { g.instanceCount = c.n; u.uB.value = c.boite; u.uL.value = c.long; u.uW.value = c.larg; u.uC.value.setHex(c.col).multiplyScalar(cle === 'orage' ? 0.55 : 0.8); u.uA.value = c.a; u.uD.value = c.danse || 0; }
      return M;
    },
    cacher(on) { grains.material.visible = !on; },
    // rend la force de l'éclair (0 à 1) ; surFoudre(délai) prévient quand le tonnerre doit sonner
    maj(cam, dt, surFoudre) {
      if (M.chute) {
        const c = M.chute; v.set(c.vent, -c.v, c.vent * 0.35); t0.addScaledVector(v, dt); for (const k of ['x', 'y', 'z']) t0[k] %= 26000;
        if (dt > 0) vc.copy(cam.position).sub(av).divideScalar(dt); if (vc.length() > 80) vc.set(0, 0, 0); av.copy(cam.position);
        u.uV.value.copy(v).sub(vc); u.uCam.value.copy(cam.position); u.uTps.value += dt;
      }
      if (M.eclairs) {
        age += dt; prochain -= dt;
        if (prochain <= 0) { prochain = 5 + Math.random() * 7; age = 0; tracer(cam); surFoudre?.(0.4 + Math.random() * 1.4); }
        // un éclat puis un rappel plus faible, sans clignotement rapide
        S.flash = age < 1 ? Math.exp(-age * 9) + 0.45 * Math.exp(-Math.pow((age - 0.34) * 9, 2)) : 0; foudre.visible = age < 0.42; foudre.material.opacity = Math.min(1, S.flash * 1.6);
      }
      return S.flash;
    } };
  return S;
}
