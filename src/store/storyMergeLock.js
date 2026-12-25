// Une seule fusion ou coupe groupée à la fois. La coupe affiche sa propre progression (notice: false).
// Le verrou est partagé par l'arbre et le graphe (deux surfaces peuvent être
// montées ensemble). Le verrou vit hors React : la surface qui a lancé la fusion peut être démontée
// pendant le rendu, la fusion continue.
//
// La notice « Fusion en cours… » n'est affichée que par une surface à la fois : la première montée.
let running = false;
let showNotice = true;
const hosts = [];
const listeners = new Set();
let snapshot = '0:';

function publish() {
  snapshot = `${running ? 1 : 0}:${showNotice ? hosts[0] ?? '' : ''}`;
  for (const listener of [...listeners]) listener();
}

export function isStoryMergeRunning() {
  return running;
}

/** Prend le verrou ; `null` si une fusion est déjà en cours. La prise rendue se relâche une fois. */
export function acquireStoryMergeLock({ notice = true } = {}) {
  if (running) return null;
  showNotice = notice;
  running = true;
  publish();
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      running = false;
      showNotice = true;
      publish();
    },
  };
}

export function subscribeStoryMerge(listener) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getStoryMergeSnapshot() {
  return snapshot;
}

/** Inscrit une surface candidate à l'affichage de la notice ; rend la désinscription. */
export function registerStoryMergeNoticeHost(id) {
  hosts.push(id);
  publish();
  return () => {
    const index = hosts.indexOf(id);
    if (index >= 0) hosts.splice(index, 1);
    publish();
  };
}

export function readStoryMergeNotice(snap = snapshot) {
  const [flag, host] = snap.split(/:(.*)/s);
  return { running: flag === '1', host };
}
