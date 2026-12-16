// Branche le geste « Créer un extrait » (`workshopExtract.js`) sur le projet : contexte de sortie
// média, recettes, médiathèque. L'analyse de la source part à l'ouverture, une fois par fichier.
import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { translateMedia } from '../../i18n/mediaPresentation.js';
import { useProjectContext } from '../../store/ProjectContext';
import { inspectAudioRecipeSource } from '../../store/audioRecipes.js';
import { withProjectMediaOutput } from '../../store/projectMediaOutput.js';
import { createExtractor } from './workshopExtract.js';

const IDLE = { sourceStatus: 'idle', sourceError: null, busy: false, pendingName: null, createdCount: 0 };

export function useWorkshopExtract({ path, sourceTags, onAddMediaTag, projectEpoch, inspectSource = inspectAudioRecipeSource }) {
  const { workspaceDir, mediaStorage, savePath, onMediaCreated, addAudioRecipe } = useProjectContext();
  const envRef = useRef(null);
  envRef.current = {
    workspaceDir,
    mediaStorage,
    savePath,
    sourceTags,
    projectEpoch,
    inspectSource,
    onMediaCreated,
    onAddMediaTag,
    addAudioRecipe,
    // Textes écrits dans le projet : langue active au moment de la création.
    tagLabel: () => translateMedia('media:explorer.split.tag'),
    fallbackName: () => translateMedia('workshop:extract.fallbackName'),
  };
  const [state, setState] = useState(IDLE);
  const [listenSource, setListenSource] = useState(null);
  // Source exacte indisponible (analyse ou demande au moteur échouée) : le lecteur n'attend plus la lecture arrière.
  const [listenFailed, setListenFailed] = useState(false);
  const extractorRef = useRef(null);

  useEffect(() => {
    // Zone source vide (atelier ouvert depuis un champ) : rien à analyser ni à extraire.
    if (!path) {
      extractorRef.current = null;
      setState(IDLE);
      setListenSource(null);
      setListenFailed(false);
      return undefined;
    }
    const extractor = createExtractor({
      sourcePath: path,
      invoke,
      // L'inspection de l'ouverture est partagée avec le dépôt sur le montage (`workshopInspect.js`).
      inspectSource: (id, sourcePath, stream) => envRef.current.inspectSource(id, sourcePath, stream),
      runWithOutput: withProjectMediaOutput,
      getEnv: () => envRef.current,
      newRequestId: () => crypto.randomUUID(),
      onChange: setState,
    });
    extractorRef.current = extractor;
    setState(IDLE);
    setListenSource(null);
    setListenFailed(false);
    // La source analysée sert aussi à l'écoute exacte (copie de travail) : le lecteur y passe à la volée.
    void extractor.prepare().then(() => extractor.listenSource()).catch(() => null).then((listen) => {
      if (extractorRef.current !== extractor) return;
      if (listen) setListenSource(listen); else setListenFailed(true);
    });
    return () => {
      extractorRef.current = null;
      void extractor.finish();
    };
  }, [path]);

  const create = useCallback((args) => (
    extractorRef.current ? extractorRef.current.create(args) : Promise.resolve({ ok: false, busy: true })
  ), []);
  const requestClose = useCallback(() => (
    extractorRef.current ? extractorRef.current.requestClose() : Promise.resolve({ closed: true, created: [] })
  ), []);
  const finish = useCallback(() => (
    extractorRef.current ? extractorRef.current.finish() : Promise.resolve([])
  ), []);
  return { ...state, listenSource, listenFailed, create, requestClose, finish };
}
