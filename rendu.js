// Rendu « Réaliste » (essai, activé par ?rendu=realiste). Le style « Affiche » n'utilise pas ce fichier.
// Matières : texture procédurale, relief (normales), rugosité, lumière dans la neige et les feuilles.
// Lumière  : ciel HDR, ombres douces, occlusion ambiante, eau miroir, rayons et phares visibles.
// Image    : poussière, flou de vitesse, halo, étalonnage des couleurs.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

const HF = THREE.HalfFloatType, V0 = value => ({ value });

// ── Bruit répétable : R grandes taches, G grain fin, B moyen ──
function textureBruit(S = 512) {
  let seed = 9; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const champ = (cells, oct) => {
    const out = new Float32Array(S * S); let amp = 1, tot = 0;
    for (let o = 0; o < oct; o++, cells *= 2, amp *= 0.5) {
      const g = Float32Array.from({ length: cells * cells }, rnd); tot += amp;
      for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
        const fx = x / S * cells, fy = y / S * cells, ix = fx | 0, iy = fy | 0, jx = (ix + 1) % cells, jy = (iy + 1) % cells;
        let u = fx - ix, v = fy - iy; u = u * u * (3 - 2 * u); v = v * v * (3 - 2 * v);
        out[y * S + x] += amp * ((g[iy * cells + ix] * (1 - u) + g[iy * cells + jx] * u) * (1 - v) + (g[jy * cells + ix] * (1 - u) + g[jy * cells + jx] * u) * v);
      }
    }
    return out.map(v => v / tot);
  };
  const a = champ(4, 5), b = champ(64, 3), c = champ(16, 4), d = new Uint16Array(S * S * 4), h = THREE.DataUtils.toHalfFloat;
  for (let i = 0; i < S * S; i++) { d[i * 4] = h(a[i]); d[i * 4 + 1] = h(b[i]); d[i * 4 + 2] = h(c[i]); d[i * 4 + 3] = h(1); }
  const t = new THREE.DataTexture(d, S, S, THREE.RGBAFormat, HF);
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter;
  t.generateMipmaps = true; t.anisotropy = 8; t.needsUpdate = true;
  return t;
}

const FRAG_COMMUN = `
  uniform sampler2D tBruit; uniform float uBlanc, uMouille, uTps;
  // Relief : penche la normale selon la pente d'une hauteur lue dans le monde (uv = plan choisi, X et Y ses axes).
  vec3 relief(vec3 n, float hx, float hy, vec3 X, vec3 Y, float k) {
    vec3 g = mat3(viewMatrix) * (X * hx + Y * hy);
    return normalize(n - k * (g - n * dot(g, n)));
  }
  // Ronds des gouttes de pluie sur un sol mouillé.
  vec2 ronds(vec2 p) {
    vec2 s = vec2(0.0);
    for (int i = 0; i < 2; i++) {
      vec2 q = p * (2.1 + float(i) * 1.3) + float(i) * 7.3, c = floor(q), f = fract(q) - 0.5; float h = fract(sin(dot(c, vec2(127.1, 311.7))) * 43758.5), t = fract(uTps * 1.4 + h);
      f += (vec2(h, fract(h * 57.0)) - 0.5) * 0.45; float d = length(f), a = d - t * 0.42;
      s += f / (d + 1e-3) * sin(a * 55.0) * smoothstep(0.075, 0.0, abs(a)) * (1.0 - t);
    }
    return s;
  }
`;

