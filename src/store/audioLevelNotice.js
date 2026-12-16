// Verdict de niveau d'un son posé dans un emplacement, avant toute génération.
// Le verdict brut vient de la mesure (`measureAudioLevel`) ; l'affichage le
// filtre selon l'option « Harmoniser le volume » du pack, sans remesurer.
import { rustMessageEnvelope } from '../i18n/userMessage.js';

export const NOTICE_MONO_FOLDED = 'AUDIO_MONO_FOLDED';
export const NOTICE_MONO_VANISHES = 'AUDIO_MONO_VANISHES';
export const NOTICE_MONO_DROPOUTS = 'AUDIO_MONO_DROPOUTS';
export const NOTICE_MONO_CANCELLATION = 'AUDIO_MONO_CANCELLATION';

export const isMonoNotice = code => [NOTICE_MONO_FOLDED, NOTICE_MONO_VANISHES, NOTICE_MONO_DROPOUTS, NOTICE_MONO_CANCELLATION].includes(code);
export const isMonoErrorNotice = code => [NOTICE_MONO_VANISHES, NOTICE_MONO_DROPOUTS].includes(code);

export function pickAudioVerdict(report) {
  const mono = report?.monoNotice;
  if ([NOTICE_MONO_FOLDED, NOTICE_MONO_VANISHES, NOTICE_MONO_DROPOUTS].includes(mono)) return mono;
  if (report?.silent === true) return NOTICE_SILENT;
  if ([NOTICE_NEAR_MUTE_BOOST, NOTICE_UNMEASURED].includes(report?.notice)) return report.notice;
  if (mono === NOTICE_MONO_CANCELLATION) return mono;
  return report?.notice ?? null;
}

export const NOTICE_STRONG_LIMITING = 'AUDIO_STRONG_LIMITING';
export const NOTICE_NEAR_MUTE_BOOST = 'AUDIO_NEAR_MUTE_BOOST';
// Volume non mesurable (mesure EBU illisible) : le son sera gardé tel quel à la génération, sans harmonisation.
export const NOTICE_UNMEASURED = 'AUDIO_LEVEL_UNMEASURED_KEPT';
// Verdict « silencieux » de Rust (volume intégré non établissable), même texte que l’avis AUDIO_SILENT_KEPT du rapport.
export const NOTICE_SILENT = 'silent';

/** Texte prospectif de l'éditeur ; les messages du rapport restent au passé. */
export function audioLevelMessage(mark, label, t) {
  switch (mark.code) {
    case NOTICE_MONO_FOLDED: return t('tree:audio.level.monoFolded', { label });
    case NOTICE_MONO_VANISHES: return t('tree:audio.level.monoVanishes', { label });
    case NOTICE_MONO_DROPOUTS: return t('tree:audio.level.monoDropouts', { label });
    case NOTICE_MONO_CANCELLATION: return t('tree:audio.level.monoCancellation', { label });
  }
  if (mark.code === NOTICE_SILENT) return t('tree:audio.level.silent', { label });
  if (mark.harmonizeOff) return t('tree:audio.level.nearMuteNoHarmonize', { label });
  switch (mark.code) {
    case NOTICE_NEAR_MUTE_BOOST:
      return t('tree:audio.level.nearMuteBoost', { label });
    case NOTICE_STRONG_LIMITING:
      return t('tree:audio.level.strongLimiting', { label });
    case NOTICE_UNMEASURED:
      return t('tree:audio.level.unmeasured', { label });
    default:
      return '';
  }
}

/**
 * Ce que l'emplacement affiche pour un verdict brut, ou null.
 * `harmonizeOff` : « presque muet » reste signalé, avec un texte adapté ;
 * « faible » disparaît (sans harmonisation, rien n'est amplifié ni écrasé).
 */
export function audioLevelMark(notice, harmonize = true) {
  if ([NOTICE_MONO_FOLDED, NOTICE_MONO_VANISHES, NOTICE_MONO_DROPOUTS, NOTICE_MONO_CANCELLATION].includes(notice)) {
    return { code: notice, harmonizeOff: false };
  }
  if (notice === NOTICE_SILENT) return { code: notice, harmonizeOff: !harmonize };
  if (notice === NOTICE_NEAR_MUTE_BOOST) return { code: notice, harmonizeOff: !harmonize };
  if (notice === NOTICE_STRONG_LIMITING && harmonize) return { code: notice, harmonizeOff: false };
  // Sans harmonisation, la génération ne mesure ni n'avertit : rien à montrer.
  if (notice === NOTICE_UNMEASURED && harmonize) return { code: notice, harmonizeOff: false };
  return null;
}

/**
 * Une mesure à la fois : en lancer une nouvelle retire l'ancien verdict et
 * annule la demande précédente. Erreur et résultat périmé (null) : aucun verdict.
 */
export function createAudioLevelWatcher({ measure, onVerdict }) {
  let controller = null;
  let retryTimer = null;
  function stop() {
    clearTimeout(retryTimer);
    retryTimer = null;
    controller?.abort();
    controller = null;
  }
  return {
    start(path) {
      stop();
      const current = new AbortController();
      controller = current;
      onVerdict(null);
      let retries = 0;
      const run = () => Promise.resolve()
        .then(() => measure(path, { signal: current.signal }))
        .then((report) => {
          if (controller !== current || current.signal.aborted) return;
          // Même décision que l’avis de génération (volume intégré non établissable), indépendamment des
          // niveaux LUFS/pic (un pic nul ne suffit pas à conclure au silence).
          onVerdict(pickAudioVerdict(report));
        })
        .catch((error) => {
          if (controller !== current || current.signal.aborted || error?.name === 'AbortError') return;
          if (rustMessageEnvelope(error)?.code !== 'FILES_TASK_ABANDONED' || retries >= 3) return;
          retries += 1;
          retryTimer = setTimeout(run, 1000);
        });
      run();
    },
    stop,
  };
}

/** Libellé commun au rapport Rust et à la pastille ; les noms sont des données. */
export function generationLevelLabel(source, t, fallback) {
  if (source?.role === 'root') return t('rust:GENERATION_AUDIO_ROOT_LABEL');
  if (source?.role === 'night') return t('rust:GENERATION_AUDIO_NIGHT_LABEL');
  if (source && 'entry' in source) {
    const name = String(source.entry ?? '').trim();
    const story = name || (source.kind === 'menu'
      ? t('media:usage.label.untitledMenu') : t('media:usage.label.untitledStory'));
    const step = String(source.step ?? '').trim();
    return step ? t('rust:GENERATION_AUDIO_STEP_LABEL', { story, step }) : story;
  }
  if (source && 'stage' in source) {
    return String(source.stage ?? '').trim() || t('rust:GENERATION_AUDIO_UNNAMED_LABEL');
  }
  return fallback;
}
