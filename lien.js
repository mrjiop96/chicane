// Un circuit dans un lien : objet → texte court (compressé, sans caractère spécial) et retour.
// Module pur (ni DOM ni Three.js). Ce qui sort de lireLien vient d'un inconnu : à vérifier avant usage.
const MAX_TEXTE = 6e6;      // taille décompressée au-delà de laquelle on refuse

async function passe(octets, flux, max = Infinity) {
  const r = new Blob([octets]).stream().pipeThrough(flux).getReader(), morceaux = [];
  let n = 0;
  for (;;) {
    const { done, value } = await r.read();
    if (done) break;
    if ((n += value.length) > max) { r.cancel(); throw new Error('trop gros'); }
    morceaux.push(value);
  }
  return new Uint8Array(await new Blob(morceaux).arrayBuffer());
}

export async function ecrireLien(objet) {
  const o = await passe(new TextEncoder().encode(JSON.stringify(objet)), new CompressionStream('deflate-raw'));
  let s = '';
  for (const x of o) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function lireLien(code) {
  const s = atob(code.replace(/-/g, '+').replace(/_/g, '/'));
  const o = await passe(Uint8Array.from(s, c => c.charCodeAt(0)), new DecompressionStream('deflate-raw'), MAX_TEXTE);
  return JSON.parse(new TextDecoder().decode(o));
}