export function creerRendu({ renderer, scene, water }) {
  const bruit = textureBruit(), soleil = new THREE.Vector3(0, 1, 0), soleilCol = new THREE.Color();
  const temps = { uBlanc: { value: 0 }, uMouille: { value: 0 }, uTps: { value: 0 } };        // état du sol, partagé par toutes les matières
  renderer.shadowMap.type = THREE.PCFShadowMap;

  // ════════ MATIÈRES ════════
  // Sol : appelé à la fin du mélange de surfaces déjà fait par le jeu.
  function sol(sh) {
    sh.uniforms.tBruit = { value: bruit }; Object.assign(sh.uniforms, temps);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\n' + FRAG_COMMUN)
      .replace('diffuseColor.rgb = blended', `
        vec2 wp = vWorldPos.xz;
        vec3 b0 = texture2D(tBruit, wp * 0.011).rgb, b1 = texture2D(tBruit, wp * 0.083).rgb, b2 = texture2D(tBruit, wp * 0.41).rgb;
        float macro = b0.r * 0.6 + b1.r * 0.4, fin = b2.g * 0.55 + b2.b * 0.45;
        vec3 herbe = mix(vec3(0.060, 0.095, 0.022), vec3(0.20, 0.215, 0.065), smoothstep(0.32, 0.66, macro)) * (0.45 + 1.1 * fin);
        herbe = mix(herbe, vec3(0.21, 0.165, 0.10) * (0.6 + 0.8 * fin), smoothstep(0.60, 0.74, b1.b * 0.6 + b0.b * 0.4) * 0.8);
        vec3 terre = mix(vec3(0.13, 0.085, 0.05), vec3(0.29, 0.205, 0.13), macro) * (0.5 + fin);
        vec3 neige = mix(vec3(0.70, 0.76, 0.86), vec3(0.90, 0.92, 0.95), smoothstep(0.3, 0.7, macro)) * (0.88 + 0.2 * fin);
        vec3 sable = mix(vec3(0.44, 0.31, 0.17), vec3(0.62, 0.46, 0.28), macro) * (0.78 + 0.42 * fin);
        vec3 roche = mix(vec3(0.15, 0.14, 0.13), vec3(0.36, 0.33, 0.29), b1.r * 0.6 + b1.b * 0.4) * (0.55 + 0.9 * fin);
        blended = herbe * vW1.x + terre * vW1.y + neige * vW1.z + blended * 0.35 * vW2.x + sable * vW2.y + roche * vW2.z;
        float nei = uBlanc * smoothstep(0.30, 0.46, fin * 0.35 + macro * 0.65 + 0.10) * step(0.001, uBlanc); nei = max(nei, uBlanc * 0.80);
        blended = mix(blended, neige, nei); float blancSol = max(vW1.z, nei), eau = uMouille * (1.0 - blancSol);
        float flaque = eau * smoothstep(0.50, 0.40, b1.b * 0.5 + b0.b * 0.5);
        diffuseColor.rgb = blended * (1.0 - 0.45 * eau); float inutile = 1.0; inutile = 1.0`)
      .replace('#include <roughnessmap_fragment>', `
        float roughnessFactor = mix(0.96, 0.62, blancSol * smoothstep(0.45, 0.7, b1.b)); roughnessFactor = mix(roughnessFactor, 0.55, eau * 0.6); roughnessFactor = mix(roughnessFactor, 0.06, flaque);`)
      .replace('#include <normal_fragment_maps>', `
        { float loin = 1.0 / (1.0 + 0.0012 * dot(vViewPosition, vViewPosition)), e = 0.06;
          #define HS(q) (texture2D(tBruit, (q) * 0.41).g * 0.05 + texture2D(tBruit, (q) * 0.083).b * 0.42)
          vec2 q = vWorldPos.xz; float h0 = HS(q);
          normal = relief(normal, (HS(q + vec2(e, 0.0)) - h0) / e, (HS(q + vec2(0.0, e)) - h0) / e, vec3(1,0,0), vec3(0,0,1), (0.35 + 0.65 * loin) * mix(0.9, 1.25, vW1.x) * (1.0 - 0.95 * flaque) * (1.0 - 0.45 * nei)); }`)
      .replace('#include <lights_fragment_end>', `
        #include <lights_fragment_end>
        #if NUM_DIR_LIGHTS > 0
        { float nl = dot(normal, directionalLights[0].direction);          // la lumière traverse un peu la neige
          reflectedLight.directDiffuse += blancSol * diffuseColor.rgb * directionalLights[0].color * vec3(0.05, 0.075, 0.12) * (1.0 - abs(nl)); }
        #endif`)
      .replace('#include <dithering_fragment>', 'gl_FragColor.a = 1.0 - flaque * 0.9;');       // alpha = à quel point l\'image s\'y reflète
  }

  // Tout le reste : grain, relief et rugosité posés selon la position dans le monde.
  // opt : k relief, grain contraste, sature, rug [min, max], feuille (lumière au travers), neige (poudre sur le dessus), roche
  function matiere(mat, cle, opt = {}) {
    const { k = 0.5, grain = 0.5, ech = 0.45, feuille = 0, rug = null, montagne = null, sature = 0.86, lum = 0.8, route = false } = opt;
    const avant = mat.onBeforeCompile;
    mat.onBeforeCompile = (sh, r) => {
      avant.call(mat, sh, r);
      sh.uniforms.tBruit = { value: bruit }; Object.assign(sh.uniforms, temps);
      sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vMonde; varying vec3 vNMonde;')
        .replace('#include <begin_vertex>', `#include <begin_vertex>
          { vec4 q = vec4(transformed, 1.0); vec3 nn = normal;
            #ifdef USE_INSTANCING
              q = instanceMatrix * q; nn = mat3(instanceMatrix) * nn;
            #endif
            vMonde = (modelMatrix * q).xyz; vNMonde = normalize(mat3(modelMatrix) * nn); }`);
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vMonde; varying vec3 vNMonde;\n' + FRAG_COMMUN + `
          void plan(out vec2 q, out vec3 X, out vec3 Y) {
            vec3 a = abs(vNMonde);
            if (a.y > a.x && a.y > a.z) { q = vMonde.xz; X = vec3(1,0,0); Y = vec3(0,0,1); }
            else if (a.x > a.z) { q = vMonde.zy; X = vec3(0,0,1); Y = vec3(0,1,0); }
            else { q = vMonde.xy; X = vec3(1,0,0); Y = vec3(0,1,0); }
          }`)
        .replace('#include <color_fragment>', `#include <color_fragment>
          vec2 pq; vec3 pX, pY; plan(pq, pX, pY);
          vec3 bA = texture2D(tBruit, pq * ${ech.toFixed(3)}).rgb, bB = texture2D(tBruit, pq * ${(ech * 0.17).toFixed(4)}).rgb;
          { float g = dot(diffuseColor.rgb, vec3(0.3, 0.6, 0.1));
            diffuseColor.rgb = mix(vec3(g), diffuseColor.rgb, ${sature.toFixed(2)}) * ${lum.toFixed(2)} * (1.0 + ${grain.toFixed(2)} * (bA.g + bA.b + bB.r * 1.4 - 1.7)); }
          ${montagne ? `{ float pente = vNMonde.y, alt = vMonde.y / ${montagne.haut.toFixed(1)} + (bB.b - 0.5) * 0.5;
            vec3 roc = mix(vec3(0.12,0.115,0.115), vec3(0.30,0.27,0.24), bB.r * 0.6 + bA.b * 0.4);
            vec3 pre = mix(vec3(0.045,0.07,0.022), vec3(0.13,0.14,0.05), bB.r);
            vec3 c = mix(${montagne.sec ? 'vec3(0.42,0.27,0.15)' : 'pre'}, roc${montagne.sec ? ' * vec3(1.9,1.25,0.8)' : ''}, smoothstep(0.86, 0.66, pente + (bA.b - 0.5) * 0.2));
            ${montagne.neige ? 'c = mix(c, vec3(0.80,0.85,0.93), smoothstep(0.30, 0.52, alt) * smoothstep(0.45, 0.72, pente + (bA.b - 0.5) * 0.35));' : ''}
            diffuseColor.rgb = c * (0.7 + 0.6 * bA.g); }` : ''}
          float dessus = smoothstep(0.35, 0.75, vNMonde.y + (bA.b - 0.5) * 0.5), nei = uBlanc * dessus * ${feuille ? '0.62' : '0.92'}, eau = uMouille * (0.35 + 0.65 * dessus), flaque = 0.0;
          ${route ? `{ float x = vMapUv.x, v = min(abs(x - 0.30), abs(x - 0.70));                  // deux voies tassées par les roues
            nei = uBlanc * clamp(smoothstep(0.03, 0.15, v + (bA.b - 0.5) * 0.10 + (bB.b - 0.5) * 0.14) * 0.93 + 0.12, 0.0, 1.0);
            flaque = uMouille * (0.30 + 0.70 * smoothstep(0.53, 0.42, bB.b * 0.45 + bB.r * 0.55)); }` : ''}
          diffuseColor.rgb = mix(diffuseColor.rgb * (1.0 - ${feuille ? '0.2' : route ? '0.65' : '0.42'} * eau), vec3(0.78, 0.83, 0.91) * (0.86 + 0.24 * bA.g), nei);`)
        .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
          { float e = ${(0.02 / ech).toFixed(4)}, loin = 1.0 / (1.0 + 0.0012 * dot(vViewPosition, vViewPosition));
            #define HM(q) (texture2D(tBruit, (q) * ${ech.toFixed(3)}).b)
            float h0 = HM(pq); normal = relief(normal, (HM(pq + vec2(e, 0.0)) - h0), (HM(pq + vec2(0.0, e)) - h0), pX, pY, ${(k * 9).toFixed(2)} * ${montagne ? '1.0' : 'loin'} * (1.0 - 0.9 * flaque) + nei * ${route ? '0.35' : '0.0'});
            ${route ? 'if (uMouille > 0.6 && loin > 0.25) { vec2 rd = ronds(vMonde.xz); normal = relief(normal, rd.x, rd.y, vec3(1,0,0), vec3(0,0,1), 0.35 * flaque * loin); }' : ''} }`);
      if (route) sh.fragmentShader = sh.fragmentShader.replace('#include <dithering_fragment>', 'gl_FragColor.a = 1.0 - flaque * (1.0 - nei) * 0.95;');
      if (rug) sh.fragmentShader = sh.fragmentShader.replace('#include <roughnessmap_fragment>',
        `float roughnessFactor = mix(${rug[0].toFixed(2)}, ${rug[1].toFixed(2)}, smoothstep(0.36, 0.60, bB.r * 0.7 + bA.b * 0.3)); roughnessFactor = mix(mix(roughnessFactor, 0.42, eau), 0.07, flaque * (1.0 - nei)); roughnessFactor = mix(roughnessFactor, 0.85, nei);`);
      if (feuille) sh.fragmentShader = sh.fragmentShader.replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
        #if NUM_DIR_LIGHTS > 0
        { float dos = pow(max(0.0, dot(normalize(vViewPosition), -directionalLights[0].direction)), 3.0);   // feuilles à contre-jour
          reflectedLight.directDiffuse += diffuseColor.rgb * vec3(1.1, 1.15, 0.5) * directionalLights[0].color * (0.05 + dos * ${feuille.toFixed(2)}); }
        #endif`);
    };
    mat.customProgramCacheKey = () => 'realiste-' + cle;
    mat.needsUpdate = true;
    return mat;
  }

  // ── Arbres : tronc + branches dessinées (découpées), à la taille des modèles d'origine ──
  function dessin(w, h, f, img) {
    const c = document.createElement('canvas'); c.width = w; c.height = h; const g = c.getContext('2d');
    if (img) { g.fillStyle = img; g.fillRect(0, 0, w, h); g.globalCompositeOperation = 'source-over'; }
    f(g);
    // Fond de même teinte mais transparent : pas de liseré autour des feuilles.
    const d = g.getImageData(0, 0, w, h), p = d.data;
    for (let i = 0; i < p.length; i += 4) if (p[i + 3] < 8) { p[i] = 70; p[i + 1] = 84; p[i + 2] = 48; p[i + 3] = 0; }
    const t = new THREE.DataTexture(new Uint8Array(p.buffer.slice(0)), w, h, THREE.RGBAFormat);
    t.colorSpace = THREE.SRGBColorSpace; t.generateMipmaps = true; t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter; t.anisotropy = 4; t.needsUpdate = true;
    return t;
  }
  let s0 = 77; const R = () => (s0 = (s0 * 16807) % 2147483647) / 2147483647;
  const BLANC = [0.985, 0.985];             // coin opaque et blanc de la texture : sert au tronc
  const coin = g => { g.fillStyle = '#fff'; g.fillRect(244, 244, 12, 12); };
  const texBranche = neige => dessin(256, 256, g => {
    g.lineCap = 'round';
    const aiguilles = (x0, y0, x1, y1, L) => {
      const n = 46, a = Math.atan2(y1 - y0, x1 - x0);
      g.strokeStyle = '#4a3a28'; g.lineWidth = 2.5; g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
      for (let i = 0; i < n; i++) for (const s of [-1, 1]) {
        const t = i / n, x = x0 + (x1 - x0) * t, y = y0 + (y1 - y0) * t, l = L * (1 - t * 0.55) * (0.7 + R() * 0.5), b = a + s * (0.75 + R() * 0.35), v = 55 + R() * 75;
        g.strokeStyle = neige && R() < 0.42 ? `rgb(${225 + R() * 30},${232 + R() * 23},245)` : `rgb(${v * 0.62},${v},${v * 0.52})`;
        g.lineWidth = 2.6; g.beginPath(); g.moveTo(x, y); g.lineTo(x + Math.cos(b) * l, y + Math.sin(b) * l); g.stroke();
      }
    };
    aiguilles(128, 6, 128, 236, 26);
    for (let i = 0; i < 9; i++) for (const s of [-1, 1]) { const y = 14 + i * 21, l = 104 * (1 - i / 11) + 8; aiguilles(128, y, 128 + s * l * 0.85, y + l * 0.62, 17); }
    coin(g);
  });
  const texFeuilles = (r, v, b) => dessin(256, 256, g => {
    for (let i = 0; i < 520; i++) {
      const a = R() * 6.283, d = Math.sqrt(R()) * 108, x = 124 + Math.cos(a) * d, y = 124 + Math.sin(a) * d, k = 0.55 + R() * 0.75;
      g.fillStyle = `rgb(${r * k},${v * k},${b * k})`; g.beginPath(); g.ellipse(x, y, 5 + R() * 5, 3 + R() * 2.5, R() * 3.14, 0, 6.283); g.fill();
    }
    g.clearRect(238, 238, 18, 18); coin(g);
  });
  const carte = (w, l, m, teinte, nUp) => {        // quad attaché par un bord, normale mêlée vers l'extérieur (éclairage doux)
    const g = new THREE.PlaneGeometry(w, l).translate(0, l / 2, 0).applyMatrix4(m), n = g.attributes.normal, p = g.attributes.position, c = new Float32Array(p.count * 3);
    for (let i = 0; i < p.count; i++) { const v = new THREE.Vector3(p.getX(i), nUp, p.getZ(i)).normalize(); n.setXYZ(i, v.x, v.y, v.z); const t = teinte * (0.55 + 0.45 * Math.min(1, Math.hypot(p.getX(i), p.getZ(i)) / 0.9)); c.set([t, t, t], i * 3); }
    g.setAttribute('color', new THREE.BufferAttribute(c, 3)); return g;
  };
  const tronc = (r0, r1, h, c) => {
    const g = new THREE.CylinderGeometry(r1, r0, h, 8, 3).translate(0, h / 2, 0), n = g.attributes.position.count;
    g.setAttribute('color', new THREE.BufferAttribute(Float32Array.from({ length: n * 3 }, (_, i) => c[i % 3]), 3));
    g.setAttribute('uv', new THREE.BufferAttribute(Float32Array.from({ length: n * 2 }, (_, i) => BLANC[i % 2]), 2)); return g;
  };
  const M = new THREE.Matrix4(), Q = new THREE.Quaternion(), E = new THREE.Euler(), U = new THREE.Vector3(1, 1, 1);
  function sapin(boite, serre) {
    const H = boite.max.y, W = Math.max(boite.max.x, -boite.min.x) * (serre ? 1.3 : 1.4), g = [tronc(H * 0.028, H * 0.006, H * 0.97, [0.10, 0.07, 0.045])], N = 17;
    for (let e = 0; e < N; e++) {
      const t = e / (N - 1), y = H * (0.10 + 0.86 * t), l = W * (1.08 * Math.pow(1 - t, 0.85) + 0.10), n = Math.round(8 - 4 * t);
      for (let k = 0; k < n; k++) {
        const a = (k + R() * 0.6) / n * 6.283 + e * 1.1, L = l * (0.82 + R() * 0.36);
        E.set(Math.PI / 2 + 0.16 + 0.42 * (1 - t) - 0.75 * t * t + (R() - 0.5) * 0.2, a, (R() - 0.5) * 0.5, 'YXZ');
        g.push(carte(L * 0.86, L, M.compose(new THREE.Vector3(0, y, 0), Q.setFromEuler(E), U), 0.75 + R() * 0.45, y * 0.02 + 0.55 * W));
      }
    }
    for (const a of [0, Math.PI / 2]) g.push(carte(W * 0.32, H * 0.17, M.compose(new THREE.Vector3(0, H * 0.86, 0), Q.setFromEuler(E.set(0, a, 0)), U), 1, 0.4));
    const o = mergeGeometries(g); o.computeBoundingBox(); return o;
  }
  function feuillu(boite, { bas = 0.35, tr = [0.10, 0.075, 0.05], n = 90, ep = 0.06 } = {}) {
    const H = boite.max.y, W = Math.max(boite.max.x, -boite.min.x), y0 = H * bas, ry = (H - y0) / 2, g = [];
    if (bas > 0.05) g.push(tronc(W * ep * 1.5, W * ep * 0.7, H * 0.75, tr));
    for (let i = 0; i < n; i++) {
      const u = R() * 2 - 1, a = R() * 6.283, d = Math.pow(R(), 0.33) * 0.8, q = Math.sqrt(1 - u * u), S = Math.min(W, ry) * (0.55 + R() * 0.35);
      const p = new THREE.Vector3(Math.cos(a) * q * d * W, y0 + ry + u * d * ry, Math.sin(a) * q * d * W);
      const c = carte(S, S, M.compose(p, Q.setFromEuler(E.set(R() * 6.283, R() * 6.283, R() * 6.283)), U), 0.7 + R() * 0.5, 0), no = c.attributes.normal, po = c.attributes.position;
      for (let k = 0; k < 4; k++) { const v = new THREE.Vector3(po.getX(k), (po.getY(k) - y0 - ry * 0.7), po.getZ(k)).normalize(); no.setXYZ(k, v.x, v.y, v.z); }
      g.push(c);
    }
    const o = mergeGeometries(g); o.computeBoundingBox(); return o;
  }
  function decor(defs) {
    const feuille = (map, cle) => matiere(new THREE.MeshStandardMaterial({ map, vertexColors: true, alphaTest: 0.42, side: THREE.DoubleSide, roughness: 0.82, envMapIntensity: 0.75 }), cle, { k: 0, grain: 0.18, feuille: 0.5, sature: 1, lum: 1.05 });
    const vert = feuille(texBranche(false), 'sapin'), blanc = feuille(texBranche(true), 'sapin');
    const pose = (n, geo, mat) => { if (defs[n]) { defs[n].geo = geo; defs[n].mat = mat; } };
    const b = n => defs[n].geo.boundingBox.clone();
    pose('tree', sapin(b('tree'), false), vert); pose('tree2', sapin(b('tree2'), true), vert); pose('pineSnow', sapin(b('pineSnow'), false), blanc);
    pose('oak', feuillu(b('oak')), feuille(texFeuilles(84, 104, 40), 'sapin'));
    pose('birch', feuillu(b('birch'), { bas: 0.3, tr: [0.55, 0.53, 0.48], n: 70, ep: 0.05 }), feuille(texFeuilles(120, 132, 48), 'sapin'));
    pose('bush', feuillu(b('bush'), { bas: 0, n: 34 }), feuille(texFeuilles(78, 98, 42), 'sapin'));
    for (const [n, d] of Object.entries(defs)) {
      if (['tree', 'tree2', 'pineSnow', 'oak', 'birch', 'bush'].includes(n)) continue;
      const roc = ['rock', 'hoodoo', 'arch'].includes(n), plante = ['grass', 'wheat', 'palm', 'flower', 'cactus'].includes(n);
      matiere(d.mat, 'decor-' + (roc ? 'roc' : plante ? 'plante' : 'objet'), roc ? { k: 1.3, grain: 0.9, ech: 0.3, sature: 0.7, lum: 0.62 } : plante ? { k: 0.15, grain: 0.4, feuille: 0.35, sature: 0.75, lum: 0.62 } : { k: 0.35, grain: 0.5, sature: 0.85, lum: 0.75 });
    }
  }

  // Montagne fine : remplace le cône à facettes.
  function montagne(r, h, sd) {
    const g = new THREE.RingGeometry(0.001, 1, 72, 30).rotateX(-Math.PI / 2), p = g.attributes.position;
    const f = (x, z) => { let s = 0, a = 1, q = 1.7; for (let o = 0; o < 5; o++, a *= 0.5, q *= 2.03) { const u = Math.sin(x * q + sd + o * 2.1 + Math.sin(z * q * 0.8 + sd)) * Math.cos(z * q * 1.1 - sd * 0.7 + o); s += a * (1 - Math.abs(u) * 1.7); } return s; };
    for (let k = 0; k < p.count; k++) {
      const x = p.getX(k), z = p.getZ(k), q = Math.min(1, Math.hypot(x, z)), m = Math.pow(1 - q, 1.05);
      p.setXYZ(k, x * r * 1.45, q > 0.99 ? -h * 0.05 : h * 1.45 * m * (0.62 + 0.34 * f(x * 1.6, z * 1.6)), z * r * 1.15);
    }
    g.computeVertexNormals(); return g;
  }

  // ════════ CIEL HDR ════════
  let force = 1, expo = 1; const lumPoudre = V0(1);
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2)), cam2 = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1); quad.frustumCulled = false;
  const passe = (fragmentShader, uniforms) => new THREE.ShaderMaterial({ uniforms, fragmentShader, depthTest: false, depthWrite: false, toneMapped: false, vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }' });
  const tirer = (mat, cible) => { quad.material = mat; renderer.setRenderTarget(cible); renderer.render(quad, cam2); };
  const V = v => ({ value: v });
  const cielMat = passe(`
    varying vec2 vUv; uniform sampler2D tBruit; uniform vec3 uZ, uH, uG, uS, uDir; uniform float uJour, uGris, uCouv, uVoile; uniform vec3 uBr;
    void main() {
      float ph = (vUv.x - 0.5) * 6.2831853, th = (vUv.y - 0.5) * 3.14159265;
      vec3 d = vec3(cos(ph) * cos(th), sin(th), sin(ph) * cos(th));
      float y = max(d.y, 0.0), s = max(dot(d, normalize(uDir)), 0.0);
      vec3 c = mix(uH, uZ, pow(y, 0.48));
      c += uS * (pow(s, 5.0) * 0.16 + pow(s, 60.0) * 0.5) * exp(-y * 1.2);
      if (d.y > 0.0) {                                   // deux couches de nuages
        vec2 q = d.xz / (d.y + 0.16);
        float n = texture2D(tBruit, q * 0.085).r * 0.62 + texture2D(tBruit, q * 0.31 + 0.3).b * 0.38;
        float m = texture2D(tBruit, (q + normalize(uDir.xz + 1e-4) * 0.22) * 0.085).r * 0.62 + texture2D(tBruit, q * 0.31 + 0.3).b * 0.38;
        float a = smoothstep(0.50 - uCouv, 0.70 - uCouv * 0.7, n) * smoothstep(0.0, 0.16, d.y) * 0.85;
        float l = clamp(0.62 + (n - m) * 3.2, 0.25, 1.2);
        vec3 nu = mix(uZ * 0.75 + uH * 0.18, uS * 0.42 + uH * 0.55, l) + uS * pow(s, 12.0) * 0.6;
        c = mix(c, nu, a);
      }
      c += uS * smoothstep(0.99965, 0.9999, s) * 14.0 * uJour * (1.0 - uGris);
      if (d.y < 0.0) c = mix(uH, uG * 0.55, smoothstep(0.0, 0.22, -d.y));
      if (uGris > 0.0) {                                  // mauvais temps : tout tire vers la teinte de brume
        float g = dot(c, vec3(0.3, 0.6, 0.1)); vec2 q = d.xz / (abs(d.y) + 0.22);
        float n = texture2D(tBruit, q * 0.10).r * 0.65 + texture2D(tBruit, q * 0.27).b * 0.35;
        vec3 k = uBr * (0.62 + 0.95 * smoothstep(0.30, 0.68, n));
        c = mix(c, k, uGris); c = mix(c, uBr, max(uVoile, exp(-y * 7.0)) * uGris);
      }
      gl_FragColor = vec4(c, 1.0);
    }`, { tBruit: V(bruit), uZ: V(new THREE.Color()), uH: V(new THREE.Color()), uG: V(new THREE.Color()), uS: V(new THREE.Color()), uDir: V(soleil), uJour: V(1), uGris: V(0), uCouv: V(0), uVoile: V(0), uBr: V(new THREE.Color()) });
  const brume = new THREE.Color();
  const cielRT = new THREE.WebGLRenderTarget(2048, 1024, { type: HF, depthBuffer: false, generateMipmaps: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter });
  cielRT.texture.mapping = THREE.EquirectangularReflectionMapping;
  function ciel(p, M = {}) {                          // p : préréglage du moment de la journée, M : météo
    const u = cielMat.uniforms, jour = p.moon > 0 ? 0 : 1;
    u.uZ.value.setHex(p.sky.zenith).multiplyScalar(jour ? 0.62 : 0.9); if (jour) u.uZ.value.lerp(new THREE.Color(0.05, 0.17, 0.46), p.sun.pos[1] > 40 ? 0.75 : 0.35);
    u.uH.value.setHex(p.sky.horizon).multiplyScalar(jour ? 0.85 : 0.9); if (jour && p.sun.pos[1] > 40) u.uH.value.lerp(new THREE.Color(0.55, 0.66, 0.80), 0.7); u.uG.value.setHex(p.sky.ground); u.uS.value.setHex(p.sun.color).multiplyScalar(jour ? 1.6 : 0.10); u.uJour.value = jour;
    brume.copy(u.uH.value); u.uGris.value = M.gris || 0; u.uCouv.value = M.couvert || 0; u.uVoile.value = M.voile || 0;
    if (M.gris) { const f = p.moon > 0.9 ? 0.20 : p.moon > 0 ? 0.32 : p.sun.pos[1] > 40 ? 1 : 0.75; brume.setHex(M.teinte).multiplyScalar(f * (M.ciel || 1)).lerp(u.uH.value.clone().multiplyScalar(f * 0.6), 0.18); u.uBr.value.copy(brume); }
    temps.uBlanc.value = M.blanc || 0; temps.uMouille.value = M.mouille || 0; grade.uGouttes.value = M.gouttes || 0; force = 1 - (M.gris || 0); lumPoudre.value = p.moon > 0.9 ? 0.16 : p.moon > 0 ? 0.4 : M.gris ? 0.8 : 1;
    soleil.set(...p.sun.pos).normalize(); soleilCol.setHex(p.sun.color);
    tirer(cielMat, cielRT); renderer.setRenderTarget(null); cielRT.texture.dispose();        // Three.js garde une copie du ciel : on l'oblige à la refaire
    grade.uChaud.value = jour ? 1 : 0; rayons.uSoleilCol.value.copy(soleilCol).multiplyScalar((jour ? 1 : 0.15) * force);
    expo = jour ? 0.92 : 1.25;
    return cielRT.texture;
  }

  // ════════ EAU MIROIR ════════
  const miroir = new THREE.WebGLRenderTarget(960, 540, { type: HF, samples: 2 }), camM = new THREE.PerspectiveCamera(), matM = new THREE.Matrix4();
  const uTemps = V(0), uMiroirOk = V(0);
  water.material.onBeforeCompile = sh => {
    Object.assign(sh.uniforms, { tBruit: V(bruit), tMiroir: V(miroir.texture), uMat: V(matM), uTemps, uMiroirOk });
    sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vMonde; varying vec4 vMir; uniform mat4 uMat;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvMonde = (modelMatrix * vec4(transformed, 1.0)).xyz; vMir = uMat * vec4(vMonde, 1.0);');
    sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\nvarying vec3 vMonde; varying vec4 vMir; uniform sampler2D tMiroir; uniform float uTemps, uMiroirOk;\n' + FRAG_COMMUN)
      .replace('#include <normal_fragment_maps>', `
        #define HE(q) (texture2D(tBruit, (q) * 0.045 + uTemps * 0.006).b + 0.45 * texture2D(tBruit, (q) * 0.17 - uTemps * 0.013).b)
        vec2 qe = vMonde.xz; float he = HE(qe), ex = (HE(qe + vec2(0.35, 0.0)) - he) / 0.35, ey = (HE(qe + vec2(0.0, 0.35)) - he) / 0.35;
        normal = relief(normal, ex, ey, vec3(1,0,0), vec3(0,0,1), 0.55);`)
      .replace('#include <opaque_fragment>', `
        { float cosV = abs(dot(normalize(vViewPosition), normal)), fr = 0.03 + 0.97 * pow(1.0 - cosV, 4.0);
          vec3 m = texture2D(tMiroir, clamp(vMir.xy / vMir.w + vec2(ex, ey) * 0.10, 0.002, 0.998)).rgb;
          outgoingLight = mix(outgoingLight, m, fr * uMiroirOk); diffuseColor.a = mix(diffuseColor.a, 1.0, fr); }
        #include <opaque_fragment>`);
  };
  water.material.customProgramCacheKey = () => 'realiste-eau';
  water.material.color.setHex(0x0d3f4c); water.material.roughness = 0.12; water.material.opacity = 0.8; water.material.needsUpdate = true;
  const plan = new THREE.Plane(), pv = new THREE.Vector4(), qv = new THREE.Vector4(), rot = new THREE.Matrix4(), v1 = new THREE.Vector3(), v2 = new THREE.Vector3();
  function refleter(camera) {
    const y = water.position.y; uMiroirOk.value = 0;
    if (!water.visible || camera.position.y < y + 0.05) return;
    rot.extractRotation(camera.matrixWorld);
    v1.set(0, 0, -1).applyMatrix4(rot).add(camera.position); v1.y = 2 * y - v1.y;
    camM.position.set(camera.position.x, 2 * y - camera.position.y, camera.position.z);
    camM.up.set(0, 1, 0).applyMatrix4(rot); camM.up.y *= -1; camM.up.negate(); camM.lookAt(v1);
    camM.far = camera.far; camM.updateMatrixWorld(); camM.projectionMatrix.copy(camera.projectionMatrix);
    matM.set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1).multiply(camM.projectionMatrix).multiply(camM.matrixWorldInverse);
    // Coupe tout ce qui est sous l'eau (plan de coupe oblique).
    plan.setFromNormalAndCoplanarPoint(v2.set(0, 1, 0), v1.set(0, y - 0.05, 0)).applyMatrix4(camM.matrixWorldInverse);
    pv.set(plan.normal.x, plan.normal.y, plan.normal.z, plan.constant); const P = camM.projectionMatrix.elements;
    qv.set((Math.sign(pv.x) + P[8]) / P[0], (Math.sign(pv.y) + P[9]) / P[5], -1, (1 + P[10]) / P[14]); pv.multiplyScalar(2 / pv.dot(qv));
    P[2] = pv.x; P[6] = pv.y; P[10] = pv.z + 1; P[14] = pv.w;
    water.visible = false; renderer.setRenderTarget(miroir); renderer.render(scene, camM); water.visible = true; uMiroirOk.value = 1;
  }

  // ════════ IMAGE ════════
  const cible = (samples = 0, depth = false) => new THREE.WebGLRenderTarget(4, 4, { type: HF, samples, depthBuffer: depth, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter });
  const rtScene = cible(4, true); rtScene.depthTexture = new THREE.DepthTexture(4, 4, THREE.UnsignedIntType);
  const rtAO = cible(), rtAO2 = cible(), rtRay = cible(), rtFus = cible(), rtB = [0, 1, 2, 3, 4].map(() => cible());
  const comU = { tD: V(rtScene.depthTexture), uInvP: V(new THREE.Matrix4()), uInvV: V(new THREE.Matrix4()), uP: V(new THREE.Matrix4()), uT: V(0), uPx: V(new THREE.Vector2()) };
  const COM = `varying vec2 vUv; uniform sampler2D tD; uniform mat4 uInvP, uInvV, uP; uniform float uT; uniform vec2 uPx;
    vec3 vue(vec2 u) { vec4 p = uInvP * vec4(vec3(u, textureLod(tD, u, 0.0).r) * 2.0 - 1.0, 1.0); return p.xyz / p.w; }
    float alea(vec2 p) { return fract(52.9829189 * fract(dot(p + 5.588 * mod(uT, 64.0), vec2(0.06711056, 0.00583715)))); }`;
  const aoMat = passe(COM + `
    void main() {
      vec3 p = vue(vUv); if (-p.z > 160.0) { gl_FragColor = vec4(1.0, -p.z, 0.0, 1.0); return; }
      vec3 a = vue(vUv + vec2(uPx.x, 0.0)) - p, b = p - vue(vUv - vec2(uPx.x, 0.0)), c = vue(vUv + vec2(0.0, uPx.y)) - p, d = p - vue(vUv - vec2(0.0, uPx.y));
      vec3 n = normalize(cross(abs(a.z) < abs(b.z) ? a : b, abs(c.z) < abs(d.z) ? c : d));
      float R = 1.1 + -p.z * 0.025, r = clamp(R * uP[1][1] * 0.5 / -p.z, 0.004, 0.16), o = 0.0, f = alea(gl_FragCoord.xy) * 6.283;
      for (int i = 0; i < 14; i++) {
        float t = (float(i) + 0.5) / 14.0, an = f + float(i) * 2.399963;
        vec3 v = vue(vUv + vec2(cos(an) * uPx.y / uPx.x * uPx.x / uPx.y * uP[0][0] / uP[1][1], sin(an)) * r * t) - p; float l = dot(v, v);
        o += max(0.0, dot(v, n) - 0.012 * -p.z * 0.25 - 0.02) / (l + 0.02) * smoothstep(R * R, 0.0, l);
      }
      gl_FragColor = vec4(clamp(1.0 - o * 0.30, 0.0, 1.0), -p.z, 0.0, 1.0);
    }`, comU);
  const flouMat = passe(`varying vec2 vUv; uniform sampler2D tA; uniform vec2 uPx; void main() { vec2 c = texture2D(tA, vUv).rg; float s = 0.0, w = 0.0;
      for (int x = -2; x <= 2; x++) for (int y = -2; y <= 2; y++) { vec2 q = texture2D(tA, vUv + vec2(x, y) * uPx).rg; float k = exp(-abs(q.g - c.g) * 6.0 / (0.5 + c.g * 0.1)); s += q.r * k; w += k; }
      gl_FragColor = vec4(s / w, c.g, 0.0, 1.0); }`, { tA: V(rtAO.texture), uPx: comU.uPx });
  const rayons = { ...comU, tC: V(rtScene.texture), uSol: V(new THREE.Vector3()), uSoleilCol: V(new THREE.Color()), uPhP: V(new THREE.Vector3()), uPhD: V(new THREE.Vector3(0, 0, 1)), uPh: V(0) };
  const rayMat = passe(COM + `uniform sampler2D tC; uniform vec3 uSol, uSoleilCol, uPhP, uPhD; uniform float uPh;
    void main() {
      float j = alea(gl_FragCoord.xy); vec3 o = vec3(0.0);
      if (uSol.z > 0.0) {                                 // rayons du soleil entre les arbres
        vec2 s = (uSol.xy - vUv) * 0.85; float k = 0.0;
        for (int i = 0; i < 20; i++) { float t = (float(i) + j) / 20.0; vec2 u = vUv + s * t; if (u.x > 0.0 && u.x < 1.0 && u.y > 0.0 && u.y < 1.0) k += step(0.99999, textureLod(tD, u, 0.0).r) * (1.0 - t * 0.6); }
        o += uSoleilCol * k / 20.0 * exp(-length((uSol.xy - vUv) * vec2(1.7, 1.0)) * 2.4) * 0.55 * uSol.z;
      }
      if (uPh > 0.0) {                                    // faisceaux des phares
        vec3 p = vue(vUv); float L = min(length(p), 60.0); vec3 d = normalize(mat3(uInvV) * p), c = uInvV[3].xyz; float k = 0.0;
        for (int i = 0; i < 16; i++) { vec3 q = c + d * L * (float(i) + j) / 16.0 - uPhP; float e = length(q); k += smoothstep(0.90, 0.985, dot(q / e, uPhD)) * exp(-e * 0.05) / (1.0 + e * 0.12); }
        o += vec3(1.0, 0.86, 0.62) * k * L / 16.0 * 0.022 * uPh;
      }
      gl_FragColor = vec4(o, 1.0);
    }`, rayons);
  const NV = 8, voitures = Array.from({ length: NV }, () => new THREE.Matrix4());
  const fus = { ...comU, tC: V(rtScene.texture), tA: V(rtAO2.texture), tR: V(rtRay.texture), uVoit: V(voitures), uNb: V(0), uBr: V(new THREE.Vector2(60, 500)) };
  const fusMat = passe(COM + `uniform sampler2D tC, tA, tR; uniform mat4 uVoit[${NV}]; uniform int uNb; uniform vec2 uBr;
    void main() {
      vec3 c = texture2D(tC, vUv).rgb; vec3 p = vue(vUv); float ao = texture2D(tA, vUv).r;
      ao = mix(ao, 1.0, clamp((-p.z - uBr.x) / (uBr.y - uBr.x), 0.0, 1.0));
      float re = 1.0 - texture2D(tC, vUv).a;
      if (re > 0.03 && re <= 1.0) {                        // sol mouillé : on y reflète ce qui est à l'écran
        vec3 up = normalize((vec4(0.0, 1.0, 0.0, 0.0) * uInvV).xyz), d = normalize(p), rr = reflect(d, up); float fr = 0.05 + 0.95 * pow(1.0 - max(0.0, dot(-d, up)), 4.0), t = 0.35, j = 0.75 + 0.5 * alea(gl_FragCoord.xy), ok = 0.0; vec2 uvR = vUv;
        for (int i = 0; i < 26; i++) {
          vec3 q = p + rr * t * j; if (q.z > -0.1) break; vec4 h = uP * vec4(q, 1.0); vec2 s = h.xy / h.w * 0.5 + 0.5; if (s.x < 0.0 || s.x > 1.0 || s.y < 0.0 || s.y > 1.0) break;
          float z = vue(s).z; uvR = s; if (z > q.z + 0.02 && z < q.z + 0.8 + t * 0.35) { ok = 1.0; break; } if (i > 22) ok = 0.75; t *= 1.24;
        }
        vec2 bd = smoothstep(vec2(0.0), vec2(0.08), uvR) * smoothstep(vec2(0.0), vec2(0.08), 1.0 - uvR);
        c = mix(c, min(textureLod(tC, uvR, 0.0).rgb, vec3(8.0)), ok * re * fr * bd.x * bd.y * 0.9);
      }
      c = min(c, vec3(60.0)) * mix(vec3(ao), vec3(1.0), 0.12) + texture2D(tR, vUv).rgb;
      float m = 0.0; vec4 w = uInvV * vec4(p, 1.0);          // les voitures restent nettes
      for (int i = 0; i < ${NV}; i++) { if (i >= uNb) break; vec3 q = abs((uVoit[i] * w).xyz - vec3(0.0, 1.06, 0.0)); if (q.x < 1.35 && q.y < 0.82 && q.z < 2.3) m = 1.0; }
      gl_FragColor = vec4(c, m);
    }`, fus);
  const desc = { tC: V(null), uPx: V(new THREE.Vector2()), uSeuil: V(0) };
  const descMat = passe(`varying vec2 vUv; uniform sampler2D tC; uniform vec2 uPx; uniform float uSeuil; void main() { vec3 s = vec3(0.0);
      for (int x = 0; x < 2; x++) for (int y = 0; y < 2; y++) { vec3 c = min(texture2D(tC, vUv + (vec2(x, y) - 0.5) * 2.0 * uPx).rgb, vec3(12.0)); if (uSeuil > 0.0) { float l = max(c.r, max(c.g, c.b)); c *= max(0.0, l - uSeuil) / (l + 0.001); } s += c; }
      gl_FragColor = vec4(s * 0.25, 1.0); }`, desc);
  const grade = { ...comU, tF: V(rtFus.texture), uB: V(null), uPrev: V(new THREE.Matrix4()), uFlou: V(0), uExpo: V(1), uChaud: V(1), uGouttes: V(0), uSec: temps.uTps };
  rtB.forEach((r, i) => { grade['tB' + i] = V(r.texture); });
  const finMat = passe(COM + `uniform sampler2D tF, tB0, tB1, tB2, tB3, tB4; uniform mat4 uPrev; uniform float uFlou, uExpo, uChaud, uGouttes, uSec;
    vec3 film(vec3 c) {                                    // courbe cinéma (ACES)
      c = mat3(0.59719, 0.07600, 0.02840, 0.35458, 0.90834, 0.13383, 0.04823, 0.01566, 0.83777) * c;
      c = (c * (c + 0.0245786) - 0.000090537) / (c * (0.983729 * c + 0.4329510) + 0.238081);
      return clamp(mat3(1.60475, -0.10208, -0.00327, -0.53108, 1.10813, -0.07276, -0.07367, -0.00605, 1.07602) * c, 0.0, 1.0);
    }
    void main() {
      vec4 f = texture2D(tF, vUv); vec3 c = f.rgb;
      if (uFlou > 0.0 && f.a < 0.5) {                      // flou de vitesse : où était ce point à l'image d'avant ?
        vec4 q = uPrev * (uInvV * vec4(vue(vUv), 1.0)); vec2 v = (vUv - (q.xy / q.w * 0.5 + 0.5)) * uFlou;
        float l = length(v); v *= min(1.0, 0.026 / max(l, 1e-5)); float w = 1.0, j = alea(gl_FragCoord.xy) - 0.5;
        if (l > 0.0006) for (int i = 0; i < 14; i++) { vec4 s = textureLod(tF, vUv + v * ((float(i) + j + 0.5) / 14.0 - 0.5), 0.0); float k = 1.0 - s.a; c += s.rgb * k; w += k; }
        c /= w;
      }
      if (uGouttes > 0.0) for (int i = 0; i < 2; i++) {     // quelques gouttes sur l'objectif
        float e = 7.0 + float(i) * 6.0; vec2 q = vUv * vec2(uPx.y / uPx.x, 1.0) * e + float(i) * 3.7, k = floor(q); float h = fract(sin(dot(k, vec2(41.3, 289.1))) * 45758.5), T = uSec * 0.35 + h * 9.0, a = fract(T); h = fract(h * 91.7 + floor(T) * 0.37);
        vec2 f = fract(q) - 0.5 - (vec2(h, fract(h * 13.0)) - 0.5) * 0.5; float R = 0.05 + 0.11 * fract(h * 7.0), d = length(f * vec2(1.0, 0.85));
        if (h > 1.0 - 0.30 * uGouttes && d < R) { float m = smoothstep(R, R * 0.6, d) * (1.0 - a); c = mix(c, textureLod(tF, clamp(vUv - f * 0.55, 0.0, 1.0), 0.0).rgb * 1.08, m); }
      }
      vec3 b = texture2D(tB0, vUv).rgb * 0.30 + texture2D(tB1, vUv).rgb * 0.25 + texture2D(tB2, vUv).rgb * 0.2 + texture2D(tB3, vUv).rgb * 0.15 + texture2D(tB4, vUv).rgb * 0.1;
      c = film((c + b * 0.55) * uExpo * 1.6);
      float l = dot(c, vec3(0.2126, 0.7152, 0.0722));       // étalonnage : ombres froides, lumières chaudes
      c = mix(c, c * mix(vec3(0.90, 0.99, 1.12), vec3(1.07, 1.0, 0.90), smoothstep(0.02, 0.6, l)), 0.55 * uChaud + 0.15);
      c = clamp(mix(vec3(l), c, 1.16), 0.0, 1.0); c = mix(c, c * c * (3.0 - 2.0 * c), 0.35);
      vec2 e = vUv - 0.5; c *= 1.0 - dot(e, e) * 0.55;
      c = mix(c * 12.92, 1.055 * pow(max(c, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
      gl_FragColor = vec4(c + (fract(sin(dot(gl_FragCoord.xy + uT, vec2(12.9898, 78.233))) * 43758.5453) - 0.5) * 0.022, 1.0);
    }`, grade);

  const taille = new THREE.Vector2(), der = new THREE.Vector2(), posA = new THREE.Vector3(), prevVP = new THREE.Matrix4(), vp = new THREE.Matrix4(), s3 = new THREE.Vector3();
  function redim() {
    renderer.getDrawingBufferSize(taille); if (taille.equals(der)) return; der.copy(taille);
    const w = taille.x, h = taille.y, w2 = Math.ceil(w / 2), h2 = Math.ceil(h / 2);
    rtScene.setSize(w, h); rtFus.setSize(w, h); for (const r of [rtAO, rtAO2, rtRay]) r.setSize(w2, h2);
    rtB.forEach((r, i) => r.setSize(Math.max(2, w >> (i + 1)), Math.max(2, h >> (i + 1)))); comU.uPx.value.set(1 / w2, 1 / h2);
  }
  // meteo.cacher : les gouttes ne sont pas redessinées dans le miroir de l'eau.
  // o : { dt, flou (en course), voitures [Object3D…], phares: {pos, dir, force} }
  function dessiner(camera, o = {}) {
    grade.uExpo.value = expo * (1 + (o.eclair || 0) * 0.9);
    if (renderer.domElement.width < 2) return;
    redim(); uTemps.value = temps.uTps.value = performance.now() / 1000; comU.uT.value = (comU.uT.value + 1) % 64;
    const ombres = renderer.shadowMap.autoUpdate;
    if (water.visible) { o.grains?.cacher(true); refleter(camera); o.grains?.cacher(false); renderer.shadowMap.autoUpdate = uMiroirOk.value ? false : ombres; }
    renderer.setRenderTarget(rtScene); renderer.render(scene, camera); renderer.shadowMap.autoUpdate = ombres;

    comU.uP.value.copy(camera.projectionMatrix); comU.uInvP.value.copy(camera.projectionMatrixInverse); comU.uInvV.value.copy(camera.matrixWorld);
    if (scene.fog) fus.uBr.value.set(scene.fog.near, scene.fog.far);
    s3.copy(camera.position).addScaledVector(soleil, 1000).project(camera);
    const face = camera.getWorldDirection(posA.clone()).dot(soleil); rayons.uSol.value.set(s3.x * 0.5 + 0.5, s3.y * 0.5 + 0.5, Math.max(0, Math.min(1, face * 2 - 0.2)));
    const ph = o.phares; rayons.uPh.value = ph ? ph.force : 0; if (ph) { rayons.uPhP.value.copy(ph.pos); rayons.uPhD.value.copy(ph.dir); }
    let n = 0; for (const c of o.voitures || []) if (c && c.visible && n < NV) { c.updateWorldMatrix(true, false); voitures[n++].copy(c.matrixWorld).invert(); } fus.uNb.value = n;

    vp.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse); grade.uPrev.value.copy(prevVP);
    grade.uFlou.value = o.flou && posA.distanceTo(camera.position) < 4 ? Math.min(2.5, 0.010 / Math.max(0.004, o.dt || 0.016)) : 0;
    prevVP.copy(vp); posA.copy(camera.position);

    const auto = renderer.autoClear; renderer.autoClear = false;
    tirer(aoMat, rtAO); tirer(flouMat, rtAO2); tirer(rayMat, rtRay); tirer(fusMat, rtFus);
    let src = rtFus; rtB.forEach((r, i) => { desc.tC.value = src.texture; desc.uPx.value.set(1 / src.width, 1 / src.height); desc.uSeuil.value = i ? 0 : 1.1; tirer(descMat, r); src = r; });
    tirer(finMat, null); renderer.autoClear = auto;
  }

  // Poussière : nuages doux au lieu des petits blocs.
  function poussiere(pointsMat, blocs) {
    blocs.visible = false;
    pointsMat.uniforms.tBruit = V(bruit); pointsMat.uniforms.uLum = lumPoudre; pointsMat.uniforms.uScale.value = 950;
    pointsMat.vertexShader = pointsMat.vertexShader.replace('varying float vA;', 'varying float vA; varying float vI;').replace('vC = color;', 'vC = color; vI = float(gl_VertexID);').replace('min(180.0', 'min(420.0');
    pointsMat.fragmentShader = `varying vec3 vC; varying float vA; varying float vI; uniform sampler2D tBruit; uniform float uLum;
      void main() { vec2 q = gl_PointCoord - 0.5; float d = length(q) * 2.0, n = texture2D(tBruit, gl_PointCoord * 0.22 + vec2(vI * 0.37, vI * 0.73)).b;
        float a = smoothstep(1.0, 0.1, d + (n - 0.5) * 1.3) * min(1.0, vA * 1.6); if (a < 0.01) discard;
        gl_FragColor = vec4(vC * uLum * (0.55 + 0.5 * n - q.y * 0.35), a); }`;
    pointsMat.needsUpdate = true;
  }
  return { brume, sol, matiere, decor, montagne, ciel, dessiner, poussiere, soleil };
}
