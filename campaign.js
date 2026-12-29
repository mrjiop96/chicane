// Circuits officiels : des listes de blocs (voir pieces.js) + un décor reproductible
// (graine fixe). authorMs = temps Auteur, mesuré en roulant vraiment le circuit
// avec la physique du jeu (docs/outils/temps-auteur.mjs), par temps sec. meteo : celle du circuit (style Réaliste).
export const CAMPAIGN = [
  // Facile
  { id: 'premier',   name: 'Premier virage',   theme: 'classique', tod: 'jour',       laps: 3, authorMs: 16517, seed: 11, pieces: 'S T d G G S d L G g d GG S S' },
  { id: 'le-tour-du-village', name: 'Le tour du village', theme: 'classique', tod: 'jour', laps: 3, authorMs: 20800, seed: 1007, pieces: 'S S S d G DD G g g L T GG d g S' },
  { id: 'clairiere', name: 'La clairière',     theme: 'foret',     tod: 'jour',       laps: 3, authorMs: 21450, seed: 27, pieces: 'S L O G GG D g d G d G G DD S' },
  { id: 'la-grande-plage', name: 'La grande plage', theme: 'cote', tod: 'jour', laps: 3, authorMs: 20667, seed: 1021, pieces: 'S S DD d S T L d g L T DD d d g d L L S' },
  { id: 'plage',     name: 'Bord de mer',      theme: 'cote',      tod: 'coucher',    laps: 3, authorMs: 23600, seed: 35, pieces: 'S S GG DD G G D L G S T GG D GG S J S' },
  { id: 'l-oasis', name: "L'oasis", theme: 'desert', tod: 'aube', laps: 3, authorMs: 24100, seed: 1035, pieces: 'S S DD G g DD S D d g g DD L T DD L S' },
  { id: 'la-butte', name: 'La butte', theme: 'classique', tod: 'jour', laps: 3, authorMs: 23717, seed: 1042, pieces: 'S S g DD D S L J S J L d d S D g D g g S' },
  { id: 'desert',    name: 'Dunes et sauts',   theme: 'desert',    tod: 'jour', meteo: 'sable',       laps: 2, authorMs: 25233, seed: 52, pieces: 'S L J S G O S J L G d G d G S D g L S' },
  { id: 'le-ruisseau', name: 'Le ruisseau', theme: 'foret', tod: 'jour', meteo: 'pluie', laps: 2, authorMs: 26250, seed: 1056, pieces: 'S S L g D S g D d S d L GG T DD D S d G T S S' },
  { id: 'ponts',     name: 'Les hauts ponts',  theme: 'classique', tod: 'aube', meteo: 'brouillard',       laps: 3, authorMs: 27283, seed: 48, pieces: 'S S D D M G D S G B G S L G GG D G T DD D S' },
  // Moyen
  { id: 'la-vallee', name: 'La vallée', theme: 'alpin', tod: 'jour', laps: 2, authorMs: 26283, seed: 1100, pieces: 'S S DD d S D GG g O S D S O DD d d O G O S' },
  { id: 'epingles',  name: 'Les épingles',     theme: 'foret',     tod: 'coucher', meteo: 'pluie',    laps: 2, authorMs: 31267, seed: 63, pieces: 'S S G d U S V d g U D S G D U g V G T S' },
  { id: 'les-racines', name: 'Les racines', theme: 'foret', tod: 'aube', laps: 2, authorMs: 27867, seed: 1114, pieces: 'S S D G S DD GG D D G DD S d g g d D S S d g g d S' },
  { id: 'le-viaduc-du-golfe', name: 'Le viaduc du golfe', theme: 'cote', tod: 'crepuscule', laps: 2, authorMs: 30817, seed: 1121, pieces: 'S S G S G M d L g B DD S DD M M S B B D S D L GG S' },
  { id: 'vitesse',   name: 'Pied au plancher', theme: 'desert',    tod: 'crepuscule', laps: 2, authorMs: 33917, seed: 96, pieces: 'S L L g g g d L L T GG T J L g GG GG DD d T d DD S' },
  { id: 'le-vent-chaud', name: 'Le vent chaud', theme: 'desert', tod: 'jour', meteo: 'sable', laps: 2, authorMs: 31617, seed: 1135, pieces: 'S S G S D G O GG g g d GG M DD S B d d T J L DD d S' },
  { id: 'le-saut-du-chamois', name: 'Le saut du chamois', theme: 'alpin', tod: 'coucher', laps: 2, authorMs: 30350, seed: 1142, pieces: 'S S T J L GG S L J L g S g GG S S d d DD G GG g S' },
  { id: 'foret',     name: 'Forêt de nuit',    theme: 'foret',     tod: 'nuit', meteo: 'orage',       laps: 2, authorMs: 32700, seed: 81, pieces: 'S S g D g D d D GG G O V g T J S D S d d G G S' },
  { id: 'la-fete-au-village', name: 'La fête au village', theme: 'classique', tod: 'nuit', laps: 2, authorMs: 31267, seed: 1156, pieces: 'S S S G S G D G g D D G S G d GG d G DD G L S G O S' },
  { id: 'altitude',  name: 'Haute altitude',   theme: 'alpin',     tod: 'jour', meteo: 'neige',       laps: 2, authorMs: 34017, seed: 74, pieces: 'S S M D D G M B D D GG G S B G T S G DD U D G S S S' },
  // Difficile
  { id: 'le-canyon', name: 'Le canyon', theme: 'desert', tod: 'coucher', laps: 2, authorMs: 35400, seed: 1200, pieces: 'S S V S U d G S V g d G S V S d g g d GG D D d GG S' },
  { id: 'les-mille-virages', name: 'Les mille virages', theme: 'foret', tod: 'aube', meteo: 'brouillard', laps: 2, authorMs: 36650, seed: 1207, pieces: 'S S g DD d d S GG D S G D d S d g d d g g D S D D G S G S G S' },
  { id: 'la-lune-rousse', name: 'La lune rousse', theme: 'desert', tod: 'nuit', laps: 2, authorMs: 34267, seed: 1214, pieces: 'S S GG O G T L DD O GG S G M L S B M GG GG S B U d G S S' },
  { id: 'le-grand-huit', name: 'Le grand huit', theme: 'classique', tod: 'crepuscule', laps: 2, authorMs: 34283, seed: 1221, pieces: 'S S M G S B S G GG d d M DD DD B g g M GG GG S B DD G S g g S' },
  { id: 'le-dragon', name: 'Le dragon', theme: 'cote', tod: 'coucher', meteo: 'pluie', laps: 2, authorMs: 39633, seed: 1228, pieces: 'S S D S D S g d d g G S G L g d d g G S d G DD G GG D S G O S' },
  { id: 'la-voltige', name: 'La voltige', theme: 'alpin', tod: 'jour', laps: 2, authorMs: 38883, seed: 1235, pieces: 'S S L J L DD T J L S D L J S J L D D S L J L G S G S D GG g S' },
  { id: 'l-oeil-du-cyclone', name: "L'œil du cyclone", theme: 'cote', tod: 'nuit', meteo: 'orage', laps: 2, authorMs: 37983, seed: 1242, pieces: 'S S O S J S G S O S T J L G S G M D M S B B DD DD S S T DD d M S S B S' },
  { id: 'le-blizzard', name: 'Le blizzard', theme: 'alpin', tod: 'jour', meteo: 'neige', laps: 2, authorMs: 45267, seed: 1249, pieces: 'S S S V S U S D S D T DD g U V g V g U S V GG D L V g S' },
  { id: 'la-couronne', name: 'La couronne', theme: 'alpin', tod: 'crepuscule', laps: 2, authorMs: 41217, seed: 1256, pieces: 'S S T S M G M S B B G S S O M DD DD S B T L M DD B d g g d O D S D G S M S B S' },
  { id: 'final',     name: 'Le grand final',   theme: 'alpin',     tod: 'coucher',    laps: 2, authorMs: 38817, seed: 105, pieces: 'S S D L J L DD T O G V L M V G S L D G G GG D B GG d S' },
];
export const CAMPAIGN_SIZE = 300;
export const OPEN_AT_START = 3;    // circuits ouverts d'entrée ; ensuite, 1 médaille = 1 circuit de plus
// Niveaux : 10 circuits chacun, dans l'ordre de la liste (fabriqués par docs/outils/circuits.mjs).
export const NIVEAUX = ['Facile', 'Moyen', 'Difficile'];
