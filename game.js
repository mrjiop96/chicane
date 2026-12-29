import { PIECES, buildTrack, parsePieces, trackBounds, trackLength, checkTrack, trackSVG } from './pieces.js';
import { CAMPAIGN, CAMPAIGN_SIZE, NIVEAUX, OPEN_AT_START } from './campaign.js';
import { ecrireLien, lireLien } from './lien.js';
import { SAMPLES } from './audio-data.js';
import { creerMoteur, creerConduite, reglerMoteur, MOTEURS, bruit } from './moteur-son.js';
import { VOITURE } from './voiture3d.js';
import { DECOR } from './decor3d.js';
import { creerRendu } from './rendu.js';
import { ligneDeCourse, vitessesDeCourse } from './pilotes.js';
import { creerMeteo, METEO, ROUTE_SECHE } from './meteo.js';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';

// ═══════════════════════════════════════════════════════════════════════════
// RISK MAP — things that bite when you change them
// ═══════════════════════════════════════════════════════════════════════════
//
//   CAMERA (chase / high / cockpit)
//     - CAMERA_VIEWS preset values: pitchFollow/rollFollow signs are
//       counter-intuitive. Pitch sign: + means "look down". Roll sign: + means
//       "tilt right". If something looks inverted, flip the sign.
//     - Cockpit MUST keep speedPullback = 0, otherwise the car overtakes the
//       camera under acceleration.
//     - setCameraMode(true) flips controls.mouseButtons; setTool() and
//       enterTestMode() must call setCameraMode(false) to avoid sticky state.
//
//   ROAD
//     - splineSamples[i].y is what the car physics read. Smoothing changes
//       there directly affect car ride comfort. The Gaussian (SMOOTH_RADIUS=10)
//       is the current sweet spot.
//     - probeGround() INTERPOLATES between samples — do not switch back to
//       nearest-sample lookup or the car will judder.
//     - segmentTypes length must equal roadPoints.length when closed, or
//       roadPoints.length-1 when open. removeWaypointAt/insertWaypointAfter
//       enforce this; new code must too.
//
//   STORAGE
//     - Two modes (disk vs browser). isDiskMode() decides at runtime.
//     - Disk-mode index stores ONLY thumb + metadata in localStorage, full
//       circuit data lives on disk. The c.data field is undefined in disk mode.
//     - Always use loadUnifiedCircuits / saveCurrentCircuit / etc, not the
//       legacy loadStoredCircuits.
//     - barrierDist() = bord de route + 0,5 m ; la valeur des sauvegardes est ignorée.
//
//   UI WIRING (the bug-magnet)
//     - All addEventListener('click', ...) calls live inside wireUI() at the
//       bottom of the script, which runs after every DOM element + every
//       function is defined. NEVER add wires at the top level mid-script.
//     - $('xxx') returns null if id missing; use $$('xxx') for chain-safe calls.
//     - Escape key has TWO handlers (race-mode + edit-mode). Both check
//       _confirmActive first; keep that invariant.
//
//   UNDO/REDO
//     - beginUndoTransaction / commitUndoTransaction must wrap any action
//       that changes the persistent scene (sculpt, paint, road edit, etc).
//     - Mode-toggle / selection changes are NOT undoable (set _undoBaseline=null).
//
// ═══════════════════════════════════════════════════════════════════════════

// ────────── DOM HELPERS (must come first — used everywhere) ──────────
// Resolves an element by id. Returns null when missing (does not throw).
const $ = id => document.getElementById(id);

// Chainable safe wrapper: $$('id').on('click', fn) does nothing if id missing.
// Use when you'd otherwise write `const el = $('x'); if (el) el.addEventListener(...)`.
function $$(id) {
  const el = $(id);
  return {
    el,
    on(event, fn) { if (el) el.addEventListener(event, fn); return this; },
    text(v)       { if (el) el.textContent = v; return this; },
    val(v)        { if (el) el.value = v; return this; },
    show(display = '') { if (el) el.style.display = display; return this; },
    hide()        { if (el) el.style.display = 'none'; return this; },
    addClass(c)   { if (el) el.classList.add(c); return this; },
    removeClass(c){ if (el) el.classList.remove(c); return this; },
  };
}

// ────────── MAGIC STRINGS — central registry ──────────
const K = {
  storage: {
    circuits:    'terrain-editor:circuits',
    autosave:    'terrain-editor:autosave',
    diskIndex:   'terrain-editor:disk-index',
    quality:     'terrain-editor:quality',
    carStyle:    'terrain-editor:carStyle',
    carConfig:   'terrain-editor:carConfig',
    audio:       'terrain-editor:audio',
  },
  idb: {
    db:          'terrain-editor',
    dirHandle:   'circuitsDir',
  },
  cameraView: {
    chase:   'chase',
    high:    'high',
    cockpit: 'cockpit',
  },
};

// ────────── CONFIG ──────────
let TERRAIN_SIZE = 80;          // world units — changed by setTerrainSize()
const TERRAIN_RES  = 128;       // vertices per side (always 128x128)

// ────────── SCENE ──────────
const app = document.getElementById('app');
const scene = new THREE.Scene();
// Sky + atmosphere. The real sky dome + image-based lighting are built just
// below (after the renderer exists — the environment map needs it). The horizon
// tint drives the fog so distant terrain melts into the sky instead of black.
const SKY = { zenith: 0x7fb6d6, horizon: 0xfcdcb4, ground: 0xc9b58c };
scene.fog = new THREE.Fog(SKY.horizon, 80, 200);

const EDIT_FOV = 50;
const camera = new THREE.PerspectiveCamera(EDIT_FOV, window.innerWidth/window.innerHeight, 0.1, 500);
// Vue 3/4 plongeante : le terrain (TERRAIN_SIZE par défaut) remplit l'écran et
// reste centré, au lieu d'un petit carré perdu dans le ciel gris (cf. cadrage
// repris par resetCameraView). Distance ~74 sur un terrain de 80.
camera.position.set(34, 56, 34);

// Rendu des couleurs « neutre » (formule Khronos PBR Neutral) : l'ancien réglage
// cinéma assombrissait et salissait les teintes ; ici le rouge reste rouge.
THREE.ShaderChunk.tonemapping_pars_fragment = THREE.ShaderChunk.tonemapping_pars_fragment.replace(
  'vec3 CustomToneMapping( vec3 color ) { return color; }',
  `vec3 CustomToneMapping( vec3 color ) {
    color *= toneMappingExposure;
    float x = min(color.r, min(color.g, color.b));
    color -= x < 0.08 ? x - 6.25 * x * x : 0.04;
    float peak = max(color.r, max(color.g, color.b));
    if (peak < 0.76) return color;
    float np = 1.0 - 0.0576 / (peak + 0.24 - 0.76);
    color *= np / peak;
    return mix(color, vec3(np), 1.0 - 1.0 / (0.15 * (peak - np) + 1.0));
  }`);
// Navigateur sans accélération graphique : c'est le processeur qui dessine (~8 images/s).
// On allège au maximum et on explique au joueur comment la réactiver.
const NO_GPU = (() => {
  const gl = document.createElement('canvas').getContext('webgl2'); if (!gl) return false;
  const x = gl.getExtension('WEBGL_debug_renderer_info'), n = x ? gl.getParameter(x.UNMASKED_RENDERER_WEBGL) : '';
  gl.getExtension('WEBGL_lose_context')?.loseContext();
  return /basic render|swiftshader|llvmpipe|software/i.test(n);
})();
if (NO_GPU) document.getElementById('gpuNotice').hidden = false;
const renderer = new THREE.WebGLRenderer({ antialias: !NO_GPU, powerPreference: 'high-performance' });
// Cap à 1.5 (au lieu de 2) : sur écran haute densité, rendre en 2× quadruple
// quasiment la charge GPU pour un gain visuel minime. La résolution adaptative
// (voir _adaptiveResStep) ajuste ensuite finement selon le FPS réel.
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.CustomToneMapping;
renderer.toneMappingExposure = 1.0;
app.appendChild(renderer.domElement);

// Disable native context menu (we use right-click for sculpting)
renderer.domElement.addEventListener('contextmenu', e => e.preventDefault());

// ────────── SKY DOME + IMAGE-BASED LIGHTING ──────────
// Equirectangular vertical gradient (zenith → horizon → ground). Cheap: no
// skybox assets, no far-plane clipping. The same texture feeds scene.background
// AND, via PMREM, scene.environment — so the car body and water reflect the sky.
function buildSkyTexture({ zenith, horizon, ground }) {
  const hex = n => '#' + (n & 0xffffff).toString(16).padStart(6, '0');
  const c = document.createElement('canvas');
  c.width = 16; c.height = 256;
  const ctx = c.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, 0, 256);
  g.addColorStop(0.00, hex(zenith));
  g.addColorStop(0.30, hex(zenith));
  g.addColorStop(0.485, hex(horizon));   // bande chaude juste au-dessus de l'horizon
  g.addColorStop(0.50, hex(horizon));
  g.addColorStop(0.66, hex(ground));
  g.addColorStop(1.00, hex(ground));
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 16, 256);
  const t = new THREE.CanvasTexture(c);
  t.mapping = THREE.EquirectangularReflectionMapping;
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
let skyTexture = buildSkyTexture(SKY);
scene.background = skyTexture;
const _pmrem = new THREE.PMREMGenerator(renderer);
_pmrem.compileEquirectangularShader();
let _envRT = _pmrem.fromEquirectangular(skyTexture);
scene.environment = _envRT.texture;

// ╔══════════════════════════════════════════════════════════════════════════╗
// ║ ZONE: CAMERA CONTROLS                                                    ║
// ║ RISK MAP: see CAMERA section at top of file                              ║
// ║ Touches: OrbitControls (edit mode), updateChaseCamera (race mode),       ║
// ║          mode-toggle on Shift, view presets, anti-clip                   ║
// ║ Self-checks: "Camera" zone                                               ║
// ╚══════════════════════════════════════════════════════════════════════════╝
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.target.set(0, 0, 0);
// Mouse buttons are hijacked for sculpting; modifier keys + left button
// drive the camera instead (see setCameraModifiers below).
controls.mouseButtons = {
  LEFT: null,
  MIDDLE: THREE.MOUSE.ROTATE,
  RIGHT: null,
};
controls.touches = { ONE: null, TWO: THREE.TOUCH.DOLLY_PAN };
controls.minDistance = 10;
controls.maxDistance = 200;
controls.maxPolarAngle = Math.PI * 0.49;
// Make panning move parallel to the ground (more intuitive than the default
// "parallel to camera" mode, which lifts the target above the terrain)
controls.screenSpacePanning = false;
controls.panSpeed = 1.2;
controls.rotateSpeed = 1.0;

// Modifier-key camera control: hold Space to rotate, hold Shift to pan,
// using left mouse button. This works on laptops without a 3-button mouse.
function setCameraModifiers(mode) {
  // mode: 'pan' | 'off'
  if (mode === 'pan') {
    // Camera mode: both mouse buttons pan the view. Rotation is on the
    // middle mouse button (wheel pressed) — same as the rest of the time.
    controls.mouseButtons.LEFT  = THREE.MOUSE.PAN;
    controls.mouseButtons.RIGHT = THREE.MOUSE.PAN;
  } else {
    controls.mouseButtons.LEFT  = null;
    controls.mouseButtons.RIGHT = null;
  }
}

// Toggle camera mode: press Shift to activate "camera mode" (left-click drags
// the view instead of using the active tool). Press Shift again to exit.
// Middle mouse + wheel keep working at all times regardless.
let _cameraModeActive = false;
function setCameraMode(on) {
  _cameraModeActive = on;
  setCameraModifiers(on ? 'pan' : 'off');
  renderer.domElement.style.cursor = on ? 'move' : '';
  // Visual indicator at the top of the canvas
  const ind = $('cameraModeIndicator');
  if (ind) ind.style.display = on ? 'flex' : 'none';
}

window.addEventListener('keydown', e => {
  if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
  if (state.testMode) return;
  // Shift key (any: left or right) toggles camera mode. We use keydown +
  // !repeat so holding it down doesn't flap.
  if (state.tool === 'blocks') return;
  if (e.key === 'Shift' && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
    setCameraMode(!_cameraModeActive);
    e.preventDefault();
  }
});
// If the user Alt-Tabs out, leave the toggle as-is so they come back to the
// same state. (No reset on blur this time.)

// Arrow-keys panning: move the camera target across the terrain plane,
// relative to the camera's facing direction.
function panCameraTarget(dx, dz) {
  // dx = right (+) / left (-), dz = forward (+) / back (-) from camera's POV
  const fwd = new THREE.Vector3();
  camera.getWorldDirection(fwd);
  fwd.y = 0; fwd.normalize();
  const right = new THREE.Vector3(fwd.z, 0, -fwd.x); // 90° CW from fwd in XZ
  const offset = right.multiplyScalar(dx).add(fwd.multiplyScalar(dz));
  controls.target.add(offset);
  camera.position.add(offset);
}

// Recenter the camera on the terrain (touch F)
function resetCameraView() {
  controls.target.set(0, 0, 0);
  camera.position.set(34, 56, 34); // même cadrage 3/4 que la vue initiale
  camera.lookAt(0, 0, 0);
}

// (Camera mode is now hold-Shift: keydown activates, keyup/blur deactivates.)

// ────────── LIGHTING ──────────
// Sky ambient is now partly carried by scene.environment (the sky env map), so
// the hemisphere light is eased back a touch to avoid washing the terrain out.
const hemi = new THREE.HemisphereLight(0xcfe0f5, 0x35301f, 0.42);
scene.add(hemi);

const sun = new THREE.DirectionalLight(0xfff1d0, 1.55);
sun.position.set(40, 60, 25);
sun.castShadow = true;
sun.shadow.mapSize.set(1024, 1024);
const d = 80;
sun.shadow.camera.left   = -d;
sun.shadow.camera.right  =  d;
sun.shadow.camera.top    =  d;
sun.shadow.camera.bottom = -d;
sun.shadow.camera.near = 1;
sun.shadow.camera.far  = 250;
sun.shadow.bias = -0.00012;
sun.shadow.normalBias = 0.04;
scene.add(sun);

// Subtle fill light
const fill = new THREE.DirectionalLight(0x7aa5ff, 0.3);
fill.position.set(-30, 20, -30);
scene.add(fill);

// ╔══════════════════════════════════════════════════════════════════════════╗
// ║ ZONE: TIME OF DAY (moment de la journée)                                 ║
// ║ 5 ambiances choisies AVANT de lancer un circuit. Chaque preset pilote    ║
// ║ le dégradé du ciel (+ env map + reflets), le brouillard, la lumière clé  ║
// ║ (soleil ou lune), l'hémisphérique, le fill, l'exposition, les étoiles,   ║
// ║ la lune et l'intensité des phares. applyTimeOfDay(key) applique le tout. ║
// ╚══════════════════════════════════════════════════════════════════════════╝
const TIME_OF_DAY = {
  aube: {
    name: 'Aube', emoji: '🌅',
    sky:  { zenith: 0x7d9acb, horizon: 0xffd0b0, ground: 0x8a7a70 },
    fog:  [0.22, 1.7],
    sun:  { color: 0xffc79a, intensity: 2.5, pos: [62, 34, 36] },
    hemi: { sky: 0xe6d6ea, ground: 0x9a8568, intensity: 1.45 },
    fill: { color: 0x88a6d6, intensity: 0.22 },
    exposure: 1.06, stars: 0.25, moon: 0, headlights: 0.35, lamp: 0,
  },
  jour: {
    name: 'Plein jour', emoji: '☀️',
    sky:  { zenith: 0x7fb6d6, horizon: 0xfcdcb4, ground: 0xc9b58c },
    fog:  [0.22, 1.75],
    sun:  { color: 0xffd8a8, intensity: 2.7, pos: [58, 42, -30] },
    hemi: { sky: 0xcfe0ee, ground: 0xb9a27a, intensity: 2.1 },
    fill: { color: 0xa9b8ff, intensity: 0.35 },
    exposure: 1.0, stars: 0, moon: 0, headlights: 0, lamp: 0,
  },
  coucher: {
    name: 'Coucher de soleil', emoji: '🌇',
    sky:  { zenith: 0x5a78b4, horizon: 0xffb27c, ground: 0x6e5238 },
    fog:  [0.22, 1.7],
    sun:  { color: 0xffa868, intensity: 2.7, pos: [72, 30, -22] },
    hemi: { sky: 0xf0cdb8, ground: 0x94704e, intensity: 1.4 },
    fill: { color: 0x9a6abf, intensity: 0.24 },
    exposure: 1.04, stars: 0.18, moon: 0, headlights: 0.40, lamp: 0.35,
  },
  crepuscule: {
    name: 'Crépuscule', emoji: '🌆',
    sky:  { zenith: 0x1d2348, horizon: 0x6a5a92, ground: 0x342f48 },
    fog:  [0.25, 1.7],
    sun:  { color: 0xc3b8f0, intensity: 1.5, pos: [-52, 32, -30] },
    hemi: { sky: 0xa9a6de, ground: 0x5c5070, intensity: 1.25 },
    fill: { color: 0x5566a0, intensity: 0.20 },
    exposure: 1.10, stars: 0.6, moon: 0.5, headlights: 0.85, lamp: 0.8,
  },
  nuit: {
    name: 'Nuit étoilée', emoji: '🌙',
    sky:  { zenith: 0x070b1a, horizon: 0x162038, ground: 0x0c0f1a },
    fog:  [0.25, 1.7],
    sun:  { color: 0xaec4f5, intensity: 1.15, pos: [-30, 55, 20] }, // clair de lune
    hemi: { sky: 0x6d84bd, ground: 0x2b3350, intensity: 0.95 },
    fill: { color: 0x35507a, intensity: 0.12 },
    exposure: 1.22, stars: 1.0, moon: 1.0, headlights: 1.0, lamp: 1.0,
  },
};

// ── Étoiles : nuage de points sur une sphère unité, mis à l'échelle + recentré
// sur la caméra chaque frame (effet « ciel à l'infini »). Visible/opacité selon
// le preset. depthWrite off → pas de z-fight ; le terrain les occulte en bas.
let starField = null;
{
  const N = 1400;
  const pos = new Float32Array(N * 3);
  for (let i = 0; i < N; i++) {
    const u = Math.random(), v = Math.random();
    const theta = 2 * Math.PI * u;
    const phi = Math.acos(2 * v - 1);
    const r = 1;
    pos[i*3]   = r * Math.sin(phi) * Math.cos(theta);
    pos[i*3+1] = Math.abs(r * Math.cos(phi)) * 0.9 + 0.05; // biais hémisphère haut
    pos[i*3+2] = r * Math.sin(phi) * Math.sin(theta);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const m = new THREE.PointsMaterial({
    color: 0xffffff, size: 1.7, sizeAttenuation: false,
    transparent: true, opacity: 0, depthWrite: false, fog: false,
  });
  starField = new THREE.Points(g, m);
  starField.visible = false;
  starField.frustumCulled = false;
  scene.add(starField);
}

// ── Lune : disque émissif + halo additif. Direction fixe dans le ciel,
// repositionnée à grande distance de la caméra chaque frame.
let moonGroup = null;
const _moonDir = new THREE.Vector3(-0.45, 0.6, 0.4).normalize();
{
  moonGroup = new THREE.Group();
  const disc = new THREE.Mesh(
    new THREE.SphereGeometry(1, 24, 16),
    new THREE.MeshBasicMaterial({ color: 0xeef0ff, fog: false, transparent: true, opacity: 1 })
  );
  const glow = new THREE.Mesh(
    new THREE.SphereGeometry(1.9, 24, 16),
    new THREE.MeshBasicMaterial({ color: 0xaec3ee, fog: false, transparent: true, opacity: 0.22, blending: THREE.AdditiveBlending, depthWrite: false })
  );
  moonGroup.add(glow); moonGroup.add(disc);
  moonGroup.visible = false;
  scene.add(moonGroup);
}

// ── Phares fonctionnels : 2 spots (gauche/droite) suivant la voiture, allumés
// la nuit / au crépuscule (intensité pilotée par le preset). decay 0 → faisceau
// stylisé net (cohérent avec l'échelle d'intensité des lumières directionnelles).
function _makeHeadlight() {
  const s = new THREE.SpotLight(0xfff2cc, 0, 52, 0.42, 0.55, 0);
  s.castShadow = false;
  scene.add(s); scene.add(s.target);
  return s;
}
const headlightL = _makeHeadlight();
const headlightR = _makeHeadlight();
let _todHeadlights = 0;

// Phares/feux des ADVERSAIRES : on booste l'émissif de leurs matériaux la nuit
// (cheap — pas de vraies lumières projetées, juste les phares qui « brillent »).
function setCarLights(group, factor) {
  const ud = group && group.userData;
  if (!ud) return;
  if (ud.headMat) ud.headMat.emissiveIntensity = 0.7 + (factor || 0) * 2.4;
  if (ud.tailMat) ud.tailMat.emissiveIntensity = 0.7 + (factor || 0) * 1.6;
}
function updateOpponentLights() {
  for (const ai of aiState.cars) if (ai.group && ai.group.visible) setCarLights(ai.group, _todHeadlights);
  for (const id in multi.remotes) setCarLights(multi.remotes[id].group, _todHeadlights);
}

// ── Lampadaires : pool de PointLights réutilisées, assignées aux luminaires les
// plus proches de la voiture la nuit/au crépuscule (évite 1 light par objet). ──
const LAMP_POOL = 12;
const lampLights = [];
for (let i = 0; i < LAMP_POOL; i++) {
  const pl = new THREE.PointLight(0xffdfa0, 0, 24, 1.4);
  pl.castShadow = false; pl.visible = false;
  scene.add(pl);
  lampLights.push(pl);
}
let _todLampFactor = 0;   // 0 le jour, >0 la nuit / au crépuscule

function updateLampLights() {
  const spec = multi.active && multi.isSpectator;
  const active = _todLampFactor > 0 && (state.testMode || spec);
  if (!active) { for (const pl of lampLights) { pl.visible = false; pl.intensity = 0; } return; }
  const cx = spec ? camera.position.x : car.position.x, cz = spec ? camera.position.z : car.position.z;
  const lamps = [];
  for (const o of objectInstances) {
    if (o.type !== 'lamp') continue;
    const dx = o.x - cx, dz = o.z - cz;
    lamps.push({ o, d2: dx * dx + dz * dz });
  }
  lamps.sort((a, b) => a.d2 - b.d2);
  for (let i = 0; i < LAMP_POOL; i++) {
    const pl = lampLights[i];
    const e = lamps[i];
    if (!e) { pl.visible = false; pl.intensity = 0; continue; }
    const gY = sampleTerrainHeight(e.o.x, e.o.z);
    // Position réelle de l'ampoule : bout du bras (0.64) + hauteur (2.84), tourné
    // par rotY → la lumière est au-dessus de la piste, pas sur le mât.
    const th = e.o.rotY || 0, ax = 0.64 * e.o.scale, ay = 2.84 * e.o.scale;
    pl.position.set(e.o.x + ax * Math.cos(th), gY + ay, e.o.z - ax * Math.sin(th));
    pl.distance = 26 * e.o.scale;
    pl.intensity = 3.0 * _todLampFactor;
    pl.visible = true;
  }
}

// Met à jour la position/cible/intensité des phares (monde, indépendant de
// l'échelle de la voiture). Ne dépend PAS de la visibilité du mesh → fonctionne
// aussi en vue cockpit (où la voiture est masquée).
function updateHeadlights() {
  const on = _todHeadlights > 0 && state.testMode && car.group;
  const inten = _todHeadlights * 3.4;
  const fx = Math.sin(car.heading), fz = Math.cos(car.heading);
  const rx = Math.cos(car.heading), rz = -Math.sin(car.heading);
  const by = car.position.y;
  for (const [side, L] of [[-1, headlightL], [1, headlightR]]) {
    L.intensity = on ? inten : 0;
    if (!on) continue;
    const ox = car.position.x + fx * 1.2 + rx * side * 0.55;
    const oz = car.position.z + fz * 1.2 + rz * side * 0.55;
    L.position.set(ox, by + 0.8, oz);
    L.target.position.set(car.position.x + fx * 15 + rx * side * 0.4, by - 0.3, car.position.z + fz * 15 + rz * side * 0.4);
    L.target.updateMatrixWorld();
  }
}

// Étoiles + lune « à l'infini » : suivent la caméra chaque frame.
// L'ombre portée ne couvre que ±80 m : elle suit la voiture (ou le centre de vue
// de l'éditeur), calée sur la grille de la carte d'ombre pour ne pas scintiller.
const _sunDir = new THREE.Vector3(40, 60, 25);
function updateSunShadow() {
  const race = state.testMode;
  const r = race ? (RENDU ? 62 : 46) : Math.min(170, TERRAIN_SIZE * 0.62);
  const cam = sun.shadow.camera;
  if (cam.right !== r) {
    cam.left = cam.bottom = -r; cam.right = cam.top = r;
    cam.far = 420; cam.updateProjectionMatrix();
  }
  const f = race ? car.position : controls.target;
  const q = (2 * r) / sun.shadow.mapSize.x * 4;
  const x = Math.round(f.x / q) * q, z = Math.round(f.z / q) * q;
  sun.target.position.set(x, 0, z);
  sun.position.copy(_sunDir).normalize().multiplyScalar(180).add(sun.target.position);
  sun.target.updateMatrixWorld();
}
function updateSkyDynamic() {
  const far = camera.far || 400;
  if (starField && starField.visible) {
    starField.position.copy(camera.position);
    starField.scale.setScalar(far * 0.85);
  }
  if (moonGroup && moonGroup.visible) {
    const dist = far * 0.7;
    moonGroup.position.copy(camera.position).addScaledVector(_moonDir, dist);
    moonGroup.scale.setScalar(dist * 0.05);
  }
}

// Applique un moment de la journée (clé de TIME_OF_DAY). Reconstruit le ciel +
// l'env map, le brouillard, et règle toutes les lumières + exposition.
function applyTimeOfDay(key) {
  // hasOwnProperty : une clé reçue du réseau (« constructor »…) ne doit pas passer.
  const known = typeof key === 'string' && Object.prototype.hasOwnProperty.call(TIME_OF_DAY, key);
  const p = known ? TIME_OF_DAY[key] : TIME_OF_DAY.jour;
  state.timeOfDay = known ? key : 'jour';

  // Ciel (dégradé) + reflets (env map PMREM)
  SKY.zenith = p.sky.zenith; SKY.horizon = p.sky.horizon; SKY.ground = p.sky.ground;
  if (skyTexture && !RENDU) skyTexture.dispose();
  const W = METEO[(state.testMode && state.meteo) || 'sec'] || METEO.sec;      // météo : en course seulement
  const teinte = W.teinte && !RENDU ? new THREE.Color(W.teinte).multiplyScalar(p.moon > 0.9 ? 0.18 : p.moon > 0 ? 0.6 : 1) : null;
  if (teinte) for (const k of ['zenith', 'horizon', 'ground']) SKY[k] = new THREE.Color(SKY[k]).lerp(teinte, k === 'horizon' ? 0.92 : W.gris).getHex();
  skyTexture = RENDU ? RENDU.ciel(p, W) : buildSkyTexture(SKY);
  scene.background = skyTexture;
  if (_envRT) _envRT.dispose();
  _envRT = _pmrem.fromEquirectangular(skyTexture);
  scene.environment = _envRT.texture;
  if (typeof _gpScene !== 'undefined' && _gpScene) _gpScene.environment = scene.environment;

  // Brouillard (couleur de l'horizon, distances proportionnelles à la map)
  const sz = (typeof TERRAIN_SIZE !== 'undefined') ? TERRAIN_SIZE : 80;
  scene.fog = new THREE.Fog(SKY.horizon, sz * p.fog[0], sz * p.fog[1]);
  if (RENDU) scene.fog.color.copy(RENDU.brume);
  if (W.brume) { scene.fog.near = sz * W.brume[0]; scene.fog.far = sz * W.brume[1]; }
  if (METEO_FX) { METEO_FX.choisir(state.testMode ? state.meteo : 'sec'); }

  // Lumière clé (soleil le jour / lune la nuit)
  sun.color.setHex(p.sun.color);
  sun.intensity = p.sun.intensity;
  _sunDir.set(p.sun.pos[0], p.sun.pos[1], p.sun.pos[2]);
  // Hémisphérique + fill
  hemi.color.setHex(p.hemi.sky);
  hemi.groundColor.setHex(p.hemi.ground);
  hemi.intensity = p.hemi.intensity;
  fill.color.setHex(p.fill.color);
  fill.intensity = p.fill.intensity;
  // Exposition
  renderer.toneMappingExposure = p.exposure;
  if (RENDU) { hemi.intensity *= 0.36; fill.intensity *= 0.4; sun.intensity *= 1.55 * (W.soleil ?? 1); hemi.intensity *= W.gris ? 1.5 : 1; }   // le ciel éclaire à leur place
  else if (W.gris) { const gris = new THREE.Color(W.teinte).lerp(new THREE.Color(0xffffff), 0.35); sun.intensity *= 0.3 + W.soleil * 0.8; sun.color.lerp(gris, 0.6); hemi.color.lerp(gris, 0.7); hemi.groundColor.lerp(gris, 0.5); fill.color.lerp(gris, 0.8); fill.intensity *= 0.6; hemi.intensity *= W.blanc ? 1.15 : 1.9; }
  _particleLum.value = RENDU ? 1 : (p.moon > 0.9 ? 0.3 : p.moon > 0 ? 0.7 : 1) * (W.gris ? 0.85 : 1);
  if (!RENDU) solMeteo(W);
  _expo = renderer.toneMappingExposure;

  // Étoiles / lune / phares
  if (starField) { starField.visible = p.stars > 0 && !(W && W.gris); starField.material.opacity = p.stars; }
  if (moonGroup) {
    moonGroup.visible = p.moon > 0 && !(W && W.gris);
    moonGroup.children[1].material.opacity = p.moon;            // disque
    moonGroup.children[0].material.opacity = 0.22 * p.moon;     // halo
  }
  if (typeof tintBackdrop === 'function') tintBackdrop(p, teinte);
  _todHeadlights = W && W.gris ? Math.max(p.headlights, 0.45) : p.headlights;      // phares allumés par mauvais temps
  _todLampFactor = p.lamp || 0;
  updateSkyDynamic();
}

// ────────── TERRAIN ──────────
let geo = new THREE.PlaneGeometry(TERRAIN_SIZE, TERRAIN_SIZE, TERRAIN_RES - 1, TERRAIN_RES - 1);
geo.rotateX(-Math.PI / 2);

// Initial vertex colors (grass green) — kept for GLB export readability.
// The actual surface mix is tracked in `weights1` and `weights2` attributes
// (two vec3, one slot per surface), which is what the shader reads.
const vertCount = geo.attributes.position.count;
const colors = new Float32Array(vertCount * 3);
const weights1 = new Float32Array(vertCount * 3); // x=grass, y=dirt,  z=snow
const weights2 = new Float32Array(vertCount * 3); // x=road,  y=sand,  z=stone
for (let i = 0; i < vertCount; i++) {
  colors[i*3]   = 0.45;
  colors[i*3+1] = 0.62;
  colors[i*3+2] = 0.28;
  weights1[i*3] = 1; // grass at 100%
}
geo.setAttribute('color',    new THREE.BufferAttribute(colors,   3));
geo.setAttribute('weights1', new THREE.BufferAttribute(weights1, 3));
geo.setAttribute('weights2', new THREE.BufferAttribute(weights2, 3));

// Heightmap mirror representing the terrain BEFORE the road's auto-flatten pass.
// Sculpt/flatten edit BOTH this buffer and the live posAttr. rebuildRoad()
// restores live posAttr from this buffer then flattens locally under the ribbon,
// so removing or moving the road brings the natural relief back.
let naturalHeights = new Float32Array(vertCount);

const terrainMat = new THREE.MeshStandardMaterial({
  vertexColors: true,
  flatShading: true,       // grandes facettes, comme l'affiche
  roughness: 0.95,
  metalness: 0.0,
  // Terrain keeps its hand-tuned procedural-texture look — opt it out of the
  // sky environment map so adding scene.environment doesn't shift its shading.
  envMapIntensity: 0,
});

// ────────── PROCEDURAL SURFACE TEXTURES ──────────
// Generate 6 small canvas textures, then mix them in the fragment shader based
// on how close each vertex color is to its surface palette entry.
// ── Style visuel du circuit (3 directions comparables via Tweaks) ──
// Chaque style pilote la palette des textures de sol + les couleurs route /
// marquages / vibreurs (kerbs). Changé à chaud par applyCircuitStyle()
// (redessine les canvases + reconstruit la route). Persisté en localStorage.
const CIRCUIT_STYLES = {
  affiche: {
    name: 'Affiche', emoji: '🌄', tag: 'Facettes et lumière dorée',
    grass: { bg: '#a3b866', lo: [154,174,88],  hi: [170,188,108]  },
    dirt:  { bg: '#b08a58', lo: [166,130,82],  hi: [186,148,98]  },
    snow:  { bg: '#f4efe8' },
    sand:  { bg: '#e6c48a', lo: [222,188,130], hi: [238,206,152] },
    stone: { bg: '#a8917a', lo: [156,134,112], hi: [180,158,134] },
    road:  { bg: '#5b5652', lo: 80, hi: 100 },
    asphalt: 0x8d8781, dash: 0xa9a297, edge: 0xe6ddd0,
    kerb: [0xd44d3e, 0xf0e8dc], kerbOn: true,
  },
  naturel: {
    name: 'Naturel', emoji: '🌿', tag: 'Propre et lisible',
    grass: { bg: '#5f9a39', lo: [70,124,50],  hi: [142,198,98]  },
    dirt:  { bg: '#7a5536', lo: [120,86,54],  hi: [172,128,86]  },
    snow:  { bg: '#eceff7' },
    sand:  { bg: '#dcc07f', lo: [150,124,72], hi: [232,206,150] },
    stone: { bg: '#8d939c', lo: [120,124,132],hi: [176,182,192] },
    road:  { bg: '#45474f', lo: 60, hi: 130 },
    asphalt: 0x393b42, dash: 0xffffff, edge: 0xffffff,
    kerb: [0xd33a2c, 0xf2f4f8], kerbOn: true,
  },
  vif: {
    name: 'Vif', emoji: '🌈', tag: 'Couleurs punchy',
    grass: { bg: '#57b32c', lo: [58,150,30],  hi: [168,228,96]  },
    dirt:  { bg: '#9a6533', lo: [138,92,52],  hi: [196,146,92]  },
    snow:  { bg: '#f3f6ff' },
    sand:  { bg: '#f0cd72', lo: [196,160,80], hi: [255,228,150] },
    stone: { bg: '#9aa1ad', lo: [128,134,144],hi: [188,196,208] },
    road:  { bg: '#4a4e59', lo: 66, hi: 150 },
    asphalt: 0x3c3f48, dash: 0xffe23a, edge: 0xffffff,
    kerb: [0xe23b2e, 0xf6f7fb], kerbOn: true,
  },
  arcade: {
    name: 'Arcade', emoji: '🍭', tag: 'Saturé façon jouet',
    grass: { bg: '#52c838', lo: [44,170,40],  hi: [150,242,100] },
    dirt:  { bg: '#b5743a', lo: [160,104,58], hi: [220,160,100] },
    snow:  { bg: '#f7f9ff' },
    sand:  { bg: '#ffd76b', lo: [220,176,80], hi: [255,238,160] },
    stone: { bg: '#aab0bd', lo: [140,146,158],hi: [206,214,226] },
    road:  { bg: '#50535f', lo: 72, hi: 160 },
    asphalt: 0x474a52, dash: 0xffd23a, edge: 0xffffff,
    kerb: [0xff4438, 0xffffff], kerbOn: true,
  },
};
const DEFAULT_CIRCUIT_STYLE = 'affiche';   // style par défaut ; modifiable dans le panneau Direction visuelle
function loadCircuitStyle() {
  try { const k = localStorage.getItem('terrain-editor:circuitStyle'); if (k && CIRCUIT_STYLES[k]) return k; } catch (_) {}
  return DEFAULT_CIRCUIT_STYLE;
}
let circuitStyleKey = loadCircuitStyle();
let showKerbs = (() => { try { return localStorage.getItem('terrain-editor:showKerbs') !== '0'; } catch (_) { return true; } })();
function circuitStyle() { return CIRCUIT_STYLES[circuitStyleKey] || CIRCUIT_STYLES[DEFAULT_CIRCUIT_STYLE]; }

function makeTex(generator, size = 256) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  t._canvas = c; t._gen = generator;   // redessinable selon le style courant
  return t;
}
function _redrawTex(t) { t._gen(t._canvas.getContext('2d'), t._canvas.width, circuitStyle()); t.needsUpdate = true; }
// Interpole deux couleurs [r,g,b] et renvoie une chaîne rgb() (grain coloré).
const _lerp3 = (a, b, t) => `rgb(${(a[0]+(b[0]-a[0])*t)|0},${(a[1]+(b[1]-a[1])*t)|0},${(a[2]+(b[2]-a[2])*t)|0})`;

const texGrass = makeTex((g, s, P) => {
  g.fillStyle = P.grass.bg; g.fillRect(0, 0, s, s);
  for (let i = 0; i < 8000; i++) {
    g.fillStyle = _lerp3(P.grass.lo, P.grass.hi, Math.random());
    g.fillRect(Math.random()*s, Math.random()*s, 1, 1 + Math.random()*2);
  }
});
const texDirt = makeTex((g, s, P) => {
  g.fillStyle = P.dirt.bg; g.fillRect(0, 0, s, s);
  for (let i = 0; i < 2600; i++) {
    g.fillStyle = _lerp3(P.dirt.lo, P.dirt.hi, Math.random());
    g.beginPath(); g.arc(Math.random()*s, Math.random()*s, Math.random()*2 + 0.5, 0, 6.283); g.fill();
  }
});
const texSnow = makeTex((g, s, P) => {
  g.fillStyle = P.snow.bg; g.fillRect(0, 0, s, s);
  for (let i = 0; i < 200; i++) {
    g.fillStyle = `rgba(180,200,230,${0.12 + Math.random()*0.22})`;
    g.beginPath(); g.arc(Math.random()*s, Math.random()*s, Math.random()*6 + 2, 0, 6.283); g.fill();
  }
  for (let i = 0; i < 4000; i++) {
    const v = 224 + (Math.random()*31)|0;
    g.fillStyle = `rgba(${v},${v},255,${0.3 + Math.random()*0.5})`;
    g.fillRect(Math.random()*s, Math.random()*s, 1, 1);
  }
});
const texRoad = makeTex((g, s, P) => {
  g.fillStyle = P.road.bg; g.fillRect(0, 0, s, s);
  for (let i = 0; i < 6000; i++) {
    const sh = (P.road.lo + Math.random()*(P.road.hi - P.road.lo))|0;
    g.fillStyle = `rgba(${sh},${sh},${sh+5},${0.4+Math.random()*0.5})`;
    g.fillRect(Math.random()*s, Math.random()*s, 1, 1);
  }
});
const texSand = makeTex((g, s, P) => {
  g.fillStyle = P.sand.bg; g.fillRect(0, 0, s, s);
  for (let i = 0; i < 9000; i++) {
    g.fillStyle = _lerp3(P.sand.lo, P.sand.hi, Math.random());
    g.fillRect(Math.random()*s, Math.random()*s, 1, 1);
  }
});
const texStone = makeTex((g, s, P) => {
  g.fillStyle = P.stone.bg; g.fillRect(0, 0, s, s);
  g.strokeStyle = 'rgba(50,50,60,0.42)';
  for (let i = 0; i < 35; i++) {
    g.beginPath();
    let x = Math.random()*s, y = Math.random()*s;
    g.moveTo(x, y);
    for (let j = 0; j < 6; j++) { x += (Math.random()-0.5)*35; y += (Math.random()-0.5)*35; g.lineTo(x, y); }
    g.lineWidth = Math.random()*1.5 + 0.4; g.stroke();
  }
  for (let i = 0; i < 2600; i++) {
    g.fillStyle = _lerp3(P.stone.lo, P.stone.hi, Math.random());
    g.fillRect(Math.random()*s, Math.random()*s, 1, 1);
  }
});

// (Re)dessine les 6 textures de sol selon le style visuel courant.
function paintSurfaceTextures() {
  _redrawTex(texGrass); _redrawTex(texDirt); _redrawTex(texSnow);
  _redrawTex(texRoad);  _redrawTex(texSand); _redrawTex(texStone);
}
paintSurfaceTextures();

// Change le style visuel du circuit à chaud : re-teinte le sol + reconstruit
// la route (asphalte, marquages, vibreurs). Appelé par le panneau Tweaks.
function applyCircuitStyle(key) {
  if (CIRCUIT_STYLES[key]) circuitStyleKey = key;
  try { localStorage.setItem('terrain-editor:circuitStyle', circuitStyleKey); } catch (_) {}
  paintSurfaceTextures();
  if (typeof rebuildRoad === 'function') rebuildRoad();
}

// Rendu « Réaliste » (rendu.js) : choisi dans Options > Image, ou forcé par ?rendu=realiste / affiche. null = style Affiche.
let _expo = 1;
const _particleLum = { value: 1 };      // la fumée s'assombrit avec le jour
let RENDU = null, METEO_FX = null, _eclair = 0;
// Style Affiche : neige posée sur tout ce qui regarde le ciel, sol foncé et luisant sous la pluie.
const _solU = { uBlancA: { value: 0 }, uEauA: { value: 0 } };
function solMeteo(W) {
  _solU.uBlancA.value = W.blanc || 0; _solU.uEauA.value = W.mouille || 0;
  if (!W.blanc && !W.mouille) return;
  const autos = new Set([car.group, ghost.group, ...aiState.cars.map(a => a.group)]);
  const voir = o => {
    if (autos.has(o)) return;
    for (const m of o.isMesh ? [].concat(o.material) : []) {
      if (!m.isMeshStandardMaterial || m.userData.meteo) continue;
      m.userData.meteo = true;
      const sol = roadMesh && o === roadMesh ? '0.42' : '0.86';       // la piste reste lisible sous la neige
      const avant = m.onBeforeCompile, cle = m.customProgramCacheKey();
      m.onBeforeCompile = (sh, r) => {
        avant.call(m, sh, r); Object.assign(sh.uniforms, _solU);
        sh.fragmentShader = 'uniform float uBlancA, uEauA;\n' + sh.fragmentShader.replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
          { float haut = dot(normal, normalize((viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz));
            diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.86, 0.90, 0.96), uBlancA * ${sol} * smoothstep(0.25, 0.65, haut));
            float eau = uEauA * smoothstep(0.5, 0.9, haut); diffuseColor.rgb *= 1.0 - 0.38 * eau; roughnessFactor = mix(roughnessFactor, 0.32, eau * 0.8); }`);
      };
      m.customProgramCacheKey = () => 'meteo' + sol + '|' + cle; m.needsUpdate = true;
    }
    o.children.forEach(voir);
  };
  voir(scene);
}
const METEO_FORCEE = (() => { const k = new URLSearchParams(location.search).get('meteo'); return Object.prototype.hasOwnProperty.call(METEO, k) ? k : null; })();      // ?meteo=neige : pour les essais
// Météo de la course en cours ('sec' ailleurs : éditeur, multi, style Affiche).
function meteoCourse() { return state.testMode && !multi.active ? state.meteo : 'sec'; }
const VEUT_REALISTE = !NO_GPU && (() => {
  let v = new URLSearchParams(location.search).get('rendu');
  if (!v) try { v = localStorage.getItem('terrain-editor:rendu'); } catch (_) {}
  return v === 'realiste';
})();

// Inject a texture-blending pass into the terrain's standard material.
// The vertex color (set by the paint tool) is decoded into per-surface weights,
// then we blend the 6 textures by those weights — so painting and texturing share
// the same underlying data.
// Shader injection function — sets up the surface-texture blend used by the
// terrain. Reused for tunnel covers so they share the exact terrain look.
function injectSurfaceShader(mat) {
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.tGrass = { value: texGrass };
    shader.uniforms.tDirt  = { value: texDirt  };
    shader.uniforms.tSnow  = { value: texSnow  };
    shader.uniforms.tRoad  = { value: texRoad  };
    shader.uniforms.tSand  = { value: texSand  };
    shader.uniforms.tStone = { value: texStone };
    shader.uniforms.texScale = { value: 0.28 };

    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `
        #include <common>
        attribute vec3 weights1;
        attribute vec3 weights2;
        varying vec3 vW1;
        varying vec3 vW2;
        varying vec3 vWorldPos;
        flat varying float vFace;          // une nuance par triangle
      `)
      .replace('#include <worldpos_vertex>', `
        #include <worldpos_vertex>
        vWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
        vFace = fract(sin(dot(floor(position.xz * 3.0), vec2(12.9898, 78.233))) * 43758.5453);
        vW1 = weights1;
        vW2 = weights2;
      `);

    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `
        #include <common>
        flat varying float vFace;
        varying vec3 vWorldPos;
        varying vec3 vW1;
        varying vec3 vW2;
        uniform sampler2D tGrass, tDirt, tSnow, tRoad, tSand, tStone;
        uniform float texScale;
      `)
      .replace('#include <color_fragment>', `
        vec2 uv2 = vWorldPos.xz * texScale;
        vec3 blended =
          texture2D(tGrass, uv2).rgb * vW1.x +
          texture2D(tDirt,  uv2).rgb * vW1.y +
          texture2D(tSnow,  uv2).rgb * vW1.z +
          texture2D(tRoad,  uv2).rgb * vW2.x +
          texture2D(tSand,  uv2).rgb * vW2.y +
          texture2D(tStone, uv2).rgb * vW2.z;
        float big = sin(vWorldPos.x * 0.045 + 1.7) * sin(vWorldPos.z * 0.038) + 0.5 * sin(vWorldPos.x * 0.11 + vWorldPos.z * 0.09);
        diffuseColor.rgb = blended * (0.93 + vFace * 0.13 + big * 0.055);
      `);
    if (RENDU) RENDU.sol(shader);
  };
}

injectSurfaceShader(terrainMat);

let terrain = new THREE.Mesh(geo, terrainMat);
terrain.castShadow = true;
terrain.receiveShadow = true;
// Heightmap changes don't refresh the bounding sphere, which causes three.js
// to incorrectly cull the whole terrain when camera angles change. Always render.
terrain.frustumCulled = false;
scene.add(terrain);

// ────────── GRID + GROUND PLANE (subtle) ──────────
let grid = new THREE.GridHelper(TERRAIN_SIZE, 16, 0x2a323d, 0x1c2129);
grid.position.y = -0.01;
grid.material.opacity = 0.35;
grid.material.transparent = true;
scene.add(grid);

// ────────── BRUSH RING ──────────
const ringGeo = new THREE.RingGeometry(1, 1.06, 64);
ringGeo.rotateX(-Math.PI / 2);
const ringMat = new THREE.MeshBasicMaterial({ color: 0xf78166, transparent: true, opacity: 0.85, side: THREE.DoubleSide });
const brushRing = new THREE.Mesh(ringGeo, ringMat);
brushRing.visible = false;
scene.add(brushRing);

// Inner soft disc for the brush
const discGeo = new THREE.CircleGeometry(1, 48);
discGeo.rotateX(-Math.PI / 2);
const discMat = new THREE.MeshBasicMaterial({ color: 0xf78166, transparent: true, opacity: 0.10, side: THREE.DoubleSide });
const brushDisc = new THREE.Mesh(discGeo, discMat);
brushDisc.visible = false;
scene.add(brushDisc);

// ────────── WATER (toggle + sea level + waves + physics) ──────────
// Plan horizontal de la même taille que le terrain, subdivisé pour permettre
// l'animation des vagues. Translucide, depthWrite=false pour laisser passer
// les visuals du terrain en-dessous sans z-fighting. La GridHelper est
// masquée quand l'eau est active.
// Subdivisions : 24×24 (625 verts) — assez fluide pour des vagues subtiles,
// pas trop coûteux. computeVertexNormals N'EST PAS appelé chaque frame :
// trop cher et inutile pour des vagues d'amplitude < 10 cm, les normales
// statiques pointent toutes vers le haut et donnent un reflet correct.
const WATER_SUBDIVS = 24;
const waterGeo = new THREE.PlaneGeometry(TERRAIN_SIZE, TERRAIN_SIZE, WATER_SUBDIVS, WATER_SUBDIVS);
waterGeo.rotateX(-Math.PI / 2);
const waterMat = new THREE.MeshStandardMaterial({
  color: 0x2c6ba0,
  transparent: true,
  opacity: 0.72,
  roughness: 0.28,
  metalness: 0.05,
  depthWrite: false,
  side: THREE.DoubleSide,
});
const water = new THREE.Mesh(waterGeo, waterMat);
water.visible = false;
water.renderOrder = 1;
scene.add(water);
if (!NO_GPU) METEO_FX = creerMeteo(scene);
if (VEUT_REALISTE) {
  RENDU = creerRendu({ renderer, scene, water });
  document.documentElement.classList.add('realiste');   // photo d'accueil assortie
  terrainMat.flatShading = false; terrainMat.envMapIntensity = 0.7;
}

function setWaterEnabled(on) {
  state.water.enabled = !!on;
  water.visible = !!on;
  if (typeof grid !== 'undefined' && grid) grid.visible = !on;
}
function setWaterLevel(y) {
  state.water.level = y;
  water.position.y = y;
}
function rebuildWaterGeometry() {
  water.geometry.dispose();
  water.geometry = new THREE.PlaneGeometry(TERRAIN_SIZE, TERRAIN_SIZE, WATER_SUBDIVS, WATER_SUBDIVS);
  water.geometry.rotateX(-Math.PI / 2);
}

// Animate water surface with two overlapping sine waves. Called every frame
// while water is visible. ~6 cm amplitude. Pas de computeVertexNormals — trop
// cher pour un gain visuel négligeable à cette amplitude.
function updateWaterWaves(time) {
  if (!water.visible) return;
  const pos = water.geometry.attributes.position.array;
  const n = water.geometry.attributes.position.count;
  for (let i = 0; i < n; i++) {
    const x = pos[i*3];
    const z = pos[i*3+2];
    pos[i*3+1] =
      Math.sin(x * 0.35 + time * 1.4) * 0.06 +
      Math.cos(z * 0.30 + time * 1.1) * 0.05;
  }
  water.geometry.attributes.position.needsUpdate = true;
}

// Splash particles when the car enters water. Reuses the dust particle pool.
function emitSplash(x, y, z, speed) {
  const intensity = Math.min(1, Math.abs(speed) / 12);
  const count = 4 + Math.floor(intensity * 8);
  for (let i = 0; i < count; i++) {
    const ang = Math.random() * Math.PI * 2;
    const spd = 1.5 + Math.random() * 3 + intensity * 4;
    spawnDust(
      x + Math.cos(ang) * 0.3, y + 0.1, z + Math.sin(ang) * 0.3,
      [0.65, 0.82, 0.95],
      Math.cos(ang) * spd * 0.6,
      2 + Math.random() * 2 + intensity * 2,
      Math.sin(ang) * spd * 0.6,
      0.5 + Math.random() * 0.4
    );
  }
}

// ────────── STATE ──────────
const state = {
  meteo: 'sec',            // météo de la course (voir meteoCourse)
  tool: 'sculpt',           // 'sculpt' | 'paint' | 'road' | 'object'
  brushSize: 6,
  brushStrength: 0.4,
  paintSurfaceIdx: 0,       // 0..5 → grass, dirt, snow, road, sand, stone
  paintName: 'herbe',
  mouseDown: 0,             // 0 none, 1 left, 2 right
  // Race / circuit
  lapTarget: 3,
  checkpointCount: 5,
  barriersEnabled: false,
  barrierDistance: 3,   // fixed at the previous minimum — tightest corridor
  water: { enabled: false, level: -0.5 },
  terrainTheme: 'classique',
};

// ────────── RAYCAST ──────────
const raycaster = new THREE.Raycaster();
const mouse = new THREE.Vector2();
const hit = new THREE.Vector3();
let hasHit = false;

function updateMouse(e) {
  const rect = renderer.domElement.getBoundingClientRect();
  mouse.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
  mouse.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
}

function castOnTerrain() {
  raycaster.setFromCamera(mouse, camera);
  const hits = raycaster.intersectObject(terrain, false);
  if (hits.length > 0) {
    hit.copy(hits[0].point);
    hasHit = true;
  } else {
    hasHit = false;
  }
}

// Return the index of the waypoint under the current mouse pointer, or -1.
function castOnWaypoints() {
  if (!waypointGroup.visible || waypointGroup.children.length === 0) return -1;
  raycaster.setFromCamera(mouse, camera);
  const hits = raycaster.intersectObjects(waypointGroup.children, false);
  if (hits.length === 0) return -1;
  const idx = hits[0].object?.userData?.waypointIndex;
  return Number.isInteger(idx) ? idx : -1;
}

// posAttr / colorAttr / weight attributes references
let posAttr    = geo.attributes.position;
let colorAttr  = geo.attributes.color;
let w1Attr     = geo.attributes.weights1;
let w2Attr     = geo.attributes.weights2;

function sculpt(center, radius, strength, direction) {
  const arr = posAttr.array;
  const r2 = radius * radius;
  for (let i = 0; i < arr.length; i += 3) {
    const dx = arr[i]   - center.x;
    const dz = arr[i+2] - center.z;
    const d2 = dx*dx + dz*dz;
    if (d2 < r2) {
      const t = 1 - Math.sqrt(d2) / radius;
      const falloff = t * t * (3 - 2 * t);
      const delta = direction * strength * falloff;
      arr[i+1] += delta;
      naturalHeights[i/3] = arr[i+1];
    }
  }
  posAttr.needsUpdate = true;
  geo.computeVertexNormals();
}

// Paint a single surface by increasing its weight at the brushed vertices
// (and reducing all other weights so the sum stays 1). The derived vertex
// color is also updated for GLB export / sampling consistency.
function paintSurface(center, radius, surfaceIdx, strength) {
  const pos = posAttr.array;
  const col = colorAttr.array;
  const w1  = w1Attr.array;
  const w2  = w2Attr.array;
  const r2 = radius * radius;
  for (let i = 0; i < pos.length; i += 3) {
    const dx = pos[i]   - center.x;
    const dz = pos[i+2] - center.z;
    const d2 = dx*dx + dz*dz;
    if (d2 < r2) {
      const t = 1 - Math.sqrt(d2) / radius;
      const falloff = t * t * (3 - 2 * t) * strength;
      const k = 1 - falloff;
      // Shrink existing weights, then add to the chosen slot
      w1[i]   *= k; w1[i+1] *= k; w1[i+2] *= k;
      w2[i]   *= k; w2[i+1] *= k; w2[i+2] *= k;
      if (surfaceIdx < 3) w1[i + surfaceIdx]       += falloff;
      else                w2[i + (surfaceIdx - 3)] += falloff;
      // Recompute derived color from weights
      let r=0,g=0,b=0;
      for (let s = 0; s < 6; s++) {
        const w = s < 3 ? w1[i + s] : w2[i + (s - 3)];
        const p = SURFACES[s].color;
        r += p[0]*w; g += p[1]*w; b += p[2]*w;
      }
      col[i] = r; col[i+1] = g; col[i+2] = b;
    }
  }
  w1Attr.needsUpdate = true;
  w2Attr.needsUpdate = true;
  colorAttr.needsUpdate = true;
}

function flattenTerrain() {
  const arr = posAttr.array;
  for (let i = 1; i < arr.length; i += 3) arr[i] = 0;
  for (let i = 0; i < naturalHeights.length; i++) naturalHeights[i] = 0;
  posAttr.needsUpdate = true;
  geo.computeVertexNormals();
}

function resetTerrain() {
  flattenTerrain();
  const col = colorAttr.array;
  const w1  = w1Attr.array;
  const w2  = w2Attr.array;
  for (let i = 0; i < col.length; i += 3) {
    col[i] = 0.45; col[i+1] = 0.62; col[i+2] = 0.28;
    w1[i]  = 1;    w1[i+1] = 0;    w1[i+2] = 0;
    w2[i]  = 0;    w2[i+1] = 0;    w2[i+2] = 0;
  }
  colorAttr.needsUpdate = true;
  w1Attr.needsUpdate = true;
  w2Attr.needsUpdate = true;
}

// ╔══════════════════════════════════════════════════════════════════════════╗
// ║ ZONE: ROAD (spline tool)                                                 ║
// ║ RISK MAP: see ROAD section at top of file                                ║
// ║ Touches: roadPoints, segmentTypes, splineSamples, waypoint visuals,      ║
// ║          add/remove/insert/move waypoint, segment type pills             ║
// ║ Self-checks: "Road" zone                                                 ║
// ╚══════════════════════════════════════════════════════════════════════════╝
const roadPoints = [];                // Array<THREE.Vector3> in world XZ
// One entry per segment between consecutive waypoints. Length is always
// roadPoints.length - 1 (or roadPoints.length when the road is closed).
// Values: 'normal' | 'bridge'
const segmentTypes = [];
const BRIDGE_HEIGHT = 2.0;            // meters above natural terrain
const CROSSING_HEIGHT = 5.2;         // pont qui enjambe une autre route : passage net dessous
const BRIDGE_WATER_CLEARANCE = 1.9;  // tablier mini au-dessus du niveau d'eau (m)
const MIN_OVERPASS_LENGTH = 14.0;     // segment must be at least this long to hump up
let FORCE_CROSSING_FOR_TEST = false;  // [TEST] force un croisement par circuit (le mode « En 8 » le remplace)
const TUNNEL_DEPTH  = 0.5;            // meters under the mountain ridge
state.roadClosed = false;
const ROAD_WIDTH = 11;               // largeur standard (≈ 6 voitures de front)
state.roadWidth = ROAD_WIDTH;
state.roadTension = 0.5;

let roadMesh = null;
let roadCenterline = null;
let roadEdges = null;
let roadKerbs = null;
let roadSkirt = null;
let bridgeStructures = new THREE.Group(); scene.add(bridgeStructures);
let roadNeedsRebuild = false;
let _finishHalf = 0; // samples on each side of idx-0 that the checker ribbon covers

// Shared circuit data (populated by rebuildRoad, consumed by race + barriers)
let splineSamples = [];                  // Array<Vector3> along the road centerline
let splineTangents = [];                 // Unit tangent at each sample
let sampleSegmentType = [];              // 'normal' | 'bridge' per spline sample
let sampleIsCrossing = [];               // true si le sample fait partie d'un pont de croisement (8)
// Croisements à deux niveaux détectés à la génération : { x, z, upper, lower }
// (indices de segment de la portion qui passe dessus / dessous).
const roadCrossings = [];
let _lastGenWasFigure8 = false;                       // true juste après une génération en 8
function segLengthsRC(a, b) { return Math.hypot(b.x - a.x, b.z - a.z); }
// Recense les croisements XZ du tracé où l'une des deux portions est un PONT.
// Sert à la construction manuelle : si on dessine un croisement et qu'on marque
// un segment en pont, le système saura écarter ses piliers de la route du dessous.
// (Le mode « En 8 » remplit roadCrossings lui-même à la génération.)
function recomputeRoadCrossings() {
  if (_lastGenWasFigure8) return;                     // déjà rempli par la génération en 8
  roadCrossings.length = 0;
  const K = roadPoints.length;
  if (K < 4 || !state.roadClosed) return;
  function segInt(p1, p2, p3, p4) {
    const d1x = p2.x - p1.x, d1z = p2.z - p1.z;
    const d2x = p4.x - p3.x, d2z = p4.z - p3.z;
    const den = d1x * d2z - d1z * d2x;
    if (Math.abs(den) < 1e-6) return null;
    const tx = p3.x - p1.x, tz = p3.z - p1.z;
    const u = (tx * d2z - tz * d2x) / den;
    const v = (tx * d1z - tz * d1x) / den;
    const m = 0.06;
    if (u < m || u > 1 - m || v < m || v > 1 - m) return null;
    return { x: p1.x + d1x * u, z: p1.z + d1z * u };
  }
  for (let s = 0; s < K; s++) {
    for (let t = s + 2; t < K; t++) {
      if (s === 0 && t === K - 1) continue;
      const sb = segmentTypes[s] === 'bridge', tb = segmentTypes[t] === 'bridge';
      if (!sb && !tb) continue;                       // aucun des deux n'est un pont → on ignore
      const hit = segInt(roadPoints[s], roadPoints[(s+1)%K], roadPoints[t], roadPoints[(t+1)%K]);
      if (!hit) continue;
      const upper = sb ? s : t;
      const lower = sb ? t : s;
      roadCrossings.push({ x: hit.x, z: hit.z, upper, lower });
    }
  }
}
let checkpointIndices = [];              // Spline indices that are checkpoints (idx 0 = finish line)
let finishLineMesh = null;
// Start/finish arch: poles + crossbar + dynamic text panel (DÉPART / TOUR / ARRIVÉE)
let startArchGroup = null;
// Ancre de la caméra « Estrade » (rostre RC) : point fixe en hauteur sur la tribune
// d'où l'on suit la voiture du regard. Recalculée à chaque (re)construction du départ.
let estradeCamAnchor = null;
let startArchPanelMesh = null;
let startArchPanelTexture = null;
let feuxMats = [], feuxEtat = 0;
let startArchPanelCanvas = null;
let checkpointGroup = new THREE.Group(); scene.add(checkpointGroup);
let barriersMesh = null;
let barriersData = [];                   // World positions for barrier post centers (for constraint)
let standColliders = [];                 // Cercles de collision des tribunes (mur infranchissable)

const waypointGroup = new THREE.Group();
scene.add(waypointGroup);
const waypointSphereGeo = new THREE.SphereGeometry(0.45, 16, 12);
const waypointMatStart = new THREE.MeshBasicMaterial({ color: 0xf78166 });
const waypointMatMid   = new THREE.MeshBasicMaterial({ color: 0x3fb950 });
const waypointMatEnd   = new THREE.MeshBasicMaterial({ color: 0x58a6ff });
const waypointMatSelected = new THREE.MeshBasicMaterial({ color: 0xffd44d }); // yellow highlight

// Index of currently-selected waypoint (null = no selection)
state.selectedWaypoint = null;

function sampleTerrainHeight(x, z) {
  const half = TERRAIN_SIZE / 2;
  const step = TERRAIN_SIZE / (TERRAIN_RES - 1);
  const fx = (x + half) / step;
  const fz = (z + half) / step;
  const ix = Math.max(0, Math.min(TERRAIN_RES - 2, Math.floor(fx)));
  const iz = Math.max(0, Math.min(TERRAIN_RES - 2, Math.floor(fz)));
  const tx = Math.max(0, Math.min(1, fx - ix));
  const tz = Math.max(0, Math.min(1, fz - iz));
  const a = posAttr.array;
  const i00 = (iz       * TERRAIN_RES + ix    ) * 3 + 1;
  const i10 = (iz       * TERRAIN_RES + ix + 1) * 3 + 1;
  const i01 = ((iz + 1) * TERRAIN_RES + ix    ) * 3 + 1;
  const i11 = ((iz + 1) * TERRAIN_RES + ix + 1) * 3 + 1;
  const h0 = a[i00] * (1 - tx) + a[i10] * tx;
  const h1 = a[i01] * (1 - tx) + a[i11] * tx;
  return h0 * (1 - tz) + h1 * tz;
}

// Bilinear-sample the per-surface weights at (x,z) and return the dominant
// surface + a weighted-average friction. Used by the car physics.
function sampleTerrainSurface(x, z) {
  const half = TERRAIN_SIZE / 2;
  const step = TERRAIN_SIZE / (TERRAIN_RES - 1);
  const fx = (x + half) / step;
  const fz = (z + half) / step;
  const ix = Math.max(0, Math.min(TERRAIN_RES - 2, Math.floor(fx)));
  const iz = Math.max(0, Math.min(TERRAIN_RES - 2, Math.floor(fz)));
  const tx = Math.max(0, Math.min(1, fx - ix));
  const tz = Math.max(0, Math.min(1, fz - iz));
  const i00 = (iz       * TERRAIN_RES + ix    ) * 3;
  const i10 = (iz       * TERRAIN_RES + ix + 1) * 3;
  const i01 = ((iz + 1) * TERRAIN_RES + ix    ) * 3;
  const i11 = ((iz + 1) * TERRAIN_RES + ix + 1) * 3;
  function blAt(arr, k) {
    const v00 = arr[i00+k], v10 = arr[i10+k], v01 = arr[i01+k], v11 = arr[i11+k];
    const v0 = v00*(1-tx) + v10*tx;
    const v1 = v01*(1-tx) + v11*tx;
    return v0*(1-tz) + v1*tz;
  }
  const w1 = w1Attr.array, w2 = w2Attr.array;
  const ws = [
    blAt(w1, 0), blAt(w1, 1), blAt(w1, 2),
    blAt(w2, 0), blAt(w2, 1), blAt(w2, 2),
  ];
  let bestIdx = 0, bestW = -1, friction = 0, wsum = 0;
  for (let i = 0; i < 6; i++) {
    if (ws[i] > bestW) { bestW = ws[i]; bestIdx = i; }
    friction += ws[i] * SURFACES[i].friction;
    wsum += ws[i];
  }
  return {
    name: SURFACES[bestIdx].name,
    color: SURFACES[bestIdx].color,
    friction: wsum > 0 ? friction / wsum : SURFACES[0].friction,
  };
}

// Surface palette + driving friction (used by paint, car physics)
const SURFACES = [
  { name: 'herbe',  color: [0.45, 0.62, 0.28], friction: 0.78 },
  { name: 'terre',  color: [0.42, 0.30, 0.20], friction: 0.72 },
  { name: 'neige',  color: [0.95, 0.95, 0.98], friction: 0.55 },
  { name: 'route',  color: [0.26, 0.26, 0.29], friction: 1.00 },
  { name: 'sable',  color: [0.85, 0.75, 0.50], friction: 0.50 },
  { name: 'pierre', color: [0.55, 0.55, 0.58], friction: 0.92 },
];

// Tracé retouché à la main : il n'est plus une suite de blocs (les hauteurs restent).
state.pieces = null;      // liste de blocs, ou null si tracé libre
state.pads = [];          // plaques turbo { x, z, a }
function dropPieces() { state.pieces = null; }

function addRoadWaypoint(p) {
  _lastGenWasFigure8 = false;
  dropPieces();
  const _np = new THREE.Vector3(p.x, 0, p.z);
  if (hasFixedHeights()) _np.h = roadPoints[roadPoints.length - 1].h;
  roadPoints.push(_np);
  if (roadPoints.length >= 2) segmentTypes.push('normal');
  if (state.roadClosed) state.roadClosed = false;
  rebuildRoad();
  updateStatInfo();
  if (typeof syncSegmentPills === 'function') syncSegmentPills();
}
function removeLastWaypoint() {
  if (!roadPoints.length) return;
  roadPoints.pop();
  if (segmentTypes.length > 0) segmentTypes.pop();
  if (roadPoints.length < 3) state.roadClosed = false;
  rebuildRoad();
  updateStatInfo();
  if (typeof syncSegmentPills === 'function') syncSegmentPills();
}

// Remove the waypoint at a specific index. Also removes one of the adjacent
// segment types so the segmentTypes array stays consistent.
function removeWaypointAt(index) {
  _lastGenWasFigure8 = false;
  if (index < 0 || index >= roadPoints.length) return;
  dropPieces();
  roadPoints.splice(index, 1);
  // Each waypoint owns the segment STARTING at it (when closed) or ENDING
  // at it (open path). Drop one segment at a consistent slot.
  if (segmentTypes.length > 0) {
    // Prefer to drop the segment starting at this waypoint
    const seg = Math.min(index, segmentTypes.length - 1);
    segmentTypes.splice(seg, 1);
  }
  if (roadPoints.length < 3) state.roadClosed = false;
  state.selectedWaypoint = null;
  rebuildRoad();
  updateStatInfo();
  if (typeof syncSegmentPills === 'function') syncSegmentPills();
}

// Insert a waypoint between `index` and `index + 1` at the midpoint.
function insertWaypointAfter(index) {
  _lastGenWasFigure8 = false;
  if (index < 0 || index >= roadPoints.length) return;
  const a = roadPoints[index];
  const nextIdx = state.roadClosed
    ? (index + 1) % roadPoints.length
    : Math.min(index + 1, roadPoints.length - 1);
  if (nextIdx === index && !state.roadClosed) return;
  const b = roadPoints[nextIdx];
  const mid = new THREE.Vector3((a.x + b.x) * 0.5, 0, (a.z + b.z) * 0.5);
  if (hasFixedHeights()) mid.h = (a.h + b.h) * 0.5;
  dropPieces();
  roadPoints.splice(index + 1, 0, mid);
  // The segment that was between `index` and `nextIdx` is split — duplicate
  // its type at the new slot so the new pair gets the same kind.
  if (segmentTypes.length > 0) {
    const segIdx = Math.min(index, segmentTypes.length - 1);
    const sameType = segmentTypes[segIdx] || 'normal';
    segmentTypes.splice(index + 1, 0, sameType);
  }
  state.selectedWaypoint = index + 1;
  rebuildRoad();
  updateStatInfo();
  if (typeof syncSegmentPills === 'function') syncSegmentPills();
}

// Set the type of the segment STARTING at `index` (going to index+1).
function setSegmentTypeAt(index, type) {
  if (index < 0 || index >= segmentTypes.length) return;
  segmentTypes[index] = type;
  rebuildRoad();
  updateStatInfo();
  if (typeof syncSegmentPills === 'function') syncSegmentPills();
}

// Move an existing waypoint to a new (x, z) position on the terrain.
function moveWaypointTo(index, p) {
  _lastGenWasFigure8 = false;
  if (index < 0 || index >= roadPoints.length) return;
  dropPieces();
  roadPoints[index].x = p.x;
  roadPoints[index].z = p.z;
  rebuildRoad();
  updateStatInfo();
}

function clearRoad() {
  state.pieces = null; state.pads = []; rebuildPads();
  roadPoints.length = 0;
  segmentTypes.length = 0;
  state.roadClosed = false;
  rebuildRoad();
  updateStatInfo();
  if (typeof syncSegmentPills === 'function') syncSegmentPills();
}
function setLastSegmentType(type) {
  if (segmentTypes.length === 0) return;
  segmentTypes[segmentTypes.length - 1] = type;
  rebuildRoad();
  updateStatInfo();
}
function cycleLastSegmentType() {
  if (segmentTypes.length === 0) return;
  const cur = segmentTypes[segmentTypes.length - 1];
  const next = cur === 'normal' ? 'bridge' : 'normal';
  setLastSegmentType(next);
  if (typeof syncSegmentPills === 'function') syncSegmentPills();
}
function toggleRoadClosed() {
  if (roadPoints.length < 3) return;
  state.roadClosed = !state.roadClosed;
  // When closing, we add a segment from last point back to first
  if (state.roadClosed && segmentTypes.length < roadPoints.length) {
    segmentTypes.push('normal');
  } else if (!state.roadClosed && segmentTypes.length > roadPoints.length - 1) {
    segmentTypes.pop();
  }
  rebuildRoad();
  updateStatInfo();
}

// ────────── ROAD FLATTENING ──────────
// Copy naturalHeights → live posAttr, undoing any previous road flatten pass.
function restoreNaturalHeights() {
  const arr = posAttr.array;
  for (let i = 0; i < vertCount; i++) arr[i*3+1] = naturalHeights[i];
  posAttr.needsUpdate = true;
  geo.computeVertexNormals();
}

// Smoothly flatten the terrain under the road so the ribbon never punches into
// the relief on tight curves or steep slopes. Bridge segments don't carve —
// they go OVER the terrain. Tunnel segments don't carve either — they go
// THROUGH the terrain. Both use linearly-interpolated heights between the
// segment's bounding waypoints.
function flattenTerrainUnderRoad() {
  if (splineSamples.length < 2) return;
  const arr = posAttr.array;
  const N = splineSamples.length;
  const halfW = state.roadWidth * 0.5;
  // Épaule modérée (un poil plus douce que l'origine). L'approche « caisson de
  // route avec épaisseur dessous » est prévue pour une prochaine passe.
  // Grandes cartes = mailles larges : l'épaule s'élargit pour que le sol ne perce pas la route.
  const cell = TERRAIN_SIZE / (TERRAIN_RES - 1);
  const transition = Math.max(4.0, cell * 2.6);
  const sink = hasFixedHeights() ? 0.1 : 0;
  const totalReach = halfW + transition;
  const totalReach2 = totalReach * totalReach;

  // Build per-waypoint natural ground heights for bridge/tunnel anchoring.
  const K = roadPoints.length;
  const waypointGroundY = new Float32Array(K);
  for (let i = 0; i < K; i++) {
    waypointGroundY[i] = sampleNaturalHeightAt(roadPoints[i].x, roadPoints[i].z);
  }

  // Pre-compute, for each bridge segment, whether it spans a GAP (terrain dips
  // below the waypoint line) or sits on FLAT ground (terrain is roughly level
  // and we want an overpass-style hump). Also compute the segment length in
  // world units so we can enforce a minimum length for overpass humps.
  const segCount = state.roadClosed ? K : (K - 1);
  const segBridgeMode = new Array(segCount).fill('none');   // 'gap' | 'overpass' | 'none'
  const segLengths = new Float32Array(segCount);
  for (let s = 0; s < segCount; s++) {
    const a = roadPoints[s];
    const b = roadPoints[(s + 1) % K];
    const dx = b.x - a.x, dz = b.z - a.z;
    segLengths[s] = Math.sqrt(dx * dx + dz * dz);
    if (segmentTypes[s] !== 'bridge') continue;
    // Sample terrain at the midpoint of the segment
    const startY = waypointGroundY[s];
    const endY   = waypointGroundY[(s + 1) % K];
    const lineY  = (startY + endY) * 0.5;
    const midX = (a.x + b.x) * 0.5;
    const midZ = (a.z + b.z) * 0.5;
    const midGround = sampleNaturalHeightAt(midX, midZ);
    // If the terrain at midspan is well below the waypoint line, this is a gap.
    // Otherwise it's flat ground and we want an overpass hump.
    if (lineY - midGround > 0.5) {
      segBridgeMode[s] = 'gap';
    } else if (segLengths[s] >= MIN_OVERPASS_LENGTH) {
      segBridgeMode[s] = 'overpass';
    } else {
      // Segment too short for an overpass — fall back to a flat bridge at
      // waypoint level (essentially a straight section).
      segBridgeMode[s] = 'flat';
    }
  }
  // Segments qui passent AU-DESSUS d'une autre route (croisement à deux niveaux).
  // Ils doivent monter franchement plus haut pour laisser un vrai passage dessous,
  // donc on force le mode 'crossing' (jamais 'gap'/'flat' qui les laisseraient bas).
  const crossingSeg = new Set();
  for (const c of roadCrossings) {
    const segs = c.upperSegs && c.upperSegs.length ? c.upperSegs : [c.upper];
    for (const s of segs) {
      if (s >= 0 && s < segCount) { crossingSeg.add(s); segBridgeMode[s] = 'crossing'; }
    }
  }

  // Détection de secours : proximité XZ sur les samples de spline.
  // recomputeRoadCrossings() ne teste que les polygones de waypoints (segments droits).
  // Quand la spline CatmullRom courbe et crée le croisement sans que les polygones
  // ne s'intersectent, ce fallback prend le relais.
  const _autoCrossings = [];
  if (!_lastGenWasFigure8 && state.roadClosed) {
    const CL2 = (state.roadWidth + 0.5) * (state.roadWidth + 0.5);
    for (let s = 0; s < segCount; s++) {
      if (segmentTypes[s] !== 'bridge') continue;
      if (crossingSeg.has(s)) continue;
      const sStart = Math.round(s / segCount * N);
      const sEnd   = Math.min(N - 1, Math.round((s + 1) / segCount * N));
      let found = false, fcx = 0, fcz = 0;
      outer:
      for (let i = sStart; i <= sEnd; i++) {
        const px = splineSamples[i].x, pz = splineSamples[i].z;
        for (let j = 0; j < N; j++) {
          const jSeg = Math.min(Math.floor((j / N) * segCount), segCount - 1);
          let gap = Math.abs(jSeg - s);
          if (gap > segCount / 2) gap = segCount - gap;
          if (gap <= 1) continue;
          if (sampleSegmentType[j] === 'bridge') continue;
          const dx = splineSamples[j].x - px, dz = splineSamples[j].z - pz;
          if (dx * dx + dz * dz < CL2) { found = true; fcx = px; fcz = pz; break outer; }
        }
      }
      if (found) {
        crossingSeg.add(s);
        segBridgeMode[s] = 'crossing';
        _autoCrossings.push({ x: fcx, z: fcz, upper: s, lower: -1, upperSegs: [s] });
        // Mettre à jour sampleIsCrossing pour que le style visuel 'beam' s'applique
        for (let i = sStart; i <= sEnd; i++) sampleIsCrossing[i] = true;
      }
    }
  }

  const _allCrossings = roadCrossings.length || _autoCrossings.length
    ? roadCrossings.concat(_autoCrossings) : [];

  // Pré-calcul du croisement (circuit en 8). Le tablier vise une hauteur de
  // passage au-dessus de la route inférieure, et la montée est ARRONDIE et
  // ÉTALÉE sur plusieurs segments (dos d'âne) → plus de montée abrupte. Si le
  // terrain remonte déjà des deux côtés (croisement entre deux reliefs), le sol
  // rejoint le tablier tout seul et la rampe est courte : « les deux selon le
  // terrain ». crossTargetY[i] = hauteur imposée ; <0 = pas concerné.
  const crossTargetY = new Float32Array(N).fill(-1e9);
  if (_allCrossings.length) {
    const RAMP = Math.max(16, Math.round(N / segCount * 4)); // portée rampe en samples (≈4 segments)
    for (const c of _allCrossings) {
      const cs = c.upper;
      if (cs == null || cs < 0) continue;
      // Centre de la rampe : chercher le sample de spline le plus proche du point XZ
      // réel du croisement (c.x, c.z). Plus précis que le milieu du segment-waypoint
      // quand la spline courbe et que le crossing réel n'est pas au centre du waypoint.
      let centerSample = ((cs + 0.5) / segCount) * N;
      if (c.x != null && c.z != null) {
        const s0 = Math.max(0, Math.round(cs / segCount * N) - RAMP);
        const s1 = Math.min(N - 1, Math.round((cs + 1) / segCount * N) + RAMP);
        let bestD = Infinity;
        for (let si = s0; si <= s1; si++) {
          const dx = splineSamples[si].x - c.x, dz = splineSamples[si].z - c.z;
          const d = dx * dx + dz * dz;
          if (d < bestD) { bestD = d; centerSample = si; }
        }
      }
      // hauteur du sol au centre + dégagement fixe pour passer au-dessus de la route du bas
      const ci = Math.round(centerSample) % N;
      const groundAtCenter = sampleNaturalHeightAt(splineSamples[ci].x, splineSamples[ci].z);
      const deckTargetAbs = groundAtCenter + CROSSING_HEIGHT;     // hauteur du tablier au sommet
      for (let i = 0; i < N; i++) {
        let d = Math.abs(i - centerSample);
        if (state.roadClosed) d = Math.min(d, N - d);
        if (d > RAMP) continue;
        // enveloppe arrondie : plateau au centre, descente lisse sur RAMP
        const u = 1 - d / RAMP;
        const e = u * u * (3 - 2 * u);                            // smoothstep
        const groundHere = sampleNaturalHeightAt(splineSamples[i].x, splineSamples[i].z);
        // cible = interpolation arrondie entre le sol local (bords) et le tablier (centre)
        const target = groundHere + (deckTargetAbs - groundHere) * e;
        if (target > crossTargetY[i]) crossTargetY[i] = target;
      }
    }
  }

  // Pré-calcul des travées 'overpass' consécutives : une seule cloche par travée
  // pour éviter les multiples arches quand l'utilisateur place 3+ waypoints bridge.
  const overpSpanStart = new Int32Array(segCount).fill(-1);
  const overpSpanEnd   = new Int32Array(segCount).fill(-1);
  {
    let gStart = -1;
    for (let s = 0; s <= segCount; s++) {
      const inGroup = s < segCount && segBridgeMode[s] === 'overpass';
      if (inGroup && gStart < 0) gStart = s;
      if (!inGroup && gStart >= 0) {
        for (let ss = gStart; ss < s; ss++) { overpSpanStart[ss] = gStart; overpSpanEnd[ss] = s - 1; }
        gStart = -1;
      }
    }
  }

  // First pass: per-sample plateau height, depending on segment type.
  const plateauY = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const p = splineSamples[i];
    const type = sampleSegmentType[i];

    // Local parameter within current segment, 0..1
    const tGlobal = state.roadClosed ? (i / N) : (i / (N - 1));
    const tInSegPos = tGlobal * segCount;
    let segIdx = Math.floor(tInSegPos);
    if (segIdx >= segCount) segIdx = segCount - 1;
    const tLocal = tInSegPos - segIdx;
    const startGround = waypointGroundY[segIdx];
    const endGround   = waypointGroundY[(segIdx + 1) % K];

    if (type === 'bridge') {
      const mode = segBridgeMode[segIdx];
      if (mode === 'crossing') {
        // Tablier du croisement : porté par l'enveloppe arrondie pré-calculée.
        plateauY[i] = crossTargetY[i] > -1e8 ? crossTargetY[i]
                      : Math.max(startGround, endGround) + CROSSING_HEIGHT;
      } else if (mode === 'gap' || mode === 'flat') {
        // Spans a gap (or short flat) — straight line between waypoint heights.
        // No hump, no arch. Just connects the two endpoints linearly.
        plateauY[i] = startGround + (endGround - startGround) * tLocal;
      } else {
        // Overpass on flat ground — cloche sur la TRAVÉE COMPLÈTE (tous les
        // segments bridge consécutifs) pour éviter les multiples arches.
        const gS = overpSpanStart[segIdx], gE = overpSpanEnd[segIdx];
        const tGroup = (gS >= 0 && gE >= gS)
          ? (segIdx - gS + tLocal) / (gE - gS + 1)
          : tLocal;
        const ease = 0.40;
        let envelope = 1.0;
        if (tGroup < ease) envelope = tGroup / ease;
        else if (tGroup > 1 - ease) envelope = (1 - tGroup) / ease;
        envelope = envelope * envelope * (3 - 2 * envelope);
        const gStartGround = waypointGroundY[gS >= 0 ? gS : segIdx];
        const gEndGround   = waypointGroundY[(gE >= 0 ? gE + 1 : segIdx + 1) % K];
        const baseY = gStartGround + (gEndGround - gStartGround) * tGroup;
        plateauY[i] = baseY + BRIDGE_HEIGHT * envelope;
      }
      // Le tablier ne descend jamais sous l'eau (sinon pont noyé = injouable).
      if (state.water.enabled) {
        const minDeck = state.water.level + BRIDGE_WATER_CLEARANCE;
        if (plateauY[i] < minDeck) plateauY[i] = minDeck;
      }
    } else {
      // Normal road: take MAX terrain height across road footprint
      const t = splineTangents[i];
      const perpX = t.z, perpZ = -t.x;
      let maxH = -Infinity;
      for (let k = -2; k <= 2; k++) {
        const o = (k / 2) * halfW;
        const h = sampleNaturalHeightAt(p.x + perpX * o, p.z + perpZ * o);
        if (h > maxH) maxH = h;
      }
      // Rampe d'accès au pont de croisement : si l'enveloppe arrondie impose une
      // hauteur plus haute que le sol ici, on la suit (montée progressive).
      plateauY[i] = (crossTargetY[i] > maxH) ? crossTargetY[i] : maxH;
    }
  }

  // Longitudinal smoothing to kill stair-steps and short ripples while still
  // following the natural terrain shape on hills. A Gaussian kernel weights
  // the centre more than the tails — softer than a flat boxcar average,
  // and large enough to erase short wave artefacts that caused car jitter.
  const smoothed = new Float32Array(N);
  const SMOOTH_RADIUS = 10;
  const SIGMA = SMOOTH_RADIUS / 2;
  const TWO_SIGMA_SQ = 2 * SIGMA * SIGMA;
  const kernel = new Float32Array(SMOOTH_RADIUS * 2 + 1);
  for (let k = -SMOOTH_RADIUS; k <= SMOOTH_RADIUS; k++) {
    kernel[k + SMOOTH_RADIUS] = Math.exp(-(k * k) / TWO_SIGMA_SQ);
  }
  for (let i = 0; i < N; i++) {
    let sum = 0, wsum = 0;
    for (let k = -SMOOTH_RADIUS; k <= SMOOTH_RADIUS; k++) {
      let j = i + k;
      if (state.roadClosed) j = ((j % N) + N) % N;
      else j = Math.max(0, Math.min(N - 1, j));
      if (sampleSegmentType[j] !== sampleSegmentType[i]) continue;
      const w = kernel[k + SMOOTH_RADIUS];
      sum += plateauY[j] * w;
      wsum += w;
    }
    smoothed[i] = wsum > 0 ? sum / wsum : plateauY[i];
  }
  // For closed roads: smooth the junction seam by linearly interpolating
  // between the averaged junction height and the natural terrain height at
  // the edge of the blend zone. A Gaussian pull toward a single midH caused
  // a dip on the uphill side followed by an abrupt step — this approach avoids both.
  if (state.roadClosed && N > 10) {
    const JR = Math.min(Math.floor(N / 6), 40);
    const avg = (smoothed[0] + smoothed[N - 1]) * 0.5;
    smoothed[0]     = avg;
    smoothed[N - 1] = avg;
    // Read anchor heights BEFORE modifying (no step at blend-zone boundary)
    const fwdAnchor = smoothed[Math.min(JR, N - 1)];
    const bwdAnchor = smoothed[Math.max(0, N - 1 - JR)];
    for (let k = 1; k < JR; k++) {
      const t = k / JR;
      const s = t * t * (3 - 2 * t); // smoothstep
      // Forward side (samples 1 → JR)
      smoothed[k] = avg + (fwdAnchor - avg) * s;
      // Backward side (samples N-2 → N-1-JR)
      const j = N - 1 - k;
      if (j > 0) smoothed[j] = avg + (bwdAnchor - avg) * s;
    }
  }

  // Adoucir LARGEMENT les abords des ponts : moyenne glissante étalée sur une
  // grande zone tampon autour de chaque jonction route↔pont (2 passes) → la route
  // monte/descend en pente douce, plus de montée abrupte juste avant/après le
  // pont (que le terraformage creusait mal). Les ponts sont re-clampés ensuite.
  {
    const J = 10;            // portée de l'adoucissement (samples de part et d'autre)
    const WIN = 4;           // demi-fenêtre de moyenne
    for (let pass = 0; pass < 2; pass++) {
      const orig = smoothed.slice();
      for (let i = 0; i < N; i++) {
        const inext = state.roadClosed ? (i + 1) % N : Math.min(i + 1, N - 1);
        if (sampleSegmentType[i] === sampleSegmentType[inext]) continue;
        for (let d = -J; d <= J; d++) {
          let a = i + d;
          if (state.roadClosed) a = ((a % N) + N) % N;
          else { if (a < 0 || a >= N) continue; }
          let sum = 0, cnt = 0;
          for (let e = -WIN; e <= WIN; e++) {
            let b = a + e;
            if (state.roadClosed) b = ((b % N) + N) % N;
            else { if (b < 0 || b >= N) continue; }
            sum += orig[b]; cnt++;
          }
          const w = (1 - Math.abs(d) / (J + 1)) * 0.8;
          smoothed[a] = smoothed[a] * (1 - w) + (sum / cnt) * w;
        }
      }
    }
    if (state.water.enabled) {
      const minDeck = state.water.level + BRIDGE_WATER_CLEARANCE;
      for (let i = 0; i < N; i++) {
        if (sampleSegmentType[i] !== 'bridge' || smoothed[i] >= minDeck) continue;
        // Ne pas re-clamper les samples proches d'une jonction route↔pont :
        // le junction blending vient d'y créer une rampe douce, la re-clamp la détruirait.
        let nearJunction = false;
        for (let d = 1; d <= J; d++) {
          const jA = state.roadClosed ? ((i - d) % N + N) % N : Math.max(0, i - d);
          const jB = state.roadClosed ? (i + d) % N : Math.min(N - 1, i + d);
          if (sampleSegmentType[jA] !== 'bridge' || sampleSegmentType[jB] !== 'bridge') { nearJunction = true; break; }
        }
        if (!nearJunction) smoothed[i] = minDeck;
      }
    }
    // L'enveloppe du croisement (tablier + rampes arrondies) ne doit pas être
    // rabotée par le lissage : on la ré-impose là où elle est plus haute.
    for (let i = 0; i < N; i++) {
      if (crossTargetY[i] > -1e8 && crossTargetY[i] > smoothed[i]) smoothed[i] = crossTargetY[i];
    }
  }

  if (hasFixedHeights()) {
    for (let i = 0; i < N; i++) smoothed[i] = splineSamples[i].y;   // hauteurs voulues par les blocs
  }
  for (let i = 0; i < N; i++) splineSamples[i].y = smoothed[i];

  // For closed loops, the first and last samples are at the same physical
  // location but their Y can drift apart by a tiny amount due to floating-point
  // sampling. That tiny gap is exactly the "step" the player feels at the
  // start/finish line on uneven terrain. Average them and lock both ends.
  if (state.roadClosed && N >= 2) {
    const avg = (splineSamples[0].y + splineSamples[N - 1].y) * 0.5;
    splineSamples[0].y = avg;
    splineSamples[N - 1].y = avg;
    // The junction smoothing in flattenTerrainUnderRoad() already created a smooth
    // gradient on both sides — just lock the two endpoints to exactly the same value.
  }

  // Second pass: actually flatten the terrain — but ONLY under 'normal' road.
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const s of splineSamples) {
    if (s.x < minX) minX = s.x; if (s.x > maxX) maxX = s.x;
    if (s.z < minZ) minZ = s.z; if (s.z > maxZ) maxZ = s.z;
  }
  minX -= totalReach; maxX += totalReach;
  minZ -= totalReach; maxZ += totalReach;

  for (let v = 0; v < vertCount; v++) {
    const i = v * 3;
    const x = arr[i], z = arr[i+2];
    if (x < minX || x > maxX || z < minZ || z > maxZ) continue;

    // Find nearest non-bridge sample
    let bd = Infinity, bj = -1;
    for (let j = 0; j < N; j++) {
      if (sampleSegmentType[j] === 'bridge') continue;
      const s = splineSamples[j];
      const dx = s.x - x, dz = s.z - z;
      const d = dx*dx + dz*dz;
      if (d < bd) { bd = d; bj = j; }
    }
    if (bj < 0 || bd > totalReach2) continue;
    const dist = Math.sqrt(bd);

    // Project vertex onto the spline locally: find which of the two neighbors
    // (bj-1 or bj+1) the vertex is "between" with bj. Then interpolate targetY
    // along that segment — this gives a smooth continuous height instead of
    // discrete steps from the nearest-sample lookup.
    const sCur = splineSamples[bj];
    let bj2 = bj;
    let mix = 0;
    const prev = bj > 0 ? bj - 1 : (state.roadClosed ? N - 1 : -1);
    const next = bj < N - 1 ? bj + 1 : (state.roadClosed ? 0 : -1);
    let bestDotLen = 0, bestNeighbor = -1;
    for (const nb of [prev, next]) {
      if (nb < 0) continue;
      if (sampleSegmentType[nb] === 'bridge') continue;
      const sNb = splineSamples[nb];
      const segDX = sNb.x - sCur.x, segDZ = sNb.z - sCur.z;
      const segLen2 = segDX*segDX + segDZ*segDZ;
      if (segLen2 < 1e-6) continue;
      const dot = ((x - sCur.x) * segDX + (z - sCur.z) * segDZ) / segLen2;
      if (dot > 0 && dot < 1 && dot > bestDotLen) {
        bestDotLen = dot;
        bestNeighbor = nb;
      }
    }
    let targetY;
    if (bestNeighbor >= 0) {
      mix = bestDotLen;
      targetY = smoothed[bj] * (1 - mix) + smoothed[bestNeighbor] * mix;
    } else {
      targetY = smoothed[bj];
    }

    let weight;
    const flat = halfW + (sink ? cell * 0.75 : 0);
    if (dist <= flat) {
      weight = 1;
    } else {
      const t = 1 - (dist - flat) / (totalReach - flat);
      weight = t * t * (3 - 2 * t);
    }
    arr[i+1] = naturalHeights[v] * (1 - weight) + (targetY - sink) * weight;
  }

  // Third pass: shave terrain that POKES THROUGH a bridge deck. On ne coupe plus
  // net (ça taillait une gorge à parois verticales sous les ponts hauts) : on
  // applique un rabotage PROGRESSIF — plein sous l'axe, qui se fond vers le
  // terrain naturel en s'éloignant — pour un raccord doux sans falaise.
  const DECK_CLEARANCE = 0.55;           // sous le tablier : épaisseur (0.35) + marge d'air
  const deckReach  = halfW + 1.2;        // portée latérale élargie pour adoucir le bord
  const deckReach2 = deckReach * deckReach;
  for (let v = 0; v < vertCount; v++) {
    const i = v * 3;
    const x = arr[i], z = arr[i+2];
    if (x < minX || x > maxX || z < minZ || z > maxZ) continue;
    let bd = Infinity, bj = -1;
    for (let j = 0; j < N; j++) {
      if (sampleSegmentType[j] !== 'bridge') continue;
      const s = splineSamples[j];
      const dx = s.x - x, dz = s.z - z;
      const d = dx*dx + dz*dz;
      if (d < bd) { bd = d; bj = j; }
    }
    if (bj < 0 || bd > deckReach2) continue;
    const maxGround = smoothed[bj] - DECK_CLEARANCE;
    if (arr[i+1] <= maxGround) continue;
    const d = Math.sqrt(bd);
    let w = d <= halfW ? 1 : 1 - (d - halfW) / (deckReach - halfW);
    w = Math.max(0, w * w * (3 - 2 * w));        // smoothstep → bord progressif
    arr[i+1] = arr[i+1] * (1 - w) + maxGround * w;
  }
  posAttr.needsUpdate = true;
  geo.computeVertexNormals();
}

// Bilinear interpolation of naturalHeights (the terrain BEFORE road flatten)
function sampleNaturalHeightAt(x, z) {
  const half = TERRAIN_SIZE / 2;
  const step = TERRAIN_SIZE / (TERRAIN_RES - 1);
  const fx = (x + half) / step;
  const fz = (z + half) / step;
  const ix = Math.max(0, Math.min(TERRAIN_RES - 2, Math.floor(fx)));
  const iz = Math.max(0, Math.min(TERRAIN_RES - 2, Math.floor(fz)));
  const tx = Math.max(0, Math.min(1, fx - ix));
  const tz = Math.max(0, Math.min(1, fz - iz));
  const i00 = iz       * TERRAIN_RES + ix;
  const i10 = iz       * TERRAIN_RES + ix + 1;
  const i01 = (iz + 1) * TERRAIN_RES + ix;
  const i11 = (iz + 1) * TERRAIN_RES + ix + 1;
  const h0 = naturalHeights[i00] * (1 - tx) + naturalHeights[i10] * tx;
  const h1 = naturalHeights[i01] * (1 - tx) + naturalHeights[i11] * tx;
  return h0 * (1 - tz) + h1 * tz;
}

// Bilinear interpolation of the terrain's vertex colors (RGB).
// Used by the dollhouse cover so it blends with the surrounding mountain.
function sampleTerrainColor(x, z) {
  const half = TERRAIN_SIZE / 2;
  const step = TERRAIN_SIZE / (TERRAIN_RES - 1);
  const fx = (x + half) / step;
  const fz = (z + half) / step;
  const ix = Math.max(0, Math.min(TERRAIN_RES - 2, Math.floor(fx)));
  const iz = Math.max(0, Math.min(TERRAIN_RES - 2, Math.floor(fz)));
  const tx = Math.max(0, Math.min(1, fx - ix));
  const tz = Math.max(0, Math.min(1, fz - iz));
  const carr = colorAttr.array;
  function lerpCh(k) {
    const i00 = (iz       * TERRAIN_RES + ix    ) * 3 + k;
    const i10 = (iz       * TERRAIN_RES + ix + 1) * 3 + k;
    const i01 = ((iz + 1) * TERRAIN_RES + ix    ) * 3 + k;
    const i11 = ((iz + 1) * TERRAIN_RES + ix + 1) * 3 + k;
    const v0 = carr[i00] * (1 - tx) + carr[i10] * tx;
    const v1 = carr[i01] * (1 - tx) + carr[i11] * tx;
    return v0 * (1 - tz) + v1 * tz;
  }
  return [lerpCh(0), lerpCh(1), lerpCh(2)];
}

// ────────── BRIDGES ──────────
// Bridge: concrete deck supported by sturdy A-frame trestles, with low side walls.
const _bridgeDeckMat   = new THREE.MeshStandardMaterial({ color: 0xb8b0a0, roughness: 0.9, metalness: 0, side: THREE.DoubleSide });
const _bridgeTrestleMat = new THREE.MeshStandardMaterial({ color: 0xb5a78f, roughness: 0.95 });
const _bridgeCopeMat  = new THREE.MeshStandardMaterial({ color: 0xc9c0b0, roughness: 0.85, side: THREE.DoubleSide });
const _bridgeTubeMat  = new THREE.MeshStandardMaterial({ color: 0xd8362a, roughness: 0.45, metalness: 0.2, side: THREE.DoubleSide });
const _bridgeRailMat   = new THREE.MeshStandardMaterial({ color: 0xeef1f4, roughness: 0.7, metalness: 0.05, side: THREE.DoubleSide });
const _bridgeArchMat   = new THREE.MeshStandardMaterial({ color: 0xd9cbb0, roughness: 0.82, metalness: 0, side: THREE.DoubleSide });
const _bridgeCableMat  = new THREE.MeshStandardMaterial({ color: 0x33363d, roughness: 0.5, metalness: 0.4 });
const _bridgePylonMat  = new THREE.MeshStandardMaterial({ color: 0xb7b1a4, roughness: 0.8, metalness: 0.1 });
function clearStructures() {
  while (bridgeStructures.children.length) {
    const c = bridgeStructures.children[0];
    c.geometry?.dispose();
    // Don't dispose shared materials
    bridgeStructures.remove(c);
  }
}

function rebuildBridgesAndTunnels() {
  clearStructures();
  if (splineSamples.length < 2) return;
  const N = splineSamples.length;
  const halfW = state.roadWidth * 0.5 + 0.15;

  // Group consecutive samples of the same type into runs
  let i = 0;
  while (i < N) {
    const type = sampleSegmentType[i];
    let j = i + 1;
    while (j < N && sampleSegmentType[j] === type) j++;
    if (type === 'bridge') buildBridgeForRun(i, j - 1, halfW);
    i = j;
  }
}

function buildBridgeForRun(startIdx, endIdx, halfW) {
  const count = endIdx - startIdx + 1;
  if (count < 2) return;

  const roadHalfW = state.roadWidth * 0.5;
  const railThick = 0.40;                 // épaisseur des murs (parapets)
  const railInner = roadHalfW;            // mur démarre PILE au bord de la route → aucun trou
  const railOuter = roadHalfW + railThick;
  const deckHalfW = railOuter + 0.05;     // tablier passe sous toute la largeur des murs
  const deckThickness = 0.40;
  const railH = 0.78;
  const TOP_LIFT = -0.02;                 // dalle juste sous l'asphalte (anti z-fighting)

  // Ruban générique le long du tronçon, entre deux arêtes (latérale+hauteur).
  const _dy = (d, k) => typeof d === 'function' ? d(k) : d;      // hauteur fixe, ou variable le long du pont
  function strip(latA, dyA, latB, dyB, mat) {
    const positions = new Float32Array(count * 2 * 3);
    for (let k = 0; k < count; k++) {
      const idx = startIdx + k;
      const p = splineSamples[idx];
      const t = splineTangents[idx];
      const perpX = t.z, perpZ = -t.x;
      positions[k*6+0] = p.x + perpX * latA; positions[k*6+1] = p.y + _dy(dyA, k); positions[k*6+2] = p.z + perpZ * latA;
      positions[k*6+3] = p.x + perpX * latB; positions[k*6+4] = p.y + _dy(dyB, k); positions[k*6+5] = p.z + perpZ * latB;
    }
    const indices = [];
    for (let k = 0; k < count - 1; k++) {
      indices.push(k*2, (k+1)*2, k*2+1);
      indices.push(k*2+1, (k+1)*2, (k+1)*2+1);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    g.setIndex(indices);
    g.computeVertexNormals();
    const m = new THREE.Mesh(g, mat);
    m.receiveShadow = true;
    bridgeStructures.add(m);
  }

  // 1) Dalle pleine : dessus (sous l'asphalte), dessous, et les deux flancs.
  strip(-deckHalfW, TOP_LIFT,        deckHalfW, TOP_LIFT,        _bridgeDeckMat); // top
  strip(-deckHalfW, -deckThickness,  deckHalfW, -deckThickness,  _bridgeDeckMat); // bottom
  strip(-deckHalfW, TOP_LIFT,       -deckHalfW, -deckThickness,  _bridgeDeckMat); // flanc gauche
  strip( deckHalfW, TOP_LIFT,        deckHalfW, -deckThickness,  _bridgeDeckMat); // flanc droit

  // 1b) Bouts de la dalle : sans ces faces d'extrémité, le tablier paraît creux.
  for (const endI of [startIdx, endIdx]) {
    const p = splineSamples[endI];
    const t = splineTangents[endI];
    const perpX = t.z, perpZ = -t.x;
    const yT = p.y + TOP_LIFT, yB = p.y - deckThickness;
    const pos = new Float32Array([
      p.x - perpX*deckHalfW, yT, p.z - perpZ*deckHalfW,
      p.x + perpX*deckHalfW, yT, p.z + perpZ*deckHalfW,
      p.x + perpX*deckHalfW, yB, p.z + perpZ*deckHalfW,
      p.x - perpX*deckHalfW, yB, p.z - perpZ*deckHalfW,
    ]);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    g.computeVertexNormals();
    const m = new THREE.Mesh(g, _bridgeDeckMat);
    m.receiveShadow = true;
    bridgeStructures.add(m);
  }

  // 2) Murs épais (parapets) : paroi intérieure + extérieure + dessus, par côté.
  for (const s of [-1, 1]) {
    strip(s * railInner, 0,     s * railInner, railH, _bridgeRailMat);  // paroi intérieure
    strip(s * railOuter, 0,     s * railOuter, railH, _bridgeRailMat);  // paroi extérieure
    strip(s * railInner, railH, s * railOuter, railH, _bridgeRailMat);  // dessus du mur
  }

  // 2a) Couronnement débordant + main courante sur poteaux.
  const posts = [];
  for (const s of [-1, 1]) {
    const a = s * (railInner + 0.01), b = s * (railOuter + 0.07), y0 = railH, y1 = railH + 0.10;
    strip(a, y1, b, y1, _bridgeCopeMat); strip(a, y0, a, y1, _bridgeCopeMat); strip(b, y0, b, y1, _bridgeCopeMat); strip(a, y0, b, y0, _bridgeCopeMat);
    const c = s * (railInner + 0.16), d = s * (railInner + 0.27), h0 = railH + 0.40, h1 = railH + 0.50;
    strip(c, h1, d, h1, _bridgeTubeMat); strip(c, h0, d, h0, _bridgeTubeMat); strip(c, h0, c, h1, _bridgeTubeMat); strip(d, h0, d, h1, _bridgeTubeMat);
    for (let i = startIdx; i <= endIdx; i += 3) {
      const p = splineSamples[i], t = splineTangents[i], o = s * (railInner + 0.215);
      posts.push(new THREE.BoxGeometry(0.09, 0.34, 0.09).rotateY(Math.atan2(t.x, t.z)).translate(p.x + t.z * o, p.y + railH + 0.25, p.z - t.x * o));
    }
  }
  { const m = new THREE.Mesh(mergeGeometries(posts), _bridgeTubeMat); m.castShadow = true; bridgeStructures.add(m); }

  // 2b) Bouts des parapets (devant / derrière) : ferme la section ouverte des murs
  //     à chaque extrémité du pont (sinon on voit à l'intérieur du mur = trou).
  for (const endI of [startIdx, endIdx]) {
    const p = splineSamples[endI], t = splineTangents[endI];
    const perpX = t.z, perpZ = -t.x;
    for (const s of [-1, 1]) {
      const yB = p.y, yT = p.y + railH;
      const inX = p.x + perpX * s * railInner, inZ = p.z + perpZ * s * railInner;
      const outX = p.x + perpX * s * railOuter, outZ = p.z + perpZ * s * railOuter;
      const pos = new Float32Array([
        inX,  yB, inZ,
        outX, yB, outZ,
        outX, yT, outZ,
        inX,  yT, inZ,
      ]);
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      g.setIndex([0, 1, 2, 0, 2, 3]);
      g.computeVertexNormals();
      const m = new THREE.Mesh(g, _bridgeRailMat);
      m.receiveShadow = true;
      bridgeStructures.add(m);
    }
  }

  // 3) Structure portante — varie selon le style de pont du thème courant.
  // Exception : un pont de CROISEMENT (circuit en 8) reste un simple tablier sur
  // piliers (beam), pas un grand pont thématique qui s'étalerait au-dessus.
  let isCrossingRun = false;
  for (let i = startIdx; i <= endIdx; i++) { if (sampleIsCrossing[i]) { isCrossingRun = true; break; } }
  const style = (isCrossingRun || hasFixedHeights()) ? 'beam' : (TERRAIN_THEMES[state.terrainTheme]?.bridgeStyle || 'beam');
  const clampI = (v) => Math.max(startIdx, Math.min(endIdx, v));
  const _up = new THREE.Vector3(0, 1, 0);
  // Cylindre orienté entre deux points du monde (mâts, câbles, haubans, suspentes).
  function strut(ax, ay, az, bx, by, bz, r, mat) {
    const dx = bx-ax, dy = by-ay, dz = bz-az;
    const len = Math.hypot(dx, dy, dz);
    if (len < 0.05) return;
    const m = new THREE.Mesh(new THREE.CylinderGeometry(r, r, len, 6), mat);
    m.position.set((ax+bx)/2, (ay+by)/2, (az+bz)/2);
    m.quaternion.setFromUnitVectors(_up, new THREE.Vector3(dx, dy, dz).normalize());
    m.castShadow = true;
    bridgeStructures.add(m);
  }

  if (style === 'arches') {
    // Viaduc : arcs en pierre SOUS le tablier + piles. Tout est garanti sous la
    // dalle (piles plafonnées, tube de l'arc sous le tablier) → rien ne ressort
    // jamais sur la route. Arc dessiné seulement s'il y a la hauteur pour.
    const SPAN = 8;
    const TUBE = 0.22;
    const piles = [];
    for (let i = startIdx; i <= endIdx; i += SPAN) {
      const p = splineSamples[i];
      piles.push({ x: p.x, z: p.z, deck: p.y - deckThickness, gY: sampleNaturalHeightAt(p.x, p.z) });
    }
    { const p = splineSamples[endIdx]; const last = piles[piles.length - 1];
      if (!last || Math.hypot(last.x - p.x, last.z - p.z) > 0.5)
        piles.push({ x: p.x, z: p.z, deck: p.y - deckThickness, gY: sampleNaturalHeightAt(p.x, p.z) }); }

    // Piles : du sol jusqu'à JUSTE sous la dalle, jamais au-dessus.
    for (const a of piles) {
      const top = a.deck - 0.12;
      if (top > a.gY + 0.3) strut(a.x, a.gY, a.z, a.x, top, a.z, 0.42, _bridgeTrestleMat);
    }
    // Arcs entre piles consécutives, surbaissés et bornés par la place dispo.
    for (let k = 0; k + 1 < piles.length; k++) {
      const a = piles[k], b = piles[k + 1];
      const dx = b.x - a.x, dz = b.z - a.z;
      const span = Math.hypot(dx, dz);
      const R = span / 2;
      const deck = Math.min(a.deck, b.deck);
      const gY = Math.max(a.gY, b.gY);
      const clearance = deck - gY;
      if (R < 0.5 || clearance < 1.4) continue;            // pas la place → piles seules
      const archRise = Math.min(R, clearance - 0.5, 5.0);
      if (archRise < 0.6) continue;
      const apexY = deck - TUBE - 0.05;                     // sommet du tube juste sous la dalle
      const springY = apexY - archRise;
      const m = new THREE.Mesh(new THREE.TorusGeometry(R, TUBE, 6, 18, Math.PI), _bridgeArchMat);
      m.position.set((a.x + b.x) / 2, springY, (a.z + b.z) / 2);
      m.rotation.y = Math.atan2(-dz, dx);
      m.scale.y = archRise / R;                             // atteint exactement l'apex visé
      m.castShadow = true;
      bridgeStructures.add(m);
    }
  } else if (style === 'cablestay') {
    // Pont à haubans (Millau) : pylônes sur les CÔTÉS du tablier (jamais sur la
    // route), haubans en éventail le long de chaque bord + traverse au sommet.
    const fracs = count > 14 ? [0.33, 0.66] : [0.5];
    const pylonH = 6.5;
    const mLat = railOuter + 0.7;              // mâts bien à l'écart : le contrefort ne mord plus la route
    for (const f of fracs) {
      const i = Math.round(startIdx + f * (endIdx - startIdx));
      const p = splineSamples[i], t = splineTangents[i];
      const perpX = t.z, perpZ = -t.x;
      const tops = [];
      for (const side of [-1, 1]) {
        const mx = p.x + perpX * side * mLat;
        const mz = p.z + perpZ * side * mLat;
        const topY = p.y + pylonH;
        const gY = sampleNaturalHeightAt(mx, mz);
        strut(mx, gY, mz, mx, p.y, mz, 0.40, _bridgePylonMat);     // contrefort jusqu'au sol
        strut(mx, p.y, mz, mx, topY, mz, 0.22, _bridgePylonMat);   // mât
        tops.push({ mx, mz, topY });
        for (const dir of [-1, 1]) {
          for (let s = 1; s <= 3; s++) {
            const ai = clampI(i + dir * s * 3);
            const a = splineSamples[ai], at = splineTangents[ai];
            const apX = at.z, apZ = -at.x;
            // ancrage sur le HAUT du parapet extérieur (hors chaussée, au-dessus du tablier)
            const ax = a.x + apX * side * railOuter, az = a.z + apZ * side * railOuter;
            strut(mx, topY, mz, ax, a.y + railH, az, 0.05, _bridgeCableMat);
          }
        }
      }
      if (tops.length === 2) {
        strut(tops[0].mx, tops[0].topY, tops[0].mz, tops[1].mx, tops[1].topY, tops[1].mz, 0.18, _bridgePylonMat);
      }
    }
  } else if (style === 'suspension') {
    // Pont suspendu : DEUX plans de câbles latéraux (comme un vrai pont suspendu),
    // tours en portique de chaque côté + suspentes vers les bords — jamais au centre.
    const i1 = Math.round(startIdx + 0.22 * (endIdx - startIdx));
    const i2 = Math.round(startIdx + 0.78 * (endIdx - startIdx));
    const towerH = 8.0;
    const cLat = railOuter + 0.15;          // câbles/tours juste à l'extérieur des parapets
    const t1 = splineSamples[i1], t2 = splineSamples[i2];
    const top1 = t1.y + towerH, top2 = t2.y + towerH;
    const cableY = (i) => {
      const deckY = splineSamples[i].y + 0.4;
      if (i <= i1) { const u = (i - startIdx) / Math.max(1, i1 - startIdx); return deckY + (top1 - deckY) * u; }
      if (i >= i2) { const u = (endIdx - i) / Math.max(1, endIdx - i2); return deckY + (top2 - deckY) * u; }
      const u = (i - i1) / Math.max(1, i2 - i1);
      return (top1 * (1 - u) + top2 * u) - Math.sin(u * Math.PI) * (towerH * 0.55);
    };
    for (const side of [-1, 1]) {
      for (const [i, p] of [[i1, t1], [i2, t2]]) {
        const t = splineTangents[i];
        const tx = p.x + t.z * side * cLat, tz = p.z - t.x * side * cLat;
        const gY = sampleNaturalHeightAt(tx, tz);
        strut(tx, gY, tz, tx, p.y + towerH, tz, 0.35, _bridgePylonMat);  // tour latérale
      }
      let prev = null;
      for (let i = startIdx; i <= endIdx; i++) {
        const p = splineSamples[i], t = splineTangents[i];
        const cx = p.x + t.z * side * cLat, cz = p.z - t.x * side * cLat;
        const cy = cableY(i);
        if (prev) strut(prev.x, prev.y, prev.z, cx, cy, cz, 0.09, _bridgeCableMat);  // câble latéral
        prev = { x: cx, y: cy, z: cz };
        if (i > i1 && i < i2 && i % 4 === 0) {
          const ax = p.x + t.z * side * railOuter, az = p.z - t.x * side * railOuter;
          strut(cx, cy, cz, ax, p.y + railH, az, 0.045, _bridgeCableMat);  // suspente sur le bord
        }
      }
    }
    // Traverses reliant les deux tours en haut (portique), à chaque pylône
    for (const [i, p] of [[i1, t1], [i2, t2]]) {
      const t = splineTangents[i];
      const lx = p.x - t.z * cLat, lz = p.z + t.x * cLat;
      const rx = p.x + t.z * cLat, rz = p.z - t.x * cLat;
      strut(lx, p.y + towerH, lz, rx, p.y + towerH, rz, 0.18, _bridgePylonMat);
    }
  } else {
    // beam : piliers simples sous le tablier (latéraux, jamais au centre).
    const STEP = hasFixedHeights() ? 14 : 6;
    // Pile = deux colonnes + chevêtre + semelles. Jamais sur (ni contre) une autre
    // portion de piste : on la fait glisser le long du pont, sinon on s'en passe.
    const N = splineSamples.length, need = roadHalfW + 2.2;
    const legs = i => [-1, 1].map(sd => { const p = splineSamples[i], t = splineTangents[i], o = sd * (deckHalfW - 0.9); return { x: p.x + t.z * o, z: p.z - t.x * o }; });
    const free = i => {
      const L = legs(i), mid = splineSamples[i];
      for (let q = 0; q < N; q++) {
        const g = Math.abs(q - i), gap = state.roadClosed ? Math.min(g, N - g) : g;
        if (gap < 14 || splineSamples[q].y > mid.y - 1.5) continue;       // cette portion-ci, ou une route plus haute
        for (const l of [...L, mid]) if (Math.hypot(splineSamples[q].x - l.x, splineSamples[q].z - l.z) < need) return false;
      }
      return true;
    };
    const block = (w, h, l, x, y, z, a, k = 1) => {              // k : évasement du pied
      const g = new RoundedBoxGeometry(w, h, l, 1, 0.08), v = g.attributes.position;
      if (k !== 1) { for (let q = 0; q < v.count; q++) { const f = 1 + (k - 1) * (0.5 - v.getY(q) / h); v.setX(q, v.getX(q) * f); v.setZ(q, v.getZ(q) * f); } g.computeVertexNormals(); }
      const m = new THREE.Mesh(g, _bridgeTrestleMat);
      m.position.set(x, y, z); m.rotation.y = a; m.castShadow = m.receiveShadow = true; bridgeStructures.add(m);
    };
    let last = -99; const piers = [];
    for (let i0 = startIdx + Math.floor(STEP / 2); i0 <= endIdx; i0 += STEP) {
      let i = -1;
      for (const d of [0, 1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6, 7, -7]) { const k = i0 + d; if (k >= startIdx && k <= endIdx && k - last > 5 && free(k)) { i = k; break; } }
      if (i < 0) continue;
      const p = splineSamples[i], t = splineTangents[i], a = Math.atan2(t.x, t.z), top = p.y - deckThickness;
      const L = legs(i).map(l => ({ ...l, g: sampleNaturalHeightAt(l.x, l.z) }));
      if (top - Math.max(L[0].g, L[1].g) < 0.8) continue;
      last = i;
      const cap = Math.min(0.55, (top - Math.max(L[0].g, L[1].g)) * 0.4);
      block(deckHalfW * 2 - 0.5, cap, 1.25, p.x, top - cap / 2, p.z, a);
      for (const l of L) {
        const h = top - cap - l.g + 0.4;
        block(0.9, h, 0.9, l.x, l.g - 0.4 + h / 2, l.z, a, 1.35);
        block(1.75, 0.5, 1.75, l.x, l.g + 0.05, l.z, a);
      }
      block(deckHalfW * 2 - 0.1, 0.22, 1.5, p.x, top - 0.11, p.z, a);
      piers.push(i);
    }
    // Poutres de rive qui s'arrondissent en arc d'une pile à l'autre. Au-dessus
    // d'une route plus basse, elles restent fines pour laisser passer.
    const marks = [startIdx, ...piers, endIdx], deep = [];
    for (let i = startIdx; i <= endIdx; i++) {
      const p = splineSamples[i];
      let a = startIdx, b = endIdx; for (const m of marks) { if (m <= i) a = m; if (m >= i) { b = m; break; } }
      const u = b > a ? Math.abs(2 * (i - a) / (b - a) - 1) : 1, pier = Math.max(piers.includes(a) && i - a < b - i ? 1 : 0, piers.includes(b) && b - i <= i - a ? 1 : 0);
      let d = 0.34 + 1.15 * pier * Math.pow(u, 2.4) * Math.min(1, (b - a) / 10);
      d = Math.min(d, Math.max(0.05, p.y - deckThickness - sampleNaturalHeightAt(p.x, p.z) - 0.4));
      for (let q = 0; q < N; q += 2) if (splineSamples[q].y < p.y - 1.5 && Math.hypot(splineSamples[q].x - p.x, splineSamples[q].z - p.z) < roadHalfW + deckHalfW) { d = Math.min(d, 0.25); break; }
      deep.push(d);
    }
    const top0 = -deckThickness + 0.02, low = k => -deckThickness - deep[k];
    for (const sd of [-1, 1]) {
      const o = sd * (deckHalfW - 0.12), q = sd * (deckHalfW - 0.55);
      strip(o, top0, o, low, _bridgeArchMat); strip(q, top0, q, low, _bridgeArchMat); strip(o, low, q, low, _bridgeArchMat);
    }
    const ribs = [];
    for (let i = startIdx + 2; i < endIdx - 1; i += 4) {
      const p = splineSamples[i], t = splineTangents[i];
      ribs.push(new THREE.BoxGeometry(deckHalfW * 2 - 0.6, 0.2, 0.3).rotateY(Math.atan2(t.x, t.z)).translate(p.x, p.y - deckThickness - 0.08, p.z));
    }
    if (ribs.length) bridgeStructures.add(new THREE.Mesh(mergeGeometries(ribs), _bridgeTrestleMat));
  }
}


// Lignes de bord (blanches, continues) + vibreurs rouge/blanc discrets dans
// les virages. Tout est posé À PLAT (peinture au sol) → aucun impact physique.
// Les couleurs viennent du style visuel courant (circuitStyle()).
// Bitume : grain, plaques un peu plus claires et traces de gomme dans les deux
// lignes de roulement. Teinté ensuite par la couleur du style.
let _asphaltTex = null;
function asphaltTexture() {
  if (_asphaltTex) return _asphaltTex;
  const W = 512, H = 1024, c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d');
  g.fillStyle = '#dcdcdc'; g.fillRect(0, 0, W, H);
  withSeed(5, () => {
    for (let i = 0; i < 26; i++) {                      // grandes plaques à peine visibles
      const x = Math.random() * W, y = Math.random() * H, r = 50 + Math.random() * 110;
      g.fillStyle = Math.random() < 0.5 ? 'rgba(255,255,255,.07)' : 'rgba(0,0,0,.05)';
      for (const dy of [-H, 0, H]) { g.beginPath(); for (let k = 0; k < 6; k++) g.lineTo(x + Math.cos(k * 1.05) * r * 0.7, y + dy + Math.sin(k * 1.05) * r); g.fill(); }
    }
    for (let i = 0; i < 9000; i++) {
      g.fillStyle = Math.random() < 0.5 ? 'rgba(255,255,255,.06)' : 'rgba(0,0,0,.055)';
      g.fillRect(Math.random() * W, Math.random() * H, 2, 2);
    }
    for (const cx of [W * 0.30, W * 0.70]) {            // gomme déposée
      const l = g.createLinearGradient(cx - 80, 0, cx + 80, 0);
      l.addColorStop(0, 'rgba(0,0,0,0)'); l.addColorStop(0.5, 'rgba(0,0,0,.13)'); l.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = l; g.fillRect(cx - 80, 0, 160, H);
    }
    g.lineCap = 'round';
    for (let i = 0; i < 4; i++) {                       // traces de pneus par paires
      const x = W * (0.16 + Math.random() * 0.62), y = Math.random() * H, len = 180 + Math.random() * 330, b = (Math.random() - 0.5) * 70;
      g.strokeStyle = 'rgba(20,16,16,.13)'; g.lineWidth = 9;
      for (const dy of [-H, 0, H]) for (const dx of [0, 62]) {
        g.beginPath(); g.moveTo(x + dx, y + dy); g.quadraticCurveTo(x + dx + b * 0.2, y + dy + len * 0.5, x + dx + b, y + dy + len); g.stroke();
      }
    }
  });
  const t = new THREE.CanvasTexture(c);
  t.wrapT = THREE.RepeatWrapping; t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8;
  return (_asphaltTex = t);
}

// Bas-côté en terre au bord irrégulier, plus large dans les virages.
let roadShoulders = null;
const SHOULDER_COLOR = { classique: 0xc7a06a, foret: 0xa98556, cote: 0xe2c48c, desert: 0xc9955a, alpin: 0xb39a7c, karting: 0xc7a06a };
function buildShoulders(curve) {
  if (roadShoulders) { scene.remove(roadShoulders); roadShoulders.geometry.dispose(); roadShoulders.material.dispose(); roadShoulders = null; }
  const S = splineSamples, T = splineTangents, N = S.length;
  const max = hasFixedHeights() ? 1.75 : 0.8, half = state.roadWidth / 2, pos = [], idx = [];
  const w = i => Math.min(max, (curve[i] ? 1.45 : 0.55) + Math.sin(i * 1.7) * 0.18 + Math.sin(i * 0.61 + 2) * 0.22);
  let v = 0;
  for (const side of [-1, 1]) for (let i = 0; i < (state.roadClosed ? N : N - 1); i++) {
    const j = (i + 1) % N;
    if (sampleSegmentType[i] === 'bridge' || sampleSegmentType[j] === 'bridge') continue;
    for (const n of [i, j]) for (const [o, y] of [[half - 0.1, 0.1], [half + w(n), 0.0]])
      pos.push(S[n].x + T[n].z * side * o, S[n].y + y, S[n].z - T[n].x * side * o);
    if (side > 0) idx.push(v, v + 2, v + 1, v + 1, v + 2, v + 3); else idx.push(v, v + 1, v + 2, v + 1, v + 3, v + 2);
    v += 4;
  }
  if (!v) return;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setIndex(idx); g.computeVertexNormals();
  roadShoulders = new THREE.Mesh(g, new THREE.MeshStandardMaterial({
    color: SHOULDER_COLOR[state.terrainTheme] || SHOULDER_COLOR.classique, roughness: 1, envMapIntensity: 0.4, side: THREE.DoubleSide,
    polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 }));
  roadShoulders.receiveShadow = true; roadShoulders.frustumCulled = false;
  scene.add(roadShoulders);
}

function buildRoadEdgesAndKerbs() {
  if (roadEdges) { scene.remove(roadEdges); roadEdges.geometry.dispose(); roadEdges.material.dispose(); roadEdges = null; }
  if (roadKerbs) { scene.remove(roadKerbs); roadKerbs.geometry.dispose(); roadKerbs.material.dispose(); roadKerbs = null; }
  const S = splineSamples, T = splineTangents, N = S.length;
  if (N < 2 || !T || T.length < N) return;
  const ST = circuitStyle();
  const closed = state.roadClosed;
  const halfW = state.roadWidth * 0.5;
  const segN = closed ? N : (N - 1);

  // Virage ? (fenêtre de courbure ±W, partagée par la ligne de bord et les vibreurs)
  const W = 3;
  const isCurve = (i) => {
    const ip = (i - W + N) % N, iw = (i + W) % N;
    const t0 = T[ip], t1 = T[iw];
    const dot = Math.max(-1, Math.min(1, t0.x * t1.x + t0.z * t1.z));
    return Math.acos(dot) >= 0.14;
  };
  // Vibreurs d'un seul tenant : on prolonge chaque virage de quelques mètres.
  const curve = new Array(N).fill(false);
  for (let i = 0; i < N; i++) if (isCurve(i)) for (let d = -4; d <= 4; d++) curve[(i + d + N) % N] = true;
  buildShoulders(curve);

  // ── 1) Lignes de bord blanches continues (légèrement en retrait du bord) ──
  // Quasi à plat sur la route (la visibilité vient du polygonOffset, pas d'une
  // surélévation). Traçées SEULEMENT sur les droites : dans les virages, ce sont
  // les vibreurs qui marquent le bord (sinon la ligne blanche les recouvre).
  const eLat = halfW - 0.38, eHW = 0.13, eY = 0.13;
  const ePos = [], eIdx = [];
  let ev = 0;
  for (const side of [-1, 1]) {
    for (let i = 0; i < segN; i++) {
      const inFinish = _finishHalf > 0 && (i < _finishHalf || i >= N - _finishHalf);
      if (inFinish) continue;
      const a = S[i], b = S[(i + 1) % N];
      const ta = T[i], tb = T[(i + 1) % N];
      const pax = ta.z, paz = -ta.x, pbx = tb.z, pbz = -tb.x;
      const Ax = a.x + side * pax * eLat, Az = a.z + side * paz * eLat, Ay = a.y + eY;
      const Bx = b.x + side * pbx * eLat, Bz = b.z + side * pbz * eLat, By = b.y + eY;
      ePos.push(
        Ax - pax * eHW, Ay, Az - paz * eHW,
        Ax + pax * eHW, Ay, Az + paz * eHW,
        Bx + pbx * eHW, By, Bz + pbz * eHW,
        Bx - pbx * eHW, By, Bz - pbz * eHW
      );
      eIdx.push(ev, ev + 1, ev + 2, ev, ev + 2, ev + 3); ev += 4;
    }
  }
  if (ev > 0) {
    const eg = new THREE.BufferGeometry();
    eg.setAttribute('position', new THREE.Float32BufferAttribute(ePos, 3));
    eg.setIndex(eIdx); eg.computeVertexNormals();
    const em = new THREE.MeshBasicMaterial({
      color: ST.edge, side: THREE.DoubleSide,
      polygonOffset: true, polygonOffsetFactor: -8, polygonOffsetUnits: -8,
    });
    roadEdges = new THREE.Mesh(eg, em); roadEdges.renderOrder = 9; scene.add(roadEdges);
  }

  // ── 2) Vibreurs rouge/blanc, seulement dans les virages (discret) ──
  if (ST.kerbOn && showKerbs) {
    // Vibreurs posés SUR le bord de l'asphalte (à plat, au ras de la route) → ils
    // collent à la piste et ne flottent jamais au-dessus du talus. Visibilité par
    // polygonOffset (cf. matériau plus bas), pas par surélévation.
    const kHW = 0.62, kLat = halfW + kHW - 0.12, kY = 0.13, kUp = 0.09;
    const colRed = new THREE.Color(ST.kerb[0]), colWhite = new THREE.Color(ST.kerb[1]);
    const kPos = [], kIdx = [], kCol = [];
    // Largeur 0 → 1 sur quelques mètres aux extrémités : le vibreur naît du bord de piste.
    const taper = curve.map((c, i) => { if (!c) return 0; let d = 1; while (d < 7 && curve[(i + d) % N] && curve[(i - d + N) % N]) d++; return Math.min(1, (d - 1) / 6); });
    let kv = 0;
    for (const side of [-1, 1]) {
      let accum = 0;
      for (let i = 0; i < segN; i++) {
        const inx = (i + 1) % N;
        const a = S[i], b = S[inx];
        const wA = taper[i], wB = taper[inx];
        accum += Math.hypot(b.x - a.x, b.z - a.z);
        // Pas de vibreurs sur les ponts (ils ont leurs propres rambardes).
        if (sampleSegmentType[i] === 'bridge' || sampleSegmentType[inx] === 'bridge') continue;
        if (!curve[i]) continue;                    // seulement les vrais virages
        const ta = T[i], tb = T[inx];
        const pax = ta.z, paz = -ta.x, pbx = tb.z, pbz = -tb.x;
        const Ax = a.x + side * pax * kLat, Az = a.z + side * paz * kLat, Ay = a.y + kY;
        const Bx = b.x + side * pbx * kLat, Bz = b.z + side * pbz * kLat, By = b.y + kY;
        // Ruban plat rouge/blanc posé au sol (look d'origine, propre).
        kPos.push(
          // bord intérieur fixe, bord extérieur relevé et effilé
          Ax - side * pax * kHW, Ay, Az - side * paz * kHW,
          Ax - side * pax * kHW * (1 - 2 * wA), Ay + kUp * wA, Az - side * paz * kHW * (1 - 2 * wA),
          Bx - side * pbx * kHW * (1 - 2 * wB), By + kUp * wB, Bz - side * pbz * kHW * (1 - 2 * wB),
          Bx - side * pbx * kHW, By, Bz - side * pbz * kHW
        );
        const col = (Math.floor(accum / 2.4) % 2 === 0) ? colRed : colWhite;
        for (let q = 0; q < 4; q++) kCol.push(col.r, col.g, col.b);
        if (side > 0) kIdx.push(kv, kv + 1, kv + 2, kv, kv + 2, kv + 3); else kIdx.push(kv, kv + 2, kv + 1, kv, kv + 3, kv + 2);
        kv += 4;
      }
    }
    if (kv > 0) {
      const kg = new THREE.BufferGeometry();
      kg.setAttribute('position', new THREE.Float32BufferAttribute(kPos, 3));
      kg.setAttribute('color', new THREE.Float32BufferAttribute(kCol, 3));
      kg.setIndex(kIdx); kg.computeVertexNormals();
      const km = new THREE.MeshStandardMaterial({
        vertexColors: true, roughness: 1, metalness: 0.0, envMapIntensity: 0, side: THREE.DoubleSide,      // mat : le reflet du ciel rendait le rouge rose
        polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
      });
      roadKerbs = new THREE.Mesh(kg, km); roadKerbs.renderOrder = 8; roadKerbs.receiveShadow = true; scene.add(roadKerbs);
    }
  }
}

// Caisson de route : talus ARRONDI le long des deux bords. Au lieu d'un mur
// vertical (effet « flottant »), le bord s'évase doucement (profil smoothstep) et
// s'enfonce dans le sol → la route s'intègre au décor. Sans modifier le terrain.
function buildRoadSkirt() {
  if (roadSkirt) { scene.remove(roadSkirt); roadSkirt.geometry.dispose(); roadSkirt.material.dispose(); roadSkirt = null; }
  const S = splineSamples, T = splineTangents, N = S.length;
  if (N < 2 || !T || T.length < N) return;
  const halfW = state.roadWidth * 0.5;
  const lift = 0.12;
  const depth = 0.9;
  const flare = Math.min(0.6, halfW * 0.22);   // évasement DISCRET (plus étroit qu'avant)
  const inset = 0.05;                          // démarre légèrement sous l'asphalte
  const closed = state.roadClosed;
  const segN = closed ? N : N - 1;
  const M = 3;                                 // niveaux du profil (arrondi)
  // Profil : descente RAIDE au départ (dy ∝ t^0.6) et évasement LENT (lat ∝ t²) →
  // le talus plonge sous le sol immédiatement, plus d'anneau sombre horizontal
  // qui déborde sur le terrain.
  const prof = [];
  for (let k = 0; k <= M; k++) { const t = k / M; prof.push({ lat: flare * t * t, dy: -depth * Math.pow(t, 0.6) }); }
  const segBuilt = (i) => {
    if (i < 0 || i >= segN) return false;
    const j = (i + 1) % N;
    return sampleSegmentType[i] !== 'bridge' && sampleSegmentType[j] !== 'bridge';
  };
  // Point du profil : démarre à (halfW - inset), évasé vers l'extérieur (side) de `lat`.
  const pt = (idx, side, lat, dy) => {
    const p = S[idx], t = T[idx];
    const ox = t.z * side, oz = -t.x * side;
    return [p.x + ox * (halfW - inset + lat), p.y + lift + dy, p.z + oz * (halfW - inset + lat)];
  };
  const pos = [], idx = []; let v = 0;
  const quad = (a, b, c, d) => { pos.push(a[0],a[1],a[2], b[0],b[1],b[2], c[0],c[1],c[2], d[0],d[1],d[2]); idx.push(v, v+1, v+2, v, v+2, v+3); v += 4; };
  // Cap d'extrémité (jonction pont / bout de route) : ferme la section, par bandes.
  const capAt = (idxS) => {
    for (let k = 0; k < M; k++) {
      quad(pt(idxS, 1, prof[k].lat, prof[k].dy), pt(idxS, 1, prof[k+1].lat, prof[k+1].dy),
           pt(idxS, -1, prof[k+1].lat, prof[k+1].dy), pt(idxS, -1, prof[k].lat, prof[k].dy));
    }
  };
  for (let i = 0; i < segN; i++) {
    if (!segBuilt(i)) continue;
    const j = (i + 1) % N;
    for (const side of [1, -1]) {
      for (let k = 0; k < M; k++) {
        quad(pt(i, side, prof[k].lat, prof[k].dy), pt(i, side, prof[k+1].lat, prof[k+1].dy),
             pt(j, side, prof[k+1].lat, prof[k+1].dy), pt(j, side, prof[k].lat, prof[k].dy));
      }
    }
    if (!segBuilt(closed ? (i - 1 + segN) % segN : i - 1)) capAt(i);
    if (!segBuilt(closed ? (i + 1) % segN : i + 1)) capAt(j);
  }
  if (v === 0) return;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx); g.computeVertexNormals();
  const m = new THREE.MeshStandardMaterial({ color: 0x2c2f35, roughness: 0.95, metalness: 0.0, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
  roadSkirt = new THREE.Mesh(g, m); roadSkirt.receiveShadow = true; roadSkirt.castShadow = false;
  scene.add(roadSkirt);
}

function hasFixedHeights() {
  return roadPoints.length >= 2 && roadPoints.every(p => typeof p.h === 'number');
}

function rebuildRoad() {
  if (roadMesh) {
    scene.remove(roadMesh);
    roadMesh.geometry.dispose();
    roadMesh.material.dispose();
    roadMesh = null;
  }
  if (roadCenterline) {
    scene.remove(roadCenterline);
    roadCenterline.geometry.dispose();
    roadCenterline.material.dispose();
    roadCenterline = null;
  }
  if (roadEdges) {
    scene.remove(roadEdges);
    roadEdges.geometry.dispose();
    roadEdges.material.dispose();
    roadEdges = null;
  }
  if (roadKerbs) {
    scene.remove(roadKerbs);
    roadKerbs.geometry.dispose();
    roadKerbs.material.dispose();
    roadKerbs = null;
  }
  if (roadSkirt) {
    scene.remove(roadSkirt);
    roadSkirt.geometry.dispose();
    roadSkirt.material.dispose();
    roadSkirt = null;
  }

  // Restore natural heights — this undoes any previous road-flattening pass,
  // so moving / deleting the road reveals the original relief.
  restoreNaturalHeights();

  recomputeRoadCrossings();

  updateWaypointMarkers();
  if (roadPoints.length < 2) {
    splineSamples = [];
    splineTangents = [];
    sampleSegmentType = [];
    checkpointIndices = [];
    clearStructures();
    rebuildFinishLine();
    rebuildCheckpointVisuals();
    rebuildBarriers();
    buildCornerWalls();
    buildBridgeFlags();
    return;
  }

  // Build the spline (CatmullRom passes through every waypoint)
  // Tracé en blocs : chaque point porte sa hauteur (p.h), la route la suit telle quelle.
  const fixedH = hasFixedHeights();
  const pts = roadPoints.map(p => new THREE.Vector3(p.x, fixedH ? p.h : 0, p.z));
  const curve = new THREE.CatmullRomCurve3(
    pts, state.roadClosed, 'catmullrom', state.roadTension
  );

  const divisions = Math.max(60, roadPoints.length * (fixedH ? 6 : 24));
  const samples = curve.getPoints(divisions);
  const N = samples.length;

  // Ribbon vertices + collect tangents for shared use
  const halfW = state.roadWidth / 2;
  const positions = new Float32Array(N * 6);     // 2 verts × 3 coords per sample
  const indices = [];
  const up = new THREE.Vector3(0, 1, 0);
  const tangent = new THREE.Vector3();
  const perp = new THREE.Vector3();

  splineSamples = samples;
  splineTangents = new Array(N);

  // Assign a segment type to each spline sample. Catmull-Rom passes through
  // every waypoint, with uniform parameterization between them.
  sampleSegmentType = new Array(N);
  sampleIsCrossing = new Array(N).fill(false);
  const crossSegs = new Set();
  for (const c of roadCrossings) {
    const segs = c.upperSegs && c.upperSegs.length ? c.upperSegs : (c.upper >= 0 ? [c.upper] : []);
    for (const s of segs) crossSegs.add(s);
  }
  const K = roadPoints.length;
  const segCount = state.roadClosed ? K : (K - 1);
  for (let i = 0; i < N; i++) {
    const t = state.roadClosed ? (i / N) : (i / (N - 1));
    let segIdx = Math.floor(t * segCount);
    if (segIdx >= segCount) segIdx = segCount - 1;
    sampleSegmentType[i] = segmentTypes[segIdx] || 'normal';
    sampleIsCrossing[i] = crossSegs.has(segIdx);
  }

  // First pass: compute tangents only. The Y of each sample is set by
  // flattenTerrainUnderRoad below (smoothed plateau height).
  for (let i = 0; i < N; i++) {
    const prevIdx = state.roadClosed ? (i - 1 + N) % N : Math.max(0, i - 1);
    const nextIdx = state.roadClosed ? (i + 1) % N     : Math.min(N - 1, i + 1);
    tangent.subVectors(samples[nextIdx], samples[prevIdx]);
    tangent.y = 0;
    if (tangent.lengthSq() < 1e-8) tangent.set(0, 0, 1);
    tangent.normalize();
    splineTangents[i] = tangent.clone();
  }

  // Compute XZ arc length so rebuildFinishLine can size the checker strip
  {
    let arcLen = 0;
    for (let i = 1; i < N; i++) {
      const dx = samples[i].x - samples[i-1].x;
      const dz = samples[i].z - samples[i-1].z;
      arcLen += Math.sqrt(dx*dx + dz*dz);
    }
    // Each side of the strip covers ~0.8 m; convert to sample count.
    // Min 2 so the degenerate sample[N-1]=sample[0] edge doesn't eat the whole strip.
    _finishHalf = (state.roadClosed && arcLen > 2)
      ? Math.max(2, Math.round(0.8 * N / arcLen))
      : 0;
  }

  // Carve the terrain under the road and compute smoothed plateau heights.
  // Writes the final Y into each samples[i].y.
  flattenTerrainUnderRoad();
  rebuildBridgesAndTunnels();

  // Second pass: build the ribbon mesh, with left/right edges sitting at the
  // SAME height as the centerline (transversally flat road, no banking).
  // The +0.12 offset is generous enough to prevent z-fighting on steep slopes
  // where adjacent terrain quads can pop above the ribbon plane.
  for (let i = 0; i < N; i++) {
    const p = samples[i];
    const t = splineTangents[i];
    perp.set(t.z, 0, -t.x);
    const lx = p.x + perp.x * halfW, lz = p.z + perp.z * halfW;
    const rx = p.x - perp.x * halfW, rz = p.z - perp.z * halfW;
    const y = p.y + 0.12;
    const o = i * 6;
    positions[o]   = lx; positions[o+1] = y; positions[o+2] = lz;
    positions[o+3] = rx; positions[o+4] = y; positions[o+5] = rz;
  }

  const segments = state.roadClosed ? N : N - 1;
  for (let i = 0; i < segments; i++) {
    // Leave a gap where the checker ribbon will sit flush with the road surface
    if (_finishHalf > 0 && (i < _finishHalf || i >= N - _finishHalf)) continue;
    const a = (i * 2) % (N * 2);
    const b = (i * 2 + 1) % (N * 2);
    const c = ((i + 1) * 2) % (N * 2);
    const d = ((i + 1) * 2 + 1) % (N * 2);
    indices.push(a, b, c, b, d, c);
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  g.setIndex(indices);
  g.computeVertexNormals();
  // Texture déroulée le long de la piste (nombre entier de motifs → pas de raccord).
  const uvs = new Float32Array(N * 4);
  let run = 0;
  const runs = samples.map((p, i) => (run += i ? Math.hypot(p.x - samples[i - 1].x, p.z - samples[i - 1].z) : 0));
  for (let i = 0; i < N; i++) uvs.set([0, runs[i] / 34, 1, runs[i] / 34], i * 4);
  g.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));

  const m = new THREE.MeshStandardMaterial({
    map: asphaltTexture(),
    color: circuitStyle().asphalt, roughness: 0.92, metalness: 0.0,
    polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
  });
  if (RENDU) { m.color.multiplyScalar(0.72); RENDU.matiere(m, 'route', { route: true, k: 0.13, grain: 0.5, ech: 1.7, rug: [0.90, 1.0], sature: 0.5, lum: 1 }); m.envMapIntensity = 0.45; }
  roadMesh = new THREE.Mesh(g, m);
  roadMesh.receiveShadow = true;
  roadMesh.frustumCulled = false;
  scene.add(roadMesh);

  // Centerline — bandes blanches en mesh séparé. À angle rasant (cockpit/chase
  // regardant le long de la route), la précision Z du depth buffer rend
  // 8cm de lift insuffisant — la ligne disparaît derrière le tarmac. Donc :
  //   - Y_LIFT 0.18 + polygonOffset agressif pour traverser la précision Z
  //   - largeur fine (12 cm) pour rester réaliste comme un vrai marquage
  //   - on saute la zone du damier finish-line (cf. _finishHalf)
  const DASH_LEN = 2.2, GAP_LEN = 3.6, CYCLE = DASH_LEN + GAP_LEN;
  const HW = 0.09;
  const Y_LIFT = 0.13;
  const cLPos = [];
  const cLIdx = [];
  let vCount = 0;
  let accum = 0;
  const dashSegs = state.roadClosed ? N : (N - 1);
  for (let i = 0; i < dashSegs; i++) {
    const s0 = samples[i];
    const s1 = samples[(i + 1) % N];
    const dx = s1.x - s0.x, dy = s1.y - s0.y, dz = s1.z - s0.z;
    const segLenH = Math.sqrt(dx*dx + dz*dz);
    if (segLenH < 1e-5) continue;
    // Saute la zone du damier départ/arrivée pour ne pas masquer le checker.
    // On laisse accum incrémenter quand même, pour que la phase des dashes
    // reste continue de l'autre côté du damier.
    const inFinish = _finishHalf > 0 && (i < _finishHalf || i >= N - _finishHalf);
    const subDiv = Math.max(1, Math.ceil(segLenH / 0.2));
    const subLen = segLenH / subDiv;
    const tx = dx / segLenH, tz = dz / segLenH;
    const px = tz, pz = -tx;
    for (let k = 0; k < subDiv; k++) {
      const t0 = k / subDiv, t1 = (k + 1) / subDiv;
      const phase = accum % CYCLE;
      if (!inFinish && phase < DASH_LEN) {
        const p0x = s0.x + dx * t0, p0y = s0.y + dy * t0 + Y_LIFT, p0z = s0.z + dz * t0;
        const p1x = s0.x + dx * t1, p1y = s0.y + dy * t1 + Y_LIFT, p1z = s0.z + dz * t1;
        cLPos.push(
          p0x - px*HW, p0y, p0z - pz*HW,
          p0x + px*HW, p0y, p0z + pz*HW,
          p1x + px*HW, p1y, p1z + pz*HW,
          p1x - px*HW, p1y, p1z - pz*HW
        );
        cLIdx.push(vCount, vCount+1, vCount+2, vCount, vCount+2, vCount+3);
        vCount += 4;
      }
      accum += subLen;
    }
  }
  const lineGeo = new THREE.BufferGeometry();
  lineGeo.setAttribute('position', new THREE.Float32BufferAttribute(cLPos, 3));
  lineGeo.setIndex(cLIdx);
  lineGeo.computeVertexNormals();
  const lineMat = new THREE.MeshBasicMaterial({
    color: circuitStyle().dash,
    side: THREE.DoubleSide,
    transparent: false, depthWrite: false,      // la bande turbo la recouvre
    polygonOffset: true,
    polygonOffsetFactor: -8,
    polygonOffsetUnits: -8,
  });
  roadCenterline = new THREE.Mesh(lineGeo, lineMat);
  roadCenterline.renderOrder = 10;
  scene.add(roadCenterline);

  // Lignes de bord blanches + vibreurs rouge/blanc dans les virages.
  buildRoadEdgesAndKerbs();
  // Caisson : épaisseur sous la route (flancs qui s'enfoncent dans le sol).
  buildRoadSkirt();

  // Build derived race elements
  rebuildFinishLine();
  rebuildCheckpointVisuals();
  rebuildBarriers();
  buildCornerWalls();
  buildBridgeFlags();
  // Retire les objets qui se retrouvent SUR la route (ou hors map) après (re)tracé.
  if (typeof pruneBlockedObjects === 'function') pruneBlockedObjects();
}

// ────────── FINISH LINE / CHECKPOINTS / BARRIERS ──────────
// Checker texture for the finish line, generated once
const finishTex = (() => {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  const sz = 8;
  for (let y = 0; y < 64; y += sz) {
    for (let x = 0; x < 64; x += sz) {
      g.fillStyle = ((x/sz) + (y/sz)) % 2 === 0 ? '#f4f4f4' : '#181818';
      g.fillRect(x, y, sz, sz);
    }
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.NearestFilter;
  return t;
})();

// Terrasse (nivelle) le terrain sous une empreinte ~circulaire à targetY, avec
// fondu doux sur les bords. Sert à asseoir les tribunes À LA HAUTEUR DE LA ROUTE :
// creuse si le sol est trop haut, remblaie s'il est trop bas. Ne touche que
// posAttr (même logique que flattenTerrainUnderObjects) ; normales recalculées
// par l'appelant.
function terraceTerrainPad(cx, cz, targetY, Rin) {
  const arr = posAttr.array;
  const half = TERRAIN_SIZE / 2;
  const step = TERRAIN_SIZE / (TERRAIN_RES - 1);
  const Rout = Rin * 1.35;
  const ix0 = Math.max(0, Math.floor((cx - Rout + half) / step));
  const ix1 = Math.min(TERRAIN_RES - 1, Math.ceil((cx + Rout + half) / step));
  const iz0 = Math.max(0, Math.floor((cz - Rout + half) / step));
  const iz1 = Math.min(TERRAIN_RES - 1, Math.ceil((cz + Rout + half) / step));
  for (let iz = iz0; iz <= iz1; iz++) {
    for (let ix = ix0; ix <= ix1; ix++) {
      const vx = -half + ix * step, vz = -half + iz * step;
      const d = Math.hypot(vx - cx, vz - cz);
      if (d > Rout) continue;
      let w = d <= Rin ? 1 : 1 - (d - Rin) / (Rout - Rin);
      w = w * w * (3 - 2 * w);                 // smoothstep
      const idx = (iz * TERRAIN_RES + ix) * 3 + 1;
      const vNew = arr[idx] * (1 - w) + targetY * w;
      if (vNew < arr[idx]) arr[idx] = vNew;    // CREUSE seulement : jamais remblayer (l'échafaudage gère le vide)
    }
  }
  posAttr.needsUpdate = true;
}

function rebuildFinishLine() {
  if (finishLineMesh) {
    scene.remove(finishLineMesh);
    finishLineMesh.geometry.dispose();
    finishLineMesh.material.dispose();
    finishLineMesh.material.map = null;
    finishLineMesh = null;
  }
  // Dispose previous arch if any
  if (startArchGroup) {
    scene.remove(startArchGroup);
    startArchGroup.traverse(o => {
      if (o.geometry) o.geometry.dispose();
      if (o.material) {
        if (o.material.map) o.material.map.dispose();
        o.material.dispose();
      }
    });
    startArchGroup = null;
    startArchPanelMesh = null;
    startArchPanelTexture = null;
    startArchPanelCanvas = null;
    standColliders = [];
  }
  if (splineSamples.length < 2) return;

  // ── Checker ribbon: fills the gap left in the road mesh, same height as road ──
  if (state.roadClosed && _finishHalf >= 1) {
    const N = splineSamples.length;
    const halfW = state.roadWidth / 2;

    // Collect sample indices: end of circuit → sample 0 → start of circuit
    const stripIdx = [];
    for (let i = N - _finishHalf; i < N; i++) stripIdx.push(i);
    for (let i = 0; i <= _finishHalf; i++) stripIdx.push(i);
    const M = stripIdx.length;

    const fPos = new Float32Array(M * 2 * 3);
    const fUvs = new Float32Array(M * 2 * 2);
    const fIdx = [];

    // Measure total strip arc length first (for square UV mapping)
    let totalStripLen = 0;
    for (let k = 1; k < M; k++) {
      const a = splineSamples[stripIdx[k-1]], b = splineSamples[stripIdx[k]];
      const dx = b.x - a.x, dz = b.z - a.z;
      totalStripLen += Math.sqrt(dx*dx + dz*dz);
    }
    // Number of checker squares across width (always 8 for a tidy pattern)
    const sqSize = state.roadWidth / 8;
    const vRepeat = totalStripLen / sqSize / 8; // texture v range

    let arcSoFar = 0;
    for (let k = 0; k < M; k++) {
      const si = stripIdx[k];
      const sp = splineSamples[si];
      const t  = splineTangents[si];
      const y  = sp.y + 0.12;
      const lx = sp.x + t.z * halfW, lz = sp.z - t.x * halfW;
      const rx = sp.x - t.z * halfW, rz = sp.z + t.x * halfW;

      const o = k * 6;
      fPos[o]   = lx; fPos[o+1] = y; fPos[o+2] = lz;
      fPos[o+3] = rx; fPos[o+4] = y; fPos[o+5] = rz;

      const v = (arcSoFar / Math.max(totalStripLen, 0.001)) * vRepeat;
      fUvs[k*4]   = 0; fUvs[k*4+1] = v;
      fUvs[k*4+2] = 1; fUvs[k*4+3] = v;

      if (k < M - 1) {
        const sp2 = splineSamples[stripIdx[k+1]];
        const dx = sp2.x - sp.x, dz = sp2.z - sp.z;
        arcSoFar += Math.sqrt(dx*dx + dz*dz);
        const a2 = k*2, b2 = k*2+1, c2 = k*2+2, d2 = k*2+3;
        fIdx.push(a2, b2, c2, b2, d2, c2);
      }
    }

    const fGeo = new THREE.BufferGeometry();
    fGeo.setAttribute('position', new THREE.BufferAttribute(fPos, 3));
    fGeo.setAttribute('uv',       new THREE.BufferAttribute(fUvs, 2));
    fGeo.setIndex(fIdx);
    fGeo.computeVertexNormals();

    const fTex = finishTex.clone();
    fTex.colorSpace = THREE.SRGBColorSpace;
    fTex.wrapS = fTex.wrapT = THREE.RepeatWrapping;
    fTex.magFilter = THREE.NearestFilter;
    fTex.needsUpdate = true;

    const fMat = new THREE.MeshStandardMaterial({
      map: fTex, roughness: 0.75,
      side: THREE.DoubleSide,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    });
    finishLineMesh = new THREE.Mesh(fGeo, fMat);
    finishLineMesh.receiveShadow = true;
    scene.add(finishLineMesh);
  }

  // ── Build the start/finish arch above the line ──
  const p = splineSamples[0];
  const tangent = splineTangents[0];
  startArchGroup = new THREE.Group();
  const archWidth  = state.roadWidth + 1.8;   // wider than the road so cars fit
  const archHeight = 5.4;                      // assez haut pour ne jamais masquer la piste
  const poleRadius = 0.26;
  const beamThick  = 0.45;

  // Portique : deux tours en treillis sur socles, poutre treillis, feux et drapeaux.
  {
    const RED = 0xd8362a, CREAM = 0xf6f1e8, STEEL = 0xb8c0c8, DARK = 0x2b2f36, g = [], up = new THREE.Vector3(0, 1, 0);
    const bx = (w, h, l, x, y, z, hex, r = 0.04) => g.push(_tint(new RoundedBoxGeometry(w, h, l, 1, r).translate(x, y, z), hex));
    const tube = (a, b, r, hex) => {
      const A = new THREE.Vector3(...a), d = new THREE.Vector3(...b).sub(A), L = d.length();
      g.push(_tint(new THREE.CylinderGeometry(r, r, L, 7).applyQuaternion(new THREE.Quaternion().setFromUnitVectors(up, d.normalize())).translate((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2), hex));
    };
    const e = 0.34, top = archHeight + 0.95;
    for (const sd of [-1, 1]) {
      const cx = sd * (archWidth / 2 + 0.25);
      bx(1.25, 0.9, 1.25, cx, -0.2, 0, 0xb9b1a4, 0.08); bx(1.05, 0.34, 1.05, cx, 0.40, 0, RED, 0.06); bx(1.0, 0.16, 1.0, cx, 0.62, 0, CREAM, 0.05);
      const n = 6, y0 = 0.68, H = top - y0;
      for (const a of [-e, e]) for (const b of [-e, e]) for (let k = 0; k < n; k++) tube([cx + a, y0 + H * k / n, b], [cx + a, y0 + H * (k + 1) / n, b], 0.075, k % 2 ? CREAM : RED);
      for (let k = 0; k < n; k++) {
        const y = y0 + H * k / n, y2 = y + H / n, f = k % 2 ? 1 : -1;
        for (const b of [-e, e]) { tube([cx - e * f, y, b], [cx + e * f, y2, b], 0.035, STEEL); tube([cx + b, y, -e * f], [cx + b, y2, e * f], 0.035, STEEL); }
      }
      bx(0.95, 0.14, 0.95, cx, top + 0.04, 0, DARK);
      tube([cx, top, 0], [cx, top + 1.7, 0], 0.045, CREAM);
      for (let r = 0; r < 3; r++) for (let c = 0; c < 4; c++) bx(0.25, 0.25, 0.03, cx + sd * (0.16 + c * 0.25), top + 1.55 - r * 0.25, Math.sin(c * 1.1) * 0.09, (r + c) % 2 ? DARK : CREAM, 0.004);
    }
    const x0 = archWidth / 2, m = Math.round(archWidth / 1.1), yb = archHeight - 0.35;
    for (const y of [yb, top]) for (const b of [-e, e]) tube([-x0, y, b], [x0, y, b], 0.07, RED);
    for (let k = 0; k < m; k++) {
      const xa = -x0 + 2 * x0 * k / m, xb = -x0 + 2 * x0 * (k + 1) / m, f = k % 2;
      for (const b of [-e, e]) tube([xa, f ? yb : top, b], [xb, f ? top : yb, b], 0.035, STEEL);
      tube([xa, top, -e], [xa, top, e], 0.035, STEEL); tube([xa, yb, -e], [xa, yb, e], 0.035, STEEL);
    }
    bx(2.7, 0.62, 0.24, 0, yb - 0.52, -0.42, DARK, 0.08);                       // rampe de feux
    for (let k = 0; k < 5; k++) for (const z of [-0.55, -0.29]) g.push(_tint(new THREE.CylinderGeometry(0.17, 0.17, 0.05, 14).rotateX(Math.PI / 2).translate(-1 + k * 0.5, yb - 0.52, z), 0x15181c));
    const arch = new THREE.Mesh(mergeGeometries(g), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0.1 }));
    arch.castShadow = arch.receiveShadow = true; startArchGroup.add(arch);
    feuxMats = [0, 1, 2, 3, 4].map(k => {                                         // lampes allumées par feuxDepart()
      const mat = new THREE.MeshStandardMaterial({ roughness: 0.4 });
      for (const z of [-0.60, -0.24]) { const l = new THREE.Mesh(new THREE.SphereGeometry(0.19, 14, 10), mat); l.scale.z = 0.35; l.position.set(-1 + k * 0.5, yb - 0.52, z); startArchGroup.add(l); }
      return mat;
    });
    feuxDepart(feuxEtat);
  }

  // Dynamic text panel hanging from the beam
  startArchPanelCanvas = document.createElement('canvas');
  startArchPanelCanvas.width = 512;
  startArchPanelCanvas.height = 128;
  startArchPanelTexture = new THREE.CanvasTexture(startArchPanelCanvas);
  startArchPanelTexture.colorSpace = THREE.SRGBColorSpace;
  // Initial text — will be replaced when entering test mode
  drawArchPanelText('DÉPART');
  const panelW = Math.min(archWidth - 0.4, 6.4);
  const panelH = panelW * (startArchPanelCanvas.height / startArchPanelCanvas.width);
  const panelGeo = new THREE.PlaneGeometry(panelW, panelH);
  const panelMat = new THREE.MeshBasicMaterial({
    map: startArchPanelTexture, side: THREE.DoubleSide,
    // No transparency — the canvas itself is fully opaque, and a transparent
    // material lets you see the road through the panel which looks broken.
  });
  startArchPanelMesh = new THREE.Mesh(panelGeo, panelMat);
  startArchPanelMesh.position.set(0, archHeight + 0.35, 0.47);
  { const f = new THREE.Mesh(new RoundedBoxGeometry(panelW + 0.24, panelH + 0.24, 0.9, 1, 0.08), new THREE.MeshStandardMaterial({ color: 0xf6f1e8, roughness: 0.6 })); f.position.set(0, archHeight + 0.35, 0); f.castShadow = true; startArchGroup.add(f); }
  startArchGroup.add(startArchPanelMesh);
  // Mirror panel on the other side so racers see it both arriving and leaving
  const panelBack = new THREE.Mesh(panelGeo, panelMat);
  panelBack.position.set(0, archHeight + 0.35, -0.47);
  panelBack.rotation.y = Math.PI;
  startArchGroup.add(panelBack);

  // ── Tribunes (gradins) de chaque côté de la ligne de départ ──
  // Posées en coords locales du groupe (déjà orienté le long de la piste) ;
  // disposées avec le reste de l'arche au prochain rebuild.
  {
    const standFrame = new THREE.MeshStandardMaterial({ color: 0xc9ced6, roughness: 0.7, metalness: 0.15 });
    const standStep  = new THREE.MeshStandardMaterial({ color: 0x59616d, roughness: 0.82, metalness: 0.04 });
    const standPaint = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.75, side: THREE.DoubleSide });
    const crowdCols = [0xd8412f, 0xe8ae35, 0x4585c4, 0x6f9a4a, 0xf1e7d6, 0xd97b3a, 0x7d5a8c];
    const skin = [0xf0c39a, 0xc98d62, 0x8a5a3c, 0xe0a97c];
    const rows = 4, rowDepth = 0.72, rowRise = 0.42, standLen = 6.0;
    const halfW = state.roadWidth * 0.5;
    const buildStand = (sign) => {
      const s = new THREE.Group(), people = [], paint = [];
      for (let i = 0; i < rows; i++) {
        const h = rowRise * (i + 1);
        const step = new THREE.Mesh(new RoundedBoxGeometry(rowDepth, h, standLen, 1, 0.03), standStep);
        step.position.set(i * rowDepth + rowDepth / 2, h / 2, 0);
        step.castShadow = step.receiveShadow = true; s.add(step);
        for (let k = 0; k < 9; k++) {                       // un siège coque par place
          const pz = -standLen / 2 + 0.45 + k * (standLen - 0.9) / 8, px = i * rowDepth + rowDepth / 2 + 0.05, hex = (k + i) % 2 ? 0xd8362a : 0xf6f1e8;
          paint.push(_tint(new RoundedBoxGeometry(0.42, 0.10, 0.50, 1, 0.03).translate(px, h + 0.10, pz), hex), _tint(new RoundedBoxGeometry(0.08, 0.42, 0.50, 1, 0.03).rotateZ(-0.12).translate(px + 0.24, h + 0.30, pz), hex));
        }
        const seatY = h + 0.2;
        for (let k = 0; k < 9; k++) {
          const q = i * 9 + k;
          if (q % 7 === 3) continue;                       // quelques places vides
          const px = i * rowDepth + rowDepth / 2, pz = -standLen / 2 + 0.45 + k * (standLen - 0.9) / 8;
          const up = q % 3 === 0 ? 0.16 : 0, col = crowdCols[(q * 5) % crowdCols.length];
          const add = (g, hex) => people.push(_tint(g.index ? g.toNonIndexed() : g, hex));
          add(new THREE.CylinderGeometry(0.13, 0.19, 0.46 + up, 6).translate(px, seatY + 0.03 + up / 2, pz), col);
          add(new THREE.IcosahedronGeometry(0.13, 1).translate(px, seatY + 0.40 + up, pz), skin[q % skin.length]);
          if (up) for (const d of [-1, 1])                 // ceux-là lèvent les bras
            add(new THREE.BoxGeometry(0.07, 0.34, 0.07).rotateX(d * 0.45).translate(px, seatY + 0.46, pz + d * 0.23), col);
        }
      }
      const crowd = new THREE.Mesh(mergeGeometries(people), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, flatShading: true }));
      crowd.castShadow = true; s.add(crowd);
      const pb = (w, h, l, x, y, z, hex) => paint.push(_tint(new RoundedBoxGeometry(w, h, l, 1, Math.min(w, h, l) * 0.2).translate(x, y, z), hex));
      for (let k = 0; k < 12; k++) for (let r = 0; r < 2; r++) pb(0.08, 0.28, standLen / 12, -0.14, 0.18 + r * 0.28, -standLen / 2 + (k + 0.5) * standLen / 12, (k + r) % 2 ? 0x2b2f36 : 0xf6f1e8);   // bandeau à damier
      pb(0.14, 0.08, standLen + 0.1, -0.14, 0.64, 0, 0xd8362a); pb(0.07, 0.07, standLen, -0.14, 0.92, 0, 0xdfe3e8);
      for (let k = 0; k < 5; k++) pb(0.06, 0.34, 0.06, -0.14, 0.78, -standLen / 2 + 0.1 + k * (standLen - 0.2) / 4, 0xdfe3e8);
      const backX = rows * rowDepth;
      const roofY = rowRise * rows + 2.1;
      // flancs en escalier et fond
      for (const dz of [-1, 1]) for (let i = 0; i < rows; i++) pb(rowDepth, rowRise * (i + 1) + 0.55, 0.12, (i + 0.5) * rowDepth, (rowRise * (i + 1) + 0.55) / 2, dz * (standLen / 2 + 0.06), i % 2 ? 0xf6f1e8 : 0xd8362a);
      pb(0.12, rowRise * rows + 1.0, standLen + 0.24, backX + 0.02, (rowRise * rows + 1.0) / 2, 0, 0xe9e2d4);
      const postGeo = new THREE.CylinderGeometry(0.08, 0.08, roofY, 8);
      for (const dz of [-standLen / 2 + 0.3, standLen / 2 - 0.3]) {
        const post = new THREE.Mesh(postGeo, standFrame);
        post.position.set(backX - 0.3, roofY / 2, dz); post.castShadow = true; s.add(post);
      }
      const nb = 10, bw = (standLen + 0.6) / nb;                 // auvent rayé, incliné, avec lambrequin
      for (let k = 0; k < nb; k++) {
        const z = -standLen / 2 - 0.3 + (k + 0.5) * bw, hex = k % 2 ? 0xf6f1e8 : 0xd8362a;
        paint.push(_tint(new THREE.BoxGeometry(backX + 0.9, 0.10, bw).rotateZ(-0.13).translate(backX / 2 - 0.05, roofY + 0.05, z), hex));
        paint.push(_tint(new THREE.CylinderGeometry(bw / 2, bw / 2, 0.06, 10, 1, false, 0, Math.PI).rotateX(Math.PI / 2).rotateZ(Math.PI / 2).rotateY(0).translate(-0.50, roofY + 0.24, z), hex));
      }
      for (const dz of [-1, 1]) {
        paint.push(_tint(new THREE.CylinderGeometry(0.035, 0.035, 1.3, 6).translate(backX - 0.1, roofY + 0.55, dz * standLen / 2), 0xf6f1e8));
        pb(0.04, 0.42, 0.8, backX - 0.1, roofY + 0.95, dz * standLen / 2 - 0.42, dz > 0 ? 0xffc62e : 0x3f7fc4);
      }
      const deco = new THREE.Mesh(mergeGeometries(paint), standPaint); deco.castShadow = deco.receiveShadow = true; s.add(deco);
      s.position.x = sign * (halfW + 1.5);
      if (sign < 0) s.rotation.y = Math.PI;   // miroir pour le côté opposé
      // Tribune À LA HAUTEUR DE LA ROUTE : on la pose au niveau de la route, puis on
      // TERRASSE le terrain sous son empreinte à cette même hauteur (creuse si le sol
      // est trop haut, remblaie s'il est trop bas) → jamais flottante ni ensevelie,
      // et toujours alignée avec la piste. (Le groupe parent est à p.y, rotation Y
      // seule → y local = Δ altitude direct.)
      s.position.y = -0.02;                       // base pile au niveau de la route
      const rotY = Math.atan2(tangent.x, tangent.z);
      const cosR = Math.cos(rotY), sinR = Math.sin(rotY);
      const halfDepth = (rows * rowDepth) / 2, halfLen = standLen / 2;
      const cLx = sign * (halfW + 1.5 + halfDepth);
      // Terrassement CREUSE-SEULEMENT : rabaisse le sol trop haut au niveau route ;
      // ne remblaie jamais (sol plus bas → on laisse, l'échafaudage supporte).
      terraceTerrainPad(p.x + cLx * cosR, p.z - cLx * sinR, p.y, Math.hypot(halfDepth + 0.3, halfLen + 0.3));
      // Profondeur d'échafaudage = plus grand vide sous l'empreinte → les pieds
      // atteignent TOUJOURS le sol réel (terrain naturel non remblayé).
      let minGround = p.y;
      for (const dl of [-halfDepth, 0, halfDepth]) for (const dz of [-halfLen, 0, halfLen]) {
        const lx2 = cLx + dl;
        const gy = sampleNaturalHeightAt(p.x + lx2 * cosR + dz * sinR, p.z - lx2 * sinR + dz * cosR);
        if (gy < minGround) minGround = gy;
      }
      const legDepth = Math.max(0.25, (p.y - minGround) + 0.35);
      // Échafaudage : pieds + traverses jusqu'au sol → tribune SUPPORTÉE quand elle
      // est en hauteur. Sur sol nivelé (creusé), pieds courts/enterrés = invisibles.
      {
        const xs = [0.25, backX - 0.25];
        const zs = [-halfLen + 0.4, 0, halfLen - 0.4];
        const legGeo = new THREE.CylinderGeometry(0.05, 0.05, legDepth, 8);
        for (const lxp of xs) for (const lzp of zs) {
          const leg = new THREE.Mesh(legGeo, standFrame);
          leg.position.set(lxp, -legDepth / 2, lzp); s.add(leg);
        }
        if (legDepth > 0.7) {                            // traverses seulement si vraiment en hauteur
          for (const hy of [-legDepth * 0.35, -legDepth * 0.7]) {
            for (const lzp of zs) {
              const railX = new THREE.Mesh(new THREE.BoxGeometry(backX - 0.5, 0.05, 0.05), standFrame);
              railX.position.set(backX / 2, hy, lzp); s.add(railX);
            }
            for (const lxp of xs) {
              const railZ = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.05, standLen - 0.8), standFrame);
              railZ.position.set(lxp, hy, 0); s.add(railZ);
            }
          }
        }
      }
      return s;
    };
    startArchGroup.add(buildStand(1));
    startArchGroup.add(buildStand(-1));
    geo.computeVertexNormals();   // les pads de terrassement ont modifié le terrain → relighting
    // Ancre caméra « Estrade » : en hauteur au-dessus de la tribune droite, regarde
    // la voiture → on pilote depuis l'estrade, comme un pilote RC sur son rostre.
    {
      const rotY = Math.atan2(tangent.x, tangent.z);
      const cosR = Math.cos(rotY), sinR = Math.sin(rotY);
      const halfDepth = (rows * rowDepth) / 2;
      const lxA = halfW + 1.5 + halfDepth + 1.2;
      const roofY = rowRise * rows + 2.1;
      estradeCamAnchor = new THREE.Vector3(p.x + lxA * cosR, p.y + roofY + 2.6, p.z - lxA * sinR);
    }
    // Colliders des tribunes : le groupe est orienté le long de la piste, on
    // calcule donc les centres en coordonnées MONDE pour bloquer la voiture.
    standColliders = [];
    const rotY = Math.atan2(tangent.x, tangent.z);
    const cosR = Math.cos(rotY), sinR = Math.sin(rotY);
    const cDepth = halfW + 1.5 + (rows * rowDepth) / 2;   // centre (profondeur) de la tribune
    for (const sgn of [-1, 1]) {
      const lx = sgn * cDepth;
      for (const lz of [-2.25, -0.75, 0.75, 2.25])
        standColliders.push({ x: p.x + lx * cosR + lz * sinR, z: p.z - lx * sinR + lz * cosR, r: 0.8 });
    }
  }

  // Place the whole group at the start point, oriented along the road tangent
  startArchGroup.position.set(p.x, p.y, p.z);
  startArchGroup.rotation.y = Math.atan2(tangent.x, tangent.z);
  scene.add(startArchGroup);
}

// Draw text on the arch panel. Called whenever the lap state changes.
function drawArchPanelText(text, color = '#ffffff') {
  if (!startArchPanelCanvas) return;
  const ctx = startArchPanelCanvas.getContext('2d');
  const W = startArchPanelCanvas.width, H = startArchPanelCanvas.height;
  ctx.clearRect(0, 0, W, H);
  // Solid background plate (fully opaque)
  ctx.fillStyle = '#141820';
  ctx.fillRect(0, 0, W, H);
  // Red top/bottom borders for race vibe
  ctx.fillStyle = '#d64646';
  ctx.fillRect(0, 0, W, 8);
  ctx.fillRect(0, H - 8, W, 8);
  // Text
  ctx.fillStyle = color;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = 'bold 64px system-ui, -apple-system, sans-serif';
  ctx.fillText(text, W / 2, H / 2 + 4);
  if (startArchPanelTexture) startArchPanelTexture.needsUpdate = true;
}

// Update the arch panel based on current race state.
// Call sites: race start, lap change, race end.
// Timer that flips the arch panel from "DERNIER TOUR" to "ARRIVÉE" partway
// through the final lap, so the player sees the finish coming.
let _archArrivalTimer = null;
const ARRIVAL_HINT_DELAY_MS = 5000;

function updateArchPanel() {
  if (!startArchPanelCanvas) return;
  // Not in race (editor mode) → "DÉPART"
  if (!state.testMode && !_paused) {
    drawArchPanelText('DÉPART');
    return;
  }
  // Race finished → "ARRIVÉE"
  if (race.finished) {
    drawArchPanelText('ARRIVÉE', '#ffd44d');
    return;
  }
  // Race not started yet (before first line crossing) → "DÉPART"
  if (!race.active) {
    drawArchPanelText('DÉPART');
    return;
  }
  // Race in progress
  const lap = race.lap;
  const target = state.lapTarget || 1;
  // On the final lap → show "DERNIER TOUR" first, then "ARRIVÉE" after a delay
  if (lap === target) {
    if (race._showArrival) {
      drawArchPanelText('ARRIVÉE', '#ffd44d');
      return;
    }
    drawArchPanelText('DERNIER TOUR', '#ffd44d');
    if (!_archArrivalTimer) {
      _archArrivalTimer = setTimeout(() => {
        _archArrivalTimer = null;
        race._showArrival = true;
        if (state.testMode && race.active && !race.finished && race.lap === (state.lapTarget || 1)) {
          drawArchPanelText('ARRIVÉE', '#ffd44d');
        }
      }, ARRIVAL_HINT_DELAY_MS);
    }
    return;
  }
  // Not on the final lap any more — clear the arrival hint state
  if (_archArrivalTimer) { clearTimeout(_archArrivalTimer); _archArrivalTimer = null; }
  race._showArrival = false;
  drawArchPanelText(`TOUR ${lap}/${target}`);
}

function rebuildCheckpointVisuals() {
  // Clear previous
  while (checkpointGroup.children.length) {
    const c = checkpointGroup.children[0];
    c.geometry?.dispose();
    c.material?.dispose();
    checkpointGroup.remove(c);
  }
  checkpointIndices = [];

  if (splineSamples.length < 4) return;
  const N = splineSamples.length;
  const count = Math.max(3, Math.min(state.checkpointCount, Math.floor(N / 4)));
  for (let i = 0; i < count; i++) {
    checkpointIndices.push(Math.floor(i * N / count));
  }

  // Chaque checkpoint (sauf la ligne d'arrivée, idx 0) = deux BORNES sur les
  // bords de la route : mât clair + orbe lumineuse cyan + petit fanion, pour
  // bien le repérer de loin (look circuit, plus joli que les cônes).
  const roadW = state.roadWidth;
  const flagShape = new THREE.Shape(); flagShape.moveTo(0, 0.75); flagShape.lineTo(0.62, 0.95); flagShape.quadraticCurveTo(0.80, 2.35, 0.42, 2.95); flagShape.quadraticCurveTo(0.18, 3.18, 0, 2.95);
  const cloth = (sh, z, d) => new THREE.ExtrudeGeometry(sh, { depth: d, bevelEnabled: false, curveSegments: 7 }).translate(0, 0, z);
  const chev = y => { const c = new THREE.Shape(); c.moveTo(0.10, y); c.lineTo(0.34, y + 0.20); c.lineTo(0.58, y); c.lineTo(0.58, y + 0.17); c.lineTo(0.34, y + 0.37); c.lineTo(0.10, y + 0.17); return cloth(c, -0.035, 0.07); };
  const bandGeo = mergeGeometries([
    _tint(new THREE.CylinderGeometry(0.26, 0.32, 0.22, 12).translate(0, 0.08, 0), 0x2b2f36), _tint(new THREE.CylinderGeometry(0.16, 0.2, 0.14, 12).translate(0, 0.25, 0), 0xd8362a),
    _tint(new THREE.CylinderGeometry(0.035, 0.05, 2.9, 8).translate(0, 1.55, 0), 0xf6f1e8), _tint(cloth(flagShape, -0.02, 0.04), 0xffbe1f), ...[1.05, 1.55, 2.05].map(y => _tint(chev(y), 0xf6f1e8))]);
  const bandMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.65, side: THREE.DoubleSide, emissive: 0x3a2600, emissiveIntensity: 0.6 });

  for (let k = 1; k < checkpointIndices.length; k++) {
    const idx = checkpointIndices[k];
    const p = splineSamples[idx];
    const t = splineTangents[idx];
    const px = -t.z, pz = t.x;                 // perpendiculaire (travers de la route)
    const baseY = p.y;                          // hauteur de la route (gère les ponts)
    const faceY = Math.atan2(t.x, t.z);         // pour orienter le fanion face à la piste
    for (const sign of [-1, 1]) {
      const deck = sampleSegmentType[idx] === 'bridge', off = roadW / 2 + (deck ? 0.22 : 1.6);   // sur un pont : planté sur le parapet
      const m = new THREE.Mesh(bandGeo, bandMat);
      m.position.set(p.x + px * off * sign, baseY + (deck ? 0.85 : 0), p.z + pz * off * sign);
      m.rotation.y = faceY + (sign < 0 ? 0 : Math.PI);          // toile vers l'extérieur
      m.castShadow = true; checkpointGroup.add(m);
    }
  }
}

// Barrier post: red base + white tip (two cylinders merged for color stripe)
function makeBarrierPostGeo() {
  const c = (r0, r1, h, y, hex) => _tint(new THREE.CylinderGeometry(r0, r1, h, 12).translate(0, y, 0), hex);
  return mergeGeometries([c(0.20, 0.24, 0.10, 0.05, 0x2b2f36), c(0.11, 0.14, 0.26, 0.22, 0xd8362a), c(0.105, 0.11, 0.16, 0.43, 0xf6f1e8), c(0.10, 0.105, 0.20, 0.61, 0xd8362a), c(0.095, 0.10, 0.12, 0.77, 0xf6f1e8), c(0.05, 0.095, 0.07, 0.865, 0xd8362a)]);
}
const _barrierGeo = makeBarrierPostGeo();
const _barrierMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.7, metalness: 0 });

// Les barrières longent le bord de la route, quelle que soit sa largeur.
function barrierDist() { return state.roadWidth * 0.5 + 0.5; }

function rebuildBarriers() {
  if (barriersMesh) {
    scene.remove(barriersMesh);
    barriersMesh.dispose();
    barriersMesh = null;
  }
  barriersData = [];
  if (!state.barriersEnabled || splineSamples.length < 2) return;

  const N = splineSamples.length;
  const dist = barrierDist();
  const stepLen = 2.8;     // meters between posts along track
  const positions = [];    // {x, z, rotY}

  // Walk the spline by arc length to keep post spacing uniform.
  // We skip bridge/tunnel segments — those have their own railings/walls.
  let acc = 0;
  let nextPost = stepLen * 0.5;
  for (let i = 0; i < (state.roadClosed ? N : N - 1); i++) {
    const a = splineSamples[i];
    const b = splineSamples[(i + 1) % N];
    const dx = b.x - a.x, dz = b.z - a.z;
    const segLen = Math.sqrt(dx*dx + dz*dz);
    // If this sample belongs to a non-normal segment, skip placing posts here
    const skip = sampleSegmentType[i] !== 'normal';
    if (skip) {
      acc += segLen;
      // Reset cadence so the next normal stretch starts fresh
      while (nextPost <= acc) nextPost += stepLen;
      continue;
    }
    while (acc + segLen >= nextPost) {
      const t = (nextPost - acc) / segLen;
      const x = a.x + dx * t;
      const z = a.z + dz * t;
      const tx = dx / segLen, tz = dz / segLen;
      const px = -tz, pz = tx;
      const rotY = Math.atan2(tx, tz);
      positions.push({ x: x + px * dist, z: z + pz * dist, rotY });
      positions.push({ x: x - px * dist, z: z - pz * dist, rotY });
      barriersData.push({ x: x + px * dist, z: z + pz * dist });
      barriersData.push({ x: x - px * dist, z: z - pz * dist });
      nextPost += stepLen;
    }
    acc += segLen;
  }
  if (positions.length === 0) return;

  barriersMesh = new THREE.InstancedMesh(_barrierGeo, _barrierMat, positions.length);
  barriersMesh.castShadow = false;
  barriersMesh.receiveShadow = true;
  barriersMesh.frustumCulled = false;
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const e = new THREE.Euler();
  const v = new THREE.Vector3();
  const s = new THREE.Vector3(1, 1, 1);
  for (let i = 0; i < positions.length; i++) {
    const p = positions[i];
    const y = sampleTerrainHeight(p.x, p.z);
    v.set(p.x, y, p.z);
    e.set(0, p.rotY, 0);
    q.setFromEuler(e);
    m.compose(v, q, s);
    barriersMesh.setMatrixAt(i, m);
  }
  barriersMesh.instanceMatrix.needsUpdate = true;
  scene.add(barriersMesh);
}

function updateWaypointMarkers() {
  while (waypointGroup.children.length) waypointGroup.remove(waypointGroup.children[0]);
  for (let i = 0; i < roadPoints.length; i++) {
    const p = roadPoints[i];
    const y = sampleTerrainHeight(p.x, p.z) + 0.55;
    let mat = waypointMatMid;
    if (state.selectedWaypoint === i) {
      mat = waypointMatSelected;
    } else if (!state.roadClosed) {
      if (i === 0) mat = waypointMatStart;
      else if (i === roadPoints.length - 1) mat = waypointMatEnd;
    }
    const s = new THREE.Mesh(waypointSphereGeo, mat);
    s.position.set(p.x, y, p.z);
    // Make selected waypoint slightly bigger so it pops
    if (state.selectedWaypoint === i) s.scale.setScalar(1.4);
    // Tag for click detection
    s.userData.waypointIndex = i;
    waypointGroup.add(s);
  }
  waypointGroup.visible = state.tool === 'road';
}

function updateStatInfo() {
  // The bottom stats bar was removed — kept as a stub for legacy callers.
}

// ────────── OBJECTS (instanced placement) ──────────
state.objectType = 'tree';
state.objectDensity = 5;
const objectInstances = [];      // [{type, x, z, scale, rotY}]
const MAX_INSTANCES_PER_TYPE = 2000;

// Helper : applique une couleur unie (vertex colors) + retire les UV pour que
// toutes les géométries fusionnent proprement avec un matériau vertexColors.
function _tint(g, hex) {
  if (g.index) g = g.toNonIndexed();   // homogène (non-indexé) → fusion sûre, même mêlé à RoundedBoxGeometry
  const c = new THREE.Color(hex);
  const a = new Float32Array(g.attributes.position.count * 3);
  for (let i = 0; i < a.length; i += 3) { a[i] = c.r; a[i+1] = c.g; a[i+2] = c.b; }
  g.setAttribute('color', new THREE.BufferAttribute(a, 3));
  g.deleteAttribute('uv');
  return g;
}

// Dégradé vertical sur la pièce : base plus sombre → sommet plus clair. Donne
// le rendu « jouet ensoleillé » (volume doux) cohérent avec les voitures chibi.
function _grad(g, hexLo, hexHi) {
  if (g.index) g = g.toNonIndexed();
  const lo = new THREE.Color(hexLo), hi = new THREE.Color(hexHi);
  const pos = g.attributes.position;
  let minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < pos.count; i++) { const y = pos.getY(i); if (y < minY) minY = y; if (y > maxY) maxY = y; }
  const span = Math.max(1e-4, maxY - minY);
  const a = new Float32Array(pos.count * 3);
  const c = new THREE.Color();
  for (let i = 0; i < pos.count; i++) {
    c.copy(lo).lerp(hi, (pos.getY(i) - minY) / span);
    a[i*3] = c.r; a[i*3+1] = c.g; a[i*3+2] = c.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(a, 3));
  g.deleteAttribute('uv');
  return g;
}









// Lampadaire : socle + mât + bras + capot + ampoule claire (vrai éclairage
// fourni par le pool de PointLights la nuit). LAMP_HEAD_Y = hauteur de l'ampoule.
const LAMP_HEAD_Y = 3.0;








// Modèles Blender (decor3d.js) : couleurs et ombrage déjà cuits dans les sommets.
function decorGeo(name, mirror = false) {
  const d = DECOR[name], raw = t => { const b = atob(t), a = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) a[i] = b.charCodeAt(i); return a.buffer; };
  const P = Float32Array.from(new Int16Array(raw(d.p)), v => v / 4000), N = Float32Array.from(new Int8Array(raw(d.n)), v => v / 127);
  const C = Float32Array.from(new Uint8Array(raw(d.c)), v => Math.pow(v / 255, 2.2)), I = new Uint16Array(raw(d.i));
  if (mirror) { for (let i = 0; i < P.length; i += 3) { P[i] *= -1; N[i] *= -1; } for (let i = 0; i < I.length; i += 3) { const t = I[i]; I[i] = I[i + 1]; I[i + 1] = t; } }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(P, 3)); g.setAttribute('normal', new THREE.BufferAttribute(N, 3)); g.setAttribute('color', new THREE.BufferAttribute(C, 3));
  g.setIndex(new THREE.BufferAttribute(I, 1)); g.computeBoundingBox();
  return g;
}
const decorMat = (roughness = 0.8, env = 0.45) => new THREE.MeshStandardMaterial({ vertexColors: true, roughness, metalness: 0, envMapIntensity: env });
const OBJECT_DEFS = {
  tree: {
    plant: true,
    geo: decorGeo('tree'),
    mat: decorMat(),
    yOffset: 0,
    scaleRange: [0.7, 1.4],
    spreadFactor: 0.45,
    collisionRadius: 0.5,
    collisionElasticity: 0.85,
  },
  oak: {
    plant: true,
    geo: decorGeo('oak'),
    mat: decorMat(),
    yOffset: 0,
    scaleRange: [0.8, 1.3],
    spreadFactor: 0.55,
    collisionRadius: 0.6,
    collisionElasticity: 0.88,
  },
  birch: {
    plant: true,
    geo: decorGeo('birch'),
    mat: decorMat(),
    yOffset: 0,
    scaleRange: [0.85, 1.25],
    spreadFactor: 0.4,
    collisionRadius: 0.4,
    collisionElasticity: 0.8,
  },
  palm: {
    plant: true,
    geo: decorGeo('palm'),
    mat: decorMat(),
    yOffset: 0,
    scaleRange: [0.8, 1.15],
    spreadFactor: 0.5,
    collisionRadius: 0.45,
    collisionElasticity: 0.82,
  },
  rock: {
    geo: decorGeo('rock'),
    mat: decorMat(),
    yOffset: 0.05,
    scaleRange: [0.5, 1.4],
    spreadFactor: 0.55,
    collisionRadius: 0.6,
    collisionElasticity: 0.7,
  },
  cone: {
    light: 0.02,
    geo: decorGeo('cone'),
    mat: decorMat(),
    yOffset: 0,
    scaleRange: [0.85, 1.05],
    spreadFactor: 0.25,
    collisionRadius: 0.35,
    collisionElasticity: 0.4,
    single: true,                  // pose une-par-une
  },
  lamp: {
    geo: decorGeo('lamp'),
    mat: decorMat(),
    yOffset: 0,
    scaleRange: [0.95, 1.12],
    spreadFactor: 0.3,
    collisionRadius: 0.3,
    collisionElasticity: 0.85,
    single: true,                  // pose une-par-une (le long du circuit)
  },
  barrier: {
    light: 0.10,
    geo: decorGeo('barrier'),
    mat: decorMat(),
    yOffset: 0,
    scaleRange: [0.9, 1.1],
    spreadFactor: 0.3,
    collisionRadius: 0.7,
    collisionElasticity: 0.92,    // sturdy
    single: true,                 // pose une-par-une (placement précis)
  },
  flag: {
    light: 0.03,
    geo: decorGeo('flag'),
    mat: decorMat(),
    yOffset: 0,
    scaleRange: [0.85, 1.15],
    spreadFactor: 0.25,
    collisionRadius: 0.2,
    collisionElasticity: 0.3,     // flags barely slow you down
    single: true,                 // pose une-par-une
  },
  sign: {
    light: 0.07,
    geo: decorGeo('sign'),
    mat: decorMat(),
    yOffset: 0,
    scaleRange: [0.9, 1.1],
    spreadFactor: 0.25,
    collisionRadius: 0.25,
    collisionElasticity: 0.55,
    single: true,                  // pose une-par-une
  },
  house: {
    geo: decorGeo('house'),
    mat: decorMat(0.9, 1.1),
    yOffset: 0,
    scaleRange: [0.9, 1.4],
    spreadFactor: 0.7,
    collisionRadius: 1.1,
    collisionElasticity: 0.95,
    terrace: 1.5,                  // rayon (local) d'aplanissement — large pour ne pas flotter
  },
  pyramid: {
    // Pyramide à gradins type Gizeh (blocs de grès empilés).
    geo: decorGeo('pyramid'),
    mat: decorMat(0.9, 1.1),
    yOffset: 0,                    // base déjà au sol (y=0)
    scaleRange: [5, 11],
    spreadFactor: 0.8,
    collisionRadius: 0.9,
    collisionElasticity: 0.98,     // solide comme un roc
    single: true,                  // pose une-par-une
    terrace: 1.8,                  // base très large → grande plateforme plate
  },
  cactus: {
    plant: true,
    geo: decorGeo('cactus'),
    mat: decorMat(),
    yOffset: 0,
    scaleRange: [0.7, 1.3],
    spreadFactor: 0.4,
    collisionRadius: 0.4,
    collisionElasticity: 0.7,
  },
  // Déco dense non bloquante (sous-bois) : la voiture passe au travers (noCollide).
  bush: {
    plant: true, soft: 0.45,
    geo: decorGeo('bush'),
    mat: decorMat(),
    yOffset: 0, scaleRange: [0.6, 1.35], spreadFactor: 0.3,
    collisionRadius: 0.0, collisionElasticity: 0, noCollide: true,
  },
  flower: {
    soft: 0.25,
    geo: decorGeo('flower'),
    mat: decorMat(),
    yOffset: 0, scaleRange: [0.7, 1.4], spreadFactor: 0.2,
    collisionRadius: 0.0, collisionElasticity: 0, noCollide: true,
  },
  // Lieux : bâtiments et curiosités (R = place occupée, terrain aplani dessous).
  barn: { geo: decorGeo('barn'), mat: decorMat(0.85, 1.1), yOffset: 0, scaleRange: [1.4, 1.8], spreadFactor: 0.8, collisionRadius: 2.4, collisionElasticity: 0.95, terrace: 2.9, single: true },
  mill: { geo: decorGeo('mill'), mat: decorMat(0.85, 1.1), yOffset: 0, scaleRange: [1.4, 1.8], spreadFactor: 0.8, collisionRadius: 1.45, collisionElasticity: 0.95, terrace: 1.9, single: true },
  chalet: { geo: decorGeo('chalet'), mat: decorMat(0.85, 1.1), yOffset: 0, scaleRange: [1.4, 1.8], spreadFactor: 0.8, collisionRadius: 1.7, collisionElasticity: 0.95, terrace: 2.0, single: true },
  lighthouse: { geo: decorGeo('lighthouse'), mat: decorMat(0.85, 1.1), yOffset: 0, scaleRange: [1.4, 1.8], spreadFactor: 0.8, collisionRadius: 1.35, collisionElasticity: 0.95, terrace: 1.7, single: true },
  adobe: { geo: decorGeo('adobe'), mat: decorMat(0.85, 1.1), yOffset: 0, scaleRange: [1.4, 1.8], spreadFactor: 0.8, collisionRadius: 1.8, collisionElasticity: 0.95, terrace: 2.1, single: true },
  arch: { geo: decorGeo('arch'), mat: decorMat(0.85, 1.1), yOffset: 0, scaleRange: [1.4, 1.8], spreadFactor: 0.8, collisionRadius: 3.4, collisionElasticity: 0.95, terrace: 4.2, single: true },
  hoodoo: { geo: decorGeo('hoodoo'), mat: decorMat(0.85, 1.1), yOffset: 0, scaleRange: [1.4, 1.8], spreadFactor: 0.8, collisionRadius: 1.5, collisionElasticity: 0.95, terrace: 2.0, single: true },
  cabins: { geo: decorGeo('cabins'), mat: decorMat(0.85, 1.1), yOffset: 0, scaleRange: [1.4, 1.8], spreadFactor: 0.8, collisionRadius: 1.6, collisionElasticity: 0.95, terrace: 2.0, single: true },
  blades:  { geo: decorGeo('blades'), mat: decorMat(0.9), yOffset: 0, scaleRange: [1, 1], spreadFactor: 1, collisionRadius: 0, collisionElasticity: 0, noCollide: true, single: true },
  pineSnow:{ geo: decorGeo('pineSnow'), mat: decorMat(), plant: true, yOffset: 0, scaleRange: [0.7, 1.4], spreadFactor: 0.45, collisionRadius: 0.5, collisionElasticity: 0.85 },
  boat:    { geo: decorGeo('boat'), mat: decorMat(0.6), float: true, yOffset: 0, scaleRange: [1.3, 2.0], spreadFactor: 1, collisionRadius: 1, collisionElasticity: 0.6, single: true },
  parasol: { geo: decorGeo('parasol'), mat: decorMat(0.8), light: 0.05, yOffset: 0, scaleRange: [1.1, 1.3], spreadFactor: 0.5, collisionRadius: 0.6, collisionElasticity: 0.3, single: true },
  fence:   { geo: decorGeo('fence'), mat: decorMat(0.9), light: 0.05, yOffset: 0, scaleRange: [1.1, 1.1], spreadFactor: 0.4, collisionRadius: 0.8, collisionElasticity: 0.4, single: true },
  logs:    { geo: decorGeo('logs'), mat: decorMat(0.9), yOffset: 0, scaleRange: [1, 1.2], spreadFactor: 0.4, collisionRadius: 0.85, collisionElasticity: 0.8, single: true },
  crates:  { geo: decorGeo('crates'), mat: decorMat(0.9), light: 0.10, yOffset: 0, scaleRange: [1, 1.2], spreadFactor: 0.4, collisionRadius: 0.65, collisionElasticity: 0.4, single: true },
  wheat:   { geo: decorGeo('grass'), mat: Object.assign(decorMat(0.95), { side: THREE.DoubleSide, color: new THREE.Color(1.75, 1.15, 0.55) }), soft: 0.3, yOffset: 0, scaleRange: [1.6, 2.2], spreadFactor: 0.2, collisionRadius: 0, collisionElasticity: 0, noCollide: true },
  // Variante élancée du sapin (choisie au hasard à la pose).
  tree2: { geo: decorGeo('tree2'), mat: decorMat(), plant: true, yOffset: 0, scaleRange: [0.7, 1.4], spreadFactor: 0.45, collisionRadius: 0.45, collisionElasticity: 0.85 },
  signL: { geo: decorGeo('sign', true), mat: decorMat(), light: 0.07, yOffset: 0, scaleRange: [0.9, 1.1], spreadFactor: 0.25, collisionRadius: 0.5, collisionElasticity: 0.5, single: true },
  tires: { geo: decorGeo('tires'), mat: decorMat(), light: 0.12, yOffset: 0, scaleRange: [1, 1.1], spreadFactor: 0.3, collisionRadius: 0.7, collisionElasticity: 0.6, single: true },
  hay:   { geo: decorGeo('hay'), mat: decorMat(0.95), light: 0.14, yOffset: 0, scaleRange: [1, 1.25], spreadFactor: 0.3, collisionRadius: 0.5, collisionElasticity: 0.6, single: true },
  grass: { geo: decorGeo('grass'), mat: Object.assign(decorMat(0.95), { side: THREE.DoubleSide }), plant: true, yOffset: 0, scaleRange: [0.8, 1.6], spreadFactor: 0.2, collisionRadius: 0, collisionElasticity: 0, noCollide: true },
};

if (RENDU) RENDU.decor(OBJECT_DEFS);
// Allocate one InstancedMesh per type up-front
for (const [type, def] of Object.entries(OBJECT_DEFS)) {
  const m = new THREE.InstancedMesh(def.geo, def.mat, MAX_INSTANCES_PER_TYPE);
  m.count = 0;
  m.castShadow = !['grass', 'flower', 'wheat'].includes(type);
  m.receiveShadow = true;
  m.frustumCulled = false;
  def.mesh = m;
  scene.add(m);
}

const _m4 = new THREE.Matrix4(), _tintC = new THREE.Color();
const _q  = new THREE.Quaternion();
const _e  = new THREE.Euler();
const _v  = new THREE.Vector3();
const _s  = new THREE.Vector3();

// Aplanit le terrain sous les objets dotés d'une empreinte `terrace` (maisons,
// pyramides…) pour leur créer une assise plate — comme la route. Sans ça, un
// objet à base large posé sur une pente flotte d'un côté. Idempotent : on
// aplanit à la hauteur courante du centre, donc ré-appeler ne cumule rien.
function flattenTerrainUnderObjects() {
  const arr = posAttr.array;
  const half = TERRAIN_SIZE / 2;
  const step = TERRAIN_SIZE / (TERRAIN_RES - 1);
  let touched = false;
  for (const o of objectInstances) {
    const def = OBJECT_DEFS[o.type];
    if (!def || !def.terrace) continue;
    const Rout = def.terrace * o.scale * 1.6;
    const Rin = Math.min(def.terrace * o.scale + step * 0.7, Rout * 0.9);
    const targetY = sampleTerrainHeight(o.x, o.z);
    const ix0 = Math.max(0, Math.floor((o.x - Rout + half) / step));
    const ix1 = Math.min(TERRAIN_RES - 1, Math.ceil((o.x + Rout + half) / step));
    const iz0 = Math.max(0, Math.floor((o.z - Rout + half) / step));
    const iz1 = Math.min(TERRAIN_RES - 1, Math.ceil((o.z + Rout + half) / step));
    for (let iz = iz0; iz <= iz1; iz++) {
      for (let ix = ix0; ix <= ix1; ix++) {
        const vx = -half + ix * step, vz = -half + iz * step;
        const d = Math.hypot(vx - o.x, vz - o.z);
        if (d > Rout) continue;
        let w = d <= Rin ? 1 : 1 - (d - Rin) / (Rout - Rin);
        w = w * w * (3 - 2 * w);                 // smoothstep
        const idx = (iz * TERRAIN_RES + ix) * 3 + 1;
        arr[idx] = arr[idx] * (1 - w) + targetY * w;
        touched = true;
      }
    }
  }
  if (touched) { posAttr.needsUpdate = true; geo.computeVertexNormals(); }
}

function rebuildInstances() {
  _props.length = 0;
  flattenTerrainUnderObjects();   // assise plate sous maisons/pyramides avant la pose
  for (const [type, def] of Object.entries(OBJECT_DEFS)) {
    const list = objectInstances.filter(o => o.type === type);
    def.mesh.count = Math.min(list.length, MAX_INSTANCES_PER_TYPE);
    for (let i = 0; i < def.mesh.count; i++) {
      const o = list[i];
      let y = def.float ? state.water.level : sampleTerrainHeight(o.x, o.z) + def.yOffset * o.scale;
      if (def.terrace) for (let k = 0; k < 8; k++)      // posé sur le point le plus bas : jamais de vide dessous
        y = Math.min(y, sampleTerrainHeight(o.x + Math.cos(k * 0.785) * def.terrace * o.scale * 0.8, o.z + Math.sin(k * 0.785) * def.terrace * o.scale * 0.8));
      _v.set(o.x, y, o.z);
      _e.set(0, o.rotY, 0);
      _q.setFromEuler(_e);
      _s.setScalar(o.scale);
      _m4.compose(_v, _q, _s);
      def.mesh.setMatrixAt(i, _m4);
      o._i = i; o._y = y; o.hit = false; o._w = 0;
      if (def.plant) {                                  // chaque plante a sa nuance
        const h = Math.abs(Math.sin(o.x * 12.9898 + o.z * 78.233) * 43758.5453) % 1, k = Math.abs(Math.sin(o.x * 39.3 + o.z * 11.1) * 9631.7) % 1;
        def.mesh.setColorAt(i, _tintC.setRGB(0.86 + 0.34 * h, 0.90 + 0.16 * k, 0.84 + 0.16 * k));
      }
    }
    if (def.mesh.instanceColor) def.mesh.instanceColor.needsUpdate = true;
    def.mesh.instanceMatrix.needsUpdate = true;
    def.mesh.computeBoundingSphere();
  }
  _scenery.mill = objectInstances.filter(o => o.type === 'mill'); _scenery.boat = objectInstances.filter(o => o.type === 'boat');
}

// ── Objets vivants ── Les objets légers (cônes, pneus, paille, panneaux…) partent en
// l'air au choc et rebondissent ; les arbres tremblent, les buissons se couchent.
const _props = [], _pv = new THREE.Vector3(), _pq = new THREE.Quaternion(), _pAx = new THREE.Vector3();
const isLight = def => def.light && !(def === OBJECT_DEFS.barrier && TERRAIN_THEMES[state.terrainTheme]?.trackBarriers);
function knockProp(o, vx, vz, nx, nz) {
  const def = OBJECT_DEFS[o.type], v = Math.hypot(vx, vz), h = def.geo.boundingBox.max.y * o.scale * 0.5, k = 0.75 + Math.random() * 0.35;
  o.hit = true;
  const q = new THREE.Quaternion().setFromAxisAngle(_pAx.set(0, 1, 0), o.rotY);
  _props.push({ o, def, h, x: o.x, y: o._y + h, z: o.z, vx: vx * k - nx * v * 0.3, vy: 2.5 + v * (0.16 + Math.random() * 0.12), vz: vz * k - nz * v * 0.3,
    q, wx: vz * 0.5 + (Math.random() - 0.5) * 6, wy: (Math.random() - 0.5) * 8, wz: -vx * 0.5 + (Math.random() - 0.5) * 6, t: 0 });
  if (o.type === 'hay') for (let i = 0; i < 12; i++) spawnDust(o.x, o._y + 0.5, o.z, [0.93, 0.76, 0.36], (Math.random() - 0.5) * 8 + vx * 0.3, 2 + Math.random() * 3, (Math.random() - 0.5) * 8 + vz * 0.3, 0.7);
}
function shakeProp(o, dx, dz, amp, leaves) {
  if (o._w) return;
  o._w = 1; _props.push({ o, def: OBJECT_DEFS[o.type], sway: amp, dx, dz, t: 0 });
  const y = o._y + (leaves > 6 ? 1.5 * o.scale : 0.3);
  for (let i = 0; i < leaves; i++) spawnDust(o.x + (Math.random() - 0.5) * o.scale, y + Math.random() * 0.5, o.z + (Math.random() - 0.5) * o.scale, i % 2 ? [0.42, 0.62, 0.22] : [0.66, 0.76, 0.32], (Math.random() - 0.5) * 5, 1 + Math.random() * 2.5, (Math.random() - 0.5) * 5, 0.7);
}
function updateProps(dt) {
  for (let n = _props.length - 1; n >= 0; n--) {
    const p = _props[n], o = p.o; p.t += dt;
    let sc = o.scale, end = false;
    if (p.sway) {                                       // balancement autour du pied
      const a = p.sway * Math.exp(-p.t * 4) * Math.cos(p.t * 17);
      _pq.setFromAxisAngle(_pAx.set(p.dz, 0, -p.dx), a).multiply(_q.setFromAxisAngle(_v.set(0, 1, 0), o.rotY));
      _pv.set(o.x, o._y, o.z);
      if (p.t > 1.3) { end = true; o._w = 0; _pq.setFromAxisAngle(_v.set(0, 1, 0), o.rotY); }
    } else {
      if (!p.rest) {
        p.vy -= CAR_GRAVITY * dt; p.x += p.vx * dt; p.y += p.vy * dt; p.z += p.vz * dt;
        const w = Math.hypot(p.wx, p.wy, p.wz);
        if (w > 0.01) p.q.premultiply(_q.setFromAxisAngle(_pAx.set(p.wx / w, p.wy / w, p.wz / w), w * dt));
        const low = p.h * 0.6, g = probeGround(p.x, p.z, p.y).y + low;
        if (p.y < g) {
          p.y = g;
          if (p.vy < -2.5) { p.vy *= -0.38; const f = 0.62; p.vx *= f; p.vz *= f; p.wx *= 0.6; p.wy *= 0.6; p.wz *= 0.6; }
          else { p.vy = 0; const f = Math.exp(-dt * 5); p.vx *= f; p.vz *= f; p.wx *= f; p.wy *= f; p.wz *= f; if (Math.hypot(p.vx, p.vz) < 0.3) p.rest = true; }
        }
      }
      if (p.t > 6) { sc *= Math.max(0, 1 - (p.t - 6) * 2); end = sc <= 0; }        // la piste se nettoie toute seule
      _pq.copy(p.q); _pv.set(0, -p.h, 0).applyQuaternion(p.q); _pv.x += p.x; _pv.y += p.y; _pv.z += p.z;
    }
    p.def.mesh.setMatrixAt(o._i, _m4.compose(_pv, _pq, _s.setScalar(sc)));
    p.def.mesh.instanceMatrix.needsUpdate = true;
    if (end) _props.splice(n, 1);
  }
}
// Ce qui bouge tout seul : ailes de moulin, bateaux, montgolfières.
const _balloons = new THREE.InstancedMesh(decorGeo('balloon'), decorMat(0.7), 7);
_balloons.frustumCulled = false; scene.add(_balloons);
function updateScenery() {
  const t = performance.now() / 1000, mills = _scenery.mill, boats = _scenery.boat, B = OBJECT_DEFS.blades.mesh;
  B.count = mills.length;
  mills.forEach((o, i) => {
    _q.setFromAxisAngle(_v.set(0, 1, 0), o.rotY); _pq.setFromAxisAngle(_pAx.set(0, 0, 1), t * 0.7 + i);
    _pv.set(0, 5.12, 1.72).multiplyScalar(o.scale).applyQuaternion(_q); _pv.x += o.x; _pv.y += o._y; _pv.z += o.z;
    B.setMatrixAt(i, _m4.compose(_pv, _q.multiply(_pq), _s.setScalar(o.scale)));
  });
  if (mills.length) B.instanceMatrix.needsUpdate = true;
  for (const o of boats) {
    _q.setFromEuler(_e.set(Math.sin(t * 0.9 + o.x) * 0.04, o.rotY, Math.sin(t * 1.2 + o.z) * 0.06));
    OBJECT_DEFS.boat.mesh.setMatrixAt(o._i, _m4.compose(_pv.set(o.x, o._y + Math.sin(t + o.x) * 0.06, o.z), _q, _s.setScalar(o.scale)));
  }
  if (boats.length) OBJECT_DEFS.boat.mesh.instanceMatrix.needsUpdate = true;
  const half = TERRAIN_SIZE / 2;
  _balloons.visible = TERRAIN_SIZE >= 150 && state.testMode;   // en construction, elles cacheraient la piste
  for (let i = 0; i < 7; i++) {
    const a = i * 0.9 + t * 0.004, r = half * (0.55 + (i * 0.37) % 0.75);
    _balloons.setMatrixAt(i, _m4.compose(_pv.set(Math.cos(a) * r, 34 + (i * 17) % 38 + Math.sin(t * 0.3 + i) * 1.5, Math.sin(a) * r), _q.setFromAxisAngle(_v.set(0, 1, 0), i + t * 0.05), _s.setScalar(2.4 + (i % 3) * 0.6)));
  }
  _balloons.instanceMatrix.needsUpdate = true;
}
const _scenery = { mill: [], boat: [] };

// Remet tous les objets debout (nouveau départ).
function resetProps() {
  _props.length = 0;
  for (const o of objectInstances) {
    if (!o.hit && !o._w) continue;
    const def = OBJECT_DEFS[o.type]; o.hit = false; o._w = 0;
    def.mesh.setMatrixAt(o._i, _m4.compose(_v.set(o.x, o._y, o.z), _q.setFromEuler(_e.set(0, o.rotY, 0)), _s.setScalar(o.scale)));
    def.mesh.instanceMatrix.needsUpdate = true;
  }
}

// Bloqué pour un objet ? (hors map OU sur l'asphalte de la route)
function _objBlocked(x, z) {
  const lim = TERRAIN_SIZE * 0.5 - 0.6;
  if (Math.abs(x) > lim || Math.abs(z) > lim) return true;   // hors map
  if (splineSamples && splineSamples.length >= 2) {
    const r = state.roadWidth * 0.5 + 0.4, r2 = r * r;       // bord de route + petite marge
    for (const s of splineSamples) {
      const dx = s.x - x, dz = s.z - z;
      if (dx*dx + dz*dz < r2) return true;                   // sur la route
    }
  }
  return false;
}
// Retire tous les objets bloqués (sur la route / hors map). Appelé quand la route
// est (re)construite → déplace la route sous des objets les fait disparaître.
function pruneBlockedObjects() {
  let changed = false;
  for (let n = objectInstances.length - 1; n >= 0; n--) {
    const o = objectInstances[n];
    if (_objBlocked(o.x, o.z)) { objectInstances.splice(n, 1); changed = true; }
  }
  if (changed) { rebuildInstances(); updateStatInfo(); }
}

function spawnObjects(center) {
  const def = OBJECT_DEFS[state.objectType];
  if (def.single) {
    // Objets « une-par-une » (pyramide, barrière, cône, panneau, drapeau, lampadaire) :
    // un SEUL objet, exactement au curseur (placement précis, pas de dispersion).
    if (_objBlocked(center.x, center.z)) return;   // pas sur la route ni hors map
    let rotY = Math.random() * Math.PI * 2;
    if (state.objectType === 'lamp' && splineSamples && splineSamples.length) {
      // Oriente le bras + l'ampoule vers le point de route le plus proche → la
      // lumière retombe sur la piste. (Euler Y : +X local → monde (cos,−sin).)
      let bd = Infinity, bx = center.x, bz = center.z;
      for (const s of splineSamples) {
        const dx = s.x - center.x, dz = s.z - center.z;
        const d = dx * dx + dz * dz;
        if (d < bd) { bd = d; bx = s.x; bz = s.z; }
      }
      rotY = Math.atan2(-(bz - center.z), (bx - center.x));
    }
    objectInstances.push({
      type: state.objectType,
      x: center.x,
      z: center.z,
      scale: def.scaleRange[0] + Math.random() * (def.scaleRange[1] - def.scaleRange[0]),
      rotY,
    });
    rebuildInstances();
    updateStatInfo();
    return;
  }
  const spread = state.brushSize * def.spreadFactor;
  for (let i = 0; i < state.objectDensity; i++) {
    // pseudo-poisson via random angle + sqrt distance for uniform density
    const a = Math.random() * Math.PI * 2;
    const r = Math.sqrt(Math.random()) * Math.max(spread, 0.5);
    const ox = center.x + Math.cos(a) * r, oz = center.z + Math.sin(a) * r;
    if (_objBlocked(ox, oz)) continue;   // ni sur la route ni hors map
    objectInstances.push({
      type: state.objectType,
      x: ox,
      z: oz,
      scale: def.scaleRange[0] + Math.random() * (def.scaleRange[1] - def.scaleRange[0]),
      rotY: Math.random() * Math.PI * 2,
    });
  }
  rebuildInstances();
  updateStatInfo();
}

function removeNearbyObjects(center, radius) {
  const r2 = radius * radius;
  const before = objectInstances.length;
  for (let i = objectInstances.length - 1; i >= 0; i--) {
    const o = objectInstances[i];
    const dx = o.x - center.x, dz = o.z - center.z;
    if (dx*dx + dz*dz < r2) objectInstances.splice(i, 1);
  }
  if (objectInstances.length !== before) {
    rebuildInstances();
    updateStatInfo();
  }
}

function clearObjects() {
  objectInstances.length = 0;
  rebuildInstances();
  updateStatInfo();
}

// ────────── CAR TEST MODE ──────────
state.testMode = false;

const car = {
  group: null,
  position: new THREE.Vector3(),
  velocity: 0,           // forward scalar in m/s (1 world unit = 1 m)
  heading: 0,            // y rotation in radians (where car FACES)
  driftAngle: 0,         // angle between heading and actual velocity direction
  driftCharge: 0,        // mini-turbo : charge accumulée en drift (s)
  boostTime: 0,          // mini-turbo : durée de boost restante (s)
  pitch: 0,              // visual pitch to lean with slope
  roll: 0,               // visual roll on side slopes
  spawnPos: new THREE.Vector3(),
  spawnHeading: 0,
  // tuning
  maxSpeed: 38,          // ≈ 137 km/h
  accel: 16,
  brake: 32,
  reverseAccel: 14,
  latGrip: 34,           // accélération latérale max : plus haut = tourne plus serré à fond
  volant: 5.5,           // vitesse du volant
  volantVite: 0.25,      // de combien il s'alourdit à pleine vitesse
  inertie: 9,            // promptitude à pivoter : plus bas = voiture plus lourde
  derive: 0.10,          // angle pris par la caisse en virage appuyé (rad)
  deriveVit: 5,          // vitesse à laquelle l'arrière se place et revient
  masse: 0.7,            // transfert de poids : freiner ou accélérer en virage prend sur l'adhérence et fait bouger l'arrière
  freineVirage: 4,       // vitesse perdue en virage à la limite (m/s²)
  freineDrift: 5.5,      // vitesse perdue en dérapage
  driftMax: 1.3,         // virage en dérapage, par rapport à l'adhérence
  tangage: 0.035,        // la caisse plonge au freinage et se cabre à l'accélération (visuel)
  roulis: 0.095,         // la caisse penche en virage (visuel)
  minRadius: 5.5,        // rayon de braquage à basse vitesse (m)
  // état dynamique
  steer: 0,              // braquage lissé (−1..1)
  appui: 0,              // poids vers l'avant (1 = gros freinage) ou vers l'arrière (−0,45 = pleine accélération)
  yawRate: 0,            // vitesse de rotation (rad/s), avec inertie
  vy: 0,                 // vitesse verticale (sauts)
  airborne: false,
  airTime: 0,
  padTime: 0,            // boost restant d'une plaque turbo
  drift: 0,              // sens du drift en cours (−1, 0, 1)
  driftTemps: 0,         // depuis quand Espace est tenu en dérapage (s)
  driftContre: 0,        // depuis quand on braque de l'autre côté (s)
  pousX: 0, pousZ: 0,    // poussée reçue dans un choc entre voitures (m/s)
};
const CAR_GRAVITY = 21, POIDS_SAUT = 29;   // débris / voiture en l'air (plus lourde : sauts bas et courts)
// Boost de dérapage, à la Mario Kart : plus on glisse, plus il est fort quand on relâche.
// charge : secondes de glisse ; duree du boost (s) ; coup : vitesse donnée d'un coup (m/s)
const TURBOS = [
  { charge: 0.5, duree: 0.55, coup: 2 },
  { charge: 1.1, duree: 0.9,  coup: 3.5 },
  { charge: 1.8, duree: 1.3,  coup: 5 },
];
function niveauTurbo(charge) { let n = 0; while (n < TURBOS.length && charge >= TURBOS[n].charge) n++; return n; }   // 0 = rien, 3 = au maximum
function resetCarDynamics() {
  car.pousX = car.pousZ = 0;
  car.steer = car.appui = car.yawRate = car.vy = car.airTime = car.padTime = car.drift = car.driftTemps = car.driftContre = car._squash = car._squashV = 0;
  car.airborne = false;
  car._visRoll = 0;
}

const carKeys = {};

// ────────── CONTROL BINDINGS (remappable clavier) + TOUCH INPUT ──────────
// Couche d'abstraction : le code de conduite lit des ACTIONS (throttle, brake,
// left, right, handbrake), pas des touches en dur. Chaque action est mappée à
// 1-2 touches (e.key.toLowerCase()) remappables + un bouton tactile.
const DEFAULT_BINDINGS = {
  // Course — FIXES (non remappables, défauts couvrant les deux mains)
  throttle:  ['z', 'arrowup'],
  brake:     ['s', 'arrowdown'],
  left:      ['q', 'arrowleft'],
  right:     ['d', 'arrowright'],
  handbrake: [' '],
  camera:    ['c'],
  respawn:   ['r'],
  // Construction — REMAPPABLES via Options → Contrôles
  tool_sculpt:  ['s'],
  tool_paint:   ['p'],
  tool_road:    ['r'],
  tool_object:  ['o'],
  brush_minus:  ['q'],
  brush_plus:   ['e'],
  cam_recenter: ['f'],
};
// Seules ces actions (construction) sont remappables dans l'UI.
const EDIT_ACTIONS = ['tool_sculpt', 'tool_paint', 'tool_road', 'tool_object', 'brush_minus', 'brush_plus', 'cam_recenter'];
const ACTION_LABELS = {
  throttle: 'Accélérer', brake: 'Freiner / Reculer',
  left: 'Tourner à gauche', right: 'Tourner à droite', handbrake: 'Frein à main',
  camera: 'Changer de caméra', respawn: 'Respawn (replacer)',
  tool_sculpt: 'Outil Sculpt', tool_paint: 'Outil Peinture',
  tool_road: 'Outil Route', tool_object: 'Outil Objet',
  brush_minus: 'Pinceau −', brush_plus: 'Pinceau +',
  cam_recenter: 'Recentrer la caméra',
};
// Actions one-shot (déclenchées au keydown, pas en continu) vs maintenues.
const ONESHOT_ACTIONS = { camera: 1, respawn: 1 };
// Touches qu'on n'autorise PAS à remapper (réservées au système).
const RESERVED_KEYS = { 'escape': 1 };
function loadBindings() {
  const out = {};
  for (const a in DEFAULT_BINDINGS) out[a] = DEFAULT_BINDINGS[a].slice();
  try {
    const raw = localStorage.getItem('terrain-editor:editKeys');
    if (raw) {
      const p = JSON.parse(raw);
      // Seules les actions de construction sont persistées/restaurées.
      for (const a of EDIT_ACTIONS)
        if (Array.isArray(p[a])) out[a] = p[a].slice(0, 2);
    }
  } catch (_) {}
  return out;
}
let controlBindings = loadBindings();
function saveBindings() {
  const e = {};
  for (const a of EDIT_ACTIONS) e[a] = controlBindings[a];
  try { localStorage.setItem('terrain-editor:editKeys', JSON.stringify(e)); } catch (_) {}
}
// 'auto' | 'on' | 'off' — pilote l'affichage de l'overlay tactile.
let touchMode = (() => {
  try { return localStorage.getItem('terrain-editor:touchMode') || 'auto'; } catch (_) { return 'auto'; }
})();
function saveTouchMode() {
  try { localStorage.setItem('terrain-editor:touchMode', touchMode); } catch (_) {}
}
const IS_TOUCH_DEVICE = ('ontouchstart' in window) || (navigator.maxTouchPoints > 0);
function touchOverlayWanted() {
  return touchMode === 'on' || (touchMode === 'auto' && IS_TOUCH_DEVICE);
}
// État alimenté par les boutons tactiles à l'écran.
const touchInput = { throttle: false, brake: false, left: false, right: false, handbrake: false };
// Axes analogiques alimentés par les joysticks tactiles (−1..+1).
// steer : +gauche / −droite   ·   drive : +avancer / −reculer
const touchAxis = { steer: 0, drive: 0 };
// Une action est active si une touche mappée est enfoncée OU le bouton tactile l'est.
function actionDown(a) {
  if (touchInput[a]) return true;
  const keys = controlBindings[a];
  if (keys) for (let i = 0; i < keys.length; i++) if (carKeys[keys[i]]) return true;
  return false;
}
// Pour les actions one-shot (camera, respawn) déclenchées dans les handlers keydown.
function keyMatchesAction(key, action) {
  const arr = controlBindings[action];
  return !!arr && arr.indexOf(String(key).toLowerCase()) !== -1;
}
// Résout une touche en action de CONSTRUCTION (mode édition uniquement).
function editActionForKey(k) {
  for (let i = 0; i < EDIT_ACTIONS.length; i++) {
    const arr = controlBindings[EDIT_ACTIONS[i]];
    if (arr && arr.indexOf(k) !== -1) return EDIT_ACTIONS[i];
  }
  return null;
}

// ╔══════════════════════════════════════════════════════════════════════════╗
// ║ ZONE: CAR STYLES                                                          ║
// ║ Chaque style définit une SILHOUETTE distincte (proportions body+cabin    ║
// ║ +roues) + une palette fixe. Plus de split habitacle/greenhouse — un      ║
// ║ seul block carrosserie + un seul block cabine, fenêtres opaques.         ║
// ║ Style sélectionné persisté via localStorage (K.storage.carStyle).        ║
// ╚══════════════════════════════════════════════════════════════════════════╝
// Chaque preset = une SILHOUETTE chibi (proportions trapues, grosses roues) +
// une palette de base. paint/roof/glass/trim/hub pilotent les matériaux ;
// shape pilote la géométrie. Le tout reste personnalisable (couleur + accessoires)
// par-dessus via carConfig.
const CAR_STYLES = {
  // Toutes les voitures partagent la MÊME taille (carrosserie + roues) :
  // body 1.50×0.60×2.36, roues r0.37. Seul le STYLE change (cabine, rayon des
  // angles, toit, couleurs, accessoires). Les caractéristiques de conduite
  // viendront plus tard — pour l'instant, taille uniforme.
  // BERLINE — équilibrée, mignonne. Antenne par défaut.
  classique: {
    name: 'Citadine', emoji: '🚗', tag: 'La petite rétro qui dérape',
    paint: 0xe03a2e, roof: 'paint', glass: 0x3a4a58, trim: 0xd7dce2, hub: 'silver',
    shape: {
      body:  { w: 1.52, h: 0.66, l: 2.60, y: 0.55, r: 0.26 },     // cotes du modèle Blender (voiture3d.js)
      cabin: { w: 1.10, h: 0.53, l: 1.00, z: -0.32, r: 0.24, inset: 0 },
      wheel: { r: 0.35, t: 0.33, dx: 0.72, dz: 0.76 },
      retro: true, model: 'citadine', spoiler: true,
      def: { spoiler: true },
    },
  },
  // SPORT — canopy bulle surbaissée, jantes or, aileron. Même taille.
  sport: {
    name: 'Sport', emoji: '🏎️', tag: 'Basse et large, gros aileron',
    paint: 0xf09a1c, roof: 'paint', glass: 0x0e1116, trim: 0x14161c, hub: 'gold',
    shape: {
      body:  { w: 1.56, h: 0.60, l: 2.68, y: 0.49, r: 0.20 },
      cabin: { w: 1.02, h: 0.37, l: 0.70, z: -0.27, r: 0.30, inset: 0 },
      wheel: { r: 0.35, t: 0.33, dx: 0.72, dz: 0.76 },
      retro: true, model: 'sport',
      def: { spoiler: true },
    },
  },
  // 4×4 — caisse boxy (petits angles), toit foncé, galerie + roue de secours.
  // Même taille que les autres, juste un style anguleux.
  suv: {
    name: '4×4', emoji: '🚙', tag: 'Haut sur roues, tout-terrain',
    paint: 0x3f7d4e, roof: 'paint', glass: 0x36506b, trim: 0xccd2da, hub: 'dark',
    shape: {
      body:  { w: 1.55, h: 0.73, l: 2.60, y: 0.635, r: 0.26 },
      cabin: { w: 1.24, h: 0.52, l: 1.30, z: -0.31, r: 0.13, inset: 0 },
      wheel: { r: 0.40, t: 0.33, dx: 0.72, dz: 0.76 },
      retro: true, model: 'suv',
      def: { roofRack: true, spareWheel: true },
    },
  },
  // TAXI — jaune US (style berline), panneau TAXI lumineux par défaut.
  taxi: {
    name: 'Taxi', emoji: '🚕', tag: 'Livrée fixe · damier',
    paint: 0xf6c700, roof: 'paint', glass: 0x1c2733, trim: 0x2b2e35, hub: 'dark',
    locked: true, livery: 'taxi',
    shape: {
      body:  { w: 1.52, h: 0.66, l: 2.60, y: 0.55, r: 0.26 },
      cabin: { w: 1.10, h: 0.53, l: 1.00, z: -0.32, r: 0.24, inset: 0 },
      wheel: { r: 0.35, t: 0.33, dx: 0.72, dz: 0.76 },
      retro: true, model: 'citadine',
      def: { taxiSign: true },
    },
  },
  // POLICE — bicolore bleu nuit / toit blanc, gyrophare par défaut.
  police: {
    name: 'Police', emoji: '🚓', tag: 'Livrée fixe · patrouille',
    paint: 0x20347e, roof: 0xeef1f4, glass: 0x121a28, trim: 0xeef1f4, hub: 'dark',
    locked: true, livery: 'police',
    shape: {
      body:  { w: 1.52, h: 0.66, l: 2.60, y: 0.55, r: 0.26 },
      cabin: { w: 1.10, h: 0.53, l: 1.00, z: -0.32, r: 0.24, inset: 0 },
      wheel: { r: 0.35, t: 0.33, dx: 0.72, dz: 0.76 },
      retro: true, model: 'citadine',
      def: { topLight: true },
    },
  },
  // POMPIER — rouge, cabine légèrement avancée, échelle + gyrophare. Même taille.
  pompier: {
    name: 'Pompier', emoji: '🚒', tag: 'Livrée fixe · secours',
    paint: 0xd62828, roof: 0xe9eaee, glass: 0x121a28, trim: 0xf0c020, hub: 'silver',
    locked: true, livery: 'pompier',
    shape: {
      body:  { w: 1.55, h: 0.73, l: 2.60, y: 0.635, r: 0.26 },
      cabin: { w: 1.24, h: 0.52, l: 1.30, z: -0.31, r: 0.13, inset: 0 },
      wheel: { r: 0.40, t: 0.33, dx: 0.72, dz: 0.76 },
      retro: true, model: 'suv',
      def: { ladder: true, topLight: true },
    },
  },
  // KART — châssis ouvert, sidepods, pilote casqué. Construit par la branche
  // SH.kart de createCarMesh (pas de carrosserie/cabine fermée). Roues exposées.
  kart: {
    name: 'Kart', emoji: '🏎️', tag: 'Tout petit, gros pneus',
    paint: 0xe8473f, roof: 'glass', glass: 0x14161c, trim: 0x2b2e35, hub: 'gold',
    noAcc: true,   // châssis ouvert : pas d'accessoires
    shape: {
      body:  { w: 0.9, h: 0.34, l: 1.5, y: 0.34, r: 0.18 },
      cabin: { w: 1.0, h: 0.4, l: 1.0, z: 0, r: 0.2, inset: 0.1 },
      wheel: { r: 0.34, t: 0.32, dx: 0.72, dz: 0.66 },
      kart: true, eyes: 0, mouth: false,
      def: {},
    },
  },
};
const DEFAULT_STYLE_KEY = 'classique';

// Échelle GLOBALE de toutes les voitures (joueur, IA, fantôme, aperçu garage).
// La route fait 4 m ; à 1.0 la voiture occupait ~46% de sa largeur (trop grosse).
// 0.72 → emprise ~1.33 m (~3 voitures de large) + lecture « RC / télécommandé ».
// SEUL levier à toucher : tout le reste suit (caméras, collisions, traces, fumée).
const CAR_SCALE = 0.72;

// Échelle ACTIVE : peut différer de CAR_SCALE selon le thème (le mode RC réduit
// les voitures à ~1/16). Réévaluée avant chaque (re)construction de voiture.
let activeCarScale = CAR_SCALE;
let CAR_RADIUS = 0.85 * CAR_SCALE;   // demi-largeur châssis ; recalculé selon activeCarScale dans buildCar
function _scaleForTheme() {
  try {
    const th = TERRAIN_THEMES[state.terrainTheme];
    return (th && th.carScale) ? th.carScale : CAR_SCALE;
  } catch (_) { return CAR_SCALE; }   // TERRAIN_THEMES pas encore défini au tout premier build
}

// Jolies pastilles de peinture (palette cohérente, saturation douce).
const CAR_PAINTS = [
  { name: 'Rouge',   hex: 0xe8473f }, { name: 'Corail',  hex: 0xf7795a },
  { name: 'Orange',  hex: 0xf2922e }, { name: 'Soleil',  hex: 0xf5c542 },
  { name: 'Citron',  hex: 0xb9d24a }, { name: 'Menthe',  hex: 0x55cf8c },
  { name: 'Sapin',   hex: 0x2f9e63 }, { name: 'Lagon',   hex: 0x33bcd4 },
  { name: 'Azur',    hex: 0x4f8ef7 }, { name: 'Indigo',  hex: 0x6f6bf0 },
  { name: 'Lavande', hex: 0xa371f7 }, { name: 'Rose',    hex: 0xf06fb0 },
  { name: 'Crème',   hex: 0xeef0f3 }, { name: 'Argent',  hex: 0xa9b0bb },
  { name: 'Ardoise', hex: 0x5b626c }, { name: 'Encre',   hex: 0x2b2e35 },
];

// Accessoires activables par-dessus n'importe quel preset.
const CAR_ACCESSORIES = [
  { key: 'spoiler',    name: 'Aileron' },
  { key: 'spareWheel', name: 'Roue de secours' },
  { key: 'antenna',    name: 'Antenne' },
  { key: 'roofRack',   name: 'Bagages',     roof: true },
  { key: 'surf',       name: 'Surf',        roof: true },
  { key: 'lightBar',   name: 'Rampe de phares', roof: true },
  { key: 'taxiSign',   name: 'Panneau taxi', roof: true },
  { key: 'topLight',   name: 'Gyrophare',   roof: true },
];
const CAR_RIMS = [
  { name: 'Argent', hex: 0xcfd4db }, { name: 'Or', hex: 0xe9b94a }, { name: 'Bronze', hex: 0xa8683a }, { name: 'Noir', hex: 0x24272d },
  { name: 'Blanc', hex: 0xf4f1ea }, { name: 'Rouge', hex: 0xd8362a }, { name: 'Bleu', hex: 0x2f7fd6 }, { name: 'Vert', hex: 0x3fae5a },
];
const CAR_FINISHES = [
  { key: 'gloss', name: 'Brillant' }, { key: 'matte', name: 'Mat' }, { key: 'metal', name: 'Métallisé' }, { key: 'pearl', name: 'Nacré' },
];

// motif : décoration de carrosserie par-dessus la peinture. Les 3 sont CUMULABLES
// (on peut activer rayures + flammes + numéro en même temps), chacun avec sa couleur.
//   stripes : { on, color }            rayures sur capot/toit/coffre
//   flames  : { on, color }            flammes sur les flancs
//   number  : { on, color, value }     roundel numéroté (value 1..99) ; le disque prend la couleur
function defaultMotif() {
  return {
    stripes: { on: false, color: 0xeef0f3 },
    flames:  { on: false, color: 0xe8473f },
    duo:     { on: false, color: 0xeef0f3 },
    checker: { on: false, color: 0x2b2e35 },
    number:  { on: false, color: 0x4f8ef7, value: 1 },
  };
}
// Normalise un motif venant du storage (gère l'ANCIEN format {type,color,number}).
function normMotif(m) {
  m = m || {};
  if (m.type !== undefined) {            // rétro-compat v1 : un seul motif exclusif
    const out = defaultMotif();
    if (m.type === 'stripes') { out.stripes.on = true; if (m.color != null) out.stripes.color = m.color | 0; }
    else if (m.type === 'flames') { out.flames.on = true; if (m.color != null) out.flames.color = m.color | 0; }
    else if (m.type === 'number') { out.number.on = true; if (m.color != null) out.number.color = m.color | 0; out.number.value = Math.max(1, Math.min(99, (m.number | 0) || 1)); }
    return out;
  }
  const d = defaultMotif();
  const pick = (o, dc) => ({ on: !!(o && o.on), color: (o && o.color != null) ? (o.color | 0) : dc });
  return {
    stripes: pick(m.stripes, d.stripes.color),
    flames:  pick(m.flames,  d.flames.color),
    duo:     pick(m.duo,     d.duo.color),
    checker: pick(m.checker, d.checker.color),
    number:  { on: !!(m.number && m.number.on), color: (m.number && m.number.color != null) ? (m.number.color | 0) : d.number.color, value: Math.max(1, Math.min(99, (m.number && m.number.value | 0) || 1)) },
  };
}
const MOTIF_KINDS = [
  { key: 'stripes', name: 'Bandes' }, { key: 'duo', name: 'Bicolore' }, { key: 'flames', name: 'Flammes' },
  { key: 'checker', name: 'Damier' }, { key: 'number', name: 'Numéro' },
];
// Le reste du look (jantes, finition, motifs, accessoires) sous forme sûre : sert au
// chargement et au multijoueur, où il vient des autres joueurs.
function cleanLook(o) {
  o = (o && typeof o === 'object') ? o : {};
  const acc = {}, hex = v => Number.isFinite(v) ? v & 0xffffff : null, m = normMotif(o.motif && typeof o.motif === 'object' ? o.motif : {});
  for (const k in m) m[k].color &= 0xffffff;
  for (const a of CAR_ACCESSORIES) if (o.acc && typeof o.acc === 'object' && typeof o.acc[a.key] === 'boolean') acc[a.key] = o.acc[a.key];
  return { rim: hex(o.rim), finish: CAR_FINISHES.some(f => f.key === o.finish) ? o.finish : 'gloss', motif: m, acc };
}
function myLook() { return cleanLook(carConfig); }
// Chaque voiture garde son habillage (peinture, jantes, motifs, accessoires) : celui de la voiture choisie est dans carConfig,
// ceux des autres attendent dans carConfig.looks.
const habillage = o => ({ paint: Number.isFinite(o?.paint) ? o.paint & 0xffffff : null, ...cleanLook(o) });
const habillageDe = k => habillage(k === carConfig.style ? carConfig : carConfig.looks?.[k]);
function changerVoiture(k) {
  if (k === carConfig.style || !Object.prototype.hasOwnProperty.call(CAR_STYLES, k)) return;
  const l = habillageDe(k); carConfig.looks = { ...carConfig.looks, [carConfig.style]: habillageDe(carConfig.style) }; delete carConfig.looks[k];
  Object.assign(carConfig, l, { style: k });
}
const DEFAULT_CAR_CONFIG = { style: DEFAULT_STYLE_KEY, paint: null, acc: {}, motif: defaultMotif() };

// Charge la config unifiée ; retombe sur l'ancienne clé carStyle pour les
// sauvegardes existantes (paint=null ⇒ couleur du preset).
function loadCarConfig() {
  try {
    const raw = localStorage.getItem(K.storage.carConfig);
    if (raw) {
      const c = JSON.parse(raw);
      if (!c.style || !CAR_STYLES[c.style]) c.style = DEFAULT_STYLE_KEY;
      c.acc = c.acc || {};
      if (c.paint != null) c.paint = c.paint | 0;
      Object.assign(c, cleanLook(c));
      c.looks = Object.fromEntries(Object.keys(CAR_STYLES).filter(k => k !== c.style && c.looks?.[k]).map(k => [k, habillage(c.looks[k])]));
      return c;
    }
  } catch (_) {}
  let style = DEFAULT_STYLE_KEY;
  try {
    const k = localStorage.getItem(K.storage.carStyle);
    if (k && CAR_STYLES[k]) style = k;
  } catch (_) {}
  return { style, paint: null, acc: {}, motif: defaultMotif() };
}
function saveCarConfig(c) {
  try { localStorage.setItem(K.storage.carConfig, JSON.stringify(c)); } catch (_) {}
  try { localStorage.setItem(K.storage.carStyle, c.style); } catch (_) {}
}

// Config live partagée par tous les chemins de construction (joueur, aperçu garage).
const carConfig = loadCarConfig();

// Couleur effective de la voiture (peinture choisie, sinon couleur par défaut du
// style) = exactement ce qu'affiche ta voiture locale → couleur utilisée en multi
// pour que les autres voient strictement la même.
function effectiveCarColor() {
  if (carConfig.paint != null) return carConfig.paint;
  const style = CAR_STYLES[carConfig.style] || CAR_STYLES[DEFAULT_STYLE_KEY];
  return (style && style.paint != null) ? style.paint : 0xe8473f;
}

// Back-compat : d'anciens call sites utilisent encore ces noms.
function loadCarStyleKey() { return carConfig.style; }
function saveCarStyleKey(k) { carConfig.style = k; saveCarConfig(carConfig); }

// Palette des jantes selon le preset.
const HUB_COLORS = { silver: 0xcfd4db, gold: 0xe9c66a, dark: 0x7a818c };

function _shade(hex, f) {
  const c = new THREE.Color(hex); c.multiplyScalar(f); return c.getHex();
}

// Texture de pneu : bande de roulement à crampons PEINTS (relief par les tons,
// pas de géométrie qui dépasse). Le motif se répète autour de la circonférence,
// donc on voit la roue tourner. Les crampons prennent une légère teinte de la
// couleur de la voiture (accent) → « pneu de couleur ».
function makeTireTexture() {
  const c = document.createElement('canvas'); c.width = c.height = 32;
  const x = c.getContext('2d');
  x.fillStyle = '#2b2927'; x.fillRect(0, 0, 32, 32);
  x.fillStyle = '#1d1b1a'; x.fillRect(0, 6, 5, 20);           // sculptures discrètes
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(16, 1);
  t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4;
  return t;
}

// Build a complete car mesh as a Group (chibi / type Mario Kart) sans l'ajouter
// à aucune scène. style.shape pilote la silhouette ; opts.paint surcharge la
// couleur de carrosserie ; opts.acc active les accessoires ; opts.ghost rend
// la voiture translucide bleue (fantôme du record).
// INVARIANT PHYSIQUE : le point le plus bas (bas des roues) est à y = 0, donc
// l'origine du groupe = point de contact au sol. Ne pas casser ça (sinon la
// voiture flotte ou traverse la route).
// ╔════════════════════════════════════════════════════════════════════════╗
// ║ ZONE: CAR MOTIFS (décoration de carrosserie)                             ║
// ║ Rayures / flammes / numéro appliqués PAR-DESSUS la peinture, sous forme  ║
// ║ de decals (mesh fins posés sur la carrosserie). Pilotés par carConfig.   ║
// ║ motif (garage) ET par opts.number (numéro FORCÉ en multijoueur = slot+1).║
// ║ _applyCarMotif() est appelé en fin de createCarMesh (branche berline ET  ║
// ║ kart). Toutes les coords sont en repère LOCAL non-scalé (le scale global ║
// ║ du groupe s'applique après → les decals suivent).                        ║
// ╚══════════════════════════════════════════════════════════════════════════╝
function _hexStr(n) { return '#' + ((n | 0) & 0xffffff).toString(16).padStart(6, '0'); }
function _lum(hex) { const r = (hex >> 16 & 255) / 255, g = (hex >> 8 & 255) / 255, b = (hex & 255) / 255; return 0.2126 * r + 0.7152 * g + 0.0722 * b; }

// Roundel de course : disque COLORÉ (discHex) + cerclage + numéro auto-contrasté.
// ringHex null → cerclage discret auto ; sinon couleur imposée (ex. couleur voiture en multi).
function _makeNumberTexture(num, discHex, ringHex) {
  const cv = document.createElement('canvas'); cv.width = cv.height = 256;
  const cx = cv.getContext('2d');
  cx.clearRect(0, 0, 256, 256);
  cx.beginPath(); cx.arc(128, 128, 126, 0, Math.PI * 2);
  cx.fillStyle = _hexStr(discHex); cx.fill();
  const light = _lum(discHex) > 0.55;
  cx.lineWidth = 22;
  cx.strokeStyle = (ringHex != null) ? _hexStr(ringHex) : (light ? 'rgba(0,0,0,0.32)' : 'rgba(255,255,255,0.5)');
  cx.beginPath(); cx.arc(128, 128, 110, 0, Math.PI * 2); cx.stroke();
  cx.fillStyle = light ? '#15171c' : '#f7f9fb';
  const s = String(num);
  cx.font = 'bold ' + (s.length > 1 ? 130 : 168) + 'px Arial, sans-serif';
  cx.textAlign = 'center'; cx.textBaseline = 'middle';
  cx.fillText(s, 128, 142);
  const t = new THREE.CanvasTexture(cv); t.anisotropy = 4; t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

// Flammes stylisées (base = teinte choisie, pointes claires) sur fond transparent.
function _makeFlameTexture(hex) {
  const cv = document.createElement('canvas'); cv.width = 256; cv.height = 128;
  const cx = cv.getContext('2d');
  cx.clearRect(0, 0, 256, 128);
  const grad = cx.createLinearGradient(0, 0, 256, 0);
  grad.addColorStop(0, _hexStr(hex));
  grad.addColorStop(0.7, _hexStr(hex));
  grad.addColorStop(1, '#fff2b0');
  cx.fillStyle = grad;
  cx.beginPath();
  cx.moveTo(0, 128); cx.lineTo(0, 70);
  const tips = [[40, 26], [92, 50], [146, 16], [198, 52], [250, 30]];
  cx.lineTo(18, 48);
  for (const [tx, ty] of tips) {
    cx.quadraticCurveTo(tx - 16, ty + 34, tx, ty);
    cx.quadraticCurveTo(tx + 16, ty + 34, tx + 26, 80);
  }
  cx.lineTo(256, 128); cx.closePath(); cx.fill();
  const t = new THREE.CanvasTexture(cv); t.anisotropy = 4; t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

// Pose le decal numéro (disque) sur 3 faces : 2 flancs + arrière. Lisible en
// course (caméra de poursuite → arrière) comme en spectateur (vue de côté).
function _addNumberDecals(g, num, discHex, ringHex, B, frontZ, midZ) {
  const tex = _makeNumberTexture(num, discHex, ringHex);
  // transparent + renderOrder élevé → le numéro passe AU-DESSUS des flammes
  // (qui sont elles aussi transparentes, mais à un renderOrder plus bas).
  const mat = new THREE.MeshStandardMaterial({ map: tex, roughness: 0.5, metalness: 0.05, side: THREE.DoubleSide, transparent: true, polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3 });
  const rSide = Math.min(B.h * 0.40, 0.24);
  const rRear = Math.min(B.w * 0.18, 0.22);
  const yMid  = B.y + 0.02;
  // Flanc droit (+X) et gauche (−X) — décalé un peu plus à l'extérieur que les flammes.
  for (const sx of [1, -1]) {
    const m = new THREE.Mesh(new THREE.CircleGeometry(rSide, 40), mat);
    m.position.set(sx * (B.w * 0.5 + 0.03), yMid, midZ);
    m.rotation.y = sx * Math.PI / 2;
    m.renderOrder = 6;
    g.add(m);
  }
  // Arrière (−Z), un peu plus haut pour rester visible derrière le pare-chocs.
  const mr = new THREE.Mesh(new THREE.CircleGeometry(rRear, 40), mat);
  mr.position.set(0, B.y + 0.08, -(frontZ + 0.03));
  mr.rotation.y = Math.PI;
  mr.renderOrder = 6;
  g.add(mr);
}

// Rayures jumelles le long de l'axe : capot + toit + coffre, dans la teinte choisie.
function _addStripes(g, color, B, C, bodyTop, cabinTop, frontZ) {
  const mat = new THREE.MeshStandardMaterial({ color, roughness: 0.34, metalness: 0.22, emissive: _shade(color, 0.18), emissiveIntensity: 0.25, envMapIntensity: 1.1, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
  const stripeW = 0.10, gap = 0.085, off = gap + stripeW * 0.5;
  const seg = (len, yTop, zMid) => {
    if (len <= 0.04) return;
    for (const sx of [-off, off]) {
      const s = new THREE.Mesh(new THREE.BoxGeometry(stripeW, 0.03, len), mat);
      s.position.set(sx, yTop + 0.016, zMid);
      g.add(s);
    }
  };
  const cabFront = C.z + C.l * 0.5, cabBack = C.z - C.l * 0.5;
  // Capot (avant de la cabine → museau)
  seg((frontZ - 0.05) - cabFront, bodyTop, (cabFront + frontZ - 0.05) / 2);
  // Coffre (arrière de la cabine → poupe)
  seg(cabBack - (-frontZ + 0.05), bodyTop, (cabBack + (-frontZ + 0.05)) / 2);
  // Toit (par-dessus la cabine)
  seg(C.l * 0.86, cabinTop, C.z);
}

// Flammes léchant vers l'arrière sur les deux flancs (look hot-rod).
function _addFlames(g, color, B, frontZ) {
  const tex = _makeFlameTexture(color);
  const mat = new THREE.MeshStandardMaterial({ map: tex, transparent: true, alphaTest: 0.45, side: THREE.DoubleSide, roughness: 0.5, metalness: 0.05, emissive: 0x000000, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
  const len = Math.min(B.l * 0.5, frontZ * 1.0);
  const h   = B.h * 0.86;
  for (const sx of [1, -1]) {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(len, h), mat);
    m.position.set(sx * (B.w * 0.5 + 0.013), B.y, B.l * 0.06);
    m.rotation.y = sx * Math.PI / 2;
    if (sx < 0) m.scale.x = -1;   // garde les pointes vers l'arrière des deux côtés
    g.add(m);
  }
}

// Applique les motifs (cumulables) sur une berline. num = numéro FORCÉ (multi) sinon null.
// paint = couleur de la voiture (sert de cerclage au numéro multi).
function _applyCarMotif(g, motif, num, paint, B, C, bodyTop, cabinTop, frontZ) {
  const m = motif || defaultMotif();
  if (m.stripes && m.stripes.on && !g.userData.retro) _addStripes(g, m.stripes.color, B, C, bodyTop, cabinTop, frontZ);
  if (m.flames  && m.flames.on && !g.userData.retro) _addFlames(g, m.flames.color, B, frontZ);
  // Numéro : forcé (multi) prioritaire → disque blanc + cerclage = couleur voiture ;
  // sinon motif numéro du garage → disque de la couleur choisie.
  if (g.userData.retro) return;                        // peint dans la carrosserie (paintLivery)
  if (num != null) _addNumberDecals(g, num, 0xffffff, paint, B, frontZ, C.z);
  else if (m.number && m.number.on) _addNumberDecals(g, m.number.value, m.number.color, null, B, frontZ, C.z);
}

// Numéro sur un kart (museau face avant + bloc moteur face arrière).
// num forcé (multi) → disque blanc + cerclage = couleur voiture ; sinon motif garage.
function _applyKartNumber(g, motif, num, paint) {
  let val = null, discHex = 0xffffff, ringHex = paint;
  if (num != null) { val = num; discHex = 0xffffff; ringHex = paint; }
  else if (motif && motif.number && motif.number.on) { val = motif.number.value; discHex = motif.number.color; ringHex = null; }
  if (val == null) return;
  const tex = _makeNumberTexture(val, discHex, ringHex);
  const mat = new THREE.MeshStandardMaterial({ map: tex, roughness: 0.5, metalness: 0.05, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
  const front = new THREE.Mesh(new THREE.CircleGeometry(0.15, 36), mat);
  front.scale.setScalar(0.95); front.position.set(0, 0.548, 0.68); front.rotation.x = -1.38; g.add(front);
  const rear = new THREE.Mesh(new THREE.CircleGeometry(0.16, 36), mat);
  rear.position.set(0, 0.40, -0.935); rear.rotation.y = Math.PI; g.add(rear);
}

// Motifs adaptés au kart (châssis ouvert) : rayures sur le museau/tub, flammes
// sur les flancs, numéro sur le museau + l'arrière.
function _applyKartMotif(g, motif, num, paint) {
  const m = motif || defaultMotif();
  // Pas de rayures sur le kart (châssis ouvert) → flammes + numéro seulement.
  if (m.flames && m.flames.on) {
    const tex = _makeFlameTexture(m.flames.color);
    const fmat = new THREE.MeshStandardMaterial({ map: tex, transparent: true, alphaTest: 0.45, side: THREE.DoubleSide, roughness: 0.5, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
    for (const sx of [1, -1]) {
      const fm = new THREE.Mesh(new THREE.PlaneGeometry(0.56, 0.21), fmat);
      fm.position.set(sx * 0.715, 0.31, 0.0); fm.rotation.y = sx * Math.PI / 2;
      if (sx < 0) fm.scale.x = -1;
      fm.renderOrder = 3; g.add(fm);
    }
  }
  _applyKartNumber(g, m, num, paint);
}

// Livrées EXCLUSIVES (taxi / police / pompier) : bandeau peint sur les flancs.
// Texte non miroir des deux côtés (on voit la face avant du plan sur chaque flanc).
function _makeLiveryTexture(kind) {
  const cv = document.createElement('canvas'); cv.width = 512; cv.height = 128;
  const cx = cv.getContext('2d');
  cx.clearRect(0, 0, 512, 128);
  if (kind === 'taxi') {
    const cols = 16, rows = 2, cw = 512 / cols, ch = 128 / rows;
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      cx.fillStyle = ((r + c) % 2 === 0) ? '#141414' : '#f6f8fa';
      cx.fillRect(c * cw, r * ch, cw, ch);
    }
  } else if (kind === 'police') {
    cx.fillStyle = '#2f56c8'; cx.fillRect(0, 18, 512, 92);
    cx.fillStyle = '#ffffff'; cx.fillRect(0, 34, 512, 60);
    cx.fillStyle = '#16245e'; cx.font = 'bold 64px Arial, sans-serif';
    cx.textAlign = 'center'; cx.textBaseline = 'middle';
    cx.fillText('POLICE', 256, 66);
  } else if (kind === 'pompier') {
    cx.fillStyle = '#f0c020'; cx.fillRect(0, 22, 512, 84);
    cx.fillStyle = '#f4f6f8'; cx.fillRect(0, 34, 512, 60);
    cx.fillStyle = '#c01818'; cx.font = 'bold 54px Arial, sans-serif';
    cx.textAlign = 'center'; cx.textBaseline = 'middle';
    cx.fillText('POMPIERS', 256, 64);
  }
  const t = new THREE.CanvasTexture(cv); t.anisotropy = 4; t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
function _applyLivery(g, kind, B, frontZ) {
  const tex = _makeLiveryTexture(kind);
  const mat = new THREE.MeshStandardMaterial({ map: tex, transparent: true, side: THREE.DoubleSide, roughness: 0.5, metalness: 0.05, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
  const len = Math.min(B.l * 0.84, frontZ * 1.7);
  const h   = B.h * (kind === 'taxi' ? 0.52 : 0.40);
  for (const sx of [1, -1]) {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(len, h), mat);
    m.position.set(sx * (B.w * 0.5 + 0.014), B.y, 0);
    m.rotation.y = sx * Math.PI / 2;   // face avant tournée vers l'extérieur → texte lisible des 2 côtés
    m.renderOrder = 4;
    g.add(m);
  }
}

// Build a complete car mesh as a Group (chibi / type Mario Kart) sans l'ajouter

// Cabine et calandre de la citadine rétro (voiture de l'affiche) : pavillon
// taillé, vitres en retrait, ailes marquées, grille chromée.
// Pièces du modèle Blender, décodées une fois puis partagées par toutes les voitures.
const _voitureGeo = {};
function voitureGeo(model, part) {
  const key = model + part, src = part === 'wheel' ? VOITURE.wheel : VOITURE[model][part];
  if (_voitureGeo[key]) return _voitureGeo[key];
  const raw = t => { const b = atob(t), a = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) a[i] = b.charCodeAt(i); return a.buffer; };
  const out = {};
  for (const [mat, d] of Object.entries(src)) {
    const q = new Int16Array(raw(d.p)), n = new Int8Array(raw(d.n)), c = new Uint8Array(raw(d.c)), geo = new THREE.BufferGeometry();
    const col = new Float32Array(c.length * 3); for (let i = 0; i < c.length; i++) col.fill(Math.pow(c[i] / 255, 1.3), i * 3, i * 3 + 3);
    geo.setAttribute('position', new THREE.BufferAttribute(Float32Array.from(q, v => v / 4000), 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(Float32Array.from(n, v => v / 127), 3));
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    geo.setIndex(new THREE.BufferAttribute(new Uint16Array(raw(d.i)), 1));
    out[mat] = geo;
  }
  return _voitureGeo[key] = out;
}
function voiturePart(model, part, mats) {
  const g = new THREE.Group();
  for (const [k, geo] of Object.entries(voitureGeo(model, part))) { const m = new THREE.Mesh(geo, mats[k]); m.castShadow = k === 'paint' || k === 'roof' || k === 'tire' || k === 'glass'; g.add(m); }
  return g;
}
// Décors de carrosserie peints dans le matériau : ils suivent les arrondis du modèle.
const LIVREES = {
  bandes:  'if (vNorm.y > 0.3 && vLoc.y > 0.6) { float d = abs(abs(vLoc.x) - 0.15), w = fwidth(vLoc.x); k = 1.0 - smoothstep(0.075 - w, 0.075 + w, d); }',
  taxi:    'if (abs(vNorm.x) > 0.45 && vLoc.y > 0.60 && vLoc.y < 0.72) { vec2 q = floor(vec2(vLoc.z, vLoc.y) / 0.06); k = mod(q.x + q.y, 2.0); }',
  police:  'if (abs(vNorm.x) > 0.45 && vLoc.z > -0.27 && vLoc.z < 0.345 && vLoc.y < 0.86) k = 1.0;',
  duo:     'k = 1.0 - smoothstep(0.50, 0.52, hh + 0.10 * vLoc.z);',
  damier:  'if (abs(vNorm.x) > 0.45 && vLoc.z < 0.25 && hh > 0.12) { vec2 q = floor(vec2(vLoc.z, vLoc.y) / 0.115); float e = fract(sin(dot(q, vec2(12.9, 78.2))) * 43758.5); k = mod(q.x + q.y, 2.0) * step(e, (0.25 - vLoc.z) * 1.15); }',
  flammes: 'if (abs(vNorm.x) > 0.35 && hh > 0.10 && hh < 0.97) { float t = (1.30 - vLoc.z) / 2.5, l = 0.5 + 0.5 * sin(hh * 17.0 + sin(vLoc.z * 5.0) * 1.3), m = 0.22 + 0.62 * l * l - 0.18 * abs(hh - 0.5); k = 1.0 - smoothstep(m - 0.012, m + 0.012, t); teinte = mix(vec3(1.0, 0.78, 0.18), teinte, smoothstep(m * 0.35, m * 0.95, t)); }',
  numero:  'float c = sign(vNorm.x); vec2 q = vec2(0.02 - c * vLoc.z, vLoc.y - uCaisse.x - 0.36) / 0.44; bool ok = abs(vNorm.x) > 0.6; if (vNorm.z < -0.35 && vLoc.z < -0.9) { q = vec2(-vLoc.x, vLoc.y - uCaisse.x - 0.47) / 0.36; ok = true; } if (ok && max(abs(q.x), abs(q.y)) < 0.5) { vec4 t = texture2D(uNumero, q + 0.5); k = t.a; teinte = t.rgb / max(t.a, 0.01); }',
  pompier: 'if (vLoc.y > 0.56 && vLoc.y < 0.66 && vNorm.y < 0.5) k = 1.0;',
};
function paintLivery(mat, layers, yy) {        // layers : [[décor, couleur], …] ; yy : bas et haut de caisse
  mat.onBeforeCompile = sh => {
    if (mat._tex) sh.uniforms.uNumero = { value: mat._tex };
    layers.forEach(([, hex], i) => { sh.uniforms['uDeco' + i] = { value: new THREE.Color(hex) }; });
    sh.uniforms.uCaisse = { value: new THREE.Vector2(...yy) };
    sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vLoc, vNorm;').replace('#include <begin_vertex>', '#include <begin_vertex>\nvLoc = position; vNorm = normal;');
    sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\nvarying vec3 vLoc, vNorm; uniform vec2 uCaisse; uniform sampler2D uNumero;' + layers.map((l, i) => ' uniform vec3 uDeco' + i + ';').join(''))
      .replace('#include <map_fragment>', '#include <map_fragment>\n{ float hh = (vLoc.y - uCaisse.x) / (uCaisse.y - uCaisse.x);' + layers.map(([kind], i) => ' { float k = 0.0; vec3 teinte = uDeco' + i + '; ' + LIVREES[kind] + ' diffuseColor.rgb = mix(diffuseColor.rgb, teinte, k); }').join('') + ' }');
  };
  mat.customProgramCacheKey = () => 'livree-' + layers.map(l => l[0]).join('-');
}

function createCarMesh(style = CAR_STYLES[DEFAULT_STYLE_KEY], opts = {}) {
  const g = new THREE.Group();
  const SH = style.shape;

  // Véhicules à LIVRÉE FIXE (taxi/police/pompier) : couleur, accessoires et
  // motifs personnalisés sont ignorés → on garde l'apparence officielle du preset.
  const locked = !!style.locked;

  // Accessoires : ceux cuits dans le preset sont ON par défaut, mais restent
  // pilotables par opts.acc (sauf véhicules verrouillés → preset uniquement).
  const acc = Object.assign({}, locked ? {} : (opts.acc || {}));
  const SHdef = SH.def || {};
  for (const k in SHdef) if (acc[k] === undefined) acc[k] = SHdef[k];
  if (SH.spoiler  && acc.spoiler  === undefined) acc.spoiler  = true;
  if (SH.roofRack && acc.roofRack === undefined) acc.roofRack = true;

  const paint   = locked ? style.paint : ((opts.paint != null) ? opts.paint : style.paint);
  // roof : 'glass' (pas de toit coloré) | nombre (couleur custom, ex. bicolore) | sinon teinte de la carrosserie
  const roofHex = style.roof === 'glass' ? null
                : (typeof style.roof === 'number' ? style.roof : _shade(paint, 0.80));
  const hubHex  = opts.rim != null ? opts.rim : HUB_COLORS[style.hub] || HUB_COLORS.silver;

  const matBody   = (SH.retro || SH.kart) && !NO_GPU
    ? new THREE.MeshPhysicalMaterial({ color: paint, roughness: 0.42, metalness: 0, clearcoat: 1, clearcoatRoughness: 0.08, envMapIntensity: 1 })
    : new THREE.MeshStandardMaterial({ color: paint, roughness: 0.38, metalness: 0.0, envMapIntensity: 0.9 });
  if (opts.finish === 'matte') { matBody.roughness = 0.82; matBody.envMapIntensity = 0.55; if (matBody.clearcoat) matBody.clearcoat = 0; }
  if (opts.finish === 'metal') { matBody.metalness = 0.62; matBody.roughness = 0.34; matBody.envMapIntensity = 1.5; }
  if (opts.finish === 'pearl' && matBody.isMeshPhysicalMaterial) { matBody.iridescence = 1; matBody.iridescenceIOR = 1.9; matBody.iridescenceThicknessRange = [260, 420]; matBody.metalness = 0.35; matBody.roughness = 0.3; }
  const matRoof   = roofHex != null ? new THREE.MeshStandardMaterial({ color: roofHex, roughness: 0.32, metalness: 0.20, envMapIntensity: 1.1 }) : null;
  const matGlass  = new THREE.MeshStandardMaterial({ color: style.glass, roughness: 0.16, metalness: 0.25, envMapIntensity: 1.3 });
  const matTrim   = new THREE.MeshStandardMaterial({ color: style.trim, roughness: 0.26, metalness: 0.80, envMapIntensity: 1.5 });
  // Pneu : gomme sombre + bande de roulement peinte (crampons teintés), pas de
  // relief géométrique → on voit la roue tourner grâce au motif.
  const matTire   = new THREE.MeshStandardMaterial({ map: makeTireTexture(paint), roughness: 0.8, metalness: 0.06 });
  const matHub    = new THREE.MeshStandardMaterial({ color: hubHex, roughness: 0.28, metalness: 0.88, envMapIntensity: 1.5 });
  // Cabochon central toujours brillant → on voit la roue tourner sur toutes les voitures.
  const std = (color, roughness, metalness = 0) => new THREE.MeshStandardMaterial({ color, roughness, metalness, vertexColors: true });
  const matCap    = new THREE.MeshStandardMaterial({ color: 0xeef1f6, roughness: 0.22, metalness: 0.9, envMapIntensity: 1.6 });
  const matGrille = new THREE.MeshStandardMaterial({ color: 0x15171c, roughness: 0.5, metalness: 0.4 });
  const matHead   = new THREE.MeshStandardMaterial({ color: 0xfff4cf, emissive: 0xffe9a8, emissiveIntensity: 0.7, roughness: 0.2 });
  const matTail   = new THREE.MeshStandardMaterial({ color: 0xff3b3b, emissive: 0xff2a2a, emissiveIntensity: 0.7, roughness: 0.25 });
  const matSteel  = new THREE.MeshStandardMaterial({ color: 0xbfc4cc, roughness: 0.34, metalness: 0.72, envMapIntensity: 1.4 });

  const rbox = (w, h, l, r, seg = 4) =>
    new RoundedBoxGeometry(w, h, l, seg, Math.max(0.02, Math.min(r, Math.min(w, h, l) * 0.5 - 0.012)));

  const B = SH.body, C = SH.cabin, W = SH.wheel;
  let retroMats = null;
  const bodyTop   = B.y + B.h * 0.5;
  const bodyHalfL = B.l * 0.5;
  const frontZ    = bodyHalfL;

  if (SH.kart) {
    // ── KART : châssis ouvert, museau effilé, pontons, moteur apparent, pilote casqué.
    const cream = new THREE.MeshStandardMaterial({ color: 0xf6efe0, roughness: 0.55 });
    const put = (geo, m, x, y, z, rx = 0, ry = 0, rz = 0) => { const o = new THREE.Mesh(geo, m); o.position.set(x, y, z); o.rotation.set(rx, ry, rz); o.castShadow = true; g.add(o); return o; };
    const cyl = (a, b, h, n = 14) => new THREE.CylinderGeometry(a, b, h, n);
    put(rbox(0.84, 0.09, 1.9, 0.04), matGrille, 0, 0.16, 0.06);
    put(rbox(0.84, 0.30, 0.98, 0.14), matBody, 0, 0.35, -0.08);
    put(cyl(0.15, 0.42, 0.86, 24).rotateX(Math.PI / 2).scale(1, 0.62, 1), matBody, 0, 0.33, 0.78);
    put(new THREE.SphereGeometry(0.15, 20, 14), matBody, 0, 0.33, 1.21).scale.set(1, 0.62, 0.7);
    put(rbox(1.34, 0.06, 0.24, 0.025), cream, 0, 0.17, 1.20);
    for (const sx of [-1, 1]) {
      put(rbox(0.05, 0.17, 0.30, 0.02), matBody, sx * 0.67, 0.21, 1.20);
      put(rbox(0.28, 0.24, 0.62, 0.10), matBody, sx * 0.56, 0.31, 0); put(rbox(0.29, 0.05, 0.50, 0.02), cream, sx * 0.565, 0.30, 0);
      put(new THREE.SphereGeometry(0.085, 16, 12), matHead, sx * 0.215, 0.42, 0.98).scale.z = 0.7;
      put(cyl(0.055, 0.045, 0.42), matSteel, sx * 0.17, 0.55, -0.98, Math.PI / 2 - 0.18);
      put(cyl(0.045, 0.045, 0.40, 10), cream, sx * 0.19, 0.69, 0.12, 1.15, 0, sx * 0.25);
      put(new THREE.SphereGeometry(0.06, 12, 10), matGrille, sx * 0.13, 0.63, 0.30);
      put(rbox(0.13, 0.10, 0.05, 0.02), matTail, sx * 0.29, 0.36, -0.95);
    }
    for (const z of [W.dz, -W.dz]) put(cyl(0.035, 0.035, 1.2, 10).rotateZ(Math.PI / 2), matSteel, 0, W.r, z);
    put(rbox(0.62, 0.30, 0.36, 0.08), matGrille, 0, 0.40, -0.74);
    for (let k = 0; k < 4; k++) put(rbox(0.40, 0.025, 0.28, 0.01), matSteel, 0, 0.57 + k * 0.045, -0.72);
    put(rbox(0.52, 0.46, 0.12, 0.06), matGrille, 0, 0.66, -0.42, -0.18);
    put(cyl(0.024, 0.024, 0.34, 8), matSteel, 0, 0.53, 0.22, -0.75);
    put(new THREE.TorusGeometry(0.13, 0.03, 10, 20), matTrim, 0, 0.64, 0.30, -0.62);
    put(rbox(0.40, 0.38, 0.30, 0.13), cream, 0, 0.64, -0.18);
    put(new THREE.SphereGeometry(0.245, 24, 18), matBody, 0, 1.0, -0.12);
    put(new THREE.TorusGeometry(0.238, 0.022, 8, 28), cream, 0, 1.0, -0.12, 0, Math.PI / 2).scale.z = 2.4;
    put(new THREE.SphereGeometry(0.215, 24, 10, 0, Math.PI, 1.15, 0.72), matGlass, 0, 1.01, -0.075).scale.set(1, 1, 1);
    retroMats = { tire: std(0x2a2826, 0.9), rim: std(hubHex, 0.32, 0.3), chrome: std(0xd7dce2, 0.3, 0.6), dark: std(0x15171c, 0.5), paint: std(paint, 0.4) };
    _applyKartMotif(g, locked ? null : opts.motif, opts.number, paint);
  } else {
  // ── Carrosserie : un seul bloc bien arrondi ──
  if (SH.retro) {
    for (const m of [matBody, matGlass, matTrim, matGrille, matHead, matTail]) m.vertexColors = true;
    matGlass.roughness = 0.08; matGlass.color.setHex(0x1d2a35);
    matHead.emissiveIntensity = 0.35; matTail.emissiveIntensity = 0.45;
    const mo = !locked && opts.motif;
    const roofM = matBody.clone(); if (typeof style.roof === 'number') roofM.color.setHex(style.roof);
    const yy = [B.y - B.h / 2, B.y + B.h / 2], on = k => mo && mo[k] && mo[k].on;
    if (on('stripes')) paintLivery(roofM, [['bandes', mo.stripes.color]], yy);
    retroMats = { paint: matBody, roof: roofM, glass: matGlass, chrome: matTrim, dark: matGrille, head: matHead, tail: matTail,
                  amber: std(0xff9a2e, 0.35), cream: std(0xf6efe0, 0.7), tire: std(0x2a2826, 0.9), rim: std(hubHex, 0.32, 0.3) };
    const deco = [['duo', 'duo'], ['checker', 'damier'], ['flames', 'flammes'], ['stripes', 'bandes']].filter(([k]) => on(k)).map(([k, l]) => [l, mo[k].color]);
    if (style.livery) deco.push([style.livery, { taxi: 0x17181d, police: 0xf2f4f6, pompier: 0xf4c81e }[style.livery]]);
    const num = opts.number != null ? [opts.number, 0xffffff, paint] : on('number') ? [mo.number.value, mo.number.color, null] : null;
    if (num) { matBody._tex = _makeNumberTexture(...num); deco.push(['numero', 0xffffff]); }
    if (deco.length) paintLivery(matBody, deco, yy);
    g.add(voiturePart(SH.model, 'body', retroMats));
    if (acc.spoiler) g.add(voiturePart(SH.model, 'wing', retroMats));
  }
  if (!SH.retro) {
    const body = new THREE.Mesh(rbox(B.w, B.h, B.l, B.r), matBody);
    body.position.y = B.y; body.castShadow = true; g.add(body);
  }

  // Bas-de-caisse foncé (assise visuelle).
  const skirt = new THREE.Mesh(rbox(B.w, B.h * 0.34, B.l * 0.98, B.r * 0.7), matGrille);
  skirt.position.y = B.y - B.h * 0.34; skirt.castShadow = true; if (!SH.retro) g.add(skirt);

  // ── Cabine bulle (vitres) ──
  const cabinY   = bodyTop + C.h * 0.5 - C.inset;
  const cabinTop = cabinY + C.h * 0.5;
  const glass = new THREE.Mesh(rbox(C.w, C.h, C.l, C.r), matGlass);
  glass.position.set(0, cabinY, C.z); glass.castShadow = true; if (!SH.retro) g.add(glass);

  // Toit (casquette colorée), sauf silhouette « bulle » (roof === glass).
  if (matRoof && !SH.retro) {
    const roof = new THREE.Mesh(rbox(C.w * 0.98, C.h * 0.42, C.l * 0.86, C.r * 0.8), matRoof);
    roof.position.set(0, cabinTop - C.h * 0.18, C.z); roof.castShadow = true; g.add(roof);
  }

  // Montants (A/B/C) + rails haut/bas en couleur de carrosserie : cadre de vitres
  // continu aux coins arrondis (les vitres bleu-gris apparaissent dans les ouvertures).
  if (SH.pillars) {
    const px = C.w * 0.5 + 0.004;
    const cabFz = C.z + C.l * 0.5, cabBz = C.z - C.l * 0.5;
    const postGeo = rbox(0.07, C.h + 0.02, 0.10, 0.03);
    const railGeo = rbox(0.075, 0.10, C.l * 0.96, 0.045);   // rail longitudinal arrondi
    const yTop = cabinTop - 0.07;
    const yBot = cabinY - C.h * 0.5 + 0.06;
    for (const sx of [-1, 1]) {
      // rails haut + bas (relient les montants → coins arrondis)
      for (const ry of [yTop, yBot]) {
        const rail = new THREE.Mesh(railGeo, matBody);
        rail.position.set(sx * px, ry, C.z); rail.castShadow = true; g.add(rail);
      }
      // montants verticaux
      for (const pz of [cabFz - 0.07, C.z, cabBz + 0.07]) {
        const post = new THREE.Mesh(postGeo, matBody);
        post.position.set(sx * px, cabinY, pz); post.castShadow = true; g.add(post);
      }
    }
  }

  if (!SH.retro) {
  // ── Visage : phares ronds (yeux) + cerclage chromé ──
  const eyeR = SH.eyes || 0.18;
  const eyeGeo = new THREE.SphereGeometry(eyeR, 18, 14);
  const eyeY = B.y + B.h * 0.16;
  const eyeX = B.w * 0.5 - eyeR * 0.95;
  for (const sx of [-1, 1]) {
    const e = new THREE.Mesh(eyeGeo, matHead);
    e.position.set(sx * eyeX, eyeY, frontZ - eyeR * 0.35); e.scale.z = 0.55; g.add(e);
    const ring = new THREE.Mesh(new THREE.TorusGeometry(eyeR * 1.04, eyeR * 0.13, 8, 22), matTrim);
    ring.position.set(sx * eyeX, eyeY, frontZ - eyeR * 0.28); g.add(ring);
  }

  // Calandre / bouche.
  if (SH.mouth) {
    const grille = new THREE.Mesh(rbox(B.w * 0.42, 0.14, 0.10, 0.05), matGrille);
    grille.position.set(0, B.y - B.h * 0.04, frontZ + 0.01); g.add(grille);
  }

  // Feux arrière.
  const tailGeo = rbox(0.26, 0.13, 0.07, 0.04);
  for (const sx of [-1, 1]) {
    const t = new THREE.Mesh(tailGeo, matTail);
    t.position.set(sx * (B.w * 0.5 - 0.20), eyeY, -frontZ); g.add(t);
  }

  // Pare-chocs avant/arrière (trim chromé).
  const bumperY = Math.max(W.r * 0.55, B.y - B.h * 0.42);
  for (const z of [frontZ, -frontZ]) {
    const bp = new THREE.Mesh(rbox(B.w * 0.96, 0.16, 0.13, 0.06), matTrim);
    bp.position.set(0, bumperY, z * 0.985); g.add(bp);
  }
  }

  // ── Accessoires ──
  if (acc.spoiler && !SH.retro) {
    const cabBack = C.z - C.l * 0.5;
    const rearRoof = cabBack <= -bodyHalfL + 0.5;   // cabine jusqu'à l'arrière → aileron de toit
    if (rearRoof) {
      const wing = new THREE.Mesh(rbox(C.w * 0.92, 0.07, 0.22, 0.035), matBody);
      wing.position.set(0, cabinTop + 0.13, cabBack + 0.04); g.add(wing);
      const supGeo = rbox(0.07, 0.16, 0.09, 0.03);
      for (const sx of [-C.w * 0.34, C.w * 0.34]) {
        const s = new THREE.Mesh(supGeo, matGrille);
        s.position.set(sx, cabinTop + 0.04, cabBack + 0.04); g.add(s);
      }
    } else {
      const wing = new THREE.Mesh(rbox(B.w * 0.92, 0.07, 0.30, 0.035), matBody);
      wing.position.set(0, bodyTop + 0.20, -bodyHalfL + 0.20); wing.castShadow = true; g.add(wing);
      const supGeo = rbox(0.07, 0.22, 0.10, 0.03);
      for (const sx of [-B.w * 0.34, B.w * 0.34]) {
        const s = new THREE.Mesh(supGeo, matGrille);
        s.position.set(sx, bodyTop + 0.09, -bodyHalfL + 0.20); g.add(s);
      }
    }
  }
  if (acc.roofRack) {                                  // galerie chargée : valises et couverture roulée
    const y = cabinTop, z0 = C.z, w = C.w * 0.74, l = C.l * 0.78, put = (m, x, yy, z, ry = 0) => { m.position.set(x, yy, z); m.rotation.y = ry; m.castShadow = true; g.add(m); };
    const col = c => new THREE.MeshStandardMaterial({ color: c, roughness: 0.7 }), strap = col(0xf3e3c0);
    for (const sx of [-1, 1]) { put(new THREE.Mesh(rbox(0.05, 0.05, l, 0.02), matSteel), sx * w / 2, y + 0.10, z0); for (const sz of [-1, 1]) put(new THREE.Mesh(rbox(0.05, 0.14, 0.05, 0.02), matSteel), sx * w / 2, y + 0.04, z0 + sz * l * 0.4); }
    for (const k of [-1, 0, 1]) put(new THREE.Mesh(rbox(w, 0.04, 0.05, 0.015), matSteel), 0, y + 0.09, z0 + k * l * 0.4);
    const bag = (bw, bh, bl, c, x, z, ry) => { put(new THREE.Mesh(rbox(bw, bh, bl, 0.05), col(c)), x, y + 0.12 + bh / 2, z, ry); for (const k of [-0.28, 0.28]) put(new THREE.Mesh(rbox(bw + 0.015, bh + 0.015, 0.04, 0.01), strap), x + Math.sin(ry) * bl * k, y + 0.12 + bh / 2, z + Math.cos(ry) * bl * k, ry); };
    bag(w * 0.52, 0.20, l * 0.62, 0x9a5a30, -w * 0.21, z0 + l * 0.10, 0.06); bag(w * 0.38, 0.15, l * 0.5, 0x2f7f80, w * 0.27, z0 + l * 0.14, -0.08);
    const roll = new THREE.Mesh(new THREE.CylinderGeometry(0.085, 0.085, w * 0.86, 14).rotateZ(Math.PI / 2), col(0xe0a32e)); put(roll, 0, y + 0.20, z0 - l * 0.36);
  }
  if (acc.surf) {
    const sh = new THREE.Shape(); sh.moveTo(0, -0.92); sh.bezierCurveTo(0.23, -0.80, 0.25, 0.25, 0, 0.98); sh.bezierCurveTo(-0.25, 0.25, -0.23, -0.80, 0, -0.92);
    const bev = { bevelEnabled: true, bevelSize: 0.02, bevelThickness: 0.02, bevelSegments: 2, curveSegments: 14 };
    const board = new THREE.Mesh(new THREE.ExtrudeGeometry(sh, { depth: 0.03, ...bev }).rotateX(Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0xfdf6e6, roughness: 0.3 }));
    const band = new THREE.Mesh(new THREE.ExtrudeGeometry(sh, { depth: 0.012, bevelEnabled: false, curveSegments: 14 }).rotateX(Math.PI / 2).scale(0.42, 1, 0.9), new THREE.MeshStandardMaterial({ color: 0x2fa3b5, roughness: 0.35 }));
    board.position.set(0, cabinTop + 0.16, C.z + 0.08); band.position.set(0, cabinTop + 0.187, C.z + 0.08); board.castShadow = true; g.add(board, band);
    for (const k of [-0.3, 0.3]) { const b = new THREE.Mesh(rbox(C.w * 0.7, 0.07, 0.07, 0.03), matGrille); b.position.set(0, cabinTop + 0.06, C.z + k * C.l); g.add(b); }
  }
  if (acc.lightBar) {
    const z = C.z + C.l * 0.26, bar = new THREE.Mesh(rbox(C.w * 0.8, 0.05, 0.06, 0.02), matGrille); bar.position.set(0, cabinTop + 0.05, z); g.add(bar);
    const lens = new THREE.MeshStandardMaterial({ color: 0xfff3c4, emissive: 0xffe08a, emissiveIntensity: 0.9, roughness: 0.2 });
    for (let k = 0; k < 4; k++) {
      const x = (k - 1.5) * C.w * 0.21, pot = new THREE.Mesh(new THREE.CylinderGeometry(0.10, 0.075, 0.12, 16).rotateX(Math.PI / 2), matGrille), face = new THREE.Mesh(new THREE.CylinderGeometry(0.083, 0.083, 0.02, 16).rotateX(Math.PI / 2), lens);
      pot.position.set(x, cabinTop + 0.15, z); face.position.set(x, cabinTop + 0.15, z + 0.065); pot.castShadow = true; g.add(pot, face);
    }
  }
  if (acc.antenna) {
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.02, 0.42, 8), matGrille);
    pole.position.set(B.w * 0.30, cabinTop + 0.18, C.z + C.l * 0.28); g.add(pole);
    const ball = new THREE.Mesh(new THREE.SphereGeometry(0.05, 12, 10), matBody);
    ball.position.set(B.w * 0.30, cabinTop + 0.40, C.z + C.l * 0.28); g.add(ball);
  }
  if (acc.topLight) {
    const base = new THREE.Mesh(rbox(0.30, 0.06, 0.16, 0.03), matGrille);
    base.position.set(0, cabinTop + 0.04, C.z); g.add(base);
    const blueMat = new THREE.MeshStandardMaterial({ color: 0x6aa6ff, emissive: 0x2f7bff, emissiveIntensity: 1.7, roughness: 0.25 });
    const redMat  = new THREE.MeshStandardMaterial({ color: 0xff6060, emissive: 0xff2a2a, emissiveIntensity: 1.7, roughness: 0.25 });
    const lensGeo = rbox(0.13, 0.10, 0.14, 0.04);
    const lb = new THREE.Mesh(lensGeo, blueMat); lb.position.set(-0.07, cabinTop + 0.13, C.z); g.add(lb);
    const lr = new THREE.Mesh(lensGeo, redMat);  lr.position.set( 0.07, cabinTop + 0.13, C.z); g.add(lr);
  }

  // Roue de secours montée sur le hayon arrière (look tout-terrain).
  if (acc.spareWheel) {
    const sr = W.r * 0.80, sw = W.t * 0.74;
    const swTire = new THREE.CylinderGeometry(sr, sr, sw, 22);          swTire.rotateX(Math.PI / 2);
    const swRim  = new THREE.CylinderGeometry(sr * 0.6, sr * 0.6, sw * 1.05, 18); swRim.rotateX(Math.PI / 2);
    const grp = new THREE.Group();
    if (retroMats) { const w = voiturePart(SH.model, 'wheel', retroMats); w.scale.set(0.7, 0.8, 0.8); w.rotation.y = Math.PI / 2; grp.add(w); }
    else { const t = new THREE.Mesh(swTire, matTire); t.castShadow = true; grp.add(t); const rm = new THREE.Mesh(swRim, matHub); rm.position.z = -sw * 0.12; grp.add(rm); }
    grp.position.set(0, B.y + B.h * 0.04, -bodyHalfL - sw * 0.5);
    g.add(grp);
  }

  // Panneau TAXI lumineux sur le toit.
  if (acc.taxiSign) {
    const cv = document.createElement('canvas'); cv.width = 256; cv.height = 96;
    const cx = cv.getContext('2d');
    cx.fillStyle = '#f6c700'; cx.fillRect(0, 0, 256, 96);
    cx.fillStyle = '#17181d'; cx.font = 'bold 62px Arial, sans-serif';
    cx.textAlign = 'center'; cx.textBaseline = 'middle';
    cx.fillText('TAXI', 128, 52);
    const tex = new THREE.CanvasTexture(cv); tex.anisotropy = 4;
    const faceMat = new THREE.MeshStandardMaterial({ map: tex, emissive: 0xffd21f, emissiveMap: tex, emissiveIntensity: 1.15, roughness: 0.4 });
    const sideMat = new THREE.MeshStandardMaterial({ color: 0xf6c700, emissive: 0xf6c700, emissiveIntensity: 0.7, roughness: 0.4 });
    const sign = new THREE.Mesh(
      new THREE.BoxGeometry(0.54, 0.18, 0.22),
      [sideMat, sideMat, sideMat, sideMat, faceMat, faceMat]
    );
    sign.position.set(0, cabinTop + 0.12, C.z); sign.castShadow = true; g.add(sign);
    const footGeo = rbox(0.05, 0.11, 0.06, 0.02);
    for (const sx of [-0.18, 0.18]) {
      const f = new THREE.Mesh(footGeo, matGrille);
      f.position.set(sx, cabinTop + 0.02, C.z); g.add(f);
    }
  }

  // Échelle de pompier le long du plateau arrière.
  if (acc.ladder) {
    const len = Math.min(B.l * 0.64, 1.6), cz = SH.retro ? -0.35 : -B.l * 0.14;
    const railGeo = rbox(0.07, 0.07, len, 0.02);
    for (const sx of [-B.w * 0.20, B.w * 0.20]) {
      const r = new THREE.Mesh(railGeo, matSteel);
      r.position.set(sx, (SH.retro ? cabinTop : bodyTop) + 0.07, cz); r.castShadow = true; g.add(r);
    }
    const rungGeo = rbox(B.w * 0.40, 0.04, 0.05, 0.015);
    const n = 7;
    for (let i = 0; i < n; i++) {
      const rr = new THREE.Mesh(rungGeo, matSteel);
      rr.position.set(0, (SH.retro ? cabinTop : bodyTop) + 0.07, cz - len / 2 + 0.12 + i * (len - 0.24) / (n - 1));
      g.add(rr);
    }
  }

  // ── Pare-buffle avant (look tout-terrain) ──
  if (SH.bullbar) {
    const z = frontZ + 0.05;
    const yc = B.y - B.h * 0.06;
    const hw = B.w * 0.27;
    const barMat = new THREE.MeshStandardMaterial({ color: 0x23272e, roughness: 0.45, metalness: 0.65 });
    const vGeo = new THREE.CylinderGeometry(0.04, 0.04, B.h * 0.56, 12);
    const hGeo = new THREE.CylinderGeometry(0.04, 0.04, hw * 2, 12);
    const mk = (geo, x, y, rz) => { const b = new THREE.Mesh(geo, barMat); b.position.set(x, y, z); if (rz) b.rotation.z = rz; b.castShadow = true; g.add(b); };
    mk(vGeo, -hw, yc, 0); mk(vGeo, hw, yc, 0); mk(vGeo, 0, yc, 0);   // 2 montants + central
    mk(hGeo, 0, yc + B.h * 0.26, Math.PI / 2);                       // barre haute (arceau)
    mk(hGeo, 0, yc - B.h * 0.26, Math.PI / 2);                       // barre basse
  }

  // ── Motif de carrosserie (rayures / flammes / numéro) ──
  // Véhicule à livrée fixe : pas de motif perso, mais on pose sa livrée exclusive.
  g.userData.retro = !!SH.retro;
  _applyCarMotif(g, locked ? null : opts.motif, opts.number, paint, B, C, bodyTop, cabinTop, frontZ);
  if (style.livery && !SH.retro) _applyLivery(g, style.livery, B, frontZ);

  }

  // ── Roues ballon + jante détaillée (pneu + jante + 4 branches + cabochon) ──
  const tireGeo  = new THREE.CylinderGeometry(W.r, W.r, W.t, 22);  tireGeo.rotateZ(Math.PI / 2);
  const rimR     = W.r * 0.62;
  const rimGeo   = new THREE.CylinderGeometry(rimR, rimR, W.t * 0.55, 20); rimGeo.rotateZ(Math.PI / 2);
  const capGeo   = new THREE.CylinderGeometry(W.r * 0.17, W.r * 0.17, W.t * 0.64, 12); capGeo.rotateZ(Math.PI / 2);
  const spokeGeo = rbox(0.06, rimR * 1.7, 0.06, 0.02);
  const wheelY   = W.r;
  const steerPivots = [];

  function buildWheel(sign) {
    const wg = new THREE.Group();
    if (retroMats) {                       // le modèle regarde vers +x : demi-tour à gauche
      const w = voiturePart(SH.model || 'citadine', 'wheel', retroMats); w.scale.set(1, W.r / 0.35, W.r / 0.35); if (sign < 0) w.rotation.y = Math.PI;
      wg.add(w); return wg;
    }
    const tire = new THREE.Mesh(tireGeo, matTire); tire.castShadow = true; wg.add(tire);
    const rim = new THREE.Mesh(rimGeo, matHub); rim.position.x = sign * W.t * 0.30; wg.add(rim);
    for (let i = 0; i < 4; i++) {
      const sp = new THREE.Mesh(spokeGeo, matHub);
      sp.position.x = sign * W.t * 0.30; sp.rotation.x = i * Math.PI / 4; wg.add(sp);
    }
    const cap = new THREE.Mesh(capGeo, matCap); cap.position.x = sign * W.t * 0.40; wg.add(cap);
    return wg;
  }

  const allWheels = [];
  for (const [dx, dz, isFront] of [
    [-W.dx,  W.dz, true ], [ W.dx,  W.dz, true ],
    [-W.dx, -W.dz, false], [ W.dx, -W.dz, false],
  ]) {
    const sign = dx < 0 ? -1 : 1;
    const wheel = buildWheel(sign);
    allWheels.push(wheel);
    if (isFront) {
      const pivot = new THREE.Group();
      pivot.position.set(dx, wheelY, dz);
      pivot.add(wheel); g.add(pivot); steerPivots.push(pivot);
    } else {
      wheel.position.set(dx, wheelY, dz); g.add(wheel);
    }
  }
  g.userData.steerPivots = steerPivots;
  g.userData.wheels = allWheels;        // pour l'animation de rotation
  g.userData.wheelRadius = W.r;
  g.userData.headMat = matHead;         // phares (émissif) — boostés la nuit pour les adversaires
  g.userData.tailMat = matTail;         // feux arrière

  // Mode fantôme : tout en bleu translucide émissif.
  if (opts.ghost) {
    g.traverse(o => {
      if (o.isMesh) {
        o.material = new THREE.MeshStandardMaterial({
          color: 0x9fc5ff, transparent: true, opacity: 0.38,
          roughness: 0.4, metalness: 0.3, emissive: 0x4d9aff,
          emissiveIntensity: 0.25, depthWrite: false,
        });
        o.castShadow = false;
      }
    });
  }

  // Échelle globale (cf. CAR_SCALE). Le scale est appliqué autour de l'origine
  // du groupe, et le point de contact (bas des roues) est déjà à y=0 → il y
  // RESTE (0 × s = 0). L'invariant physique « origine = sol » tient donc.
  g.scale.setScalar(activeCarScale);

  return g;
}

// Construit un mesh voiture à partir de la config courante (+ surcharges).
// En COURSE sur un circuit Karting, le joueur (et le fantôme) roulent en kart,
// quelle que soit la silhouette choisie au garage — comme les IA.
function buildConfiguredCarMesh(extra = {}) {
  const useKart = state.testMode && state.terrainTheme === 'karting';
  const styleKey = useKart ? 'kart' : carConfig.style;
  const style = CAR_STYLES[styleKey] || CAR_STYLES[DEFAULT_STYLE_KEY];
  // En multijoueur, le numéro du pilote (slot+1) est COLLÉ d'office sur la
  // voiture — sauf dans l'aperçu garage (extra.preview), qui montre le motif choisi.
  let forcedNumber = null, paint = carConfig.paint;
  try {
    if (multi.active && !extra.preview) {
      const me = multi.players && multi.players.find(p => p.id === multi.myId);
      if (me) { forcedNumber = me.slot + 1; paint = me.color; }   // couleur du salon
    }
  } catch (_) { /* multi pas encore défini au tout premier build (TDZ) */ }
  return createCarMesh(style, Object.assign({ paint, ...myLook(), number: forcedNumber }, extra));
}

// Build the player's car and attach it to the main scene.
function buildCar() {
  activeCarScale = _scaleForTheme();          // échelle selon le thème (RC = ~1/16)
  CAR_RADIUS = 0.85 * activeCarScale;
  const g = buildConfiguredCarMesh();
  g.visible = false;
  scene.add(g);
  car.group = g;
  car.steerPivots = g.userData.steerPivots || [];
  car.wheels = g.userData.wheels || [];
  car.wheelRadius = (g.userData.wheelRadius || 0.37) * activeCarScale;   // rayon MONDE → spin correct
  car._displaySteer = 0;
  car._wheelSpin = car._wheelSpin || 0;
}

// Rebuild the player car from carConfig. Disposes old geometries/materials.
function rebuildCar() {
  const prevPos = car.group ? car.group.position.clone() : null;
  const prevRot = car.group ? car.group.rotation.clone() : null;
  const prevVis = car.group ? car.group.visible : false;
  if (car.group) {
    scene.remove(car.group);
    car.group.traverse(obj => {
      if (obj.geometry) obj.geometry.dispose();
      if (obj.material) {
        if (Array.isArray(obj.material)) obj.material.forEach(m => m.dispose());
        else obj.material.dispose();
      }
    });
  }
  buildCar();
  if (prevPos) car.group.position.copy(prevPos);
  if (prevRot) car.group.rotation.copy(prevRot);
  car.group.visible = prevVis;
}

// Persiste la config, reconstruit la voiture joueur + le fantôme, rafraîchit l'aperçu.
function applyCarConfig(pop) {
  saveCarConfig(carConfig);
  rebuildCar();
  if (typeof rebuildGhost === 'function') rebuildGhost();
  if (typeof _gpRefreshCar === 'function') _gpRefreshCar(pop);
}

buildCar();


// ╔══════════════════════════════════════════════════════════════════════════╗
// ║ ZONE: GARAGE PREVIEW (mini scène 3D dans le modal "Ma voiture")          ║
// ║ Scène/renderer/camera séparés du jeu, sur le canvas #garagePreviewCanvas ║
// ║ Atelier 3D, voiture sur plateau tournant (souris/doigt). Actif seulement ║
// ║ pendant que le modal est ouvert (économie GPU).                          ║
// ╚══════════════════════════════════════════════════════════════════════════╝
let _gpRenderer = null, _gpScene = null, _gpCamera = null, _gpCar = null, _gpActive = false;
let _gpTable = null, _gpLast = 0, _gpPop = 1;
// Vue : rot = plateau (souris gauche/droite), tilt = hauteur, dist = zoom ; « to » = valeurs visées.
const _gpView = { rot: 0.7, tilt: 0.24, dist: 6.4, y: 0.55, to: { rot: 0.7, tilt: 0.24, dist: 6.4, y: 0.55 }, idle: 0, spin: true };
const GP_VIEWS = {                                     // cadrage selon l'onglet ouvert
  paint: { rot: 0.70, tilt: 0.14, dist: 6.9, y: 0.72, spin: true },
  rims:  { rot: 1.25, tilt: 0.10, dist: 5.0, y: 0.5 },
  motif: { rot: 1.05, tilt: 0.18, dist: 6.0, y: 0.68 },
  acc:   { rot: 2.35, tilt: 0.26, dist: 6.6, y: 0.80 },
};
function garageLook(k) {
  const v = GP_VIEWS[k], w = _gpView, turn = Math.PI * 2;
  w.to = { rot: v.rot + Math.round((w.rot - v.rot) / turn) * turn, tilt: v.tilt, dist: v.dist, y: v.y }; w.spin = !!v.spin; w.idle = 0;
}

// Atelier : murs lambrissés, grande porte ouverte sur la campagne, plateau tournant.
function _gpRoom() {
  const g = [], RED = 0xd8362a, CREAM = 0xf6f1e8, DARK = 0x2b2f36, STEEL = 0xb8c0c8;
  const bx = (w, h, l, x, y, z, hex, r = 0.03) => g.push(_tint(new RoundedBoxGeometry(w, h, l, 1, Math.min(r, w / 3, h / 3, l / 3)).translate(x, y, z), hex));
  const cy = (r0, r1, h, x, y, z, hex, n = 16) => g.push(_tint(new THREE.CylinderGeometry(r0, r1, h, n).translate(x, y, z), hex));
  const Z = -4.6, H = 4.6;
  for (let k = 0; k < 24; k++) {                        // mur du fond en planches, percé d'une porte
    const x = -9.2 + k * 0.8, door = x > -3.5 && x < 3.5, y0 = door ? 2.34 : 0, tint = [0x3d6473, 0x416b7a, 0x3a5f6e][k % 3];
    bx(0.78, H - y0, 0.14, x, (H + y0) / 2, Z, tint, 0.02);
    if (!door) { bx(0.8, 0.95, 0.10, x, 0.475, Z + 0.08, 0xe9dfca, 0.02); bx(0.8, 0.10, 0.16, x, 0.98, Z + 0.09, RED, 0.02); }
  }
  for (const sx of [-1, 1]) { bx(0.22, 2.4, 0.34, sx * 3.58, 1.2, Z + 0.04, CREAM); for (let k = 0; k < 12; k++) bx(0.14, H, 0.78, sx * 8.6, H / 2, Z + 0.4 + k * 0.8, [0x37596a, 0x3b6070][k % 2], 0.02); }
  bx(7.4, 0.2, 0.34, 0, 2.40, Z + 0.04, CREAM); bx(4.3, 0.62, 0.14, 0, 2.78, Z + 0.14, DARK);
  // servante d'atelier, établi, bidons, étagère de pneus
  bx(1.3, 1.25, 0.6, 5.0, 0.78, Z + 0.55, RED, 0.06); for (let k = 0; k < 4; k++) { bx(1.14, 0.22, 0.05, 5.0, 0.36 + k * 0.28, Z + 0.86, 0xb92a20); bx(0.6, 0.035, 0.05, 5.0, 0.43 + k * 0.28, Z + 0.90, STEEL); }
  bx(2.5, 0.12, 0.8, -6.0, 1.0, Z + 0.6, 0xa06a3c); for (const x of [-7.1, -4.9]) bx(0.14, 1.0, 0.7, x, 0.5, Z + 0.6, 0x6f4a2c); bx(2.3, 0.08, 0.7, -6.0, 0.35, Z + 0.6, 0x8a5a34);
  for (const [x, c, h] of [[-6.8, 0xe0a32e, 0.32], [-6.45, 0x2f7f80, 0.26], [-5.3, CREAM, 0.30], [-5.0, RED, 0.22]]) { cy(0.13, 0.13, h, x, 1.06 + h / 2, Z + 0.55, c); cy(0.135, 0.135, 0.03, x, 1.06 + h, Z + 0.55, STEEL); }
  bx(0.5, 0.18, 0.3, -5.85, 1.15, Z + 0.6, DARK); cy(0.33, 0.33, 0.95, 6.5, 0.5, Z + 0.7, 0x2f7fb8, 18); for (const y of [0.3, 0.7]) cy(0.35, 0.35, 0.05, 6.5, y, Z + 0.7, 0x24648f, 18);
  bx(2.6, 0.08, 0.5, -6.0, 2.35, Z + 0.3, 0xa06a3c); for (let k = 0; k < 4; k++) g.push(_tint(new THREE.TorusGeometry(0.27, 0.13, 10, 20).rotateY(Math.PI / 2 - 0.1).translate(-7 + k * 0.62, 2.79, Z + 0.35), 0x262422));
  for (let k = 0; k < 5; k++) { const x = 4.4 + k * 0.34, h = 0.75 - k * 0.09; bx(0.07, h, 0.05, x, 2.3, Z + 0.11, STEEL); bx(0.19, 0.12, 0.05, x, 2.3 + h / 2, Z + 0.11, STEEL); }   // clés au mur
  bx(2.0, 1.15, 0.05, 5.1, 2.3, Z + 0.075, 0x8a5a34);
  for (const x of [-4.2, 0, 4.2]) { cy(0.015, 0.015, 1.0, x, 4.2, -0.6, DARK, 6); cy(0.12, 0.44, 0.3, x, 3.6, -0.6, RED, 20); }
  // cadre du plateau : vibreur rouge et blanc
  for (let k = 0; k < 28; k++) g.push(_tint(new THREE.RingGeometry(2.35, 2.72, 3, 1, k * Math.PI / 14, Math.PI / 14).rotateX(-Math.PI / 2).translate(0, 0.012, 0), k % 2 ? CREAM : RED));
  const room = new THREE.Mesh(mergeGeometries(g.map(q => q.index ? q.toNonIndexed() : q)), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.75 }));
  room.castShadow = room.receiveShadow = true; _gpScene.add(room);
  // sol en dalles
  const fl = _padCanvas(512, 512, (c, w) => {
    c.fillStyle = '#a59a88'; c.fillRect(0, 0, w, w);
    for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) { c.fillStyle = (x + y) % 2 ? '#b4a996' : '#9c917f'; c.fillRect(x * 128 + 2, y * 128 + 2, 124, 124); }
    withSeed(3, () => { for (let k = 0; k < 1500; k++) { c.fillStyle = Math.random() < 0.5 ? 'rgba(0,0,0,.05)' : 'rgba(255,255,255,.05)'; c.fillRect(Math.random() * w, Math.random() * w, 3, 3); } });
  });
  fl.wrapS = fl.wrapT = THREE.RepeatWrapping; fl.repeat.set(5, 5);
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(18, 18).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ map: fl, roughness: 0.42, metalness: 0.05 }));
  floor.position.z = 4.4; floor.receiveShadow = true; _gpScene.add(floor);
  // dehors : ciel du soir, montagnes, pré, sapins
  const sky = _padCanvas(1024, 512, (c, w, h) => {
    const l = c.createLinearGradient(0, 0, 0, h); l.addColorStop(0, '#86b9cf'); l.addColorStop(0.45, '#f3dcb8'); l.addColorStop(0.8, '#ffc98f'); c.fillStyle = l; c.fillRect(0, 0, w, h);
    c.fillStyle = 'rgba(255,248,232,.85)'; for (const [x, y, r] of [[210, 105, 46], [262, 92, 60], [326, 108, 44], [760, 150, 38], [808, 138, 52], [862, 152, 34]]) { c.beginPath(); c.ellipse(x, y, r * 1.3, r * 0.6, 0, 0, 7); c.fill(); }
    for (const [col, base, pts] of [['#a7b8a4', 380, [0, 300, 150, 210, 280, 300, 400, 230, 560, 320, 700, 200, 860, 300, 1024, 240]], ['#9db463', 430, [0, 380, 200, 350, 420, 395, 640, 355, 850, 392, 1024, 360]]]) { c.fillStyle = col; c.beginPath(); c.moveTo(0, 512); for (let k = 0; k < pts.length; k += 2) c.lineTo(pts[k], pts[k + 1]); c.lineTo(1024, 512); c.fill(); }
  });
  const back = new THREE.Mesh(new THREE.PlaneGeometry(34, 17), new THREE.MeshBasicMaterial({ map: sky, toneMapped: false })); back.position.set(0, 4.4, -17); _gpScene.add(back);
  const grass = new THREE.Mesh(new THREE.PlaneGeometry(34, 13).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0x93ab52, roughness: 1 })); grass.position.set(0, -0.03, -11.1); _gpScene.add(grass);
  const add = (n, x, z, k, ry = 0, y = 0) => { const m = new THREE.Mesh(decorGeo(n), decorMat(0.85, 0.8)); m.position.set(x, y, z); m.rotation.y = ry; m.scale.setScalar(k); m.castShadow = m.receiveShadow = true; _gpScene.add(m); };
  add('tree', -3.6, -9, 1.7); add('tree2', -2.1, -11.5, 1.8, 1); add('oak', 3.4, -10, 1.6, 2); add('tree', 4.8, -8, 1.5, 3); add('mill', 0.9, -14, 0.75, 0.3); add('fence', -1.2, -7.6, 1.1); add('fence', 1.5, -7.6, 1.1);
  add('tires', -4.3, -3.2, 1.25, 0.4); add('tires', -5.2, -2.5, 1.25, 2); add('crates', 4.1, -3.5, 1.1, -0.4); add('cone', -3.5, -2.1, 1.1); add('cone', 3.4, -2.6, 1.1);
  // enseigne lumineuse et affiches
  const neon = _padCanvas(1024, 160, (c, w, h) => { c.font = 'italic 900 118px "Segoe UI", system-ui, sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle'; c.shadowColor = '#ff9d3a'; c.shadowBlur = 26; c.fillStyle = '#fff1cf'; for (let k = 0; k < 2; k++) c.fillText('CHICANE', w / 2, h / 2 + 4); });
  const sign = new THREE.Mesh(new THREE.PlaneGeometry(4.0, 0.625), new THREE.MeshBasicMaterial({ map: neon, transparent: true, toneMapped: false })); sign.name = 'enseigne'; sign.position.set(0, 2.78, Z + 0.23); _gpScene.add(sign);
  const lamp = new THREE.MeshBasicMaterial({ color: 0xfff0c8, toneMapped: false });
  for (const x of [-4.2, 0, 4.2]) { const m = new THREE.Mesh(new THREE.CircleGeometry(0.36, 20).rotateX(Math.PI / 2), lamp); m.position.set(x, 3.46, -0.6); _gpScene.add(m); }
  // plateau
  _gpTable = new THREE.Group();
  const plate = new THREE.Mesh(new THREE.CylinderGeometry(2.3, 2.34, 0.07, 64), new THREE.MeshStandardMaterial({ color: 0x4a505a, roughness: 0.7, metalness: 0.1 })); plate.position.y = 0.035; plate.receiveShadow = true;
  const marks = []; for (let k = 0; k < 12; k++) marks.push(new THREE.BoxGeometry(0.05, 0.012, 0.26).translate(0, 0.074, 2.05).rotateY(k * Math.PI / 6));
  _gpTable.add(plate, new THREE.Mesh(mergeGeometries(marks), new THREE.MeshStandardMaterial({ color: 0xffc62e, roughness: 0.5 }))); _gpScene.add(_gpTable);
}

function _gpInit() {
  const canvas = $('garagePreviewCanvas');
  if (!canvas || _gpRenderer) return;
  _gpScene = new THREE.Scene(); _gpScene.background = new THREE.Color(0x2c3f49);
  _gpCamera = new THREE.PerspectiveCamera(36, 1, 0.1, 60);
  _gpRenderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  _gpRenderer.setPixelRatio(Math.min(window.devicePixelRatio, NO_GPU ? 1 : 2));
  _gpRenderer.toneMapping = THREE.CustomToneMapping; _gpRenderer.toneMappingExposure = 1.05;
  _gpRenderer.shadowMap.enabled = !NO_GPU; _gpRenderer.shadowMap.type = THREE.PCFSoftShadowMap;
  _gpScene.add(new THREE.HemisphereLight(0xe6eeff, 0x8a7458, 1.5));
  const sun = new THREE.DirectionalLight(0xffe9c4, 2.7); sun.position.set(-3.5, 7, 5.5); sun.castShadow = true; sun.shadow.mapSize.set(2048, 2048); sun.shadow.bias = -0.0004; sun.shadow.normalBias = 0.03;
  Object.assign(sun.shadow.camera, { left: -8, right: 8, top: 7, bottom: -7, near: 1, far: 24 }); _gpScene.add(sun);
  const rimL = new THREE.DirectionalLight(0xffc08a, 0.9); rimL.position.set(2, 3, -7); _gpScene.add(rimL);
  _gpRoom();
  const pm = new THREE.PMREMGenerator(_gpRenderer); _gpScene.environment = pm.fromScene(_gpScene, 0.03).texture; pm.dispose();   // la carrosserie reflète l'atelier
  _gpRefreshCar();
  // souris / doigt
  const V = _gpView, pts = new Map(); let pinch = 0;
  canvas.addEventListener('pointerdown', e => { canvas.setPointerCapture(e.pointerId); pts.set(e.pointerId, [e.clientX, e.clientY]); pinch = 0; V.idle = 0; });
  canvas.addEventListener('pointermove', e => {
    const p = pts.get(e.pointerId); if (!p) return;
    const dx = e.clientX - p[0], dy = e.clientY - p[1]; pts.set(e.pointerId, [e.clientX, e.clientY]); V.idle = 0;
    if (pts.size > 1) { const [a, b] = [...pts.values()], d = Math.hypot(a[0] - b[0], a[1] - b[1]); if (pinch) V.to.dist = Math.max(3.4, Math.min(8.5, V.to.dist * pinch / d)); pinch = d; return; }
    V.to.rot += dx * 0.009; V.to.tilt = Math.max(0.05, Math.min(0.95, V.to.tilt + dy * 0.005));
  });
  for (const ev of ['pointerup', 'pointercancel']) canvas.addEventListener(ev, e => { pts.delete(e.pointerId); pinch = 0; });
  canvas.addEventListener('wheel', e => { e.preventDefault(); V.idle = 0; V.to.dist = Math.max(3.4, Math.min(8.5, V.to.dist * (1 + Math.sign(e.deltaY) * 0.09))); }, { passive: false });
}
function _gpDispose(car) { car.traverse(o => { if (!o.isMesh) return; o.geometry.dispose(); for (const m of [].concat(o.material)) { m.map?.dispose(); m._tex?.dispose(); m.dispose(); } }); }

// Reconstruit la voiture affichée ; pop = petit rebond quand on change de modèle.
function _gpRefreshCar(pop) {
  if (!_gpScene) return;
  if (_gpCar) { _gpTable.remove(_gpCar); _gpDispose(_gpCar); }
  _gpCar = buildConfiguredCarMesh({ preview: true });
  _gpCar.scale.setScalar(1.12); _gpCar.position.y = 0.07;
  (_gpCar.userData.steerPivots || []).forEach(p => { p.rotation.y = 0.32; });
  if (pop) _gpPop = 0;
  _gpTable.add(_gpCar);
}
function _gpResize() {
  const c = _gpRenderer.domElement, w = c.clientWidth, h = c.clientHeight, r = _gpRenderer.getPixelRatio();
  if (!w || !h) return;
  if (c.width !== Math.floor(w * r) || c.height !== Math.floor(h * r)) _gpRenderer.setSize(w, h, false);
  // La voiture se place au milieu de l'espace laissé libre par les panneaux.
  const pn = document.querySelector('#garageModal .gr-panel'), bh = document.querySelector('#garageModal .gr-bottom').offsetHeight, up = w < h;
  _gpScene.getObjectByName('enseigne').visible = !up;    // elle passerait derrière le titre
  _gpCamera.aspect = w / h; _gpCamera.setViewOffset(w, h, up ? 0 : pn.offsetWidth / 2, up ? (h - pn.offsetTop) / 2 - 30 : bh / 2 - 14, w, h);
}
function _gpTick(now) {
  if (!_gpActive) return;
  const dt = Math.min(0.05, (now - _gpLast) / 1000 || 0), V = _gpView, k = 1 - Math.exp(-dt * 7); _gpLast = now;
  _gpResize();
  V.idle += dt; if (V.spin && V.idle > 3) V.to.rot += dt * 0.35;
  for (const p of ['rot', 'tilt', 'dist', 'y']) V[p] += (V.to[p] - V[p]) * k;
  _gpTable.rotation.y = V.rot;
  _gpPop = Math.min(1, _gpPop + dt * 2.6);
  _gpCar.position.y = 0.07 + Math.abs(Math.cos(_gpPop * Math.PI * 1.5)) * (1 - _gpPop) * 0.55;
  const fit = V.dist * Math.max(1, 1.25 / Math.max(0.4, (_gpCamera.aspect * (1 - 2 * _gpCamera.view.offsetX / _gpCamera.view.fullWidth))));
  _gpCamera.position.set(0, V.y + Math.sin(V.tilt) * fit, Math.cos(V.tilt) * fit); _gpCamera.lookAt(0, V.y, 0);
  _gpRenderer.render(_gpScene, _gpCamera);
  _gpThumbStep();
  requestAnimationFrame(_gpTick);
}
function startGaragePreview() {
  if (_gpActive) return;
  if (!_gpRenderer) _gpInit(); else _gpRefreshCar();
  _gpActive = true; _gpLast = performance.now(); _gpView.idle = 0;
  requestAnimationFrame(_gpTick);
}
function stopGaragePreview() {
  _gpActive = false;
  if (_gpThumb) { _gpThumb.r.dispose(); _gpThumb.r.forceContextLoss(); _gpThumb = null; }
}

// Vignettes : de vraies photos des voitures, une par image pour ne pas figer l'écran.
const _gpThumbs = {}, _gpSigs = {}, _gpQueue = [];
let _gpThumb = null;
function garageThumb(id, style, opts, rot) {
  const sig = JSON.stringify(opts);                   // habillage changé : l'ancienne image reste jusqu'à la nouvelle
  if (_gpSigs[id] !== sig) {
    _gpSigs[id] = sig; const q = _gpQueue.find(q => q.id === id);
    if (q) q.opts = opts; else _gpQueue.push({ id, style, opts, rot });
  }
  return `<img data-thumb="${id}" alt="" ${_gpThumbs[id] ? `src="${_gpThumbs[id]}"` : ''}>`;
}
function _gpThumbStep() {
  const q = _gpQueue.shift(); if (!q) return;
  if (!_gpThumb) {
    const r = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true }), sc = new THREE.Scene(), cam = new THREE.PerspectiveCamera(17, 1.6, 0.1, 40);
    r.setSize(288, 180); r.toneMapping = THREE.CustomToneMapping; r.toneMappingExposure = 1.1;
    const sun = new THREE.DirectionalLight(0xfff0d8, 3); sun.position.set(-3, 5, 5); const back = new THREE.DirectionalLight(0xffc89a, 1.6); back.position.set(3, 3, -5);
    sc.add(new THREE.HemisphereLight(0xf0f5ff, 0x9a8a70, 2.3), sun, back); _gpThumb = { r, sc, cam };
  }
  const { r, sc, cam } = _gpThumb, c = createCarMesh(CAR_STYLES[q.style], q.opts);
  c.scale.setScalar(1); c.rotation.y = q.rot; sc.add(c); cam.position.set(0, 2.3, 7.4); cam.lookAt(0, q.style === 'kart' ? 0.6 : 0.82, 0);
  r.render(sc, cam); _gpThumbs[q.id] = r.domElement.toDataURL('image/webp', 0.9);
  sc.remove(c); _gpDispose(c);
  document.querySelectorAll(`#garageModal [data-thumb="${q.id}"]`).forEach(e => { e.src = _gpThumbs[q.id]; });
}

// Fast ground probe — no raycasts. Uses the analytical height function for the
// terrain and a distance-to-spline check for the road. ~10× faster than
// raycasting against ~32 000 triangles every frame.
//
// `currentY` is the actor's current world Y. It's needed to disambiguate
// "on the bridge" (Y close to spline height) from "under the bridge"
// (Y close to terrain height) when a bridge segment runs over a hill.
const ROAD_SURFACE = SURFACES.find(s => s.name === 'route');

const HAUT_ROUTE = 0.125;     // dessus du bitume au-dessus de la ligne du tracé : les roues roulent dessus, pas dedans
function probeGround(x, z, currentY = null) {
  const ty = sampleTerrainHeight(x, z);
  if (splineSamples.length < 2 || !roadMesh) {
    return { y: ty, onRoad: false, surface: sampleTerrainSurface(x, z) };
  }
  const halfW = state.roadWidth * 0.5 + 1.0;      // les vibreurs font partie de la piste
  // Recherche du sample de route le plus proche EN XZ (suivi de pente correct).
  // La pondération par hauteur ne sert qu'à départager DEUX brins superposés
  // (croisement à deux niveaux) : on ne l'applique que parmi les samples dont la
  // distance XZ est quasi équivalente au meilleur — sinon elle déforme le suivi
  // de la pente (effet « ascenseur » sur les montées).
  let bd = Infinity, bj = 0;
  for (let i = 0; i < splineSamples.length; i++) {
    const s = splineSamples[i];
    const dx = s.x - x, dz = s.z - z;
    const dXZ = dx*dx + dz*dz;
    if (dXZ < bd) { bd = dXZ; bj = i; }
  }
  // Footprint check sur le sample XZ le plus proche (comme v99 — avant toute
  // correction). Si on recompute bd APRÈS un changement de bj, un sample alternatif
  // plus loin peut sortir du footprint et faire "voler" la voiture sur les pentes.
  const inRoadFootprint = bd < halfW * halfW;
  if (!inRoadFootprint) {
    return { y: ty, onRoad: false, surface: sampleTerrainSurface(x, z) };
  }

  // Correction pour les croisements à deux niveaux : parmi les samples presque
  // aussi proches en XZ, on garde celui dont le Y colle à la voiture.
  // Guard : le sample alternatif doit AUSSI être dans le footprint — sinon c'est
  // une portion éloignée de la route et le swap causerait des saccades sur les pentes.
  if (currentY != null) {
    const tol = halfW * halfW;                        // « presque aussi proche »
    let bestAlt = -1, bestAltScore = Infinity;
    for (let i = 0; i < splineSamples.length; i++) {
      const s = splineSamples[i];
      const dx = s.x - x, dz = s.z - z;
      const dXZ = dx*dx + dz*dz;
      if (dXZ > bd + tol) continue;                   // trop loin en XZ → ignore
      const dy = Math.abs(s.y + HAUT_ROUTE - currentY);
      if (dy < bestAltScore) { bestAltScore = dy; bestAlt = i; }
    }
    // N'écrase le choix XZ que si les deux brins sont à des hauteurs distinctes
    // ET que le sample alternatif est lui aussi dans le footprint (pas plus loin).
    if (bestAlt >= 0 && Math.abs(splineSamples[bestAlt].y - splineSamples[bj].y) > 1.5) {
      const altS = splineSamples[bestAlt];
      const altDx = altS.x - x, altDz = altS.z - z;
      if (altDx * altDx + altDz * altDz < halfW * halfW) {
        bj = bestAlt;
      }
    }
  }
  // Interpolate the road Y between bj and its neighbour on the side
  // of the projection — picks up smooth motion between samples instead
  // of snapping to the nearest one (which caused step jitter on hills).
  const sCur = splineSamples[bj];
  const N = splineSamples.length;
  const prev = bj > 0 ? bj - 1 : (state.roadClosed ? N - 1 : -1);
  const next = bj < N - 1 ? bj + 1 : (state.roadClosed ? 0 : -1);
  let bestT = 0, bestNb = -1;
  for (const nb of [prev, next]) {
    if (nb < 0) continue;
    const sNb = splineSamples[nb];
    const dx = sNb.x - sCur.x, dz = sNb.z - sCur.z;
    const len2 = dx*dx + dz*dz;
    if (len2 < 1e-6) continue;
    const t = ((x - sCur.x) * dx + (z - sCur.z) * dz) / len2;
    if (t > 0 && t < 1 && t > bestT) { bestT = t; bestNb = nb; }
  }
  let interpY = sCur.y;
  if (bestNb >= 0) {
    interpY = sCur.y * (1 - bestT) + splineSamples[bestNb].y * bestT;
  }
  const roadY = interpY + HAUT_ROUTE;
  // If we have current Y, choose whichever surface is closest in Y.
  // Below the bridge: pick terrain. Above: pick the road.
  if (currentY != null) {
    const distToRoad = Math.abs(currentY - roadY);
    const distToTerrain = Math.abs(currentY - ty);
    // Inside the road footprint we strongly prefer the road plane — even if
    // the terrain around it is higher (tunnel canal walls) or lower (under
    // a bridge). Only switch to terrain if we're clearly NOT on the road.
    if (distToRoad < 2.5) {
      return { y: roadY, onRoad: true, surface: ROAD_SURFACE };
    }
    return { y: ty, onRoad: false, surface: sampleTerrainSurface(x, z) };
  }
  // No reference Y: assume road if the road is roughly at terrain level
  // (i.e. not a bridge). For bridges, prefer terrain to be safe.
  if (roadY - ty < 1.0) {
    return { y: roadY, onRoad: true, surface: ROAD_SURFACE };
  }
  return { y: ty, onRoad: false, surface: sampleTerrainSurface(x, z) };
}

// ╔══════════════════════════════════════════════════════════════════════════╗
// ║ ZONE: SKIDMARKS (traces de pneus)                                        ║
// ║ Ring-buffer pré-alloué : les deux roues arrière du joueur déposent des   ║
// ║ quads sombres au sol quand handbrake (Espace) tenu OU dérive > seuil.    ║
// ║ Hooks :                                                                  ║
// ║   - emitSkidmarks() appelé après l'update physique de la voiture         ║
// ║   - clearSkidmarks() appelé à l'entrée et à la sortie du mode test       ║
// ║ Self-check : pendant un drift, deux traces parallèles écrites sur le sol ║
// ║              suivant la trajectoire réelle. Aucune trace en édition.     ║
// ╚══════════════════════════════════════════════════════════════════════════╝
const SKIDMARK_MAX_QUADS = 1200;     // total stockés (~600 par roue avant overwrite)
const SKIDMARK_WIDTH     = 0.18;     // largeur trace, m
const SKIDMARK_LIFT      = 0.03;     // décalage au-dessus du sol, m (évite z-fighting)
const SKIDMARK_MIN_STEP  = 0.15;     // pas minimal entre deux quads, m
const SKIDMARK_DRIFT_TH  = 0.18;     // angle de dérive déclencheur (~10°)

const skidGeo = new THREE.BufferGeometry();
const _skidPos = new Float32Array(SKIDMARK_MAX_QUADS * 4 * 3);
const _skidIdx = new Uint16Array(SKIDMARK_MAX_QUADS * 6);
// Indices figés : chaque quad i utilise les 4 vertices à i*4..i*4+3
for (let q = 0; q < SKIDMARK_MAX_QUADS; q++) {
  const base = q * 4;
  _skidIdx[q*6+0] = base + 0;
  _skidIdx[q*6+1] = base + 1;
  _skidIdx[q*6+2] = base + 2;
  _skidIdx[q*6+3] = base + 0;
  _skidIdx[q*6+4] = base + 2;
  _skidIdx[q*6+5] = base + 3;
}
skidGeo.setAttribute('position', new THREE.BufferAttribute(_skidPos, 3));
skidGeo.setIndex(new THREE.BufferAttribute(_skidIdx, 1));
skidGeo.setDrawRange(0, 0);

const skidMat = new THREE.MeshBasicMaterial({
  // Noir profond : maintenant que la route est plus claire (#42424a au lieu
  // de #1a1a1d), les traces noires ressortent à nouveau sur l'asphalte.
  color: 0x121215,
  transparent: true,
  opacity: 0.7,
  depthWrite: false,
  side: THREE.DoubleSide,
  polygonOffset: true,
  polygonOffsetFactor: -2,
  polygonOffsetUnits: -2,
});
const skidMesh = new THREE.Mesh(skidGeo, skidMat);
skidMesh.renderOrder = 1;
skidMesh.frustumCulled = false;     // ring-buffer = bounding box invalide
scene.add(skidMesh);

// État ring-buffer + dernière paire latérale par roue (pour relier les quads).
const skidState = {
  cursor: 0,
  count: 0,
  lastL: null,   // { ax,ay,az, bx,by,bz } | null
  lastR: null,
};

function clearSkidmarks() {
  skidState.cursor = 0;
  skidState.count = 0;
  skidState.lastL = null;
  skidState.lastR = null;
  skidGeo.setDrawRange(0, 0);
}

// Écrit un quad reliant la paire latérale précédente à la nouvelle.
function _writeSkidQuad(last, cA, cB) {
  const v = skidState.cursor * 12;
  _skidPos[v+0]  = last.ax; _skidPos[v+1]  = last.ay; _skidPos[v+2]  = last.az;
  _skidPos[v+3]  = last.bx; _skidPos[v+4]  = last.by; _skidPos[v+5]  = last.bz;
  _skidPos[v+6]  = cB.x;    _skidPos[v+7]  = cB.y;    _skidPos[v+8]  = cB.z;
  _skidPos[v+9]  = cA.x;    _skidPos[v+10] = cA.y;    _skidPos[v+11] = cA.z;
  skidState.cursor = (skidState.cursor + 1) % SKIDMARK_MAX_QUADS;
  if (skidState.count < SKIDMARK_MAX_QUADS) skidState.count++;
}

// Appelé chaque frame après l'update physique. Pose une trace si la voiture
// drift (handbrake OU |driftAngle| > seuil) à vitesse suffisante.
function emitSkidmarks() {
  if (!car.group.visible || car.airborne || Math.abs(car.velocity) < 1.5) {
    // Pas de "pont" entre une session de drift et la suivante : on oublie la
    // dernière paire pour qu'aucun quad ne relie deux traces séparées.
    skidState.lastL = null;
    skidState.lastR = null;
    return;
  }
  const handbrake = actionDown('handbrake');
  const sliding   = Math.abs(car.driftAngle) > SKIDMARK_DRIFT_TH;
  if (!handbrake && !sliding) {
    skidState.lastL = null;
    skidState.lastR = null;
    return;
  }

  // Roues arrière en local (cf. buildCar) : (-0.62, _, -0.85) et (0.62, _, -0.85)
  const cs = Math.cos(car.heading), sn = Math.sin(car.heading);
  const LX = -0.62 * CAR_SCALE, RX = 0.62 * CAR_SCALE, ZB = -0.85 * CAR_SCALE;
  // World = pos + localX * right + localZ * forward, avec forward=(sn,cs), right=(cs,-sn)
  const lwx = car.position.x + LX*cs + ZB*sn;
  const lwz = car.position.z - LX*sn + ZB*cs;
  const rwx = car.position.x + RX*cs + ZB*sn;
  const rwz = car.position.z - RX*sn + ZB*cs;
  const ly = probeGround(lwx, lwz, car.position.y).y + SKIDMARK_LIFT;
  const ry = probeGround(rwx, rwz, car.position.y).y + SKIDMARK_LIFT;

  // Latérale (perp au cap) pour la largeur
  const perpX = cs, perpZ = -sn;
  const hw = SKIDMARK_WIDTH * 0.5 * CAR_SCALE;

  const lA = { x: lwx - perpX*hw, y: ly, z: lwz - perpZ*hw };
  const lB = { x: lwx + perpX*hw, y: ly, z: lwz + perpZ*hw };
  const rA = { x: rwx - perpX*hw, y: ry, z: rwz - perpZ*hw };
  const rB = { x: rwx + perpX*hw, y: ry, z: rwz + perpZ*hw };

  // Fumée de drift — réutilise le pool de particules existant. On émet plus
  // densément à haute vitesse / handbrake tenu. Couleur gris-blanc cassé
  // (caoutchouc brûlé) qui s'élève en s'estompant. Fonctionne sur N'IMPORTE
  // quelle surface y compris route (alors qu'emitCarDust se restreint aux
  // surfaces molles).
  const speedFac = Math.min(1, Math.abs(car.velocity) / 12);
  const driftFac = Math.min(1, Math.abs(car.driftAngle) / 0.8);
  // Plus de fumée si handbrake actif, sinon proportionnel au drift visible
  const intensity = handbrake ? (0.6 + 0.4 * speedFac) : (driftFac * speedFac);
  if (intensity > 0.1) {
    const smokeCol = [0.97, 0.94, 0.90];
    // 1 ou 2 puffs par roue selon intensité. Test aléatoire pour adoucir.
    const puffsPerWheel = (intensity > 0.6 && Math.random() < intensity) ? 2 : 1;
    for (const [wx, wz, wy] of [[lwx, lwz, ly], [rwx, rwz, ry]]) {
      for (let n = 0; n < puffsPerWheel; n++) {
        // Vitesse : montée verticale + spread latéral + recul léger
        const fwdX = Math.sin(car.heading), fwdZ = Math.cos(car.heading);
        spawnDust(
          wx + (Math.random()-0.5) * 0.3,
          wy + 0.15,
          wz + (Math.random()-0.5) * 0.3,
          smokeCol,
          -fwdX * 0.6 + (Math.random()-0.5) * 1.6,
          1.4 + Math.random() * 0.8,
          -fwdZ * 0.6 + (Math.random()-0.5) * 1.6,
          0.8 + Math.random() * 0.4
        );
      }
    }
  }

  let wrote = false;

  if (skidState.lastL) {
    const dx = lwx - (skidState.lastL.ax + skidState.lastL.bx) * 0.5;
    const dz = lwz - (skidState.lastL.az + skidState.lastL.bz) * 0.5;
    if (dx*dx + dz*dz >= SKIDMARK_MIN_STEP*SKIDMARK_MIN_STEP) {
      _writeSkidQuad(skidState.lastL, lA, lB);
      skidState.lastL = { ax: lA.x, ay: lA.y, az: lA.z, bx: lB.x, by: lB.y, bz: lB.z };
      wrote = true;
    }
  } else {
    skidState.lastL = { ax: lA.x, ay: lA.y, az: lA.z, bx: lB.x, by: lB.y, bz: lB.z };
  }

  if (skidState.lastR) {
    const dx = rwx - (skidState.lastR.ax + skidState.lastR.bx) * 0.5;
    const dz = rwz - (skidState.lastR.az + skidState.lastR.bz) * 0.5;
    if (dx*dx + dz*dz >= SKIDMARK_MIN_STEP*SKIDMARK_MIN_STEP) {
      _writeSkidQuad(skidState.lastR, rA, rB);
      skidState.lastR = { ax: rA.x, ay: rA.y, az: rA.z, bx: rB.x, by: rB.y, bz: rB.z };
      wrote = true;
    }
  } else {
    skidState.lastR = { ax: rA.x, ay: rA.y, az: rA.z, bx: rB.x, by: rB.y, bz: rB.z };
  }

  if (wrote) {
    skidGeo.attributes.position.needsUpdate = true;
    skidGeo.setDrawRange(0, skidState.count * 6);
  }
}

// ────────── RACE STATE ──────────
const race = {
  active: false,             // true once at least one full lap began
  lap: 0,
  lapStartMs: 0,
  bestLapMs: null,
  lastLapMs: null,
  passed: new Set(),         // checkpoint indices passed this lap (excludes 0)
  lastNearestIdx: 0,
  finished: false,
  refMs: null,               // temps de reference du circuit (record AVANT cette course) → medailles
};

function resetRace() {
  race.active = false;
  race.lap = 0;
  race.bestLapMs = null;
  race.lastLapMs = null;
  race.passed.clear();
  race.lastNearestIdx = 0;
  race.finished = false;
  race.finishTimeMs = 0;
  race.hadNewRecord = false;
  race._showArrival = false;
  if (_archArrivalTimer) { clearTimeout(_archArrivalTimer); _archArrivalTimer = null; }
  // Arch panel returns to "DÉPART"
  if (typeof updateArchPanel === 'function') updateArchPanel();
}

function fmtTime(ms) {
  if (ms == null) return '--:--';
  const total = Math.max(0, Math.floor(ms));
  const m = Math.floor(total / 60000);
  const s = Math.floor((total % 60000) / 1000);
  const cs = Math.floor((total % 1000) / 10);
  return `${m}:${s.toString().padStart(2,'0')}.${cs.toString().padStart(2,'0')}`;
}

let _bannerTimer = null;
function flashBanner(text, color) {
  const el = $('raceBanner');
  el.textContent = text;
  if (color) {
    el.style.color = color;
    el.style.textShadow = `0 0 24px ${color}aa, 0 0 4px rgba(0,0,0,0.5)`;
  } else {
    el.style.color = '';
    el.style.textShadow = '';
  }
  el.style.display = 'block';
  el.style.animation = 'none';
  void el.offsetHeight;             // force reflow to restart animation
  el.style.animation = 'bannerPop 1.5s ease-out';
  if (_bannerTimer) clearTimeout(_bannerTimer);
  _bannerTimer = setTimeout(() => { el.style.display = 'none'; }, 1500);
}

// y (facultatif) : départage la route du dessus et celle du dessous à un croisement.
function nearestSplineIdx(x, z, y = null) {
  let best = 0, bd = Infinity;
  for (let i = 0; i < splineSamples.length; i++) {
    const s = splineSamples[i];
    const dx = s.x - x, dz = s.z - z;
    let d = dx*dx + dz*dz;
    if (y != null) { const dy = Math.max(0, Math.abs(s.y - y) - 2.5); d += dy * dy * 30; }
    if (d < bd) { bd = d; best = i; }
  }
  return best;
}

function updateRaceProgress() {
  if (splineSamples.length < 2 || checkpointIndices.length < 2) return;
  if (race.finished) return;

  const N = splineSamples.length;
  const cur = nearestSplineIdx(car.position.x, car.position.z, car.position.y);
  const requiredCount = checkpointIndices.length - 1;

  // 1) CHECKPOINTS — validés par PROXIMITÉ PHYSIQUE. Un checkpoint ne compte
  //    que si la voiture passe réellement près de lui : couper à travers le
  //    terrain ne le valide plus (anti-raccourci). On stocke la POSITION de
  //    checkpoint (cpPos 1..n-1), cohérent avec respawnAtLastCheckpoint().
  if (race.active) {
    const RAD = state.roadWidth * 0.5 + 2.5;
    const RAD2 = RAD * RAD;
    for (let k = 1; k < checkpointIndices.length; k++) {
      if (race.passed.has(k)) continue;
      const s = splineSamples[checkpointIndices[k]];
      const dx = car.position.x - s.x, dz = car.position.z - s.z;
      if (dx * dx + dz * dz < RAD2) race.passed.add(k);
    }
  }

  // 2) LIGNE D'ARRIVÉE — détectée par avancement le long du tracé (passage
  //    unique par tour, robuste). Le tour ne se valide que si TOUS les
  //    checkpoints ont été physiquement franchis.
  let delta = cur - race.lastNearestIdx;
  if (state.roadClosed) {
    if (delta < -N/2) delta += N;
    if (delta >  N/2) delta -= N;
  }
  // En sens inverse, l'avancement se fait vers l'index DÉCROISSANT → on généralise.
  const dir = state.raceReverse ? -1 : 1;
  const fwd = delta * dir;
  if (fwd > 0) {
    const finishIdx = checkpointIndices[0];
    let crossedFinish = false;
    for (let step = 1; step <= fwd; step++) {
      const idx = state.roadClosed
        ? (((race.lastNearestIdx + dir * step) % N) + N) % N
        : Math.max(0, Math.min(N - 1, race.lastNearestIdx + dir * step));
      if (idx === finishIdx) { crossedFinish = true; break; }
    }
    if (crossedFinish) {
      if (!race.active) {
        race.active = true;
        race.lap = 1;
        race.lapStartMs = performance.now();
        race.passed.clear();
        startGhostRecording();
        if (ghost.recording) startGhostPlayback();
        updateArchPanel();
      } else if (race.passed.size >= requiredCount) {
        // Valid lap
        const ms = performance.now() - race.lapStartMs;
        race.lastLapMs = ms;
        const isNewBest = race.bestLapMs == null || ms < race.bestLapMs;
        const newAuthor = maybeSetAuthorTime(ms);
        if (newAuthor) flashBanner('TEMPS AUTEUR ' + fmtTime(ms), '#3fb950');
        if (isNewBest) {
          race.bestLapMs = ms;
          finishGhostRecording(ms);
          // En sens inverse, on NE sauvegarde PAS le record (un temps reverse
          // n'est pas comparable au record forward du circuit).
          if (state.currentCircuitId && !state.raceReverse) {
            const newRecord = saveCircuitRecord(state.currentCircuitId, ms, ghost.recording);
            if (newRecord) {
              race.hadNewRecord = true;
              if (!newAuthor) flashBanner('NOUVEAU RECORD', '#ffd060');
            }
          }
        }
        race.lap++;
        if (multi.active) multiSend({ type: 'EVENT', evt: 'lap', id: multi.myId, lap: race.lap });
        race.passed.clear();
        race.lapStartMs = performance.now();
        startGhostRecording();
        if (ghost.recording) startGhostPlayback();
        if (race.lap > state.lapTarget) {
          race.finished = true;
          race.finishTimeMs = performance.now();
          if (multi.active) {
            multiFinished();
          } else {
            flashBanner('TERMINÉ ! ' + fmtTime(race.bestLapMs), '#f78166');
            setTimeout(showRaceResults, 600);
          }
          updateArchPanel();
        } else {
          updateArchPanel();
        }
      } else {
        // Ligne franchie mais checkpoints manqués → tour NON validé
        flashBanner('CHECKPOINTS MANQUÉS  ' + race.passed.size + '/' + requiredCount, '#d29922');
      }
    }
  }

  race.lastNearestIdx = cur;
  updateCheckpointHud();
}

function updateCheckpointHud() {
  const el = $('hudCheckpoints');
  if (!el) return;
  const total = Math.max(0, checkpointIndices.length - 1);
  const done = race.active ? Math.min(race.passed.size, total) : 0;
  el.textContent = done + '/' + total;
}

// Contact avec un mur : la voiture perd de la vitesse selon l'angle et racle ; son nez n'est que peu dévié,
// c'est au joueur de braquer pour repartir.
let _wallT = 0;
function slideAlongWall(tang) {
  const wall = Math.atan2(tang.x, tang.z);
  const move = car.heading - car.driftAngle + (car.velocity < 0 ? Math.PI : 0);
  let off = Math.atan2(Math.sin(wall - move), Math.cos(wall - move));
  if (Math.abs(off) > Math.PI / 2) off -= Math.sign(off) * Math.PI;
  const now = performance.now(), fresh = now - _wallT > 250, dt = Math.min(0.05, _dtAvg || 0.016);
  _wallT = now;
  // Le choc ne coûte de la vitesse qu'UNE fois ; ensuite on glisse le long du mur
  // avec un léger frottement (avant : freinage à chaque image → voiture collée).
  // Frotter le mur ne coûte ni la charge ni le boost ; seul un choc presque de face les fait perdre.
  const face = Math.abs(Math.sin(off));
  if (fresh && face > 0.8) { car.drift = car.driftCharge = car.boostTime = 0; }
  if (fresh) car.velocity *= 1 - Math.min(0.45, face * 0.6) * (car.boostTime > 0 ? 0.5 : 1);
  else if (Math.abs(car.velocity) > 3) car.velocity *= Math.exp(-dt * (0.7 + 4 * face * face));      // de face, le mur retient ; en frottant, à peine
  car.heading += off * (1 - Math.exp(-dt * 1.1));
  if (car.yawRate * off < 0) car.yawRate *= Math.exp(-dt * 14);   // braquer vers le mur ne replante pas la voiture
  else if (car.steer * off > 0) car.heading += Math.sign(off) * Math.min(Math.abs(off), Math.abs(car.steer) * 1.9 * dt);   // braquer pour repartir marche même presque à l'arrêt
  car.driftAngle *= Math.exp(-dt * 3);
}

function enforceBarriers() {
  if (!state.barriersEnabled || splineSamples.length < 2) return;
  const cur = nearestSplineIdx(car.position.x, car.position.z, car.position.y);
  // Bridges have their own railings — no spline barriers there.
  if (sampleSegmentType[cur] !== 'normal') return;
  const s = splineSamples[cur];
  const dx = car.position.x - s.x;
  const dz = car.position.z - s.z;
  const dist = Math.sqrt(dx*dx + dz*dz);
  const limit = barrierDist() - CAR_RADIUS;
  if (dist > limit) {
    const k = limit / dist;
    car.position.x = s.x + dx * k;
    car.position.z = s.z + dz * k;
    slideAlongWall(splineTangents[cur]);
  }
}

// When on a bridge segment, constrain the car to stay between the railings.
// The rails sit at ±railHalfW from the centerline (just outside the asphalt).
// We project the car's lateral offset and clamp it so it can't slip into the
// gap between road and rail (or off the side entirely).
function enforceBridgeRails() {
  if (splineSamples.length < 2 || sampleSegmentType.length === 0) return;
  const cur = nearestSplineIdx(car.position.x, car.position.z, car.position.y);
  if (sampleSegmentType[cur] !== 'bridge') return;
  const s = splineSamples[cur];
  const tang = splineTangents[cur];
  if (!tang) return;
  // Lateral axis: perp to tangent (in XZ plane)
  const perpX = tang.z, perpZ = -tang.x;
  const dx = car.position.x - s.x;
  const dz = car.position.z - s.z;
  const lateral = dx * perpX + dz * perpZ;
  // Rail position matches buildBridgeForRun: halfW + 0.02
  const halfW = state.roadWidth * 0.5;
  const railLateral = halfW + 0.02;
  // Stop the car so its BODY stays on the deck (not just its center).
  const limit = Math.max(0.1, halfW - CAR_RADIUS);
  const avant = (car._avX - s.x) * perpX + (car._avZ - s.z) * perpZ;
  if (Math.abs(avant) > railLateral + 0.3) return;        // elle était déjà à côté du pont : on ne la tire pas dessus
  if (Math.abs(lateral) > limit) {
    const sign = Math.sign(lateral);
    const newLateral = sign * limit;
    const delta = newLateral - lateral;
    car.position.x += perpX * delta;
    car.position.z += perpZ * delta;
    const _vb = Math.abs(car.velocity);
    slideAlongWall(tang);
    GameAudio.crash((_vb - Math.abs(car.velocity)) / (car.maxSpeed || 22));
  }
}

// Check car against every placed object (tree, rock, cone). Each gets a
// per-type collision radius. We push the car out and bleed off speed
// proportionally to the object's elasticity, so cones nudge softly while
// trees stop the car much harder.
// (CAR_RADIUS est déclaré plus haut, près de CAR_SCALE, et recalculé dans buildCar.)
// Obstacle rond (arbre, rocher, tribune) : un choc frontal arrête, un choc de côté
// fait contourner l'obstacle au lieu de rester planté dessus.
let _hitT = 0;
function bounceOff(nx, nz, loss) {
  const m = car.heading - car.driftAngle, sgn = car.velocity < 0 ? -1 : 1;
  const into = -(Math.sin(m) * nx + Math.cos(m) * nz) * sgn;       // 1 = de face
  if (into <= 0) return;
  const now = performance.now(), dt = Math.min(0.05, _dtAvg || 0.016);
  if (now - _hitT > 250) car.velocity *= 1 - Math.min(0.85, into * (0.35 + loss));
  _hitT = now;
  const side = Math.sin(m) * nz - Math.cos(m) * nx;                // de quel côté passer
  car.heading += (side >= 0 ? -1 : 1) * sgn * into * dt * 3.2;
}
function enforceObjectCollisions() {
  const cx = car.position.x, cz = car.position.z;
  for (let n = 0; n < objectInstances.length; n++) {
    const o = objectInstances[n];
    const def = OBJECT_DEFS[o.type];
    if (!def || o.hit || (def.noCollide && !def.soft)) continue;
    const dx = cx - o.x, dz = cz - o.z;
    const d2 = dx*dx + dz*dz;
    if (d2 > 60 && !def.terrace) continue;
    if ((def.light || def.soft) && car.position.y > o._y + 1.1) continue;      // passé par-dessus en vol
    if (def.soft) {
      const r = CAR_RADIUS + def.soft * o.scale, v = Math.abs(car.velocity);
      if (d2 < r * r && v > 3) shakeProp(o, Math.sin(car.heading), Math.cos(car.heading), 0.9, o.type === 'bush' ? 6 : 2);
      continue;
    }
    // Rayon d'influence PROPRE à l'objet → les gros (maison, pyramide) bloquent
    // aussi, pas seulement quand on est tout près de leur centre.
    const minDist = CAR_RADIUS + def.collisionRadius * o.scale;
    if (d2 >= minDist * minDist) continue;
    const d = Math.sqrt(d2) || 0.0001;
    if (isLight(def) && Math.abs(car.velocity) > 4) {
      const m = car.heading - car.driftAngle, v = car.velocity;
      knockProp(o, Math.sin(m) * v, Math.cos(m) * v, dx / d, dz / d);
      car.velocity *= 1 - def.light;
      GameAudio.sample('crash', { vol: 0.12 + def.light * 2 * Math.min(1, Math.abs(v) / 30), rate: 1.5 - def.light * 4 });
      _camState.shake = Math.max(_camState.shake || 0, def.light * 2);
      continue;
    }
    if (def.plant && Math.abs(car.velocity) > 6) shakeProp(o, -dx / d, -dz / d, 0.10, 14);
    const k = minDist / d;
    car.position.x = o.x + dx * k;
    car.position.z = o.z + dz * k;
    const _vb = Math.abs(car.velocity);
    bounceOff(dx / d, dz / d, 0.5 * def.collisionElasticity);
    GameAudio.crash((_vb - Math.abs(car.velocity)) / (car.maxSpeed || 22));
  }
  // Tribunes : murs infranchissables (cercles posés en monde).
  for (let n = 0; n < standColliders.length; n++) {
    const c = standColliders[n];
    const dx = car.position.x - c.x, dz = car.position.z - c.z;
    const d2 = dx*dx + dz*dz;
    const minD = CAR_RADIUS + c.r;
    if (d2 >= minD * minD) continue;
    const d = Math.sqrt(d2) || 0.0001;
    const k = minD / d;
    car.position.x = c.x + dx * k;
    car.position.z = c.z + dz * k;
    const _vb = Math.abs(car.velocity);
    bounceOff(dx / d, dz / d, 0.4);
    GameAudio.crash((_vb - Math.abs(car.velocity)) / (car.maxSpeed || 22));
  }
}

// Course en sens inverse : on roule la boucle à l'envers. Les checkpoints sont
// validés par proximité (sens-agnostique) ; seuls le cap de départ et le sens
// de franchissement de la ligne changent.
state.raceReverse = false;
function _closedStartPose(N) {
  if (state.raceReverse) {
    // Sens inverse : départ juste APRÈS la ligne, cap vers l'index décroissant.
    const startIdx = 3 % N;
    const p = splineSamples[startIdx], pm = splineSamples[(startIdx - 1 + N) % N];
    return { startIdx, x: p.x, z: p.z, heading: Math.atan2(pm.x - p.x, pm.z - p.z) };
  }
  // Sens normal : départ juste AVANT la ligne, cap vers l'index croissant.
  const startIdx = N - 3;
  const p = splineSamples[startIdx], p1 = splineSamples[(startIdx + 1) % N];
  return { startIdx, x: p.x, z: p.z, heading: Math.atan2(p1.x - p.x, p1.z - p.z) };
}

function respawnCar() {
  resetRace();
  if (state.roadClosed && splineSamples.length >= 8) {
    // 1er passage de ligne = tour 1 (pose adaptée au sens normal/inverse)
    const N = splineSamples.length;
    const sp = _closedStartPose(N);
    car.position.set(sp.x, 0, sp.z);
    car.heading = sp.heading;
    race.lastNearestIdx = sp.startIdx;
  } else if (roadPoints.length >= 2) {
    const p0 = roadPoints[0], p1 = roadPoints[1];
    car.position.set(p0.x, 0, p0.z);
    car.heading = Math.atan2(p1.x - p0.x, p1.z - p0.z);
    race.lastNearestIdx = 0;
  } else {
    car.position.set(0, 0, 0);
    car.heading = 0;
    race.lastNearestIdx = 0;
  }
  car.spawnPos.copy(car.position);
  car.spawnHeading = car.heading;
  car.velocity = 0;
  car.driftAngle = 0;
  car.driftCharge = 0; car.boostTime = 0; car._wasHandbrake = false;
  resetCarDynamics();
  car.pitch = 0;
  car.roll = 0;
  // If we have a road, snap to the road plane (which may be a bridge).
  // Otherwise use the terrain height.
  if (splineSamples.length >= 2) {
    let bd = Infinity, bj = 0;
    for (let i = 0; i < splineSamples.length; i++) {
      const s = splineSamples[i];
      const dx = s.x - car.position.x, dz = s.z - car.position.z;
      const d = dx*dx + dz*dz;
      if (d < bd) { bd = d; bj = i; }
    }
    car.position.y = splineSamples[bj].y + HAUT_ROUTE;
  } else {
    car.position.y = sampleTerrainHeight(car.position.x, car.position.z);
  }
  car.group.position.copy(car.position);
  car.group.rotation.set(0, car.heading, 0);

  // Snap camera behind car immediately so we don't see it from afar
  const fwd = new THREE.Vector3(Math.sin(car.heading), 0, Math.cos(car.heading));
  camera.position.set(
    car.position.x - fwd.x * 9,
    car.position.y + 4.5,
    car.position.z - fwd.z * 9
  );
  camera.lookAt(car.position.x, car.position.y + 1, car.position.z);
}

// Like respawnCar() but preserves race state (lap count, passed checkpoints,
// bestLap, lap start time). Used when respawning after falling in water — the
// driver shouldn't lose lap progress just because they got dunked.
function respawnAtStartKeepProgress() {
  if (state.roadClosed && splineSamples.length >= 8) {
    const N = splineSamples.length;
    const sp = _closedStartPose(N);
    car.position.set(sp.x, 0, sp.z);
    car.heading = sp.heading;
    race.lastNearestIdx = sp.startIdx;
  } else if (roadPoints.length >= 2) {
    const p0 = roadPoints[0], p1 = roadPoints[1];
    car.position.set(p0.x, 0, p0.z);
    car.heading = Math.atan2(p1.x - p0.x, p1.z - p0.z);
    race.lastNearestIdx = 0;
  } else {
    car.position.set(0, 0, 0);
    car.heading = 0;
    race.lastNearestIdx = 0;
  }
  car.spawnPos.copy(car.position);
  car.spawnHeading = car.heading;
  car.velocity = 0;
  car.driftAngle = 0;
  car.driftCharge = 0; car.boostTime = 0; car._wasHandbrake = false;
  resetCarDynamics();
  car.pitch = 0;
  car.roll = 0;
  if (splineSamples.length >= 2) {
    let bd = Infinity, bj = 0;
    for (let i = 0; i < splineSamples.length; i++) {
      const s = splineSamples[i];
      const dx = s.x - car.position.x, dz = s.z - car.position.z;
      const d = dx*dx + dz*dz;
      if (d < bd) { bd = d; bj = i; }
    }
    car.position.y = splineSamples[bj].y + HAUT_ROUTE;
  } else {
    car.position.y = sampleTerrainHeight(car.position.x, car.position.z);
  }
  car.group.position.copy(car.position);
  car.group.rotation.set(0, car.heading, 0);
  const fwd = new THREE.Vector3(Math.sin(car.heading), 0, Math.cos(car.heading));
  camera.position.set(
    car.position.x - fwd.x * 9,
    car.position.y + 4.5,
    car.position.z - fwd.z * 9
  );
  camera.lookAt(car.position.x, car.position.y + 1, car.position.z);
}

// Respawn the car at the last checkpoint validated this lap. Mirrors
// respawnCar's structure exactly — same height-snapping logic, same
// spawnPos/spawnHeading setup, same camera snap — only the start index
// differs and we keep race.passed (so lap progress is preserved).
function respawnAtLastCheckpoint() {
  let maxCpPos = -1;
  for (const cpPos of race.passed) if (cpPos > maxCpPos) maxCpPos = cpPos;
  if (maxCpPos < 1 || splineSamples.length < 2 || checkpointIndices.length < 2) {
    respawnCar();
    return;
  }

  const N = splineSamples.length;
  const startIdx = checkpointIndices[maxCpPos];
  // Ceinture de sécurité : un index hors bornes planterait la frame (et figerait
  // la page). En cas de doute, on retombe proprement sur le respawn au départ.
  if (startIdx == null || startIdx < 0 || startIdx >= N || !splineSamples[startIdx]) {
    respawnCar();
    return;
  }
  const p  = splineSamples[startIdx];
  // Cap vers l'index suivant (normal) ou précédent (sens inverse).
  const adj = state.raceReverse ? splineSamples[(startIdx - 1 + N) % N] : splineSamples[(startIdx + 1) % N];

  car.position.set(p.x, 0, p.z);
  car.heading = Math.atan2(adj.x - p.x, adj.z - p.z);
  race.lastNearestIdx = startIdx;

  car.spawnPos.copy(car.position);
  car.spawnHeading = car.heading;
  car.velocity = 0;
  car.driftAngle = 0;
  car.driftCharge = 0; car.boostTime = 0; car._wasHandbrake = false;
  resetCarDynamics();
  car.pitch = 0;
  car.roll = 0;

  // Snap to road plane height (same nearest-spline search as respawnCar)
  let bd = Infinity, bj = 0;
  for (let i = 0; i < splineSamples.length; i++) {
    const s = splineSamples[i];
    const dx = s.x - car.position.x, dz = s.z - car.position.z;
    const d = dx*dx + dz*dz;
    if (d < bd) { bd = d; bj = i; }
  }
  car.position.y = splineSamples[bj].y + HAUT_ROUTE;

  car.group.position.copy(car.position);
  car.group.rotation.set(0, car.heading, 0);

  const fwd = new THREE.Vector3(Math.sin(car.heading), 0, Math.cos(car.heading));
  camera.position.set(
    car.position.x - fwd.x * 9,
    car.position.y + 4.5,
    car.position.z - fwd.z * 9
  );
  camera.lookAt(car.position.x, car.position.y + 1, car.position.z);
}

// ╔════════════════════════════════════════════════════════════════
// ║ ZONE: AUDIO (moteur synthétisé + crissement de pneus + bips)             ║
// ║ 100% Web Audio, aucun asset. Le contexte démarre au 1er lancement de     ║
// ║ course (geste utilisateur → autoplay autorisé). Le son du moteur est une ║
// ║ pile d'oscillateurs filtrés dont la fréquence suit une pseudo-RPM        ║
// ║ (vitesse + simulation de rapports) ; le crissement est un bruit filtré   ║
// ║ piloté par |driftAngle| ; les bips viennent du décompte.                 ║
// ║ Réglages (volume + on/off) persistés dans K.storage.audio, pilotés par   ║
// ║ le bouton 🔊 du HUD course (#soundBtn → popover #soundPop).               ║
// ║ Hooks : startEngine()=enterTestMode/resume · stopEngine()=pause/exit ·   ║
// ║   updateEngine(dt)=chaque frame de conduite (tick) · beep()=décompte.    ║
// ║ Self-check : grondement grave qui monte + "change de rapport" avec la    ║
// ║   vitesse, crissement net en drift, 3 bips + 1 aigu au GO, 🔇 coupe tout. ║
// ╚════════════════════════════════════════════════════════════════
const GameAudio = (function () {
  // Moteur, vent et roulement : calculés en direct (moteur-son.js).
  // Pneus, choc, klaxon : enregistrements CC0 (BigSoundBank #2370 et #0260, Freesound #237375).
  const prefs = { on: true, vol: 0.5 };
  try {
    const raw = localStorage.getItem(K.storage.audio);
    if (raw) { const p = JSON.parse(raw);
      if (typeof p.on === 'boolean') prefs.on = p.on;
      if (typeof p.vol === 'number') prefs.vol = Math.max(0, Math.min(1, p.vol)); }
  } catch (_) {}
  const savePrefs = () => { try { localStorage.setItem(K.storage.audio, JSON.stringify(prefs)); } catch (_) {} };


  let ctx = null, master = null, comp = null, ready = false, engineOn = false, vehicle = 'car';
  const buffers = {};                          // name -> AudioBuffer | 'pending' | null
  // Mixage par sous-bus = le "dosage" facon Mario Kart / Trackmania : moteur present
  // mais pas ecrasant, pneus nets en drift, vent en lit discret, impacts punchy.
  const bus = {};                              // engine | tire | amb | fx
  const MIX = { engine: 0.55, tire: 0.5, amb: 0.5, fx: 0.7 };
  let engineSrc = null, engineGain = null, engineAsked = false, conduite = creerConduite(), moteurDe = '';
  let windF = null, rafale = 0, rafaleC = 0, rafaleT = 0, pluieGain = null, tempeteGain = null;
  let skidSrc = null, skidGain = null;
  let ambSrc = null, ambGain = null;
  let dirtGain = null, dirtT = 0;

  function decode(name) {
    if (!ctx || buffers[name]) return;
    const uri = SAMPLES[name]; if (!uri) return;
    buffers[name] = 'pending';
    try {
      const bin = atob(uri.split(',')[1]);
      const a = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
      ctx.decodeAudioData(a.buffer,
        (b) => { buffers[name] = b;
          if (engineOn && name === 'skid') startSkid();
        },
        () => { buffers[name] = null; });
    } catch (_) { buffers[name] = null; }
  }
  function decodeAll() { for (const k of ['skid', 'crash', 'horn']) decode(k); }
  function bufReady(b) { return b && b !== 'pending' && b !== null; }

  function ensure() {
    if (ready) return true;
    if (!prefs.on) return false;
    const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return false;
    try { ctx = new AC(); } catch (_) { return false; }
    master = ctx.createGain();
    master.gain.value = prefs.on ? prefs.vol : 0;
    // Limiteur de bus : evite le clipping quand moteur+skid+crash+klaxon se cumulent.
    comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -10; comp.knee.value = 24; comp.ratio.value = 6;
    comp.attack.value = 0.003; comp.release.value = 0.25;
    master.connect(comp).connect(ctx.destination);
    // Sous-bus de mixage : chaque famille de sons a son niveau de dosage propre.
    for (const k in MIX) { bus[k] = ctx.createGain(); bus[k].gain.value = MIX[k]; bus[k].connect(master); }
    ready = true;
    decodeAll();
    return true;
  }

  function startEngineSource() {
    if (engineAsked) return engineAsked;
    return engineAsked = creerMoteur(ctx).then(n => {
      engineSrc = n; engineGain = ctx.createGain(); engineGain.gain.value = 0.0001;
      n.connect(engineGain).connect(bus.engine);
    }).catch(e => console.warn('son moteur indisponible :', e.message));
  }
  function startSkid() {
    const b = buffers['skid']; if (!bufReady(b) || skidSrc) return;
    skidSrc = ctx.createBufferSource(); skidSrc.buffer = b; skidSrc.loop = true;
    skidGain = ctx.createGain(); skidGain.gain.value = 0.0001;
    // Boucle prise au milieu du son (pas de trou au raccord), aigus stridents coupés.
    skidSrc.loopStart = b.duration * 0.15; skidSrc.loopEnd = b.duration * 0.85;
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 2200; lp.Q.value = 0.5;
    skidSrc.connect(lp).connect(skidGain).connect(bus.tire); skidSrc.start(0, skidSrc.loopStart);
  }
  function startAmbient() {                    // vent de la vitesse + roulement dans l'herbe
    if (ambSrc) return;
    ambSrc = ctx.createBufferSource(); ambSrc.buffer = bruit(ctx); ambSrc.loop = true;
    const wind = windF = ctx.createBiquadFilter(); wind.type = 'bandpass'; wind.frequency.value = 520; wind.Q.value = 0.5;
    // Pluie et tempête : même bruit, autres filtres.
    const voie = (type, f, q) => { const b = ctx.createBiquadFilter(), g = ctx.createGain(); b.type = type; b.frequency.value = f; b.Q.value = q; g.gain.value = 0.0001; ambSrc.connect(b).connect(g).connect(bus.amb); return [b, g]; };
    pluieGain = voie('highpass', 2600, 0.3)[1]; tempeteGain = voie('bandpass', 330, 1.6)[1];
    const dirt = ctx.createBiquadFilter(); dirt.type = 'lowpass'; dirt.frequency.value = 260; dirt.Q.value = 0.8;
    ambGain = ctx.createGain(); ambGain.gain.value = 0.0001; dirtGain = ctx.createGain(); dirtGain.gain.value = 0.0001;
    ambSrc.connect(wind).connect(ambGain).connect(bus.amb); ambSrc.connect(dirt).connect(dirtGain).connect(bus.amb); ambSrc.start();
  }

  function startEngine() {
    if (!ensure()) return;
    if (ctx.state === 'suspended') ctx.resume();
    engineOn = true;
    if (engineSrc) { engineGain.gain.cancelScheduledValues(0); for (const k of ['rpm', 'load', 'coupe']) engineSrc.parameters.get(k).cancelScheduledValues(0); }      // un coup de gaz du garage peut finir
    startEngineSource(); startSkid(); startAmbient();   // sinon les callbacks de decode le feront
  }
  function stopEngine() {
    engineOn = false;
    if (!ready) return;
    const t = ctx.currentTime;
    if (engineGain) engineGain.gain.setTargetAtTime(0.0001, t, 0.1);
    if (skidGain)   skidGain.gain.setTargetAtTime(0.0001, t, 0.1);
    if (ambGain)  { ambGain.gain.setTargetAtTime(0.0001, t, 0.3); dirtGain.gain.setTargetAtTime(0.0001, t, 0.1); for (const g of [pluieGain, tempeteGain]) g.gain.setTargetAtTime(0.0001, t, 0.3); }
  }

  // Chaque frame de conduite : pilote pitch + volume du moteur et le crissement.
  function updateEngine(dt) {
    if (!prefs.on) return;
    if (!ready && !ensure()) return;
    if (!engineOn) { engineOn = true; if (ctx.state === 'suspended') ctx.resume(); startEngine(); }
    if (!engineSrc) startEngineSource();
    const v = Math.abs(car.velocity || 0), maxS = car.maxSpeed || 22;
    const sv = v / maxS, sf = Math.min(1.35, sv), moving = v > 0.4;            // peut dépasser 1 : le turbo s'entend
    const thr = actionDown('throttle') || touchAxis.drive > 0.05 || _pad.drive > 0.05 || autopilot.on;
    const volant = car.steer || 0, glisse = Math.min(1, Math.abs(car.driftAngle || 0) * 1.6), boost = car.padTime > 0 ? 1 : car.boostTime > 0 ? 0.7 : 0;
    const styleKey = (typeof state !== 'undefined' && state.testMode && state.terrainTheme === 'karting')
      ? 'kart' : (typeof carConfig !== 'undefined' && carConfig.style);
    const r = conduite(dt || 0.016, { sf, gaz: thr, frein: actionDown('brake') || touchAxis.drive < -0.05 || _pad.drive < -0.05, pente: car.airborne ? 0 : Math.sin(car.pitch || 0), volant, glisse, boost, air: !!car.airborne, calme: MOTEURS[styleKey]?.calme });
    const t = ctx.currentTime, W = METEO[state.meteo] || METEO.sec;
    // Moteur de la voiture choisie (kart sur les pistes de karting).
    const M = MOTEURS[styleKey] || MOTEURS.classique;
    if (engineSrc) {
      if (moteurDe !== styleKey) { moteurDe = styleKey; reglerMoteur(engineSrc, styleKey); }      // un moteur par voiture
      const P = engineSrc.parameters;
      P.get('rpm').setTargetAtTime(M.ralenti + (M.maxi - M.ralenti) * r.regime, t, 0.05);
      P.get('load').setTargetAtTime(r.load, t, 0.05);
      P.get('coupe').setValueAtTime(r.coupe, t);
      engineGain.gain.setTargetAtTime(0.30 * M.vol, t, 0.07);
    }
    if (ambSrc) {
      // Aucun souffle par beau temps (on dirait de la pluie). Sinon le vent vit : rafales, plus fort et plus aigu avec la vitesse, en virage et en l'air.
      if (t > rafaleT) { rafaleT = t + 0.25 + Math.random() * 0.8; rafaleC = Math.random(); }
      rafale += (rafaleC - rafale) * Math.min(1, (dt || 0.016) * 2.6);
      const vent = !W.vent ? 0 : sf * sf * (0.55 + 0.75 * rafale) * (1 + 0.35 * Math.abs(volant) + (car.airborne ? 0.6 : 0));
      ambGain.gain.setTargetAtTime(0.0001 + 0.20 * vent, t, 0.12); windF.frequency.setTargetAtTime(300 + 420 * sf + 260 * rafale, t, 0.15);
      pluieGain.gain.setTargetAtTime(W.son === 'pluie' ? (W.eclairs ? 0.24 : 0.16) + 0.07 * sf : 0.0001, t, 0.4); tempeteGain.gain.setTargetAtTime(0.0001 + (W.vent || 0) * (0.25 + 0.75 * rafale), t, 0.3);
      if (t - dirtT > 0.1) {
        dirtT = t;
        const dirt = moving && !car.airborne && !probeGround(car.position.x, car.position.z, car.position.y).onRoad;
        dirtGain.gain.setTargetAtTime(dirt ? 0.35 + 0.5 * sf : 0.0001, t, 0.06);
      }
    }
    if (skidSrc) {
      const dm = Math.max(0, (Math.abs(car.driftAngle || 0) - 0.18) / 1.0);
      const hb = actionDown('handbrake');
      const sT = v > 5 && !car.airborne ? Math.min(1, dm * 1.3 + (hb ? 0.25 : 0)) : 0;
      skidGain.gain.setTargetAtTime(sT * 0.5, t, sT > 0 ? 0.07 : 0.12);
    }
  }

  // ── one-shots ────────────────────────────────────────────────────────────
  function play(name, vol, rate) {
    if (!prefs.on || !ensure()) return;
    const b = buffers[name];
    if (!b) { decode(name); return; }
    if (!bufReady(b)) return;
    const s = ctx.createBufferSource(); s.buffer = b; s.playbackRate.value = rate || 1;
    const g = ctx.createGain(); g.gain.value = (vol != null ? vol : 1);
    s.connect(g).connect(bus.fx || master); s.start();
  }
  let _lc = 0;
  function crash(force) {
    if (!prefs.on) return;
    force = Math.max(0, Math.min(1, force || 0));
    if (force < 0.08) return;
    const now = performance.now(); if (now - _lc < 160) return; _lc = now;
    play('crash', 0.4 + 0.6 * force, (0.92 + 0.16 * force) * (0.94 + Math.random() * 0.12));
  }
  let _lh = 0;
  function horn() { const now = performance.now(); if (now - _lh < 200) return; _lh = now; play('horn', 0.85, 1); }
  // Tonnerre : claquement étouffé puis roulement, quelques instants après l'éclair.
  function tonnerre(delai) {
    if (!prefs.on || !ready || !engineOn || !ambSrc) return;
    const t = ctx.currentTime + delai, n = ctx.createBufferSource(), f = ctx.createBiquadFilter(), g = ctx.createGain(); n.buffer = ambSrc.buffer; n.loop = true; n.playbackRate.value = 0.5;
    f.type = 'lowpass'; f.frequency.setValueAtTime(900 - delai * 250, t); f.frequency.exponentialRampToValueAtTime(90, t + 3.5);
    g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(1.5, t + 0.05); for (let i = 1; i < 9; i++) g.gain.linearRampToValueAtTime((0.35 + Math.random() * 0.9) * (1 - i / 9.5), t + i * 0.42); g.gain.linearRampToValueAtTime(0.0001, t + 4.2);
    n.connect(f).connect(g).connect(bus.fx); n.start(t); n.stop(t + 4.3);
  }
  // Réception d'un saut : « pouf » sourd de suspension (rien à voir avec un choc).
  function reception(force) {
    if (!prefs.on || !ensure() || !ambSrc) return;
    const t = ctx.currentTime, v = 0.10 + 0.22 * force, o = ctx.createOscillator(), g = ctx.createGain(), n = ctx.createBufferSource(), f = ctx.createBiquadFilter(), h = ctx.createGain();
    o.frequency.setValueAtTime(82, t); o.frequency.exponentialRampToValueAtTime(40, t + 0.16);
    g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(v, t + 0.015); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.24);
    n.buffer = ambSrc.buffer; f.type = 'lowpass'; f.frequency.value = 260; h.gain.setValueAtTime(0.0001, t); h.gain.linearRampToValueAtTime(v * 0.9, t + 0.02); h.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);
    o.connect(g).connect(bus.fx); n.connect(f).connect(h).connect(bus.fx); o.start(t); o.stop(t + 0.26); n.start(t, Math.random() * 2); n.stop(t + 0.2);
  }
  // Souffle montant en passant sur une plaque turbo.
  // Menus : une seule note, très douce, quand la souris passe sur quelque chose qui se clique. Rien au clic.
  let _lsv = 0, bruits = true;
  try { bruits = localStorage.getItem('terrain-editor:bruitsMenus') !== '0'; } catch (_) {}
  const majBruits = () => { const b = $('startBruitsBtn'); b.setAttribute('aria-pressed', bruits); b.title = 'Bruits des menus : ' + (bruits ? 'activés' : 'coupés'); };
  majBruits();
  $('startBruitsBtn').addEventListener('click', () => {
    bruits = !bruits; majBruits();
    try { localStorage.setItem('terrain-editor:bruitsMenus', bruits ? '1' : '0'); } catch (_) {}
  });
  function survol() {
    const t = performance.now(), u = navigator.userActivation;
    if (!bruits || !prefs.on || t - _lsv < 50 || (u && !u.hasBeenActive) || !ensure()) return;      // le navigateur interdit tout son avant le premier clic
    _lsv = t;
    if (ctx.state !== 'running') { ctx.resume(); return; }
    const d = ctx.currentTime, o = ctx.createOscillator(), g = ctx.createGain(); o.frequency.value = 784;
    g.gain.setValueAtTime(0, d); g.gain.linearRampToValueAtTime(0.06, d + 0.01); g.gain.exponentialRampToValueAtTime(0.0002, d + 0.08);
    o.connect(g).connect(bus.fx); o.start(d); o.stop(d + 0.09);
  }
  // Garage : la voiture choisie donne un petit coup de gaz, avec son vrai moteur.
  let essais = 0;
  function coupDeGaz(cle) {
    if (!bruits || !prefs.on || !ensure()) return;
    if (ctx.state !== 'running') ctx.resume();
    const no = ++essais;
    startEngineSource().then(() => {
      if (no !== essais || engineOn || !engineSrc) return;
      const M = MOTEURS[cle] || MOTEURS.classique, t = ctx.currentTime + 0.02, P = engineSrc.parameters, rpm = P.get('rpm'), load = P.get('load'), g = engineGain.gain;
      reglerMoteur(engineSrc, cle); moteurDe = cle;
      for (const x of [rpm, load, g, P.get('coupe')]) x.cancelScheduledValues(0);
      P.get('coupe').setValueAtTime(0, t);
      rpm.setValueAtTime(M.ralenti, t); rpm.setTargetAtTime(M.ralenti + (M.maxi - M.ralenti) * 0.7, t + 0.08, 0.14); rpm.setTargetAtTime(M.ralenti, t + 0.55, 0.22);
      load.setValueAtTime(0.3, t); load.setTargetAtTime(1, t + 0.08, 0.05); load.setTargetAtTime(0.1, t + 0.55, 0.08);
      g.setTargetAtTime(0.24 * M.vol, t, 0.04); g.setTargetAtTime(0.0001, t + 0.95, 0.16);
    });
  }
  const enCourse = () => state.testMode && !_paused && $('raceEndModal').style.display === 'none';
  // Tout ce qui se clique ou se règle, même un circuit encore fermé.
  const bouton = x => x.closest?.('button, a[href], select, summary, input, label:has(input), [role="button"], [data-camp]') || (x instanceof Element && getComputedStyle(x).cursor === 'pointer' ? x : null);
  let sx = -1, sy = -1;
  document.addEventListener('pointermove', e => { sx = e.clientX; sy = e.clientY; }, { capture: true, passive: true });
  document.addEventListener('pointerover', e => {
    const bouge = e.clientX !== sx || e.clientY !== sy; sx = e.clientX; sy = e.clientY;
    if (e.pointerType !== 'mouse' || e.buttons || enCourse() || !bouge) return;      // souris immobile : c'est la page qui s'est redessinée dessous
    const el = bouton(e.target);
    if (el && !el.contains(e.relatedTarget)) survol();
  });
  function boost(force = 1) {
    if (!prefs.on || !ensure() || !ambSrc) return;
    const t = ctx.currentTime, n = ctx.createBufferSource(), f = ctx.createBiquadFilter(), g = ctx.createGain();
    n.buffer = ambSrc.buffer; f.type = 'bandpass'; f.Q.value = 1.4;
    f.frequency.setValueAtTime(300, t); f.frequency.exponentialRampToValueAtTime(1900, t + 0.35); f.frequency.exponentialRampToValueAtTime(500, t + 0.9);
    g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(0.7 * force, t + 0.12); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.9);
    n.connect(f).connect(g).connect(bus.fx); n.start(t); n.stop(t + 1);
  }
  function sample(name, opts) { opts = opts || {}; play(name, opts.vol, opts.rate); }

  function setVehicle(kind) {
    const k = (kind === 'truck' ? 'truck' : 'car');
    if (k === vehicle) return;
    vehicle = k;
  }

  function applyVol() { if (!ready) return; master.gain.setTargetAtTime(prefs.on ? prefs.vol : 0, ctx.currentTime, 0.03); }

  // Décompte : bip court conserve (timing precis du 3-2-1, GO = klaxon reel).
  function blip(freq, dur, vol) {
    if (!ensure()) return; const t = ctx.currentTime;
    const o = ctx.createOscillator(); o.type = 'sine'; o.frequency.value = freq;
    const g = ctx.createGain(); o.connect(g).connect(bus.fx || master);
    g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(vol, t + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur); o.start(t); o.stop(t + dur + 0.02);
  }
  // Decompte facon depart de course : 3 bips courts graves (587 Hz) puis un "tuuu" long aigu au GO.
  function beep(kind) { if (!prefs.on) return; if (kind === 'go') blip(880, 0.75, 0.5); else blip(587, 0.16, 0.4); }

  function setOn(on) {
    prefs.on = !!on; savePrefs();
    if (prefs.on) { if (ensure() && state.testMode && !window._paused) startEngine(); }
    else { stopEngine(); }
    applyVol(); syncUI();
  }
  function setVol(x) { prefs.vol = Math.max(0, Math.min(1, x)); savePrefs(); if (prefs.on) ensure(); applyVol(); syncUI(); }

  function syncUI() {
    const b = document.getElementById('soundBtn'); if (b) b.textContent = prefs.on ? '🔊' : '🔇';
    for (const id of ['sndOn', 'optSndOn']) document.getElementById(id)?.classList.toggle(id === 'sndOn' ? 'on' : 'active', prefs.on);
    for (const id of ['sndOff', 'optSndOff']) document.getElementById(id)?.classList.toggle(id === 'sndOff' ? 'on' : 'active', !prefs.on);
    for (const id of ['soundVol', 'optSoundVol']) { const v = document.getElementById(id); if (v && document.activeElement !== v) v.value = Math.round(prefs.vol * 100); }
  }
  function wireUI() {
    const b = document.getElementById('soundBtn');
    const pop = document.getElementById('soundPop');
    if (b && pop) {
      b.addEventListener('click', (e) => { e.stopPropagation(); pop.style.display = pop.style.display === 'block' ? 'none' : 'block'; });
      document.addEventListener('click', (e) => { if (pop.style.display === 'block' && !pop.contains(e.target) && e.target !== b) pop.style.display = 'none'; });
    }
    for (const id of ['sndOn', 'optSndOn']) document.getElementById(id)?.addEventListener('click', () => setOn(true));
    for (const id of ['sndOff', 'optSndOff']) document.getElementById(id)?.addEventListener('click', () => setOn(false));
    for (const id of ['soundVol', 'optSoundVol']) document.getElementById(id)?.addEventListener('input', e => setVol(parseInt(e.target.value, 10) / 100));
    syncUI();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wireUI); else wireUI();

  return { startEngine, stopEngine, updateEngine, beep, setOn, setVol, crash, horn, sample, boost, reception, tonnerre, setVehicle, coupDeGaz };
})();

// Manette : stick gauche ou croix = direction, gâchettes = gaz/frein, A ou R1 = dérapage.
const _pad = { drive: 0, steer: 0, handbrake: false };
function readGamepad() {
  _pad.drive = _pad.steer = 0; _pad.handbrake = false;
  const list = navigator.getGamepads ? navigator.getGamepads() : [];
  for (const g of list) {
    if (!g || !g.connected) continue;
    const b = i => (g.buttons[i] ? g.buttons[i].value : 0);
    const x = g.axes[0] || 0;
    _pad.steer = -(Math.abs(x) > 0.12 ? Math.sign(x) * (Math.abs(x) - 0.12) / 0.88 : 0) + b(14) - b(15);
    _pad.drive = b(7) - b(6);
    _pad.handbrake = b(0) > 0.5 || b(5) > 0.5;
    break;
  }
  return _pad;
}

// Tenue de route selon la météo. En ligne, chacun a la sienne à l'écran : tout le monde roule sur le sec.
function route() { return (!multi.active && METEO[state.meteo]?.route) || ROUTE_SECHE; }

function updateCar(dt) {
  // Freeze car during pre-race countdown or after finish
  if (state.countdownActive || race.finished) {
    car.velocity = 0;
    car.group.position.copy(car.position);
    car.group.rotation.set(0, car.heading, 0);
    $('hudSpeed').textContent = '0';
    return;
  }

  // Input — ZQSD (clavier AZERTY) ou flèches
  let throttle = 0, steer = 0;
  if (actionDown('throttle')) throttle += 1;
  if (actionDown('brake'))    throttle -= 1;
  if (actionDown('left'))     steer += 1;
  if (actionDown('right'))    steer -= 1;
  // Joysticks tactiles analogiques (se cumulent au clavier puis clampés)
  throttle += touchAxis.drive;
  steer    += touchAxis.steer;
  { const gp = readGamepad(); throttle += gp.drive; steer += gp.steer; }
  if (autopilot.on) { const ap = autopilotInput(); throttle = ap.drive; steer = ap.steer; }
  throttle = Math.max(-1, Math.min(1, throttle));
  steer    = Math.max(-1, Math.min(1, steer));

  // ── CONDUITE ARCADE ──────────────────────────────────────────────────────
  // Tout passe par des valeurs lissées (braquage, rotation, glisse, hauteur) :
  // la voiture a de l'inertie mais répond tout de suite.
  let ground = probeGround(car.position.x, car.position.z, car.position.y);
  const grip = ground.surface.friction;
  const air = car.airborne;

  // Braquage : monte vite, revient encore plus vite au centre.
  const steerSpeed = ((steer === 0 || steer * car.steer < 0) ? 11 : car.volant) * (1 - car.volantVite * Math.min(1, Math.abs(car.velocity) / car.maxSpeed));
  car.steer += Math.max(-steerSpeed * dt, Math.min(steerSpeed * dt, steer - car.steer));

  const boosting = car.boostTime > 0 || car.padTime > 0;
  if (car.boostTime > 0) car.boostTime -= dt;
  if (car.padTime > 0)   car.padTime   -= dt;
  // Hors piste : on perd de la vitesse de pointe, sans être planté net.
  const R = route(), vMax = car.maxSpeed * R.vmax * (0.25 + 0.75 * grip) * (car.padTime > 0 ? 1.38 : boosting ? 1.2 : 1);

  const speed = Math.abs(car.velocity);
  if (!air) {
    if (throttle > 0 || (boosting && throttle === 0 && car.velocity > 0)) {
      // Poussée forte au départ, qui s'éteint en approchant la vitesse max.
      const push = car.accel * R.gaz * (0.5 + 0.5 * grip) * (boosting ? 2.1 : Math.max(0, throttle));
      const room = car.velocity <= 0 ? 1.6 : 1 - Math.pow(Math.min(1, car.velocity / vMax), 2);
      car.velocity += push * room * dt;
    } else if (throttle < 0) {
      if (car.velocity > 0.5) car.velocity -= car.brake * R.frein * -throttle * (0.4 + 0.6 * grip) * dt;
      else car.velocity = Math.max(-11, car.velocity - car.reverseAccel * -throttle * dt);
    } else {
      car.velocity *= Math.exp(-0.45 * dt);
      if (Math.abs(car.velocity) < 0.15) car.velocity = 0;
    }
    // Au-dessus de la vitesse max (fin de boost, entrée dans l'herbe) : retour progressif.
    if (car.velocity > vMax) car.velocity += (vMax - car.velocity) * (1 - Math.exp(-dt * 1.8));
    // La pente compte un peu : on prend de l'élan en descente.
    car.velocity -= Math.sin(car.pitch) * 7 * dt;
  }

  // Poids de la voiture : passe à l'avant quand on freine, à l'arrière quand on accélère, avec un petit retard.
  const appui = air ? 0 : throttle < 0 && car.velocity > 0.5 ? -throttle : -0.45 * Math.max(0, throttle) * (1 - Math.min(1, speed / vMax) ** 2);
  car.appui += (appui - car.appui) * (1 - Math.exp(-dt * 7));

  const dir = car.velocity >= 0 ? 1 : -1;
  const handbrake = (actionDown('handbrake') || _pad.handbrake || autopilot.hb) && speed > 5 && !air;

  // ── Mini-turbo : charge en drift (plus vite si on braque dedans), boost au relâchement ──
  if (car.drift && speed > 12) car.driftCharge = Math.min(2.0, car.driftCharge + dt * (0.85 + 0.25 * Math.max(0, car.steer * car.drift)));
  else if (car.drift || handbrake) car.driftCharge = Math.max(0, car.driftCharge - 3.5 * dt);      // tenu trop longtemps : plus d'élan, le boost s'en va
  if (car._wasHandbrake && !handbrake && !air) {
    const t = TURBOS[niveauTurbo(car.driftCharge) - 1];
    if (t) {
      car.boostTime = t.duree;
      car.velocity = Math.max(car.velocity, Math.min(vMax * 1.2, car.velocity + t.coup));
      GameAudio.boost(0.45 + t.duree * 0.4);
    }
    car.driftCharge = 0;
  }
  if (speed < 4) car.driftCharge = 0;   // charge perdue si on ralentit trop
  car._wasHandbrake = handbrake;

  // ── Drift ── La TRAJECTOIRE (course) et l'orientation de la caisse sont séparées :
  // en drift l'arrière part ET la voiture tourne plus serré qu'en adhérence.
  // Braquer dedans resserre, contre-braquer élargit, relâcher redresse.
  let course = car.heading - car.driftAngle;
  if (!air) {
    if (!handbrake) car.driftTemps = car.driftContre = 0;
    if (!handbrake || speed < 7) car.drift = 0;
    else if (!car.drift) { if (Math.abs(car.steer) > 0.2 && speed > 9 && dir > 0) car.drift = Math.sign(car.steer); }
    if (car.drift) {
      car.driftTemps += dt; car.boostTime = 0;
      // Contre-braquer un instant élargit ; insister fait passer la voiture de l'autre côté.
      car.driftContre = car.steer * car.drift < -0.5 ? car.driftContre + dt : 0;
      if (car.driftContre > 0.22) { car.drift = -car.drift; car.driftContre = 0; car.driftTemps = Math.min(car.driftTemps, 1); }      // la charge continue : on peut enchaîner gauche-droite
    }
  }
  const into = car.steer * car.drift;                  // −1 contre-braque … 1 braque dedans
  const latGrip = car.latGrip * R.cote * (0.45 + 0.55 * grip) * (car.drift ? 1 : 1 - 0.35 * car.masse * car.appui * car.appui);   // un pneu qui freine tourne moins bien
  const yawMax = Math.min(speed / car.minRadius, 2.6, latGrip / Math.max(1, speed));
  const trop = Math.max(0, Math.min(1, (Math.abs(car.steer) * Math.min(speed / car.minRadius, 2.6) * speed / latGrip - 1) / 2));   // 0 = ça tient, 1 = bien trop vite pour ce virage
  const yawTarget = air ? car.steer * 0.25
    : car.drift ? car.drift * Math.min(2.4, latGrip * car.driftMax / speed, speed * (into > 0 ? 0.046 + 0.022 * into : 0.046 + 0.030 * into))
    : car.steer * yawMax * dir;
  car.yawRate += (yawTarget - car.yawRate) * (1 - Math.exp(-dt * (air ? 4 : car.inertie * R.mou)));
  if (R.rafale && speed > 6) {                         // vent de côté : pousse la voiture et tire le volant
    const w = performance.now() / 1000, k = Math.max(0, Math.sin(w * 0.9) * Math.sin(w * 0.37 + 1) + 0.25 * Math.sin(w * 2.3)) * R.rafale * (Math.sin(w * 0.13) > 0 ? 1 : -1);
    car.position.x += Math.cos(car.heading) * k * dt; car.position.z -= Math.sin(car.heading) * k * dt; car.yawRate += k * 0.16 * dt;
  }
  course += car.yawRate * dt;

  const slipTarget = air ? car.driftAngle + car.steer * 0.9 * dt
    : car.drift ? car.drift * (0.42 + 0.22 * into) * Math.min(1, speed / 14)
    : car.steer * (car.derive * Math.min(1, speed / 30) + car.masse * (0.16 * Math.max(0, car.appui) * Math.min(1, speed / 20) + 0.15 * Math.max(0, -car.appui) * Math.max(0, 1 - Math.abs(speed - 14) / 10)) + R.glisse * trop * (throttle < 0 ? 1.25 : 0.6 + 0.4 * Math.max(0, throttle))) * (2 - grip);   // sol glissant : l'arrière part si on arrive trop vite
  if (air) car.driftAngle = Math.max(-0.5, Math.min(0.5, slipTarget));
  else {
    const d = (slipTarget - car.driftAngle) * (1 - Math.exp(-dt * (car.drift ? 7.5 : car.deriveVit * (0.4 + 0.6 * R.mou))));
    if (!car.drift) course -= d * 0.3;                 // en raccrochant, les roues tirent vers l'avant de la caisse
    car.driftAngle += d;
  }
  car.heading = course + car.driftAngle;
  if (car.drift) car.velocity -= dir * (car.freineDrift * Math.abs(car.driftAngle) + Math.min(26, 22 * Math.max(0, car.driftTemps - 2.2))) * dt;   // tenu longtemps, ça freine de plus en plus
  else if (handbrake) car.velocity -= dir * 16 * R.frein * dt;   // tout droit : le frein à main freine
  else if (!air) car.velocity -= dir * car.freineVirage * Math.min(1, Math.abs(car.yawRate) * speed / latGrip) ** 2 * dt;   // les pneus qui tournent freinent

  // ── Direction visuelle des roues avant ──
  // steer = +1 (Q/←) ⇒ rotation Y positive ⇒ roues qui tournent à gauche.
  // Lerp exponentiel : ressenti souple plutôt qu'un snap dur sur l'input.
  if (car.steerPivots && car.steerPivots.length) {
    const targetWS = (car.steer - car.driftAngle * 1.7) * 0.45;   // contre-braque en glisse
    const ks = 1 - Math.exp(-dt * 14);
    car._displaySteer += (targetWS - car._displaySteer) * ks;
    for (const p of car.steerPivots) p.rotation.y = car._displaySteer;
  }

  // Rotation des roues selon la distance parcourue (on voit qu'on avance/recule).
  if (car.wheels && car.wheels.length) {
    car._wheelSpin += (car.velocity * dt) / (car.wheelRadius || 0.37);
    for (const w of car.wheels) w.rotation.x = car._wheelSpin;
  }

  // Direction de déplacement réelle = cap − angle de dérive
  const moveDir = car.heading - car.driftAngle;
  const movX = Math.sin(moveDir), movZ = Math.cos(moveDir);
  // Direction du cap (pour pitch/roll terrain)
  const fwdX = Math.sin(car.heading), fwdZ = Math.cos(car.heading);

  car._avX = car.position.x; car._avZ = car.position.z;      // de quel côté des murs elle était
  car.position.x += (movX * car.velocity + car.pousX) * dt;
  car.position.z += (movZ * car.velocity + car.pousZ) * dt;
  { const k = Math.exp(-dt * 4.5); car.pousX *= k; car.pousZ *= k; }      // poussée reçue d'une autre voiture

  // Clamp to terrain bounds
  const lim = TERRAIN_SIZE / 2 - 1;
  car.position.x = Math.max(-lim, Math.min(lim, car.position.x));
  car.position.z = Math.max(-lim, Math.min(lim, car.position.z));

  // Position constraints FIRST — rails/barriers/obstacles clamp X,Z onto the
  // deck before we read the ground height. Otherwise the car briefly drops to
  // the terrain under a bridge (falls off) before being pushed back next frame.
  enforceBarriers();
  enforceBridgeRails();
  enforceCornerWalls();
  enforceObjectCollisions();

  // Ground follow + pitch/roll, computed on the CORRECTED position so a car
  // held on the bridge reads the deck height, not the water below.
  const refY = car.position.y;
  ground = probeGround(car.position.x, car.position.z, refY);
  const ahead  = probeGround(car.position.x + fwdX * 1.2, car.position.z + fwdZ * 1.2, refY);
  const behind = probeGround(car.position.x - fwdX * 1.2, car.position.z - fwdZ * 1.2, refY);
  const left   = probeGround(car.position.x - fwdZ * 0.8, car.position.z + fwdX * 0.8, refY);
  const right  = probeGround(car.position.x + fwdZ * 0.8, car.position.z - fwdX * 0.8, refY);

  // Sonde tombée à côté de la piste (bord de pont) : on ignore ce vide, sinon la
  // pente devient absurde et la voiture est catapultée.
  if (ground.onRoad) for (const q of [ahead, behind, left, right]) if (!q.onRoad) q.y = ground.y;
  // ── Hauteur : collée au sol en douceur, ou en vol au-dessus d'une bosse ──
  const slope = Math.atan2(ahead.y - behind.y, 2.4);
  {
    const free = car.position.y + car.vy * dt - 0.5 * POIDS_SAUT * dt * dt;
    const gap = free - ground.y;
    // Sur une bosse, la voiture garde son élan vers le haut : si le sol se dérobe
    // plus vite que la gravité ne la ramène, elle décolle.
    const climb = Math.max(-14, Math.min(6, (ground.y - behind.y) / 1.2 * car.velocity));
    const next  = (ahead.y - ground.y) / 1.2 * car.velocity;
    const lift  = Math.max(climb, car.vy - POIDS_SAUT * dt);
    const pose  = (car.poseT = Math.max(0, (car.poseT || 0) - dt)) > 0;      // vient d'atterrir : reste collée, sauf vrai vide
    const hop   = !car.airborne && !pose && speed > 13 && lift > 2.4 && lift - next > 1.6;
    if (hop) { car.airborne = true; car.airTime = 0; car.vy = lift; car.position.y += car.vy * dt; }
    else if (car.airborne ? gap > 0 : gap > (pose ? 0.9 : ground.onRoad ? 0.25 : 0.4) && speed > 9)   // descendre du bitume dans l'herbe n'est pas un saut
      {
      car.airborne = true;
      car.airTime += dt;
      car.position.y = free;
      car.vy -= POIDS_SAUT * dt;
    } else {
      if (car.airborne) {
        // Réception : petit nuage + secousse caméra selon la chute.
        const hit = Math.min(1, Math.max(0, -car.vy - 4) / 14);
        car.poseT = 0.35;
        if (car.airTime > 0.25) {
          _camState.shake = Math.max(_camState.shake || 0, hit);
          car._squashV = -1.2 - hit * 2.6;             // la suspension s'écrase
          GameAudio.reception(hit);
          emitLandingDust(hit);
        }
        car.airborne = false;
        car.airTime = 0;
      }
      // Petites marches (bord de route, maillage du terrain) absorbées par la suspension.
      if (!car.airborne && speed > 3 && Math.abs(ground.y - behind.y) < 0.8) car.position.y += (ground.y - behind.y) / 1.2 * car.velocity * dt;      // suit la pente, sinon elle flotte en descente
      const dy = ground.y - car.position.y;
      car.position.y = Math.abs(dy) > 1.2 ? ground.y : car.position.y + dy * (1 - Math.exp(-dt * 28));
      car.vy = lift;
    }
  }
  const targetPitch = car.airborne ? Math.max(-0.5, Math.min(0.4, Math.atan2(car.vy, Math.max(8, speed)) * 0.7)) : slope;
  const targetRoll  = car.airborne ? 0 : Math.atan2(right.y - left.y, 1.6);
  const lerp = 1 - Math.exp(-dt * (car.airborne ? 3 : 11));
  car.pitch += (targetPitch - car.pitch) * lerp;
  car.roll  += (targetRoll  - car.roll)  * lerp;
  // La caisse penche dans les virages (visuel seulement).
  const lean = car.airborne ? 0 : car.yawRate * Math.min(1, speed / 25) * car.roulis;
  car._visRoll = (car._visRoll || 0) + (lean - (car._visRoll || 0)) * (1 - Math.exp(-dt * 7));

  // Apply to mesh (after every position/height correction this frame)
  car.group.position.copy(car.position);
  car.group.rotation.set(0, car.heading, 0);
  // Compose pitch + roll on top using a quaternion add
  const tilt = new THREE.Quaternion().setFromEuler(new THREE.Euler(-car.pitch + car.appui * car.tangage, car.heading, car.roll + (car._visRoll || 0), 'YXZ'));
  car.group.quaternion.copy(tilt);
  // Ressort de suspension : étirée en l'air, écrasée à la réception.
  car._squashV += (((car.airborne ? 0.05 : 0) - car._squash) * 260 - car._squashV * 27) * dt;
  car._squash = Math.max(-0.2, Math.min(0.1, car._squash + car._squashV * dt));
  car.group.scale.y = activeCarScale * (1 + car._squash);

  // Traces de pneus — après collisions, sur la position finale de la frame
  emitSkidmarks();

  checkPads(car, car.position);

  // Race / lap progress
  updateRaceProgress();

  // ── EAU : ralentissement quand on est sur du terrain submergé,
  //          splash à l'entrée, respawn au dernier checkpoint si la voiture
  //          reste vraiment sous la surface trop longtemps.
  if (state.water.enabled) {
    const waterY = state.water.level;
    const depth = waterY - ground.y;     // profondeur de l'eau sous la voiture
    const inWater = depth > 0;

    if (inWater) {
      // Drag aquatique : ressenti plus fort, la voiture est notablement
      // ralentie quand elle barbote (~-35%/s, vs throttle qui compense).
      car.velocity *= Math.pow(0.65, dt);
      // Splash à l'entrée AIR → EAU
      if (!car._wasInWater) {
        emitSplash(car.position.x, waterY, car.position.z, car.velocity);
      }
    }
    car._wasInWater = inWater;

    // Submergée = base de la voiture sous le niveau de l'eau (50 cm).
    // Seuil strict : il faut vraiment être noyé avant de respawn.
    const submerged = car.position.y < waterY - 0.5;
    if (submerged) {
      car._underwaterTimer = (car._underwaterTimer || 0) + dt;
      if (car._underwaterTimer > 0.5) {
        car._underwaterTimer = 0;
        // Repart au dernier checkpoint franchi (garde la progression du tour).
        // Repli automatique sur le départ si aucun checkpoint validé.
        respawnAtLastCheckpoint();
        return;
      }
    } else {
      car._underwaterTimer = 0;
    }
  } else {
    car._wasInWater = false;
    car._underwaterTimer = 0;
  }

  // Dust particles when moving over soft surfaces
  if (!car.airborne) emitCarDust(car.position, car.heading, car.velocity, ground.surface);

  // Ghost recording during active lap
  if (race.active && !race.finished) pushGhostSample();

  // HUD
  $('hudSpeed').textContent = Math.round(Math.abs(car.velocity) * 3.6);
  $('hudSurface').textContent = ground.surface.name;
  $('hudGrip').textContent = Math.round(grip * 100) + '%';
  if (splineSamples.length >= 2 && checkpointIndices.length >= 2) {
    if (race.finished) {
      $('hudLap').textContent = '✓';
      $('hudLapTarget').textContent = ' fini';
    } else if (race.active) {
      $('hudLap').textContent = race.lap;
      $('hudLapTarget').textContent = '/' + state.lapTarget;
    } else {
      $('hudLap').textContent = '0';
      $('hudLapTarget').textContent = '/' + state.lapTarget;
    }
    $('hudLapTime').textContent = race.active && !race.finished
      ? fmtTime(performance.now() - race.lapStartMs)
      : '--:--';
    $('hudBestLap').textContent = fmtTime(race.bestLapMs);
  } else {
    $('hudLap').textContent = '—';
    $('hudLapTarget').textContent = '';
    $('hudLapTime').textContent = '--:--';
    $('hudBestLap').textContent = '--:--';
  }
}

// Persistent state for the chase camera so we can low-pass noisy inputs
const _camState = {
  smoothCarY: null,
  smoothPitch: 0,
  smoothRoll: 0,
  mode: 'chase',   // 'chase' | 'high' | 'cockpit'
};

// View presets — back distance, up offset, look-ahead, and how much of the
// car's pitch/roll the camera adopts (0 = perfectly horizontal, 1 = full follow).
const CAMERA_VIEWS = {
  chase:   { label: 'Suivi',     back:  5.3, up: 2.25, lookAhead: 6,   pitchFollow: 0.75, rollFollow: 0 },
  high:    { label: 'Vue haute', back: 13,   up: 9.5, lookAhead: 7, pitchFollow: 0.50, rollFollow: 0 },
  cockpit: { label: 'Cockpit',   back: -0.6 * CAR_SCALE, up: 1.2 * CAR_SCALE, lookAhead: 15,  pitchFollow: 1.00, rollFollow: 1.00 },
  // Estrade (rostre RC) : caméra FIXE sur la tribune (gérée à part dans
  // updateChaseCamera). Les champs ci-dessous ne servent que de repli si aucune
  // estrade n'a été construite (≈ vue haute).
  estrade: { label: 'Estrade',   back: 13,   up: 9.5, lookAhead: 3.0, pitchFollow: 0.50, rollFollow: 0 },
};

function setCameraView(mode) {
  if (!CAMERA_VIEWS[mode]) return;
  _camState.mode = mode;
  // Reflect in the HUD button if it's around
  const btn = $('cameraViewBtn');
  if (btn) btn.textContent = '🎥 ' + CAMERA_VIEWS[mode].label;
  const tl = document.getElementById('touchCamLabel');
  if (tl) tl.textContent = CAMERA_VIEWS[mode].label;
}

function cycleCameraView() {
  const order = ['chase', 'high', 'cockpit'];
  const idx = order.indexOf(_camState.mode);
  setCameraView(order[(idx + 1) % order.length]);
}

const CAM_CLEAR = { tree: 1.0, oak: 1.1, birch: 0.7, palm: 0.6 };   // largeur du feuillage à hauteur de caméra
function updateChaseCamera(dt, target) {
  const c = target || car;
  // Vue « Estrade » (rostre RC) : caméra FIXE posée sur la tribune qui suit la
  // voiture du regard — on pilote de loin, comme à la manette. Pas de boom.
  if (_camState.mode === 'estrade' && estradeCamAnchor) {
    if (c.group) c.group.visible = true;
    camera.position.copy(estradeCamAnchor);
    camera.lookAt(c.position.x, c.position.y + 0.3, c.position.z);
    return;
  }
  // Camera is attached BEHIND the car in the car's local frame, like a stiff
  // boom arm. It follows position and heading; the amount of pitch it adopts
  // depends on the active view (so in chase mode it stays slightly flatter,
  // keeping the road ahead visible on descents).
  const view = CAMERA_VIEWS[_camState.mode] || CAMERA_VIEWS.chase;
  // En cockpit la caméra est à l'intérieur de la carrosserie : on masque la
  // voiture pour ne pas se retrouver l'écran rempli de mesh (« on voit plus rien »).
  if (c.group) c.group.visible = (_camState.mode !== 'cockpit');
  // La caméra est placée À PARTIR de la voiture à chaque image (jamais « en
  // retard » en position : c'était la cause des saccades). Seuls l'angle, le
  // recul et la hauteur sont lissés.
  const v = Math.abs(c.velocity || 0);
  const cockpit = _camState.mode === 'cockpit';
  const boost = (c.boostTime > 0 || c.padTime > 0) ? 1 : 0;
  const sp = Math.min(1.25, v / 38);
  const ease = (rate) => 1 - Math.exp(-dt * rate);

  _camState.smoothPitch += ((c.pitch || 0) - _camState.smoothPitch) * ease(6);
  _camState.smoothRoll  += ((c.roll  || 0) - _camState.smoothRoll)  * ease(8);
  const camPitch = _camState.smoothPitch * view.pitchFollow;
  // La vue penche légèrement dans les virages.
  _camState.lean = (_camState.lean || 0) + ((cockpit ? 0 : (c.yawRate || 0) * sp * 0.035) - (_camState.lean || 0)) * ease(4);
  const camRoll  = _camState.smoothRoll  * (view.rollFollow ?? 0) + _camState.lean;

  // Angle : suit la direction de déplacement (en glisse, on voit la voiture de biais).
  const aim = c.heading - (c.driftAngle || 0) * 0.55;
  if (_camState.yaw == null || cockpit) _camState.yaw = cockpit ? c.heading : aim;
  let dYaw = aim - _camState.yaw;
  dYaw = Math.atan2(Math.sin(dYaw), Math.cos(dYaw));
  if (!cockpit) _camState.yaw += dYaw * ease(7.5);

  if (_camState.smoothY == null || cockpit) _camState.smoothY = c.position.y;
  _camState.smoothY += (c.position.y - _camState.smoothY) * ease(c.airborne ? 5 : 14);

  const backGoal = view.back + (cockpit ? 0 : sp * 0.9 + boost * 0.8);
  if (!_camState.back) _camState.back = backGoal;
  _camState.back += (backGoal - _camState.back) * ease(3.5);

  // Champ de vision : s'ouvre avec la vitesse, encore plus sous boost.
  const fovGoal = (cockpit ? 66 : 58) + sp * 15 + boost * 7;
  if (!_camState.fov) _camState.fov = fovGoal;
  _camState.fov += (fovGoal - _camState.fov) * ease(4);
  if (Math.abs(camera.fov - _camState.fov) > 0.01) { camera.fov = _camState.fov; camera.updateProjectionMatrix(); }

  const fwdX = Math.sin(_camState.yaw), fwdZ = Math.cos(_camState.yaw);
  const cosP = Math.cos(camPitch), sinP = Math.sin(camPitch);
  const back = _camState.back, up = view.up;
  camera.position.set(
    c.position.x - fwdX * (back * cosP + up * sinP),
    _camState.smoothY - back * sinP + up * cosP,
    c.position.z - fwdZ * (back * cosP + up * sinP)
  );
  // Un arbre ou un rocher sur la caméra : elle se décale au lieu d'entrer dedans.
  if (!cockpit) {
    let px = 0, pz = 0;
    for (const o of objectInstances) {
      const def = OBJECT_DEFS[o.type]; if (!def) continue;
      const r = (CAM_CLEAR[o.type] ?? def.collisionRadius) * o.scale + 0.5;
      const dx = camera.position.x - o.x, dz = camera.position.z - o.z, d = Math.hypot(dx, dz);
      if (d < r) { px += dx / (d || 1) * (r - d); pz += dz / (d || 1) * (r - d); }
    }
    const k = ease(9);
    _camState.pushX = (_camState.pushX || 0) + (px - (_camState.pushX || 0)) * k;
    _camState.pushZ = (_camState.pushZ || 0) + (pz - (_camState.pushZ || 0)) * k;
    camera.position.x += _camState.pushX; camera.position.z += _camState.pushZ;
  }
  // Ne jamais passer sous le sol (bosses, talus).
  if (!cockpit) {
    const floor = sampleTerrainHeight(camera.position.x, camera.position.z) + 0.8;
    if (camera.position.y < floor) camera.position.y = floor;
  }
  if (_camState.shake > 0.01) {
    camera.position.y -= Math.abs(Math.sin(performance.now() * 0.045)) * _camState.shake * 0.35;
    _camState.shake *= Math.exp(-dt * 7);
  }

  const look = view.lookAhead * cosP;
  camera.lookAt(
    c.position.x + fwdX * look,
    _camState.smoothY + 0.7 + sinP * view.lookAhead,
    c.position.z + fwdZ * look
  );
  if (Math.abs(camRoll) > 0.001) {
    camera.quaternion.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), -camRoll));
  }
}

// Reset camera smoothing state when we (re)spawn so the smoothed Y doesn't
// have to chase from miles away.
function resetCameraSmoothing() {
  _camState.yaw = null;
  _camState.smoothY = null;
  _camState.back = 0;
  _camState.fov = 0;
  _camState.smoothPitch = 0;
  _camState.smoothRoll = 0;
}

// ────────── AI OPPONENTS ──────────
// AI cars follow the spline arc-length, scaled by surface grip. Simple,
// reliable, can't get stuck.

const AI_COLORS = [0x3fb950, 0x58a6ff, 0xd29922, 0xa371f7];
const AI_NAMES  = ['Vert', 'Bleu', 'Or', 'Violet'];
// Chaque IA prend une silhouette différente pour qu'on les distingue d'un coup d'œil.
// Uniquement des silhouettes NON verrouillées → les IA respectent leur couleur assignée
// (un véhicule à livrée fixe ignorerait la couleur → incohérent avec le classement).
const AI_STYLES = ['classique'];   // comme sur l'affiche : la même citadine, en couleurs

function buildOpponent(color, idx = 0, forceStyleKey = null, number = null, look = null) {
  const styleKey = forceStyleKey || ((state.terrainTheme === 'karting') ? 'kart' : AI_STYLES[idx % AI_STYLES.length]);
  const style = CAR_STYLES[styleKey] || CAR_STYLES.classique;
  const g = createCarMesh(style, { ...look, paint: color, number });
  g.visible = false;
  scene.add(g);
  return g;
}

const aiState = {
  cars: [],        // [{group, arc, lateral, speed, talent, color, name, lap, lapStartMs, bestLapMs, finished}]
  cumLen: null,    // cumulative arc-length per spline sample
  totalLen: 0,
};

function buildAIPath() {
  if (splineSamples.length < 2) { aiState.cumLen = null; aiState.totalLen = 0; return; }
  const cum = [0];
  for (let i = 1; i < splineSamples.length; i++) {
    const dx = splineSamples[i].x - splineSamples[i-1].x;
    const dz = splineSamples[i].z - splineSamples[i-1].z;
    cum.push(cum[i-1] + Math.sqrt(dx*dx + dz*dz));
  }
  if (state.roadClosed) {
    const last = splineSamples[splineSamples.length-1], first = splineSamples[0];
    cum.push(cum[cum.length-1] + Math.sqrt((last.x-first.x)**2 + (last.z-first.z)**2));
  }
  aiState.cumLen = cum;
  aiState.totalLen = cum[cum.length-1];
}

// Position + heading along the path at arc length s
function samplePath(s) {
  const cum = aiState.cumLen;
  const total = aiState.totalLen;
  if (!cum) return null;
  // Sens inverse : on parcourt la boucle à l'envers (arc négatif) → les IA roulent
  // dans le même sens que le joueur. Le cap est retourné de π en fin de fonction.
  const rev = state.raceReverse && state.roadClosed;
  if (rev) s = -s;
  let arc;
  if (state.roadClosed) {
    arc = ((s % total) + total) % total;
  } else {
    arc = Math.max(0, Math.min(total - 0.001, s));
  }
  // Binary search
  let lo = 0, hi = cum.length - 1;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (cum[mid] <= arc) lo = mid; else hi = mid;
  }
  const t = (arc - cum[lo]) / (cum[hi] - cum[lo] || 1);
  const N = splineSamples.length;
  const a = splineSamples[lo];
  const b = splineSamples[hi % N];
  let heading = Math.atan2(b.x - a.x, b.z - a.z);
  if (rev) heading += Math.PI;   // cap retourné : l'IA roule vers l'index décroissant
  return {
    x: a.x + (b.x - a.x) * t,
    z: a.z + (b.z - a.z) * t,
    y: a.y + (b.y - a.y) * t,
    heading,
  };
}

function initAIRace(count) {
  // Hide all existing AI cars (we keep them in scene for re-use)
  for (const ai of aiState.cars) ai.group.visible = false;
  // Allocate or reuse car groups
  while (aiState.cars.length < count) {
    const i = aiState.cars.length;
    aiState.cars.push({
      group: buildOpponent(AI_COLORS[i % AI_COLORS.length], i),
      arc: 0, lateral: 0, speed: 0,
      color: AI_COLORS[i % AI_COLORS.length],
      name: AI_NAMES[i % AI_NAMES.length],
      lap: 0, lapStartMs: 0, bestLapMs: null, finished: false,
    });
  }
  // Trim if asked for fewer
  for (let i = count; i < aiState.cars.length; i++) {
    aiState.cars[i].group.visible = false;
  }
  aiState.activeCount = count;
  buildAIPath();
}

function resetAIRace() {
  resetProps();
  const count = aiState.activeCount || 0;
  const diff = aiPace();
  // Marge latérale max pour rester sur l'asphalte (demi-route − demi-voiture).
  const maxLat = Math.max(0.3, state.roadWidth * 0.5 - 0.85 * activeCarScale - 0.15);
  for (let i = 0; i < count; i++) {
    const ai = aiState.cars[i];
    // Staggered start behind the finish line, alternating sides — bornée à la route.
    // Le joueur part au milieu : deux voitures à côté de lui, les autres une rangée derrière.
    ai.arc = -3 - Math.floor(i / 2) * 4.5;
    ai.lateral = Math.max(-maxLat, Math.min(maxLat, (i % 2 === 0 ? -1 : 1) * (i < 2 ? 2.3 : 1.2)));
    ai.speed = 0; ai.padTime = 0;
    // Caractère du pilote : réflexe au départ, assurance en virage, façon de doubler, erreurs.
    ai.reflexe = 0.05 + Math.random() * 0.35;
    ai.fougue = Math.random();
    ai.phase = Math.random() * 6.28;
    ai.faute = 10 + Math.random() * 25; ai.enFaute = 0;
    ai.glisse = 0; ai.tGlisse = 0; ai.pause = 0; ai.elan = 0;
    ai.latV = 0; ai.cote = null; ai.tCote = 0; ai.secoue = 0; ai._slip = 0; ai._lean = 0;
    // Le dernier de la liste est le meilleur ; les autres un peu moins rapides, pour ne pas rouler en file.
    ai.talent = 1 - (state.aiDifficulty === 'facile' ? 0.03 : 0.018) * (count - 1 - i) + (Math.random() - 0.5) * 0.012;
    ai.lap = 0;
    ai.lapStartMs = 0;
    ai.bestLapMs = null;
    ai.finished = false;
    ai.finishTimeMs = 0;
    // État d'animation (roues, braquage, courbure).
    ai._wheelSpin = 0;
    ai._displaySteer = 0;
    ai._fly = false; ai._vy = 0; ai._pitch = 0;
    ai._yaw = null;
    ai._prevYaw = null;
    ai._px = null;
    ai._pz = null;
    ai.group.visible = true;
    updateAIVisual(ai, 0);
  }
}

function updateAIVisual(ai, dt) {
  const p = samplePath(ai.arc);
  if (!p) return;
  const perpX = Math.cos(p.heading);
  const perpZ = -Math.sin(p.heading);
  const x = p.x + perpX * ai.lateral;
  const z = p.z + perpZ * ai.lateral;
  // Hauteur = celle de la ROUTE (la spline porte déjà la hauteur du tablier des
  // ponts), pas le terrain en dessous. Les IA suivent ainsi le pont au lieu de
  // le traverser.
  let roadY = p.y + HAUT_ROUTE;
  const aheadP  = samplePath(ai.arc + 1.2);
  const behindP = samplePath(ai.arc - 1.2);
  let pitch = (aheadP && behindP) ? Math.atan2(aheadP.y - behindP.y, 2.4) : 0;
  if (dt && aheadP && behindP) {
    if (ai._fly) {
      ai._vy -= CAR_GRAVITY * (1 + 4 * Math.max(0, ai._cy - roadY - 0.3)) * dt; ai._cy += ai._vy * dt;
      if (ai._cy <= roadY) { ai._fly = false; ai._vy = 0; } else { roadY = ai._cy; pitch = Math.atan2(ai._vy, Math.max(10, ai.speed)) * 0.6; }
    } else {
      const climb = (p.y - behindP.y) / 1.2 * ai.speed, next = (aheadP.y - p.y) / 1.2 * ai.speed;
      const lift = Math.max(climb, (ai._vy || 0) - CAR_GRAVITY * dt);
      ai._vy = lift;
      if (ai.speed > 13 && lift > 1.2 && lift - next > 1.0) { ai._fly = true; ai._vy = Math.min(4, lift); ai._cy = roadY; }
    }
    ai._pitch = (ai._pitch || 0) + (pitch - (ai._pitch || 0)) * (1 - Math.exp(-dt * 9)); pitch = ai._pitch;
  }

  // Cap RÉEL = direction de déplacement (mouvement de la route + correction de
  // trajectoire). La voiture pointe là où elle va vraiment → aucun effet « crabe ».
  let yaw = (ai._yaw == null) ? p.heading : ai._yaw;
  if (dt) {
    const dxw = x - (ai._px == null ? x : ai._px);
    const dzw = z - (ai._pz == null ? z : ai._pz);
    if ((dxw * dxw + dzw * dzw) > 0.0004) {       // > ~2 cm : assez pour un cap fiable
      let d = Math.atan2(dxw, dzw) - yaw;
      while (d >  Math.PI) d -= 2 * Math.PI;
      while (d < -Math.PI) d += 2 * Math.PI;
      yaw += d * (1 - Math.exp(-dt * 12));         // suivi souple du cap
    }
  }
  ai._yaw = yaw;
  ai._px = x; ai._pz = z;

  ai.group.position.set(x, roadY, z);
  // En virage appuyé l'arrière part un peu et la caisse penche ; elle plonge au freinage ; elle se dandine après un choc.
  let vire = yaw - (ai._prevYaw == null ? yaw : ai._prevYaw); vire = Math.atan2(Math.sin(vire), Math.cos(vire)) / Math.max(dt, 0.004);
  if (dt) {
    const charge = Math.max(-1, Math.min(1, vire * ai.speed / (car.latGrip * route().cote)));
    ai._slip = (ai._slip || 0) + ((ai.glisse ? ai.glisse * 0.45 : charge * Math.abs(charge) * 0.16) - (ai._slip || 0)) * (1 - Math.exp(-dt * 6));
    if (Math.abs(ai._slip) > 0.25 && Math.random() < 0.6) for (const c of [-0.45, 0.45]) spawnDust(x + Math.cos(yaw) * c - Math.sin(yaw) * 0.7, roadY + 0.12, z - Math.sin(yaw) * c - Math.cos(yaw) * 0.7, [0.97, 0.94, 0.9], (Math.random() - 0.5) * 1.5, 1.4, (Math.random() - 0.5) * 1.5, 0.75);
    ai._lean = (ai._lean || 0) + (Math.max(-2, Math.min(2, vire)) * Math.min(1, ai.speed / 25) * car.roulis - (ai._lean || 0)) * (1 - Math.exp(-dt * 7));
    ai.secoue = (ai.secoue || 0) * Math.exp(-dt * 3.5);
  }
  const dandine = Math.sin(performance.now() * 0.02) * (ai.secoue || 0), plonge = -Math.max(-1, Math.min(0.45, (ai._acc || 0) / 30)) * car.tangage;
  const tilt = new THREE.Quaternion().setFromEuler(new THREE.Euler(-pitch + plonge, yaw + (ai._slip || 0) + dandine, (ai._lean || 0) + dandine * 0.35, 'YXZ'));
  ai.group.quaternion.copy(tilt);

  // ── Animation des roues (comme la voiture du joueur) ──
  const ud = ai.group.userData;
  if (dt && ud) {
    // Spin proportionnel à la vitesse
    const radius = (ud.wheelRadius || 0.37) * (ai.group.scale.x || 1);
    ai._wheelSpin = (ai._wheelSpin || 0) + (ai.speed * dt) / (radius || 0.37);
    if (ud.wheels) for (const w of ud.wheels) w.rotation.x = ai._wheelSpin;
    // Braquage = variation RÉELLE de cap (les roues tournent quand la voiture tourne).
    let yr = yaw - (ai._prevYaw == null ? yaw : ai._prevYaw);
    while (yr >  Math.PI) yr -= 2 * Math.PI;
    while (yr < -Math.PI) yr += 2 * Math.PI;
    const yawRate = yr / Math.max(dt, 0.001);
    const steerTarget = Math.max(-0.4, Math.min(0.4, yawRate * 0.45));
    ai._displaySteer = (ai._displaySteer || 0) + (steerTarget - (ai._displaySteer || 0)) * (1 - Math.exp(-dt * 9));
    if (ud.steerPivots) for (const pv of ud.steerPivots) pv.rotation.y = ai._displaySteer;
  }
  ai._prevYaw = yaw;
}

// Ligne de course et vitesses, calculées une fois par circuit, sens et météo.
function ligneCourse() {
  const R = route(), T = aiState.totalLen, cle = [T, splineSamples.length, state.raceReverse, R.cote, R.frein, state.roadWidth, ...state.pads.map(q => q.x)].join();
  if (aiState.ligne && aiState.ligne.cle === cle) return aiState.ligne;
  const n = Math.max(8, Math.round(T / 2)), ds = T / n, pts = Array.from({ length: n }, (_, i) => samplePath(i * ds)), demi = Math.max(0.3, state.roadWidth * 0.5 - 1.05 * activeCarScale - 0.3);
  // Cap moyenné : la spline est faite de petits segments droits.
  const cap = pts.map((p, i) => { const a = pts[state.roadClosed ? (i - 1 + n) % n : Math.max(0, i - 1)], c = pts[state.roadClosed ? (i + 1) % n : Math.min(n - 1, i + 1)]; return Math.atan2(c.x - a.x, c.z - a.z); });
  pts.forEach((p, i) => { p.heading = cap[i]; });
  const off = ligneDeCourse(pts, state.roadClosed, demi), { v, c } = vitessesDeCourse(pts, off, state.roadClosed, ds, car.latGrip * R.cote * 0.86, 0.75 * car.brake * R.frein, 80);
  const lire = (L, s) => { const x = s / ds, i = Math.floor(x), f = x - i, w = q => state.roadClosed ? ((q % n) + n) % n : Math.max(0, Math.min(n - 1, q)); return L[w(i)] * (1 - f) + L[w(i + 1)] * f; };
  // Bandes de boost : où elles sont le long du tracé, et de quel côté.
  const bandes = state.pads.map(q => { let k = 0, m = 1e9; pts.forEach((p, i) => { const d = Math.hypot(p.x - q.x, p.z - q.z); if (d < m) { m = d; k = i; } }); const p = pts[k]; return { s: k * ds, lat: (q.x - p.x) * Math.cos(p.heading) - (q.z - p.z) * Math.sin(p.heading) }; });
  return aiState.ligne = { cle, demi, bandes, off: s => lire(off, s), v: s => lire(v, s), c: s => lire(c, s) };
}

// Où est le joueur sur le tracé, vu par les adversaires.
function reperer() {
  const i = nearestSplineIdx(car.position.x, car.position.z, car.position.y), s = splineSamples[i], arc = (aiState.cumLen[i] || 0) * (state.raceReverse && state.roadClosed ? -1 : 1), p = samplePath(arc);
  const dx = car.position.x - s.x, dz = car.position.z - s.z, j = aiState.joueur ??= {};
  j.arc = arc; j.lateral = dx * Math.cos(p.heading) - dz * Math.sin(p.heading); j.speed = Math.max(0, car.velocity * Math.cos(car.heading - car.driftAngle - p.heading));
  j.la = !race.finished && !car.airborne && Math.abs(j.lateral) < state.roadWidth && Math.abs(car.position.y - s.y) < 2.5;
}
function updateAdversaires(dt) {
  if (!aiState.activeCount || !aiState.cumLen || state.countdownActive) return;
  reperer();
  for (let i = 0; i < aiState.activeCount; i++) updateAI(aiState.cars[i], dt);
}

function updateAI(ai, dt) {
  if (!aiState.cumLen) return;
  if (state.countdownActive) return; // wait for GO!
  if (ai.reflexe > 0) { ai.reflexe -= dt; return; }

  const pathPt = samplePath(ai.arc);
  if (!pathPt) return;
  const grip = probeGround(pathPt.x, pathPt.z, pathPt.y + HAUT_ROUTE).surface.friction, R = route(), L = ligneCourse(), T = aiState.totalLen;

  // Élastique : celui qui est loin derrière le joueur se donne un peu plus, celui qui est loin devant lève à peine.
  let rubber = 1;
  if (!multi.active && race.active && !race.finished) rubber = 1 - Math.max(-0.07, Math.min(state.aiDifficulty === 'facile' ? 0.04 : 0, (ai.arc - getPlayerProgress()) / 900));

  // ── Ce que le pilote veut : sa ligne, à la limite de l'adhérence, et à fond partout ailleurs ──
  const niveau = aiPace() * ai.talent * rubber, booste = ai.elan > 0 || ai.padTime > 0;
  const vMax = car.maxSpeed * R.vmax * grip * (0.4 + 0.6 * Math.min(state.aiDifficulty === 'impossible' ? 1.3 : 1.12, niveau)) * (ai.padTime > 0 ? 1.38 : ai.elan > 0 ? 1.2 : 1);
  let vise = Math.min(vMax, L.v(ai.arc + ai.speed * 0.06) * niveau * grip);
  let but = L.off(ai.arc + ai.speed * 0.35) + Math.sin(ai.arc * 0.021 + ai.phase) * 0.15;

  // Virage serré : il le prend en glisse, et repart avec un boost, comme le joueur.
  const tourne = L.c(ai.arc + ai.speed * 0.12);
  ai.pause -= dt; ai.elan -= dt;
  if (!ai.glisse && ai.pause <= 0 && !ai._fly && ai.speed > 14 && Math.abs(tourne) > 0.032 && !ai.finished) {
    ai.pause = 1.2;
    if (Math.random() < Math.min(0.95, aiPace() * 1.6 - 0.75)) { ai.glisse = Math.sign(tourne); ai.tGlisse = 0; }
  }
  if (ai.glisse) {
    ai.tGlisse += dt;
    if (tourne * ai.glisse < 0.016 || ai.speed < 10 || ai.tGlisse > 2.2 || ai._fly) {
      const t = TURBOS[niveauTurbo(ai.tGlisse) - 1];
      if (t && !ai._fly) { ai.elan = t.duree; ai.speed += t.coup * 0.6; }
      ai.glisse = 0; ai.pause = 0.6;
    }
  }

  // Une erreur de temps en temps : il arrive trop vite, élargit, puis perd de l'élan.
  ai.faute -= dt * (state.aiDifficulty === 'facile' ? 1.7 : 0);
  if (ai.faute <= 0 && L.v(ai.arc + ai.speed * 0.5) < 26 && ai.speed > 16) { ai.enFaute = 1.1; ai.faute = 22 + Math.random() * 25; }
  if (ai.enFaute > 0) {
    ai.enFaute -= dt; vise *= ai.enFaute > 0.5 ? 1.12 : 0.8;
    but -= Math.sign(L.off(ai.arc + 6) || 1) * 2;
    if (ai.speed > 12 && Math.random() < 0.5) spawnDust(ai.group.position.x, ai.group.position.y + 0.15, ai.group.position.z, [0.97, 0.94, 0.9], (Math.random() - 0.5) * 1.5, 1.3, (Math.random() - 0.5) * 1.5, 0.8);
  }

  // ── Les autres voitures : il les voit, choisit un côté pour doubler, sinon il lève le pied ──
  const larg = 1.5 * activeCarScale, long = 2.36 * activeCarScale, autres = [];
  for (let i = 0; i < aiState.activeCount; i++) if (aiState.cars[i] !== ai) autres.push(aiState.cars[i]);
  if (aiState.joueur && aiState.joueur.la) autres.push(aiState.joueur);
  const ecart = o => { const d = o.arc - ai.arc; return state.roadClosed ? d - T * Math.round(d / T) : d; };
  let devant = null, dDevant = 1e9;
  for (const o of autres) { const d = ecart(o); if (d > 0 && d < 5 + ai.speed * 0.7 && d < dDevant && Math.abs(o.lateral - ai.lateral) < larg + 0.5 && (ai.speed - o.speed > -1.5 || d < 5)) { devant = o; dDevant = d; } }
  ai.tCote -= dt;
  if (devant) {
    const libre = lat => Math.abs(lat) <= L.demi && !autres.some(o => o !== devant && Math.abs(o.lateral - lat) < larg + 0.2 && Math.abs(ecart(o)) < 6);
    if (ai.tCote <= 0) {
      const choix = [devant.lateral + larg + 0.8, devant.lateral - larg - 0.8].filter(libre).sort((x, y) => Math.abs(x - but) + Math.abs(x - ai.lateral) - Math.abs(y - but) - Math.abs(y - ai.lateral));
      ai.cote = choix.length ? Math.sign(choix[0] - devant.lateral) : 0; ai.tCote = 0.9;
    }
    if (ai.cote) but = devant.lateral + ai.cote * (larg + 0.8);
    // Trop près derrière : il lève le pied, plus ou moins selon son caractère.
    if (dDevant < long + 1 + Math.max(0, ai.speed - devant.speed) * (0.55 - 0.3 * ai.fougue) && Math.abs(devant.lateral - ai.lateral) < larg) vise = Math.min(vise, Math.max(4, devant.speed + (ai.fougue > 0.7 ? 1.5 : -0.5)));
  }
  // Côte à côte : il laisse la place.
  for (const o of autres) if (Math.abs(ecart(o)) < long + 0.8) but = ai.lateral > o.lateral ? Math.max(but, o.lateral + larg + 0.3) : Math.min(but, o.lateral - larg - 0.3);
  // Impossible : il va chercher chaque bande de boost.
  if (state.aiDifficulty === 'impossible') for (const q of L.bandes) {
    let d = q.s - ai.arc; if (state.roadClosed) d = ((d % T) + T) % T;
    if (d < 12 + ai.speed * 1.2) but = Math.max(q.lat - 1.9, Math.min(q.lat + 1.9, but));
  }
  but = Math.max(-L.demi, Math.min(L.demi, but));

  // Accélération / freinage calqués sur la voiture du joueur ; après l'arrivée, il finit en roue libre.
  if (ai.finished) vise = Math.min(vise, 14);
  const push = car.accel * (state.aiDifficulty === 'impossible' ? 1.2 : 1) * R.gaz * grip * (booste ? 2.1 : 1) * Math.max(0, 1 - (ai.speed / vMax) ** 2);
  const avant = ai.speed;
  if (ai.speed < vise) ai.speed = Math.min(vise, ai.speed + push * dt);
  else ai.speed = Math.max(vise, ai.speed - (car.brake || 28) * R.frein * grip * dt);
  if (ai.padTime > 0) ai.padTime -= dt;
  ai._acc = (ai._acc || 0) + ((ai.speed - avant) / Math.max(dt, 1e-3) - (ai._acc || 0)) * (1 - Math.exp(-dt * 7));
  checkPads(ai, ai.group.position);
  ai.arc += ai.speed * dt;

  // Il change de ligne avec de l'inertie, limité par l'adhérence.
  const aLat = 10 * R.cote;
  ai.latV += Math.max(-aLat, Math.min(aLat, 14 * (but - ai.lateral) - 6.5 * ai.latV)) * dt;
  const vLat = Math.min(9, Math.min(0.22, ai.speed * 0.012) * ai.speed + 30 * ai.secoue);             // une voiture ne se décale qu'en avançant, sauf si on la pousse
  ai.latV = Math.max(-vLat, Math.min(vLat, ai.latV));
  ai.lateral += ai.latV * dt;
  const maxLat = Math.max(0.3, state.roadWidth * 0.5 - 0.85 * activeCarScale - 0.18);
  if (Math.abs(ai.lateral) > maxLat) { ai.lateral = Math.sign(ai.lateral) * maxLat; ai.latV *= -0.2; }

  // Lap tracking — crossings of the finish line
  if (state.roadClosed && aiState.totalLen > 0 && !ai.finished) {
    const newLap = ai.arc >= 0 ? Math.floor(ai.arc / aiState.totalLen) + 1 : 0;
    if (newLap !== ai.lap) {
      const now = performance.now();
      if (ai.lap > 0) {
        const lapMs = now - ai.lapStartMs;
        if (ai.bestLapMs == null || lapMs < ai.bestLapMs) ai.bestLapMs = lapMs;
      }
      ai.lap = newLap;
      ai.lapStartMs = now;
      if (ai.lap > state.lapTarget) {
        ai.finished = true;
        ai.finishTimeMs = now;
      }
    }
  }

  updateAIVisual(ai, dt);
}

// ────────── CHOCS ENTRE VOITURES ──────────
// À la Mario Kart : ça rebondit, surtout sur le côté, sans casser la course. Le plus lourd pousse le plus léger.
const MASSES = { kart: 0.8, suv: 1.2, pompier: 1.5 };
const REBOND = 0.55, COUP_MINI = 2.2;        // part de la vitesse rendue ; poussée ajoutée à chaque nouveau contact (m/s)
const _contacts = new Map();
function chocsVoitures(dt) {
  if (state.countdownActive || !state.testMode) return;
  const V = [], ech = activeCarScale, now = performance.now();
  if (!race.finished && !multi.isSpectator) { const m = car.heading - car.driftAngle; V.push({ id: 'moi', moi: 1, x: car.position.x, y: car.position.y, z: car.position.z, h: car.heading, vx: Math.sin(m) * car.velocity + car.pousX, vz: Math.cos(m) * car.velocity + car.pousZ, m: MASSES[carConfig.style] || 1 }); }
  if (multi.active) for (const id in multi.remotes) { const r = multi.remotes[id], p = multi.players.find(q => q.id === id); if (!r.group || !r.group.visible || r._vel == null || !p || p._finished) continue;
    const g = r.group.position; V.push({ id, loin: 1, x: g.x, y: g.y, z: g.z, h: r._h, vx: Math.sin(r._h) * r._vel, vz: Math.cos(r._h) * r._vel, m: MASSES[p.carStyle] || 1 }); }
  else for (let i = 0; i < (aiState.activeCount || 0); i++) { const a = aiState.cars[i], p = aiState.cumLen && samplePath(a.arc); if (!p || !a.group.visible) continue;
    const c = Math.cos(p.heading), s = Math.sin(p.heading), g = a.group.position; V.push({ id: i, ai: a, c, s, x: g.x, y: g.y, z: g.z, h: a._yaw ?? p.heading, vx: s * a.speed + c * a.latV, vz: c * a.speed - s * a.latV, m: 1 }); }
  const bouge = (o, dx, dz) => { o.x += dx; o.z += dz;
    if (o.moi) { car.position.x += dx; car.position.z += dz; }
    else if (o.ai) { o.ai.arc += dx * o.s + dz * o.c; o.ai.lateral += dx * o.c - dz * o.s; } };
  const pousse = (o, ix, iz, force) => { o.vx += ix; o.vz += iz;
    if (o.moi) {                                                       // le long de la voiture : change sa vitesse ; de côté : elle est déportée
      const fx = Math.sin(car.heading), fz = Math.cos(car.heading), f = ix * fx + iz * fz;
      car.velocity = Math.max(Math.min(car.velocity, 0), car.velocity + f * 0.8); car.pousX += (ix - f * fx) * 1.4; car.pousZ += (iz - f * fz) * 1.4;
      const p = Math.hypot(car.pousX, car.pousZ); if (p > 9) { car.pousX *= 9 / p; car.pousZ *= 9 / p; }
    } else if (o.ai) { o.ai.speed = Math.max(0, o.ai.speed + (ix * o.s + iz * o.c) * 0.8); o.ai.latV = Math.max(-9, Math.min(9, o.ai.latV + (ix * o.c - iz * o.s) * 1.4)); if (force) { o.ai.secoue = Math.min(0.3, o.ai.secoue + force * 0.03); o.ai.tCote = 0; } } };
  for (let i = 0; i < V.length; i++) for (let j = 0; j < i; j++) {
    const A = V[i], B = V[j]; if ((A.loin && B.loin) || Math.abs(A.y - B.y) > 1.3 || Math.hypot(A.x - B.x, A.z - B.z) > 3 * ech) continue;
    // Chaque voiture = un rond à l'avant, un rond à l'arrière ; on garde le contact le plus profond.
    let prof = 0, nx = 0, nz = 0, cx = 0, cz = 0, lA = 0, lB = 0; const r = 0.76 * ech;
    for (const a of [-0.55, 0.55]) for (const b of [-0.55, 0.55]) {
      const ax = A.x + Math.sin(A.h) * a * ech, az = A.z + Math.cos(A.h) * a * ech, bx = B.x + Math.sin(B.h) * b * ech, bz = B.z + Math.cos(B.h) * b * ech, dx = ax - bx, dz = az - bz, d = Math.hypot(dx, dz);
      if (2 * r - d > prof) { prof = 2 * r - d; if (d > 1e-3) { nx = dx / d; nz = dz / d; } else { nx = Math.cos(B.h); nz = -Math.sin(B.h); } cx = (ax + bx) / 2; cz = (az + bz) / 2; lA = a; lB = b; }
    }
    if (!prof) continue;
    const pA = B.loin ? 0.5 : B.m / (A.m + B.m), pB = 1 - pA, cle = A.id + '|' + B.id, neuf = now - (_contacts.get(cle) || -1e9) > 250;
    _contacts.set(cle, now);
    bouge(A, nx * prof * pA, nz * prof * pA); bouge(B, -nx * prof * pB, -nz * prof * pB);
    const vers = -((A.vx - B.vx) * nx + (A.vz - B.vz) * nz); if (vers <= 0 && !neuf) continue;
    const J = Math.min(16, Math.max(0, vers) * (neuf ? 1 + REBOND : 1) + (neuf ? COUP_MINI : 0)), force = neuf ? Math.max(0, vers) + 1 : 0;
    pousse(A, nx * J * pA, nz * J * pA, force); pousse(B, -nx * J * pB, -nz * J * pB, force);
    if (!neuf) continue;
    for (const [o, l, sens] of [[A, lA, 1], [B, lB, -1]]) if (o.moi) car.yawRate += Math.max(-1.3, Math.min(1.3, l * (nx * Math.cos(o.h) - nz * Math.sin(o.h)) * sens * J * 0.35));   // tapée à l'arrière, elle pivote
    if (typeof window !== 'undefined' && window.__chocs !== undefined) window.__chocs++;
    if (A.moi || B.moi) { _camState.shake = Math.max(_camState.shake || 0, Math.min(0.5, 0.08 + force * 0.03)); GameAudio.sample('crash', { vol: Math.min(0.5, 0.1 + force * 0.03), rate: 0.75 + Math.random() * 0.1 }); }
    for (let k = 0; k < Math.min(8, 2 + force); k++) spawnDust(cx, A.y + 0.4, cz, [0.97, 0.94, 0.9], (Math.random() - 0.5) * 4, 1 + Math.random() * 2, (Math.random() - 0.5) * 4, 0.45);
  }
}

// ────────── SCOREBOARD ──────────
let _scoreboardTimer = 0;

function getPlayerProgress() {
  if (!aiState.cumLen) return 0;
  const cur = race.lastNearestIdx;
  const arcInLap = aiState.cumLen[Math.min(cur, aiState.cumLen.length - 1)] || 0;
  const completed = race.active ? race.lap - 1 : -1; // -1 places player at the start grid
  return completed * aiState.totalLen + arcInLap;
}

function colorHex(c) { return '#' + c.toString(16).padStart(6, '0'); }

function renderScoreboard() {
  if (aiState.activeCount === 0 && !multi.active) return;
  const myColorHex = multi.active ? '#' + multi.myColor.toString(16).padStart(6,'0') : '#d1392f';
  const racers = [{
    isPlayer: true, name: multi.active ? multi.myName : 'Toi',
    color: myColorHex,
    lap: race.active ? race.lap : 0,
    progress: getPlayerProgress(),
    finished: race.finished, ms: race.finishTimeMs,
  }];
  if (multi.active) {
    for (const p of multi.players) {
      if (p.id === multi.myId || !p.racing || p._gaveUp) continue;
      const pHex = '#' + p.color.toString(16).padStart(6, '0');
      racers.push({
        isPlayer: false, name: p.name, color: pHex,
        lap: p._lap || 0, progress: p._prog || 0,
        finished: p._finished || false,
      });
    }
  } else {
    for (let i = 0; i < aiState.activeCount; i++) {
      const ai = aiState.cars[i];
      racers.push({
        isPlayer: false, name: 'Bot ' + ai.name, color: colorHex(ai.color),
        lap: ai.lap, progress: ai.arc, finished: ai.finished, ms: ai.finishTimeMs,
      });
    }
  }
  if (multi.active && multi.isSpectator) racers.shift();
  racers.sort((a, b) => !multi.active && (a.finished || b.finished) ? (a.finished && b.finished ? a.ms - b.ms : a.finished ? -1 : 1) : b.progress - a.progress);

  $('scoreboard').innerHTML = racers.map((r, i) => `
    <div class="score-row${r.isPlayer ? ' me' : ''}${r.finished ? ' finished' : ''}">
      <span class="score-pos">${i + 1}</span>
      <span class="score-color" style="background:${r.color}"></span>
      <span class="score-name">${escapeHtml(r.name)}</span>
      <span class="score-lap">${r.finished ? '✓' : (r.lap > 0 ? r.lap + '/' + state.lapTarget : '—')}</span>
    </div>
  `).join('');
}

// ────────── RACE END RESULTS ──────────
function showRaceResults() {
  const modal = $('raceEndModal');
  // Gather racers
  const racers = [{
    isPlayer: true, name: 'Toi', color: '#d1392f',
    progress: getPlayerProgress(), finished: race.finished,
    finishMs: race.finishTimeMs, bestLapMs: race.bestLapMs,
  }];
  for (let i = 0; i < aiState.activeCount; i++) {
    const ai = aiState.cars[i];
    racers.push({
      isPlayer: false, name: 'Bot ' + ai.name, color: colorHex(ai.color),
      progress: ai.arc, finished: ai.finished,
      finishMs: ai.finishTimeMs || 0, bestLapMs: ai.bestLapMs,
    });
  }
  // Rank: finished by finishMs (earliest first), then unfinished by progress
  racers.sort((a, b) => {
    if (a.finished && b.finished) return a.finishMs - b.finishMs;
    if (a.finished) return -1;
    if (b.finished) return 1;
    return b.progress - a.progress;
  });
  const myPos = racers.findIndex(r => r.isPlayer) + 1;
  const posEl = $('raceEndPos');
  posEl.classList.toggle('first', myPos === 1);
  const suffix = myPos === 1 ? 'ère' : 'e';
  posEl.textContent = myPos + suffix;
  $('raceEndSub').textContent = myPos === 1 ? 'Victoire !' : 'Position finale';
  $('raceEndBestLap').textContent = fmtTime(race.bestLapMs);
  // Record badge
  $('raceEndRecord').style.display = race.hadNewRecord ? 'block' : 'none';
  // Médaille (solo uniquement : le multi n'a pas de référence locale)
  {
    const medalEl = $('raceEndMedal');
    if (medalEl) {
      // Pas de médaille en sens inverse : la référence est le record forward.
      const eligible = !multi.active && race.finished && !state.raceReverse && race.bestLapMs != null;
      const medal = eligible ? medalFor(race.bestLapMs, race.refMs) : null;
      if (eligible && medalTimes()) {
        medalEl.className = 'race-result-medals';
        medalEl.innerHTML = medalResultHTML(race.bestLapMs);
        medalEl.style.display = 'block';
      } else if (medal) {
        medalEl.className = 'race-result-medal medal-' + medal;
        medalEl.textContent = MEDAL_LABEL[medal]
          + (race.refMs != null ? '  ·  réf ' + fmtTime(race.refMs) : '  ·  référence établie');
        medalEl.style.display = 'block';
      } else {
        medalEl.style.display = 'none';
      }
    }
  }
  // Scoreboard
  $('raceEndScoreboard').innerHTML = racers.map((r, i) => `
    <div class="score-row${r.isPlayer ? ' me' : ''}${r.finished ? ' finished' : ''}">
      <span class="score-pos">${i + 1}</span>
      <span class="score-color" style="background:${r.color}"></span>
      <span class="score-name">${escapeHtml(r.name)}</span>
      <span class="score-lap">${r.bestLapMs != null ? fmtTime(r.bestLapMs) : (r.finished ? '✓' : '—')}</span>
    </div>
  `).join('');
  $('raceEndReplayBtn').style.display  = multi.active ? 'none' : '';
  $('raceEndReverseBtn').style.display = multi.active ? 'none' : '';
  $('raceEndLobbyBtn').style.display   = multi.active ? ''     : 'none';
  $('raceEndRematchBtn').style.display = 'none';
  $('raceEndTimeWrap').style.display = '';
  syncCampaignResult();
  modal.style.display = 'flex';
}

// ────────── DIFFICULTY ──────────
state.aiDifficulty = 'difficile';
try { const d = localStorage.getItem('terrain-editor:difficulte'); if (['facile', 'difficile', 'impossible'].includes(d)) state.aiDifficulty = d; } catch (_) {}
function choisirDifficulte(d) {
  state.aiDifficulty = d;
  try { localStorage.setItem('terrain-editor:difficulte', d); } catch (_) {}
  document.querySelectorAll('[data-diff]').forEach(x => x.classList.toggle('active', x.dataset.diff === d));
}
// Niveau des adversaires : part de ce que la voiture sait faire (même moteur, mêmes boosts que le joueur).
const DIFF_MULT = { facile: 0.84, difficile: 1.16, impossible: 1.36 };
// Mode Histoire, en Facile : adversaires plus tranquilles sur les premiers circuits.
function aiPace() {
  const i = CAMPAIGN.findIndex(c => 'camp:' + c.id === state.currentCircuitId);
  return (DIFF_MULT[state.aiDifficulty] || 1) * (i < 0 || state.aiDifficulty !== 'facile' ? 1 : Math.min(1, 0.94 + i * 0.004));
}

// ────────── COUNTDOWN ──────────
state.countdownActive = false;
let _countdownTimer = null;

// Feux du portique : rouges un par un des bords vers le centre pendant 3, 2, 1, puis tous verts. etat : 0 éteint, 3 / 2 / 1, 'go'.
function feuxDepart(etat) {
  feuxEtat = etat;
  feuxMats.forEach((m, k) => {
    const on = etat === 'go' || (etat > 0 && Math.abs(k - 2) >= etat - 1), c = etat === 'go' ? 0x12e03a : 0xff0803;
    m.color.setHex(on ? 0x000000 : 0x3a1512); m.emissive.setHex(on ? c : 0); m.emissiveIntensity = on ? 1 : 0;
  });
  document.body.classList.toggle('decompte', !!etat);
}

function startCountdown(onGo) {
  cancelCountdown();
  // Countdown on the start-finish arch panel — more diegetic, less intrusive.
  const overlay = $('countdownOverlay');
  if (overlay) overlay.style.display = 'none';
  let n = 3;

  function step() {
    if (n > 0) {
      drawArchPanelText(String(n), '#ffffff'); feuxDepart(n);
      GameAudio.beep('count');
      n--;
      _countdownTimer = setTimeout(step, 900);
    } else {
      drawArchPanelText('GO !', '#3fb950'); feuxDepart('go');
      GameAudio.beep('go');
      state.countdownActive = false;
      onGo && onGo();
      _countdownTimer = setTimeout(() => {
        updateArchPanel(); feuxDepart(0);
      }, 900);
    }
  }
  state.countdownActive = true;
  step();
}

function cancelCountdown() {
  if (_countdownTimer) clearTimeout(_countdownTimer);
  _countdownTimer = null;
  state.countdownActive = false;
  const overlay = $('countdownOverlay');
  if (overlay) overlay.style.display = 'none';
  if (typeof updateArchPanel === 'function') updateArchPanel();
  feuxDepart(0);
}

// ────────── PARTICLE DUST ──────────
const PARTICLE_COUNT = RENDU ? 700 : 260;
const _pPos  = new Float32Array(PARTICLE_COUNT * 3);
const _pCol  = new Float32Array(PARTICLE_COUNT * 3);
const _pVel  = new Float32Array(PARTICLE_COUNT * 3);
const _pLife = new Float32Array(PARTICLE_COUNT);
const _pMaxLife = new Float32Array(PARTICLE_COUNT);
const _pSize  = new Float32Array(PARTICLE_COUNT);
const _pAlpha = new Float32Array(PARTICLE_COUNT);
for (let i = 0; i < PARTICLE_COUNT; i++) {
  _pPos[i*3+1] = -1000; // start hidden far below
}
const _particleGeo = new THREE.BufferGeometry();
_particleGeo.setAttribute('position', new THREE.BufferAttribute(_pPos, 3));
_particleGeo.setAttribute('color', new THREE.BufferAttribute(_pCol, 3));
_particleGeo.setAttribute('aSize', new THREE.BufferAttribute(_pSize, 1));
_particleGeo.setAttribute('aAlpha', new THREE.BufferAttribute(_pAlpha, 1));
// Bouffées rondes aux bords fondus (et non des carrés).
const _particleMat = new THREE.ShaderMaterial({
  transparent: true, depthWrite: false,
  uniforms: { uScale: { value: 600 }, uJour: _particleLum },
  vertexShader: `
    attribute vec3 color; attribute float aSize; attribute float aAlpha;
    varying vec3 vC; varying float vA; varying float vI; uniform float uScale;
    void main() {
      vC = color; vA = aAlpha; vI = float(gl_VertexID);
      vec4 mv = modelViewMatrix * vec4(position, 1.0);
      gl_PointSize = min(uScale * 0.36, aSize * uScale / max(0.5, -mv.z));
      gl_Position = projectionMatrix * mv;
    }`,
  fragmentShader: `
    varying vec3 vC; varying float vA; varying float vI; uniform float uJour;
    void main() {                       // nuage rond et doux : bord irrégulier, dessus clair, dessous ombré
      vec2 q = (gl_PointCoord - 0.5) * 2.0; float an = atan(q.y, q.x), d = length(q);
      float bord = 0.80 + 0.07 * sin(an * 3.0 + vI * 1.7) + 0.05 * sin(an * 5.0 - vI * 2.3);
      float a = smoothstep(bord, bord * 0.35, d) * min(0.85, vA * 2.4);
      if (a < 0.01) discard;
      float h = clamp(0.5 - q.y * 0.55 - q.x * 0.15, 0.0, 1.0);
      gl_FragColor = vec4(vC * uJour * mix(vec3(0.60, 0.58, 0.62), vec3(1.0), h), a);
      #include <colorspace_fragment>
    }`,
});
const _particles = new THREE.Points(_particleGeo, _particleMat);
_particles.frustumCulled = false;
_particles.renderOrder = 12;
scene.add(_particles);
if (RENDU) RENDU.poussiere(_particleMat);
let _pHead = 0;

function spawnDust(x, y, z, color, vx, vy, vz, life = 1.0) {
  const i = _pHead;
  _pHead = (_pHead + 1) % PARTICLE_COUNT;
  _pPos[i*3]   = x; _pPos[i*3+1] = y; _pPos[i*3+2] = z;
  _pCol[i*3]   = color[0]; _pCol[i*3+1] = color[1]; _pCol[i*3+2] = color[2];
  _pVel[i*3]   = vx; _pVel[i*3+1] = vy; _pVel[i*3+2] = vz;
  _pLife[i] = life;
  _pMaxLife[i] = life;
  _pSize[i] = 0.55 + Math.random() * 0.35;
  _pAlpha[i] = 0.55;
}

function updateParticles(dt) {
  let anyAlive = false;
  for (let i = 0; i < PARTICLE_COUNT; i++) {
    if (_pLife[i] <= 0) continue;
    anyAlive = true;
    _pLife[i] -= dt;
    if (_pLife[i] <= 0) {
      _pPos[i*3+1] = -1000; // hide
      _pAlpha[i] = 0;
      continue;
    }
    _pPos[i*3]   += _pVel[i*3]   * dt;
    _pPos[i*3+1] += _pVel[i*3+1] * dt;
    _pPos[i*3+2] += _pVel[i*3+2] * dt;
    _pVel[i*3+1] -= 2.2 * dt;          // retombe doucement
    _pSize[i] += 1.7 * dt;             // le nuage gonfle en s'effaçant
    _pAlpha[i] = 0.22 * (_pLife[i] / _pMaxLife[i]);
    _pVel[i*3]   *= Math.pow(0.6, dt * 10); // air friction X
    _pVel[i*3+2] *= Math.pow(0.6, dt * 10); // air friction Z
  }
  _particleGeom_needsUpdate();
  return anyAlive;
}
function _particleGeom_needsUpdate() {
  _particleGeo.attributes.position.needsUpdate = true;
  _particleGeo.attributes.color.needsUpdate = true;
  _particleGeo.attributes.aSize.needsUpdate = true;
  _particleGeo.attributes.aAlpha.needsUpdate = true;
}

// Spawn dust at car wheel positions when on a soft surface
function emitLandingDust(force) {
  for (let k = 0; k < 6 + force * 14; k++) {
    const a = Math.random() * 6.283;
    spawnDust(car.position.x + Math.cos(a) * 0.7, car.position.y + 0.1, car.position.z + Math.sin(a) * 0.7,
      [0.86, 0.84, 0.8], Math.cos(a) * 4, 0.8 + Math.random(), Math.sin(a) * 4, 0.6);
  }
}
const DUSTY_SURFACES = new Set(['herbe', 'terre', 'neige', 'sable']);
function emitCarDust(carPos, carHeading, velocity, surface) {
  const W = METEO[state.meteo];                   // gerbes d'eau, de neige ou de sable, même sur la route
  if (W && surface && (W.mouille > 0.6 || W.blanc || W.poudre)) surface = { name: 'neige', color: W.blanc ? [0.8, 0.84, 0.9] : W.poudre ? [0.5, 0.36, 0.2] : [0.32, 0.37, 0.42] };
  if (!surface || !surface.color || !DUSTY_SURFACES.has(surface.name)) return;
  if (Math.abs(velocity) < 1.5) return;
  // Color from surface palette, brightened slightly
  const sp = surface.color;
  const col = [
    Math.min(1, sp[0] + 0.15),
    Math.min(1, sp[1] + 0.15),
    Math.min(1, sp[2] + 0.15),
  ];
  const intensity = Math.min(1, Math.abs(velocity) / 18);
  const count = Math.random() < intensity ? 2 : 1;
  const fwdX = Math.sin(carHeading), fwdZ = Math.cos(carHeading);
  const sideX = Math.cos(carHeading), sideZ = -Math.sin(carHeading);
  for (let n = 0; n < count; n++) {
    const sideSign = Math.random() < 0.5 ? -1 : 1;
    const px = carPos.x + fwdX * -0.85 + sideX * sideSign * 0.62;
    const py = carPos.y + 0.18;
    const pz = carPos.z + fwdZ * -0.85 + sideZ * sideSign * 0.62;
    spawnDust(
      px, py, pz, col,
      -fwdX * Math.abs(velocity) * 0.25 + (Math.random()-0.5) * 0.8,
      Math.random() * 1.8 + 1.0,
      -fwdZ * Math.abs(velocity) * 0.25 + (Math.random()-0.5) * 0.8,
      0.7 + Math.random() * 0.4
    );
  }
}

// ────────── GHOST CAR ──────────
const ghost = {
  group: null,
  recording: null,        // best lap recording: { samples, lapMs }
  recBuffer: null,
  recStartMs: 0,
  recLastSampleMs: 0,
  playbackStartMs: 0,
};

function buildGhost() {
  // Le fantôme reprend la silhouette ACTUELLE du joueur, en bleu translucide.
  const g = buildConfiguredCarMesh({ ghost: true });
  g.visible = false;
  scene.add(g);
  return g;
}
ghost.group = buildGhost();

// Reconstruit le fantôme quand la config voiture change (appelé par applyCarConfig).
function rebuildGhost() {
  const wasVisible = ghost.group ? ghost.group.visible : false;
  const prevPos = ghost.group ? ghost.group.position.clone() : null;
  const prevRot = ghost.group ? ghost.group.quaternion.clone() : null;
  if (ghost.group) {
    scene.remove(ghost.group);
    ghost.group.traverse(o => {
      if (o.geometry) o.geometry.dispose();
      if (o.material) { Array.isArray(o.material) ? o.material.forEach(m => m.dispose()) : o.material.dispose(); }
    });
  }
  ghost.group = buildGhost();
  if (prevPos) ghost.group.position.copy(prevPos);
  if (prevRot) ghost.group.quaternion.copy(prevRot);
  ghost.group.visible = wasVisible;
}

function startGhostRecording() {
  ghost.recBuffer = [];
  ghost.recStartMs = performance.now();
  ghost.recLastSampleMs = 0;
}

function pushGhostSample() {
  if (!ghost.recBuffer) return;
  const t = performance.now() - ghost.recStartMs;
  // Sample every ~33ms (~30 Hz) to keep storage reasonable
  if (t - ghost.recLastSampleMs < 33) return;
  ghost.recLastSampleMs = t;
  ghost.recBuffer.push({
    t,
    x: car.position.x, y: car.position.y, z: car.position.z,
    h: car.heading,
  });
}

function finishGhostRecording(lapMs) {
  if (!ghost.recBuffer || ghost.recBuffer.length < 3) return;
  ghost.recording = { samples: ghost.recBuffer, lapMs };
  ghost.recBuffer = null;
}

function startGhostPlayback() {
  if (!ghost.recording || aiState.activeCount > 0) { ghost.group.visible = false; return; }
  ghost.playbackStartMs = performance.now();
  ghost.group.visible = true;
}

function updateGhost() {
  if (!ghost.recording || !ghost.group.visible) return;
  if (!race.active || race.finished || aiState.activeCount > 0) { ghost.group.visible = false; return; }
  const samples = ghost.recording.samples;
  const lapMs = ghost.recording.lapMs;
  if (!lapMs || samples.length < 2) return;
  let tInLap = (performance.now() - ghost.playbackStartMs) % lapMs;
  // Find surrounding samples
  let lo = 0, hi = samples.length - 1;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].t <= tInLap) lo = mid; else hi = mid;
  }
  const a = samples[lo], b = samples[hi] || samples[0];
  const span = Math.max(1, b.t - a.t);
  const ti = Math.max(0, Math.min(1, (tInLap - a.t) / span));
  const gx = a.x + (b.x - a.x) * ti;
  const gz = a.z + (b.z - a.z) * ti;
  // Utiliser le Y enregistré (et non probeGround sans currentY qui retourne le
  // terrain/eau quand le pont est haut — ghost coulait sous l'eau sur les ponts).
  const gy = a.y + (b.y - a.y) * ti;
  ghost.group.position.set(gx, gy, gz);
  let dh = b.h - a.h;
  while (dh > Math.PI) dh -= 2 * Math.PI;
  while (dh < -Math.PI) dh += 2 * Math.PI;
  const gh = a.h + dh * ti;
  const gFwdX = Math.sin(gh), gFwdZ = Math.cos(gh);
  const gAhead  = probeGround(gx + gFwdX * 1.2, gz + gFwdZ * 1.2, gy);
  const gBehind = probeGround(gx - gFwdX * 1.2, gz - gFwdZ * 1.2, gy);
  const gRight  = probeGround(gx + gFwdZ * 0.8, gz - gFwdX * 0.8, gy);
  const gLeft   = probeGround(gx - gFwdZ * 0.8, gz + gFwdX * 0.8, gy);
  const gPitch  = Math.atan2(gAhead.y - gBehind.y, 2.4);
  const gRoll   = Math.atan2(gRight.y - gLeft.y, 1.6);
  const gTilt = new THREE.Quaternion().setFromEuler(new THREE.Euler(-gPitch, gh, gRoll, 'YXZ'));
  ghost.group.quaternion.copy(gTilt);
}

// ────────── PER-CIRCUIT RECORDS ──────────
// state.currentCircuitId tracks which saved circuit we're in (null if unsaved/new)
state.currentCircuitId = null;

// Médailles façon Trackmania.
// 1) Le circuit a un temps AUTEUR (meilleur tour du créateur en « 🚗 Tester », éditeur)
//    → Or / Argent / Bronze = Auteur + N % (réglable, stocké dans le circuit : data.medals).
//    Le temps Auteur est lié au tracé (signature) : tracé modifié → à refaire.
// 2) Sans temps Auteur : ancien barème, dérivé du record AVANT la course (race.refMs).
const MEDAL_ORDER = ['auteur', 'or', 'argent', 'bronze'];
const MEDAL_NAME  = { auteur: 'Auteur', or: 'Or', argent: 'Argent', bronze: 'Bronze' };
const MEDAL_LABEL = { auteur: '🟢 Médaille Auteur', or: "🥇 Médaille d'or", argent: '🥈 Médaille d’argent', bronze: '🥉 Médaille de bronze' };
const MEDAL_PCT_DEFAULT = { or: 5, argent: 15, bronze: 30 };
state.medals = { authorMs: null, sig: null, pct: { ...MEDAL_PCT_DEFAULT } };

// Signature du tracé (mêmes arrondis que buildSaveData) : un temps Auteur ne vaut
// que pour le tracé sur lequel il a été roulé.
function trackSig() {
  const s = TERRAIN_SIZE + '|' + (state.roadClosed ? 1 : 0) + '|'
    + roadPoints.map(p => (+p.x.toFixed(3)) + ',' + (+p.z.toFixed(3))).join(';');
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}
function validAuthorMs() {
  const m = state.medals;
  return (m.authorMs != null && m.sig === trackSig()) ? m.authorMs : null;
}
// Temps cibles { auteur, or, argent, bronze } ou null si pas de temps Auteur valide.
function medalTimes(authorMs = validAuthorMs(), pct = state.medals.pct, meteo = meteoCourse()) {
  if (authorMs == null) return null;
  authorMs = Math.round(authorMs * (METEO[meteo].temps || 1));      // pluie, neige… : temps visés plus longs
  // Arrondi au centième : le seuil comparé = celui affiché (évite 0:48.29 pour 48.30).
  const at = pc => Math.round(authorMs * (1 + pc / 100) / 10) * 10;
  return { auteur: authorMs, or: at(pct.or), argent: at(pct.argent), bronze: at(pct.bronze) };
}
function medalFromTimes(lapMs, times) {
  if (lapMs == null || !times) return null;
  for (const k of MEDAL_ORDER) if (lapMs <= times[k]) return k;
  return null;
}
// Données médailles venues d'un fichier/réseau → forme sûre (jamais de rejet du circuit).
function sanitizeMedals(m) {
  const out = { authorMs: null, sig: null, pct: { ...MEDAL_PCT_DEFAULT } };
  if (!m || typeof m !== 'object') return out;
  if (_finite(m.authorMs) && m.authorMs > 0 && m.authorMs < 3600000 && typeof m.sig === 'string' && m.sig.length < 32) {
    out.authorMs = m.authorMs; out.sig = m.sig;
  }
  const p = m.pct;
  if (p && ['or', 'argent', 'bronze'].every(k => _finite(p[k]) && p[k] >= 0 && p[k] <= 200)
      && p.or <= p.argent && p.argent <= p.bronze) {
    out.pct = { or: p.or, argent: p.argent, bronze: p.bronze };
  }
  return out;
}

function medalFor(lapMs, refMs) {
  if (lapMs == null) return null;
  const times = medalTimes();
  if (times) return medalFromTimes(lapMs, times);
  if (refMs == null) return 'or';
  const r = lapMs / refMs;
  if (r <= 1.001) return 'or';      // record égalé ou battu
  if (r <= 1.10)  return 'argent';  // dans les +10 %
  if (r <= 1.25)  return 'bronze';  // dans les +25 %
  return null;
}

// Tour validé pendant l'essai éditeur (« 🚗 Tester ») : le meilleur devient le temps Auteur.
function maybeSetAuthorTime(ms) {
  if (!state.authorRun || state.raceReverse || multi.active) return false;
  const cur = validAuthorMs();
  if (cur != null && ms >= cur) return false;
  state.medals.authorMs = Math.round(ms);
  state.medals.sig = trackSig();
  markDirty();
  return true;
}

// Panneau « 🏅 Médailles » de l'onglet Jouer (éditeur).
function renderMedalPanel() {
  const box = $('medalPanel');
  if (!box) return;
  const m = state.medals;
  const times = medalTimes();
  const stale = m.authorMs != null && !times;
  let html;
  if (times) {
    html = '<div class="medal-grid">' + MEDAL_ORDER.map(k =>
      `<div class="medal-tile"><span class="medal-dot medal-${k}"></span><span class="medal-name">${MEDAL_NAME[k]}</span><span class="medal-time">${fmtTime(times[k])}</span></div>`
    ).join('') + '</div>';
  } else {
    html = `<p class="medal-hint">${stale
      ? 'Tracé modifié depuis le temps Auteur : refais un tour en 🚗 Tester.'
      : "Pas encore de temps Auteur. Fais un tour en 🚗 Tester : ton meilleur tour devient le temps Auteur."}</p>`;
  }
  html += '<div class="medal-pct">' + ['or', 'argent', 'bronze'].map(k =>
    `<label><span class="medal-dot medal-${k}"></span>${MEDAL_NAME[k]} +<input type="number" min="0" max="200" step="1" data-medal-pct="${k}" value="${m.pct[k]}">%</label>`
  ).join('') + '</div>';
  if (m.authorMs != null) html += '<button class="btn medal-reset" id="medalResetBtn">↺ Effacer le temps Auteur</button>';
  box.innerHTML = html;
  box.querySelectorAll('[data-medal-pct]').forEach(inp => inp.addEventListener('change', () => {
    const v = Math.max(0, Math.min(200, Math.round(+inp.value || 0)));
    const next = { ...state.medals.pct, [inp.dataset.medalPct]: v };
    // Ordre imposé : Or ≤ Argent ≤ Bronze (sinon on rétablit l'ancienne valeur).
    if (next.or <= next.argent && next.argent <= next.bronze) { state.medals.pct = next; markDirty(); }
    renderMedalPanel();
  }));
  const rb = $('medalResetBtn');
  if (rb) rb.addEventListener('click', () => {
    state.medals.authorMs = null; state.medals.sig = null; markDirty(); renderMedalPanel();
  });
}

// Bloc médailles de l'écran de fin (maquette : 4 tuiles + « Prochaine »).
function medalResultHTML(lapMs) {
  const times = medalTimes();
  const got = medalFromTimes(lapMs, times);
  const head = got
    ? `<div class="race-result-medal medal-${got}">${MEDAL_LABEL[got]}</div>`
    : '<div class="race-result-medal none">Pas de médaille cette fois</div>';
  const tiles = ['bronze', 'argent', 'or', 'auteur'].map(k => {
    const ok = got && MEDAL_ORDER.indexOf(got) <= MEDAL_ORDER.indexOf(k);
    return `<div class="medal-tile${ok ? ' got' : ''}${k === got ? ' best' : ''}"><span class="medal-dot medal-${k}"></span><span class="medal-name">${MEDAL_NAME[k]}${k === got ? ' · obtenu' : ''}</span><span class="medal-time">${fmtTime(times[k])}</span></div>`;
  }).join('');
  const nextKey = got === 'auteur' ? null : MEDAL_ORDER[(got ? MEDAL_ORDER.indexOf(got) : MEDAL_ORDER.length) - 1];
  const next = nextKey
    ? `<div class="medal-next">Prochaine : <b class="medal-txt-${nextKey}">${MEDAL_NAME[nextKey]}</b> à ${((lapMs - times[nextKey]) / 1000).toFixed(2)} s</div>`
    : '<div class="medal-next">Toutes les médailles sont à toi 🎉</div>';
  return head + `<div class="medal-grid">${tiles}</div>` + next;
}

// Records + fantôme vivent dans les données du circuit (data.records).
// Mode dossier disque : le fichier n'est lu qu'à l'ouverture → on garde ses records
// en mémoire (state.currentRecords, posé par applySaveData) et on réécrit le fichier.
state.currentRecords = null;
function getCircuitRecords(id) {
  if (!id) return null;
  if (isCampaignId(id)) return campaignProgress()[campaignKey(id.slice(5))] || null;
  if (isDiskMode()) return id === state.currentCircuitId ? state.currentRecords : null;
  const c = loadStoredCircuits().find(x => x.id === id);
  return (c && c.data && c.data.records) ? c.data.records : null;
}

function saveCircuitRecord(id, lapMs, ghostRecording) {
  if (!id) return false;
  if (isCampaignId(id)) return saveCampaignRecord(campaignKey(id.slice(5)), lapMs, ghostRecording);
  if (meteoCourse() !== 'sec') return false;                 // circuits du joueur : le record est celui par temps sec
  if (isDiskMode()) {
    if (id !== state.currentCircuitId) return false;
    const rec = state.currentRecords || { bestLapMs: null, bestLapDate: 0, ghost: null };
    const isNew = rec.bestLapMs == null || lapMs < rec.bestLapMs;
    if (isNew) {
      rec.bestLapMs = lapMs;
      rec.bestLapDate = Date.now();
      if (ghostRecording) rec.ghost = ghostRecording;
      state.currentRecords = rec;
      persistDiskRecords(id, rec);
    }
    return isNew;
  }
  const circuits = loadStoredCircuits();
  const idx = circuits.findIndex(x => x.id === id);
  if (idx < 0) return false;
  const data = circuits[idx].data;
  data.records = data.records || { bestLapMs: null, bestLapDate: 0, ghost: null };
  const isNew = data.records.bestLapMs == null || lapMs < data.records.bestLapMs;
  if (isNew) {
    data.records.bestLapMs = lapMs;
    data.records.bestLapDate = Date.now();
    if (ghostRecording) data.records.ghost = ghostRecording;
    circuits[idx].date = Date.now();
    writeStoredCircuits(circuits);
  }
  return isNew;
}

async function persistDiskRecords(id, rec) {
  const idx = loadDiskIndex();
  const entry = idx.find(c => c.id === id);
  if (!entry) return;
  try {
    const data = await diskReadCircuit(entry.file);
    data.records = rec;
    await diskWriteCircuitFile(entry.file, data);
    entry.bestLapMs = rec.bestLapMs;
    entry.date = Date.now();
    writeDiskIndex(idx);
  } catch (e) {
    console.warn('Record non écrit sur disque :', e);
  }
}
// Ré-enregistrement : on reporte records + fantôme de l'ancienne version SI le
// tracé est identique (même taille + mêmes points de route). Tracé modifié →
// l'ancien temps ne correspond plus au circuit, on repart de zéro.
function carryRecords(oldData, newData) {
  if (!oldData || !oldData.records || !oldData.road || !newData.road) return;
  if (oldData.size !== newData.size) return;
  if (JSON.stringify(oldData.road.points) !== JSON.stringify(newData.road.points)) return;
  newData.records = oldData.records;
}

function loadCircuitRecord(id) {
  const rec = getCircuitRecords(id);
  ghost.recording = (rec && rec.ghost) ? rec.ghost : null;
  return rec;
}

function enterTestMode(aiCount = 0) {
  const decor = _decors.size ? _decors.get(empreinte(buildSaveData())) : null;
  if (objectInstances.length > 0) rebuildInstances();
  if (roadPoints.length >= 2) rebuildRoad();
  if (decor) noterDecor(decor.theme, decor.seed);   // retouches faites par le jeu, pas par le joueur
  if (_cameraModeActive) setCameraMode(false);   // clean up before race
  state.testMode = true;
  const officiel = isCampaignId(state.currentCircuitId) && CAMPAIGN.find(c => 'camp:' + c.id === state.currentCircuitId);
  state.meteo = multi.active ? 'sec' : METEO_FORCEE || (aiCount > 0 && state.meteoChoisie) || (officiel && officiel.meteo) || 'sec';
  // Le moment de la journée ne s'applique qu'à une vraie course (IA présentes),
  // lancée depuis l'écran de départ. L'essai libre (éditeur) reste en « jour ».
  applyTimeOfDay(aiCount > 0 ? (state.raceMoment || 'jour') : 'jour');
  controls.enabled = false;
  resetCameraSmoothing();
  // Fresh slate : aucune trace héritée d'une course précédente
  clearSkidmarks();
  // Échelle voiture selon le thème (RC = mini ~1/16) → reconstruit joueur + fantôme.
  activeCarScale = _scaleForTheme();
  CAR_RADIUS = 0.85 * activeCarScale;
  rebuildCar();
  if (typeof rebuildGhost === 'function') rebuildGhost();
  const _rcTheme = !!(TERRAIN_THEMES[state.terrainTheme] && TERRAIN_THEMES[state.terrainTheme].rc);
  setCameraView(_rcTheme ? 'estrade' : 'chase');   // RC : pilotage depuis l'estrade
  $('cameraViewBtn').style.display = 'block';
  $('panel').style.display = 'none';
  $('testHUD').style.display = 'block';
  showTouchControls();
  // Show circuit name in the HUD (or a generic title if untitled)
  {
    let name = 'Course libre';
    if (state.currentCircuitId) {
      const all = loadUnifiedCircuits();
      const found = all.find(c => c.id === state.currentCircuitId);
      if (found && found.name) name = found.name;
      if (isCampaignId(state.currentCircuitId)) name = CAMPAIGN.find(c => 'camp:' + c.id === state.currentCircuitId)?.name || name;
    }
    $('rhudCircuitName').textContent = name;
  }
  setShortcutsContext('race');
  car.group.visible = true;
  brushRing.visible = brushDisc.visible = false;
  grid.visible = false;
  waypointGroup.visible = false;
  // Checkpoints (plots) restent visibles en course pour guider
  // le joueur et montrer les passages obligés.
  checkpointGroup.visible = true;
  state.mouseDown = 0;
  // AI setup
  initAIRace(aiCount);
  resetAIRace();
  $('scoreboardWrap').style.display = aiCount > 0 ? 'block' : 'none';
  if (aiCount > 0) renderScoreboard();
  // Load ghost for this circuit (if any best-lap recording exists)
  // + capture du temps de reference AVANT la course (record actuel) → medailles de fin
  race.refMs = null;
  if (!multi.active && state.currentCircuitId && !state.raceReverse) {
    const rec = loadCircuitRecord(state.currentCircuitId);
    race.refMs = (rec && rec.bestLapMs != null) ? rec.bestLapMs : null;
    if (!officiel && meteoCourse() !== 'sec') { ghost.recording = null; if (race.refMs) race.refMs *= METEO[meteoCourse()].temps; }      // record du joueur : fait au sec
  } else {
    // En sens inverse (ou multi) : pas de ghost — le record est un tour forward
    // qui roulerait à contresens.
    ghost.recording = null;
  }
  ghost.group.visible = false;
  respawnCar();
  // Refresh the arch label: race not started yet → "DÉPART"
  if (typeof updateArchPanel === 'function') updateArchPanel();
  // Démarre le moteur audio (le contexte se crée ici, dans le geste utilisateur)
  GameAudio.startEngine();
  // Countdown when there are AIs; otherwise start immediately
  if (aiCount > 0) {
    startCountdown();
  } else {
    cancelCountdown();
  }
}

function exitTestMode() {
  cancelCountdown();
  setSpectatorControls(false);   // restaure le schéma de contrôle de l'éditeur
  $('raceEndModal').style.display = 'none';
  // Snapshot the play-mode flag BEFORE we change anything, so later cleanups
  // can't accidentally flip it. This is the source of truth for "should we
  // go back to the home screen, or back to the editor".
  const wasPlayMode = !!state.playMode;
  state.testMode = false;
  state.authorRun = false;
  renderMedalPanel();
  controls.enabled = true;
  camera.fov = EDIT_FOV; camera.updateProjectionMatrix();
  // Retour à l'éditeur/accueil → TOUJOURS en « jour » (le moment de course ne
  // déteint pas sur la Construction). Le choix reste mémorisé dans state.raceMoment.
  applyTimeOfDay('jour');
  // Phares éteints au retour éditeur (updateHeadlights ne tourne qu'en course).
  headlightL.intensity = headlightR.intensity = 0;
  for (const pl of lampLights) { pl.visible = false; pl.intensity = 0; }
  $('testHUD').style.display = 'none';
  $('cameraViewBtn').style.display = 'none';
  car.group.visible = false;
  ghost.group.visible = false;
  // Effacer les traces pour qu'elles ne flottent pas en mode édition
  clearSkidmarks();
  GameAudio.stopEngine();
  grid.visible = true;
  checkpointGroup.visible = true;
  if (state.tool === 'road') waypointGroup.visible = true;
  for (const k of Object.keys(carKeys)) carKeys[k] = false;
  releaseTouchInput();
  hideTouchControls();
  for (const ai of aiState.cars) ai.group.visible = false;
  $('scoreboardWrap').style.display = 'none';
  // Arch panel returns to "DÉPART"
  if (typeof updateArchPanel === 'function') updateArchPanel();

  if (wasPlayMode) {
    state.playMode = false;
    $('panel').style.display = 'none';
    $('startScreen').style.display = 'flex';
    setShortcutsContext('home');
  } else {
    $('panel').style.display = 'block';
    setShortcutsContext('edit');
    if (builder.cam) { camera.position.copy(builder.cam[0]); controls.target.copy(builder.cam[1]); builder.cam = null; }
  }
}

// ────────── PAUSE / RESUME / RESTART (race only) ──────────
// Pausing freezes physics by storing testMode in a side flag while flipping
// state.testMode to false (which the tick() already uses as a gate).
let _paused = false;

function pauseRace() {
  // Spectateur (multi) : menu simplifié, sans geler (la course continue ailleurs).
  if (multi.active && multi.isSpectator) {
    configurePauseMenu('spectator');
    $('pauseModal').style.display = 'flex';
    return;
  }
  if (!state.testMode || _paused) return;
  _paused = true;
  // Release all keys so we don't keep accelerating while paused
  for (const k of Object.keys(carKeys)) carKeys[k] = false;
  releaseTouchInput();
  // Freeze the game by flipping testMode off; tick() already gates physics
  state.testMode = false;
  GameAudio.stopEngine();
  configurePauseMenu(multi.active ? (multi.isHost ? 'host' : 'joiner') : 'solo');
  $('pauseModal').style.display = 'flex';
}

// Bouton du menu pause (créé dynamiquement → onclick, pas addEventListener).
function addPauseBtn(container, label, cls, onClick) {
  const b = document.createElement('button');
  b.className = 'btn ' + cls;
  b.textContent = label;
  b.onclick = onClick;
  container.appendChild(b);
}

// Construit le menu pause selon le contexte.
function configurePauseMenu(mode) {
  const card = $('pauseModal');
  const actions = card.querySelector('.pause-actions');
  const title = card.querySelector('.pause-title');
  const sub = card.querySelector('.pause-sub');
  if (!actions) return;
  actions.innerHTML = '';
  if (mode === 'spectator') {
    if (title) title.textContent = '👁 Spectateur';
    if (sub) sub.textContent = 'Tu regardes la fin de la course';
    addPauseBtn(actions, '▶ Continuer à regarder', 'pause-btn-resume', () => { $('pauseModal').style.display = 'none'; });
    addPauseBtn(actions, '⏏ Quitter', 'pause-btn-quit', () => { $('pauseModal').style.display = 'none'; quitMulti(); });
    return;
  }
  if (mode === 'host') {
    if (title) title.textContent = '⏸ Pause';
    if (sub) sub.textContent = 'La course continue pour les autres';
    addPauseBtn(actions, '▶ Reprendre', 'pause-btn-resume', resumeRace);
    addPauseBtn(actions, '👁 Abandonner (passer spectateur)', 'pause-btn-restart', () => { resumeRace(); giveUpToSpectator(); });
    addPauseBtn(actions, '⏏ Quitter', 'pause-btn-quit', () => { resumeRace(); quitMulti(); });
    return;
  }
  if (mode === 'joiner') {
    if (title) title.textContent = '⏸ Pause';
    if (sub) sub.textContent = 'La course continue pour les autres';
    addPauseBtn(actions, '▶ Reprendre', 'pause-btn-resume', resumeRace);
    addPauseBtn(actions, '👁 Abandonner (passer spectateur)', 'pause-btn-restart', () => { resumeRace(); giveUpToSpectator(); });
    addPauseBtn(actions, '⏏ Quitter', 'pause-btn-quit', () => { resumeRace(); quitMulti(); });
    return;
  }
  // solo
  if (title) title.textContent = '⏸ Pause';
  if (sub) sub.textContent = 'La course est en attente';
  addPauseBtn(actions, '▶ Reprendre', 'pause-btn-resume', resumeRace);
  addPauseBtn(actions, '↻ Recommencer', 'pause-btn-restart', restartRace);
  addPauseBtn(actions, '⚙️ Options', 'pause-btn-options', openOptionsModal);
  addPauseBtn(actions, '⏏ Quitter la course', 'pause-btn-quit', quitRaceFromPause);
}

function resumeRace() {
  if (!_paused) return;
  _paused = false;
  state.testMode = true;
  $('pauseModal').style.display = 'none';
}

function restartRace() {
  if (!_paused) return;
  _paused = false;
  $('pauseModal').style.display = 'none';
  state.testMode = true;
  // Reset positions, laps, timers
  respawnCar();
  resetAIRace();
  // Restart countdown if there are AIs, else go directly
  cancelCountdown();
  const hasAI = aiState.cars.length > 0;
  if (hasAI) startCountdown();
}

// Recommence immédiatement la course en cours (bouton tactile ↻).
function restartRaceNow() {
  if (!state.testMode && !_paused) return;
  _paused = false;
  const pm = $('pauseModal'); if (pm) pm.style.display = 'none';
  const rm = document.getElementById('raceEndModal'); if (rm) rm.style.display = 'none';
  state.testMode = true;
  releaseTouchInput();
  respawnCar();
  resetAIRace();
  cancelCountdown();
  if (aiState.cars.length > 0) startCountdown();
}

function quitRaceFromPause() {
  _paused = false;
  $('pauseModal').style.display = 'none';
  state.testMode = true;   // exitTestMode expects testMode=true
  exitTestMode();
}

// Enter pure play mode (no editor visible, back button returns to start screen)
function enterPlayMode(data, aiCount = 3) {
  if (!applySaveData(data)) return false;
  state.playMode = true;
  enterTestMode(aiCount);
  // Re-assert playMode in case enterTestMode or applySaveData reset it
  state.playMode = true;
  return true;
}

window.addEventListener('keydown', e => {
  if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
  if (state.testMode) {
    // Action caméra (remappable) — change de vue pendant la course
    if (keyMatchesAction(e.key, 'camera')) {
      cycleCameraView();
      e.preventDefault();
      return;
    }
    carKeys[e.key.toLowerCase()] = true;
    if (['ArrowUp','ArrowDown','ArrowLeft','ArrowRight',' '].includes(e.key)) e.preventDefault();
  }
});
window.addEventListener('keyup', e => {
  carKeys[e.key.toLowerCase()] = false;
});

// Spectateur (multi) hors testMode : Échap ouvre quand même le menu spectateur.
window.addEventListener('keydown', e => {
  if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
  // Spectateur qui a REJOINT en cours (testMode off) : mêmes touches que le
  // spectateur qui a abandonné (testMode on, géré par le handler de course).
  if (!(multi.active && multi.isSpectator && !state.testMode) || _confirmActive) return;
  if (e.key === 'Escape') {
    if ($('pauseModal').style.display !== 'flex') pauseRace();
    return;
  }
  if (keyMatchesAction(e.key, 'camera') && multi.spectatorTarget) cycleCameraView();   // changer de vue (suivi seulement)
});

// ────────── CONTROLS UI (overlay tactile + remap clavier) ──────────
function releaseTouchInput() {
  for (const a in touchInput) touchInput[a] = false;
  touchAxis.steer = 0; touchAxis.drive = 0;
  document.querySelectorAll('#touchControls .touch-joy').forEach(b => {
    b.classList.remove('active');
    const t = b.querySelector('.touch-joy-thumb');
    if (t) t.style.transform = 'translate(0px,0px)';
  });
  const hb = document.getElementById('touchHandbrake');
  if (hb) hb.classList.remove('pressed');
}
function showTouchControls() {
  if (touchOverlayWanted()) {
    $('touchControls').style.display = 'block';
    document.body.classList.add('touch-controls-on');
  } else hideTouchControls();
}
function hideTouchControls() {
  $('touchControls').style.display = 'none';
  document.body.classList.remove('touch-controls-on');
  releaseTouchInput();
}
// ── Joysticks tactiles (direction + accélération) ───────────────────────
// Chaque joystick suit le doigt dans son rayon et renvoie deux axes −1..+1.
const JOY_DEADZONE = 0.12;
function _joyDz(v) { return Math.abs(v) < JOY_DEADZONE ? 0 : v; }
function wireJoystick(base, mapFn) {
  if (!base) return;
  const thumb = base.querySelector('.touch-joy-thumb');
  let pid = null, cx = 0, cy = 0, maxR = 40;
  const start = (e) => {
    pid = e.pointerId;
    const r = base.getBoundingClientRect();
    cx = r.left + r.width / 2; cy = r.top + r.height / 2;
    maxR = r.width / 2 - thumb.offsetWidth / 2;
    base.classList.add('active');
    try { base.setPointerCapture(pid); } catch (_) {}
    move(e); e.preventDefault();
  };
  const move = (e) => {
    if (e.pointerId !== pid) return;
    let dx = e.clientX - cx, dy = e.clientY - cy;
    const dist = Math.hypot(dx, dy) || 1;
    const cl = Math.min(dist, maxR);
    dx = dx / dist * cl; dy = dy / dist * cl;
    thumb.style.transform = 'translate(' + dx + 'px,' + dy + 'px)';
    mapFn(dx / maxR, dy / maxR);   // composantes normalisées −1..+1
    e.preventDefault();
  };
  const end = (e) => {
    if (pid !== null && e.pointerId !== pid) return;
    pid = null; base.classList.remove('active');
    thumb.style.transform = 'translate(0px,0px)';
    mapFn(0, 0);
  };
  base.addEventListener('pointerdown', start);
  base.addEventListener('pointermove', move);
  base.addEventListener('pointerup', end);
  base.addEventListener('pointercancel', end);
  base.addEventListener('lostpointercapture', end);
}
// Direction : axe X → gauche(+) / droite(−)  (cohérent avec steer += left)
wireJoystick($('touchJoySteer'), (nx, ny) => { touchAxis.steer = -_joyDz(nx); });
// Avancer / reculer : axe Y inversé → haut = avancer(+)
wireJoystick($('touchJoyDrive'), (nx, ny) => { touchAxis.drive = -_joyDz(ny); });

// Frein à main (maintenu)
(() => {
  const hb = $('touchHandbrake');
  if (!hb) return;
  const press = (e) => { e.preventDefault(); touchInput.handbrake = true; hb.classList.add('pressed'); try { hb.setPointerCapture(e.pointerId); } catch (_) {} };
  const rel = () => { touchInput.handbrake = false; hb.classList.remove('pressed'); };
  hb.addEventListener('pointerdown', press);
  hb.addEventListener('pointerup', rel);
  hb.addEventListener('pointercancel', rel);
  hb.addEventListener('lostpointercapture', rel);
})();

// Actions utilitaires
$$('touchCamBtn').on && $$('touchCamBtn').on('click', () => { if (typeof cycleCameraView === 'function') cycleCameraView(); });
$$('touchPauseBtn').on && $$('touchPauseBtn').on('click', () => { pauseRace(); });
$$('touchRestartBtn').on && $$('touchRestartBtn').on('click', () => { restartRaceNow(); });

// --- Remap clavier ---
function keyDisplayName(k) {
  if (k === undefined || k === null || k === '') return '—';
  const map = { ' ': 'Espace', 'arrowup': '↑', 'arrowdown': '↓', 'arrowleft': '←', 'arrowright': '→',
                'escape': 'Échap', 'enter': '⏎', 'tab': 'Tab', 'shift': 'Maj', 'control': 'Ctrl', 'alt': 'Alt' };
  if (map[k]) return map[k];
  return k.length === 1 ? k.toUpperCase() : k;
}
// Met à jour partout où des touches sont affichées (fenêtre raccourcis + aide).
function refreshShortcutLabels() {
  document.querySelectorAll('[data-keycap]').forEach(el => {
    const keys = controlBindings[el.dataset.keycap] || [];
    el.innerHTML = keys.length
      ? keys.map(k => '<kbd>' + keyDisplayName(k) + '</kbd>').join('/')
      : '<kbd>—</kbd>';
  });
}
// --- Mode tactile (pills) ---
function refreshTouchPills() {
  document.querySelectorAll('#touchModePills .pill').forEach(p => {
    p.classList.toggle('active', p.dataset.touch === touchMode);
  });
}
document.querySelectorAll('#touchModePills .pill').forEach(p => {
  p.addEventListener('click', () => {
    touchMode = p.dataset.touch;
    saveTouchMode();
    refreshTouchPills();
    if (state.testMode) showTouchControls(); else hideTouchControls();
  });
});

// Affiche les touches courantes dans la fenêtre Raccourcis et l'Aide au chargement.
refreshShortcutLabels();

// Camera view button — wired up later, after $ is defined

// ────────── INPUT ──────────
renderer.domElement.addEventListener('pointermove', (e) => {
  updateMouse(e);
  castOnTerrain();
});

renderer.domElement.addEventListener('pointerdown', (e) => {
  if (state.testMode) return;
  if (e.button === 1) return; // middle mouse = orbit
  if (state.tool === 'blocks') return;   // blocs : la souris ne sert qu'à déplacer la vue
  // Don't run tool actions while camera mode is active — left click moves the camera
  if (_cameraModeActive) return;
  // Édition seulement sur l'onglet « Éditer » (évite de sculpter par erreur depuis Créer/Jouer/Circuit)
  if (state.uiTab && state.uiTab !== 'edit') return;
  updateMouse(e);
  castOnTerrain();

  // Capture state before the gesture begins
  beginUndoTransaction();

  // Road tool: left-click on a waypoint selects it; otherwise places a new one.
  // Right-click on a waypoint deletes it.
  if (state.tool === 'road') {
    const wpIdx = castOnWaypoints();
    if (wpIdx >= 0) {
      if (e.button === 0) {
        // Select (or deselect if clicking the same one)
        state.selectedWaypoint = (state.selectedWaypoint === wpIdx) ? null : wpIdx;
        updateWaypointMarkers();
        renderWaypointMenu();
        _undoBaseline = null;   // selection is not undoable
      } else if (e.button === 2) {
        // Right click deletes
        removeWaypointAt(wpIdx);
        renderWaypointMenu();
        commitUndoTransaction();
      }
      return;
    }
    // Empty space behaviour depends on whether a waypoint is currently selected:
    //   - With selection → move that waypoint to the clicked spot
    //   - Without selection → append a new waypoint at the end (default flow)
    if (e.button === 0 && hasHit) {
      if (state.selectedWaypoint != null) {
        moveWaypointTo(state.selectedWaypoint, hit);
        renderWaypointMenu();
        commitUndoTransaction();
      } else {
        addRoadWaypoint(hit);
        renderWaypointMenu();
        commitUndoTransaction();
      }
    } else {
      _undoBaseline = null;
    }
    return;
  }

  // Object tool: dépôt/effacement EN CONTINU tant que la souris est maintenue
  // (comme sculpt). La passe continue tourne dans tick(). Gauche = poser,
  // droite = effacer. Le commit de l'undo se fait au pointerup.
  if (state.tool === 'object') {
    if (!hasHit) { _undoBaseline = null; return; }
    if (e.button === 0) spawnObjects(hit);
    else if (e.button === 2) removeNearbyObjects(hit, state.brushSize);
    state.mouseDown = e.button === 0 ? 1 : 2;
    state.lastObjPlace = { x: hit.x, z: hit.z };
    return;
  }

  state.mouseDown = e.button === 0 ? 1 : 2;
});

window.addEventListener('pointerup', (e) => {
  const wasEditing = state.mouseDown !== 0 && !state.testMode;
  const wasSculpting = state.mouseDown !== 0 && state.tool === 'sculpt';
  state.mouseDown = 0;
  state.lastObjPlace = null;
  if (wasSculpting) {
    if (roadPoints.length >= 2) rebuildRoad();
    if (objectInstances.length > 0) rebuildInstances();
  }
  // Commit the undo snapshot for sculpt/paint strokes
  if (wasEditing) commitUndoTransaction();
  // Any pointerup outside test mode is a candidate edit — mark dirty
  if (!state.testMode && state.tool !== 'blocks' && !e.target.closest?.('#startScreen, .modal-backdrop, #blocksSection')) markDirty();
});

// Wheel: adjust brush size with Alt held, otherwise let OrbitControls zoom
renderer.domElement.addEventListener('wheel', (e) => {
  if (e.altKey) {
    e.preventDefault();
    const delta = Math.sign(e.deltaY) * -0.5;
    setBrushSize(state.brushSize + delta);
  }
}, { passive: false });

// Keyboard
window.addEventListener('keydown', (e) => {
  if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;

  // Esc when paused: resume the race. Must run BEFORE the state.testMode gate
  // because pausing flips testMode off.
  if (_paused && e.key === 'Escape') {
    const open = ['optionsModal'].find(id => $(id).style.display === 'flex');
    if (open) { closeModal(open); return; }
    resumeRace();
    return;
  }

  if (state.testMode) {
    if (e.key === 'Escape') {
      // If the confirm dialog is open, Esc dismisses it instead of opening a new one
      if (_confirmActive) {
        hideConfirm(false);
        return;
      }
      // Don't intercept if another modal is already open
      const anyModalOpen = Array.from(document.querySelectorAll('.modal-backdrop'))
        .some(m => m.id !== 'confirmModal' && m.id !== 'pauseModal' && m.style.display !== 'none');
      if (anyModalOpen) return;
      pauseRace();
    }
    else if (keyMatchesAction(e.key, 'respawn')) {
      $('raceEndModal').style.display = 'none';
      if (multi.active) {
        respawnAtLastCheckpoint();
      } else {
        respawnCar();
        resetAIRace();
        if (aiState.activeCount > 0) startCountdown();
      }
    }
    return;
  }

  const k = e.key.toLowerCase();
  // Undo / Redo
  if ((e.ctrlKey || e.metaKey) && k === 'z') {
    e.preventDefault();
    if (e.shiftKey) redo(); else undo();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && k === 'y') {
    e.preventDefault();
    redo();
    return;
  }
  // Arrow keys pan the camera target
  const PAN_STEP = 2.5;
  if (e.key === 'ArrowUp')    { panCameraTarget(0, PAN_STEP);  e.preventDefault(); return; }
  if (e.key === 'ArrowDown')  { panCameraTarget(0, -PAN_STEP); e.preventDefault(); return; }
  if (e.key === 'ArrowLeft')  { panCameraTarget(PAN_STEP, 0);  e.preventDefault(); return; }
  if (e.key === 'ArrowRight') { panCameraTarget(-PAN_STEP, 0); e.preventDefault(); return; }
  const ea = editActionForKey(k);
  if (ea === 'cam_recenter') { resetCameraView(); return; }
  if (state.tool === 'blocks') {      // les outils des anciens circuits ne s'invitent pas ici
    if (e.key === 'Backspace') { e.preventDefault(); $('blocksUndo').click(); }
    return;
  }
  if (ea === 'tool_sculpt') setTool('sculpt');
  else if (ea === 'tool_paint') setTool('paint');
  else if (ea === 'tool_road') setTool('road');
  else if (ea === 'tool_object') setTool('object');
  else if (ea === 'brush_minus') setBrushSize(state.brushSize - 0.5);
  else if (ea === 'brush_plus') setBrushSize(state.brushSize + 0.5);
  else if (state.tool === 'road') {
    if (e.key === 'Backspace') { e.preventDefault(); removeLastWaypoint(); }
    else if (e.key === 'Enter') { e.preventDefault(); toggleRoadClosed(); }
  }
});

// ╔══════════════════════════════════════════════════════════════════════════╗
// ║ ZONE: UI WIRING                                                          ║
// ║ RISK MAP: see UI WIRING section at top of file                           ║
// ║ Touches: all addEventListener calls for buttons, sliders, modals         ║
// ║ Self-checks: "DOM" zone (verifies every required id is present)          ║
// ║ Use $('id') to read DOM; use $$('id').on(...) when missing-id is OK.     ║
// ║ All `function setX/getX` definitions live in this zone too.              ║
// ╚══════════════════════════════════════════════════════════════════════════╝
// ────────── UI WIRING ──────────
// Note: `$` is defined at the top of the module. Listener wiring is collected
// in wireUI() at the very end so it runs after every dependency is loaded.

// ── Onglets du panneau : Créer / Éditer / Jouer / Circuit ──
// Chaque section porte data-pane ; on n'affiche que celles de l'onglet actif.
// L'onglet « Éditer » délègue ensuite à applyToolVisibility (sous-outils).
function applyToolVisibility(t) {
  t = t || state.tool;
  $('paintSection').style.display  = t === 'paint'  ? 'block' : 'none';
  $('roadSection').style.display   = t === 'road'   ? 'block' : 'none';
  $('objectSection').style.display = t === 'object' ? 'block' : 'none';
  $('blocksSection').style.display = t === 'blocks' ? 'block' : 'none';
  $('terrainOpsSection').style.display = t === 'blocks' ? 'none' : '';
  // Le pinceau n'a pas de sens pour la route ; force inutile pour les objets.
  $('brushSection').style.display  = (t === 'road' || t === 'blocks') ? 'none'  : 'block';
  $('brushStrengthRow').style.display = t === 'object' ? 'none' : 'flex';
  // L'eau ne concerne que le sculpt (on remonte/baisse le sol autour) → visible
  // uniquement avec l'outil Sculpt.
  { const ws = $('waterSection'); if (ws) ws.style.display = (t === 'sculpt') ? 'block' : 'none'; }
  updateObjDensityRow(t);
  if (typeof syncBuilder === 'function') syncBuilder();
}
// La densité n'a de sens que pour les objets posés en GROUPE (végétation, maison…).
// Les objets « une-par-une » (def.single) la masquent (posés un seul à la fois).
function updateObjDensityRow(t) {
  t = t || state.tool;
  const def = OBJECT_DEFS[state.objectType];
  const single = !!(def && def.single);
  $('objDensityRow').style.display = (t === 'object' && !single) ? 'flex' : 'none';
}
function setPanelTab(tab) {
  state.uiTab = tab;
  document.querySelectorAll('.panel-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  document.querySelectorAll('#panel [data-pane]').forEach(el => {
    el.style.display = (el.dataset.pane === tab) ? '' : 'none';
  });
  if (tab === 'edit') applyToolVisibility(state.tool);
  else if (typeof syncBuilder === 'function') syncBuilder();
  if (tab === 'play') renderMedalPanel();   // tracé peut avoir changé → temps Auteur périmé
  // Ferme le lobby multi si on quitte l'onglet Jouer sans être en course
  try { if (tab !== 'play' && multi.active && !state.testMode) quitMulti(); } catch(e) {}
}
document.querySelectorAll('.panel-tab').forEach(b => {
  b.addEventListener('click', () => setPanelTab(b.dataset.tab));
});

function setTool(t) {
  state.tool = t;
  // Picking a tool exits camera mode (otherwise the click would still pan)
  if (_cameraModeActive) setCameraMode(false);
  document.querySelectorAll('.btn[data-tool]').forEach(b => {
    b.classList.toggle('active', b.dataset.tool === t);
  });
  // Sous-sections visibles seulement si on est sur l'onglet « Éditer ».
  if (state.uiTab === 'edit' || state.uiTab == null) applyToolVisibility(t);
  updateStatInfo();
  const c = t === 'sculpt' ? 0xf78166
         : t === 'paint'   ? 0x58a6ff
         : t === 'road'    ? 0x3fb950
         :                   0xd29922;  // object
  ringMat.color.setHex(c);
  discMat.color.setHex(c);
  if (waypointGroup) waypointGroup.visible = t === 'road';
  // Leaving the Road tool deselects any selected waypoint
  if (t !== 'road' && state.selectedWaypoint != null) {
    state.selectedWaypoint = null;
    updateWaypointMarkers();
    renderWaypointMenu();
  } else {
    renderWaypointMenu();
  }
}


document.querySelectorAll('.btn[data-tool]').forEach(b => {
  b.addEventListener('click', () => setTool(b.dataset.tool));
});

document.querySelectorAll('.btn.surface').forEach(b => {
  b.addEventListener('click', () => {
    document.querySelectorAll('.btn.surface').forEach(x => x.classList.remove('active'));
    b.classList.add('active');
    state.paintSurfaceIdx = parseInt(b.dataset.idx, 10);
    state.paintName = b.dataset.name;
    updateStatInfo();
  });
});

document.querySelectorAll('.btn.obj-type').forEach(b => {
  b.addEventListener('click', () => {
    document.querySelectorAll('.btn.obj-type').forEach(x => x.classList.remove('active'));
    b.classList.add('active');
    state.objectType = b.dataset.obj;
    updateObjDensityRow();   // densité masquée pour les objets une-par-une
    updateStatInfo();
  });
});

function setBrushSize(v) {
  v = Math.max(1, Math.min(20, v));
  state.brushSize = v;
  $('brushSize').value = v;
  $('brushSizeVal').textContent = v.toFixed(1);
}

$('brushSize').addEventListener('input', e => setBrushSize(parseFloat(e.target.value)));
$('brushStrength').addEventListener('input', e => {
  state.brushStrength = parseFloat(e.target.value);
  $('brushStrengthVal').textContent = state.brushStrength.toFixed(2);
});

// Road controls
$('roadTension').addEventListener('input', e => {
  state.roadTension = parseFloat(e.target.value);
  $('roadTensionVal').textContent = state.roadTension.toFixed(2);
  if (roadPoints.length >= 2) rebuildRoad();
});
$('roadUndo').addEventListener('click', undo);
$('roadClose').addEventListener('click', toggleRoadClosed);
$('roadClear').addEventListener('click', () => {
  if (roadPoints.length && confirm('Effacer le tracé de route ?')) clearRoad();
});

// Segment type pills (apply to last segment)
function syncSegmentPills() {
  const cur = segmentTypes.length ? segmentTypes[segmentTypes.length - 1] : 'normal';
  document.querySelectorAll('.pill[data-segt]').forEach(p => {
    p.classList.toggle('active', p.dataset.segt === cur);
  });
  // Also refresh the waypoint menu if it's open — segment type may have changed
  renderWaypointMenu();
}
document.querySelectorAll('.pill[data-segt]').forEach(p => {
  p.addEventListener('click', () => {
    if (segmentTypes.length === 0) return;
    setLastSegmentType(p.dataset.segt);
    syncSegmentPills();
  });
});

// Show / hide / refresh the "selected waypoint" mini-menu in the panel.
function renderWaypointMenu() {
  const menu = $('waypointMenu');
  if (!menu) return;
  const idx = state.selectedWaypoint;
  // Helper: pill row + hint at the top of the road section (hide when a
  // waypoint is selected — the yellow mini-menu takes over)
  const topPills = $('roadTypePills');
  const topHint  = $('roadTypeHint');
  if (idx == null || idx < 0 || idx >= roadPoints.length) {
    menu.style.display = 'none';
    if (topPills) topPills.style.display = '';
    if (topHint)  topHint.style.display  = '';
    return;
  }
  menu.style.display = 'block';
  if (topPills) topPills.style.display = 'none';
  if (topHint)  topHint.style.display  = 'none';
  $('waypointMenuIndex').textContent = '#' + (idx + 1) + ' / ' + roadPoints.length;
  // Highlight the active segment type for the segment STARTING at this waypoint
  const segIdx = Math.min(idx, segmentTypes.length - 1);
  const segType = segmentTypes[segIdx] || 'normal';
  document.querySelectorAll('.pill[data-wpsegt]').forEach(p => {
    p.classList.toggle('active', p.dataset.wpsegt === segType);
  });
}

// Wire the waypoint menu buttons
$('wpDeleteBtn').addEventListener('click', () => {
  if (state.selectedWaypoint == null) return;
  beginUndoTransaction();
  removeWaypointAt(state.selectedWaypoint);
  commitUndoTransaction();
  renderWaypointMenu();
});
$('wpInsertBtn').addEventListener('click', () => {
  if (state.selectedWaypoint == null) return;
  beginUndoTransaction();
  insertWaypointAfter(state.selectedWaypoint);
  commitUndoTransaction();
  renderWaypointMenu();
});
document.querySelectorAll('.pill[data-wpsegt]').forEach(p => {
  p.addEventListener('click', () => {
    if (state.selectedWaypoint == null || segmentTypes.length === 0) return;
    const segIdx = Math.min(state.selectedWaypoint, segmentTypes.length - 1);
    beginUndoTransaction();
    setSegmentTypeAt(segIdx, p.dataset.wpsegt);
    commitUndoTransaction();
    renderWaypointMenu();
  });
});

// Tours & barrières se règlent désormais sur l'écran pré-course (pills déléguées).
// Checkpoints = propriété de tracé → reste dans l'onglet Construction.
$('cpCount').addEventListener('input', e => {
  state.checkpointCount = parseInt(e.target.value, 10);
  $('cpCountVal').textContent = state.checkpointCount;
  rebuildCheckpointVisuals();
});
$('waterEnabled').addEventListener('change', e => {
  setWaterEnabled(e.target.checked);
  $('waterLevelRow').style.display = e.target.checked ? '' : 'none';
});
$('waterLevel').addEventListener('input', e => {
  const v = parseFloat(e.target.value);
  setWaterLevel(v);
  $('waterLevelVal').textContent = v.toFixed(1);
});

$('objDensity').addEventListener('input', e => {
  state.objectDensity = parseInt(e.target.value, 10);
  $('objDensityVal').textContent = state.objectDensity;
});

$('flattenBtn').addEventListener('click', () => {
  flattenTerrain();
  if (roadPoints.length >= 2) rebuildRoad();
  if (objectInstances.length > 0) rebuildInstances();
});
// Onglet par défaut au démarrage : Éditer.
setPanelTab('edit');

// ── Theme pills (extensible) — render from TERRAIN_THEMES object.
// Click → save preference + update active state. Generation reads
// state.terrainTheme at the moment the user hits "Circuit aléatoire".
// (Note: actual init call happens after TERRAIN_THEMES is defined further
// down — calling here would crash because TERRAIN_THEMES uses const.)
function renderThemePills() {
  const row = $('themePillRow');
  if (!row) return;
  let html = '';
  for (const [key, t] of Object.entries(TERRAIN_THEMES)) {
    if (t.hidden) continue;            // thèmes désactivés (ex. RC) non listés
    const active = key === state.terrainTheme ? ' active' : '';
    html += `<button class="pill${active}" data-theme="${key}">${t.emoji} ${t.name}</button>`;
  }
  row.innerHTML = html;
  row.querySelectorAll('[data-theme]').forEach(btn => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.theme;
      if (!TERRAIN_THEMES[key]) return;
      state.terrainTheme = key;
      state.themeMix = [key];          // le bouton « Circuit aléatoire » du panneau = thème unique
      saveTerrainTheme(key);
      row.querySelectorAll('.pill').forEach(p => p.classList.remove('active'));
      btn.classList.add('active');
    });
  });
}

// Save / Load
// ────────── SAVE / LOAD CORE ──────────
// Reconstruct per-vertex colors from the weight attributes. Colors are a
// pure function of weights × surface palette, so we don't need to persist
// them — saving them would just bloat localStorage.
function rebuildColorsFromWeights() {
  const N = vertCount;
  for (let v = 0; v < N; v++) {
    const i = v * 3;
    let r = 0, g = 0, b = 0;
    for (let s = 0; s < 3; s++) {
      const w = w1Attr.array[i + s];
      const col = SURFACES[s].color;
      r += w * col[0]; g += w * col[1]; b += w * col[2];
    }
    for (let s = 0; s < 3; s++) {
      const w = w2Attr.array[i + s];
      const col = SURFACES[3 + s].color;
      r += w * col[0]; g += w * col[1]; b += w * col[2];
    }
    colorAttr.array[i] = r;
    colorAttr.array[i+1] = g;
    colorAttr.array[i+2] = b;
  }
}

// Build the save payload. Aggressively trims size so we fit more circuits in
// localStorage (~5 MB quota):
//  - heights quantized to mm (int16 range fits ±32m terrain easily)
//  - weights quantized to 0–255 (byte precision, plenty for blending)
//  - colors NOT stored — they're a pure function of weights × palette and we
//    reconstruct them on load.
// Décors posés par le jeu : empreinte du circuit → { theme, seed }. Tant que rien n'a été
// retouché, ces deux valeurs suffisent à refaire le même décor ailleurs (lien de partage).
const _decors = new Map();
function empreinte(d) {
  let h = 5381;
  const mange = t => { for (const v of t) h = (Math.imul(h, 33) ^ v) >>> 0; };
  mange(d.heightsQ); mange(d.weights1Q); mange(d.weights2Q);
  const s = JSON.stringify([d.size, d.road.points, d.road.pads, d.road.segmentTypes, d.road.closed, d.road.width, d.road.tension, d.objects, d.water]);
  for (let i = 0; i < s.length; i++) h = (Math.imul(h, 33) ^ s.charCodeAt(i)) >>> 0;
  return h;
}
function decorValide(q) {
  return !!q && Object.prototype.hasOwnProperty.call(TERRAIN_THEMES, q.theme) && !TERRAIN_THEMES[q.theme].hidden
    && Number.isInteger(q.seed) && q.seed > 0 && q.seed <= 1e6;
}
// Même tracé + même thème + même graine = même décor, quel que soit ce qui était affiché avant.
function poserDecor(track, theme, seed) {
  _hasardLibre = Math.random;
  try { withSeed(seed, () => generateRandomCircuit({ track, themes: [theme], silent: true })); }
  finally { _hasardLibre = null; }
  // Le départ d'une course refait objets puis route, et l'un retouche un peu l'autre (terrasses des maisons) :
  // on répète jusqu'à ce que plus rien ne bouge, pour qu'essayer le circuit ne le change pas.
  for (let i = 0, avant = null, e; i < 6 && (e = empreinte(buildSaveData())) !== avant; i++) {
    avant = e;
    rebuildInstances();
    rebuildRoad();
  }
  noterDecor(theme, seed);
}
function noterDecor(theme, seed) { _decors.set(empreinte(buildSaveData()), { theme, seed }); }

function buildSaveData() {
  const N = vertCount;
  const heightsQ = new Array(N);
  for (let i = 0; i < N; i++) {
    // Round to mm (3 decimals). ×1000 keeps it integer, much shorter in JSON.
    heightsQ[i] = Math.round(posAttr.array[i*3+1] * 1000);
  }
  const w1Q = new Array(N * 3);
  const w2Q = new Array(N * 3);
  for (let i = 0; i < N * 3; i++) {
    w1Q[i] = Math.round(w1Attr.array[i] * 255);
    w2Q[i] = Math.round(w2Attr.array[i] * 255);
  }
  const data = {
    version: 5,
    size: TERRAIN_SIZE, resolution: TERRAIN_RES,
    // Compact encodings (see version 5 schema below). Older "version 4"
    // saves are still loadable thanks to the fallback in applySaveData.
    heightsQ,
    weights1Q: w1Q,
    weights2Q: w2Q,
    road: {
      points: roadPoints.map(p => p.h == null
        ? { x: +p.x.toFixed(3), z: +p.z.toFixed(3) }
        : { x: +p.x.toFixed(3), z: +p.z.toFixed(3), h: +p.h.toFixed(3) }),
      pieces: state.pieces ? state.pieces.join(' ') : undefined,
      pads: state.pads.length ? state.pads : undefined,
      segmentTypes: segmentTypes.slice(),
      closed: state.roadClosed,
      width: state.roadWidth,
      tension: state.roadTension,
      lapTarget: state.lapTarget,
      checkpointCount: state.checkpointCount,
      barriersEnabled: state.barriersEnabled,
      barrierDistance: state.barrierDistance,
    },
    objects: objectInstances.map(o => ({
      type: o.type,
      x: +o.x.toFixed(3), z: +o.z.toFixed(3),
      scale: +o.scale.toFixed(3), rotY: +o.rotY.toFixed(4),
    })),
    water: { enabled: state.water.enabled, level: +state.water.level.toFixed(3) },
    // Temps Auteur gardé seulement s'il correspond au tracé actuel.
    medals: { authorMs: validAuthorMs(), sig: validAuthorMs() != null ? state.medals.sig : null, pct: { ...state.medals.pct } },
  };
  const decor = _decors.get(empreinte(data));
  if (decor) data.decor = decor;
  return data;
}

// Forme minimale d'un circuit (fichier importé, réseau, sauvegarde) : évite
// qu'une donnée corrompue ou piégée casse la scène (NaN, types inconnus…).
function isValidCircuitData(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  if (data.size != null && !(_finite(data.size) && data.size >= 20 && data.size <= 1000)) return false;
  // Autre résolution : rejet plus bas, avec son propre message (applySaveData).
  if (data.resolution !== TERRAIN_RES) return true;
  const N = TERRAIN_RES * TERRAIN_RES;
  const heights = data.heightsQ || data.heights;
  if (heights != null && (!Array.isArray(heights) || heights.length !== N)) return false;
  for (const k of ['weights1Q', 'weights2Q', 'weights1', 'weights2', 'colors']) {
    if (data[k] != null && (!Array.isArray(data[k]) || data[k].length !== N * 3)) return false;
  }
  if (data.road != null) {
    if (typeof data.road !== 'object' || !Array.isArray(data.road.points)) return false;
    if (data.road.points.length > 500) return false;
    if (!data.road.points.every(pt => pt && _finite(pt.x) && _finite(pt.z))) return false;
  }
  if (data.objects != null && (!Array.isArray(data.objects) || data.objects.length > 20000)) return false;
  return true;
}

function applySaveData(data) {
  if (!isValidCircuitData(data)) {
    console.warn('Circuit ignoré : données invalides.');
    showInfo('Circuit illisible', "Ce circuit est endommagé ou incompatible : il n'a pas été chargé.");
    return false;
  }
  if (data.resolution !== TERRAIN_RES) {
    alert('Résolution incompatible (' + data.resolution + ' vs ' + TERRAIN_RES + ')');
    return false;
  }
  // Restore map size if different from current
  if (data.size && data.size !== TERRAIN_SIZE) setTerrainSize(data.size);

  // ── Heights ──
  // v5: heightsQ (integer mm). v4: heights (float meters).
  if (Array.isArray(data.heightsQ)) {
    for (let i = 0; i < vertCount; i++) {
      const h = data.heightsQ[i] / 1000;
      posAttr.array[i*3+1] = h;
      naturalHeights[i] = h;
    }
  } else if (Array.isArray(data.heights)) {
    for (let i = 0; i < vertCount; i++) {
      posAttr.array[i*3+1] = data.heights[i];
      naturalHeights[i] = data.heights[i];
    }
  }

  // ── Weights ──
  // v5: weights1Q + weights2Q (bytes 0–255). v4: weights1 + weights2 (floats 0–1).
  // Colors are derived from weights × palette.
  if (Array.isArray(data.weights1Q) && Array.isArray(data.weights2Q)) {
    for (let i = 0; i < w1Attr.array.length; i++) {
      w1Attr.array[i] = data.weights1Q[i] / 255;
      w2Attr.array[i] = data.weights2Q[i] / 255;
    }
    rebuildColorsFromWeights();
  } else if (Array.isArray(data.weights1) && Array.isArray(data.weights2)) {
    for (let i = 0; i < w1Attr.array.length; i++) {
      w1Attr.array[i] = data.weights1[i];
      w2Attr.array[i] = data.weights2[i];
    }
    // v4 also stored colors explicitly; use them when present, otherwise rebuild
    if (Array.isArray(data.colors)) {
      for (let i = 0; i < colorAttr.array.length; i++) colorAttr.array[i] = data.colors[i];
    } else {
      rebuildColorsFromWeights();
    }
  } else if (Array.isArray(data.colors)) {
    // Very old save with only colors: best-effort hard assignment to nearest palette
    for (let i = 0; i < colorAttr.array.length; i++) colorAttr.array[i] = data.colors[i];
    for (let v = 0; v < vertCount; v++) {
      const i = v * 3;
      const r = colorAttr.array[i], g = colorAttr.array[i+1], b = colorAttr.array[i+2];
      let best = 0, bd = Infinity;
      for (let s = 0; s < 6; s++) {
        const p = SURFACES[s].color;
        const dr = p[0]-r, dg = p[1]-g, db = p[2]-b;
        const d = dr*dr + dg*dg + db*db;
        if (d < bd) { bd = d; best = s; }
      }
      w1Attr.array[i] = w1Attr.array[i+1] = w1Attr.array[i+2] = 0;
      w2Attr.array[i] = w2Attr.array[i+1] = w2Attr.array[i+2] = 0;
      if (best < 3) w1Attr.array[i + best] = 1;
      else          w2Attr.array[i + (best - 3)] = 1;
    }
  }

  posAttr.needsUpdate = true;
  colorAttr.needsUpdate = true;
  w1Attr.needsUpdate = true;
  w2Attr.needsUpdate = true;
  geo.computeVertexNormals();

  // Road
  roadPoints.length = 0;
  segmentTypes.length = 0;
  if (data.road && Array.isArray(data.road.points)) {
    for (const p of data.road.points) {
      const v = new THREE.Vector3(p.x, 0, p.z);
      if (_finite(p.h) && Math.abs(p.h) < 200) v.h = p.h;
      roadPoints.push(v);
    }
    state.pieces = typeof data.road.pieces === 'string' ? parsePieces(data.road.pieces).slice(0, 200) : null;
    state.pads = Array.isArray(data.road.pads)
      ? data.road.pads.filter(q => q && _finite(q.x) && _finite(q.z) && _finite(q.a)).slice(0, 60).map(q => ({ x: q.x, z: q.z, a: q.a })) : [];
    state.roadClosed  = !!data.road.closed;
    if (Array.isArray(data.road.segmentTypes)) {
      for (const t of data.road.segmentTypes) {
        // Tunnels were removed — coerce any legacy 'tunnel' to 'normal'
        segmentTypes.push(t === 'tunnel' ? 'normal' : t);
      }
    }
    // Backfill: if saved before segment types existed, default to 'normal'
    const wantedSegCount = state.roadClosed
      ? roadPoints.length
      : Math.max(0, roadPoints.length - 1);
    while (segmentTypes.length < wantedSegCount) segmentTypes.push('normal');
    // Anciens circuits enregistrés en 5,5 m : élargis à l'ouverture (trop étroits pour rouler).
    const _w = _finite(data.road.width) ? data.road.width : ROAD_WIDTH;
    state.roadWidth   = _w === 5.5 ? 9 : Math.max(2, Math.min(20, _w));
    state.roadTension = data.road.tension ?? state.roadTension;
    state.lapTarget        = data.road.lapTarget        ?? state.lapTarget;
    state.checkpointCount  = data.road.checkpointCount  ?? state.checkpointCount;
    state.barriersEnabled  = !!data.road.barriersEnabled;
    // Barrier distance is fixed at 3m — ignore any legacy value in the save.
    state.barrierDistance  = 3;
    $('roadTension').value = state.roadTension;
    $('roadTensionVal').textContent = state.roadTension.toFixed(2);
    // lapTarget / barriersEnabled n'ont plus de contrôle dans l'éditeur
    // (réglés sur l'écran pré-course) ; seul cpCount reste (onglet Construction).
    $('cpCount').value = state.checkpointCount;
    $('cpCountVal').textContent = state.checkpointCount;
  } else {
    state.roadClosed = false;
  }
  rebuildRoad();
  rebuildPads();
  if (typeof syncBuilder === 'function') syncBuilder();
  if (typeof syncSegmentPills === 'function') syncSegmentPills();

  // Objects
  objectInstances.length = 0;
  if (Array.isArray(data.objects)) {
    for (const o of data.objects) {
      if (o && typeof o.type === 'string' && Object.prototype.hasOwnProperty.call(OBJECT_DEFS, o.type)
          && _finite(o.x) && _finite(o.z)) {
        objectInstances.push({ type: o.type, x: o.x, z: o.z,
          scale: _finite(o.scale) ? o.scale : 1, rotY: _finite(o.rotY) ? o.rotY : 0 });
      }
    }
  }
  rebuildInstances();

  // ── Water (level 1: toggle + sea level) ──
  // Falls back to disabled + level -0.5 if the save predates this feature
  // (so an old circuit doesn't surface water above flat ground).
  const wd = data.water || { enabled: false, level: -0.5 };
  setWaterEnabled(!!wd.enabled);
  setWaterLevel(typeof wd.level === 'number' ? wd.level : -0.5);
  const we  = $('waterEnabled');  if (we)  we.checked = state.water.enabled;
  const wl  = $('waterLevel');    if (wl)  wl.value   = state.water.level;
  const wlv = $('waterLevelVal'); if (wlv) wlv.textContent = state.water.level.toFixed(1);
  const wlr = $('waterLevelRow'); if (wlr) wlr.style.display = state.water.enabled ? '' : 'none';

  state.medals = sanitizeMedals(data.medals);
  renderMedalPanel();

  rebuildBackdrop();
  updateStatInfo();
  if (decorValide(data.decor)) noterDecor(data.decor.theme, data.decor.seed);
  return true;
}

function downloadCircuit(filename) {
  const data = buildSaveData();
  downloadCircuitData(filename, data);
}
function downloadCircuitData(filename, data) {
  const safeName = (filename || 'circuit').replace(/[^a-z0-9_\-]+/gi, '_');
  const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = safeName + '.json';
  a.click();
  URL.revokeObjectURL(a.href);
}

// ╔══════════════════════════════════════════════════════════════════════════╗
// ║ ZONE: STORAGE (disk + browser)                                           ║
// ║ RISK MAP: see STORAGE section at top of file                             ║
// ║ Touches: File System Access API, IndexedDB (folder handle),              ║
// ║          localStorage (circuits + autosave + disk index).                ║
// ║ Self-checks: "Storage" zone                                              ║
// ║ Always use isDiskMode() to branch — never assume one mode.               ║
// ╚══════════════════════════════════════════════════════════════════════════╝
// ────────── DISK STORAGE (File System Access API) ──────────
// When supported, circuits are stored as individual .json files in a folder
// the user chooses. Their thumbnails (small JPEGs) stay in localStorage as a
// lightweight index, so the "Mes circuits" page renders instantly without
// reading the disk. Heavy circuit data is fetched only when the user actually
// opens a circuit.
//
// On Firefox/Safari (no API), we fall back to the legacy localStorage-only
// behaviour. `diskAvailable()` is the source of truth.

const DISK_INDEX_KEY = 'terrain-editor:disk-index';   // localStorage: thumbnail index
const DIR_HANDLE_DB  = 'terrain-editor';              // IndexedDB name
const DIR_HANDLE_KEY = 'circuitsDir';                 // IndexedDB key

function diskAvailable() {
  return typeof window.showDirectoryPicker === 'function';
}

// Tiny IndexedDB helper for storing the folder handle across reloads
function idbGet(key) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DIR_HANDLE_DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('kv');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const tx = req.result.transaction('kv', 'readonly');
      const get = tx.objectStore('kv').get(key);
      get.onsuccess = () => resolve(get.result);
      get.onerror = () => reject(get.error);
    };
  });
}
function idbSet(key, value) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DIR_HANDLE_DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('kv');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const tx = req.result.transaction('kv', 'readwrite');
      tx.objectStore('kv').put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    };
  });
}
function idbDelete(key) {
  return new Promise((resolve) => {
    const req = indexedDB.open(DIR_HANDLE_DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('kv');
    req.onsuccess = () => {
      const tx = req.result.transaction('kv', 'readwrite');
      tx.objectStore('kv').delete(key);
      tx.oncomplete = () => resolve();
    };
    req.onerror = () => resolve();
  });
}

// In-memory cache of the user's chosen directory handle. Loaded from IndexedDB
// once at startup, refreshed when the user picks a new folder.
let _circuitsDirHandle = null;

async function loadDirHandle() {
  if (!diskAvailable()) return null;
  try {
    const h = await idbGet(DIR_HANDLE_KEY);
    if (h) _circuitsDirHandle = h;
    return _circuitsDirHandle;
  } catch (e) {
    console.warn('Could not load dir handle:', e);
    return null;
  }
}

// Ask the OS permission to read/write inside the saved folder. Browsers may
// reset permissions between sessions, so we re-request when needed.
async function ensureDirPermission(handle, mode = 'readwrite') {
  if (!handle) return false;
  try {
    const opts = { mode };
    let p = await handle.queryPermission(opts);
    if (p === 'granted') return true;
    p = await handle.requestPermission(opts);
    return p === 'granted';
  } catch (e) {
    console.warn('Permission request failed:', e);
    return false;
  }
}

// Prompt the user to pick a folder for circuit storage. Persists the handle
// in IndexedDB so it survives reloads.
async function pickCircuitsFolder() {
  if (!diskAvailable()) {
    showInfo(
      'Stockage disque non disponible',
      'Ton navigateur ne permet pas de choisir un dossier (besoin de Chrome, Edge, Brave ou Opera). Les circuits seront stockés dans la mémoire du navigateur à la place.'
    );
    return false;
  }
  try {
    const handle = await window.showDirectoryPicker({
      id: 'terrain-editor-circuits',
      mode: 'readwrite',
      startIn: 'documents',
    });
    if (!handle) return false;
    const ok = await ensureDirPermission(handle, 'readwrite');
    if (!ok) {
      showInfo(
        'Permission refusée',
        'Sans autorisation d\'écrire dans le dossier, les circuits ne pourront pas y être sauvegardés.'
      );
      return false;
    }
    _circuitsDirHandle = handle;
    await idbSet(DIR_HANDLE_KEY, handle);
    return true;
  } catch (e) {
    // User cancelled the picker — silent
    return false;
  }
}

async function clearCircuitsFolder() {
  _circuitsDirHandle = null;
  await idbDelete(DIR_HANDLE_KEY);
}

// Sanitize a circuit name to a filesystem-friendly filename
function nameToFilename(name) {
  return name
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120) || 'circuit';
}

async function diskWriteCircuit(name, data) {
  return diskWriteCircuitFile(nameToFilename(name) + '.json', data);
}
async function diskWriteCircuitFile(fname, data) {
  if (!_circuitsDirHandle) throw new Error('no folder configured');
  const ok = await ensureDirPermission(_circuitsDirHandle, 'readwrite');
  if (!ok) throw new Error('permission denied');
  const fileHandle = await _circuitsDirHandle.getFileHandle(fname, { create: true });
  const writable = await fileHandle.createWritable();
  await writable.write(JSON.stringify(data));
  await writable.close();
  return fname;
}

async function diskReadCircuit(filename) {
  if (!_circuitsDirHandle) throw new Error('no folder configured');
  const ok = await ensureDirPermission(_circuitsDirHandle, 'read');
  if (!ok) throw new Error('permission denied');
  const fileHandle = await _circuitsDirHandle.getFileHandle(filename);
  const file = await fileHandle.getFile();
  const text = await file.text();
  return JSON.parse(text);
}

async function diskDeleteCircuit(filename) {
  if (!_circuitsDirHandle) return;
  try {
    const ok = await ensureDirPermission(_circuitsDirHandle, 'readwrite');
    if (!ok) return;
    await _circuitsDirHandle.removeEntry(filename);
  } catch (e) {
    console.warn('Failed to delete file:', e);
  }
}

async function diskRenameCircuit(oldFilename, newName) {
  if (!_circuitsDirHandle) throw new Error('no folder configured');
  const data = await diskReadCircuit(oldFilename);
  const newFname = await diskWriteCircuit(newName, data);
  if (newFname !== oldFilename) {
    await diskDeleteCircuit(oldFilename);
  }
  return newFname;
}

// Disk-mode "index" stored in localStorage: just id, name, date, thumbnail,
// best lap. Everything else is on disk. This keeps the list page fast and
// removes the size limit on circuit data.
function loadDiskIndex() {
  try {
    const raw = localStorage.getItem(DISK_INDEX_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch (e) {
    return [];
  }
}
function writeDiskIndex(index) {
  try {
    localStorage.setItem(DISK_INDEX_KEY, JSON.stringify(index));
    return true;
  } catch (e) {
    // Even the thumbnail index won't fit — strip thumbs and retry
    const stripped = index.map(c => ({ ...c, thumb: null }));
    try {
      localStorage.setItem(DISK_INDEX_KEY, JSON.stringify(stripped));
      for (let i = 0; i < index.length; i++) index[i].thumb = null;
      return true;
    } catch (e2) {
      return false;
    }
  }
}

// ────────── LOCALSTORAGE (BROWSER SAVES) ──────────
const STORAGE_KEY = 'terrain-editor:circuits';
const AUTOSAVE_KEY = 'terrain-editor:autosave';
const AUTOSAVE_INTERVAL_MS = 60 * 1000;  // Save every minute while editing

// In-memory autosave tracking
let _autosaveTimer = null;
let _autosaveDirty = false;
let _autosaveLastSize = 0;

// Mark the current scene as dirty so the next tick will autosave
function markDirty() { _autosaveDirty = true; }

// Persist the current editor state to a single localStorage slot. Cheap and
// silent — we never bother the user with a prompt for this.
function autosaveTick() {
  if (isCampaignId(state.currentCircuitId)) return;   // circuit officiel : rien à sauver
  if (state.testMode) return;          // don't autosave during a race
  if (!_autosaveDirty) return;
  // Only autosave if there's actually content (skip empty initial state)
  if (roadPoints.length === 0 && objectInstances.length === 0) {
    // Still note the dirty flag is cleared so we don't keep checking
    _autosaveDirty = false;
    return;
  }
  try {
    const data = buildSaveData();
    const payload = JSON.stringify({
      at: Date.now(),
      name: state.currentCircuitId ? null : '(brouillon non sauvegardé)',
      circuitId: state.currentCircuitId || null,
      data,
    });
    localStorage.setItem(AUTOSAVE_KEY, payload);
    _autosaveLastSize = payload.length;
    _autosaveDirty = false;
  } catch (e) {
    // Quota or any other write error — silent, autosave is best-effort
    console.warn('Autosave failed:', e);
  }
}

function loadAutosave() {
  try {
    const raw = localStorage.getItem(AUTOSAVE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (e) { return null; }
}
function clearAutosave() {
  try { localStorage.removeItem(AUTOSAVE_KEY); } catch (e) {}
}

// Start the recurring autosave loop
function startAutosaveLoop() {
  if (_autosaveTimer) return;
  _autosaveTimer = setInterval(autosaveTick, AUTOSAVE_INTERVAL_MS);
  // Also save when the user is about to leave the page
  window.addEventListener('beforeunload', autosaveTick);
}
startAutosaveLoop();

// Convert a single circuit-data payload from the old v4 format (raw floats +
// explicit colors) to the compact v5 format (quantized ints, colors implied).
function migrateCircuitDataV4toV5(d) {
  if (!d || d.version !== 4) return d;
  const out = { ...d, version: 5 };
  if (Array.isArray(d.heights)) {
    out.heightsQ = new Array(d.heights.length);
    for (let i = 0; i < d.heights.length; i++) {
      out.heightsQ[i] = Math.round(d.heights[i] * 1000);
    }
    delete out.heights;
  }
  if (Array.isArray(d.weights1)) {
    out.weights1Q = new Array(d.weights1.length);
    for (let i = 0; i < d.weights1.length; i++) {
      out.weights1Q[i] = Math.round(d.weights1[i] * 255);
    }
    delete out.weights1;
  }
  if (Array.isArray(d.weights2)) {
    out.weights2Q = new Array(d.weights2.length);
    for (let i = 0; i < d.weights2.length; i++) {
      out.weights2Q[i] = Math.round(d.weights2[i] * 255);
    }
    delete out.weights2;
  }
  // Colors are now derived from weights; drop the redundant payload.
  delete out.colors;
  return out;
}

function loadStoredCircuits() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const circuits = JSON.parse(raw);
    // Migrate legacy entries to compact format on first read. This dramatically
    // shrinks localStorage usage for users who had v4 circuits saved.
    let migrated = false;
    for (const c of circuits) {
      if (c.data && c.data.version === 4) {
        c.data = migrateCircuitDataV4toV5(c.data);
        migrated = true;
      }
    }
    if (migrated) {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(circuits));
        console.info('Migrated old circuits to compact v5 format.');
      } catch (e) {
        // If it still doesn't fit, leave the in-memory version migrated;
        // we'll just have to read again next time.
      }
    }
    return circuits;
  } catch (e) {
    console.warn('Saved circuits read failed:', e);
    rescueCorruptCircuits();
    return [];
  }
}

// Liste des circuits illisible : AVANT toute nouvelle sauvegarde (qui écraserait
// tout), on met le contenu brut à l'abri — copie dans une clé de secours et,
// si la place manque, téléchargement d'un fichier. Une seule fois par session.
let _circuitsRescued = false;
function rescueCorruptCircuits() {
  if (_circuitsRescued) return;
  _circuitsRescued = true;
  let raw = null;
  try { raw = localStorage.getItem(STORAGE_KEY); } catch (_) {}
  if (!raw) return;
  const key = STORAGE_KEY + ':secours-' + Date.now();
  let kept = false;
  try { localStorage.setItem(key, raw); kept = true; } catch (_) {}
  if (!kept) {
    try {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([raw], { type: 'application/json' }));
      a.download = 'circuits-secours.json';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    } catch (_) {}
  }
  setTimeout(() => showInfo('Circuits illisibles',
    'La liste de tes circuits semble endommagée. Une copie de secours a été '
    + (kept ? 'gardée dans le navigateur.' : 'téléchargée (circuits-secours.json).')
    + ' Ne vide pas les données du site avant de nous contacter.'), 0);
}

function writeStoredCircuits(circuits) {
  // First try as-is
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(circuits));
    return true;
  } catch (e1) {
    // Quota probably hit. Strip thumbnails (the biggest non-essential payload)
    // and retry — saves the data, loses just the preview images.
    const stripped = circuits.map(c => ({ ...c, thumb: null }));
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(stripped));
      // Mutate caller's array too so the in-memory state stays consistent
      for (let i = 0; i < circuits.length; i++) circuits[i].thumb = null;
      console.warn('Quota tight — thumbnails dropped to make room.');
      return true;
    } catch (e2) {
      // Even without thumbnails it doesn't fit. Caller (saveCurrentToBrowser)
      // will auto-download the circuit and show the explanation dialog.
      console.warn('Storage quota exceeded:', e2);
      return false;
    }
  }
}

// Generate a top-down thumbnail of the current circuit, returned as a PNG
// dataURL. Used by the circuit list to give each saved circuit a visual.
// We temporarily install an orthographic camera, render the scene into an
// offscreen render target, read the pixels, and restore everything.
const _thumbRenderTarget = new THREE.WebGLRenderTarget(240, 180, {
  format: THREE.RGBAFormat,
  type: THREE.UnsignedByteType,
});
function generateThumbnail() {
  const W = 240, H = 180;
  // La miniature est TOUJOURS rendue en mode « jour », même si le circuit est
  // en cours d'édition dans une autre ambiance (nuit, coucher…). On bascule le
  // temps de la journée le temps de la capture, puis on restaure.
  const _prevTod = state.timeOfDay;
  const _swapTod = _prevTod && _prevTod !== 'jour';
  if (_swapTod) applyTimeOfDay('jour');
  // Orthographic camera looking straight down at the terrain
  const half = TERRAIN_SIZE * 0.5;
  const aspect = W / H;
  // Fit the entire terrain inside the framing
  const orthoSize = half * 1.1;
  const ortho = new THREE.OrthographicCamera(
    -orthoSize * aspect, orthoSize * aspect,
    orthoSize, -orthoSize,
    0.1, 200
  );
  ortho.position.set(0, 90, 0);
  ortho.lookAt(0, 0, 0);

  // Hide UI-only meshes (grid, waypoints, brush, checkpoints, AI cars)
  const wasGrid = grid.visible;
  const wasWp   = waypointGroup.visible;
  const wasCp   = checkpointGroup.visible;
  const wasBR   = brushRing.visible;
  const wasBD   = brushDisc.visible;
  const wasCar  = car.group.visible;
  const wasGhost = ghost.group.visible;
  const aiVis   = aiState.cars.map(a => a.group.visible);
  grid.visible = false;
  waypointGroup.visible = false;
  checkpointGroup.visible = false;
  brushRing.visible = false;
  brushDisc.visible = false;
  car.group.visible = false;
  ghost.group.visible = false;
  for (const a of aiState.cars) a.group.visible = false;

  // Fond sombre derrière le terrain (le terrain est carré, le cadre 4:3 → des
  // marges apparaissent : on les veut sombres et cohérentes avec la DA, pas blanches).
  const _prevBg = scene.background;
  scene.background = new THREE.Color(0x0d1117);

  // Render to offscreen target
  const prevTarget = renderer.getRenderTarget();
  renderer.setRenderTarget(_thumbRenderTarget);
  renderer.clear();
  renderer.render(scene, ortho);
  // Read pixels
  const pixels = new Uint8Array(W * H * 4);
  renderer.readRenderTargetPixels(_thumbRenderTarget, 0, 0, W, H, pixels);
  renderer.setRenderTarget(prevTarget);
  scene.background = _prevBg;                // restaure le ciel d'origine
  if (_swapTod) applyTimeOfDay(_prevTod);   // restaure l'ambiance d'origine

  // Restore visibility
  grid.visible = wasGrid;
  waypointGroup.visible = wasWp;
  checkpointGroup.visible = wasCp;
  brushRing.visible = wasBR;
  brushDisc.visible = wasBD;
  car.group.visible = wasCar;
  ghost.group.visible = wasGhost;
  for (let i = 0; i < aiState.cars.length; i++) {
    aiState.cars[i].group.visible = aiVis[i];
  }

  // Pixels are bottom-up. Flip into a canvas and export as dataURL.
  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const ctx = cv.getContext('2d');
  const imgData = ctx.createImageData(W, H);
  for (let y = 0; y < H; y++) {
    const srcRow = (H - 1 - y) * W * 4;
    const dstRow = y * W * 4;
    imgData.data.set(pixels.subarray(srcRow, srcRow + W * 4), dstRow);
  }
  ctx.putImageData(imgData, 0, 0);
  // JPEG is smaller and good enough for a thumbnail
  return cv.toDataURL('image/jpeg', 0.7);
}

// Auto-réparation : si un circuit a perdu sa vignette (quota localStorage saturé
// à un moment, circuit ancien, sauvegarde via un chemin sans capture…), on la
// régénère depuis la scène courante quand il est rouvert, puis on la persiste.
// Léger délai pour laisser la route/terrain se reconstruire après applySaveData.
function selfHealThumbnail(id) {
  if (!id) return;
  setTimeout(() => {
    try {
      const entry = loadUnifiedCircuits().find(c => c.id === id);
      if (!entry || entry.thumb) return;        // déjà une vignette → rien à faire
      const t = generateThumbnail();
      if (!t) return;
      if (isDiskMode()) {
        const idx = loadDiskIndex();
        const e = idx.find(c => c.id === id);
        if (e) { e.thumb = t; writeDiskIndex(idx); }
      } else {
        const circuits = loadStoredCircuits();
        const e = circuits.find(c => c.id === id);
        if (e) { e.thumb = t; writeStoredCircuits(circuits); }
      }
    } catch (_) {}
  }, 500);
}

// ╔══════════════════════════════════════════════════════════════════════════╗
// ║ ZONE: MULTIPLAYER (PeerJS P2P)                                           ║
// ╚══════════════════════════════════════════════════════════════════════════╝

// ── Multi : choix « créer / rejoindre », salon et réseau ──
const MULTI_CODE_RE = /^[A-HJ-NP-Z2-9]{6}$/;      // ni O/0 ni I/1
const MULTI_PEER_PREFIX = 'pleine-courbe-';       // ancien nom du jeu, à garder (sinon anciennes et nouvelles versions ne se voient plus) ; évite les collisions sur le serveur public
const MULTI_PSEUDO_KEY = 'pleine-courbe:pseudo';
const MULTI_TURN_HINT = 'Certains réseaux (4G, entreprise, école) bloquent les parties en direct : réessaie depuis une box Wi-Fi à la maison.';
const MULTI_MAX_PLAYERS = 5; // hôte inclus, spectateurs compris (l'hôte relaie tout : bande passante)
const MULTI_COLORS = [0xe74c3c, 0x3498db, 0x2ecc71, 0xf39c12, 0x9b59b6];
// Palette multi RESSERRÉE : couleurs bien distinctes (pas toute la palette solo).
const MULTI_PAINTS = [
  { name: 'Rouge',  hex: 0xe8473f }, { name: 'Orange', hex: 0xf2922e },
  { name: 'Soleil', hex: 0xf5c542 }, { name: 'Sapin',  hex: 0x2f9e63 },
  { name: 'Lagon',  hex: 0x33bcd4 }, { name: 'Azur',   hex: 0x4f8ef7 },
  { name: 'Lavande',hex: 0xa371f7 }, { name: 'Rose',   hex: 0xf06fb0 },
];

const _multiModal = { selectedCircuitId: null };

const multi = {
  active: false,
  isHost: false,
  peer: null,        // PeerJS Peer instance
  roomCode: '',
  myId: '',
  myName: '',
  myColor: 0xe74c3c,
  joined: false,     // le salon est ouvert (hôte) / le circuit a été reçu (invité)
  connections: {},   // host only: peerId → DataConnection
  hostConn: null,    // client only: DataConnection vers le host
  players: [],       // [{id, slot, name, color, carStyle, ready, racing, spectator}] — soi compris
  remotes: {},       // peerId → {group, snapA, snapB}
  circuitName: '',
  _stateTick: 0,     // accumulateur pour le throttle 20Hz
  raceStarted: false,
  isSpectator: false,
  spectatorTarget: null,
  goMs: 0,           // performance.now() au « GO »
  finishTimerEnd: 0, // Date.now() de fin de la fenêtre de 30 s ; 0 = inactive
  _endTimer: null,   // hôte : clôture de la course
  _startTimer: null, // départ différé
  _joinTimer: null,  // délai dépassé à la connexion
  _beat: null,       // battement de cœur (joueur disparu sans prévenir)
  _seen: 0,          // invité : dernier message de l'hôte
};

// ── Sécurité : tout ce qui vient du réseau (ou d'une saisie) est borné. ──
function _finite(v) { return typeof v === 'number' && Number.isFinite(v); }
function cleanName(s, max = 16) {
  return (typeof s === 'string' ? s : '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, '')
    .replace(/\s+/g, ' ').trim().slice(0, max);
}
// Code tapé ou lien collé en entier.
function cleanCode(s) {
  const str = String(s || ''), m = str.match(/salon=([^&#\s]*)/i);
  return (m ? m[1] : str).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
}
function loadPseudo() { try { return cleanName(localStorage.getItem(MULTI_PSEUDO_KEY)); } catch (_) { return ''; } }
function savePseudo(n) { try { localStorage.setItem(MULTI_PSEUDO_KEY, n); } catch (_) {} }
function validCarStyle(k) {
  return (typeof k === 'string' && Object.prototype.hasOwnProperty.call(CAR_STYLES, k)) ? k : 'classique';
}
function validColor(c, fallback) {
  return (Number.isInteger(c) && c >= 0 && c <= 0xffffff) ? c : fallback;
}
function validLaps(n, fallback) { return Number.isInteger(n) && n >= 1 && n <= 20 ? n : fallback; }
function sanitizePlayer(p, i) {
  if (!p || typeof p !== 'object') return null;
  if (typeof p.id !== 'string' || !p.id || p.id.length > 64) return null;
  const slot = Number.isInteger(p.slot) && p.slot >= 0 && p.slot < 16 ? p.slot : i;
  return {
    id: p.id,
    slot,
    name: cleanName(p.name) || 'Pilote',
    color: validColor(p.color, MULTI_COLORS[slot % MULTI_COLORS.length]),
    carStyle: validCarStyle(p.carStyle),
    look: cleanLook(p.look),
    ready: p.ready === true,
    racing: p.racing === true,
    spectator: p.spectator === true,
  };
}
// Données de circuit reçues (réseau) : JSON éventuel + validation de forme.
function parseCircuitPayload(raw) {
  try {
    if (typeof raw === 'string' && raw.length > 4e6) return null;
    const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return isValidCircuitData(data) ? data : null;
  } catch (_) { return null; }
}

// ── Écran de choix ──
function showMultiView(view, error = '') {
  $('mHome').style.display = view === 'home' ? '' : 'none';
  $('mPaneHost').style.display = view === 'host' ? '' : 'none';
  $('mPaneJoin').style.display = view === 'join' ? '' : 'none';
  $('multiBackBtn').style.visibility = view === 'home' || multi.active ? 'hidden' : 'visible';
  $('multiError').textContent = error;
  if (view === 'host') renderMultiModalHost();
}

function openMultiModal(view = 'home', code = '', error = '') {
  multi._changingCircuit = false;   // ouverture normale, pas un changement de circuit
  _multiModal.selectedCircuitId = null;
  $('multiJoinCode').value = code;
  $('multiPseudo').value = loadPseudo();
  showMultiView(view, error);
  openModal('multiModal');
  if (view === 'join' && !matchMedia('(pointer: coarse)').matches) $(code ? 'multiPseudo' : 'multiJoinCode').focus();
}

$('multiGoHost').addEventListener('click', () => showMultiView('host'));
$('multiGoJoin').addEventListener('click', () => { showMultiView('join'); $('multiJoinCode').focus(); });
$('multiBackBtn').addEventListener('click', () => showMultiView('home'));
$('multiJoinBtn').addEventListener('click', onMultiJoin);
for (const id of ['multiJoinCode', 'multiPseudo']) $(id).addEventListener('keydown', e => { if (e.key === 'Enter') onMultiJoin(); });
$('multiJoinCode').addEventListener('input', e => { e.target.value = cleanCode(e.target.value); });
// Sélecteur de circuit refermé sans rien choisir → retour au salon.
document.addEventListener('click', () => setTimeout(() => {
  if (multi.active && multi._changingCircuit && $('multiModal').style.display === 'none') {
    multi._changingCircuit = false;
    showMultiLobby();
  }
}, 0));

function renderMultiModalHost() {
  // Grille de circuits (même look que le solo) : campagne débloquée + circuits du joueur.
  const host = $('mHostView');
  if (!host) return;
  host.className = '';
  const circuits = multiCampaignEntries().concat(loadUnifiedCircuits());
  host.innerHTML = '<div class="circuits-title">Choisis le circuit</div><div class="circuit-list grid">' +
    circuits.map(c => {
      const ms = typeof c.bestLapMs === 'number' ? c.bestLapMs : c.data?.records?.bestLapMs ?? null;
      return `<div class="circuit-card" data-cid="${escapeHtml(c.id)}">
        <div class="circuit-card-thumb">${c.svg ? c.svg : c.thumb ? `<img src="${escapeHtml(c.thumb)}" alt="">` : `<div class="circuit-card-thumb-fallback">🏁</div>`}</div>
        <div class="circuit-card-body">
          <div class="circuit-card-name">${escapeHtml(c.name || 'Circuit')}</div>
          <div class="circuit-card-time-row"><span class="cc-time-label">Record</span><span class="circuit-card-time">${fmtTime(ms)}</span></div>
        </div>
        <div class="circuit-card-actions"><button class="btn-play" data-mhost="${escapeHtml(c.id)}">Choisir</button></div>
      </div>`;
    }).join('') + '</div>';
  host.querySelectorAll('.circuit-card').forEach(card =>
    card.addEventListener('click', () => openPreHost(card.dataset.cid)));
}

// Panneau de pré-salon (même flux que le solo) : circuit choisi → réglages + Créer le salon.
function openPreHost(id) {
  const c = multiCampaignEntries().concat(loadUnifiedCircuits()).find(x => x.id === id);
  if (!c) return;
  _multiModal.selectedCircuitId = id;
  const ms = typeof c.bestLapMs === 'number' ? c.bestLapMs : c.data?.records?.bestLapMs ?? null;
  const host = $('mHostView');
  host.className = 'pr-stage';
  host.innerHTML = `
    <div class="pr-topbar">
      <button class="btn pr-back" id="preHostBack">← Tous les circuits</button>
      <span class="pr-eyebrow">Salon multijoueur</span>
    </div>
    <div class="pr-track">
      ${c.svg ? c.svg : c.thumb ? `<img src="${escapeHtml(c.thumb)}" alt="Aperçu du circuit">` : `<div class="pr-track-fallback">🏁</div>`}
      <div class="pr-track-meta">
        <div class="pr-name">${escapeHtml(c.name || 'Circuit')}</div>
        <div class="pr-record">
          <span class="pr-record-label">⏱ Record</span>
          <span class="pr-record-val${ms != null ? '' : ' none'}">${ms != null ? fmtTime(ms) : '—:--.--'}</span>
        </div>
      </div>
    </div>
    <div class="pr-panel">
      ${todBandHTML()}
      <div class="race-opts">
        <div class="race-opt"><span class="race-opt-label">↩ Sens de course</span><div class="pill-row"><button class="pill${state.raceReverse ? ' active' : ''}" data-reverse="1">${state.raceReverse ? '↩ Inversé' : '→ Normal'}</button></div></div>
      </div>
    </div>
    <button class="pr-go pr-go--multi" id="multiCreateBtn"><span class="pr-go-flag"></span>${multi._changingCircuit ? 'Prendre ce circuit' : 'Créer le salon'}</button>
  `;
  $('preHostBack').addEventListener('click', renderMultiModalHost);
  $('multiCreateBtn').onclick = onMultiCreate;
}

// Nom du circuit chargé (affiché dans le salon, envoyé aux invités).
function multiCircuitName() {
  try {
    const id = state.currentCircuitId;
    if (isCampaignId(id)) return CAMPAIGN.find(c => 'camp:' + c.id === id)?.name || 'Circuit';
    const c = id && loadUnifiedCircuits().find(x => x.id === id);
    if (c && c.name) return c.name;
  } catch (_) {}
  return 'Circuit';
}
function circuitMsg(type) {
  return { type, data: JSON.stringify(buildSaveData()), tod: state.raceMoment || 'jour', name: multiCircuitName(), laps: state.lapTarget, reverse: state.raceReverse };
}

async function onMultiCreate() {
  const id = _multiModal.selectedCircuitId;
  if (!id) return;
  const official = isCampaignId(id) ? CAMPAIGN.find(x => 'camp:' + x.id === id) : null;
  const c = official || loadUnifiedCircuits().find(x => x.id === id);
  if (!c) return;
  const tod = state.raceMoment, rev = state.raceReverse;
  if (official) {
    loadCampaignCircuit(official);
  } else {
    let data;
    if (isDiskMode()) {
      try { data = await diskReadCircuit(c.file); }
      catch (e) { showInfo('Lecture impossible', `Le fichier "${c.file}" est introuvable.`); return; }
    } else {
      data = c.data;
    }
    if (!applySaveData(data)) return;
  }
  state.raceMoment = tod; state.raceReverse = rev;
  state.currentCircuitId = id;
  if (!state.roadClosed || splineSamples.length < 8) {
    showMultiView('host', "Ce circuit n'a pas de piste fermée : choisis-en un autre.");
    return;
  }
  applyTimeOfDay(state.raceMoment || 'jour');
  const changing = multi.active && multi._changingCircuit;
  multi._changingCircuit = false;
  closeModal('multiModal');
  $('startScreen').style.display = 'none';
  $('panel').style.display = 'none';
  state.playMode = true;
  if (changing) {
    multi.players.forEach(p => { p.ready = false; });
    multi.circuitName = multiCircuitName();
    broadcastMsg(circuitMsg('CIRCUIT'));
    sendRoster();
    showMultiLobby();
    return;
  }
  initMultiHost();
}

function onMultiJoin() {
  const code = cleanCode($('multiJoinCode').value);
  const name = cleanName($('multiPseudo').value);
  if (!name) { showMultiView('join', 'Choisis un pseudo.'); $('multiPseudo').focus(); return; }
  if (!MULTI_CODE_RE.test(code)) { showMultiView('join', 'Le code du salon fait 6 lettres ou chiffres (jamais O, 0, I ni 1).'); $('multiJoinCode').focus(); return; }
  savePseudo(name);
  closeModal('multiModal');
  $('startScreen').style.display = 'none';
  $('panel').style.display = 'none';
  state.playMode = true;
  initMultiClient(code);
}

// ── Salon ──
function genRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from(crypto.getRandomValues(new Uint8Array(6)), n => chars[n % chars.length]).join('');
}
const multiInviteUrl = () => location.origin + location.pathname + '?salon=' + multi.roomCode;

function broadcastMsg(msg, except) {
  for (const [id, conn] of Object.entries(multi.connections)) {
    if (id !== except) try { conn.send(msg); } catch (e) {}
  }
}
function multiSend(msg) {
  if (multi.isHost) broadcastMsg(msg);
  else if (multi.hostConn) try { multi.hostConn.send(msg); } catch (e) {}
}
function sendRoster() {
  const players = multi.players.map(({ id, slot, name, color, carStyle, look, ready, racing, spectator }) => ({ id, slot, name, color, carStyle, look, ready, racing, spectator }));
  broadcastMsg({ type: 'ROSTER', players, laps: state.lapTarget });
}
function multiStatus(text) { $('multiStatus').textContent = text; }
const multiMe = () => multi.players.find(p => p.id === multi.myId);
const multiCanStart = () => multi.isHost && multi.joined && !multi.raceStarted && multi.players.length >= 2 && multi.players.every(p => p.id === multi.myId || p.ready);

function showMultiLobby() {
  setSpectatorControls(false);
  $('cameraViewBtn').style.display = 'none';
  $('startScreen').style.display = 'none';
  $('panel').style.display = 'none';
  $('multiLobby').style.display = 'flex';
  updateLobbyUI();
}
function hideMultiLobby() { $('multiLobby').style.display = 'none'; }

function updateLobbyUI() {
  const me = multiMe(), ok = multi.joined;
  $('multiCodeRow').style.visibility = ok || !multi.isHost ? 'visible' : 'hidden';
  $('multiCode').textContent = ok || !multi.isHost ? multi.roomCode : '';
  $('multiShareBtn').style.display = navigator.share ? '' : 'none';
  $('multiLobbyBody').style.display = ok ? '' : 'none';
  $('multiLancerBtn').style.display = multi.isHost && ok ? '' : 'none';
  $('multiLancerBtn').disabled = !multiCanStart();
  $('multiChangeCircuitBtn').style.display = multi.isHost && ok ? '' : 'none';
  $('multiReadyBtn').style.display = !multi.isHost && ok && !multi.raceStarted ? '' : 'none';
  $('multiReadyBtn').textContent = me?.ready ? 'Prêt ! (annuler)' : 'Je suis prêt';
  $('multiReadyBtn').classList.toggle('on', !!me?.ready);
  updateKeepCircuitBtn();
  if (!ok) return;

  // Miniature tracée à partir de la piste chargée ici (jamais de HTML venu du réseau).
  $('multiThumb').innerHTML = splineSamples.length ? trackSVG(splineSamples) : '';
  $('multiCircName').textContent = multi.circuitName + (state.raceReverse ? ' (sens inverse)' : '');
  const laps = $('multiLapsRow');
  laps.textContent = '';
  if (multi.isHost) {
    laps.append('Tours ');
    const row = document.createElement('div');
    row.className = 'pill-row';
    laps.append(row);
    for (const n of [...new Set([1, 3, 5, state.lapTarget])].sort((a, b) => a - b)) {
      const b = document.createElement('button');
      b.className = 'pill' + (n === state.lapTarget ? ' active' : '');
      b.dataset.mlaps = n; b.textContent = n;
      b.onclick = () => { state.lapTarget = n; sendRoster(); updateLobbyUI(); };
      row.append(b);
    }
  } else laps.textContent = state.lapTarget + (state.lapTarget > 1 ? ' tours' : ' tour');

  $('multiPlayerList').replaceChildren(...multi.players.map(p => {
    const row = document.createElement('div'), dot = document.createElement('i'), name = document.createElement('span'), tag = document.createElement('em');
    row.className = 'multi-player-chip';
    dot.className = 'multi-player-dot'; dot.style.background = colorHex(p.color);
    name.textContent = p.name + (p.id === multi.myId ? ' (toi)' : '');
    const host = multi.isHost ? p.id === multi.myId : p.slot === 0;
    tag.textContent = host ? 'Hôte' : p.ready ? 'Prêt' : 'Pas prêt';
    tag.className = host || p.ready ? 'ok' : '';
    row.append(dot, name, tag);
    return row;
  }));

  const nameInput = $('multiNameInput');
  if (document.activeElement !== nameInput) nameInput.value = me?.name || multi.myName;
  $('multiCarSelect').value = loadCarConfig().style || 'classique';
  for (const el of $('multiColorRow').children) el.classList.toggle('selected', Number(el.dataset.color) === multi.myColor);

  const n = multi.players.length, waiting = multi.players.filter((p, i) => p.id !== multi.myId && p.slot !== 0 && !p.ready).length;
  multiStatus(multi.isHost
    ? (n < 2 ? 'Envoie le lien à tes potes (5 joueurs maximum).' : waiting ? `On attend que ${waiting > 1 ? waiting + ' joueurs soient prêts' : "le dernier joueur soit prêt"}.` : 'Tout le monde est prêt : lance la course !')
    : (me?.ready ? "En attente du départ donné par l'hôte." : 'Appuie sur « Je suis prêt ».'));
}

// Pseudo, voiture, couleur : changeables dans le salon.
function uniqueName(name, id) {
  const taken = new Set(multi.players.filter(p => p.id !== id).map(p => p.name));
  let n = name, i = 2;
  while (taken.has(n)) n = name.slice(0, 13) + ' ' + i++;
  return n;
}
function sendMe(change = {}) {
  const me = multiMe();
  if (!me) return;
  Object.assign(me, change, { color: multi.myColor, carStyle: validCarStyle(loadCarConfig().style), look: myLook() });
  if (multi.isHost) { me.name = uniqueName(me.name, me.id); multi.myName = me.name; sendRoster(); }
  else multiSend({ type: 'ME', name: me.name, color: me.color, carStyle: me.carStyle, look: me.look, ready: me.ready });
  updateLobbyUI();
}
function setMyCar(style, paint) {
  if (style) changerVoiture(style);
  if (paint != null) carConfig.paint = paint;
  saveCarConfig(carConfig);
  rebuildCar();
  multi.myColor = effectiveCarColor();
  sendMe();
}
$('multiCarSelect').replaceChildren(...Object.entries(CAR_STYLES).map(([k, v]) => new Option(v.name, k)));
$('multiCarSelect').addEventListener('change', e => setMyCar(e.target.value, null));
$('multiColorRow').replaceChildren(...MULTI_PAINTS.map(p => {
  const b = document.createElement('button');
  b.className = 'multi-color-swatch'; b.title = p.name; b.setAttribute('aria-label', p.name);
  b.dataset.color = p.hex; b.style.background = '#' + p.hex.toString(16).padStart(6, '0');
  b.onclick = () => setMyCar(null, p.hex);
  return b;
}));
$('multiNameInput').addEventListener('change', e => {
  const name = cleanName(e.target.value) || multi.myName;
  e.target.value = name; multi.myName = name; savePseudo(name);
  sendMe({ name });
});
$('multiReadyBtn').addEventListener('click', () => sendMe({ ready: !multiMe()?.ready }));

// Bouton « Garder ce circuit » : pour les INVITÉS qui ont reçu un circuit,
// pour l'enregistrer dans leur « Mes circuits » et le rejouer en solo plus tard.
function updateKeepCircuitBtn() {
  const btn = $('multiKeepCircuitBtn');
  btn.style.display = !multi.isHost && multi.joined && multi.sharedCircuit ? '' : 'none';
}
async function saveSharedCircuit() {
  if (!multi.sharedCircuit) return;
  const btn = $('multiKeepCircuitBtn');
  const base = multi.sharedCircuit.name || 'Circuit multi';
  const taken = new Set(loadUnifiedCircuits().map(c => c.name));
  let name = base, i = 2;
  while (taken.has(name)) name = base + ' (' + (i++) + ')';
  try {
    btn.disabled = true; btn.textContent = '…';
    await saveCurrentCircuit(name);
    updateCircuitsBadge();
    flashBanner('CIRCUIT GARDÉ', '#3fb950');
    btn.textContent = 'Circuit gardé';
  } catch (e) {
    flashBanner('ÉCHEC SAUVEGARDE', '#f78166');
    btn.disabled = false; btn.textContent = 'Garder ce circuit';
  }
}
$('multiKeepCircuitBtn').addEventListener('click', saveSharedCircuit);

$('multiCopyBtn').addEventListener('click', async () => {
  const url = multiInviteUrl(), btn = $('multiCopyBtn'), field = $('multiLinkField');
  try {
    await navigator.clipboard.writeText(url);
    btn.textContent = 'Lien copié !';
    setTimeout(() => { btn.textContent = 'Copier le lien'; }, 1800);
  } catch (_) {                                   // copie refusée : on montre le lien à copier à la main
    field.style.display = 'block'; field.value = url; field.select();
  }
});
$('multiShareBtn').addEventListener('click', () => {
  navigator.share({ title: 'Chicane', text: 'Viens faire la course ! Code du salon : ' + multi.roomCode, url: multiInviteUrl() }).catch(() => {});
});
$('multiQuitBtn').addEventListener('click', () => quitMulti());
$('multiChangeCircuitBtn').addEventListener('click', () => {
  hideMultiLobby();
  broadcastMsg({ type: 'CHANGING_CIRCUIT' });
  openMultiModal('host');
  multi._changingCircuit = true;
  $('multiBackBtn').style.visibility = 'hidden';
});

// ── Quitter / revenir au salon ──
// Sort de la course (pilote ou spectateur) sans couper la connexion.
function leaveRace() {
  clearTimeout(multi._startTimer); clearTimeout(multi._endTimer);
  multi._startTimer = multi._endTimer = null;
  multi.raceStarted = false;
  multi.isSpectator = false;
  multi.spectatorTarget = null;
  multi.finishTimerEnd = 0;
  for (const id of ['raceEndModal', 'finishCountdown', 'spectatorPanel', 'specMapCanvas', 'scoreboardWrap']) $(id).style.display = 'none';
  for (const id of Object.keys(multi.remotes)) removeRemoteCar(id);
  setSpectatorControls(false);
  if (_paused) { _paused = false; $('pauseModal').style.display = 'none'; state.testMode = true; }
  if (state.testMode) { state.playMode = true; exitTestMode(); }
  controls.enabled = true;
  if (car.group) car.group.visible = true;
}
function resetPlayers() {
  multi.players.forEach(p => { p.ready = p.racing = p.spectator = p._finished = p._gaveUp = false; });
}
function quitMulti() {
  const peer = multi.peer;
  if (!multi.isHost && multi.hostConn?.open) multiSend({ type: 'BYE' });
  if (multi.isHost) broadcastMsg({ type: 'BYE' });
  clearTimeout(multi._joinTimer); clearInterval(multi._beat);
  leaveRace();
  Object.assign(multi, { active: false, isHost: false, joined: false, peer: null, hostConn: null, connections: {}, players: [], _stateTick: 0, sharedCircuit: null, _changingCircuit: false });
  rebuildCar();   // reprend la couleur du garage
  if (peer) setTimeout(() => { try { peer.destroy(); } catch (e) {} }, 150);   // laisse partir le « BYE »
  const keep = $('multiKeepCircuitBtn'); keep.disabled = false; keep.textContent = 'Garder ce circuit';
  $('multiLinkField').style.display = 'none';
  hideMultiLobby();
  $('startScreen').style.display = 'flex';
  $('panel').style.display = 'none';
}
window.addEventListener('pagehide', () => { if (multi.active) multiSend({ type: 'BYE' }); });

// Retour au salon : bouton des résultats ; pour l'hôte en pleine course, il arrête la course.
function returnToMultiLobby() {
  const abort = multi.isHost && multi.raceStarted;
  if (!multi.isHost && multi.raceStarted) { $('raceEndModal').style.display = 'none'; return; }
  leaveRace();
  if (abort) { resetPlayers(); broadcastMsg({ type: 'LOBBY' }); sendRoster(); }
  showMultiLobby();
}
function onMsgLobby() {
  leaveRace();
  resetPlayers();
  showMultiLobby();
}

// ── Réseau ──
// Hôte = autorité : il n'accepte des invités que les types ci-dessous et
// réécrit l'id de l'émetteur (pas d'usurpation d'un autre pilote). Les
// invités n'acceptent que ce qui vient de l'hôte, après assainissement.
const MULTI_FROM_CLIENT = new Set(['JOIN', 'ME', 'STATE', 'EVENT', 'PONG', 'BYE']);
const MULTI_CLIENT_EVENTS = new Set(['lap', 'finished', 'giveup']);

function handleMultiMsg(msg, fromConn) {
  if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
  if (multi.isHost) {
    if (!fromConn || multi.connections[fromConn.peer] !== fromConn || !MULTI_FROM_CLIENT.has(msg.type)) return;
    fromConn._seen = performance.now();
    if (msg.type === 'STATE' || msg.type === 'EVENT') msg.id = fromConn.peer;
    if (msg.type === 'EVENT' && !MULTI_CLIENT_EVENTS.has(msg.evt)) return;
    if (msg.type === 'JOIN') onMsgJoin(msg, fromConn);
    else if (msg.type === 'ME') onMsgMe(msg, fromConn);
    else if (msg.type === 'STATE') onMsgState(msg, fromConn);
    else if (msg.type === 'EVENT') {
      broadcastMsg({ type: 'EVENT', evt: msg.evt, id: msg.id, lap: msg.lap, ms: msg.ms }, fromConn.peer);
      onMsgEvent(msg);
    }
    else if (msg.type === 'PONG') { if (_finite(msg.t)) fromConn._rtt = Math.max(0, Math.min(2000, performance.now() - msg.t)); }
    else if (msg.type === 'BYE') dropPlayer(fromConn.peer);
    return;
  }
  multi._seen = performance.now();
  switch (msg.type) {
    case 'PING':      multiSend({ type: 'PONG', t: msg.t }); break;
    case 'CIRCUIT':   onMsgCircuit(msg); break;
    case 'SPECTATOR': onMsgSpectator(msg); break;
    case 'CHANGING_CIRCUIT': multiStatus("L'hôte change de circuit…"); break;
    case 'LOBBY':     onMsgLobby(); break;
    case 'FULL':      joinFailed('Ce salon est plein (5 joueurs maximum).'); break;
    case 'ROSTER':    onMsgRoster(msg); break;
    case 'START':     onMsgStart(msg); break;
    case 'END':       onMsgEnd(msg); break;
    case 'STATE':     onMsgState(msg, null); break;
    case 'EVENT':     onMsgEvent(msg); break;
    case 'BYE':       hostLost(); break;
  }
}

function joinFailed(text) {
  const code = multi.roomCode;
  quitMulti();
  openMultiModal('join', code, text);
}
function hostLost() {
  if (!multi.active || multi.isHost) return;
  if (!multi.joined) return joinFailed("L'hôte n'est plus là. Demande-lui de recréer le salon.");
  quitMulti();
  showInfo('Partie terminée', "L'hôte a quitté la partie.");
}
function dropPlayer(id) {
  const conn = multi.connections[id];
  if (!conn) return;
  delete multi.connections[id];
  setTimeout(() => { try { conn.close(); } catch (e) {} }, 200);
  const p = multi.players.find(x => x.id === id);
  removeRemoteCar(id);
  if (!p) return;
  multi.players = multi.players.filter(x => x !== p);
  if (multi.spectatorTarget === id) multi.spectatorTarget = multi.players.find(x => x.racing)?.id || null;
  if (multi.raceStarted) flashBanner(p.name + ' a quitté', '#ffd060');
  sendRoster();
  if (multi.isSpectator) renderSpectatorPanel();
  updateLobbyUI();
  multiHostCheckRace();
}

function initMultiHost(tries = 0) {
  if (multi.active) return;
  if (typeof Peer === 'undefined') { openMultiModal('home', '', "Le multijoueur n'a pas pu démarrer : recharge la page."); return; }
  Object.assign(multi, { active: true, isHost: true, joined: false, roomCode: genRoomCode(), myName: loadPseudo() || 'Hôte', myColor: effectiveCarColor(), circuitName: multiCircuitName() });
  multi.myId = MULTI_PEER_PREFIX + multi.roomCode;
  multi.players = [{ id: multi.myId, slot: 0, name: multi.myName, color: multi.myColor, carStyle: validCarStyle(loadCarConfig().style), look: myLook(), ready: false, racing: false, spectator: false }];
  const peer = multi.peer = new Peer(multi.myId, { debug: 0 });
  showMultiLobby();
  multiStatus('Création du salon…');
  const fail = text => { quitMulti(); openMultiModal('home', '', text); };
  multi._joinTimer = setTimeout(() => fail('Le serveur de mise en relation ne répond pas. Vérifie ta connexion internet puis réessaie.'), 12000);

  peer.on('open', () => {
    if (multi.peer !== peer) return;
    clearTimeout(multi._joinTimer);
    multi.joined = true;
    updateLobbyUI();
  });
  peer.on('connection', conn => {
    if (multi.peer !== peer) return;
    conn.on('open', () => {
      if (multi.peer !== peer) return;
      conn._seen = performance.now();
      multi.connections[conn.peer] = conn;
      try { conn.send({ type: 'PING', t: performance.now() }); } catch (e) {}
    });
    conn.on('data', msg => { if (multi.peer === peer) handleMultiMsg(msg, conn); });
    conn.on('close', () => { if (multi.peer === peer && multi.connections[conn.peer] === conn) dropPlayer(conn.peer); });
  });
  // Téléphone mis en veille ou appli de messagerie au premier plan : on se réinscrit.
  peer.on('disconnected', () => setTimeout(() => { if (multi.peer === peer && !peer.destroyed && peer.disconnected) peer.reconnect(); }, 2000));
  peer.on('error', err => {
    if (multi.peer !== peer) return;
    if (!multi.joined) {
      if (err.type === 'unavailable-id' && tries < 3) { quitMulti(); $('startScreen').style.display = 'none'; initMultiHost(tries + 1); }
      else fail('Le serveur de mise en relation est injoignable. Vérifie ta connexion internet puis réessaie.');
    } else if (err.type === 'network' || err.type === 'server-error' || err.type === 'socket-closed') {
      multiStatus('Serveur perdu : les joueurs déjà là restent, les nouveaux ne peuvent pas entrer pour le moment.');
    }
  });
  multi._beat = setInterval(() => {
    const now = performance.now();
    for (const [id, conn] of Object.entries(multi.connections)) {
      if (now - conn._seen > 20000) dropPlayer(id);
      else try { conn.send({ type: 'PING', t: now }); } catch (e) {}
    }
  }, 2000);
}

function initMultiClient(roomCode) {
  if (multi.active) return;
  if (typeof Peer === 'undefined') { openMultiModal('join', roomCode, "Le multijoueur n'a pas pu démarrer : recharge la page."); return; }
  Object.assign(multi, { active: true, isHost: false, joined: false, roomCode, myName: loadPseudo() || 'Pilote', myColor: effectiveCarColor(), circuitName: '' });
  const peer = multi.peer = new Peer({ debug: 0 });
  showMultiLobby();
  multiStatus('Connexion au serveur…');
  let serverOk = false;
  multi._joinTimer = setTimeout(() => joinFailed(serverOk
    ? 'Délai dépassé : impossible de joindre ce salon. ' + MULTI_TURN_HINT
    : 'Le serveur de mise en relation ne répond pas. Vérifie ta connexion internet puis réessaie.'), 15000);

  peer.on('open', myId => {
    if (multi.peer !== peer || multi.hostConn) return;
    serverOk = true;
    multi.myId = myId;
    multiStatus('Connexion au salon…');
    const conn = multi.hostConn = peer.connect(MULTI_PEER_PREFIX + roomCode, { reliable: true });
    conn.on('open', () => {
      multi._seen = performance.now();
      conn.send({ type: 'JOIN', name: multi.myName, color: multi.myColor, carStyle: loadCarConfig().style, look: myLook() });
    });
    conn.on('data', msg => { if (multi.peer === peer) handleMultiMsg(msg, null); });
    conn.on('close', () => { if (multi.peer === peer) hostLost(); });
    conn.on('iceStateChanged', s => {
      if (multi.peer === peer && s === 'failed' && !multi.joined) joinFailed('La connexion directe a échoué. ' + MULTI_TURN_HINT);
    });
  });
  peer.on('error', err => {
    if (multi.peer !== peer || multi.joined) return;   // salon déjà rejoint : le serveur ne sert plus
    joinFailed(err.type === 'peer-unavailable'
      ? `Aucun salon avec le code ${roomCode}. Vérifie le code, et que ton pote a bien gardé le jeu ouvert.`
      : err.type === 'webrtc' ? 'La connexion directe a échoué. ' + MULTI_TURN_HINT
      : 'Le serveur de mise en relation est injoignable. Vérifie ta connexion internet puis réessaie.');
  });
  multi._beat = setInterval(() => { if (multi.joined && performance.now() - multi._seen > 20000) hostLost(); }, 2000);
}

function onMsgJoin(msg, fromConn) {
  if (multi.players.some(p => p.id === fromConn.peer)) return;
  if (multi.players.length >= MULTI_MAX_PLAYERS) {
    fromConn.send({ type: 'FULL' });
    setTimeout(() => dropPlayer(fromConn.peer), 1000);
    return;
  }
  const usedSlots = new Set(multi.players.map(p => p.slot));
  let slot = 0;
  while (usedSlots.has(slot)) slot++;
  const spectator = multi.raceStarted;   // course déjà lancée → il regarde, puis jouera la suivante
  // Couleur déjà prise → la première libre, pour se reconnaître en course.
  // « prise » = à l'œil : la peinture d'origine d'une voiture peut être un rouge voisin.
  const taken = c => multi.players.some(p => [16, 8, 0].reduce((d, b) => d + Math.abs((c >> b & 255) - (p.color >> b & 255)), 0) < 60);
  let color = validColor(msg.color, MULTI_COLORS[slot % MULTI_COLORS.length]);
  if (taken(color)) color = MULTI_PAINTS.find(p => !taken(p.hex))?.hex ?? color;
  const player = { id: fromConn.peer, slot, name: uniqueName(cleanName(msg.name) || 'Pilote', fromConn.peer), color, carStyle: validCarStyle(msg.carStyle), look: cleanLook(msg.look), ready: false, racing: false, spectator };
  multi.players.push(player);
  sendRoster();
  fromConn.send(circuitMsg(spectator ? 'SPECTATOR' : 'CIRCUIT'));
  if (spectator) { if (multi.isSpectator) renderSpectatorPanel(); }
  else updateLobbyUI();
}
function onMsgMe(msg, fromConn) {
  const p = multi.players.find(x => x.id === fromConn.peer);
  if (!p || multi.raceStarted) return;
  p.name = uniqueName(cleanName(msg.name) || p.name, p.id);
  p.color = validColor(msg.color, p.color);
  p.carStyle = validCarStyle(msg.carStyle);
  p.look = cleanLook(msg.look);
  p.ready = msg.ready === true;
  sendRoster();
  updateLobbyUI();
}

// Circuit reçu : appliqué à la scène locale. Renvoie false s'il est inutilisable.
function loadSharedCircuit(msg) {
  const data = parseCircuitPayload(msg.data);
  if (!data || !applySaveData(data)) { joinFailed('Le circuit envoyé par l\'hôte est illisible.'); return false; }
  state.currentCircuitId = null;
  state.raceMoment = Object.prototype.hasOwnProperty.call(TIME_OF_DAY, msg.tod) ? msg.tod : 'jour';
  state.raceReverse = msg.reverse === true;
  state.lapTarget = validLaps(msg.laps, 3);
  applyTimeOfDay(state.raceMoment);
  multi.circuitName = cleanName(msg.name, 40) || 'Circuit';
  multi.sharedCircuit = { data, name: multi.circuitName };
  clearTimeout(multi._joinTimer);
  multi.joined = true;
  return true;
}
function onMsgCircuit(msg) {
  if (multi.raceStarted || !loadSharedCircuit(msg)) return;
  const keep = $('multiKeepCircuitBtn'); keep.disabled = false; keep.textContent = 'Garder ce circuit';
  // Résultats encore affichés : on les laisse lire, le salon viendra ensuite.
  if ($('raceEndModal').style.display === 'none') showMultiLobby();
}

function onMsgRoster(msg) {
  if (!Array.isArray(msg.players)) return;
  const old = new Map(multi.players.map(p => [p.id, p]));
  multi.players = msg.players.slice(0, MULTI_MAX_PLAYERS)
    .map(sanitizePlayer).filter(Boolean)
    .map(p => { const o = old.get(p.id); return o ? Object.assign(p, { _lap: o._lap, _prog: o._prog, _finished: o._finished, _gaveUp: o._gaveUp }) : p; });
  for (const id of Object.keys(multi.remotes)) {
    if (multi.players.some(p => p.id === id)) continue;
    removeRemoteCar(id);
    if (multi.raceStarted) flashBanner((old.get(id)?.name || 'Un joueur') + ' a quitté', '#ffd060');
    if (multi.spectatorTarget === id) multi.spectatorTarget = multi.players.find(x => x.racing)?.id || null;
  }
  const me = multiMe();
  if (me) { multi.myColor = me.color; multi.myName = me.name; }
  state.lapTarget = validLaps(msg.laps, state.lapTarget);
  if (multi.isSpectator) renderSpectatorPanel();
  else updateLobbyUI();
}

// ── Départ ──
function prepareRace() {
  multi.raceStarted = true;
  multi.finishTimerEnd = 0;
  multi.players.forEach(p => { p.racing = !p.spectator; p._lap = p._prog = 0; p._finished = p._gaveUp = false; delete p._ms; });
}
// L'hôte lance : chaque invité reçoit un délai raccourci de son temps de trajet → départ commun.
function onMultiLancer() {
  if (!multi.isHost || multi.raceStarted || multi.players.length < 2) return;
  multi.players.forEach(p => { p.spectator = false; p.ready = false; });
  prepareRace();
  sendRoster();
  for (const conn of Object.values(multi.connections)) {
    try { conn.send({ type: 'START', inMs: 1000 - Math.min(900, (conn._rtt || 0) / 2), reverse: state.raceReverse, laps: state.lapTarget }); } catch (e) {}
  }
  updateLobbyUI();
  multi._startTimer = setTimeout(enterMultiRace, 1000);
}
function onMsgStart(msg) {
  if (!multi.joined) return;
  leaveRace();
  state.raceReverse = msg.reverse === true;
  state.lapTarget = validLaps(msg.laps, state.lapTarget);
  multi.players.forEach(p => { p.spectator = false; });
  prepareRace();
  showMultiLobby();
  multiStatus('Départ imminent…');
  multi._startTimer = setTimeout(enterMultiRace, _finite(msg.inMs) ? Math.min(5000, Math.max(0, msg.inMs)) : 0);
}

function enterMultiRace() {
  leaveRaceScreens();
  ghost.recording = null;
  enterTestMode(0);
  applyTimeOfDay(state.raceMoment || 'jour');   // enterTestMode sans IA force le jour
  $('rhudCircuitName').textContent = multi.circuitName;
  multi.goMs = performance.now() + 2700;
  startCountdown(() => { race.lapStartMs = multi.goMs = performance.now(); });
  $('scoreboardWrap').style.display = 'block';
  // La voiture locale doit afficher son propre numéro (slot+1) → on la reconstruit.
  rebuildCar();
  for (const id of Object.keys(multi.remotes)) removeRemoteCar(id);
  for (const p of multi.players) {
    if (p.id !== multi.myId && p.racing) createRemoteCar(p.id, p.color, p.carStyle, p.slot, p.look);
  }
  placeOnGrid();
  renderScoreboard();
}
function leaveRaceScreens() {
  hideMultiLobby();
  for (const id of ['raceEndModal', 'multiModal', 'startScreen', 'panel']) $(id).style.display = 'none';
}
// Grille de départ : deux par ligne, pour que les voitures ne soient pas empilées.
function placeOnGrid() {
  const i = multi.players.filter(p => p.racing).sort((a, b) => a.slot - b.slot).findIndex(p => p.id === multi.myId);
  if (i < 0) return;
  const fx = Math.sin(car.heading), fz = Math.cos(car.heading);
  const side = (i % 2 ? -1 : 1) * Math.min(1.3, state.roadWidth / 4), back = Math.floor(i / 2) * 2.8 + (i % 2) * 0.8;
  car.position.x += fz * side - fx * back;
  car.position.z += -fx * side - fz * back;
  car.position.y = probeGround(car.position.x, car.position.z, car.position.y).y + 0.06;
  car.spawnPos.copy(car.position);
  car.group.position.copy(car.position);
  resetCameraSmoothing();
}
$('multiLancerBtn').addEventListener('click', () => { if (multiCanStart()) onMultiLancer(); });
$('raceEndRematchBtn').addEventListener('click', onMultiLancer);

// Passage de la ligne d'arrivée (appelé par la boucle de course).
function multiFinished() {
  const ms = Math.max(0, Math.round(performance.now() - multi.goMs));
  const me = multiMe();
  if (me) { me._finished = true; me._ms = ms; }
  multiSend({ type: 'EVENT', evt: 'finished', id: multi.myId, ms });
  flashBanner('TERMINÉ ! ' + fmtTime(ms), '#3fb950');
  if (multi.isHost) multiHostCheckRace();
}

// ── Résultats ──
function showMultiResults(results) {
  leaveRace();
  hideMultiLobby();
  const pos = results.findIndex(r => r.id === multi.myId) + 1;
  const posEl = $('raceEndPos');
  posEl.classList.toggle('first', pos === 1);
  posEl.textContent = pos ? pos + (pos === 1 ? 'er' : 'e') : '🏁';
  $('raceEndSub').textContent = pos === 1 ? 'Victoire !' : pos ? 'Position finale' : 'Course terminée';
  $('raceEndTimeWrap').style.display = 'none';
  $('raceEndScoreboard').replaceChildren(...results.map((r, i) => {
    const row = document.createElement('div');
    row.className = 'score-row' + (r.id === multi.myId ? ' me' : '');
    for (const [cls, text] of [['score-pos', i + 1], ['score-color', ''], ['score-name', r.name], ['score-lap', r.ms != null ? fmtTime(r.ms) : 'pas fini']]) {
      const el = document.createElement('span');
      el.className = cls; el.textContent = text;
      if (cls === 'score-color') el.style.background = colorHex(r.color);
      row.append(el);
    }
    return row;
  }));
  for (const id of ['raceEndReplayBtn', 'raceEndReverseBtn', 'raceEndNextBtn']) $(id).style.display = 'none';
  $('raceEndLobbyBtn').style.display = '';
  $('raceEndRematchBtn').style.display = multi.isHost ? '' : 'none';
  $('raceEndRematchBtn').disabled = multi.players.length < 2;
  $('startScreen').style.display = 'none';
  $('raceEndModal').style.display = 'flex';
}
function onMsgEnd(msg) {
  if (!multi.joined || !Array.isArray(msg.results)) return;
  const results = msg.results.slice(0, MULTI_MAX_PLAYERS).filter(r => r && typeof r.id === 'string').map(r => ({
    id: r.id.slice(0, 64), name: cleanName(r.name) || 'Pilote', color: validColor(r.color, 0xffffff),
    ms: _finite(r.ms) && r.ms >= 0 && r.ms < 36e5 ? r.ms : null,
  }));
  resetPlayers();
  showMultiResults(results);
}

// ── Spectateur ──
function onMsgSpectator(msg) {
  if (!loadSharedCircuit(msg)) return;
  multi.raceStarted = true;
  multi.isSpectator = true;
  enterSpectatorMode();
  flashBanner('COURSE EN COURS', '#ffd060');
}

function enterSpectatorMode() {
  hideMultiLobby();
  for (const p of multi.players) {
    if (p.racing && !p._gaveUp && p.id !== multi.myId && !multi.remotes[p.id]) createRemoteCar(p.id, p.color, p.carStyle, p.slot, p.look);
  }
  $('spectatorPanel').style.display = 'flex';
  $('specMapCanvas').style.display = 'none';
  $('scoreboardWrap').style.display = 'block';
  if (car.group) car.group.visible = false;
  { const cvb = $('cameraViewBtn'); if (cvb) cvb.style.display = 'block'; }
  renderScoreboard();
  renderSpectatorPanel();
  const racers = multi.players.filter(p => p.racing && !p._gaveUp && p.id !== multi.myId);
  if (racers.length > 0) multi.spectatorTarget = racers[0].id;
  resetSpecCam();
}

function renderSpectatorPanel() {
  const btns = $('specPlayerBtns');
  if (!btns) return;
  const racers = multi.players.filter(p => p.racing && !p._gaveUp && p.id !== multi.myId);
  btns.innerHTML = racers.map(p => {
    const hex = '#' + p.color.toString(16).padStart(6, '0');
    const active = p.id === multi.spectatorTarget ? ' active' : '';
    return `<button class="spec-follow-btn${active}" data-pid="${escapeHtml(p.id)}" style="border-color:${hex}">
      <span style="background:${hex};width:8px;height:8px;border-radius:50%;display:inline-block;margin-right:5px;vertical-align:middle"></span>
      ${escapeHtml(p.name)}
    </button>`;
  }).join('');
  btns.querySelectorAll('.spec-follow-btn').forEach(btn => {
    btn.onclick = () => { multi.spectatorTarget = btn.dataset.pid; resetSpecCam(); const cvb = $('cameraViewBtn'); if (cvb) cvb.style.display = 'block'; renderSpectatorPanel(); };
  });
}

// Caméra spectateur : MÊME logique que la caméra de poursuite du joueur — un
// bras de caméra derrière la voiture suivie, lissé par interpolation, + visée
// devant. Plus de repositionnement brutal frame par frame (fini le tremblement).
function resetSpecCam() { resetCameraSmoothing(); }
function updateSpectatorCamera(dt) {
  const r = multi.spectatorTarget ? multi.remotes[multi.spectatorTarget] : null;
  if (!r || !r.group) return;
  // Suivi spectateur = EXACTEMENT la caméra de poursuite du joueur (suivi de
  // route, pente, look-ahead) + changement de vue via la touche / le bouton caméra.
  updateChaseCamera(dt, {
    position: r.group.position,
    heading: r._h || 0,
    pitch: r._pitch || 0,
    roll: r._roll || 0,
    velocity: r._vel || 0,
    group: r.group,
  });
}

// Caméra spectateur LIBRE : on bouge comme dans l'éditeur (orbite/pan/zoom).
// On bascule le schéma de contrôle puis on le restaure en quittant le mode.
let _specControlsOn = false;
function setSpectatorControls(on) {
  if (on === _specControlsOn) return;
  _specControlsOn = on;
  if (on) {
    controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN };
    controls.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };
    controls.minDistance = 4;
  } else {
    // Restaure le schéma de l'éditeur (clic-milieu = rotation, Shift+clic = pan).
    controls.mouseButtons = { LEFT: null, MIDDLE: THREE.MOUSE.ROTATE, RIGHT: null };
    controls.touches = { ONE: null, TWO: THREE.TOUCH.DOLLY_PAN };
    controls.minDistance = 10;
  }
}

function drawSpecMap() {
  const canvas = $('specMapCanvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const W = 160, H = 160;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = 'rgba(13,17,23,0.82)';
  ctx.fillRect(0, 0, W, H);
  const half = (TERRAIN_SIZE || 80);
  const scale = W / (half * 2);
  const cx = W / 2, cy = H / 2;
  // Road dots (optional — skip for simplicity)
  // Player dots
  for (const p of multi.players) {
    if (p.spectator) continue;
    const r = multi.remotes[p.id];
    if (!r || !r.group) continue;
    const sx = cx + r.group.position.x * scale;
    const sy = cy + r.group.position.z * scale;
    const hex = '#' + p.color.toString(16).padStart(6, '0');
    ctx.beginPath();
    ctx.arc(sx, sy, 5, 0, Math.PI * 2);
    ctx.fillStyle = hex;
    ctx.fill();
    if (p.id === multi.spectatorTarget) {
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.stroke();
    }
  }
}

$('specMapToggle').addEventListener('click', () => {
  // Mode carte LIBRE : caméra orbitale qu'on déplace à la souris/molette.
  // On centre l'orbite sur la voiture qu'on suivait (sinon ça orbite loin).
  const r = multi.spectatorTarget ? multi.remotes[multi.spectatorTarget] : null;
  if (r && r.group && controls && controls.target) controls.target.copy(r.group.position);
  multi.spectatorTarget = null;
  { const cvb = $('cameraViewBtn'); if (cvb) cvb.style.display = 'none'; }   // pas de vue en caméra libre
  resetSpecCam();
  renderSpectatorPanel();
});

function createRemoteCar(id, color, styleKey, slot, look) {
  const number = (slot != null) ? slot + 1 : null;
  const group = buildOpponent(color, Object.keys(multi.remotes).length + 1, styleKey || null, number, look);
  group.visible = false;   // visible à la première position reçue (pas de voiture au milieu du décor)
  multi.remotes[id] = { group, snapA: null, snapB: null };
}

function removeRemoteCar(id) {
  const r = multi.remotes[id];
  if (!r) return;
  scene.remove(r.group);
  delete multi.remotes[id];
}

function applyRemoteState(msg) {
  if (typeof msg.id !== 'string' || !Object.prototype.hasOwnProperty.call(multi.remotes, msg.id)) return;
  const r = multi.remotes[msg.id];
  const snap = { x: msg.x, y: msg.y, z: msg.z, h: msg.h, s: msg.s, v: msg.v, t: performance.now() };
  r.group.visible = true;
  (r.buf || (r.buf = [])).push(snap);
  if (r.buf.length > 16) r.buf.shift();
  r.snapA = r.snapB;        // conservés pour la caméra spectateur / mini-carte
  r.snapB = snap;
}

// Retard d'interpolation : on affiche les adversaires ~110 ms dans le passé, en
// n'interpolant QU'ENTRE des positions connues → fluide même avec de la gigue,
// au lieu d'extrapoler (qui dépasse puis se recale = effet élastique).
const REMOTE_DELAY_MS = 110;

function _applyRemotePose(r, x, y, z, h, v, s, dt) {
  r.group.position.set(x, y, z);
  r._h = h; r._vel = v;
  const fwdX = Math.sin(h), fwdZ = Math.cos(h);
  // Pente/roulis = 4 sondes de terrain : calculées seulement si la voiture est
  // PROCHE de la caméra, dans TOUS les modes (course, libre, suivi). La voiture
  // suivie est toujours près de la caméra → infos complètes ; les lointaines sont
  // allégées et redeviennent précises quand on s'en approche.
  const dcx = x - camera.position.x, dcz = z - camera.position.z;
  if ((dcx * dcx + dcz * dcz) < 4900) {
    const ahead  = probeGround(x + fwdX * 1.2, z + fwdZ * 1.2, y);
    const behind = probeGround(x - fwdX * 1.2, z - fwdZ * 1.2, y);
    const right  = probeGround(x + fwdZ * 0.8, z - fwdX * 0.8, y);
    const left   = probeGround(x - fwdZ * 0.8, z + fwdX * 0.8, y);
    r._pitch = Math.atan2(ahead.y - behind.y, 2.4);
    r._roll  = Math.atan2(right.y - left.y, 1.6);
  }
  const pitch = r._pitch || 0, roll = r._roll || 0;
  // Roues : spin selon la vitesse réelle + braquage réel transmis par le joueur.
  // Le drift se voit déjà : le corps pointe vers `h` pendant que la position glisse
  // sur la trajectoire réelle → exactement la pose vue sur l'écran du joueur.
  const ud = r.group.userData;
  if (ud) {
    const radius = (ud.wheelRadius || 0.37) * (r.group.scale.x || 1);
    r._wheelSpin = (r._wheelSpin || 0) + (v * dt) / (radius || 0.37);
    if (ud.wheels) for (const w of ud.wheels) w.rotation.x = r._wheelSpin;
    r._displaySteer = (r._displaySteer || 0) + (s - (r._displaySteer || 0)) * (1 - Math.exp(-dt * 16));
    if (ud.steerPivots) for (const pv of ud.steerPivots) pv.rotation.y = r._displaySteer;
  }
  r.group.quaternion.copy(
    new THREE.Quaternion().setFromEuler(new THREE.Euler(-pitch, h, roll, 'YXZ'))
  );
}

function updateRemotes(dt) {
  const renderT = performance.now() - REMOTE_DELAY_MS;
  for (const r of Object.values(multi.remotes)) {
    const buf = r.buf;
    if (!buf || buf.length === 0) continue;
    if (buf.length === 1) {
      const s0 = buf[0];
      _applyRemotePose(r, s0.x, s0.y, s0.z, s0.h, s0.v, s0.s, dt);
      continue;
    }
    // Choisit les deux snapshots encadrant l'instant de rendu (retardé).
    let a = buf[buf.length - 2], b = buf[buf.length - 1];
    if (renderT <= buf[0].t) {
      a = buf[0]; b = buf[1];
    } else if (renderT < buf[buf.length - 1].t) {
      for (let i = buf.length - 2; i >= 0; i--) {
        if (buf[i].t <= renderT) { a = buf[i]; b = buf[i + 1]; break; }
      }
    }
    const span = Math.max(1, b.t - a.t);
    // ti dans [0,1] = interpolation pure ; >1 (manque de données récentes) =
    // extrapolation bornée à +25 % pour ne jamais figer ni surréagir.
    let ti = Math.max(0, Math.min(1.25, (renderT - a.t) / span));
    const x = a.x + (b.x - a.x) * ti;
    const y = a.y + (b.y - a.y) * ti;
    const z = a.z + (b.z - a.z) * ti;
    let dh = b.h - a.h;
    while (dh >  Math.PI) dh -= 2 * Math.PI;
    while (dh < -Math.PI) dh += 2 * Math.PI;
    const h = a.h + dh * ti;
    const v = a.v + (b.v - a.v) * ti;
    const s = a.s + (b.s - a.s) * ti;
    _applyRemotePose(r, x, y, z, h, v, s, dt);
  }
}

function sendStateThrottled(dt) {
  if (!multi.active || !state.testMode) return;
  multi._stateTick += dt;
  // Émission adaptative : 20 Hz en mouvement, ~4 Hz quasi-immobile (lobby, arrêt)
  // → bien moins de trafic sans rien perdre du ressenti de course.
  const moving = Math.abs(car.velocity) > 0.3 || Math.abs(car._displaySteer || 0) > 0.02;
  if (multi._stateTick < (moving ? 0.05 : 0.25)) return;
  multi._stateTick = 0;
  const msg = {
    type: 'STATE',
    id: multi.myId,
    x: +car.position.x.toFixed(3),
    y: +car.position.y.toFixed(3),
    z: +car.position.z.toFixed(3),
    h: +car.heading.toFixed(4),
    s: +(car._displaySteer || 0).toFixed(3),   // angle RÉEL des roues avant (vrai braquage / contre-braquage en drift)
    v: +car.velocity.toFixed(2),                // vitesse → spin des roues fidèle
    l: race.active ? race.lap : 0,
    p: +getPlayerProgress().toFixed(1),         // distance parcourue → classement
  };
  multiSend(msg);
}

// Reçoit la position d'un pilote : nombres vérifiés et bornés, puis (hôte) relais.
function onMsgState(msg, fromConn) {
  const num = (v, max) => _finite(v) && Math.abs(v) <= max;
  if (typeof msg.id !== 'string' || ![msg.x, msg.y, msg.z].every(v => num(v, 2000)) || !num(msg.h, 1e5)) return;
  const clean = { type: 'STATE', id: msg.id, x: msg.x, y: msg.y, z: msg.z, h: msg.h, s: num(msg.s, 2) ? msg.s : 0, v: num(msg.v, 200) ? msg.v : 0, l: num(msg.l, 100) ? msg.l : 0, p: num(msg.p, 1e7) ? msg.p : 0 };
  const p = multi.players.find(x => x.id === clean.id);
  if (p) { p._prog = clean.p; p._lap = clean.l; }
  if (fromConn) broadcastMsg(clean, fromConn.peer);
  applyRemoteState(clean);
}

$('exportCircuitBtn').addEventListener('click', () => {
  downloadCircuitData('circuit_partage', buildSaveData());
});

$('importCircuitBtn').addEventListener('click', () => {
  $('importCircuitInput').click();
});

$('importCircuitInput').addEventListener('change', e => {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = ev => {
    try {
      const data = JSON.parse(ev.target.result);
      if (applySaveData(data)) {
        flashBanner('Circuit importé !', '#3fb950');
      }
    } catch(err) {
      alert('Fichier invalide : ' + err.message);
    }
    e.target.value = '';
  };
  reader.readAsText(file);
});

function onMsgEvent(msg) {
  const p = multi.players.find(x => x.id === msg.id);
  switch (msg.evt) {
    case 'lap':
      if (p && Number.isInteger(msg.lap) && msg.lap >= 0 && msg.lap < 1000) p._lap = msg.lap;
      break;
    case 'finished':
      if (p) { p._finished = true; p._ms = _finite(msg.ms) && msg.ms >= 0 && msg.ms < 36e5 ? msg.ms : undefined; }
      multiHostCheckRace();
      break;
    case 'giveup':
      if (p) p._gaveUp = true;
      if (msg.id !== multi.myId) removeRemoteCar(msg.id);
      multiHostCheckRace();
      break;
    case 'finishTimer':                            // durée et non heure : les horloges diffèrent
      if (!multi.isHost && _finite(msg.left)) multi.finishTimerEnd = Date.now() + Math.min(30000, Math.max(0, msg.left));
      break;
  }
  renderScoreboard();
}

// ── Fin de course multi : fenêtre de 30 s après le 1er arrivé, puis résultats ──
// Géré par l'HÔTE (autorité unique). Déclenché à chaque arrivée / abandon / départ.
function multiHostCheckRace() {
  if (!multi.isHost || !multi.raceStarted) return;
  const racers = multi.players.filter(p => p.racing);
  if (racers.every(p => p._finished || p._gaveUp)) {
    clearTimeout(multi._endTimer);
    multi._endTimer = setTimeout(multiEndRace, 1500);
  } else if (racers.some(p => p._finished) && !multi.finishTimerEnd) {
    multi.finishTimerEnd = Date.now() + 30000;
    broadcastMsg({ type: 'EVENT', evt: 'finishTimer', left: 30000 });
    multi._endTimer = setTimeout(multiEndRace, 30000);
  }
}

function multiEndRace() {
  if (!multi.isHost || !multi.raceStarted) return;
  const rank = p => p._finished ? p._ms ?? 36e5 : 36e5 + 1e7 - (p._prog || 0);
  const results = multi.players.filter(p => p.racing).sort((a, b) => rank(a) - rank(b))
    .map(p => ({ id: p.id, name: p.name, color: p.color, ms: p._finished ? p._ms ?? null : null }));
  broadcastMsg({ type: 'END', results });
  resetPlayers();
  showMultiResults(results);
  sendRoster();
}

// Invité : abandonne sa course et passe spectateur (regarde la fin).
function giveUpToSpectator() {
  if (!multi.active || multi.isSpectator) return;
  const me = multi.players.find(p => p.id === multi.myId);
  if (me) { me._gaveUp = true; me.spectator = true; }
  multiSend({ type: 'EVENT', evt: 'giveup', id: multi.myId });
  race.finished = true;
  if (car.group) car.group.visible = false;
  _paused = false;
  state.testMode = true;
  $('pauseModal').style.display = 'none';
  multi.isSpectator = true;
  enterSpectatorMode();
  if (multi.isHost) multiHostCheckRace();
}

// Petit bandeau de décompte « fin de course » (affiché chez tout le monde).
function updateFinishCountdown() {
  const el = $('finishCountdown');
  if (!el) return;
  if (multi.active && multi.finishTimerEnd) {
    const left = Math.ceil((multi.finishTimerEnd - Date.now()) / 1000);
    if (left <= 0) {
      // Fenêtre écoulée : on masque le bandeau (la clôture est gérée par l'hôte),
      // au lieu de rester bloqué sur « 0 s ».
      if (el.style.display !== 'none') el.style.display = 'none';
      return;
    }
    el.textContent = '⏱ Fin de course — ' + left + ' s';
    if (el.style.display === 'none') el.style.display = 'block';
  } else if (el.style.display !== 'none') {
    el.style.display = 'none';
  }
}

// ╔══════════════════════════════════════════════════════════════════════════╗
// ║ ZONE: UNDO / REDO                                                        ║
// ║ RISK MAP: see UNDO/REDO section at top of file                           ║
// ║ Touches: _undoStack, _redoStack, snapshots via buildSaveData             ║
// ║ Self-checks: "Undo" zone                                                 ║
// ║ Wrap every scene-changing action with begin/commit. Selection/UI changes ║
// ║ are NOT undoable (set _undoBaseline = null instead).                     ║
// ╚══════════════════════════════════════════════════════════════════════════╝
// ────────── UNDO / REDO ──────────
// Snapshot-based history: each "action" (sculpt stroke, paint stroke, waypoint
// add/remove, object placement) pushes a new full snapshot. Ctrl+Z restores
// the previous one. We keep up to MAX_HISTORY snapshots in memory (~8 MB).
const MAX_HISTORY = 20;
const _undoStack = [];
const _redoStack = [];
let _undoBaseline = null;   // snapshot BEFORE the current pending action

// Capture the current state into a serializable snapshot. Cheap-ish since
// buildSaveData() is already optimized.
function takeSnapshot() {
  try { return buildSaveData(); }
  catch (e) { return null; }
}

// Call this just BEFORE an action begins (pointerdown on the canvas in
// non-test mode). Stores the "before" state as a baseline.
function beginUndoTransaction() {
  if (state.testMode) return;
  _undoBaseline = takeSnapshot();
}

// Call this just AFTER an action ends. Pushes the baseline onto the undo
// stack (so we can revert to it), and clears the redo stack.
function commitUndoTransaction() {
  if (!_undoBaseline) return;
  _undoStack.push(_undoBaseline);
  if (_undoStack.length > MAX_HISTORY) _undoStack.shift();
  _undoBaseline = null;
  _redoStack.length = 0;
}

// Restore the most recent undo snapshot, pushing the current state to redo.
function undo() {
  if (_undoStack.length === 0) {
    flashBanner('RIEN À ANNULER', '#999');
    return;
  }
  const current = takeSnapshot();
  const prev = _undoStack.pop();
  if (current) _redoStack.push(current);
  applySaveData(prev);
  markDirty();
  flashBanner('ANNULÉ', '#58a6ff');
}
function redo() {
  if (_redoStack.length === 0) {
    flashBanner('RIEN À REFAIRE', '#999');
    return;
  }
  const current = takeSnapshot();
  const next = _redoStack.pop();
  if (current) _undoStack.push(current);
  applySaveData(next);
  markDirty();
  flashBanner('RÉTABLI', '#58a6ff');
}

// When the user has picked a circuits folder, circuits are stored as .json
// files on disk and only thumbnails + metadata stay in localStorage as a
// lightweight index. Otherwise everything stays in localStorage as before.

function isDiskMode() {
  return diskAvailable() && !!_circuitsDirHandle;
}

// Return the unified circuit list shown in the "Mes circuits" UI. In disk
// mode, this comes from the index (with thumbs but without heavy data).
function loadUnifiedCircuits() {
  if (isDiskMode()) return loadDiskIndex();
  return loadStoredCircuits();
}

// Load a circuit's full data into the editor (the index entry tells us
// where to fetch from).
async function openUnifiedCircuit(id) {
  if (isDiskMode()) {
    const idx = loadDiskIndex();
    const entry = idx.find(c => c.id === id);
    if (!entry) return false;
    try {
      const data = await diskReadCircuit(entry.file);
      // Records gardés en mémoire (pas dans applySaveData : aussi utilisé par undo/multi).
      if (!applySaveData(data)) return false;
      state.currentRecords = data.records || null;
      return true;
    } catch (e) {
      showInfo(
        'Impossible de lire le fichier',
        `Le fichier "${entry.file}" n'a pas pu être lu : ${e.message || e}. Vérifie qu'il est toujours dans le dossier des circuits.`
      );
      return false;
    }
  }
  // localStorage mode
  const c = loadStoredCircuits().find(c => c.id === id);
  if (!c) return false;
  return applySaveData(c.data);
}

async function deleteUnifiedCircuit(id) {
  if (isDiskMode()) {
    const idx = loadDiskIndex();
    const entry = idx.find(c => c.id === id);
    if (!entry) return;
    await diskDeleteCircuit(entry.file);
    const newIdx = idx.filter(c => c.id !== id);
    writeDiskIndex(newIdx);
    updateCircuitsBadge();
    renderCircuitsList();
    return;
  }
  // localStorage
  const circuits = loadStoredCircuits().filter(c => c.id !== id);
  writeStoredCircuits(circuits);
  updateCircuitsBadge();
  renderCircuitsList();
}

async function renameUnifiedCircuit(id, newName) {
  const trimmed = newName.trim();
  if (isDiskMode()) {
    const idx = loadDiskIndex();
    // Reject if name conflicts with another entry
    if (idx.some(c => c.name === trimmed && c.id !== id)) {
      alert(`Le nom "${trimmed}" est déjà utilisé.`);
      return false;
    }
    const entry = idx.find(c => c.id === id);
    if (!entry) return false;
    try {
      const newFile = await diskRenameCircuit(entry.file, trimmed);
      entry.name = trimmed;
      entry.file = newFile;
      entry.date = Date.now();
      writeDiskIndex(idx);
      return true;
    } catch (e) {
      showInfo('Renommage impossible', e.message || String(e));
      return false;
    }
  }
  // localStorage
  const circuits = loadStoredCircuits();
  if (circuits.some(c => c.name === trimmed && c.id !== id)) {
    alert(`Le nom "${trimmed}" est déjà utilisé.`);
    return false;
  }
  const idx2 = circuits.findIndex(x => x.id === id);
  if (idx2 < 0) return false;
  circuits[idx2].name = trimmed;
  circuits[idx2].date = Date.now();
  return writeStoredCircuits(circuits);
}

// Save the current editor state. In disk mode, writes JSON to the folder and
// stores only a thumbnail in localStorage. In browser mode, stores everything
// in localStorage with the legacy fallback.
async function saveCurrentCircuit(name) {
  if (isDiskMode()) {
    return await saveCurrentToDisk(name);
  }
  return saveCurrentToBrowser(name);
}

async function saveCurrentToDisk(name) {
  const data = buildSaveData();
  {
    const prev = loadDiskIndex().find(c => c.name === name);
    if (prev) { try { carryRecords(await diskReadCircuit(prev.file), data); } catch (_) {} }
  }
  let thumb = null;
  try { thumb = generateThumbnail(); } catch (e) {}
  let filename;
  try {
    filename = await diskWriteCircuit(name, data);
  } catch (e) {
    try { downloadCircuitData(name, data); } catch (_) {}
    showInfo(
      'Écriture disque impossible',
      `Le fichier n'a pas pu être enregistré dans le dossier choisi (${e.message || e}). ` +
      `Le circuit a été téléchargé en .json à la place. Tu peux choisir un autre dossier dans Options.`
    );
    return false;
  }
  const idx = loadDiskIndex();
  const existingIdx = idx.findIndex(c => c.name === name);
  const entry = {
    id: existingIdx >= 0 ? idx[existingIdx].id : 'c_' + Date.now(),
    name,
    date: Date.now(),
    file: filename,
    thumb,
    bestLapMs: data.road && data.records && data.records.bestLapMs != null
      ? data.records.bestLapMs : null,
  };
  if (existingIdx >= 0) idx[existingIdx] = entry;
  else idx.unshift(entry);
  writeDiskIndex(idx);
  state.currentCircuitId = entry.id;
  state.currentRecords = data.records || null;
  updateCircuitsBadge();
  clearAutosave(); _autosaveDirty = false;   // work is safely persisted, drop the autosave snapshot
  return true;
}

function saveCurrentToBrowser(name) {
  const data = buildSaveData();
  let thumb = null;
  try {
    thumb = generateThumbnail();
  } catch (e) {
    console.warn('Thumbnail generation failed:', e);
  }
  const circuits = loadStoredCircuits();
  // If name already exists → overwrite that slot
  const existingIdx = circuits.findIndex(c => c.name === name);
  if (existingIdx >= 0) carryRecords(circuits[existingIdx].data, data);
  const entry = {
    id: existingIdx >= 0 ? circuits[existingIdx].id : 'c_' + Date.now(),
    name: name || ('Circuit ' + new Date().toLocaleString()),
    date: Date.now(),
    thumb,
    data,
  };
  if (existingIdx >= 0) {
    circuits[existingIdx] = entry;
  } else {
    circuits.unshift(entry);
  }
  if (writeStoredCircuits(circuits)) {
    state.currentCircuitId = entry.id;
    updateCircuitsBadge();
    clearAutosave(); _autosaveDirty = false;
    // Proactively warn the user once when they're approaching the quota
    checkStorageHealthAfterSave();
    return true;
  }
  // Browser storage failed. Don't let the user lose their work: auto-download
  // a .json backup right now, then explain what happened.
  try {
    downloadCircuitData(name, data);
  } catch (e) {
    console.error('Emergency download failed:', e);
  }
  showInfo(
    'Sauvegarde dans le navigateur impossible',
    `La mémoire du navigateur est pleine. Pour ne pas perdre ton travail, le fichier "${name}.json" vient d'être téléchargé automatiquement — tu peux le réimporter plus tard. Pour libérer de la place, supprime un ou plusieurs anciens circuits depuis Mes circuits.`
  );
  return false;
}

// Show a single non-blocking notice when the user's circuits collection is
// approaching the localStorage quota. Fires at most once per session.
let _storageWarnedThisSession = false;
function checkStorageHealthAfterSave() {
  if (_storageWarnedThisSession) return;
  try {
    const raw = localStorage.getItem(STORAGE_KEY) || '';
    const usedBytes = raw.length;       // 1 char ≈ 1 byte for ASCII JSON
    // Typical localStorage limit is 5 MB, but some browsers allow 10 MB.
    // We warn when we cross 3.5 MB to leave room for one or two more circuits.
    const WARN_THRESHOLD = 3.5 * 1024 * 1024;
    if (usedBytes > WARN_THRESHOLD) {
      _storageWarnedThisSession = true;
      const usedMB = (usedBytes / (1024 * 1024)).toFixed(1);
      showInfo(
        'Espace de stockage limité',
        `Tes circuits occupent ${usedMB} Mo dans le navigateur. ` +
        `Tu approches de la limite (généralement 5 Mo). ` +
        `Pense à télécharger 📥 tes circuits importants en .json pour les archiver ailleurs, ` +
        `puis supprime les anciens depuis Mes circuits pour libérer de la place.`
      );
    }
  } catch (e) {}
}

function deleteStoredCircuit(id) {
  const circuits = loadStoredCircuits().filter(c => c.id !== id);
  writeStoredCircuits(circuits);
  updateCircuitsBadge();
  renderCircuitsList();
}

function loadStoredCircuit(id) {
  const c = loadStoredCircuits().find(c => c.id === id);
  if (!c) return false;
  return applySaveData(c.data);
}

function updateCircuitsBadge() {
  const n = loadUnifiedCircuits().length;
  const txt = n > 0 ? String(n) : '';
  const a = $('myCircuitsCount');
  const b = $('panelMyCircuitsCount');
  if (a) a.textContent = txt;
  if (b) b.textContent = txt;
}

function escapeHtml(s) {
  return String(s).replace(/[<>&'"]/g, c =>
    ({'<':'&lt;','>':'&gt;','&':'&amp;',"'":'&#39;','"':'&quot;'}[c]));
}

function fmtDate(ms) {
  const d = new Date(ms);
  if (ms == null || isNaN(d.getTime())) return '—';
  const date = d.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' });
  const time = d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  return date + ' ' + time;
}

function renderCircuitsList() {
  const circuits = loadUnifiedCircuits();
  const list = $('circuitsList');
  const mode = state.circuitsListMode || 'edit';
  // Réaffiche la barre d'actions (masquée pendant l'écran pré-course)
  const _acts = $('circuitsModalActions'); if (_acts) _acts.style.display = '';

  const titleEl = document.querySelector('#circuitsModal .modal-title');
  if (titleEl) titleEl.textContent = 'Mes circuits';
  list.className = 'circuit-list grid';

  if (circuits.length === 0) {
    list.innerHTML = `
      <div class="circuit-empty circuit-empty-play">
        <div class="circuit-empty-title">Pas encore de circuit à toi</div>
        <button class="btn-quick-race" id="mcCreateBtn">Créer mon premier circuit</button>
      </div>
    `;
    $('mcCreateBtn').addEventListener('click', () => { closeModal('circuitsModal'); $('buildBlocksBtn').click(); });
    return;
  }

  // Meilleur temps : index disque (c.bestLapMs) ou données du circuit (navigateur).
  const bestLapMs = c => typeof c.bestLapMs === 'number' ? c.bestLapMs : c.data?.records?.bestLapMs ?? null;

  list.innerHTML = circuits.map(c => {
    const ms = bestLapMs(c), pts = c.data?.road?.points;
    const map = pts && pts.length > 2 ? trackSVG(pts) : c.thumb ? `<img src="${c.thumb}" alt="" loading="lazy">` : '<div class="circuit-card-thumb-fallback">🏁</div>';
    return `
      <div class="circuit-card" data-id="${escapeHtml(c.id)}">
        <div class="circuit-card-thumb circuit-card-map">${map}</div>
        <div class="circuit-card-body">
          <div class="circuit-card-name">${escapeHtml(c.name)}</div>
          <div class="circuit-card-time-row">
            <span class="cc-time-label">MEILLEUR TEMPS</span>
            <span class="circuit-card-time${ms != null ? '' : ' none'}">${ms != null ? fmtTime(ms) : '—:--.--'}</span>
          </div>
        </div>
        <div class="circuit-card-actions">
          <button class="btn-play" data-act="play">Jouer</button>
          <button class="btn mc-edit" data-act="edit">Modifier</button>
        </div>
        <div class="mc-more">
          <button class="btn-icon" data-act="rename">Renommer</button>
          <button class="btn-icon" data-act="duplicate">Dupliquer</button>
          <button class="btn-icon" data-act="share">Partager</button>
          <button class="btn-icon" data-act="delete">Supprimer</button>
        </div>
      </div>
    `;
  }).join('');

  list.querySelectorAll('[data-id]').forEach(el => {
    const id = el.dataset.id;
    const on = (act, fn) => el.querySelector(`[data-act=${act}]`).addEventListener('click', fn);
    // Un clic sur la carte (hors boutons) : l'action de l'écran d'où l'on vient.
    el.addEventListener('click', e => {
      if (e.target.closest('button, input')) return;
      if (mode === 'play') openPreRace(id);
      else editUnifiedCircuit(id);
    });
    on('play', () => openPreRace(id));
    on('edit', () => editUnifiedCircuit(id));
    on('duplicate', async () => { await duplicateUnifiedCircuit(id); });
    on('share', e => shareUnifiedCircuit(id, e.currentTarget));
    on('delete', () => {
      const name = el.querySelector('.circuit-card-name').textContent;
      showConfirm(
        'Supprimer ce circuit ?',
        `« ${name} » et ses temps seront supprimés pour toujours.`,
        async () => { await deleteUnifiedCircuit(id); },
        'Oui, supprimer'
      );
    });
    // Renommer sur place : Entrée ou clic ailleurs valide, Échap annule.
    on('rename', () => {
      const c = loadUnifiedCircuits().find(c => c.id === id);
      const label = el.querySelector('.circuit-card-name');
      if (!c || !label) return;
      const input = document.createElement('input');
      input.className = 'cc-rename';
      input.value = c.name;
      input.maxLength = 60;
      label.replaceWith(input);
      input.focus();
      input.select();
      let done = false;
      const end = async save => {
        if (done) return;
        done = true;
        const name = input.value.trim();
        if (save && name && name !== c.name) await renameUnifiedCircuit(id, name);
        renderCircuitsList();
      };
      input.addEventListener('keydown', e => {
        e.stopPropagation();
        if (e.key === 'Enter') end(true);
        else if (e.key === 'Escape') end(false);
      });
      input.addEventListener('blur', () => end(true));
    });
  });
}

// ── Partager : un lien qui contient le circuit ──
// Celui qui l'ouvre a le circuit enregistré dans « Mes circuits ». Décor posé par le jeu : le lien
// ne porte que les blocs, le thème et la graine. Sinon tout le terrain, si ça tient ; à défaut, le fichier.
const LIEN_MAX = 6000, LIEN_SITE = 'https://mrjiop96.github.io/chicane/';
const cleLien = code => { let h = 5381; for (let i = 0; i < code.length; i++) h = (Math.imul(h, 33) ^ code.charCodeAt(i)) >>> 0; return code.length + '-' + h.toString(36); };

function circuitPourLien(nom, d) {
  if (!decorValide(d.decor) || !d.road.pieces || !d.road.closed) {
    const { records, decor, ...reste } = d;
    return { v: 1, n: nom, d: reste };
  }
  const r = d.road;
  return { v: 1, n: nom, p: r.pieces, t: d.decor.theme, g: d.decor.seed, z: d.size, l: r.lapTarget, c: r.checkpointCount,
    b: r.barriersEnabled ? 1 : 0, k: r.tension, m: d.medals };
}

// Retient de quel lien vient un circuit : le rouvrir ne le recopie pas.
function marquerLien(id, cle) {
  const liste = loadUnifiedCircuits(), c = liste.find(x => x.id === id);
  if (!c) return;
  c.lien = cle;
  if (isDiskMode()) writeDiskIndex(liste); else writeStoredCircuits(liste);
}

async function shareUnifiedCircuit(id, btn) {
  const c = loadUnifiedCircuits().find(c => c.id === id);
  if (!c) return;
  let data;
  try { data = isDiskMode() ? await diskReadCircuit(c.file) : c.data; }
  catch (e) { showInfo('Partage impossible', e.message || String(e)); return; }
  let code = null;
  try { code = await ecrireLien(circuitPourLien(c.name, data)); } catch (e) { console.warn('Lien impossible :', e); }
  if (!code || code.length > LIEN_MAX) {
    downloadCircuitData(c.name, data);
    showInfo('Trop gros pour un lien', 'Le fichier du circuit vient d\'être téléchargé : envoie-le, ton ami fera « Importer un circuit reçu ».'
      + (data.road?.pieces ? ' Pour avoir un lien : « Modifier », choisis un décor, puis enregistre.' : ''));
    return;
  }
  marquerLien(id, cleLien(code));
  const url = (window.__TAURI_INTERNALS__ ? LIEN_SITE : location.origin + location.pathname) + '#circuit=' + code;
  if (navigator.share && matchMedia('(pointer: coarse)').matches) {
    try { await navigator.share({ title: 'Chicane', text: 'Essaie mon circuit « ' + c.name + ' » !', url }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  try {
    await navigator.clipboard.writeText(url);
    btn.textContent = 'Lien copié !';
    setTimeout(() => { btn.textContent = 'Partager'; }, 1800);
  } catch (_) { showInfo('Copie ce lien', url); }
}

// Reconstruit dans la scène le circuit reçu. Renvoie false s'il est illisible.
function poserCircuitRecu(q) {
  const entier = (v, min, max, defaut) => Number.isInteger(v) && v >= min && v <= max ? v : defaut;
  if (q.d) {
    const d = q.d, r = d.road;
    if (!isValidCircuitData(d) || d.resolution !== TERRAIN_RES || !r || r.points.length < 2) return false;
    if (![d.heightsQ, d.weights1Q, d.weights2Q].every(t => Array.isArray(t) && t.every(_finite))) return false;
    r.lapTarget = entier(r.lapTarget, 1, 50, 3);
    r.checkpointCount = entier(r.checkpointCount, 3, 30, 5);
    r.tension = _finite(r.tension) && r.tension >= 0 && r.tension <= 1 ? r.tension : 0.5;
    r.segmentTypes = Array.isArray(r.segmentTypes) ? r.segmentTypes.slice(0, 500).map(t => t === 'bridge' ? 'bridge' : 'normal') : [];
    if (!applySaveData(d)) return false;
    // Ouvrir un circuit recreuse un peu le sol sous la route : on enregistre celui d'origine.
    for (let i = 0; i < vertCount; i++) posAttr.array[i*3+1] = d.heightsQ[i] / 1000;
    posAttr.needsUpdate = true;
    return true;
  }
  const blocs = typeof q.p === 'string' ? parsePieces(q.p.slice(0, 2000)).slice(0, 200) : [];
  if (blocs.length < 4 || !decorValide({ theme: q.t, seed: q.g }) || !_finite(q.z) || q.z < 80 || q.z > 1000) return false;
  setTerrainSize(q.z);
  state.roadTension = _finite(q.k) && q.k >= 0 && q.k <= 1 ? q.k : state.roadTension;
  builder.origin = null;
  const t = buildTrack(blocs, builderOrigin(), true);
  t.pieces = blocs;
  poserDecor(t, q.t, q.g);
  state.lapTarget = entier(q.l, 1, 50, 3);
  state.checkpointCount = entier(q.c, 3, 30, state.checkpointCount);
  state.barriersEnabled = !!q.b;
  state.medals = sanitizeMedals(q.m);
  return true;
}

async function recevoirCircuit() {
  const m = location.hash.match(/^#circuit=([\w-]*)/);
  if (!m) return;
  history.replaceState(null, '', location.pathname + location.search);   // un rechargement ne le redemande pas
  const rate = () => showInfo('Lien illisible', 'Ce lien de circuit est incomplet ou abîmé : demande à ton ami de te le renvoyer.');
  let q;
  try { q = await lireLien(m[1]); } catch (_) { return rate(); }
  if (!q || typeof q !== 'object' || q.v !== 1) return rate();
  const base = cleanName(q.n, 60) || 'Circuit reçu', cle = cleLien(m[1]);
  await loadDirHandle();
  const montrer = id => { state.circuitsListMode = 'play'; openPreRace(id); openModal('circuitsModal'); };
  const deja = loadUnifiedCircuits().find(c => c.lien === cle);
  if (deja) return montrer(deja.id);
  const garder = () => {
    $('loadVeilName').textContent = base;
    $('loadVeil').style.backgroundImage = '';
    $('loadVeil').style.display = 'flex';
    setTimeout(async () => {
      const brouillon = localStorage.getItem(AUTOSAVE_KEY);      // enregistrer l'efface : on le remet
      try {
        if (!poserCircuitRecu(q)) return rate();
        const pris = new Set(loadUnifiedCircuits().map(c => c.name));
        let nom = base, i = 2;
        while (pris.has(nom)) nom = base + ' (' + (i++) + ')';
        if (!await saveCurrentCircuit(nom)) return;
        const id = state.currentCircuitId;
        marquerLien(id, cle);
        montrer(id);
        flashBanner('CIRCUIT ENREGISTRÉ', '#3fb950');
      } catch (e) { console.warn('Circuit reçu illisible :', e); rate(); }
      finally {
        try { if (brouillon) localStorage.setItem(AUTOSAVE_KEY, brouillon); } catch (_) {}
        _autosaveDirty = false;
        $('loadVeil').style.display = 'none';
      }
    }, 60);
  };
  // Dossier du disque : le navigateur n'autorise l'écriture qu'après un clic.
  if (isDiskMode()) showConfirm('Circuit reçu', `« ${base} » va être ajouté à tes circuits.`, garder, 'Enregistrer');
  else garder();
}

// Open a circuit and immediately enter play (race) mode
async function playUnifiedCircuit(id) {
  const c = loadUnifiedCircuits().find(c => c.id === id);
  if (!c) return;
  let data;
  if (isDiskMode()) {
    try { data = await diskReadCircuit(c.file); }
    catch (e) {
      showInfo('Lecture impossible', `Le fichier "${c.file}" est introuvable ou inaccessible.`);
      return;
    }
  } else {
    data = c.data;
  }
  state.currentCircuitId = id;
  state.currentRecords = data.records || null;
  closeModal('circuitsModal');
  hideStartScreen();
  // Choix faits sur l'écran pré-course : applySaveData (dans enterPlayMode) les
  // réécrirait avec les valeurs sauvées du circuit → on les ré-applique après.
  const lapChoice = state.lapTarget;
  const barChoice = state.barriersEnabled;
  enterPlayMode(data, state.aiCount || 3);
  state.lapTarget = lapChoice;
  if (state.barriersEnabled !== barChoice) {
    state.barriersEnabled = barChoice;
    rebuildBarriers();
  }
  selfHealThumbnail(id);
}

// Panneau de pré-course (façon Mario Kart) : on a cliqué un circuit, on règle
// la course (moment, IA, difficulté, sens) puis on lance avec GO.
function openPreRace(id, retour = renderCircuitsList) {
  state.meteoChoisie = null;
  const c = loadUnifiedCircuits().find(x => x.id === id);
  if (!c) return;
  const ms = (typeof c.bestLapMs === 'number') ? c.bestLapMs
    : (c.data && c.data.records && c.data.records.bestLapMs != null) ? c.data.records.bestLapMs : null;
  // Médaille déjà gagnée (le temps Auteur sauvé est toujours celui du tracé enregistré).
  const _md = c.data ? sanitizeMedals(c.data.medals) : null;
  const _mt = _md ? medalTimes(_md.authorMs, _md.pct) : null;
  const myMedal = medalFromTimes(ms, _mt);
  // Pré-remplit les réglages de course avec ceux du circuit ; le joueur peut les
  // changer juste en dessous (les pills tours/barrières lisent ces valeurs).
  if (c.data && c.data.road) {
    if (c.data.road.lapTarget != null) state.lapTarget = c.data.road.lapTarget;
    state.barriersEnabled = !!c.data.road.barriersEnabled;
  }
  const titleEl = document.querySelector('#circuitsModal .modal-title');
  if (titleEl) titleEl.textContent = '🏁 Prêt à courir ?';
  // Pas d'import sur l'écran de départ : on masque la barre d'actions.
  const _acts = $('circuitsModalActions'); if (_acts) _acts.style.display = 'none';
  const list = $('circuitsList');
  if (!list) return;
  list.className = 'pr-stage';
  list.innerHTML = `
    <div class="pr-topbar">
      <button class="btn pr-back" id="preraceBack">← Tous les circuits</button>
      <span class="pr-eyebrow">Grille de départ</span>
    </div>
    <div class="pr-track">
      ${c.thumb ? `<img src="${c.thumb}" alt="Aperçu du circuit ${escapeHtml(c.name)}">` : `<div class="pr-track-fallback">🏁</div>`}
      <div class="pr-track-meta">
        <div class="pr-name">${escapeHtml(c.name)}</div>
        <div class="pr-record">
          <span class="pr-record-label">⏱ Record</span>
          <span class="pr-record-val${ms != null ? '' : ' none'}">${myMedal ? `<span class="medal-dot medal-${myMedal}" title="${MEDAL_NAME[myMedal]}"></span> ` : ''}${ms != null ? fmtTime(ms) : '—:--.--'}</span>
          ${_mt ? `<span class="pr-record-label">Auteur ${fmtTime(_mt.auteur)}</span>` : ''}
        </div>
      </div>
    </div>
    <div class="pr-panel">${todBandHTML()}${meteoBandHTML()}${raceOptsHTML()}</div>
    <button class="pr-go" id="preraceGo"><span class="pr-go-flag"></span>GO !</button>
  `;
  const back = $('preraceBack'); if (back) back.addEventListener('click', () => retour());
  const go = $('preraceGo'); if (go) go.addEventListener('click', () => playUnifiedCircuit(id));
}

// Circuit fait en blocs : la barre de blocs. Ancien circuit dessiné à la main :
// les outils de retouche (il n'a pas de blocs à montrer).
function outilDuCircuit() {
  builder.origin = null; builder.msg = '';
  if (state.pieces && state.pieces.length) setTool('blocks');
  else if (state.tool === 'blocks') setTool('sculpt');
}

// Open a circuit in the editor (build mode)
async function editUnifiedCircuit(id) {
  const ok = await openUnifiedCircuit(id);
  if (!ok) return;
  state.currentCircuitId = id;
  closeModal('circuitsModal');
  hideStartScreen();
  setPanelTab('edit');
  outilDuCircuit();
  selfHealThumbnail(id);
}

// Duplicate a circuit, asking for permission (read) and writing a new copy
async function duplicateUnifiedCircuit(id) {
  const circuits = loadUnifiedCircuits();
  const c = circuits.find(x => x.id === id);
  if (!c) return;
  // Find a unique name: "X (copie)", "X (copie 2)", ...
  const baseName = c.name + ' (copie)';
  let copyName = baseName;
  let counter = 2;
  while (circuits.some(x => x.name === copyName)) {
    copyName = baseName + ' ' + counter;
    counter++;
  }
  if (isDiskMode()) {
    // Read the source file, write a new one
    try {
      const data = await diskReadCircuit(c.file);
      if (data.records) data.records = null; // fresh records on copy
      const file = await diskWriteCircuit(copyName, data);
      const idx = loadDiskIndex();
      idx.unshift({
        id: 'c_' + Date.now(),
        name: copyName,
        date: Date.now(),
        file,
        thumb: c.thumb || null,
        bestLapMs: null,
      });
      writeDiskIndex(idx);
    } catch (e) {
      showInfo('Duplication impossible', e.message || String(e));
      return;
    }
  } else {
    // localStorage
    const all = loadStoredCircuits();
    const copy = {
      id: 'c_' + Date.now(),
      name: copyName,
      date: Date.now(),
      thumb: c.thumb || null,
      data: JSON.parse(JSON.stringify(c.data)),
    };
    if (copy.data.records) copy.data.records = null;
    all.unshift(copy);
    writeStoredCircuits(all);
  }
  renderCircuitsList();
  updateCircuitsBadge();
}

// Reset the editor to a fully blank state: empty terrain (grass), no road,
// no objects, no current circuit ID. Called from "Nouveau circuit".
function setTerrainSize(newSize) {
  if (newSize === TERRAIN_SIZE) return;
  TERRAIN_SIZE = newSize;
  // Rebuild geometry
  scene.remove(terrain);
  scene.remove(grid);
  geo.dispose();
  geo = new THREE.PlaneGeometry(TERRAIN_SIZE, TERRAIN_SIZE, TERRAIN_RES - 1, TERRAIN_RES - 1);
  geo.rotateX(-Math.PI / 2);
  const vc = geo.attributes.position.count;
  const cols = new Float32Array(vc * 3);
  const w1s  = new Float32Array(vc * 3);
  const w2s  = new Float32Array(vc * 3);
  for (let i = 0; i < vc; i++) { cols[i*3]=0.45; cols[i*3+1]=0.62; cols[i*3+2]=0.28; w1s[i*3]=1; }
  geo.setAttribute('color',    new THREE.BufferAttribute(cols, 3));
  geo.setAttribute('weights1', new THREE.BufferAttribute(w1s,  3));
  geo.setAttribute('weights2', new THREE.BufferAttribute(w2s,  3));
  naturalHeights = new Float32Array(vc);
  posAttr   = geo.attributes.position;
  colorAttr = geo.attributes.color;
  w1Attr    = geo.attributes.weights1;
  w2Attr    = geo.attributes.weights2;
  terrain = new THREE.Mesh(geo, terrainMat);
  terrain.castShadow = true;
  terrain.receiveShadow = true;
  terrain.frustumCulled = false;
  scene.add(terrain);
  grid = new THREE.GridHelper(TERRAIN_SIZE, 16, 0x2a323d, 0x1c2129);
  grid.position.y = -0.01;
  grid.material.opacity = 0.35;
  grid.material.transparent = true;
  scene.add(grid);
  // Water plane scales with terrain
  rebuildWaterGeometry();
  // Fog and camera far plane scale with map
  scene.fog = new THREE.Fog(SKY.horizon, TERRAIN_SIZE * 0.3, TERRAIN_SIZE * 2);
  camera.far = TERRAIN_SIZE * 5;
  camera.updateProjectionMatrix();
  // Re-applique l'ambiance courante → distances de brouillard / échelle des
  // étoiles cohérentes avec la nouvelle taille de map.
  if (typeof applyTimeOfDay === 'function') applyTimeOfDay(state.timeOfDay || 'jour');
}

function startBlankCircuit(mapSize) {
  _lastGenWasFigure8 = false;
  if (mapSize) setTerrainSize(mapSize);
  // Terrain back to flat grass
  resetTerrain();
  // Road + segment types cleared
  clearRoad();
  // Objects cleared
  clearObjects();
  // Race settings — keep user preferences (laps, checkpoint count, AI count)
  // since those tend to be user habits, not circuit data.
  // But clear barriers since they're tied to the deleted road.
  state.barriersEnabled = false;
  if ($('barriersEnabled')) $('barriersEnabled').checked = false;
  // Water also reset
  setWaterEnabled(false);
  setWaterLevel(-0.5);
  if ($('waterEnabled'))  $('waterEnabled').checked = false;
  if ($('waterLevel'))    $('waterLevel').value = -0.5;
  if ($('waterLevelVal')) $('waterLevelVal').textContent = '-0.5';
  if ($('waterLevelRow')) $('waterLevelRow').style.display = 'none';
  // No active saved circuit
  state.currentCircuitId = null;
  state.currentRecords = null;
  state.medals = sanitizeMedals(null);
  renderMedalPanel();
  updateCircuitsBadge();
  updateStatInfo();
}

// ────────── PROCEDURAL CIRCUIT GENERATION ──────────
// Build a complete random circuit: rolling terrain, a closed-loop road of
// 8-12 waypoints, scattered trees and rocks. Takes about 1-2 seconds end-to-end.
// ╔══════════════════════════════════════════════════════════════════════════╗
// ║ ZONE: TERRAIN THEMES                                                     ║
// ║ Chaque thème pilote la génération procédurale : hauteurs de collines,    ║
// ║ seuils de peinture par altitude (snow/stone/dirt), surface de base,      ║
// ║ palette d'objets (arbres/rochers) et options eau.                        ║
// ║ Pour ajouter un thème : déclarer une nouvelle entrée dans TERRAIN_THEMES,║
// ║ l'UI (pills) se construit automatiquement à partir de cet objet.         ║
// ║                                                                          ║
// ║ Format des seuils : un sommet du terrain à hauteur Y est peint…          ║
// ║   - snow si Y > snowH  (sinon)                                           ║
// ║   - stone si Y > stoneH                                                  ║
// ║   - dirt si Y > dirtH                                                    ║
// ║   - sinon baseSurface ('grass' ou 'sand')                                ║
// ║ Mettre snowH/stoneH/dirtH = 999 pour désactiver ce palier.               ║
// ╚══════════════════════════════════════════════════════════════════════════╝
const TERRAIN_THEMES = {
  classique: {
    name: 'Classique', emoji: '🌲', bridgeStyle: 'beam',
    hillHeight: [2.0, 6.5], hillRadius: [8, 22], hillCount: [6, 11],
    baseSurface: 'grass',                  // 'grass' | 'sand'
    snowH: 4.5, stoneH: 2.8, dirtH: 1.4,
    relief: { amp: 1.3, freq: 0.045, octaves: 4, gain: 0.5, lac: 2.0 },
    trees: { types: ['tree', 'tree', 'tree', 'tree', 'oak'], density: 1.0, clusters: [4, 7] },
    rocks: { density: 1.0 },
    water: null,
  },
  alpin: {
    name: 'Alpin', emoji: '🏔️', bridgeStyle: 'suspension',
    hillHeight: [4.0, 11.0], hillRadius: [10, 24], hillCount: [7, 13],
    baseSurface: 'grass',
    snowH: 2.5, stoneH: 1.4, dirtH: 0.5,
    relief: { amp: 3.2, freq: 0.04, octaves: 5, gain: 0.55, lac: 2.1, ridged: true },
    trees: { types: ['tree'], density: 0.6, clusters: [2, 4] },
    rocks: { density: 2.5 },
    water: { enabled: true, level: -0.6 }, lakes: { count: [2, 3], radius: [14, 26], depth: [4, 7] },
  },
  desert: {
    name: 'Désert', emoji: '🏜️', bridgeStyle: 'arches',
    hillHeight: [2.5, 10.0], hillRadius: [12, 32], hillCount: [3, 7],   // grandes montagnes/mesas
    baseSurface: 'sand',
    snowH: 999, stoneH: 5.5, dirtH: 999,
    relief: { amp: 1.4, freq: 0.03, octaves: 3, gain: 0.5, lac: 2.0, dunes: true, duneFreq: 0.075, duneAmp: 3.6 },
    trees: { types: ['palm', 'cactus'], density: 0.5, clusters: [2, 4] },
    rocks: { density: 3.0 },
    landmarks: { type: 'pyramid', count: [3, 4], scale: [5, 10] },
    water: { enabled: true, level: -0.6 }, lakes: { count: [1, 2], radius: [9, 15], depth: [5.5, 8], oasis: true },
  },
  foret: {
    name: 'Forêt', emoji: '🌳', bridgeStyle: 'arches',
    hillHeight: [1.5, 4.0], hillRadius: [10, 18], hillCount: [5, 9],
    baseSurface: 'grass',
    snowH: 999, stoneH: 999, dirtH: 1.0,
    relief: { amp: 0.9, freq: 0.05, octaves: 4, gain: 0.5, lac: 2.0 },
    trees: { types: ['tree', 'tree', 'tree', 'oak'], density: 3.0, clusters: [6, 10] },
    rocks: { density: 0.7 },
    water: { enabled: true, level: -0.5 }, lakes: { count: [1, 2], radius: [10, 16], depth: [5.5, 8] },
  },
  cote: {
    name: 'Côte', emoji: '🏖️', bridgeStyle: 'cablestay',
    hillHeight: [1.5, 5.5], hillRadius: [10, 22], hillCount: [4, 8],
    baseSurface: 'sand',
    snowH: 999, stoneH: 4.5, dirtH: 1.2,    // sable bas, herbe ensuite, pierre en altitude
    relief: { amp: 1.1, freq: 0.045, octaves: 4, gain: 0.5, lac: 2.0 },
    trees: { types: ['palm', 'tree'], density: 1.0, clusters: [3, 5] },
    rocks: { density: 1.2 },
    water: { enabled: true, level: -0.3 },  // sous le terrain plat → la mer noie les bords creusés
    edgeDepression: 3.5,                    // bords abaissés (cf. step 1b) pour créer une île
  },
  karting: {
    name: 'Karting', emoji: '🏁', bridgeStyle: 'beam',
    roadTechnical: true,   // tracé plus technique (barrières auto retirées)
    roadWidth: 8,
    hillHeight: [0.6, 2.0], hillRadius: [10, 22], hillCount: [3, 6],   // quasi plat
    baseSurface: 'grass',
    snowH: 999, stoneH: 999, dirtH: 999,    // herbe partout, look circuit propre
    relief: { amp: 0.5, freq: 0.05, octaves: 3, gain: 0.45, lac: 2.0 },
    trees: { types: ['tree', 'oak'], density: 0.4, clusters: [2, 3] },
    rocks: { density: 0.3 },
    water: null,
  },
  rc: {
    name: 'RC', emoji: '🎮', bridgeStyle: 'beam',
    hidden: true,                      // désactivé pour l'instant (caché du sélecteur) — on verra plus tard
    rc: true,                          // mode RC : voitures ~1/16 + caméra estrade par défaut
    carScale: 0.26,                    // voitures minuscules (~1/16)
    roadWidth: 2.4,                    // piste étroite
    trackScale: 0.5,                   // tracé resserré = petit circuit
    barrierScale: 0.4,                 // garde-corps réduits (proportion RC)
    roadTechnical: true, trackBarriers: true,
    hillHeight: [0.3, 1.0], hillRadius: [6, 14], hillCount: [2, 4],
    baseSurface: 'grass',
    snowH: 999, stoneH: 999, dirtH: 999,
    relief: { amp: 0.3, freq: 0.07, octaves: 3, gain: 0.45, lac: 2.0 },
    trees: { types: ['tree', 'oak'], density: 0.6, clusters: [2, 4] },
    rocks: { density: 0.2 },
    water: null,
  },
};
const DEFAULT_TERRAIN_THEME = 'classique';

function loadTerrainTheme() {
  try {
    const k = localStorage.getItem('terrain-editor:terrainTheme');
    if (k && TERRAIN_THEMES[k] && !TERRAIN_THEMES[k].hidden) return k;   // ignore les thèmes désactivés
  } catch (_) {}
  return DEFAULT_TERRAIN_THEME;
}
function saveTerrainTheme(k) {
  try { localStorage.setItem('terrain-editor:terrainTheme', k); } catch (_) {}
}

// Initialize theme state + UI now that TERRAIN_THEMES is available.
state.terrainTheme = loadTerrainTheme();
state.themeMix = [state.terrainTheme];
renderThemePills();

// ────────── PROCEDURAL NOISE (value-noise + fBm) ──────────
// Bruit fractal seedé qui pilote le micro-relief naturel des terrains.
// Remplace l'ancienne ondulation sin*cos uniforme. Chaque thème règle son
// caractère via `theme.relief` (amp/freq/octaves/gain/lac + ridged/dunes).
function makeValueNoise2D(seed) {
  const s = Math.floor(seed * 2147483647) | 0;
  function hash(ix, iz) {
    let h = (ix | 0) * 374761393 + (iz | 0) * 668265263 + s;
    h = (h ^ (h >>> 13)) >>> 0;
    h = (h * 1274126177) >>> 0;
    h = (h ^ (h >>> 16)) >>> 0;
    return (h % 100000) / 100000;            // [0,1)
  }
  function smooth(t) { return t * t * (3 - 2 * t); }
  return function (x, z) {
    const x0 = Math.floor(x), z0 = Math.floor(z);
    const fx = x - x0, fz = z - z0;
    const v00 = hash(x0, z0),     v10 = hash(x0 + 1, z0);
    const v01 = hash(x0, z0 + 1), v11 = hash(x0 + 1, z0 + 1);
    const sx = smooth(fx), sz = smooth(fz);
    const a = v00 + (v10 - v00) * sx;
    const b = v01 + (v11 - v01) * sx;
    return a + (b - a) * sz;                 // [0,1)
  };
}
// fBm normalisé → renvoie ~[0,1]. ridged = crêtes accentuées (alpin).
function fbm2D(noise, x, z, r) {
  const oct = r.octaves || 4, gain = r.gain || 0.5, lac = r.lac || 2.0;
  let amp = 1, freq = 1, sum = 0, norm = 0;
  for (let o = 0; o < oct; o++) {
    let n = noise(x * freq, z * freq) * 2 - 1;   // [-1,1]
    if (r.ridged) { n = 1 - Math.abs(n); n = n * n; }   // crêtes
    else { n = n * 0.5 + 0.5; }                          // vallons doux [0,1]
    sum += n * amp;
    norm += amp;
    amp *= gain;
    freq *= lac;
  }
  return sum / norm;
}

// Exécute fn avec un hasard reproductible (même graine → même décor).
function withSeed(seed, fn) {
  const native = Math.random;
  let a = (seed * 2654435761) >>> 0;
  Math.random = () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  try { return fn(); } finally { Math.random = native; }
}

// Three.js tire au hasard un identifiant par objet créé : vider la scène ou refaire la route décalerait
// la suite selon ce qui était affiché. Ces étapes-là passent donc hors graine, pour les décors posés par
// poserDecor seulement (les circuits officiels gardent leur tirage).
let _hasardLibre = null;
function horsGraine(fn) {
  if (!_hasardLibre) return fn();
  const graine = Math.random;
  Math.random = _hasardLibre;
  try { return fn(); } finally { Math.random = graine; }
}

// opts.track = tracé en blocs déjà construit : on garde la route, on génère le décor autour.
function generateRandomCircuit(opts = {}) {
  const shape = opts.shape || 'loop';
  _lastGenWasFigure8 = (shape === 'figure8');
  const track = opts.track || null;
  if (!opts.silent) beginUndoTransaction();
  horsGraine(() => startBlankCircuit());
  _lastGenWasFigure8 = (shape === 'figure8');

  // ── Résolution du MÉLANGE de thèmes ──────────────────────────────────────
  // La génération accepte plusieurs thèmes qui « se mélangent » spatialement :
  // chaque thème gouverne une zone de la carte (relief, peinture, objets, eau),
  // avec des frontières organiques. mix.length : 1 = thème unique (comportement
  // historique), 2 = deux biomes, 4 = quatre biomes. Le thème PRIMAIRE (mix[0])
  // pilote les décisions globales : largeur de piste, style de pont, karting, RC.
  let mix = (opts.themes && opts.themes.length) ? opts.themes.slice()
          : (state.themeMix && state.themeMix.length) ? state.themeMix.slice()
          : [state.terrainTheme || DEFAULT_TERRAIN_THEME];
  mix = mix.filter(k => TERRAIN_THEMES[k] && !TERRAIN_THEMES[k].hidden);
  if (!mix.length) mix = [DEFAULT_TERRAIN_THEME];
  state.themeMix = mix.slice();
  state.terrainTheme = mix[0];
  if (!opts.silent) saveTerrainTheme(mix[0]);
  const themeObjs = mix.map(k => TERRAIN_THEMES[k]);
  const theme = themeObjs[0];            // thème primaire (décisions globales)
  // Largeur de piste pilotée par le thème primaire (karting et RC plus étroits).
  state.roadWidth = track ? ROAD_WIDTH : (theme.roadWidth || ROAD_WIDTH);

  const half = TERRAIN_SIZE * 0.5;
  const sScale = TERRAIN_SIZE / 80;
  const seed = Math.random();

  // ── Champ de zones : un centre par thème, réparti en cercle autour du centre.
  // regionWeights(x,z) renvoie les poids normalisés de chaque thème en ce point
  // (gaussiennes sur la distance + jitter de bruit → frontières ondulées).
  // dominantThemeAt(x,z) = thème au poids max (utilisé pour peinture/objets).
  const _regNoise = makeValueNoise2D(seed * 1.7 + 3.1);
  const _regCenters = [];
  {
    const spread = mix.length === 1 ? 0 : half * 0.52;
    const baseAng = Math.random() * Math.PI * 2;
    for (let i = 0; i < themeObjs.length; i++) {
      const a = baseAng + (i / themeObjs.length) * Math.PI * 2;
      _regCenters.push({ theme: themeObjs[i], cx: Math.cos(a) * spread, cz: Math.sin(a) * spread });
    }
  }
  const _REG_SIGMA = half * 0.6;
  const _regJit = half * 0.26;
  function regionWeights(x, z) {
    const n = _regCenters.length;
    const w = new Array(n);
    if (n === 1) { w[0] = 1; return w; }
    const jx = x + _regNoise(x * 0.02, z * 0.02) * _regJit;
    const jz = z + _regNoise(x * 0.02 + 9.2, z * 0.02 - 4.7) * _regJit;
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const c = _regCenters[i];
      const dx = jx - c.cx, dz = jz - c.cz;
      const e = Math.exp(-(dx * dx + dz * dz) / (_REG_SIGMA * _REG_SIGMA));
      w[i] = e; sum += e;
    }
    if (sum > 0) for (let i = 0; i < n; i++) w[i] /= sum;
    else for (let i = 0; i < n; i++) w[i] = 1 / n;
    return w;
  }
  function dominantThemeAt(x, z) {
    if (_regCenters.length === 1) return _regCenters[0].theme;
    const w = regionWeights(x, z);
    let bi = 0; for (let i = 1; i < w.length; i++) if (w[i] > w[bi]) bi = i;
    return _regCenters[bi].theme;
  }

  // Eau = UNION des thèmes : activée si l'un d'eux a de l'eau, au niveau le plus
  // bas (pour que tous les lacs/mers se remplissent). Appliquée AVANT la route.
  const _waterThemes = themeObjs.filter(t => t.water && t.water.enabled);
  const _anyWater = _waterThemes.length > 0;
  const _waterLevel = _anyWater ? Math.min(..._waterThemes.map(t => t.water.level)) : -0.5;
  horsGraine(() => { if (_anyWater) { setWaterEnabled(true); setWaterLevel(_waterLevel); } else setWaterEnabled(false); });

  // 1) Reliefs (collines) — nombre = moyenne des thèmes ; chaque colline prend la
  //    hauteur/rayon du thème de SA zone (alpin = hautes, karting = quasi plates…).
  const _avg = (f) => themeObjs.reduce((s, t) => s + f(t), 0) / themeObjs.length;
  const hills = [];
  const hMin = _avg(t => t.hillCount[0]), hMax = _avg(t => t.hillCount[1]);
  const numHills = Math.floor(hMin + Math.random() * (hMax - hMin + 1) + sScale * 1.5);
  for (let i = 0; i < numHills; i++) {
    const cx = (Math.random() * 2 - 1) * half * 0.7;
    const cz = (Math.random() * 2 - 1) * half * 0.7;
    const ht = dominantThemeAt(cx, cz);
    const hh = ht.hillHeight[0] + Math.random() * (ht.hillHeight[1] - ht.hillHeight[0]);
    const hr = ht.hillRadius[0] + Math.random() * (ht.hillRadius[1] - ht.hillRadius[0]);
    hills.push({ cx, cz, h: hh, r: hr * Math.sqrt(sScale) });
  }
  // Micro-relief fractal : amplitude FONDUE entre thèmes (transition douce),
  // caractère (fréquence, dunes) pris du thème dominant local.
  const DEF_RELIEF = { amp: 1.0, freq: 0.045, octaves: 4, gain: 0.5, lac: 2.0 };
  const _noise = makeValueNoise2D(seed);
  // Dunes (désert) : direction aléatoire commune à toute la map.
  const duneAng = seed * Math.PI * 2;
  const duneCa = Math.cos(duneAng), duneSa = Math.sin(duneAng);
  for (let v = 0; v < vertCount; v++) {
    const i = v * 3;
    const x = posAttr.array[i], z = posAttr.array[i+2];
    let y = 0;
    for (const h of hills) {
      const dx = x - h.cx, dz = z - h.cz;
      const d = Math.sqrt(dx*dx + dz*dz);
      if (d < h.r) {
        const t = 1 - d / h.r;
        y += h.h * t * t * (3 - 2*t);
      }
    }
    // Poids de zone → amplitude fondue ; relief « caractère » = thème dominant.
    const w = regionWeights(x, z);
    let ampBlend = 0, domI = 0;
    for (let k = 0; k < w.length; k++) {
      ampBlend += w[k] * ((_regCenters[k].theme.relief || DEF_RELIEF).amp);
      if (w[k] > w[domI]) domI = k;
    }
    const rel = _regCenters[domI].theme.relief || DEF_RELIEF;
    y += fbm2D(_noise, x * rel.freq, z * rel.freq, rel) * (ampBlend * Math.max(1, sScale * 0.85));
    // Dunes orientées (désert) : pondérées par la dominance locale du thème à dunes.
    if (rel.dunes) {
      const duneScale = (rel.duneAmp || 0) * Math.max(1, sScale * 0.85) * w[domI];
      const u = (x * duneCa + z * duneSa) * rel.duneFreq;
      const wobble = _noise(x * 0.02, z * 0.02) * 1.5;
      // Profil asymétrique : crête nette, large creux (silhouette de vraie dune).
      const s = Math.sin(u + wobble) * 0.5 + 0.5;
      y += Math.pow(s, 1.5) * duneScale;
      // Dunes secondaires transverses, plus basses, pour casser la régularité.
      const u2 = (-x * duneSa + z * duneCa) * rel.duneFreq * 0.6;
      y += (Math.sin(u2 + wobble * 0.7) * 0.5 + 0.5) * duneScale * 0.35;
    }
    posAttr.array[i+1] = y;
    naturalHeights[v] = y;
  }

  // 1b) Edge depression (Côte → île au centre, mer au bord). Réservé au thème
  // UNIQUE (un mélange de biomes ne doit pas se transformer en île globale).
  const edgeDep = (mix.length === 1) ? (theme.edgeDepression || 0) : 0;
  if (edgeDep) {
    const islandRadius = half * 0.55;
    const fadeWidth   = half * 0.45;
    for (let v = 0; v < vertCount; v++) {
      const i = v * 3;
      const x = posAttr.array[i], z = posAttr.array[i+2];
      const dist = Math.sqrt(x*x + z*z);
      if (dist > islandRadius) {
        const t = Math.min(1, (dist - islandRadius) / fadeWidth);
        // Courbe smooth (smoothstep) pour pas avoir de cassure
        const k = t * t * (3 - 2*t);
        posAttr.array[i+1] -= k * edgeDep;
        naturalHeights[v]  -= k * edgeDep;
      }
    }
  }

  // 1c) Lacs / oasis : cuvettes locales dont le fond est forcé SOUS le niveau
  // de l'eau pour qu'elles se remplissent toujours. Chaque thème à eau pose ses
  // lacs DANS sa zone (mélange : lacs forêt côté forêt, oasis côté désert…).
  const lakes = [];
  for (const rc of _regCenters) {
    const lc = rc.theme.lakes;
    if (!lc || !rc.theme.water || !rc.theme.water.enabled) continue;
    const n = Math.round(lc.count[0] + Math.random() * (lc.count[1] - lc.count[0]));
    const spreadR = mix.length === 1 ? half * 0.6 : half * 0.34;
    for (let i = 0; i < n; i++) {
      lakes.push({
        cx: rc.cx + (Math.random() * 2 - 1) * spreadR,
        cz: rc.cz + (Math.random() * 2 - 1) * spreadR,
        r: (lc.radius[0] + Math.random() * (lc.radius[1] - lc.radius[0])) * Math.sqrt(sScale),
        depth: lc.depth[0] + Math.random() * (lc.depth[1] - lc.depth[0]),
        oasis: !!lc.oasis,
      });
    }
  }
  if (lakes.length && _anyWater) {
    const waterY = _waterLevel;
    for (let v = 0; v < vertCount; v++) {
      const i = v * 3;
      const x = posAttr.array[i], z = posAttr.array[i+2];
      const cur = posAttr.array[i+1];
      let floor = cur;
      for (const L of lakes) {
        const d = Math.hypot(x - L.cx, z - L.cz);
        if (d >= L.r) continue;
        const t = 1 - d / L.r;
        const k = t * t * (3 - 2 * t);
        const blended = cur * (1 - k) + (waterY - L.depth) * k;
        if (blended < floor) floor = blended;
      }
      if (floor < cur) { posAttr.array[i+1] = floor; naturalHeights[v] = floor; }
    }
  }

  // 1d) Tracé en blocs : le relief se couche au niveau de la route à ses abords.
  // Sous les parties hautes le sol reste bas → ce sont des ponts. Lacs préservés.
  if (track) {
    const base = track.pts[0].h, near = state.roadWidth * 0.5 + 4, far = near + 26;
    for (let v = 0; v < vertCount; v++) {
      const i = v * 3, x = posAttr.array[i], z = posAttr.array[i + 2];
      let bd = Infinity, bh = base;
      for (const p of track.pts) {
        const d = (p.x - x) * (p.x - x) + (p.z - z) * (p.z - z);
        if (d < bd) { bd = d; bh = p.h; }
      }
      bd = Math.sqrt(bd);
      if (bd >= far) continue;
      const t = Math.min(1, Math.max(0, (far - bd) / (far - near)));
      const w = t * t * (3 - 2 * t);
      const cur = posAttr.array[i + 1];
      if (_anyWater && cur < _waterLevel + 0.2) continue;
      const goal = Math.min(bh, base) - 0.15;
      naturalHeights[v] = posAttr.array[i + 1] = cur + (goal - cur) * w;
    }
  }

  // 2) Surface paint by height — seuils + surface de base pris du thème DOMINANT
  // localement → chaque biome garde sa signature (sable au désert, neige en
  // altitude alpine…), avec des frontières organiques entre zones.
  for (let v = 0; v < vertCount; v++) {
    const i = v * 3;
    const x = posAttr.array[i], z = posAttr.array[i+2];
    const y = posAttr.array[i+1];
    const dom = dominantThemeAt(x, z);
    const snowH  = dom.snowH  * Math.max(1, sScale * 0.75);
    const stoneH = dom.stoneH * Math.max(1, sScale * 0.75);
    const dirtH  = dom.dirtH  * Math.max(1, sScale * 0.75);
    w1Attr.array[i] = 0; w1Attr.array[i+1] = 0; w1Attr.array[i+2] = 0;
    w2Attr.array[i] = 0; w2Attr.array[i+1] = 0; w2Attr.array[i+2] = 0;
    if (y > snowH)       w1Attr.array[i+2] = 1;   // snow
    else if (y > stoneH) w2Attr.array[i+2] = 1;   // stone
    else if (y > dirtH)  w1Attr.array[i+1] = 1;   // dirt
    else if (dom.baseSurface === 'sand') w2Attr.array[i+1] = 1;  // sand
    else                 w1Attr.array[i]   = 1;   // grass
  }
  rebuildColorsFromWeights();
  posAttr.needsUpdate = true;
  colorAttr.needsUpdate = true;
  w1Attr.needsUpdate = true;
  w2Attr.needsUpdate = true;
  geo.computeVertexNormals();

  // 3) Road waypoints — radius varied by smooth sinusoids (not pure random)
  // so curves stay drivable without sharp kinks. Trois ondes superposées de
  // fréquences/phases aléatoires + amplitude qui croît avec la taille de la
  // map → courbes plus marquées et plus variées sur Moyenne/Grande sans
  // virages saccadés.
  // Plus la map est grande, plus on a de waypoints (densité spline + courbe
  // plus complexe = circuit qui ne soit pas juste un grand ovale).
  const wpDensity = sScale <= 1 ? 4 : (sScale <= 2 ? 5.5 : 7);
  // Karting (roadTechnical) : tracé plus technique → davantage de waypoints
  // (virages plus nombreux et plus serrés).
  const wpFactor = theme.roadTechnical ? 1.45 : 1;
  const N = Math.max(10, Math.floor((10 + sScale * wpDensity) * wpFactor) + Math.floor(Math.random() * 5));
  // Ovalisation aléatoire : parfois rond, parfois étiré (plus fun à conduire)
  const stretchX = 0.85 + Math.random() * 0.35;     // 0.85 .. 1.20
  const stretchZ = 0.85 + Math.random() * 0.35;
  // Rayon max pour que les waypoints ne sortent jamais de la map, même avec le stretch max.
  const rMax = (half * 0.87) / Math.max(stretchX, stretchZ);
  // baseR relatif à rMax : les sinusoïdes atteignent rarement le plafond → pas de
  // tronçons plats (clampage) ; 55-70 % de rMax donne un circuit bien rempli.
  const sizeBoost = Math.min(0.20, (sScale - 1) * 0.08);
  const baseR = rMax * (0.55 + Math.random() * 0.15) * (theme.trackScale || 1);
  const techAmp  = theme.roadTechnical ? 0.05 : 0;   // virages plus marqués
  const techFreq = theme.roadTechnical ? 2 : 0;       // plus de lobes = plus de virages
  const amp1 = 0.10 + Math.random() * 0.10 + sizeBoost + techAmp;
  const amp2 = 0.05 + Math.random() * 0.08 + sizeBoost * 0.5 + techAmp;
  const amp3 = 0.03 + Math.random() * 0.06;        // 3e onde casse la régularité
  const freq1 = 2 + techFreq + Math.floor(Math.random() * 3);  // 2-4 lobes (+ technique)
  const freq2 = freq1 + 1 + Math.floor(Math.random() * 3);
  const freq3 = freq2 + 1 + Math.floor(Math.random() * 4);
  const phase1 = Math.random() * Math.PI * 2;
  const phase2 = Math.random() * Math.PI * 2;
  const phase3 = Math.random() * Math.PI * 2;
  // Rotation globale du circuit pour pas toujours avoir le départ au même endroit
  const rotation = Math.random() * Math.PI * 2;
  if (track) {
    setTrackPoints(track);
  } else if (shape === 'figure8') {
    // Circuit en 8 : lemniscate verticale x = sin(2t)/2, z = sin(t). Deux lobes
    // bien ronds, croisement net et localisé au centre (peu de waypoints proches
    // du centre, contrairement à Bernoulli qui « pince » trop). phase0 = π/2
    // place la ligne de départ au SOMMET d'un lobe, le plus loin possible du
    // croisement central — jamais sur le départ.
    const M = Math.max(28, N + (N % 2));
    const _fig8Radius = Math.hypot(half * 0.66 * stretchX / 2, half * 0.92 * stretchZ);
    const _fig8Scale  = Math.min(1, (half * 0.87) / _fig8Radius);
    const A = half * 0.66 * stretchX * _fig8Scale;   // demi-largeur (deux lobes)
    const B = half * 0.92 * stretchZ * _fig8Scale;   // demi-hauteur du 8
    // phase0 = π/2 place le départ au sommet d'un lobe. Le +π/M ajoute un DEMI-pas
    // d'échantillonnage : le croisement central tombe alors au MILIEU d'un segment
    // (et non sur un waypoint) → un seul segment droit enjambe l'autre route, sans
    // waypoint au milieu du pont qui créerait un creux.
    const phase0 = Math.PI / 2 + Math.PI / M;
    for (let i = 0; i < M; i++) {
      const t = phase0 + (i / M) * Math.PI * 2;
      const lx = A * Math.sin(2 * t) / 2;
      const lz = B * Math.sin(t);
      const x = lx * Math.cos(rotation) - lz * Math.sin(rotation);
      const z = lx * Math.sin(rotation) + lz * Math.cos(rotation);
      roadPoints.push(new THREE.Vector3(x, 0, z));
      if (roadPoints.length >= 2) segmentTypes.push('normal');
    }
    state.roadClosed = true;
    segmentTypes.push('normal');
  } else {
  for (let i = 0; i < N; i++) {
    const ang = (i / N) * Math.PI * 2;
    const r = Math.min(rMax, baseR * (1
      + Math.sin(ang * freq1 + phase1) * amp1
      + Math.cos(ang * freq2 + phase2) * amp2
      + Math.sin(ang * freq3 + phase3) * amp3));
    const localX = Math.cos(ang) * r * stretchX;
    const localZ = Math.sin(ang) * r * stretchZ;
    // Rotate around origin
    const x = localX * Math.cos(rotation) - localZ * Math.sin(rotation);
    const z = localX * Math.sin(rotation) + localZ * Math.cos(rotation);
    roadPoints.push(new THREE.Vector3(x, 0, z));
    if (roadPoints.length >= 2) segmentTypes.push('normal');
  }
  // Sens de parcours aléatoire. Une boucle fermée tourne globalement dans un
  // seul sens ; sans inverser, on ne vire quasiment que du même côté d'un
  // circuit à l'autre. On retourne le tracé une fois sur deux → équilibre G/D.
  if (Math.random() < 0.5) roadPoints.reverse();
  state.roadClosed = true;
  segmentTypes.push('normal');
  }

  // 3b) Ponts automatiques : tout segment dont le terrain plonge sous le niveau
  // d'eau devient un pont. Évite les portions de route noyées (injouables) et
  // ajoute de jolis franchissements. Le tablier sera maintenu au-dessus de l'eau
  // par flattenTerrainUnderRoad.
  if (state.water.enabled && !track) {
    const waterY = state.water.level;
    const K = roadPoints.length;
    for (let s = 0; s < K; s++) {
      const a = roadPoints[s];
      const b = roadPoints[(s + 1) % K];
      let minH = Infinity;
      for (let t = 0; t <= 1.0001; t += 0.2) {
        const h = sampleNaturalHeightAt(a.x + (b.x - a.x) * t, a.z + (b.z - a.z) * t);
        if (h < minH) minH = h;
      }
      if (minH < waterY + 0.4) segmentTypes[s] = 'bridge';
    }
  }

  // 3c) Croisement central du 8 : les deux branches de la lemniscate sont quasi
  // tangentes au centre, donc l'intersection stricte de segments échoue. Grâce
  // au demi-décalage de phase, le centre tombe au MILIEU d'un segment : on prend
  // LE segment dont le milieu est le plus proche du centre → un seul segment
  // droit qui enjambe l'autre route (pas de waypoint au milieu = pas de creux).
  // Son vis-à-vis (l'autre brin du X, index éloigné) reste au sol.
  roadCrossings.length = 0;
  if (shape === 'figure8') {
    const K = roadPoints.length;
    let cx = 0, cz = 0;
    for (const p of roadPoints) { cx += p.x; cz += p.z; }
    cx /= K; cz /= K;
    const mids = [];
    for (let s = 0; s < K; s++) {
      const a1 = roadPoints[s], a2 = roadPoints[(s + 1) % K];
      const mx = (a1.x + a2.x) / 2, mz = (a1.z + a2.z) / 2;
      mids.push({ s, mx, mz, d: Math.hypot(mx - cx, mz - cz) });
    }
    mids.sort((u, v) => u.d - v.d);
    const upperSeg = mids[0].s;                       // segment qui passe dessus
    let lowerSeg = -1;
    for (let k = 1; k < mids.length; k++) {           // autre brin du X (index éloigné)
      let gap = Math.abs(mids[k].s - upperSeg);
      gap = Math.min(gap, K - gap);
      if (gap >= 3) { lowerSeg = mids[k].s; break; }
    }
    segmentTypes[upperSeg] = 'bridge';
    roadCrossings.push({ x: cx, z: cz, upper: upperSeg, lower: lowerSeg, upperSegs: [upperSeg], lowerSegs: lowerSeg >= 0 ? [lowerSeg] : [] });
  }

  // 4) Objects — theme-driven palettes + densities
  horsGraine(rebuildRoad);
  // Distance MINIMALE au-delà du BORD de la route (et non du centre) : on ajoute
  // la demi-largeur → évolue automatiquement avec la largeur de piste, donc plus
  // d'objets qui débordent sur l'asphalte quand la route est large.
  function tooCloseToRoad(x, z, margin) {
    const minDist = state.roadWidth * 0.5 + margin;
    let bd = Infinity;
    for (const s of splineSamples) {
      const dx = s.x - x, dz = s.z - z;
      const d = dx*dx + dz*dz;
      if (d < bd) bd = d;
    }
    return bd < minDist * minDist;
  }
  function inWater(x, z) {
    return state.water.enabled && sampleNaturalHeightAt(x, z) < state.water.level + 0.4;
  }
  const baseTreeCount = TERRAIN_SIZE <= 80 ? 95 : TERRAIN_SIZE <= 150 ? 180 : 320;
  const baseRockCount = TERRAIN_SIZE <= 80 ? 32 : TERRAIN_SIZE <= 150 ? 68 : 120;
  // Densités = moyenne des thèmes du mélange.
  const numTrees = Math.floor(baseTreeCount * _avg(t => t.trees.density));
  const numRocks = Math.floor(baseRockCount * _avg(t => t.rocks.density));
  // Arbres groupés en bosquets : on sème quelques centres puis on dépose les
  // arbres en gaussienne autour. ~20% restent épars pour éviter l'effet "grille".
  const clLo = _avg(t => (t.trees.clusters || [3, 6])[0]);
  const clHi = _avg(t => (t.trees.clusters || [3, 6])[1]);
  const numClusters = Math.max(1, Math.floor(clLo + Math.random() * (clHi - clLo + 1)));
  const treeClusters = [];
  for (let c = 0; c < numClusters; c++) {
    treeClusters.push({
      cx: (Math.random() * 2 - 1) * half * 0.8,
      cz: (Math.random() * 2 - 1) * half * 0.8,
      r: (8 + Math.random() * 14) * Math.sqrt(sScale),
    });
  }
  function placeTree(x, z) {
    if (Math.abs(x) > half * 0.95 || Math.abs(z) > half * 0.95) return;
    if (tooCloseToRoad(x, z, 4)) return;
    if (inWater(x, z)) return;
    // Palette d'arbres = thème DOMINANT local (palmiers/cactus côté désert,
    // bouleaux/chênes côté forêt…) → le mélange se lit dans la végétation.
    const treeTypes = dominantThemeAt(x, z).trees.types;
    let type = treeTypes[Math.floor(Math.random() * treeTypes.length)];
    if (type === 'tree' && dominantThemeAt(x, z) === TERRAIN_THEMES.alpin && Math.sin(x * 5.1 + z * 9.7) > -0.3) type = 'pineSnow';
    else if (type === 'tree' && Math.sin(x * 7.3 + z * 3.1) > 0) type = 'tree2';
    const def = OBJECT_DEFS[type];
    const scale = (def.scaleRange[0] + Math.random() * (def.scaleRange[1] - def.scaleRange[0])) * (track ? 1.9 : 1);
    objectInstances.push({ type, x, z, scale, rotY: Math.random() * Math.PI * 2 });
  }
  for (let i = 0; i < numTrees; i++) {
    if (Math.random() < 0.20 || treeClusters.length === 0) {
      placeTree((Math.random() * 2 - 1) * half * 0.9, (Math.random() * 2 - 1) * half * 0.9);
    } else {
      const cc = treeClusters[Math.floor(Math.random() * treeClusters.length)];
      // Gaussienne approchée (somme de 2 uniformes) → densité plus forte au centre
      const gx = (Math.random() + Math.random() - 1) * cc.r;
      const gz = (Math.random() + Math.random() - 1) * cc.r;
      placeTree(cc.cx + gx, cc.cz + gz);
    }
  }
  // Rideaux d'arbres par paquets le long de la piste : ça défile, on sent la vitesse.
  if (track) {
    const N = splineSamples.length, dens = Math.min(1.4, _avg(t => t.trees.density));
    for (let i = 0; i < N; i += 4) {
      if (Math.sin(i * 0.035 + seed * 20) < 0.05) continue;
      for (const side of [-1, 1]) {
        if (Math.random() > 0.42 * dens) continue;
        const o = state.roadWidth * 0.5 + 7.5 + Math.random() * 14, t = splineTangents[i];
        placeTree(splineSamples[i].x + t.z * side * o, splineSamples[i].z - t.x * side * o);
      }
    }
  }
  for (let i = 0; i < numRocks; i++) {
    const x = (Math.random() * 2 - 1) * half * 0.9;
    const z = (Math.random() * 2 - 1) * half * 0.9;
    if (tooCloseToRoad(x, z, 3)) continue;
    if (inWater(x, z)) continue;
    const def = OBJECT_DEFS.rock;
    const scale = def.scaleRange[0] + Math.random() * (def.scaleRange[1] - def.scaleRange[0]);
    objectInstances.push({ type: 'rock', x, z, scale, rotY: Math.random() * Math.PI * 2 });
  }

  // 4a-ter) Sous-bois : buissons + fleurs (déco dense, SANS collision — on passe au
  // travers). Densité déduite du thème (moins en terrain sablonneux) → chaque circuit
  // est plus vivant et mieux habillé, sans gêner la conduite.
  {
    // Densité moyenne du mélange ; la pose finale dépend du biome LOCAL : peu de
    // verdure sur les zones sableuses (désert/côte) en cas de mélange.
    const bushDensAvg   = _avg(t => t.bushes  != null ? t.bushes  : (t.baseSurface !== 'sand' ? 1.3 : 0.35));
    const flowerDensAvg = _avg(t => t.flowers != null ? t.flowers : (t.baseSurface !== 'sand' ? 1.1 : 0.12));
    const sandReduce = mix.length > 1;     // ne raréfie que sur un vrai mélange
    const baseBush   = TERRAIN_SIZE <= 80 ? 110 : TERRAIN_SIZE <= 150 ? 210 : 360;
    const baseFlower = TERRAIN_SIZE <= 80 ? 140 : TERRAIN_SIZE <= 150 ? 260 : 440;
    const scatterDeco = (type, count, roadMargin, sandKeep) => {
      const def = OBJECT_DEFS[type];
      for (let i = 0; i < count; i++) {
        const x = (Math.random() * 2 - 1) * half * 0.95;
        const z = (Math.random() * 2 - 1) * half * 0.95;
        if (tooCloseToRoad(x, z, roadMargin)) continue;
        if (inWater(x, z)) continue;
        if (sandReduce && dominantThemeAt(x, z).baseSurface === 'sand' && Math.random() > sandKeep) continue;
        const scale = def.scaleRange[0] + Math.random() * (def.scaleRange[1] - def.scaleRange[0]);
        objectInstances.push({ type, x, z, scale, rotY: Math.random() * Math.PI * 2 });
      }
    };
    scatterDeco('bush',   Math.floor(baseBush   * bushDensAvg),   2.2, 0.25);
    scatterDeco('flower', Math.floor(baseFlower * flowerDensAvg), 1.8, 0.1);
  }

  // 4a-bis) Barrières le long de la piste (thème Karting) : garde-corps rouge/blanc
  // sur les DEUX bords, orienté le long de la route → vrai look circuit de karting.
  // Espacées ≈ leur largeur pour former un ruban continu. Posées juste au-delà du
  // bord pour que le kart garde quasiment toute la piste avant de taper le rail.
  if (theme.trackBarriers && splineSamples.length > 4) {
    const halfW = state.roadWidth * 0.5;
    const bScale = theme.barrierScale || 1.0;        // RC : garde-corps réduits
    const off = halfW + (theme.rc ? 0.45 : 1.1);
    const stepDist = 1.35 * bScale;
    let acc = stepDist;
    const NS = splineSamples.length;
    for (let i = 0; i < NS; i++) {
      const sp = splineSamples[i];
      const np = splineSamples[(i + 1) % NS];
      acc += Math.hypot(np.x - sp.x, np.z - sp.z);
      if (acc < stepDist) continue;
      acc = 0;
      const t = splineTangents[i] || splineTangents[0];
      const tl = Math.hypot(t.x, t.z) || 1;
      const px = -t.z / tl, pz = t.x / tl;          // perpendiculaire unitaire
      const rotY = Math.atan2(-t.z, t.x);           // poutre alignée sur la route
      for (const sgn of [-1, 1]) {
        const bx = sp.x + px * off * sgn, bz = sp.z + pz * off * sgn;
        if (Math.abs(bx) > half * 0.98 || Math.abs(bz) > half * 0.98) continue;
        if (inWater(bx, bz)) continue;
        objectInstances.push({ type: 'barrier', x: bx, z: bz, scale: bScale, rotY });
      }
    }
  }

  // 4b) Oasis : couronne de végétation sur la rive des lacs (désert).
  if (lakes.some(L => L.oasis)) {
    for (const L of lakes) {
      if (!L.oasis) continue;
      const ring = 6 + Math.floor(Math.random() * 6);
      for (let i = 0; i < ring; i++) {
        const a = Math.random() * Math.PI * 2;
        const rr = L.r * (0.95 + Math.random() * 0.35);
        const x = L.cx + Math.cos(a) * rr, z = L.cz + Math.sin(a) * rr;
        if (Math.abs(x) > half * 0.95 || Math.abs(z) > half * 0.95) continue;
        if (tooCloseToRoad(x, z, 3) || inWater(x, z)) continue;
        const type = Math.random() < 0.7 ? 'palm' : 'cactus';
        const def = OBJECT_DEFS[type];
        const scale = def.scaleRange[0] + Math.random() * (def.scaleRange[1] - def.scaleRange[0]);
        objectInstances.push({ type, x, z, scale, rotY: Math.random() * Math.PI * 2 });
      }
    }
  }

  // 4c) Landmarks monumentaux (pyramides du désert) — gros objets espacés, loin
  // de la route. Chaque thème à landmarks pose les siens DANS sa zone.
  {
    const placed = [];
    const sep2 = (28 * Math.sqrt(sScale)) ** 2;
    for (const rc of _regCenters) {
      const lm = rc.theme.landmarks;
      if (!lm) continue;
      const n = Math.floor(lm.count[0] + Math.random() * (lm.count[1] - lm.count[0] + 1));
      const spreadR = mix.length === 1 ? half * 0.82 : half * 0.34;
      for (let i = 0; i < n; i++) {
        let lx, lz, ok = false, tries = 0;
        do {
          lx = mix.length === 1 ? (Math.random() * 2 - 1) * spreadR : rc.cx + (Math.random() * 2 - 1) * spreadR;
          lz = mix.length === 1 ? (Math.random() * 2 - 1) * spreadR : rc.cz + (Math.random() * 2 - 1) * spreadR;
          ok = Math.abs(lx) < half * 0.85 && Math.abs(lz) < half * 0.85 && !tooCloseToRoad(lx, lz, 16) && !inWater(lx, lz);
          for (const p of placed) { const dx = p.x - lx, dz = p.z - lz; if (dx*dx + dz*dz < sep2) ok = false; }
          tries++;
        } while (!ok && tries < 40);
        if (!ok) continue;
        const lmType = lm.types ? lm.types[(Math.random() * lm.types.length) | 0] : lm.type;
        let scale = lm.scale[0] + Math.random() * (lm.scale[1] - lm.scale[0]);
        if (lmType === 'sphinx') scale *= 0.62;     // le sphinx est plus ramassé que la pyramide
        placed.push({ x: lx, z: lz });
        objectInstances.push({ type: lmType, x: lx, z: lz, scale, rotY: Math.random() * Math.PI * 2 });
      }
    }
  }

  const tropPentu = (x, z, r) => {
    const h = sampleTerrainHeight(x, z); let route = 1e9, d2 = 1e9;
    for (const s of splineSamples) { const d = (s.x - x) ** 2 + (s.z - z) ** 2; if (d < d2) { d2 = d; route = s.y; } }
    return h - route > 9 || [0, 1, 2, 3, 4, 5, 6, 7].some(k => Math.abs(sampleTerrainHeight(x + Math.cos(k * 0.785) * r, z + Math.sin(k * 0.785) * r) - h) > r * 0.55);
  };
  // 5) Villages (medium + large maps) — clusters of maisons + rochers
  if (TERRAIN_SIZE >= 150) {
    const numVillages = TERRAIN_SIZE >= 300
      ? 2 + Math.floor(Math.random() * 3)
      : 1 + Math.floor(Math.random() * 2);
    for (let v = 0; v < numVillages; v++) {
      let vx, vz, tries = 0;
      do {
        vx = (Math.random() * 2 - 1) * half * 0.6;
        vz = (Math.random() * 2 - 1) * half * 0.6;
        tries++;
      } while (tooCloseToRoad(vx, vz, 15) && tries < 25);
      if (tries >= 25) continue;
      const numHouses = 3 + Math.floor(Math.random() * (TERRAIN_SIZE >= 300 ? 5 : 3));
      for (let h = 0; h < numHouses; h++) {
        const hx = vx + (Math.random() * 2 - 1) * (track ? 17 : 10);
        const hz = vz + (Math.random() * 2 - 1) * (track ? 17 : 10);
        if (tooCloseToRoad(hx, hz, 6)) continue;
        if (inWater(hx, hz)) continue;
        const th = dominantThemeAt(hx, hz), big = !!track;
        const type = th === TERRAIN_THEMES.alpin ? 'chalet' : th === TERRAIN_THEMES.desert ? 'adobe' : 'house';
        const def = OBJECT_DEFS[type], scale = (0.9 + Math.random() * 0.4) * (type === 'house' ? (big ? 2.3 : 1) : (big ? 1.4 : 0.6));
        const R = def.terrace * scale;
        if (big && (tooCloseToRoad(hx, hz, R * 1.6 + 1.5) || objectInstances.some(o => OBJECT_DEFS[o.type].terrace && Math.hypot(o.x - hx, o.z - hz) < R + OBJECT_DEFS[o.type].terrace * o.scale))) continue;
        const rotY = Math.random() * Math.PI * 2;
        if (big && tropPentu(hx, hz, R * 1.6)) continue;      // pas de maison à flanc ou au sommet d'une montagne
        objectInstances.push({ type, x: hx, z: hz, scale, rotY });
      }
      for (let r = 0; r < 3; r++) {
        const rx = vx + (Math.random() * 2 - 1) * 14;
        const rz = vz + (Math.random() * 2 - 1) * 14;
        if (tooCloseToRoad(rx, rz, 3)) continue;
        const def = OBJECT_DEFS.rock;
        const scale = def.scaleRange[0] + Math.random() * (def.scaleRange[1] - def.scaleRange[0]);
        objectInstances.push({ type: 'rock', x: rx, z: rz, scale, rotY: Math.random() * Math.PI * 2 });
      }
    }
  }

  // 5 bis) Lieux visibles depuis la piste, tournés vers elle.
  if (track) {
    const T = dominantThemeAt(0, 0), key = Object.keys(TERRAIN_THEMES).find(k => TERRAIN_THEMES[k] === T);
    const LIEUX = {
      classique: ['mill', 'barn', 'house', 'logs', 'barn', 'house'], foret: ['logs', 'house', 'mill', 'logs', 'barn'],
      alpin: ['chalet', 'logs', 'chalet', 'chalet', 'barn'], desert: ['arch', 'adobe', 'hoodoo', 'hoodoo', 'arch', 'adobe'], cote: ['lighthouse', 'cabins', 'parasol', 'cabins', 'parasol', 'house'],
    }[key] || ['house', 'barn', 'logs'];
    const SC = { mill: 1.6, barn: 1.5, house: 2.4, logs: 1.2, chalet: 1.6, arch: 2.0, adobe: 1.7, hoodoo: 2.4, lighthouse: 2.0, cabins: 1.7, parasol: 1.3 };
    const N = splineSamples.length, places = [], ok = (x, z, m) => Math.abs(x) < half * 0.94 && Math.abs(z) < half * 0.94 && !tooCloseToRoad(x, z, m) && !inWater(x, z);
    const add = (type, x, z, rotY, scale, m = 1.3) => { if (ok(x, z, m)) objectInstances.push({ type, x, z, rotY, scale }); };
    let n = 0;
    for (let k = 0; k < 90 && places.length < 15; k++) {
      const type = LIEUX[n % LIEUX.length], def = OBJECT_DEFS[type], sc = SC[type] * (0.9 + Math.random() * 0.25), R = (def.terrace || 1.2) * sc;
      const i = (Math.random() * N) | 0, sd = Math.random() < 0.5 ? -1 : 1, m = def.terrace ? R * 1.6 + 1.5 : 3, off = sd * (state.roadWidth / 2 + m + 0.5 + Math.random() * 11);
      const p = splineSamples[i], t = splineTangents[i], x = p.x + t.z * off, z = p.z - t.x * off;
      if (!ok(x, z, m) || places.some(q => Math.hypot(q.x - x, q.z - z) < q.R + R + 16)) continue;
      for (let q = objectInstances.length - 1; q >= 0; q--) if (Math.hypot(objectInstances[q].x - x, objectInstances[q].z - z) < R + 1.5) objectInstances.splice(q, 1);
      const face = Math.atan2(p.x - x, p.z - z), fx = Math.sin(face), fz = Math.cos(face), at = (a, b) => [x + fx * a + fz * b, z + fz * a - fx * b];   // a = vers la piste, b = de côté
      places.push({ x, z, R }); n++;
      objectInstances.push({ type, x, z, rotY: face + (Math.random() - 0.5) * 0.5, scale: sc });
      if (type === 'barn' || type === 'mill' || type === 'house') {
        for (let b = -3; b <= 3; b++) if (b) add('fence', ...at(R + 1.2, b * 2.65), face, 1.05);
        if (type !== 'house') {                                   // champ de blé en rangs
          const s0 = Math.random() < 0.5 ? -1 : 1;
          for (let u = 0; u < 9; u++) for (let v = 0; v < 13; v++) add('wheat', ...at(-R + u * 1.05, s0 * (R + 2 + v * 0.8)), u * 2.1 + v, 1.7 + Math.random() * 0.6, 2.5);
          add('hay', ...at(R * 0.4, -s0 * (R + 1.5)), 0.4, 1.3); add('hay', ...at(-R * 0.3, -s0 * (R + 2.2)), 1.5, 1.3);
        }
      }
      if (type === 'barn' || type === 'chalet' || type === 'cabins' || type === 'adobe') add('crates', ...at(R * 0.8, R * 0.9), 0.5, 1.15);
      if (type === 'chalet' || type === 'logs') add('logs', ...at(-0.4, R + 1.8), face + 0.3, 1.15);
      if (type === 'parasol') for (const [a, b] of [[1, 3.4], [-1.6, -3.2], [-3.4, 1]]) add('parasol', ...at(a, b), face + b, 1.25);
      if (type === 'hoodoo') add('rock', ...at(2, R + 1), 1, 1.6);
    }
    for (let k = 0, c = 0; k < 500 && c < 16 && state.water.enabled; k++) {
      const x = (Math.random() * 2 - 1) * half * 0.93, z = (Math.random() * 2 - 1) * half * 0.93;
      if (sampleNaturalHeightAt(x, z) > state.water.level - 0.5 || tooCloseToRoad(x, z, 7) || objectInstances.some(o => o.type === 'boat' && Math.hypot(o.x - x, o.z - z) < 12)) continue;
      objectInstances.push({ type: 'boat', x, z, rotY: Math.random() * 6.28, scale: 1.3 + Math.random() * 0.6 }); c++;
    }
  }
  // 6) Bord de piste : pneus à la corde, chevrons avant les virages serrés, paille,
  // cônes, et touffes d'herbe. Tout ça vole ou se couche quand on roule dedans.
  if (track) {
    const N = splineSamples.length, hw = state.roadWidth * 0.5;
    const turn = i => { const a = splineTangents[i % N], b = splineTangents[(i + 6) % N]; return a.z * b.x - a.x * b.z; };     // + = gauche
    const put = (type, i, off, rot, sc = 1) => {
      i = ((i % N) + N) % N; const p = splineSamples[i], t = splineTangents[i];
      if (sampleSegmentType[i] !== 'normal') return;
      const x = p.x + t.z * off, z = p.z - t.x * off;
      if (tooCloseToRoad(x, z, 0.75) || inWater(x, z) || Math.abs(sampleTerrainHeight(x, z) - p.y) > 1.2) return;
      objectInstances.push({ type, x, z, scale: sc, rotY: rot === 'long' ? Math.atan2(-t.z, t.x) : rot === 'face' ? Math.atan2(-t.x, -t.z) : rot });
    };
    let last = -99;
    for (let i = 0; i < N; i++) {
      const c = turn(i), side = Math.sign(c);                                       // +off = côté gauche
      const tight = Math.abs(c) > 0.2;
      if (tight && Math.abs(turn(i - 7 + N)) <= 0.2 && i - last > 20) {                // entrée de virage serré
        last = i;
        for (const k of [-3, 3, 9]) put(side > 0 ? 'signL' : 'sign', i + k, -side * (hw + 3.4), 'face', 1.15);
        for (const k of [-16, -13, -10]) put('cone', i + k, side * (hw + 1.1), 0);
      }
      if (tight && i % 5 === 0) put('tires', i, side * (hw + 1.5), 'long');
      if (Math.abs(c) < 0.05 && i % 17 === 0 && Math.random() < 0.55) {
        const sd = Math.random() < 0.5 ? -1 : 1, off = sd * (hw + 1.8 + Math.random() * 1.6), r = Math.random() * 3;
        put('hay', i, off, r, 1.1); if (Math.random() < 0.5) put('hay', i + 3, off + sd * 0.4, r + 0.9);
      }
    }
    for (let k = 0; k < 1900; k++) {
      const i = (Math.random() * N) | 0, sd = Math.random() < 0.5 ? -1 : 1, off = sd * (hw + 1.0 + Math.pow(Math.random(), 1.6) * 13), p = splineSamples[i], t = splineTangents[i];
      if (dominantThemeAt(p.x + t.z * off, p.z - t.x * off).baseSurface === 'sand' && Math.random() > 0.15) continue;
      put('grass', i, off, Math.random() * 6.28, 0.9 + Math.random() * 0.9);
    }
  }

  rebuildInstances();
  // La pose des pyramides (flattenTerrainUnderObjects) peut écraser le sol de la
  // route. On ré-aplatit la route en dernier pour qu'elle ait toujours priorité.
  flattenTerrainUnderRoad();

  // 6) Race rules — checkpoints densifiés pour empêcher les raccourcis : 10 sur
  //    petit circuit, 20 sur moyen/grand (le tracé suit mieux le joueur).
  const cpc = 10;
  state.checkpointCount = cpc;
  if ($('cpCount'))    $('cpCount').value = cpc;
  if ($('cpCountVal')) $('cpCountVal').textContent = String(cpc);
  rebuildCheckpointVisuals();

  // 7) Water — union des thèmes (cf. _anyWater / _waterLevel calculés plus haut).
  if (_anyWater) {
    setWaterEnabled(true);
    setWaterLevel(_waterLevel);
    if ($('waterEnabled'))  $('waterEnabled').checked = true;
    if ($('waterLevel'))    $('waterLevel').value = _waterLevel;
    if ($('waterLevelVal')) $('waterLevelVal').textContent = _waterLevel.toFixed(1);
    if ($('waterLevelRow')) $('waterLevelRow').style.display = '';
  } else {
    setWaterEnabled(false);
    if ($('waterEnabled')) $('waterEnabled').checked = false;
    if ($('waterLevelRow')) $('waterLevelRow').style.display = 'none';
  }

  updateStatInfo();
  if (typeof syncSegmentPills === 'function') syncSegmentPills();

  if (track) rebuildPads();
  rebuildBackdrop();
  if (typeof syncBuilder === 'function') syncBuilder();
  if (opts.silent) return;
  commitUndoTransaction();
  markDirty();
  flashBanner('CIRCUIT GÉNÉRÉ', '#58a6ff');
}



// ────────── DÉCOR LOINTAIN (montagnes, nuages, sol à perte de vue) ──────────
// Reprend l'affiche : montagnes à facettes, nuages taillés, horizon chaud.
const backdrop = new THREE.Group();
scene.add(backdrop);
const _bdMat    = new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 1, envMapIntensity: 0 });
const _cloudMat = new THREE.MeshStandardMaterial({ color: 0xffffff, flatShading: true, roughness: 1, envMapIntensity: 0, fog: false, emissive: 0xffc9a0, emissiveIntensity: 0.35 });
const _groundMat = new THREE.MeshStandardMaterial({ color: 0x8cab45, roughness: 1, envMapIntensity: 0 });
let _clouds = null;
if (RENDU) {
  _bdMat.flatShading = false; _bdMat.envMapIntensity = _groundMat.envMapIntensity = 0.7;
  RENDU.matiere(_groundMat, 'sol-loin', { k: 0.12, grain: 0.7, ech: 0.12, sature: 0.8, lum: 0.34 });
}
const BACKDROP_THEME = {
  classique: { ground: 0x9ab05b, lo: 0xa58a6c, hi: 0xc9a48a },
  foret:     { ground: 0x92a956, lo: 0x8f9070, hi: 0xc0a488 },
  cote:      { ground: 0x3f9fb0, lo: 0x7f9a5a, hi: 0xd1aa78, few: true },
  desert:    { hill: 0xecca94, ground: 0xe0bd82, lo: 0xcf9a62, hi: 0xe2b27c },
  alpin:     { ground: 0x98ad5e, lo: 0x8b8578, hi: 0xf3ece2 },
  karting:   { ground: 0x8cab45, lo: 0x8f9a58, hi: 0xc99c70 },
};
function rebuildBackdrop() {
  while (backdrop.children.length) { const m = backdrop.children[0]; m.geometry.dispose(); backdrop.remove(m); }
  const T = BACKDROP_THEME[state.terrainTheme] || BACKDROP_THEME.classique;
  const S = TERRAIN_SIZE, half = S / 2;
  if (RENDU) { _bdMat.onBeforeCompile = () => {}; const sec = !!T.hill, neige = T === BACKDROP_THEME.alpin; RENDU.matiere(_bdMat, 'mont' + +sec + +neige, { k: 0.55, ech: 0.035, montagne: { haut: S * 0.16, sec, neige } }); }
  withSeed(7, () => {
    const parts = [];
    const n = T.few ? 16 : 34;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 + (Math.random() - 0.5) * 0.12;
      const d = half * (2.0 + Math.random() * 0.9), r = S * (0.14 + Math.random() * 0.15);
      const h = S * (0.07 + Math.random() * 0.11);
      const rg = new THREE.RingGeometry(0.001, 1, 11, 5).rotateX(-Math.PI / 2);
      const p = rg.attributes.position, sd = i * 3.7;
      for (let k = 0; k < p.count; k++) {
        const x = p.getX(k), z = p.getZ(k), q = Math.min(1, Math.hypot(x, z));
        const ridge = Math.sin(x * 5.1 + sd) * Math.cos(z * 4.3 - sd) + 0.5 * Math.sin((x - z) * 8.7 + sd * 2);
        const y = q > 0.98 ? 0 : h * Math.pow(1 - q, 0.85) * (1 + ridge * 0.24) + h * 0.10 * (1 - q) * ridge;
        p.setXYZ(k, x * r * 1.45 * (1 + ridge * 0.10), y, z * r * 1.15 * (1 + ridge * 0.10));
      }
      const mg = RENDU ? RENDU.montagne(r, h, sd) : rg;
      mg.rotateY(sd);
      mg.translate(Math.cos(a) * d, -S * 0.01, Math.sin(a) * d);
      parts.push(_grad(mg.toNonIndexed(), T.lo, T.hi));
    }
    // Collines arrondies entre la carte et les montagnes, avec leurs bois.
    const wood = [];
    for (let i = 0; i < (T.few ? 0 : 26); i++) {
      const a = (i / 26) * Math.PI * 2 + Math.random() * 0.15, d = half * (1.5 + Math.random() * 0.35), r = S * (0.1 + Math.random() * 0.09), fl = 0.34 + Math.random() * 0.16;
      if (!T.hill) for (let k = 0; k < 11; k++) {
        const u = (Math.random() * 2 - 1) * 0.62, w = (Math.random() * 2 - 1) * 0.62;
        wood.push([Math.cos(a) * d + u * r * 1.3, r * fl * Math.sqrt(1 - u * u - w * w) * 0.97 - r * 0.05, Math.sin(a) * d + w * r]);
      }
      const g = new THREE.IcosahedronGeometry(r, 3).scale(1.3, fl, 1).translate(Math.cos(a) * d, -r * 0.05, Math.sin(a) * d);
      parts.push(_grad(g, T.ground, T.hill || 0x9ab35a));
    }
    const m = new THREE.Mesh(mergeGeometries(parts), _bdMat);
    m.frustumCulled = false; backdrop.add(m);
    if (wood.length) {
      const src = T === BACKDROP_THEME.alpin ? 'pineSnow' : 'tree2', im = new THREE.InstancedMesh(OBJECT_DEFS[src].geo.clone(), OBJECT_DEFS[src].mat, wood.length);
      wood.forEach(([x, y, z], i) => im.setMatrixAt(i, _m4.compose(_v.set(x, y, z), _q.setFromAxisAngle(_pAx.set(0, 1, 0), i), _s.setScalar(3.2 + (i % 5) * 0.6))));
      im.frustumCulled = false; backdrop.add(im);
    }

    const cl = [];
    for (let i = 0; i < 15; i++) {
      const a = (i / 15) * Math.PI * 2 + Math.random() * 0.3, d = 1.1 + Math.random() * 0.5, y = 0.32 + Math.random() * 0.4, k = 0.05 + Math.random() * 0.05;
      for (const [x, yy, r] of [[-1.4, 0, 0.8], [-0.4, 0.25, 1.15], [0.8, 0.12, 0.95], [1.8, -0.05, 0.6]]) {
        const g = new THREE.IcosahedronGeometry(r * k, 1).scale(1.35, 0.62, 0.9).translate(x * k, yy * k, 0).rotateY(-a + Math.PI / 2);
        cl.push(g.translate(Math.cos(a) * d, y, Math.sin(a) * d));
      }
    }
    _clouds = new THREE.Mesh(mergeGeometries(cl), _cloudMat);
    _clouds.frustumCulled = false; _clouds.visible = !RENDU; backdrop.add(_clouds);
  });
  // Sol au-delà de la carte (cadre : la carte elle-même n'est pas recouverte).
  const shape = new THREE.Shape([[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([x, y]) => new THREE.Vector2(x * S * 4, y * S * 4)));
  const e = half - 0.5;
  shape.holes.push(new THREE.Path([[-e, -e], [-e, e], [e, e], [e, -e]].map(([x, y]) => new THREE.Vector2(x, y))));
  const g = new THREE.ShapeGeometry(shape).rotateX(-Math.PI / 2);
  _groundMat.color.setHex(T.ground);
  const gm = new THREE.Mesh(g, _groundMat);
  gm.position.y = T.few ? -0.35 : 0; gm.receiveShadow = false;
  backdrop.add(gm);
}
function updateBackdrop() {
  if (!_clouds) return;
  const far = camera.far * 0.42;
  _clouds.scale.setScalar(far);
  _clouds.position.set(camera.position.x, 0, camera.position.z);
  _clouds.rotation.y = performance.now() * 0.0000025;
}
function tintBackdrop(p, teinte) {
  const day = Math.min(1, p.sun.intensity / 2);
  _cloudMat.emissive.setHex(p.sky.horizon);
  _cloudMat.color.set(0xffffff); if (teinte) { _cloudMat.emissive.copy(teinte); _cloudMat.color.copy(teinte); }
  _cloudMat.emissiveIntensity = 0.12 + 0.28 * day;
}

// ── Murets à damier à l'extérieur des virages serrés (retiennent la voiture) ──
let cornerWallMesh = null;
let cornerWallSide = [];            // par point de piste : −1 / 0 / +1 (côté du muret)
const CORNER_WALL_OFF = 2.6;
const _checkTex = (() => {
  const c = document.createElement('canvas'); c.width = 64; c.height = 32;
  const g = c.getContext('2d');
  for (let y = 0; y < 2; y++) for (let x = 0; x < 4; x++) { g.fillStyle = (x + y) % 2 ? '#26221f' : '#f4eee4'; g.fillRect(x * 16, y * 16, 16, 16); }
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = THREE.RepeatWrapping; t.magFilter = THREE.NearestFilter; return t;
})();
const _railMetal = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.42, metalness: 0.3, side: THREE.DoubleSide });
const _wallMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, envMapIntensity: 0.8, side: THREE.DoubleSide });
let cornerRailMesh = null;
const _checkMat = new THREE.MeshStandardMaterial({ map: _checkTex, roughness: 0.9, side: THREE.DoubleSide });
function buildCornerWalls() {
  if (cornerWallMesh) { scene.remove(cornerWallMesh); cornerWallMesh.traverse(o => o.geometry.dispose()); cornerWallMesh = null; }
  if (cornerRailMesh) { scene.remove(cornerRailMesh); cornerRailMesh.geometry.dispose(); cornerRailMesh = null; }
  const S = splineSamples, T = splineTangents, N = S.length;
  cornerWallSide = new Array(N).fill(0);
  if (N < 20 || !state.roadClosed || state.roadWidth < 7) return;
  const lat = state.roadWidth / 2 + CORNER_WALL_OFF;
  // Pas de barrière en travers d'une autre portion de piste.
  const clear = (i, side) => {
    const x = S[i].x + T[i].z * side * lat, z = S[i].z - T[i].x * side * lat;
    for (let j = 0; j < N; j += 2) {
      const gap = Math.min(Math.abs(i - j), N - Math.abs(i - j)), d = Math.hypot(S[j].x - x, S[j].z - z);
      if ((gap > 25 && d < lat + 1) || (gap > 4 && d < state.roadWidth / 2 + 1)) return false;
    }
    return sampleSegmentType[i] !== 'bridge';
  };
  for (let i = 0; i < N; i++) {
    const a = T[(i - 3 + N) % N], b = T[(i + 3) % N];
    const p = S[(i - 3 + N) % N], q = S[(i + 3) % N];
    const turn = a.z * b.x - a.x * b.z;              // > 0 : tourne à gauche
    const k = Math.abs(Math.asin(Math.max(-1, Math.min(1, turn)))) / Math.max(0.5, Math.hypot(q.x - p.x, q.z - p.z));
    if (k < 0.036) continue;
    const side = turn > 0 ? -1 : 1;                  // extérieur du virage
    if (clear(i, side)) cornerWallSide[i] = side;
  }
  const isCheck = cornerWallSide.map(v => v !== 0), core = cornerWallSide.slice();
  for (let i = 0; i < N; i++) if (core[i]) for (let d = -16; d <= 16; d++) {
    const j = (i + d + N) % N;
    if (!cornerWallSide[j] && clear(j, core[i])) cornerWallSide[j] = core[i];
  }
  // Tout est en volume : un profil [écart vers l'extérieur, hauteur] tiré le long de la piste.
  const solid = () => ({ pos: [], col: [] }), rail = solid(), wall = solid(), pos = [], uv = [], _c = new THREE.Color();
  const at = (n, side, o, y) => [S[n].x + T[n].z * side * (lat + o), S[n].y + y, S[n].z - T[n].x * side * (lat + o)];
  const tri = (out, hex, ...pts) => { _c.setHex(hex); for (const q of pts) { out.pos.push(...q); out.col.push(_c.r, _c.g, _c.b); } };
  const extrude = (out, i, j, side, prof, hex) => {
    const A = prof.map(([o, y]) => at(i, side, o, y)), B = prof.map(([o, y]) => at(j, side, o, y)), n = prof.length;
    for (let k = 0; k < n; k++) { const m = (k + 1) % n; tri(out, hex, A[k], B[k], A[m], A[m], B[k], B[m]); }
  };
  const cap = (out, n, side, prof, hex) => { const A = prof.map(([o, y]) => at(n, side, o, y)); for (let k = 1; k < A.length - 1; k++) tri(out, hex, A[0], A[k], A[k + 1]); };
  const box = (out, n, side, o0, o1, y0, y1, len, hex) => {     // bloc posé au point n, long de len dans le sens de la piste
    const q = [];
    for (const d of [-len / 2, len / 2]) for (const [o, y] of [[o0, y0], [o1, y0], [o1, y1], [o0, y1]]) { const p = at(n, side, o, y); q.push([p[0] + T[n].x * d, p[1], p[2] + T[n].z * d]); }
    for (const [a, b, c, d] of [[0, 1, 2, 3], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]]) tri(out, hex, q[a], q[b], q[c], q[a], q[c], q[d]);
  };
  // glissière : tôle pliée en W, avec son épaisseur
  const W = [[0.02, 0.40], [-0.08, 0.47], [-0.08, 0.54], [0.02, 0.62], [0.02, 0.66], [-0.08, 0.74], [-0.08, 0.81], [0.02, 0.88]];
  const BEAM = [...W, ...W.slice().reverse().map(([o, y]) => [o + 0.05, y])];
  const FOOT = [[-0.12, -0.5], [-0.12, 0.12], [0, 0.24], [0.34, 0.24], [0.46, 0.12], [0.46, -0.5]], TOP = [[-0.05, 0.94], [-0.05, 1.06], [0.01, 1.11], [0.33, 1.11], [0.39, 1.06], [0.39, 0.94]];
  const CORE = [[0, 0.24], [0, 0.94], [0.34, 0.94], [0.34, 0.24]];
  const same = (a, b) => cornerWallSide[a] === cornerWallSide[b];
  let run = 0;
  for (let i = 0; i < N; i++) {
    const j = (i + 1) % N, h = (i - 1 + N) % N, side = cornerWallSide[i];
    if (!side || cornerWallSide[j] !== side) continue;
    const check = isCheck[i] && isCheck[j];
    const prev = !same(h, i) ? 0 : isCheck[h] && isCheck[i] ? 2 : 1, jj = (j + 1) % N, next = !same(j, jj) ? 0 : isCheck[j] && isCheck[jj] ? 2 : 1;
    if (!check) {
      extrude(rail, i, j, side, BEAM, 0xd3d8dd);
      if (i % 3 === 0) {
        box(rail, i, side, 0.17, 0.31, -0.5, 0.96, 0.16, 0x8f979f);        // poteau
        box(rail, i, side, 0.05, 0.18, 0.50, 0.78, 0.20, 0x6f767d);        // cale
        box(rail, i, side, -0.10, -0.07, 0.60, 0.68, 0.16, 0xff9a1f);      // catadioptre
      }
      if (!prev) box(rail, i, side, -0.14, 0.14, 0.34, 0.94, 0.5, 0xf2b01e);
      if (!next) box(rail, j, side, -0.14, 0.14, 0.34, 0.94, 0.5, 0xf2b01e);
      continue;
    }
    extrude(wall, i, j, side, FOOT, 0xb9b1a4);
    extrude(wall, i, j, side, TOP, (i >> 1) % 2 ? 0xd8362a : 0xf6f1e8);
    if (prev !== 2) for (const [q, c] of [[FOOT, 0xb9b1a4], [CORE, 0xf4eee4], [TOP, 0xd8362a]]) cap(wall, i, side, q, c);
    if (next !== 2) for (const [q, c] of [[FOOT, 0xb9b1a4], [CORE, 0xf4eee4], [TOP, 0xd8362a]]) cap(wall, j, side, q, c);
    const L = Math.hypot(S[j].x - S[i].x, S[j].z - S[i].z) / 1.9;
    for (const o of [0, 0.34]) {                                            // damier sur les deux faces
      const a = at(i, side, o, 0.24), b = at(i, side, o, 0.94), c = at(j, side, o, 0.24), d = at(j, side, o, 0.94);
      pos.push(...a, ...b, ...c, ...b, ...d, ...c); uv.push(run, 0, run, 1, run + L, 0, run, 1, run + L, 1, run + L, 0);
    }
    run += L;
  }
  const mesh = (out, mat) => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(out.pos, 3));
    if (out.col) g.setAttribute('color', new THREE.Float32BufferAttribute(out.col, 3)); else g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    g.computeVertexNormals();
    const m = new THREE.Mesh(g, mat); m.castShadow = m.receiveShadow = true; m.frustumCulled = false; return m;
  };
  if (rail.pos.length) scene.add(cornerRailMesh = mesh(rail, _railMetal));
  if (!pos.length) return;
  scene.add(cornerWallMesh = mesh({ pos }, _checkMat));
  cornerWallMesh.add(mesh(wall, _wallMat));
}
function enforceCornerWalls() {
  if (!cornerWallMesh) return;
  const i = nearestSplineIdx(car.position.x, car.position.z, car.position.y);
  const side = cornerWallSide[i];
  if (!side) return;
  const s = splineSamples[i], t = splineTangents[i];
  if (car.position.y > s.y + 1.6) return;            // passé par-dessus en vol
  const latNow = ((car.position.x - s.x) * t.z - (car.position.z - s.z) * t.x) * side;
  // Retient côté piste. Déjà dehors : on laisse revenir en roulant, sans jamais tirer la voiture vers la route.
  const mur = state.roadWidth / 2 + CORNER_WALL_OFF, avant = ((car._avX - s.x) * t.z - (car._avZ - s.z) * t.x) * side;
  const lim = mur - CAR_RADIUS;
  if (latNow <= lim || avant >= mur || latNow < avant) return;
  car.position.x -= t.z * side * (latNow - lim);
  car.position.z += t.x * side * (latNow - lim);
  const v0 = Math.abs(car.velocity);
  slideAlongWall(t);
  GameAudio.crash((v0 - Math.abs(car.velocity)) / car.maxSpeed);
}

// ── Fanions de couleur le long des ponts ──
const flagGroup = new THREE.Group();
scene.add(flagGroup);
const _flagMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.8, side: THREE.DoubleSide });
function buildBridgeFlags() {
  while (flagGroup.children.length) { const m = flagGroup.children[0]; m.geometry.dispose(); flagGroup.remove(m); }
  const cols = [0xe0a32e, 0xd23b2b, 0x3f7fc4, 0xf4eee4], parts = [];
  let run = 0, k = 0;
  for (let i = 1; i < splineSamples.length; i++) {
    if (sampleSegmentType[i] !== 'bridge') { run = 0; continue; }
    const s = splineSamples[i], t = splineTangents[i], prev = splineSamples[i - 1];
    run -= Math.hypot(s.x - prev.x, s.z - prev.z);
    if (run > 0) continue;
    run = 11;
    for (const side of [-1, 1]) {
      const x = s.x + t.z * side * (state.roadWidth / 2 + 0.44), z = s.z - t.x * side * (state.roadWidth / 2 + 0.44);
      parts.push(_tint(new THREE.CylinderGeometry(0.045, 0.06, 2.5, 8).translate(x, s.y + 1.75, z), 0xe9e2d6));
      const cloth = new THREE.BoxGeometry(0.04, 0.55, 1.05, 1, 1, 6).translate(0, 0, 0.55), v = cloth.attributes.position;   // toile qui ondule et s'affine
      for (let q = 0; q < v.count; q++) { const u = v.getZ(q); v.setX(q, v.getX(q) + Math.sin(u * 5) * 0.09 * u); v.setY(q, v.getY(q) * (1 - 0.35 * u) - 0.06 * u); }
      cloth.computeVertexNormals();
      parts.push(_tint(cloth.rotateY(Math.atan2(t.x, t.z)).translate(x, s.y + 2.65, z), cols[k++ % 4]));
      parts.push(_tint(new THREE.SphereGeometry(0.09, 8, 6).translate(x, s.y + 3.03, z), 0xe0a32e));
    }
  }
  const N = splineSamples.length;
  if (state.roadClosed && N > 80) for (const f of [0.045, 0.36, 0.66]) {
    // Jamais là où une autre portion de piste passe (dessus, dessous ou à côté).
    const half = state.roadWidth / 2 + 2.1, H = 6.2;
    let i = -1;
    for (let d = 0; d < 60 && i < 0; d++) {
      const q = (Math.floor(N * f) + (d % 2 ? -1 : 1) * (d >> 1) + N) % N, a = splineSamples[q];
      if (sampleSegmentType[q] !== 'bridge' && !splineSamples.some((b, j) => Math.min(Math.abs(j - q), N - Math.abs(j - q)) > 14 && Math.hypot(b.x - a.x, b.z - a.z) < half + state.roadWidth / 2 + 1.5)) i = q;
    }
    if (i < 0) continue;
    const s = splineSamples[i], t = splineTangents[i], at = u => [s.x + t.z * u * half, s.z - t.x * u * half];
    for (const u of [-1, 1]) {
      const [x, z] = at(u);
      for (let k = 0; k < 7; k++) parts.push(_tint(new THREE.CylinderGeometry(0.10, 0.10, 0.96, 10).translate(x, s.y + 0.1 + k * 0.94, z), k % 2 ? 0xf6f1e8 : 0xd8362a));
      parts.push(_tint(new RoundedBoxGeometry(0.8, 0.7, 0.8, 1, 0.08).translate(x, s.y, z), 0xb9b1a4), _tint(new THREE.SphereGeometry(0.17, 10, 8).translate(x, s.y + 6.3, z), 0xe0a32e));
    }
    const ry = Math.atan2(-t.x, t.z);
    for (let q = 0; q < 15; q++) {
      const u = -1 + (q + 0.5) * 2 / 15, [x, z] = at(u), y = s.y + H - (1 - u * u) * 1.1;
      const tri = new THREE.ConeGeometry(0.42, 0.85, 3, 1).scale(1, 1, 0.12).rotateX(Math.PI).rotateY(ry).translate(x, y - 0.42, z);
      parts.push(_tint(tri, cols[q % 4]));
      parts.push(_tint(new THREE.BoxGeometry(half * 2 / 15 + 0.05, 0.04, 0.04).rotateY(ry).translate(x, y, z), 0xf4eee4));
    }
  }
  if (!parts.length) return;
  const m = new THREE.Mesh(mergeGeometries(parts.map(p => p.index ? p.toNonIndexed() : p)), _flagMat);
  m.castShadow = true; flagGroup.add(m);
}


// ────────── TRACÉS EN BLOCS ──────────
// Pose un tracé (pieces.js) sur la route : points avec hauteur + ponts là où la
// piste passe nettement au-dessus du sol.
function setTrackPoints(track) {
  roadPoints.length = 0;
  segmentTypes.length = 0;
  for (const p of track.pts) {
    const v = new THREE.Vector3(p.x, 0, p.z);
    v.h = p.h;
    roadPoints.push(v);
  }
  state.roadClosed = track.closed;
  const K = roadPoints.length, segs = track.closed ? K : K - 1;
  for (let i = 0; i < segs; i++) {
    const a = roadPoints[i], b = roadPoints[(i + 1) % K];
    let clear = 0;
    for (const t of [0, 0.5, 1]) {
      const x = a.x + (b.x - a.x) * t, z = a.z + (b.z - a.z) * t;
      clear = Math.max(clear, a.h + (b.h - a.h) * t - sampleNaturalHeightAt(x, z));
    }
    segmentTypes.push(clear > 2.3 ? 'bridge' : 'normal');
  }
  state.pieces = track.pieces ? track.pieces.slice() : null;
  state.pads = track.pads.map(q => ({ x: +q.x.toFixed(2), z: +q.z.toFixed(2), a: +q.a.toFixed(4) }));
}

// ── Plaques turbo ──
const padGroup = new THREE.Group();
scene.add(padGroup);
// Plaque sombre encadrée, chevrons lumineux qui défilent, ailerons de chaque côté.
const PAD_LEN = 7, PAD_HALF_W = 2.6;
const _padCanvas = (w, h, draw) => {
  const c = document.createElement('canvas'); c.width = w; c.height = h; draw(c.getContext('2d'), w, h);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8; return t;
};
const _padPlateTex = _padCanvas(384, 512, (g, w, h) => {
  g.fillStyle = '#23262d'; g.beginPath(); g.roundRect(4, 4, w - 8, h - 8, 46); g.fill();
  g.lineWidth = 14; g.strokeStyle = '#fff3d6'; g.beginPath(); g.roundRect(15, 15, w - 30, h - 30, 38); g.stroke();
  g.lineWidth = 9; g.strokeStyle = '#ff8a1c'; g.beginPath(); g.roundRect(34, 34, w - 68, h - 68, 26); g.stroke();
});
const _padArrowTex = _padCanvas(256, 128, (g, w, h) => {
  // un chevron épais, dégradé du rouge (queue) au jaune (pointe), qui se répète sans couture
  const l = g.createLinearGradient(0, h, 0, 0); l.addColorStop(0, '#ff4a1c'); l.addColorStop(0.55, '#ff9d1e'); l.addColorStop(1, '#ffe873');
  g.fillStyle = l;
  for (const y of [-h, 0, h]) { g.beginPath(); g.moveTo(10, y + 92); g.lineTo(w / 2, y + 12); g.lineTo(w - 10, y + 92); g.lineTo(w - 10, y + 150); g.lineTo(w / 2, y + 70); g.lineTo(10, y + 150); g.fill(); }
});
_padArrowTex.wrapT = THREE.RepeatWrapping;
const _padMat = (map, k) => new THREE.MeshBasicMaterial({ map, transparent: true, depthWrite: false, toneMapped: false, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1 - k, polygonOffsetUnits: -1 - k });     // à plat sur la route : plus décalée, elle passerait devant les roues
const _padPlateMat = _padMat(_padPlateTex, 0), _padArrowMat = _padMat(_padArrowTex, 1);
const _padFinMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5 });
const _padGlowMat = new THREE.MeshBasicMaterial({ color: 0xffb52e, toneMapped: false });
function rebuildPads() {
  while (padGroup.children.length) { const m = padGroup.children[0]; m.geometry.dispose(); padGroup.remove(m); }
  if (!splineSamples.length) return;
  const N = splineSamples.length;
  for (const q of state.pads) {
    const i0 = nearestSplineIdx(q.x, q.z), s = splineSamples[i0], sx = Math.sin(q.a), sz = Math.cos(q.a);
    q.y = s.y;
    const at = (u, v) => [q.x + sx * v + sz * u, q.z + sz * v - sx * u];       // u : travers, v : sens de la course
    const roadY = v => {                                                       // hauteur de la route, pente comprise
      const [x, z] = at(0, v), i = nearestSplineIdx(x, z, s.y), a = splineSamples[i], t = splineTangents[i], d = (x - a.x) * t.x + (z - a.z) * t.z;
      const b = splineSamples[Math.max(0, Math.min(N - 1, i + (d > 0 ? 1 : -1)))], l = Math.hypot(b.x - a.x, b.z - a.z) || 1;
      return a.y + (b.y - a.y) * Math.min(1, Math.abs(d) / l);
    };
    const sheet = (hw, hl, y, mat, rep, order) => {
      const pos = [], uv = [], idx = [], R = 10;
      for (let r = 0; r <= R; r++) for (const e of [-1, 1]) {
        const v = -hl + 2 * hl * r / R, [x, z] = at(e * hw, v);
        pos.push(x, roadY(v) + y, z); uv.push((e + 1) / 2, r / R * rep);
        if (r && e > 0) { const k = r * 2; idx.push(k - 2, k - 1, k, k - 1, k + 1, k); }
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2)); g.setIndex(idx);
      const m = new THREE.Mesh(g, mat); m.renderOrder = order; padGroup.add(m);
    };
    sheet(PAD_HALF_W, PAD_LEN / 2, 0.126, _padPlateMat, 1, 11);
    sheet(PAD_HALF_W - 0.62, PAD_LEN / 2 - 0.62, 0.13, _padArrowMat, 4, 12);
    // Ailerons : hors de la chaussée, et jamais sur une autre portion de piste ni sur un pont.
    const solid = [], glow = [], off = state.roadWidth / 2 + 1.25;
    if (sampleSegmentType[i0] !== 'bridge') for (const sd of [-1, 1]) for (let k = 0; k < 3; k++) {
      const v = -2.3 + k * 2.1, h = 0.75 + k * 0.28, [x, z] = at(sd * off, v), y = roadY(v) - 0.05;
      if (splineSamples.some(o => Math.hypot(o.x - x, o.z - z) < state.roadWidth / 2 + 0.6)) continue;
      const fin = (w, y0, y1, a, b) => {                                        // lame penchée vers l'avant
        const f = new THREE.Shape(); f.moveTo(a + y0 * 0.75, y0); f.lineTo(b + y0 * 0.75, y0); f.lineTo(b + y1 * 0.75, y1); f.lineTo(a + y1 * 0.75, y1);
        return new THREE.ExtrudeGeometry(f, { depth: w, bevelEnabled: false }).translate(0, 0, -w / 2).rotateY(-Math.PI / 2 + q.a).translate(x, y, z);
      };
      solid.push(_tint(new RoundedBoxGeometry(0.5, 0.22, 1.5, 1, 0.06).rotateY(q.a).translate(x + sx * 0.25, y + 0.08, z + sz * 0.25), 0x2b2f36));
      solid.push(_tint(fin(0.24, 0.12, h, -0.45, 0.25), k % 2 ? 0xf6f1e8 : 0xd8362a));
      glow.push(fin(0.28, 0.12, h + 0.03, 0.25, 0.42));
    }
    if (solid.length) {
      const m = new THREE.Mesh(mergeGeometries(solid), _padFinMat); m.castShadow = true; padGroup.add(m);
      padGroup.add(new THREE.Mesh(mergeGeometries(glow), _padGlowMat));
    }
  }
}
function animatePads(t) {
  if (!state.pads.length) return;
  _padArrowTex.offset.y = -(t * 1.6) % 1;
  _padGlowMat.color.setRGB(1, 0.52 + 0.22 * Math.sin(t * 6), 0.10 + 0.10 * Math.sin(t * 6));
}
function checkPads(c, pos) {
  for (const q of state.pads) {
    const dx = pos.x - q.x, dz = pos.z - q.z;
    const along = dx * Math.sin(q.a) + dz * Math.cos(q.a);
    const side  = dx * Math.cos(q.a) - dz * Math.sin(q.a);
    if (Math.abs(along) < PAD_LEN * 0.6 && Math.abs(side) < PAD_HALF_W + 0.5 && Math.abs(pos.y - (q.y || 0)) < 2) {
      if (c === car && !(car.padTime > 0.6)) GameAudio.boost();
      c.padTime = 0.9;
    }
  }
}

// ────────── CAMPAGNE ──────────
const CAMP_KEY = 'terrain-editor:campaign';
function isCampaignId(id) { return typeof id === 'string' && id.startsWith('camp:'); }
let _campCache = null;
// Records d'avant la conduite plus lourde (décembre 2026, sans « v ») : la voiture allait plus vite, ils seraient
// imbattables. On les allonge comme les temps des médailles : la médaille gagnée reste la même ; le fantôme part.
const ANCIENS_AUTEURS = { premier: 14417, clairiere: 18833, plage: 20750, ponts: 23783, desert: 22583, epingles: 26983, altitude: 29550, foret: 28433, vitesse: 30033, final: 34117 };
const ANCIENS_TEMPS = { pluie: 1.12, orage: 1.18, neige: 1.265 };
function convertirRecords(all) {
  for (const [cle, r] of Object.entries(all)) {
    if (!r || r.v) continue;
    const [id, m = 'sec'] = cle.split('@'), c = CAMPAIGN.find(x => x.id === id);
    if (c && ANCIENS_AUTEURS[id]) r.bestLapMs *= c.authorMs / ANCIENS_AUTEURS[id] * (METEO[m]?.temps || 1) / (ANCIENS_TEMPS[m] || METEO[m]?.temps || 1);
    r.ghost = null; r.v = 2;
  }
}
function campaignProgress() {
  if (_campCache) return _campCache;
  try { _campCache = JSON.parse(localStorage.getItem(CAMP_KEY)) || {}; } catch (_) { _campCache = {}; }
  convertirRecords(_campCache);
  return _campCache;
}
// Fantôme allégé pour la sauvegarde : 10 positions par seconde, arrondies (environ 80 Ko → 12 Ko).
function ghostLeger(g) {
  if (g.leger || !Array.isArray(g.samples)) return g;
  const r = (v, k) => Math.round(v * k) / k, n = g.samples.length;
  return { leger: 1, lapMs: g.lapMs, samples: g.samples.filter((s, i) => i % 3 === 0 || i === n - 1).map(s => ({ t: Math.round(s.t), x: r(s.x, 100), y: r(s.y, 100), z: r(s.z, 100), h: r(s.h, 1000) })) };
}
function saveCampaignRecord(id, lapMs, ghostRec) {
  const all = campaignProgress();
  const old = all[id];
  if (old && old.bestLapMs <= lapMs) return false;
  all[id] = { bestLapMs: lapMs, bestLapDate: Date.now(), ghost: ghostRec || null, v: 2 };
  for (const r of Object.values(all)) if (r.ghost) r.ghost = ghostLeger(r.ghost);
  // Plus de place : on lâche les fantômes les plus vieux, jamais les temps.
  for (;;) {
    try { localStorage.setItem(CAMP_KEY, JSON.stringify(all)); break; } catch (e) {
      const vieux = Object.values(all).filter(r => r.ghost).sort((a, b) => a.bestLapDate - b.bestLapDate)[0];
      if (!vieux) { console.warn('Progression non enregistrée :', e); break; }
      vieux.ghost = null;
    }
  }
  return true;
}
// Un record par météo : « foret » au sec, « foret@orage » sous l'orage.
function campaignKey(id, meteo = meteoCourse()) { return meteo === 'sec' ? id : id + '@' + meteo; }
// Meilleure performance toutes météos confondues → { ms, meteo, medal } ou null.
function campaignBest(c) {
  let best = null;
  for (const m of Object.keys(METEO)) {
    const r = campaignProgress()[campaignKey(c.id, m)]; if (!r) continue;
    const note = r.bestLapMs / (METEO[m].temps || 1);
    if (!best || note < best.note) best = { note, ms: r.bestLapMs, meteo: m, medal: medalFromTimes(r.bestLapMs, medalTimes(c.authorMs, MEDAL_PCT_DEFAULT, m)) };
  }
  return best;
}
function campaignMedal(c) { const b = campaignBest(c); return b ? b.medal : null; }
function campaignUnlocked() {
  return OPEN_AT_START + CAMPAIGN.filter(c => campaignMedal(c)).length;
}
// Ouvert : dans les premiers, ou déjà gagné (l'ordre des circuits a changé depuis).
function campaignOpen(i, open = campaignUnlocked()) { return i < open || !!campaignMedal(CAMPAIGN[i]); }

const _campTracks = {};
function campaignTrack(c) {
  if (!_campTracks[c.id]) {
    const t = buildTrack(c.pieces, { x: 0, z: 0, a: 0, h: 1.2 });
    const b = trackBounds(t.pts);
    for (const p of t.pts)  { p.x -= b.cx; p.z -= b.cz; }
    for (const p of t.pads) { p.x -= b.cx; p.z -= b.cz; }
    t.pieces = parsePieces(c.pieces);
    _campTracks[c.id] = t;
  }
  return _campTracks[c.id];
}

const THEME_TINT = { classique: '#4f9a43', foret: '#2f7a4a', cote: '#3c97a8', desert: '#c98f3f', alpin: '#6f86a8' };
// Illustration du décor (écran de chargement et cartes).
function circuitArt(c) {
  return c.tod === 'nuit' ? 'nuit' : (['desert', 'cote', 'alpin'].includes(c.theme) ? c.theme : 'accueil');
}
// Affiche d'un circuit : photo prise dans le jeu, avec son décor et sa météo (docs/outils/photo-accueil.mjs).
function affiche(id, taille = '') { return `img/c/${id}${RENDU ? '-r' : ''}${taille}.webp`; }
// Temps annoncé sur les cartes : celui du circuit, ou celui choisi dans la liste.
function syncCampaignMeteo() {
  document.querySelectorAll('#campaignList [data-m]').forEach(e => { const m = METEO[state.meteoChoisie || e.dataset.m]; e.title = m.nom; const t = e.querySelector('.camp-temps'); if (t) t.textContent = ' · ' + m.nom; });
}
$('campaignMeteo').innerHTML = '<option value="">Celle du circuit</option>' + Object.entries(METEO).map(([k, m]) => `<option value="${k}">${m.nom}</option>`).join('');
$('campaignMeteo').addEventListener('change', e => { state.meteoChoisie = e.target.value || null; syncCampaignMeteo(); });
$('campaignDiff').addEventListener('change', e => choisirDifficulte(e.target.value));
function openCampaign() {
  campaignTab('histoire');
  $('campaignDiff').value = state.aiDifficulty;
  state.meteoChoisie = null;
  $('campaignMeteo').value = '';
  const open = campaignUnlocked(), gagnes = CAMPAIGN.filter(c => campaignMedal(c));
  const suivant = CAMPAIGN.findIndex((c, i) => campaignOpen(i, open) && !campaignMedal(c));
  $('campaignCount').textContent = gagnes.length + ' / ' + CAMPAIGN.length + ' médailles';
  const carte = (c, i) => {
    const locked = !campaignOpen(i, open), rec = campaignBest(c), medal = rec && rec.medal;
    return `<button class="camp-card${locked ? ' locked' : ''}${i === suivant ? ' suivant' : ''}" data-camp="${c.id}" data-m="${c.meteo || 'sec'}" ${locked ? 'disabled' : ''} style="--tint:${THEME_TINT[c.theme]};--art:url(${affiche(c.id, '-mini')})">
      <span class="camp-map">${trackSVG(campaignTrack(c).pts)}<span class="camp-num">${i + 1}</span>${medal ? `<span class="medal-dot medal-${medal}" role="img" aria-label="Médaille ${MEDAL_NAME[medal]}"></span>` : ''}</span>
      <span class="camp-name">${c.name}</span>
      <span class="camp-info">${locked ? '🔒 Encore ' + (i + 1 - open) + ' médaille' + (i + 1 - open > 1 ? 's' : '') : (rec ? fmtTime(rec.ms) : 'À découvrir') + '<span class="camp-temps"></span>'}</span>
    </button>`;
  };
  $('campaignList').innerHTML = NIVEAUX.map((nom, k) => {
    const L = CAMPAIGN.slice(k * 10, k * 10 + 10);
    return `<h3 class="camp-niveau">${nom}<small>${L.filter(c => gagnes.includes(c)).length} / ${L.length}</small></h3><div class="camp-grid">${L.map((c, i) => carte(c, k * 10 + i)).join('')}</div>`;
  }).join('');
  syncCampaignMeteo();
  openModal('campaignModal');
}
// « Jouer » : onglet Mode Histoire ou Mes circuits.
function campaignTab(tab) {
  document.querySelectorAll('[data-camp-tab]').forEach(b => b.classList.toggle('active', b.dataset.campTab === tab));
  document.querySelectorAll('[data-camp-page]').forEach(p => { p.hidden = p.dataset.campPage !== tab; });
  $('campaignCount').hidden = tab !== 'histoire';
  if (tab !== 'miens') return;
  $('mesCircuitsList').innerHTML = loadUnifiedCircuits().map(c => {
    const ms = typeof c.bestLapMs === 'number' ? c.bestLapMs : c.data?.records?.bestLapMs ?? null, pts = c.data?.road?.points;
    return `<button class="camp-card" data-mien="${escapeHtml(c.id)}" style="--tint:${THEME_TINT.classique};--art:none">
      <span class="camp-map">${pts && pts.length > 2 ? trackSVG(pts) : c.thumb ? `<img src="${escapeHtml(c.thumb)}" alt="" loading="lazy">` : ''}</span>
      <span class="camp-name">${escapeHtml(c.name)}</span>
      <span class="camp-info">${ms != null ? fmtTime(ms) : 'Pas encore de temps'}</span>
    </button>`;
  }).join('') + '<button class="camp-card camp-creer" data-mien="">+ Créer un circuit</button>';
}
document.addEventListener('click', e => {
  const t = e.target.closest('[data-camp-tab]'), m = e.target.closest('[data-mien]');
  if (t) campaignTab(t.dataset.campTab);
  if (!m) return;
  closeModal('campaignModal');
  if (!m.dataset.mien) { $('buildBlocksBtn').click(); return; }
  state.circuitsListMode = 'play';
  openPreRace(m.dataset.mien, () => { closeModal('circuitsModal'); openCampaign(); campaignTab('miens'); });
  openModal('circuitsModal');
});
document.addEventListener('click', e => {
  const b = e.target.closest && e.target.closest('[data-camp]');
  if (b && !b.disabled) playCampaign(b.dataset.camp);
});

function multiCampaignEntries() {
  return CAMPAIGN.filter((c, i) => campaignOpen(i)).map(c => ({ id: 'camp:' + c.id, name: c.name, svg: trackSVG(campaignTrack(c).pts), bestLapMs: campaignProgress()[c.id]?.bestLapMs ?? null }));
}

function loadCampaignCircuit(c) {
  setTerrainSize(CAMPAIGN_SIZE);
  withSeed(c.seed, () => generateRandomCircuit({ track: campaignTrack(c), themes: [c.theme], silent: true }));
  state.currentCircuitId = 'camp:' + c.id;
  state.medals = { authorMs: c.authorMs || null, sig: trackSig(), pct: { ...MEDAL_PCT_DEFAULT } };
  state.lapTarget = c.laps;
  state.raceReverse = false;
  state.raceMoment = c.tod;
}
function playCampaign(id) {
  const c = CAMPAIGN.find(x => x.id === id);
  if (!c) return;
  closeModal('campaignModal');
  $('raceEndModal').style.display = 'none';
  $('loadVeil').style.display = 'flex';
  { const m = METEO[METEO_FORCEE || state.meteoChoisie || c.meteo || 'sec']; $('loadVeilName').textContent = c.name + ' ' + m.emoji; }
  const temps = METEO_FORCEE || state.meteoChoisie || c.meteo || 'sec';       // météo changée avant de partir : l'image d'un circuit qui a ce temps-là
  $('loadVeil').style.backgroundImage = `url(${affiche(((c.meteo || 'sec') === temps ? c : CAMPAIGN.find(x => (x.meteo || 'sec') === temps) || c).id)})`;
  // Laisse l'écran de chargement s'afficher avant le calcul du décor.
  setTimeout(() => {
    try {
      loadCampaignCircuit(c);
      hideStartScreen();
      state.playMode = true;
      enterTestMode(state.aiCount || 3);
      state.playMode = true;
    } finally {
      requestAnimationFrame(() => { $('loadVeil').style.display = 'none'; });
    }
  }, 60);
}
// Fin de course : bouton « Circuit suivant » si la suite est ouverte.
function syncCampaignResult() {
  const btn = $('raceEndNextBtn');
  const i = CAMPAIGN.findIndex(c => 'camp:' + c.id === state.currentCircuitId);
  const next = i >= 0 ? CAMPAIGN[i + 1] : null;
  const ok = !!next && !multi.active && campaignOpen(i + 1);
  btn.style.display = ok ? '' : 'none';
  $('raceEndReplayBtn').classList.toggle('primary', !ok);
  btn.onclick = ok ? () => { exitTestMode(); state.meteoChoisie = null; playCampaign(next.id); } : null;
}

// ────────── ÉDITEUR EN BLOCS ──────────
const builder = { origin: null, msg: '' };
const _ghostArrow = new THREE.Mesh(
  new THREE.ConeGeometry(1.6, 4, 4).rotateX(Math.PI / 2),
  new THREE.MeshBasicMaterial({ color: 0xffd23a })
);
_ghostArrow.visible = false;
scene.add(_ghostArrow);

// Caméra de construction : gauche = attraper le terrain, droite = tourner,
// molette = zoom vers la souris ; au doigt : un doigt glisse, deux zooment et tournent.
const _bcam = { on: false, fly: null };
function syncBuildCamera(dt) {
  const on = state.tool === 'blocks' && state.uiTab === 'edit' && !state.testMode && !_paused && !multi.active && $('startScreen').style.display === 'none';
  if (on !== _bcam.on) {
    _bcam.on = on; _bcam.fly = null;
    $('buildCam').style.display = on ? '' : 'none';
    renderer.domElement.classList.toggle('grab', on);
    if (on) {
      if (_cameraModeActive) setCameraMode(false);
      controls.mouseButtons = { LEFT: THREE.MOUSE.PAN, MIDDLE: THREE.MOUSE.ROTATE, RIGHT: THREE.MOUSE.ROTATE };
      controls.touches = { ONE: THREE.TOUCH.PAN, TWO: THREE.TOUCH.DOLLY_ROTATE };
    } else if (!_specControlsOn) {
      controls.mouseButtons = { LEFT: null, MIDDLE: THREE.MOUSE.ROTATE, RIGHT: null };
      controls.touches = { ONE: null, TWO: THREE.TOUCH.DOLLY_PAN };
    }
    controls.zoomToCursor = on; controls.panSpeed = on ? 1 : 1.2; controls.rotateSpeed = on ? 0.7 : 1;
    controls.minDistance = on ? 22 : 10; controls.maxDistance = on ? 280 : 200; controls.maxPolarAngle = Math.PI * (on ? 0.43 : 0.49);
  }
  if (!on) return;
  const f = _bcam.fly;
  if (f) {                                             // trajet doux vers la vue demandée
    f.t = Math.min(1, f.t + dt / 0.45);
    const k = f.t * f.t * (3 - 2 * f.t), a = f.a0 + (f.a1 - f.a0) * k, e = f.e0 + (f.e1 - f.e0) * k, d = f.d0 + (f.d1 - f.d0) * k;
    controls.target.lerpVectors(f.p0, f.p1, k);
    camera.position.set(controls.target.x + Math.sin(a) * Math.cos(e) * d, controls.target.y + Math.sin(e) * d, controls.target.z + Math.cos(a) * Math.cos(e) * d);
    if (f.t >= 1) _bcam.fly = null;
  }
  // On ne peut pas perdre la carte de vue.
  const lim = TERRAIN_SIZE / 2, T = controls.target, x = Math.max(-lim, Math.min(lim, T.x)), z = Math.max(-lim, Math.min(lim, T.z));
  camera.position.x += x - T.x; camera.position.z += z - T.z; camera.position.y -= T.y; T.set(x, 0, z);
}
function buildFly({ to, turn = 0, zoom = 1, dist, tilt }) {
  const v = camera.position.clone().sub(controls.target), d = v.length(), a = Math.atan2(v.x, v.z), e = Math.asin(v.y / d), g = _bcam.fly;
  const base = g ? { a: g.a1, d: g.d1, e: g.e1, p: g.p1 } : { a, d, e, p: controls.target };   // clics rapides : ils s'ajoutent
  _bcam.fly = { t: 0, a0: a, a1: base.a + turn, d0: d, d1: Math.max(26, Math.min(270, dist || base.d * zoom)), e0: e, e1: tilt || base.e, p0: controls.target.clone(), p1: (to || base.p).clone() };
}
// Toute la piste à l'écran, au-dessus de la barre de blocs.
function buildSeeAll() {
  if (!roadPoints.length) return;
  const b = new THREE.Box3().setFromPoints(roadPoints), c = b.getCenter(new THREE.Vector3()).setY(0), s = b.getSize(new THREE.Vector3());
  const free = Math.max(0.4, $('blocksSection').getBoundingClientRect().top / innerHeight), r = Math.max(24, Math.hypot(s.x, s.z) / 2 + 8);
  const h = Math.tan(camera.fov * Math.PI / 360), dist = Math.min(270, r / (h * Math.min(camera.aspect, free * 1.15)));
  const v = camera.position.clone().sub(controls.target).setY(0).normalize();
  c.addScaledVector(v, dist * h * (1 - free) * 1.1);                                       // remonte la piste au-dessus de la barre
  buildFly({ to: c, dist, tilt: 0.95 });
}
// Après une pose : si le bout de la piste sort de la vue, la caméra glisse jusqu'à lui.
function buildFollow() {
  if (!_bcam.on || !state.pieces?.length) return;
  const e = buildTrack(state.pieces, builderOrigin(), false).end, p = new THREE.Vector3(e.x + Math.sin(e.a) * 12, e.h, e.z + Math.cos(e.a) * 12);
  const n = p.clone().project(camera), bar = 1 - 2 * $('blocksSection').getBoundingClientRect().top / innerHeight;
  const d = camera.position.distanceTo(controls.target);
  if (d > 70 && Math.abs(n.x) < 0.8 && n.y < 0.72 && n.y > bar + 0.18) return;
  buildFly({ to: p.setY(0), dist: Math.max(d, 85) });      // assez loin pour voir le bloc d'après
}
for (const ev of ['pointerdown', 'wheel']) renderer.domElement.addEventListener(ev, () => { _bcam.fly = null; }, { passive: true, capture: true });
$('buildCam').addEventListener('click', e => {
  const k = e.target.closest('[data-cam]')?.dataset.cam;
  if (k === 'all') buildSeeAll();
  else if (k) buildFly({ left: { turn: -Math.PI / 4 }, right: { turn: Math.PI / 4 }, in: { zoom: 0.72 }, out: { zoom: 1.38 } }[k]);
});

function builderOrigin() {
  if (!builder.origin) builder.origin = { x: 0, z: -TERRAIN_SIZE * 0.12, a: Math.PI / 2, h: 1.2 };
  return builder.origin;
}
// Reconstruit la piste à partir de state.pieces. closed = boucle raccordée.
function applyPieces(pieces, closed) {
  const t = buildTrack(pieces, builderOrigin(), closed);
  t.pieces = pieces.slice();
  setTrackPoints(t);
  rebuildRoad();
  rebuildPads();
  rebuildInstances();
  updateStatInfo();
  markDirty();
  syncBuilder(t);
}
// Message court si la suite de blocs ne passe pas, sinon null.
function builderRefusal(cur, t) {
  const lim = TERRAIN_SIZE / 2 - 9;
  if (t.pts.some(p => Math.abs(p.x) > lim || Math.abs(p.z) > lim)) return 'Bord de la carte : tourne.';
  if (t.end.h < 1.1) return 'Déjà au sol : monte d\'abord.';
  if (t.end.h > 20)  return 'Trop haut : redescends.';
  if (checkTrack(t.pts).length > checkTrack(buildTrack(cur, builderOrigin(), false).pts).length)
    return 'Ça touche la piste : passe au-dessus avec une montée.';
  return null;
}
function builderAdd(key) {
  const cur = state.pieces ? state.pieces.slice() : [];
  const next = cur.concat(key);
  const no = builderRefusal(cur, buildTrack(next, builderOrigin(), false));
  if (no) return builderSay(no);
  beginUndoTransaction();
  builder.msg = '';
  applyPieces(next, false);
  commitUndoTransaction();
  buildFollow();
}
// Aperçu à la souris : le prochain bloc en jaune (rouge s'il ne passe pas).
const _preview = new THREE.Mesh(new THREE.BufferGeometry(),
  new THREE.MeshBasicMaterial({ color: 0xffd23a, transparent: true, opacity: 0.6, depthTest: false, side: THREE.DoubleSide }));
_preview.renderOrder = 10;
_preview.visible = false;
_preview.frustumCulled = false;
scene.add(_preview);
function builderPreview(key) {
  _preview.visible = false;
  if (!key || state.roadClosed) return;
  const cur = state.pieces ? state.pieces.slice() : [];
  const t = buildTrack(cur.concat(key), builderOrigin(), false);
  const from = cur.length ? buildTrack(cur, builderOrigin(), false).pts.length - 1 : 0;
  const pts = t.pts.slice(from), pos = [], idx = [];
  pts.forEach((p, i) => {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
    const dx = b.x - a.x, dz = b.z - a.z, l = Math.hypot(dx, dz) || 1, nx = -dz / l * 3.5, nz = dx / l * 3.5;
    const y = (p.h ?? 1.2) + 0.4;
    pos.push(p.x + nx, y, p.z + nz, p.x - nx, y, p.z - nz);
    if (i) idx.push(2 * i - 2, 2 * i - 1, 2 * i, 2 * i - 1, 2 * i + 1, 2 * i);
  });
  _preview.geometry.dispose();
  _preview.geometry = new THREE.BufferGeometry();
  _preview.geometry.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  _preview.geometry.setIndex(idx);
  _preview.material.color.setHex(builderRefusal(cur, t) ? 0xff4a3a : 0xffd23a);
  _preview.visible = true;
}
function builderUndo() {
  if (!state.pieces || !state.pieces.length) return;
  beginUndoTransaction();
  builder.msg = '';
  // Boucle fermée : annuler la rouvre, sans retirer de bloc.
  applyPieces(state.roadClosed ? state.pieces : state.pieces.slice(0, -1), false);
  commitUndoTransaction();
}
function builderCloseRefusal() {
  if (!state.pieces || state.pieces.length < 4) return 'Pose au moins 4 blocs avant de fermer.';
  const t = buildTrack(state.pieces, builderOrigin(), true);
  const lim = TERRAIN_SIZE / 2 - 9;
  if (t.pts.some(p => Math.abs(p.x) > lim || Math.abs(p.z) > lim)) return 'Trop près du bord : rapproche-toi du départ.';
  if (checkTrack(t.pts).length) return 'La boucle croiserait la piste : reviens vers le départ.';
  if (Math.abs(t.end.h - builderOrigin().h) > 0.5 && t.joinLen < Math.abs(t.end.h - 1.2) * 5) return 'Trop haut : ajoute une descente.';
  return null;
}
function builderClose() {
  const no = builderCloseRefusal();
  if (no) return builderSay(no);
  beginUndoTransaction();
  builder.msg = 'Boucle fermée ! Essaie-la ou choisis un décor.';
  applyPieces(state.pieces, true);
  commitUndoTransaction();
  if (_bcam.on) buildSeeAll();
}
// Essayer / Enregistrer ferment la boucle tout seuls.
function builderTest() {
  if (!state.roadClosed) builderClose();
  if (!state.roadClosed) return;
  builder.cam = [camera.position.clone(), controls.target.clone()];
  $('testBtn').click();
}
function builderSave() {
  if (!state.roadClosed) builderClose();
  if (state.roadClosed) $('saveBtn').click();
}
function builderDress(theme) {
  if (!state.pieces || !state.roadClosed) return builderSay('Ferme d\'abord la boucle.');
  const t = buildTrack(state.pieces, builderOrigin(), true);
  t.pieces = state.pieces.slice();
  const id = state.currentCircuitId;
  beginUndoTransaction();
  const before = _undoBaseline;
  const seed = 1 + Math.floor(Math.random() * 1e6);
  poserDecor(t, theme, seed);
  state.currentCircuitId = id;
  _undoBaseline = before;
  commitUndoTransaction();
  markDirty();
  builderSay('Décor posé. Tu peux en essayer un autre.');
}
function builderSay(msg) { builder.msg = msg; syncBuilder(); }

var _builderReady;      // var : lu avant la fin du chargement du module
function syncBuilder() {
  if (!_builderReady) return;
  const box = $('blocksStatus');
  if (!box) return;
  const simple = state.tool === 'blocks' && state.uiTab === 'edit';
  $('panel').classList.toggle('simple', simple);
  document.body.classList.toggle('blocs', simple);
  const n = state.pieces ? state.pieces.length : 0;
  const len = roadPoints.length > 1 ? Math.round(trackLength(roadPoints, state.roadClosed)) : 0;
  box.textContent = builder.msg || (n ? n + (n > 1 ? ' blocs · ' : ' bloc · ') + len + ' m' + (state.roadClosed ? ' · boucle fermée' : '') : 'Clique un bloc pour commencer.');
  box.classList.toggle('warn', !!builder.msg && !/fermée|posé/.test(builder.msg));
  const closed = !!(n && state.roadClosed);
  document.querySelectorAll('[data-piece]').forEach(b => { b.disabled = closed; });
  $('blocksClose').disabled = !n || closed;
  $('blocksUndo').disabled = !n;
  $('blocksTest').disabled = $('blocksSave').disabled = !closed && n < 4;
  $('blocksSection').classList.toggle('done', closed);
  if (closed) _preview.visible = false;
  $('blocksDress').style.display = closed ? '' : 'none';
  if (state.tool !== 'blocks') _preview.visible = false;
  const show = state.tool === 'blocks' && !state.testMode && n > 0 && !closed && $('startScreen').style.display === 'none';
  _ghostArrow.visible = show;
  if (show) {
    const e = buildTrack(state.pieces, builderOrigin(), false).end;
    _ghostArrow.position.set(e.x + Math.sin(e.a) * 4, e.h + 2, e.z + Math.cos(e.a) * 4);
    _ghostArrow.rotation.y = e.a;
  }
}

const PIECE_PATHS = {
  straight: 'M16 27V5', long: 'M16 30V2', turbo: 'M8 26l8-8 8 8M8 17l8-8 8 8',
  left45: 'M20 28c0-10-2-14-9-21', right45: 'M12 28c0-10 2-14 9-21',
  left90: 'M22 28V18q0-7-7-7H6', right90: 'M10 28V18q0-7 7-7h9',
  leftWide: 'M26 28Q26 8 5 8', rightWide: 'M6 28Q6 8 27 8',
  uLeft: 'M23 28V13a7 7 0 0 0-14 0v13', uRight: 'M9 28V13a7 7 0 0 1 14 0v13',
  up: 'M4 25h6L22 9h6', down: 'M4 9h6l12 16h6', jump: 'M3 25h7q8 0 11-13M25 25h4', bumps: 'M3 22q4-12 9 0t9 0 8 0',
};
(function initBuilder() {
  const grid = $('blocksGrid');
  if (!grid) return;
  _builderReady = true;
  // Les plus utiles d'abord : droite, virages, puis le relief.
  grid.innerHTML = ['S','g','d','G','D','GG','DD','L','U','V','M','B','J','O','T'].map(k => [k, PIECES[k]]).map(([k, p]) =>
    `<button class="block-btn" data-piece="${k}" title="${p.name}"><svg viewBox="0 0 32 32"><path d="${PIECE_PATHS[p.icon]}"/></svg><span>${p.name}</span></button>`).join('');
  grid.addEventListener('click', e => {
    const b = e.target.closest('[data-piece]');
    if (!b) return;
    builderAdd(b.dataset.piece);
    if (_preview.visible) builderPreview(b.dataset.piece);
  });
  grid.addEventListener('pointerover', e => {
    const b = e.target.closest('[data-piece]');
    if (b && e.pointerType === 'mouse' && !b.disabled) builderPreview(b.dataset.piece);
  });
  grid.addEventListener('pointerleave', () => builderPreview(null));
  document.querySelectorAll('[data-dessin]').forEach(el => { el.innerHTML = el.dataset.dessin.split(' ').map(k => `<svg viewBox="0 0 32 32"><path d="${PIECE_PATHS[k]}"/></svg>`).join(''); });
  $('blocksUndo').addEventListener('click', () => { builderUndo(); buildFollow(); });
  $('blocksClose').addEventListener('click', builderClose);
  $('blocksTest').addEventListener('click', builderTest);
  $('blocksSave').addEventListener('click', builderSave);
  $('blocksQuit').addEventListener('click', quitEditor);
  $('blocksThemes').innerHTML = Object.entries(TERRAIN_THEMES).filter(([k, t]) => !t.hidden && k !== 'karting')
    .map(([k, t]) => `<button class="bb-theme" data-dress="${k}" style="--art:url(img/mini-${circuitArt({ theme: k })}.webp);--tint:${THEME_TINT[k] || '#4f9a43'}"><span>${t.emoji} ${t.name}</span></button>`).join('');
  $('blocksThemes').addEventListener('click', e => { const b = e.target.closest('[data-dress]'); if (b) builderDress(b.dataset.dress); });
  $('buildBlocksBtn').addEventListener('click', () => {
    closeModal('buildChoiceModal');
    startBlankCircuit(CAMPAIGN_SIZE);
    builder.origin = null; builder.msg = '';
    hideStartScreen();
    setPanelTab('edit');
    setTool('blocks');
    { const o = builderOrigin(); controls.target.set(o.x + 14, 0, o.z + 10); camera.position.set(o.x + 40, 72, o.z + 72); }
    // Une première droite est déjà posée : on voit tout de suite où ça part.
    applyPieces(['S'], false);
  });
})();

// Pilote automatique : roule avec la vraie physique du joueur. Sert à mesurer les
// temps Auteur et à vérifier que chaque circuit se boucle (?pilote=1).
function autopilotInput() {
  autopilot.step = Math.max(0.3, Math.hypot(splineSamples[1].x - splineSamples[0].x, splineSamples[1].z - splineSamples[0].z));
  const N = splineSamples.length;
  const i = nearestSplineIdx(car.position.x, car.position.z, car.position.y);
  const v = Math.abs(car.velocity);
  const at = d => splineSamples[(i + Math.round(d / autopilot.step)) % N];
  const p = at(5 + v * 0.34);
  let err = Math.atan2(p.x - car.position.x, p.z - car.position.z) - (car.heading - car.driftAngle);
  err = Math.atan2(Math.sin(err), Math.cos(err));
  let vOk = 99;
  for (let d = 4; d < 70; d += 5) {
    const a = at(d), b = at(d + 6), c = at(d + 12);
    let t = Math.atan2(c.x - b.x, c.z - b.z) - Math.atan2(b.x - a.x, b.z - a.z);
    t = Math.abs(Math.atan2(Math.sin(t), Math.cos(t))) / 6;
    if (t > 0.004) vOk = Math.min(vOk, Math.sqrt(car.latGrip * route().cote * 0.74 / t + 2 * 0.62 * car.brake * route().frein * Math.max(0, d - 8)));
  }
  const out = { steer: Math.max(-1, Math.min(1, err * 3.2)), drive: v > vOk + 0.5 ? -1 : 1 };
  if (autopilot.human) {
    // Joueur moyen : touches tout-ou-rien, 100 ms de réaction, visée qui flotte,
    // freine un peu tard, drifte dans les virages serrés.
    const turn = d => { const a = at(d), b = at(d + 5), c = at(d + 10), t = Math.atan2(c.x - b.x, c.z - b.z) - Math.atan2(b.x - a.x, b.z - a.z); return Math.atan2(Math.sin(t), Math.cos(t)) / 5; };
    const near = turn(v * 0.12), q = autopilot.queue, e = err + Math.sin(performance.now() * 0.0011) * 0.04;
    const hb = Math.abs(near) > 0.034 && v > 14 && (autopilot.hb || Math.sign(e) === Math.sign(near));
    q.push({ steer: Math.abs(e) < 0.05 ? 0 : Math.sign(e), drive: v > vOk * (hb ? 1.35 : 1.15) ? -1 : 1, hb });
    const r = q.length > 6 ? q.shift() : { steer: 0, drive: 1, hb: false };
    autopilot.hb = r.hb;
    return r;
  }
  return out;
}
const autopilot = { on: new URLSearchParams(location.search).has('pilote'), human: new URLSearchParams(location.search).get('pilote') === 'joueur', queue: [], step: 1 };
// ?pilote : window.essaiSauvegarde() vérifie l'aller-retour d'un circuit en blocs
// et l'ouverture d'un circuit d'avant la refonte (sans hauteurs, route de 5,5 m).
if (autopilot.on) window.essaiSauvegarde = () => {
  const snap = () => ({ pts: roadPoints.length, h: roadPoints.map(p => p.h == null ? null : p.h.toFixed(2)).join(), pads: state.pads.length, blocs: (state.pieces || []).join(' '), pont: segmentTypes.filter(x => x === 'bridge').length, larg: state.roadWidth });
  loadCampaignCircuit(CAMPAIGN.find(c => c.id === 'ponts'));
  const a = snap(), txt = JSON.stringify(buildSaveData());
  startBlankCircuit();
  const ok = isValidCircuitData(JSON.parse(txt)) && applySaveData(JSON.parse(txt)), b = snap();
  const old = JSON.parse(txt);
  old.road.points.forEach(p => delete p.h); delete old.road.pads; delete old.road.pieces; old.road.width = 5.5;
  const okOld = applySaveData(old), d = snap();
  return { ok, identique: JSON.stringify(a) === JSON.stringify(b), blocs: a, ancien: { okOld, pts: d.pts, larg: d.larg, blocs: d.blocs, pads: d.pads }, ko: Math.round(txt.length / 1024) };
};
// ?pilote : window.essaiObjet(type) lance la voiture sur l'objet le plus proche de la piste.
if (autopilot.on) window.essaiObjet = (type, v = 30) => {
  const L = objectInstances.filter(o => o.type === type && !o.hit).map(o => ({ o, d: Math.min(...splineSamples.map(s => Math.hypot(s.x - o.x, s.z - o.z))) })).sort((a, b) => a.d - b.d);
  if (!L.length) return 'aucun ' + type;
  const o = L[0].o, i = nearestSplineIdx(o.x, o.z, o._y), t = splineTangents[i];
  autopilot.on = false; car.heading = Math.atan2(t.x, t.z); car.driftAngle = 0; car.yawRate = car.steer = car.vy = 0; car.airborne = false; car.velocity = v;
  car.position.set(o.x - t.x * 9, 0, o.z - t.z * 9); car.position.y = probeGround(car.position.x, car.position.z, o._y).y;
  return { type, avant: v, lire: 0 };
};
if (autopilot.on) window.etatVoiture = () => ({ v: +car.velocity.toFixed(1), air: car.airborne, y: +car.position.y.toFixed(2), objets: _props.length, touches: objectInstances.filter(o => o.hit).length });
// ?pilote : window.vue(id, point, recul, hauteur, côté) fige l'image vue d'un point de la piste.
if (autopilot.on) window.vue = (id, f, back, up, side = 0) => {
  if (id) { loadCampaignCircuit(CAMPAIGN.find(x => x.id === id)); state.playMode = true; enterTestMode(3); $('testHUD').style.display = 'none'; $('scoreboardWrap').style.display = 'none'; const cd = $('countdown'); if (cd) cd.style.display = 'none'; }
  _paused = true; const i = Math.floor(f * splineSamples.length), p = splineSamples[i], t = splineTangents[i];
  camera.position.set(p.x - t.x * back + t.z * side, p.y + up, p.z - t.z * back - t.x * side); camera.lookAt(p.x + t.x * 8, p.y + 1, p.z + t.z * 8); camera.updateMatrixWorld();
};
// ?pilote : window.surLaRoute(id) lance des rayons au-dessus de la chaussée et liste
// tout ce qui s'y trouve (de 0,25 à 3 m de haut), puis mesure les bots sur un tour.
if (autopilot.on) window.surLaRoute = (id) => {
  loadCampaignCircuit(CAMPAIGN.find(x => x.id === id)); state.playMode = true; enterTestMode(3); scene.updateMatrixWorld(true);
  const skip = new Set([car.group, ghost.group, _particles, terrain, roadMesh, backdrop, ...aiState.cars.map(a => a.group)]), list = [], out = {}, N = splineSamples.length, hw = state.roadWidth / 2 - 0.15;
  scene.traverse(o => { if (!o.isMesh || !o.visible || !o.geometry.attributes.position) return; for (let q = o; q; q = q.parent) if (skip.has(q) || !q.visible) return; list.push(o); });
  const rc = new THREE.Raycaster(), dir = new THREE.Vector3(), from = new THREE.Vector3(); rc.camera = camera;
  const mats = new Map(list.map(o => [o, o.material])); 
  for (let i = 0; i < N; i++) {
    const p = splineSamples[i], t = splineTangents[i], n = splineSamples[(i + 1) % N];
    for (const h of [0.45, 1.3, 2.4]) {
      from.set(p.x + t.z * hw, p.y + h, p.z - t.x * hw); dir.set(-t.z, 0, t.x); rc.set(from, dir); rc.far = hw * 2;
      for (const hit of rc.intersectObjects(list, false)) {
        const type = Object.keys(OBJECT_DEFS).find(k => OBJECT_DEFS[k].mesh === hit.object) || (hit.object.parent === bridgeStructures ? 'pont' : hit.object.parent === startArchGroup ? 'arche' : hit.object === cornerWallMesh || hit.object.parent === cornerWallMesh ? 'muret' : hit.object === cornerRailMesh ? 'glissiere' : hit.object === roadSkirt ? 'talus' : hit.object === roadShoulders ? 'bas-cote' : hit.object === roadKerbs ? 'vibreur' : hit.object === barriersMesh ? 'barriere' : hit.object.parent === checkpointGroup ? 'plot' : hit.object.geometry.type + ' #' + (hit.object.material.color ? hit.object.material.color.getHexString() : '') + (hit.object.parent === scene ? '' : ' enfant'));
        const k = type + ' h' + h; (out[k] = out[k] || new Set()).add(i);
      }
    }
  }
  const res = Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.size + ' @' + [...v].slice(0, 6).join(',')]));
  // bots : hauteur au-dessus de la route pendant 40 s
  state.countdownActive = false; race.active = true; let maxH = 0, vol = 0, n = 0;
  for (let k = 0; k < 2400; k++) for (const ai of aiState.cars.slice(0, aiState.activeCount)) { updateAI(ai, 1 / 60); const p = samplePath(ai.arc); const h = ai.group.position.y - p.y; maxH = Math.max(maxH, h); n++; if (h > 0.3) vol++; }
  race.active = false; exitTestMode();
  return { id, route: res, bots: { hauteurMax: +maxH.toFixed(2), enVol: Math.round(100 * vol / n) + '%' } };
};
// ?pilote : window.mesurer(id) roule la course en accéléré (horloge simulée) et
// renvoie le meilleur tour + les défauts rencontrés (sorties de piste, retours au point de passage).
if (autopilot.on) window.mesurer = (id) => {
  const c = CAMPAIGN.find(x => x.id === id), native = performance.now;
  let t = native.call(performance);
  performance.now = () => t;
  const out = { id, off: 0, air: 0, lowest: 99, lent: 0, murs: 0, sauts: 0, drift: 0, ou: {}, log: [] }; autopilot.queue.length = 0; autopilot.hb = false;
  try {
    loadCampaignCircuit(c); state.playMode = true; state.lapTarget = 3;
    enterTestMode(0);
    let n = 0, stuck = 0;
    for (; n < 60 * 300 && !race.finished; n++) {
      t += 1000 / 60;
      updateCar(1 / 60);
      if (car.airborne) { out.air = Math.max(out.air, car.airTime); out.haut = Math.max(out.haut || 0, car.position.y - probeGround(car.position.x, car.position.z, car.position.y).y); }
      if (car.airborne && car.airTime > 0.2 && !out._v) { out._v = 1; out.sauts++; } if (!car.airborne) out._v = 0;
      if (car.airborne) { out._t = car.airTime; if (!out._a) { out._a = 1; out._p = car.pitch; } }      // redécollages : petits sauts, et ceux qui suivent de près une réception
      else if (out._a) { out._a = 0; if (out._t < 0.2) { out.micro = (out.micro || 0) + 1; if (out._p < -0.02) out.microDesc = (out.microDesc || 0) + 1; } if (n - (out._n || -99) < 30) out.rebonds = (out.rebonds || 0) + 1; out._n = n; }
      if (car.drift) out.drift++;
      if (race.active) {
        out.lowest = Math.min(out.lowest, Math.abs(car.velocity));
        if (!probeGround(car.position.x, car.position.z, car.position.y).onRoad && !car.airborne) { out.off++; if (!out._o) { out._o = 1; const ii = nearestSplineIdx(car.position.x, car.position.z, car.position.y), c0 = splineTangents[ii], c1 = splineTangents[(ii + 20) % splineTangents.length]; if (out.log.length < 12) out.log.push([ii, Math.round(car.velocity), +(c0.z * c1.x - c0.x * c1.z).toFixed(2), +((car.position.x - splineSamples[ii].x) * c0.z - (car.position.z - splineSamples[ii].z) * c0.x).toFixed(1), car.drift]); const w = car.drift ? 'drift' : out._la > 0 ? 'saut' : 'adherence'; out.ou[w] = (out.ou[w] || 0) + 1; } } else if (!car.airborne) out._o = 0;
        out._la = car.airborne && car.airTime > 0.2 ? 40 : (out._la || 0) - 1;
        if (Math.abs(car.velocity) < 1) stuck++;
        if (Math.abs(car.velocity) < 6) out.lent++;
        if (Math.abs(performance.now() - _wallT) < 5) out.murs++;
      }
    }
    Object.assign(out, { fini: race.finished, best: race.bestLapMs && Math.round(race.bestLapMs), sec: +(n / 60).toFixed(1), stuck, long: Math.round(trackLength(campaignTrack(c).pts)) });
  } finally { performance.now = native; race.finished = true; exitTestMode(); }
  return out;
};


// ────────── MODAL & START SCREEN HELPERS ──────────
function openModal(id) {
  const el = $(id);
  if (el) el.style.display = 'flex';
}
function closeModal(id) {
  const el = $(id);
  if (el) el.style.display = 'none';
  if (id === 'garageModal') stopGaragePreview();
}
function hideStartScreen() {
  $('startScreen').style.display = 'none';
  $('panel').style.display = 'block';
  state.playMode = false;
  setShortcutsContext('edit');
}

// Show a Yes/No confirmation dialog. `onOk` is called only if user confirms.
// While the modal is open, the global Escape handler is suppressed so pressing
// Escape inside the dialog cancels (closes) it instead of bubbling up.
let _confirmActive = false;
let _confirmOnOk = null;
function showConfirm(title, message, onOk, okLabel = 'Oui, quitter') {
  const cancel = okLabel === 'Oui, quitter' ? 'Je reste ici' : 'Non, garder';
  $('confirmTitle').textContent = title;
  $('confirmMessage').textContent = message;
  // Restore two-button layout in case a previous showInfo() altered it
  $('confirmOkBtn').style.display = '';
  $('confirmOkBtn').textContent = okLabel;
  $('confirmCancelBtn').textContent = cancel;
  _confirmOnOk = onOk;
  _confirmActive = true;
  $('confirmModal').style.display = 'flex';
}
// Single-button informational dialog (just an "OK" to acknowledge).
function showInfo(title, message) {
  $('confirmTitle').textContent = title;
  $('confirmMessage').textContent = message;
  $('confirmOkBtn').style.display = 'none';
  $('confirmCancelBtn').textContent = 'OK';
  _confirmOnOk = null;
  _confirmActive = true;
  $('confirmModal').style.display = 'flex';
}
function hideConfirm(callOk) {
  _confirmActive = false;
  $('confirmModal').style.display = 'none';
  const cb = _confirmOnOk;
  _confirmOnOk = null;
  if (callOk && typeof cb === 'function') cb();
}
$('confirmOkBtn').addEventListener('click', () => hideConfirm(true));
$('confirmCancelBtn').addEventListener('click', () => hideConfirm(false));

// Close modals via [data-close-modal] buttons and backdrop click
document.addEventListener('click', (e) => {
  const closeId = e.target.dataset?.closeModal;
  if (closeId) closeModal(closeId);
  // Click on backdrop (the .modal-backdrop itself, not its children) closes
  if (e.target.classList?.contains('modal-backdrop')) {
    // pauseModal needs special handling: backdrop click should RESUME the
    // race (not just hide the modal), otherwise we end up in a hybrid state
    // where _paused stays true and testMode stays false.
    if (e.target.id === 'pauseModal') {
      if (multi.active && multi.isSpectator) { $('pauseModal').style.display = 'none'; }
      else resumeRace();
      return;
    }
    // confirmModal needs an explicit choice, never close on backdrop click
    if (e.target.id === 'confirmModal') return;
    e.target.style.display = 'none';
  }
});
// ESC priority handler:
//   1. confirmModal open → cancel it
//   2. another modal open → close it
//   3. editor mode (not testMode) → ask to leave to start screen
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  // The race-mode handler above already covered testMode
  if (state.testMode) return;
  // Game is paused (testMode briefly false while pause menu is up)?
  // The race-mode handler ABOVE handles Esc-while-paused (toggles resume).
  // We must NOT fall through to editor logic here, or we'd close the
  // pause menu and confirm "leave to start screen".
  if (_paused) return;

  // (1) confirm dialog open?
  if (_confirmActive) {
    hideConfirm(false);
    return;
  }
  // (2) any other modal open?
  let closedAModal = false;
  document.querySelectorAll('.modal-backdrop').forEach(m => {
    if (m.id === 'confirmModal') return;
    if (m.id === 'pauseModal') return;   // pause handled by race logic
    if (m.style.display !== 'none') {
      m.style.display = 'none';
      closedAModal = true;
    }
  });
  if (closedAModal) return;

  // (3) start screen visible? Ignore Esc — needs a deliberate choice
  if ($('startScreen').style.display !== 'none') return;

  // (4) editor mode → confirm before going back to start screen
  quitEditor();
});

function quitEditor() {
  showConfirm(
    'Retourner à l\'accueil ?',
    'Tu vas quitter l\'éditeur. Si tu n\'as pas sauvegardé ton travail, il sera perdu.',
    () => {
      $('panel').style.display = 'none';
      $('startScreen').style.display = 'flex';
      state.currentCircuitId = null;
      updateCircuitsBadge();
      setShortcutsContext('home');
    }
  );
}

// Start screen action wiring
// ── Garage : silhouette + peinture + accessoires, tout en direct ──
function _effPaint(style) {
  return (carConfig.paint != null) ? carConfig.paint : style.paint;
}
function _effAcc(style, key) {
  if (carConfig.acc[key] !== undefined) return carConfig.acc[key];
  const def = style.shape.def || {};
  if (def[key] !== undefined) return !!def[key];
  if (key === 'spoiler')  return !!style.shape.spoiler;
  if (key === 'roofRack') return !!style.shape.roofRack;
  return false;
}
function _hex6(n) { return '#' + (n & 0xffffff).toString(16).padStart(6, '0'); }
let garageTab = 'paint';
const GARAGE_TABS = [['paint', 'Peinture'], ['rims', 'Jantes'], ['motif', 'Motifs'], ['acc', 'Accessoires']];
function openGarage() { openModal('garageModal'); renderGarage(); garageLook(garageTab); startGaragePreview(); }

function renderGarage() {
  const style = CAR_STYLES[carConfig.style] || CAR_STYLES[DEFAULT_STYLE_KEY], locked = !!style.locked, kart = !!style.shape.kart;
  $('garageName').textContent = style.name + ' · ' + style.tag;
  $('skinGrid').innerHTML = Object.entries(CAR_STYLES).map(([k, s]) =>
    `<button class="gr-car ${k === carConfig.style ? 'on' : ''}" data-car="${k}">${garageThumb('car-' + k, k, habillageDe(k), 0.75)}<span>${s.name}</span></button>`).join('');
  $('garageTabs').innerHTML = GARAGE_TABS.map(([k, n]) => `<button data-gtab="${k}" class="${k === garageTab ? 'on' : ''}">${n}</button>`).join('');
  const dots = (set, cur, act, extra = '') => `<div class="gr-dots">${set.map(p => `<button data-${act}="${p.hex}" class="gr-dot ${p.hex === cur ? 'on' : ''}" style="--c:${_hex6(p.hex)}" title="${p.name}" aria-label="${p.name}"></button>`).join('')}${extra}</div>`;
  const free = (cur, act, set) => `<label class="gr-dot gr-free ${set.some(p => p.hex === cur) ? '' : 'on'}" title="Choisir ma couleur"><input type="color" data-free="${act}" value="${_hex6(cur)}"></label>`;
  const note = t => `<p class="gr-note">${t}</p>`;
  let h = '';
  if (garageTab === 'paint') {
    const cur = _effPaint(style), pal = CAR_PAINTS.some(c => c.hex === style.paint) ? CAR_PAINTS : [{ name: "Couleur d'origine", hex: style.paint }, ...CAR_PAINTS];
    h = locked ? note(`La voiture ${style.name} garde ses couleurs officielles. Tu peux changer sa finition et ses jantes.`) : '<h3>Couleur</h3>' + dots(pal, cur, 'paint', free(cur, 'paint', pal));
    h += '<h3>Finition</h3><div class="gr-chips">' + CAR_FINISHES.map(f => `<button data-finish="${f.key}" class="${(carConfig.finish || 'gloss') === f.key ? 'on' : ''}"><i class="fin-${f.key}"></i>${f.name}</button>`).join('') + '</div>';
  } else if (garageTab === 'rims') {
    const cur = carConfig.rim ?? HUB_COLORS[style.hub];
    h = '<h3>Couleur des jantes</h3>' + dots(CAR_RIMS, cur, 'rim', free(cur, 'rim', CAR_RIMS));
  } else if (garageTab === 'motif') {
    if (locked) h = note(`La voiture ${style.name} garde sa décoration officielle.`);
    else {
      h = '<h3>Tu peux en mettre plusieurs</h3><div class="gr-cards">' + MOTIF_KINDS.filter(k => !kart || ['flames', 'number'].includes(k.key)).map(k => {
        const m = carConfig.motif[k.key], show = { ...defaultMotif()[k.key], on: true };
        return `<button data-motif="${k.key}" class="gr-card ${m.on ? 'on' : ''}">${garageThumb('motif-' + k.key, 'classique', { acc: { spoiler: false }, paint: k.key === 'flames' ? 0x2b2e35 : 0xe8473f, motif: { [k.key]: show } }, k.key === 'stripes' ? 0.5 : 1.15)}<span>${k.name}</span></button>`;
      }).join('') + '</div>';
      for (const k of MOTIF_KINDS) {
        const m = carConfig.motif[k.key]; if (!m.on || (kart && !['flames', 'number'].includes(k.key))) continue;
        h += `<h3>${k.name}</h3>` + (k.key === 'number' ? `<div class="gr-num"><button data-num="-1" aria-label="Moins">−</button><b>${m.value}</b><button data-num="1" aria-label="Plus">+</button><small>En multijoueur, ton numéro de pilote le remplace.</small></div>` : '') + dots(CAR_PAINTS, m.color, 'mcol-' + k.key, free(m.color, 'mcol-' + k.key, CAR_PAINTS));
      }
    }
  } else {
    h = locked || style.noAcc ? note(`Pas d'accessoires sur ${kart ? 'le kart' : 'la voiture ' + style.name}.`)
      : '<div class="gr-cards">' + CAR_ACCESSORIES.map(a => `<button data-acc="${a.key}" class="gr-card ${_effAcc(style, a.key) ? 'on' : ''}">${garageThumb('acc-' + a.key, 'classique', { paint: 0xf5c542, acc: { spoiler: false, [a.key]: true } }, a.key === 'lightBar' ? 0.7 : 2.35)}<span>${a.name}</span></button>`).join('') + '</div>' + note('Un seul objet à la fois sur le toit.');
  }
  const pane = $('garagePane'), top = pane.scrollTop; pane.innerHTML = h; pane.scrollTop = top;
}
$('garageModal').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  const d = b.dataset, style = CAR_STYLES[carConfig.style] || CAR_STYLES[DEFAULT_STYLE_KEY], mcol = Object.keys(d).find(k => k.startsWith('mcol'));
  let pop = false;
  if (d.gtab) { garageTab = d.gtab; garageLook(garageTab); $('garagePane').scrollTop = 0; renderGarage(); return; }
  if (d.car) { GameAudio.coupDeGaz(d.car); if (d.car === carConfig.style) return; changerVoiture(d.car); pop = true; }
  else if (d.paint) carConfig.paint = +d.paint;
  else if (d.rim) carConfig.rim = +d.rim;
  else if (d.finish) carConfig.finish = d.finish;
  else if (d.motif) {
    const m = carConfig.motif[d.motif], c = _effPaint(style), far = [16, 8, 0].reduce((t, k) => t + Math.abs((m.color >> k & 255) - (c >> k & 255)), 0);
    m.on = !m.on; if (m.on && far < 150) m.color = _lum(c) > 0.5 ? 0x2b2e35 : 0xeef0f3;   // jamais ton sur ton
  }
  else if (mcol) carConfig.motif[mcol.slice(4).toLowerCase()].color = +d[mcol];
  else if (d.num) carConfig.motif.number.value = (carConfig.motif.number.value - 1 + +d.num + 99) % 99 + 1;
  else if (d.acc) {
    const on = !_effAcc(style, d.acc);
    if (on && CAR_ACCESSORIES.find(a => a.key === d.acc).roof) for (const a of CAR_ACCESSORIES) if (a.roof) carConfig.acc[a.key] = false;
    carConfig.acc[d.acc] = on;
  }
  else if (d.g === 'reset') { Object.assign(carConfig, habillage()); pop = true; }
  else if (d.g === 'random') {
    const one = a => a[Math.floor(Math.random() * a.length)], paint = one(CAR_PAINTS).hex, others = CAR_PAINTS.filter(c => Math.abs(_lum(c.hex) - _lum(paint)) > 0.2), motif = defaultMotif(), acc = {};
    for (const k of MOTIF_KINDS) if (Math.random() < 0.3) Object.assign(motif[k.key], { on: true, color: one(others).hex });
    motif.number.value = 1 + Math.floor(Math.random() * 99);
    for (const a of CAR_ACCESSORIES) acc[a.key] = !a.roof && Math.random() < 0.4;
    if (Math.random() < 0.6) acc[one(CAR_ACCESSORIES.filter(a => a.roof)).key] = true;
    changerVoiture(one(Object.keys(CAR_STYLES).filter(k => !CAR_STYLES[k].locked && k !== 'kart')));
    Object.assign(carConfig, { paint, rim: one(CAR_RIMS).hex, finish: one(CAR_FINISHES).key, motif, acc }); pop = true;
  } else return;
  applyCarConfig(pop); renderGarage();
});
// Couleur libre : aperçu pendant qu'on cherche, enregistrée au choix.
for (const ev of ['input', 'change']) $('garageModal').addEventListener(ev, e => {
  const act = e.target.dataset?.free; if (!act) return;
  const hex = parseInt(e.target.value.slice(1), 16);
  if (act === 'paint') carConfig.paint = hex; else if (act === 'rim') carConfig.rim = hex; else carConfig.motif[act.slice(5)].color = hex;
  if (ev === 'input') _gpRefreshCar(); else { applyCarConfig(); renderGarage(); }
});

document.querySelectorAll('[data-start]').forEach(b => {
  b.addEventListener('click', () => {
    const action = b.dataset.start;
    if (action === 'multi') {
      openMultiModal();
    } else if (action === 'play') {
      // Show circuits list in play-mode: clicking a circuit launches a race
      state.circuitsListMode = 'play';
      renderCircuitsList();
      openModal('circuitsModal');
    } else if (action === 'campaign') {
      openCampaign();
    } else if (action === 'build') {
      // Nouveau circuit ou reprise d'un circuit.
      openModal('buildChoiceModal');
    } else if (action === 'garage') {
      openGarage();
    }
  });
});
$('startHelpBtn').addEventListener('click', () => openModal('helpModal'));
$('helpBtn').addEventListener('click', () => openModal('helpModal'));

$('buildOpenBtn') && $('buildOpenBtn').addEventListener('click', () => {
  closeModal('buildChoiceModal');
  state.circuitsListMode = 'edit';
  renderCircuitsList();
  openModal('circuitsModal');
});
function openOptionsModal() {
  refreshStorageStatus();
  refreshDiskStorageUI();
  refreshTouchPills();
  try { syncCircuitStylePills(); } catch (_) {}
  openModal('optionsModal');
}
document.querySelectorAll('[data-aide-tab]').forEach(t => t.addEventListener('click', () => {
  document.querySelectorAll('[data-aide-tab]').forEach(x => x.classList.toggle('active', x === t));
  document.querySelectorAll('[data-aide-page]').forEach(x => { x.hidden = x.dataset.aidePage !== t.dataset.aideTab; });
}));
document.querySelectorAll('[data-opt-tab]').forEach(t => t.addEventListener('click', () => {
  document.querySelectorAll('[data-opt-tab]').forEach(x => x.classList.toggle('active', x === t));
  document.querySelectorAll('[data-opt-page]').forEach(x => { x.hidden = x.dataset.optPage !== t.dataset.optTab; });
}));
$('startOptionsBtn').addEventListener('click', openOptionsModal);
$('optionsBtn').addEventListener('click', openOptionsModal);

// ────────── PLEIN ÉCRAN ──────────
// Étend le jeu sur TOUT l'écran (cache la barre du navigateur) en plus du
// remplissage de la fenêtre déjà assuré par le CSS (#app inset:0) + resize.
// Indispensable « une fois en application » : un seul vrai plein écran natif.
function toggleFullscreen() {
  const el = document.documentElement;
  if (!document.fullscreenElement) {
    (el.requestFullscreen || el.webkitRequestFullscreen || (()=>{})).call(el);
  } else {
    (document.exitFullscreen || document.webkitExitFullscreen || (()=>{})).call(document);
  }
}
function syncFullscreenUI() {
  const on = !!document.fullscreenElement;
  const icon = $('fullscreenIcon'), label = $('fullscreenLabel');
  if (icon)  icon.textContent  = on ? '🗗' : '⛶';
  if (label) label.textContent = on ? 'Fenêtré' : 'Plein écran';
}
const _fsBtn = $('startFullscreenBtn');
if (_fsBtn) _fsBtn.addEventListener('click', toggleFullscreen);
document.addEventListener('fullscreenchange', syncFullscreenUI);

// Render the "📁 Stockage des circuits" section based on whether the browser
// supports the File System Access API and whether a folder is currently set.
function refreshDiskStorageUI() {
  const el = $('diskStorageSection');
  if (!el) return;
  if (!diskAvailable()) {
    el.innerHTML = `
      <p style="color:var(--muted);font-size:12px;margin-top:-4px">
        Ton navigateur ne permet pas le stockage disque (besoin de Chrome, Edge, Brave ou Opera). Les circuits sont stockés dans la mémoire du navigateur (limite ~5 Mo).
      </p>
    `;
    return;
  }
  if (!_circuitsDirHandle) {
    el.innerHTML = `
      <p style="color:var(--muted);font-size:12px;margin-top:-4px">
        Choisis un dossier sur ton ordinateur pour stocker tes circuits. Tu auras un nombre illimité de circuits et tu pourras les partager / sauvegarder comme n'importe quel fichier.
      </p>
      <div class="row" style="margin-top:10px">
        <button class="btn primary" id="pickFolderBtn">📁 Choisir un dossier de circuits</button>
      </div>
      <p style="color:var(--muted);font-size:11px;margin-top:6px">
        Les circuits déjà sauvegardés dans le navigateur ne sont pas déplacés automatiquement — pense à les télécharger en .json puis à les réimporter une fois le dossier configuré.
      </p>
    `;
    $('pickFolderBtn').addEventListener('click', async () => {
      const ok = await pickCircuitsFolder();
      if (ok) {
        refreshDiskStorageUI();
        refreshStorageStatus();
        updateCircuitsBadge();
        flashBanner('DOSSIER CONFIGURÉ', '#3fb950');
      }
    });
    return;
  }
  // Folder is configured
  const name = _circuitsDirHandle.name || 'dossier';
  el.innerHTML = `
    <p style="color:var(--text);font-size:13px;margin-top:-4px">
      <span style="color:#3fb950">✓</span> Dossier configuré : <b>${escapeHtml(name)}</b>
    </p>
    <p style="color:var(--muted);font-size:12px;margin-top:4px">
      Les circuits sont écrits comme fichiers <code>.json</code> dans ce dossier. Stockage virtuellement illimité.
    </p>
    <div class="row" style="margin-top:10px;gap:8px">
      <button class="btn" id="changeFolderBtn">📁 Changer de dossier</button>
      <button class="btn" id="unlinkFolderBtn" style="color:#f78166">Déconnecter</button>
    </div>
  `;
  $('changeFolderBtn').addEventListener('click', async () => {
    const ok = await pickCircuitsFolder();
    if (ok) {
      refreshDiskStorageUI();
      updateCircuitsBadge();
      flashBanner('DOSSIER CHANGÉ', '#3fb950');
    }
  });
  $('unlinkFolderBtn').addEventListener('click', () => {
    showConfirm(
      'Déconnecter le dossier ?',
      'Les fichiers de circuits resteront sur le disque. L\'app reviendra au stockage navigateur (limite 5 Mo). Tu pourras reconnecter le dossier à tout moment.',
      async () => {
        await clearCircuitsFolder();
        refreshDiskStorageUI();
        updateCircuitsBadge();
        flashBanner('DOSSIER DÉCONNECTÉ', '#f78166');
      }
    );
  });
}

// Compute and display the localStorage usage breakdown
function refreshStorageStatus() {
  const el = $('storageStatus');
  if (!el) return;
  let usedBytes = 0;
  let count = 0;
  try {
    if (isDiskMode()) {
      const raw = localStorage.getItem(DISK_INDEX_KEY) || '';
      usedBytes = raw.length;
      const parsed = raw ? JSON.parse(raw) : [];
      count = Array.isArray(parsed) ? parsed.length : 0;
    } else {
      const raw = localStorage.getItem(STORAGE_KEY) || '';
      usedBytes = raw.length;
      const parsed = raw ? JSON.parse(raw) : [];
      count = Array.isArray(parsed) ? parsed.length : 0;
    }
  } catch (e) {}
  const usedMB = (usedBytes / (1024 * 1024)).toFixed(2);
  const ESTIMATED_LIMIT = 5 * 1024 * 1024;
  const pct = Math.min(100, (usedBytes / ESTIMATED_LIMIT) * 100);
  const danger = pct > 75;
  const modeLabel = isDiskMode() ? '(index navigateur)' : '(données navigateur)';
  el.innerHTML = `
    <div class="storage-status-row">
      <span><b>${count}</b> circuit${count > 1 ? 's' : ''} · <b>${usedMB} Mo</b> ${modeLabel}</span>
      <span>~${pct.toFixed(0)} % de la limite</span>
    </div>
    <div class="storage-bar">
      <div class="storage-bar-fill ${danger ? 'danger' : ''}" style="width:${pct}%"></div>
    </div>
  `;
}

// "Tout effacer" — wipe circuits and quality settings
$('clearAllDataBtn').addEventListener('click', () => {
  showConfirm(
    'Tout effacer ?',
    'Tous tes circuits sauvegardés, le brouillon en cours et tes réglages seront supprimés définitivement. ' +
    'Si tu utilises le mode disque, les fichiers .json restent sur ton ordinateur mais ne seront plus visibles dans l\'app ' +
    '(tu pourras les réimporter manuellement).',
    async () => {
      try {
        localStorage.removeItem(STORAGE_KEY);     // legacy browser circuits
        localStorage.removeItem(DISK_INDEX_KEY);  // disk-mode thumbnail index
        localStorage.removeItem(AUTOSAVE_KEY);    // unsaved draft
        localStorage.removeItem(QUALITY_KEY);     // graphics settings
      } catch (e) {}
      // Forget the folder handle so the next launch starts fresh in browser mode
      try { await clearCircuitsFolder(); } catch (e) {}
      // Reset in-memory quality to defaults and re-apply
      state.quality = { px: 'auto', shd: 'med' };
      applyQuality();
      syncQualityPills();
      // Reset the scene too — otherwise the deleted circuits are still on screen
      startBlankCircuit();
      updateCircuitsBadge();
      refreshDiskStorageUI();    // refresh the "Stockage" section in Options
      refreshStorageStatus();
      flashBanner('TOUT EFFACÉ', '#f78166');
      closeModal('optionsModal');
    }
  );
});

// ────────── CIRCUIT NAME SUGGESTIONS ──────────
// Small generator that picks an adjective + a noun + sometimes a place.
// Used to populate the chips under the save dialog's name input.
const NAME_ADJECTIVES = [
  'Grand', 'Petit', 'Vieux', 'Vert', 'Bleu', 'Rouge', 'Sauvage', 'Secret',
  'Sombre', 'Ensoleillé', 'Brumeux', 'Rocheux', 'Sinueux', 'Rapide',
  'Mystique', 'Endiablé', 'Tranquille', 'Tortueux',
];
const NAME_NOUNS = [
  'Circuit', 'Boucle', 'Tracé', 'Parcours', 'Anneau', 'Sentier', 'Route',
  'Piste', 'Rallye', 'Tour', 'Détour',
];
const NAME_PLACES = [
  'des Montagnes', 'de la Forêt', 'du Désert', 'du Lac', 'de la Vallée',
  'des Collines', 'du Volcan', 'de la Colline', 'des Falaises', 'de la Côte',
  'du Marais', 'des Pins', 'des Chênes', 'du Plateau', 'du Canyon',
  'des Brumes', 'du Nord', 'du Sud', 'de l\'Est', 'de l\'Ouest',
];
function pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }

function generateCircuitName() {
  // Random pattern: half "Adj + Noun + Place", half "Noun + Place"
  if (Math.random() < 0.5) {
    return pick(NAME_ADJECTIVES) + ' ' + pick(NAME_NOUNS) + ' ' + pick(NAME_PLACES);
  }
  return pick(NAME_NOUNS) + ' ' + pick(NAME_PLACES);
}

function renderNameSuggestions() {
  const cont = $('saveSuggestions');
  if (!cont) return;
  cont.innerHTML = '';
  const seen = new Set();
  let attempts = 0;
  while (cont.children.length < 3 && attempts < 20) {
    attempts++;
    const name = generateCircuitName();
    if (seen.has(name)) continue;
    seen.add(name);
    const chip = document.createElement('span');
    chip.className = 'name-chip';
    chip.textContent = name;
    chip.addEventListener('click', () => {
      const inp = $('saveName');
      inp.value = name;
      inp.focus();
      hideSaveError();
      updateSaveButtonsEnabled();
    });
    cont.appendChild(chip);
  }
}

// Wire save button: open save modal.
// If we're editing an existing saved circuit, pre-fill with its name so
// "Sauver ici" updates the same slot. Otherwise the field is EMPTY and the
// save buttons are disabled until the user types a real name.
$('saveBtn').addEventListener('click', () => {
  const inp = $('saveName');
  const cur = state.currentCircuitId
    ? loadUnifiedCircuits().find(c => c.id === state.currentCircuitId)
    : null;
  inp.value = cur ? cur.name : '';
  hideSaveError();
  updateSaveButtonsEnabled();
  renderNameSuggestions();
  openModal('saveModal');
  setTimeout(() => { inp.focus(); inp.select(); }, 50);
});

// Refresh chip suggestions on demand
$('saveSuggestBtn').addEventListener('click', renderNameSuggestions);

// Disable save buttons while the name is empty so the user must provide one.
function updateSaveButtonsEnabled() {
  const empty = !$('saveName').value.trim();
  $('saveBrowserBtn').disabled = empty;
  $('saveDownloadBtn').disabled = empty;
  $('saveBrowserBtn').style.opacity = empty ? '0.4' : '1';
  $('saveBrowserBtn').style.cursor = empty ? 'not-allowed' : 'pointer';
  $('saveDownloadBtn').style.opacity = empty ? '0.4' : '1';
  $('saveDownloadBtn').style.cursor = empty ? 'not-allowed' : 'pointer';
  // Update primary button label depending on mode
  const primaryBtn = $('saveBrowserBtn');
  if (primaryBtn) {
    primaryBtn.textContent = isDiskMode() ? 'Enregistrer dans le dossier' : 'Enregistrer';
  }
}
$('saveName').addEventListener('input', () => {
  updateSaveButtonsEnabled();
  hideSaveError();
});
$('saveName').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !$('saveBrowserBtn').disabled) {
    e.preventDefault();
    $('saveBrowserBtn').click();
  }
});

function showSaveError(msg) {
  const el = $('saveError');
  el.innerHTML = `<span class="err-icon">⚠️</span><div>${msg}</div>`;
  el.style.display = 'flex';
  $('saveName').classList.add('has-error');
}
function hideSaveError() {
  $('saveError').style.display = 'none';
  $('saveName').classList.remove('has-error');
}

// Validate the name and call onDone only when the save actually happened.
// Block the save (and show an inline error) if the name is already used by
// another circuit. Updating the currently-edited circuit stays allowed.
async function attemptSave(name, onDone) {
  const circuits = loadUnifiedCircuits();
  const existing = circuits.find(c => c.name === name);
  const isUpdatingCurrent = existing && existing.id === state.currentCircuitId;
  if (existing && !isUpdatingCurrent) {
    showSaveError(
      `Le nom <b>"${escapeHtml(name)}"</b> est déjà utilisé par un autre circuit. Choisis un nom différent.`
    );
    const inp = $('saveName');
    inp.focus();
    inp.select();
    return;
  }
  hideSaveError();
  const ok = await saveCurrentCircuit(name);
  if (ok) onDone();
}

$('saveBrowserBtn').addEventListener('click', async () => {
  const name = $('saveName').value.trim();
  if (!name) { $('saveName').focus(); return; }
  await attemptSave(name, () => {
    closeModal('saveModal');
    flashBanner('SAUVÉ', '#3fb950');
  });
});
$('saveDownloadBtn').addEventListener('click', async () => {
  const name = $('saveName').value.trim();
  if (!name) { $('saveName').focus(); return; }
  await attemptSave(name, () => {
    downloadCircuit(name.replace(/[^a-z0-9_-]+/gi, '_'));
    closeModal('saveModal');
    flashBanner('TÉLÉCHARGÉ ET SAUVÉ', '#3fb950');
  });
});

// Wire load button: open circuits modal
$('loadBtn').addEventListener('click', () => {
  renderCircuitsList();
  openModal('circuitsModal');
});
$('circuitsImportBtn').addEventListener('click', () => $('fileInput').click());

// File input: handles import from anywhere (start screen, panel, modal)
$('fileInput').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const text = await file.text();
    const data = JSON.parse(text);
    if (applySaveData(data)) {
      const baseName = file.name.replace(/\.json$/i, '').trim() || 'Circuit importé';
      const circuits = loadStoredCircuits();
      const conflict = circuits.some(c => c.name === baseName);
      closeModal('circuitsModal');
      hideStartScreen(); outilDuCircuit();
      // Imported circuit is a brand new entry — no currentCircuitId yet.
      state.currentCircuitId = null;
      if (conflict) {
        // Don't auto-save: open the save modal pre-filled with the imported
        // name and an inline error asking the user to pick a different name.
        const inp = $('saveName');
        inp.value = baseName;
        updateSaveButtonsEnabled();
        showSaveError(
          `Le nom <b>"${escapeHtml(baseName)}"</b> du fichier importé est déjà utilisé. Choisis un autre nom pour sauvegarder ce circuit.`
        );
        openModal('saveModal');
        setTimeout(() => { inp.focus(); inp.select(); }, 50);
      } else {
        saveCurrentToBrowser(baseName);
        flashBanner('IMPORTÉ ET SAUVÉ', '#3fb950');
      }
    }
  } catch (err) {
    alert('Fichier invalide : ' + err.message);
  }
});

// Initial badge — first load the persisted folder handle (if any), then refresh
loadDirHandle().then(() => {
  updateCircuitsBadge();
});
updateCircuitsBadge();
// Check for an autosave from a previous session and offer to restore it.
// Only meaningful if the user closed the tab without saving manually.
(function checkAutosaveOnStartup() {
  const auto = loadAutosave();
  if (!auto || !auto.data) return;
  // Don't pester the user if the autosave is older than 7 days
  const ageMs = Date.now() - (auto.at || 0);
  if (ageMs > 7 * 24 * 3600 * 1000) { clearAutosave(); return; }
  // Don't offer recovery if the autosave was already saved to a named circuit
  // (we assume the user has it safely)
  if (auto.circuitId) return;
  const ageMinutes = Math.round(ageMs / 60000);
  const ageLabel = ageMinutes < 60
    ? `il y a ${ageMinutes} min`
    : ageMinutes < 1440
      ? `il y a ${Math.round(ageMinutes/60)} h`
      : `il y a ${Math.round(ageMinutes/1440)} j`;
  showConfirm(
    'Brouillon récupéré',
    `Un brouillon non sauvegardé a été retrouvé (${ageLabel}). Tu peux le restaurer pour ne rien perdre, ou l'ignorer pour repartir d'un terrain vierge.`,
    () => {
      // Restore the autosave
      if (applySaveData(auto.data)) {
        hideStartScreen(); outilDuCircuit();
        flashBanner('BROUILLON RESTAURÉ', '#58a6ff');
      }
    }
  );
  // Rewrite the confirm buttons for this specific dialog
  $('confirmOkBtn').textContent = 'Restaurer le brouillon';
  $('confirmCancelBtn').textContent = 'Ignorer (repartir vierge)';
  // Wire the cancel to delete the autosave so we don't ask again
  const cancel = $('confirmCancelBtn');
  const oneShot = () => { clearAutosave(); cancel.removeEventListener('click', oneShot); };
  cancel.addEventListener('click', oneShot, { once: true });
})();

// ────────── PERFORMANCE / QUALITY SETTINGS ──────────
const QUALITY_KEY = 'terrain-editor:quality';
state.quality = { px: 'auto', shd: 'med' };
try {
  const raw = localStorage.getItem(QUALITY_KEY);
  if (raw) Object.assign(state.quality, JSON.parse(raw));
} catch (e) {}

// ── Résolution adaptative (mode qualité 'auto') ──
// Mesure le FPS chaque seconde et ajuste le pixel ratio entre un plancher et un
// plafond : baisse si ça rame (< ~50 fps), remonte si ça respire (> ~57 fps).
// → fluide sur machine modeste, net sur machine puissante. Désactivé si l'user
// force le mode « Performance (1×) ».
const _apr = { on: false, cap: 1.5, cur: 1.5, floor: 0.75, frames: 0, t0: 0 };
function _setPixelRatio(pr) {
  renderer.setPixelRatio(pr);
  renderer.setSize(app.clientWidth || window.innerWidth, app.clientHeight || window.innerHeight);
}
function _adaptiveResStep(now) {
  if (!_apr.on) return;
  _apr.frames++;
  if (!_apr.t0) { _apr.t0 = now; return; }
  const dtMs = now - _apr.t0;
  if (dtMs < 1000) return;
  const fps = _apr.frames * 1000 / dtMs;
  _apr.frames = 0; _apr.t0 = now;
  let cur = _apr.cur;
  if (fps < 24)                        cur = _apr.floor;
  else if (fps < 50 && cur > _apr.floor) { cur = Math.max(_apr.floor, +(cur - 0.25).toFixed(2)); _apr.max = cur; }   // ne plus remonter là où ça ramait
  else if (fps > 57 && cur < Math.min(_apr.cap, _apr.max || 9)) cur = Math.min(_apr.cap, +(cur + 0.25).toFixed(2));
  if (cur !== _apr.cur) { _apr.cur = cur; _setPixelRatio(cur); }
}

let _lastShadowEnabled = true;
function applyQuality() {
  // Pixel ratio
  if (state.quality.px === '1') {
    _apr.on = false;
    renderer.setPixelRatio(1);
  } else {
    _apr.cap = Math.min(window.devicePixelRatio, 1.5);
    if (NO_GPU) { _apr.cap = 0.6; _apr.floor = 0.4; }
    _apr.cur = _apr.cap; _apr.max = 0;
    _apr.frames = 0; _apr.t0 = 0;
    _apr.on = true;
    _setPixelRatio(_apr.cur);
  }
  // Shadow detail
  const shd = NO_GPU ? 'off' : state.quality.shd;
  const shadowsEnabled = shd !== 'off';
  renderer.shadowMap.enabled = shadowsEnabled;
  sun.castShadow = shadowsEnabled;
  if (shadowsEnabled) {
    const size = shd === 'low' ? 512 : shd === 'med' ? (RENDU ? 2048 : 1024) : RENDU ? 4096 : 2048;
    sun.shadow.radius = RENDU ? 2.4 : 1;
    sun.shadow.mapSize.set(size, size);
    if (sun.shadow.map) {
      sun.shadow.map.dispose();
      sun.shadow.map = null;
    }
  }
  // If we crossed the on/off boundary, recompile non-terrain materials so they
  // pick up the new shadow code path. We skip the terrain material on purpose
  // (its custom onBeforeCompile injects texture-blending and would lose uniforms).
  if (shadowsEnabled !== _lastShadowEnabled) {
    scene.traverse(o => {
      if (!o.material || o === terrain) return;
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mats) m.needsUpdate = true;
    });
  }
  _lastShadowEnabled = shadowsEnabled;
  try { localStorage.setItem(QUALITY_KEY, JSON.stringify(state.quality)); } catch (e) {}
}

function syncQualityPills() {
  document.querySelectorAll('#qualityPixel .pill').forEach(p => {
    p.classList.toggle('active', p.dataset.px === state.quality.px);
  });
  document.querySelectorAll('#qualityShadow .pill').forEach(p => {
    p.classList.toggle('active', p.dataset.shd === state.quality.shd);
  });
}

document.querySelectorAll('#qualityPixel .pill').forEach(p => {
  p.addEventListener('click', () => {
    state.quality.px = p.dataset.px;
    syncQualityPills();
    applyQuality();
  });
});
document.querySelectorAll('#qualityShadow .pill').forEach(p => {
  p.addEventListener('click', () => {
    state.quality.shd = p.dataset.shd;
    syncQualityPills();
    applyQuality();
  });
});

syncQualityPills();
applyQuality();

$('exportGlbBtn').addEventListener('click', () => {
  const btn = $('exportGlbBtn');
  const orig = btn.textContent;
  btn.textContent = '⏳ Export...';
  btn.disabled = true;

  // Build a temporary scene with only what we want to export.
  // We hide helpers (grid, brush ring, waypoint markers) so they don't pollute the file.
  const exportScene = new THREE.Scene();
  exportScene.name = 'TerrainScene';

  // Clone terrain with its current geometry + vertex colors
  const tGeo = terrain.geometry.clone();
  const tMat = new THREE.MeshStandardMaterial({
    vertexColors: true, roughness: 0.95, metalness: 0.0, name: 'TerrainMaterial',
  });
  const tMesh = new THREE.Mesh(tGeo, tMat);
  tMesh.name = 'Terrain';
  exportScene.add(tMesh);

  // Clone road if present
  if (roadMesh) {
    const rGeo = roadMesh.geometry.clone();
    const rMat = roadMesh.material.clone();
    rMat.name = 'RoadMaterial';
    const rMesh = new THREE.Mesh(rGeo, rMat);
    rMesh.name = 'Road';
    exportScene.add(rMesh);
  }
  if (finishLineMesh) {
    const fl = new THREE.Mesh(finishLineMesh.geometry.clone(), finishLineMesh.material.clone());
    fl.position.copy(finishLineMesh.position);
    fl.rotation.copy(finishLineMesh.rotation);
    fl.name = 'FinishLine';
    exportScene.add(fl);
  }
  if (barriersMesh) {
    const bgroup = new THREE.Group();
    bgroup.name = 'Barriers';
    const m = new THREE.Matrix4();
    for (let i = 0; i < barriersMesh.count; i++) {
      barriersMesh.getMatrixAt(i, m);
      const bm = new THREE.Mesh(_barrierGeo, _barrierMat);
      bm.applyMatrix4(m);
      bm.name = 'BarrierPost';
      bgroup.add(bm);
    }
    exportScene.add(bgroup);
  }

  // Clone object instances as concrete meshes (more portable across viewers
  // than EXT_mesh_gpu_instancing)
  if (objectInstances.length > 0) {
    const group = new THREE.Group();
    group.name = 'Objects';
    for (const [type, def] of Object.entries(OBJECT_DEFS)) {
      const list = objectInstances.filter(o => o.type === type);
      for (const o of list) {
        const mesh = new THREE.Mesh(def.geo, def.mat);
        const y = sampleTerrainHeight(o.x, o.z) + def.yOffset * o.scale;
        mesh.position.set(o.x, y, o.z);
        mesh.rotation.y = o.rotY;
        mesh.scale.setScalar(o.scale);
        mesh.name = type;
        group.add(mesh);
      }
    }
    exportScene.add(group);
  }

  const exporter = new GLTFExporter();
  exporter.parse(
    exportScene,
    (result) => {
      // result is an ArrayBuffer when binary:true
      const blob = new Blob([result], { type: 'model/gltf-binary' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'terrain.glb';
      a.click();
      URL.revokeObjectURL(a.href);
      btn.textContent = '✓ Exporté !';
      setTimeout(() => { btn.textContent = orig; btn.disabled = false; }, 1200);
    },
    (err) => {
      console.error('GLB export failed:', err);
      alert('Échec de l\'export GLB. Voir la console.');
      btn.textContent = orig;
      btn.disabled = false;
    },
    { binary: true, embedImages: true }
  );
});

$('testBtn').addEventListener('click', () => {
  state.authorRun = true;
  state.raceReverse = false;
  enterTestMode(0);
});
renderMedalPanel();
$('exitTestBtn').addEventListener('click', exitTestMode);
// Pause menu buttons
$('pauseResumeBtn').addEventListener('click', resumeRace);
$('pauseRestartBtn').addEventListener('click', restartRace);
$('pauseQuitBtn').addEventListener('click', quitRaceFromPause);
// Camera view cycle button (race only) — safe helper handles missing element
$$('cameraViewBtn').on('click', cycleCameraView);

// ────────── SHORTCUTS WINDOW (floating, draggable, context-aware) ──────────
// The window content adapts to the current screen:
//   - 'home' : button + window hidden (no shortcuts on start screen)
//   - 'edit' : tool/history/edit-camera/road groups visible
//   - 'race' : drive/race-camera groups visible
// Groups with data-ctx="both" (Échap) always show in 'edit' and 'race'.
let setShortcutsContext;
{
  const btn = $('shortcutsBtn');
  const win = $('shortcutsWindow');
  const head = $('shortcutsWindowHead');
  const closeBtn = $('shortcutsCloseBtn');

  // Filter the groups based on context. Also hides the button + window
  // entirely on the home screen.
  setShortcutsContext = function(ctx) {
    if (!btn || !win) return;
    if (ctx === 'home') {
      btn.style.display = 'none';
      win.style.display = 'none';
      btn.classList.remove('active');
      return;
    }
    // edit or race: show the button, filter visible groups
    btn.style.display = '';
    win.querySelectorAll('.sc-group').forEach(g => {
      const groupCtx = g.dataset.ctx || 'both';
      const show = groupCtx === ctx || groupCtx === 'both';
      g.style.display = show ? '' : 'none';
    });
  };

  if (btn && win && head && closeBtn) {
    function toggleWindow() {
      const open = win.style.display === 'flex';
      if (open) {
        win.style.display = 'none';
        btn.classList.remove('active');
      } else {
        // Use 'flex' to preserve the column layout that lets the body scroll
        win.style.display = 'flex';
        btn.classList.add('active');
      }
    }
    btn.addEventListener('click', toggleWindow);
    closeBtn.addEventListener('click', () => {
      win.style.display = 'none';
      btn.classList.remove('active');
    });

    // Drag by the header: track mouse offset, then update top/left
    let dragging = false;
    let dragDX = 0, dragDY = 0;
    head.addEventListener('mousedown', (e) => {
      // Don't start drag when clicking the close button
      if (e.target === closeBtn || closeBtn.contains(e.target)) return;
      dragging = true;
      const rect = win.getBoundingClientRect();
      dragDX = e.clientX - rect.left;
      dragDY = e.clientY - rect.top;
      // Switch from right-anchored to left-anchored so the drag works naturally
      win.style.left = rect.left + 'px';
      win.style.top  = rect.top  + 'px';
      win.style.right = 'auto';
      e.preventDefault();
    });
    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      let x = e.clientX - dragDX;
      let y = e.clientY - dragDY;
      // Keep inside viewport
      const maxX = window.innerWidth  - win.offsetWidth;
      const maxY = window.innerHeight - 40;
      x = Math.max(0, Math.min(maxX, x));
      y = Math.max(0, Math.min(maxY, y));
      win.style.left = x + 'px';
      win.style.top  = y + 'px';
    });
    window.addEventListener('mouseup', () => { dragging = false; });
  } // end of if (btn && win && head && closeBtn)
}

// ────────── PANEL RESIZER ──────────
// Drag the right edge of the editor panel to make it wider or narrower.
// The chosen width is remembered across sessions via localStorage.
(() => {
  const panel = $('panel');
  const handle = $('panelResizer');
  if (!panel || !handle) return;

  const STORAGE_KEY_W = 'terrain-editor:panel-width';
  const MIN_W = 240, MAX_W = 600;

  // Restore previous width
  const saved = parseInt(localStorage.getItem(STORAGE_KEY_W), 10);
  if (saved && saved >= MIN_W && saved <= MAX_W) {
    panel.style.width = saved + 'px';
  }

  let resizing = false;
  let startX = 0, startW = 0;
  handle.addEventListener('mousedown', (e) => {
    resizing = true;
    startX = e.clientX;
    startW = panel.getBoundingClientRect().width;
    document.body.style.cursor = 'ew-resize';
    e.preventDefault();
  });
  window.addEventListener('mousemove', (e) => {
    if (!resizing) return;
    let w = startW + (e.clientX - startX);
    w = Math.max(MIN_W, Math.min(MAX_W, w));
    panel.style.width = w + 'px';
  });
  window.addEventListener('mouseup', () => {
    if (!resizing) return;
    resizing = false;
    document.body.style.cursor = '';
    // Persist final width
    try {
      localStorage.setItem(STORAGE_KEY_W, parseInt(panel.style.width, 10));
    } catch (e) {}
  });
})();

// AI count pills
state.aiCount = 3;

// ── Moment de la journée ──
// state.timeOfDay = ambiance RÉELLE de la scène (gérée par applyTimeOfDay) ;
//   l'éditeur/Construction est TOUJOURS en « jour ».
// state.raceMoment = moment choisi sur l'écran de départ, appliqué seulement
//   pendant une course (jamais en construction).
state.timeOfDay = state.timeOfDay || 'jour';
state.raceMoment = state.raceMoment || 'jour';
function setTimeOfDay(key) {
  if (!TIME_OF_DAY[key]) key = 'jour';
  // Choix de course uniquement → ne touche PAS la scène de l'éditeur (reste en jour).
  state.raceMoment = key;
  document.querySelectorAll('[data-tod]').forEach(x => x.classList.toggle('active', x.dataset.tod === key));
}
// HTML d'une rangée de pills (réutilisée dans l'éditeur + le modal de circuits)
// Libellés COURTS + grille à colonnes égales → toutes les pills même taille.
function timeOfDayPillsHTML() {
  const SHORT = { aube: 'Aube', jour: 'Jour', coucher: 'Coucher', crepuscule: 'Crépuscule', nuit: 'Nuit' };
  return Object.keys(TIME_OF_DAY).map(k => {
    const p = TIME_OF_DAY[k];
    const on = (state.raceMoment || 'jour') === k ? ' active' : '';
    return `<button class="pill tod-pill${on}" data-tod="${k}" title="${p.name}">${p.emoji} ${SHORT[k] || p.name}</button>`;
  }).join('');
}
// Bandeau compact « Moment de la journée » : placé ENTRE la course rapide et la
// liste des circuits créés (pleine largeur mais peu haut).
function todBandHTML() {
  const SHORT = { aube: 'Aube', jour: 'Jour', coucher: 'Coucher', crepuscule: 'Crépuscule', nuit: 'Nuit' };
  const hex = n => '#' + (n & 0xffffff).toString(16).padStart(6, '0');
  // Teinte sombre subtile par moment (« couleur faible ») : 18% de la couleur
  // signature du moment fondue dans le fond du panneau → chaque box a son ambiance.
  const SIG = { aube: [240,168,120], jour: [111,168,224], coucher: [240,128,64], crepuscule: [139,120,192], nuit: [58,90,154] };
  const BASE = [34, 39, 47];
  const tint = c => `rgb(${Math.round(0.82*BASE[0]+0.18*c[0])}, ${Math.round(0.82*BASE[1]+0.18*c[1])}, ${Math.round(0.82*BASE[2]+0.18*c[2])})`;
  const tiles = Object.keys(TIME_OF_DAY).map(k => {
    const p = TIME_OF_DAY[k];
    const on = (state.raceMoment || 'jour') === k ? ' active' : '';
    const grad = `linear-gradient(180deg, ${hex(p.sky.zenith)} 0%, ${hex(p.sky.horizon)} 62%, ${hex(p.sky.ground)} 100%)`;
    return `<button class="tod-tile${on}" data-tod="${k}" title="${p.name}" style="background:${tint(SIG[k] || BASE)}">
      <span class="tod-tile-sky" style="background:${grad}"><span class="tod-tile-emoji">${p.emoji}</span></span>
      <span class="tod-tile-name">${SHORT[k]}</span>
    </button>`;
  }).join('');
  return `<div class="tod-band">
    <div class="tod-band-head">🌤️ Moment de la journée</div>
    <div class="tod-tiles">${tiles}</div>
  </div>`;
}

// Options de course (modal Course) : nombre d'IA + difficulté. Pills synchronisées
// avec l'éditeur via la délégation [data-ai]/[data-diff].
function raceOptsHTML() {
  const aiVals = [1, 2, 3, 5];
  const lapVals = [1, 3, 5];
  const diffs = [['facile', 'Facile'], ['difficile', 'Difficile'], ['impossible', 'Impossible']];
  const aiPills = aiVals.map(n => `<button class="pill${(state.aiCount || 3) === n ? ' active' : ''}" data-ai="${n}">${n}</button>`).join('');
  const lapPills = lapVals.map(n => `<button class="pill${(state.lapTarget || 3) === n ? ' active' : ''}" data-laps="${n}">${n}</button>`).join('');
  const diffPills = diffs.map(([k, l]) => `<button class="pill${(state.aiDifficulty || 'difficile') === k ? ' active' : ''}" data-diff="${k}">${l}</button>`).join('');
  const revOn = state.raceReverse ? ' active' : '';
  const barOn = state.barriersEnabled ? ' active' : '';
  return `<div class="race-opts">
    <div class="race-opt"><span class="race-opt-label">🤖 Adversaires</span><div class="pill-row">${aiPills}</div></div>
    <div class="race-opt"><span class="race-opt-label">🎯 Difficulté</span><div class="pill-row">${diffPills}</div></div>
    <div class="race-opt"><span class="race-opt-label">🏁 Tours</span><div class="pill-row">${lapPills}</div></div>
    <div class="race-opt"><span class="race-opt-label">↩ Sens de course</span><div class="pill-row"><button class="pill${revOn}" data-reverse="1">${state.raceReverse ? '↩ Inversé' : '→ Normal'}</button></div></div>
    <div class="race-opt"><span class="race-opt-label">🚧 Barrières</span><div class="pill-row"><button class="pill${barOn}" data-barriers="1">${state.barriersEnabled ? '🚧 Activées' : 'Désactivées'}</button></div></div>
  </div>`;
}
// ── Météo : celle du circuit, ou choisie avant de lancer ; jamais pendant la course ──
state.meteoChoisie = null;                                   // null = celle du circuit
function meteoBandHTML() {
  return `<div class="meteo-choix"><span class="meteo-titre">Météo</span>${Object.entries(METEO).map(([k, m]) => `<button type="button" class="pill${(state.meteoChoisie || 'sec') === k ? ' active' : ''}" data-meteo="${k}">${m.emoji} ${m.nom}</button>`).join('')}</div>`;
}
document.addEventListener('click', e => {
  const b = e.target.closest('[data-meteo]');
  if (!b) return;
  state.meteoChoisie = b.dataset.meteo || null;
  document.querySelectorAll('[data-meteo]').forEach(x => x.classList.toggle('active', x === b));
});

// Délégation : tout bouton [data-tod] (éditeur ou modal) change le moment.
document.addEventListener('click', e => {
  const b = e.target.closest('[data-tod]');
  if (b) setTimeOfDay(b.dataset.tod);
});
{
  const host = document.getElementById('todPillsEditor');
  if (host) host.innerHTML = timeOfDayPillsHTML();
}

// Difficulté + nombre d'IA : délégation globale → marche pour les pills de
// l'éditeur ET celles (rendues dynamiquement) du modal Course, et les garde
// synchronisées entre les deux.
document.addEventListener('click', e => {
  const d = e.target.closest('[data-diff]');
  if (d) {
    choisirDifficulte(d.dataset.diff);
    return;
  }
  const a = e.target.closest('[data-ai]');
  if (a) {
    state.aiCount = parseInt(a.dataset.ai, 10);
    document.querySelectorAll('[data-ai]').forEach(x => x.classList.toggle('active', parseInt(x.dataset.ai, 10) === state.aiCount));
    return;
  }
  // Sens inverse (pill du modal Course) : pilote state.raceReverse et reste
  // synchronisé avec le toggle #reverseToggle du panneau Jouer (autre feature).
  const r = e.target.closest('[data-reverse]');
  if (r) {
    state.raceReverse = !state.raceReverse;
    r.classList.toggle('active', state.raceReverse);
    r.textContent = state.raceReverse ? '↩ Inversé' : '→ Normal';
    const rt = $('reverseToggle'); if (rt) rt.checked = state.raceReverse;
    return;
  }
  // Nombre de tours (pills de l'écran pré-course).
  const lp = e.target.closest('[data-laps]');
  if (lp) {
    state.lapTarget = parseInt(lp.dataset.laps, 10);
    document.querySelectorAll('[data-laps]').forEach(x => x.classList.toggle('active', parseInt(x.dataset.laps, 10) === state.lapTarget));
    return;
  }
  // Barrières anti-coupure (pill de l'écran pré-course).
  const bp = e.target.closest('[data-barriers]');
  if (bp) {
    state.barriersEnabled = !state.barriersEnabled;
    bp.classList.toggle('active', state.barriersEnabled);
    bp.textContent = state.barriersEnabled ? '🚧 Activées' : 'Désactivées';
  }
});

// Race end modal
$('raceEndExitBtn').addEventListener('click', () => {
  $('raceEndModal').style.display = 'none';
  if (multi.active) { quitMulti(); return; }
  const wasCampaign = isCampaignId(state.currentCircuitId);
  exitTestMode();
  if (wasCampaign) openCampaign();
});
$('raceEndReplayBtn').addEventListener('click', () => {
  $('raceEndModal').style.display = 'none';
  respawnCar();
  resetAIRace();
  if (aiState.activeCount > 0) startCountdown();
});
// Rejouer en inversant le sens (reverse) — solo
$('raceEndReverseBtn').addEventListener('click', () => {
  state.raceReverse = !state.raceReverse;
  const rt = $('reverseToggle'); if (rt) rt.checked = state.raceReverse;
  $('raceEndModal').style.display = 'none';
  respawnCar();
  resetAIRace();
  if (aiState.activeCount > 0) startCountdown();
});
$('raceEndLobbyBtn').addEventListener('click', returnToMultiLobby);

// ────────── RESIZE ──────────
// On dimensionne sur la taille RÉELLE de #app (= plein écran, inset:0) plutôt
// que window.innerWidth/Height, et on observe ses changements. Couvre les cas
// où la taille initiale est mal captée (onglet chargé en arrière-plan, layout
// pas encore stabilisé, fenêtre redimensionnée hors focus) → le rendu remplit
// toujours toute la page.
function resizeRenderer() {
  const w = app.clientWidth  || window.innerWidth;
  const h = app.clientHeight || window.innerHeight;
  if (!w || !h) return;
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  renderer.setSize(w, h);
}
window.addEventListener('resize', resizeRenderer);
if (typeof ResizeObserver !== 'undefined') {
  new ResizeObserver(resizeRenderer).observe(app);
}
// Re-mesure après le 1er layout complet (sécurité si la taille initiale était fausse).
requestAnimationFrame(resizeRenderer);
window.addEventListener('load', resizeRenderer);

// ╔══════════════════════════════════════════════════════════════════════════╗
// ║ ZONE: REAR-VIEW MIRROR (cockpit only)                                    ║
// ║ 2e render-pass au sommet de l'écran avec une caméra qui regarde derrière ║
// ║ la voiture. Actif uniquement en mode test ET vue cockpit.                ║
// ╚══════════════════════════════════════════════════════════════════════════╝
const _rearCam = new THREE.PerspectiveCamera(38, 4.0, 1.0, 200);
const MIRROR_W = 320;          // px
const MIRROR_H = 80;           // px
const MIRROR_TOP_MARGIN = 18;  // px depuis le haut

function _updateRearCam() {
  const fwdX = Math.sin(car.heading), fwdZ = Math.cos(car.heading);
  // Caméra positionnée légèrement devant le centre voiture et haute,
  // comme l'œil du conducteur. Regarde vers l'arrière, légèrement vers le bas
  // pour voir la route plutôt que le ciel.
  _rearCam.position.set(
    car.position.x + fwdX * 0.2 * CAR_SCALE,
    car.position.y + 1.4 * CAR_SCALE,
    car.position.z + fwdZ * 0.2 * CAR_SCALE
  );
  _rearCam.lookAt(
    car.position.x - fwdX * 30,
    car.position.y + 0.5 * CAR_SCALE,
    car.position.z - fwdZ * 30
  );
}

// Effectue le 2e render-pass. À appeler APRÈS le render principal.
function renderRearMirror() {
  if (!state.testMode || _camState.mode !== 'cockpit') return;

  _updateRearCam();

  const W = renderer.domElement.width / renderer.getPixelRatio();
  const H = renderer.domElement.height / renderer.getPixelRatio();
  const x = (W - MIRROR_W) / 2;
  // Three.js viewport Y est compté depuis le bas → on convertit "top margin"
  // (depuis le haut) vers la coordonnée bas-relative.
  const y = H - MIRROR_TOP_MARGIN - MIRROR_H;

  _rearCam.aspect = MIRROR_W / MIRROR_H;
  _rearCam.updateProjectionMatrix();

  // Cache temporairement la voiture du joueur pour qu'elle ne masque pas la
  // vue (caméra à l'intérieur). Restauré après le render.
  const wasCarVisible = car.group.visible;
  car.group.visible = false;

  renderer.setViewport(x, y, MIRROR_W, MIRROR_H);
  renderer.setScissor(x, y, MIRROR_W, MIRROR_H);
  renderer.setScissorTest(true);
  renderer.autoClear = false;
  renderer.clear(true, true, false);   // efface couleur + profondeur, pas stencil
  renderer.render(scene, _rearCam);

  // Reset pour les rendus suivants
  renderer.setScissorTest(false);
  renderer.autoClear = true;
  renderer.setViewport(0, 0, W, H);
  car.group.visible = wasCarVisible;
}

// Bandeau HTML pour le cadre + l'étiquette du rétroviseur (visuel seulement,
// le rendu 3D est fait par renderer.setViewport). Affiché/masqué via display.
(function setupRearMirrorOverlay() {
  const div = document.createElement('div');
  div.id = 'rearMirrorFrame';
  div.style.cssText = `
    position: fixed;
    top: ${MIRROR_TOP_MARGIN - 4}px;
    left: 50%;
    transform: translateX(-50%);
    width: ${MIRROR_W + 8}px;
    height: ${MIRROR_H + 8}px;
    pointer-events: none;
    border: 2px solid rgba(255,255,255,0.25);
    border-radius: 10px;
    box-shadow: 0 4px 18px rgba(0,0,0,0.45);
    display: none;
    z-index: 50;
  `;
  document.body.appendChild(div);
})();

function _toggleRearMirrorFrame() {
  const f = $('rearMirrorFrame');
  if (!f) return;
  const shouldShow = state.testMode && _camState.mode === 'cockpit' && car.group.visible;
  f.style.display = shouldShow ? 'block' : 'none';
}

// ────────── LOOP ──────────
let lastFrame = performance.now();
let _appVisible = false; // #app démarre caché (CSS) → révélé hors accueil

let _dtAvg = 1 / 60;
const _phares = { pos: new THREE.Vector3(), dir: new THREE.Vector3(), force: 0 };
function dessinerScene(dt) {
  _particleMat.uniforms.uScale.value = renderer.domElement.height * (RENDU ? 1.32 : 0.95);      // même taille de fumée sur tous les écrans
  if (METEO_FX) _eclair = _paused ? _eclair * 0.9 : METEO_FX.maj(camera, dt, GameAudio.tonnerre);
  if (!RENDU) { renderer.toneMappingExposure = _expo * (1 + 1.2 * _eclair); renderer.render(scene, camera); return; }
  const fx = Math.sin(car.heading), fz = Math.cos(car.heading);
  _phares.force = state.testMode ? _todHeadlights : 0;
  _phares.pos.set(car.position.x + fx * 1.6, car.position.y + 0.7, car.position.z + fz * 1.6); _phares.dir.set(fx, -0.06, fz).normalize();
  RENDU.dessiner(camera, { dt, eclair: _eclair, grains: METEO_FX, flou: state.testMode && !_paused, phares: _phares, voitures: state.testMode ? [car.group, ...aiState.cars.map(a => a.group), ...Object.values(multi.remotes).map(q => q.group)] : [] });
}
function tick() {
  const now = performance.now();
  // Durée d'image lissée : l'horloge du navigateur tremble de ±2 ms, ce qui se voit
  // comme des micro-saccades à haute vitesse.
  const rawDt = Math.min(0.05, (now - lastFrame) / 1000);
  _dtAvg += (rawDt - _dtAvg) * (Math.abs(rawDt - _dtAvg) > 0.008 ? 0.6 : 0.12);
  const dt = _dtAvg;
  lastFrame = now;
  _adaptiveResStep(now); // résolution adaptative selon le FPS

  // Anti-flash : on n'affiche la scène 3D que hors de l'accueil (qui la couvre de
  // toute façon). Évite que le canvas WebGL transparaisse aux 1res frames (Tauri).
  const _wantApp = $('startScreen').style.display === 'none';
  if (_wantApp !== _appVisible) { app.style.visibility = _wantApp ? 'visible' : 'hidden'; _appVisible = _wantApp; }

  document.body.classList.toggle('testing', state.testMode);
  // Étoiles + lune suivent la caméra (toutes phases, y compris pause/édition)
  updateSkyDynamic();
  updateSunShadow();
  updateBackdrop();
  updateScenery();
  animatePads(now / 1000);
  syncBuildCamera(dt);

  // While paused, don't touch the car, AI, camera or editor logic — the
  // scene must remain exactly as it was at the moment of pausing.
  if (_paused) {
    dessinerScene(dt);
    renderRearMirror();
    _toggleRearMirrorFrame();
    requestAnimationFrame(tick);
    return;
  }

  // Mode spectateur — caméra follow ou libre
  if (multi.isSpectator && multi.active) {
    updateRemotes(dt);
    updateLampLights();
    updateOpponentLights();
    if (multi.spectatorTarget) {
      controls.enabled = false;            // suivi : le bras de caméra pilote la vue
      updateSpectatorCamera(dt);
    } else {
      controls.enabled = true;             // carte libre : caméra comme dans l'éditeur
      setSpectatorControls(true);
      controls.update();
    }
    updateFinishCountdown();
    _scoreboardTimer += dt;
    if (_scoreboardTimer > 0.2) { renderScoreboard(); _scoreboardTimer = 0; }
    dessinerScene(dt);
    requestAnimationFrame(tick);
    return;
  }

  if (state.testMode) {
    updateCar(dt);
    GameAudio.updateEngine(dt);
    updateChaseCamera(dt);
    updateHeadlights();
    updateLampLights();
    updateOpponentLights();
    updateAdversaires(dt);
    updateGhost();
    if (multi.active) {
      updateRemotes(dt);
      sendStateThrottled(dt);
      updateFinishCountdown();
    }
    chocsVoitures(dt);
    updateParticles(dt);
    updateProps(dt);
    updateWaterWaves(now * 0.001);
    // Throttle scoreboard rebuilds
    _scoreboardTimer += dt;
    if (_scoreboardTimer > 0.2 && (aiState.activeCount > 0 || multi.active)) {
      renderScoreboard();
      _scoreboardTimer = 0;
    }
  } else {
    controls.update();

    // Brush / cursor indicator
    if (hasHit && state.tool !== 'blocks') {
      brushRing.visible = brushDisc.visible = true;
      brushRing.position.copy(hit); brushRing.position.y += 0.05;
      brushDisc.position.copy(brushRing.position);
      const radius = state.tool === 'road' ? 0.8 : state.brushSize;
      brushRing.scale.setScalar(radius);
      brushDisc.scale.setScalar(radius);
    } else {
      brushRing.visible = brushDisc.visible = false;
    }

    // Continuous editing while held (sculpt/paint only)
    if (state.mouseDown && hasHit) {
      if (state.tool === 'sculpt') {
        const dir = state.mouseDown === 1 ? 1 : -1;
        sculpt(hit, state.brushSize, state.brushStrength * 60 * dt, dir);
      } else if (state.tool === 'paint' && state.mouseDown === 1) {
        paintSurface(hit, state.brushSize, state.paintSurfaceIdx, Math.min(1, state.brushStrength * 4 * dt));
      } else if (state.tool === 'object') {
        // Dépôt/effacement continu, espacé par la distance parcourue. Pour les
        // objets une-par-une, l'espacement suit leur empreinte au sol → ils
        // s'alignent sans se chevaucher (file de barrières / cônes).
        const lp = state.lastObjPlace;
        const def = OBJECT_DEFS[state.objectType];
        let minStep;
        if (state.mouseDown === 2) {
          minStep = Math.max(0.8, state.brushSize * 0.4);
        } else if (def && def.single) {
          const avg = (def.scaleRange[0] + def.scaleRange[1]) / 2;
          minStep = Math.max(1.5, def.collisionRadius * 2.6 * avg);
        } else {
          minStep = Math.max(1.2, state.brushSize * 0.5);
        }
        if (!lp || Math.hypot(hit.x - lp.x, hit.z - lp.z) >= minStep) {
          if (state.mouseDown === 1) spawnObjects(hit);
          else removeNearbyObjects(hit, state.brushSize);
          state.lastObjPlace = { x: hit.x, z: hit.z };
        }
      }
      castOnTerrain();
    }
  }

  if (!_gpActive) dessinerScene(dt);       // le garage couvre tout l'écran
  renderRearMirror();
  _toggleRearMirrorFrame();
  requestAnimationFrame(tick);
}

// ── Panneau Tweaks : style visuel du circuit (host protocol) ──
// ── Style visuel du circuit : direction visuelle dans Options ⚙️, vibreurs dans Construction ✏️ ──
let syncCircuitStylePills = function () {};
(function initCircuitTweaks() {
  const seg  = document.querySelectorAll('#qualityCircuitStyle .pill');
  const kerb = document.querySelectorAll('#roadKerbs .pill');
  const hint = document.getElementById('csHint');
  function refresh() {
    seg.forEach(b => b.classList.toggle('active', b.dataset.cs === circuitStyleKey));
    kerb.forEach(b => b.classList.toggle('active', (b.dataset.kerb === '1') === !!showKerbs));
    if (hint) hint.textContent = circuitStyle().tag || '';
  }
  syncCircuitStylePills = refresh;
  seg.forEach(b => b.addEventListener('click', () => { applyCircuitStyle(b.dataset.cs); refresh(); }));
  kerb.forEach(b => b.addEventListener('click', () => {
    showKerbs = (b.dataset.kerb === '1');
    try { localStorage.setItem('terrain-editor:showKerbs', showKerbs ? '1' : '0'); } catch (_) {}
    if (typeof rebuildRoad === 'function') rebuildRoad();
    refresh();
  }));
  refresh();
})();

// Style du jeu (Affiche / Réaliste) : le choix ne s'applique qu'en relançant, sur demande, pour ne pas couper une course.
(() => {
  const actuel = VEUT_REALISTE ? 'realiste' : 'affiche', pills = document.querySelectorAll('#styleJeu .pill'), ok = $('styleJeuOk');
  let voulu = actuel;
  const refresh = () => { pills.forEach(b => b.classList.toggle('active', b.dataset.rendu === voulu)); ok.hidden = voulu === actuel; };
  pills.forEach(b => b.addEventListener('click', () => { voulu = b.dataset.rendu; refresh(); }));
  ok.addEventListener('click', () => {
    try { localStorage.setItem('terrain-editor:rendu', voulu); } catch (_) {}
    const u = new URL(location.href); u.searchParams.delete('rendu'); location.replace(u);
    if (u.href === location.href) location.reload();
  });
  refresh();
})();

// Initial context: app starts on the home screen, so hide the shortcuts UI
setShortcutsContext('home');

tick();

// Tout est initialisé et la 1re frame est rendue → on retire l'écran de
// chargement (splash) en fondu, révélant l'accueil prêt.
requestAnimationFrame(() => {
  const _sp = document.getElementById('splash');
  if (_sp) { _sp.classList.add('hidden'); setTimeout(() => _sp.remove(), 500); }
});

// Auto-join si ?room=CODE dans l'URL
(function checkMultiUrl() {
  const q = new URLSearchParams(location.search), raw = q.get('salon');
  if (raw == null) return;
  q.delete('salon');   // un rechargement ne doit pas re-proposer un salon fermé
  history.replaceState(null, '', location.pathname + (q.toString() ? '?' + q : ''));
  const code = cleanCode(raw);
  openMultiModal('join', code, MULTI_CODE_RE.test(code) ? '' : "Ce lien d'invitation est incomplet : demande le code à ton pote.");
})();

// Circuit reçu par un lien (#circuit=…), à l'ouverture ou collé dans un onglet déjà ouvert.
recevoirCircuit();
window.addEventListener('hashchange', () => { if (location.hash.startsWith('#circuit=')) location.reload(); });
