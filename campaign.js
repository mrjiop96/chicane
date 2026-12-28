// Circuits officiels : des listes de blocs (voir pieces.js) + un décor reproductible
// (graine fixe). authorMs = temps Auteur, mesuré en roulant vraiment le circuit
// avec la physique du jeu (docs/outils/temps-auteur.mjs), par temps sec. meteo : celle du circuit (style Réaliste).
export const CAMPAIGN = [
  { id: 'premier',   name: 'Premier virage',   theme: 'classique', tod: 'jour',       laps: 3, authorMs: 14417, seed: 11, pieces: 'S T d G G S d L G g d GG S S' },
  { id: 'clairiere', name: 'La clairière',     theme: 'foret',     tod: 'jour',       laps: 3, authorMs: 18833, seed: 27, pieces: 'S L O G GG D g d G d G G DD S' },
  { id: 'plage',     name: 'Bord de mer',      theme: 'cote',      tod: 'coucher',    laps: 3, authorMs: 20750, seed: 35, pieces: 'S S GG DD G G D L G S T GG D GG S J S' },
  { id: 'ponts',     name: 'Les hauts ponts',  theme: 'classique', tod: 'aube', meteo: 'brouillard',       laps: 3, authorMs: 23783, seed: 48, pieces: 'S S D D M G D S G B G S L G GG D G T DD D S' },
  { id: 'desert',    name: 'Dunes et sauts',   theme: 'desert',    tod: 'jour', meteo: 'sable',       laps: 2, authorMs: 22583, seed: 52, pieces: 'S L J S G O S J L G d G d G S D g L S' },
  { id: 'epingles',  name: 'Les épingles',     theme: 'foret',     tod: 'coucher', meteo: 'pluie',    laps: 2, authorMs: 26983, seed: 63, pieces: 'S S G d U S V d g U D S G D U g V G T S' },
  { id: 'altitude',  name: 'Haute altitude',   theme: 'alpin',     tod: 'jour', meteo: 'neige',       laps: 2, authorMs: 29550, seed: 74, pieces: 'S S M D D G M B D D GG G S B G T S G DD U D G S S S' },
  { id: 'foret',     name: 'Forêt de nuit',    theme: 'foret',     tod: 'nuit', meteo: 'orage',       laps: 2, authorMs: 28433, seed: 81, pieces: 'S S g D g D d D GG G O V g T J S D S d d G G S' },
  { id: 'vitesse',   name: 'Pied au plancher', theme: 'desert',    tod: 'crepuscule', laps: 2, authorMs: 30033, seed: 96, pieces: 'S L L g g g d L L T GG T J L g GG GG DD d T d DD S' },
  { id: 'final',     name: 'Le grand final',   theme: 'alpin',     tod: 'coucher',    laps: 2, authorMs: 34117, seed: 105, pieces: 'S S D L J L DD T O G V L M V G S L D G G GG D B GG d S' },
];
export const CAMPAIGN_SIZE = 300;
export const OPEN_AT_START = 3;    // circuits ouverts d'entrée ; ensuite, 1 médaille = 1 circuit de plus
