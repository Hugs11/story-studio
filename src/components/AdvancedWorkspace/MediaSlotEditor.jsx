import { graphTranslationEngine } from '../../i18n/graphPresentation.js';
import { useTranslation } from 'react-i18next';
// Adaptateur entre les champs média du Libre et les gestes du graphe.
// L'apparence, le choix de fichier, le glisser-déposer, l'édition, la lecture,
// l'enregistrement et la génération restent ceux des composants communs. La
// seule particularité est l'écriture : un Écran avancé se modifie par geste.
//
// **Remplacer est toujours local**, et il n'existe plus de geste global.
// `planStageMediaAssignment` partage une référence déjà liée *sans son chemin*,
// donc reposer un fichier sur cet Écran ne touche jamais les autres Écrans qui
// citent la même référence. Changer le fichier partout se fait sur le disque,
// sous le chemin que la liaison désigne.

import { useState } from 'react';

import { AudioField } from '../editors/AudioField.jsx';
import { ImageField } from '../editors/ImageField.jsx';
import { TextImagePromptModal } from '../TextImageGenerator/TextImagePromptModal.jsx';
import { assignSlotMedia } from './mediaSlotAssign.js';
import { advancedGestures, presence } from '../../store/projectModel/advancedGestures.js';

export function MediaSlotEditor({
  stage, field, usage, disabled, onGesture, onAssignMedia = null, projectEpoch = null,
}) {
  const { t } = useTranslation('graph', { i18n: graphTranslationEngine() });
  const slot = field === 'audio' ? stage.audio : stage.image;
  const assetRef = slot?.assetRef ?? null;
  const entry = assetRef ? usage?.get(assetRef) ?? null : null;
  const file = entry?.path ?? null;
  const [textImageOpen, setTextImageOpen] = useState(false);
  const stageName = stage.name?.presence === 'value' ? stage.name.value : '';

  // Le statut du geste est rendu tel quel : l'atelier audio s'en sert pour savoir si le champ a été affecté.
  const assign = (path) => assignSlotMedia({ path, disabled, onAssignMedia, stageUuid: stage.uuid, field });

  const clear = () => {
    if (disabled) return;
    void onGesture(advancedGestures.setStageMedia(stage.uuid, field, presence.null()));
  };
  const mediaTarget = { kind: 'advancedStage', projectEpoch, stageId: stage.uuid, field, clear };

  return (
    <div className={`advanced-media-field advanced-media-field--${field}`}>
      {field === 'image' ? (
        <ImageField
          mediaTarget={mediaTarget}
          fieldId={`advanced:${stage.uuid}:image`}
          label={null}
          file={file}
          extraActions={[{
            key: 'generate-text',
            label: t("graph:media.title.generate"),
            onClick: () => setTextImageOpen(true),
            title: t("graph:media.title.help"),
          }]}
          onPick={assign}
          onClear={clear}
        />
      ) : (
        <AudioField
          mediaTarget={mediaTarget}
          levelLabel={{ stage: stageName }}
          label={t("graph:media.audio.label")}
          labelRef={{ key: "graph:media.audio.label" }}
          description={t("graph:media.audio.description")}
          file={file}
          required={false}
          ttsTextSuggestion={stageName}
          ttsFilenameHint={`ecran-${stage.uuid}`}
          xttsTarget={{ kind: 'advancedStage', projectEpoch, apply: assign }}
          onPick={assign}
          onClear={clear}
        />
      )}

      {textImageOpen && (
        <TextImagePromptModal
          defaultText={stageName}
          onConfirm={(path) => {
            setTextImageOpen(false);
            void assign(path);
          }}
          onCancel={() => setTextImageOpen(false)}
        />
      )}
    </div>
  );
}
