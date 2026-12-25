import { useLayoutEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { appCacheDir, join } from '@tauri-apps/api/path';
import { remove } from '@tauri-apps/plugin-fs';
import { createNativeAudioPlayer } from '../audio/nativeAudioPlayer.js';
import { playbackArbiter } from '../audio/playbackArbiter.js';
import { translateAi as t } from '../i18n/aiPresentation.js';
import { AUDIO_PREVIEWS_DIR } from '../utils/tempDirs.js';
import { logger } from '../utils/logger.js';

function excerpt(text) {
  const chars = Array.from(text);
  if (chars.length <= 300) return text;
  const start = chars.slice(0, 300).join('');
  const end = [...start.matchAll(/[.!?…]+[»”"’)]*(?=\s|$)/gu)].at(-1);
  return end ? start.slice(0, end.index + end[0].length) : start.replace(/\s+\S*$/u, '') || start;
}

async function dispose({ player, path }) {
  try {
    await player?.destroy();
  } finally {
    await remove(path).catch((cause) => logger.warn('piper:preview-cleanup', cause));
  }
}

export function usePiperPreview({ voice, speed = 1, text = '', language, installed, onInstalled }) {
  const current = useRef(null);
  const [phase, setPhase] = useState('idle');
  const [error, setError] = useState(null);

  function stop() {
    const run = current.current;
    current.current = null;
    if (run?.path) void dispose(run);
    setPhase('idle');
    setError(null);
  }

  useLayoutEffect(() => stop, [voice, speed, text, language]);

  async function toggle() {
    if (current.current) {
      if (current.current.player) stop();
      return;
    }
    if (!voice) return;
    const run = {};
    current.current = run;
    setError(null);
    setPhase(installed ? 'generating' : 'downloading');
    function finish(cause) {
      if (current.current !== run) return;
      stop();
      if (cause) setError(cause);
    }
    try {
      await playbackArbiter.stopAll();
      if (current.current !== run) return;
      if (!installed) {
        await invoke('piper_ensure_voice', { voice });
        onInstalled?.(voice);
        if (current.current !== run) return;
        setPhase('generating');
      }
      const workspaceDir = await join(await appCacheDir(), AUDIO_PREVIEWS_DIR);
      if (current.current !== run) return;
      const sample = excerpt(text.trim()) ||
        t('ai:voice.preview.example', { lng: language.split('_')[0] });
      // Piper crée voix-generees sous cette racine. Le WAV intermédiaire système
      // utilise aussi filenameHint : isoler même deux synthèses à la même ms.
      run.path = await invoke('piper_generate_audio', {
        settings: { piperVoice: voice, piperSpeed: speed },
        request: { voice, speed, text: sample, workspaceDir, filenameHint: crypto.randomUUID() },
      });
      if (current.current !== run) {
        await dispose(run);
        return;
      }
      const player = createNativeAudioPlayer(run.path);
      run.player = player;
      player.onended = () => finish();
      // Une panne en cours de lecture émet pause puis error dans le même tour.
      player.onpause = () => queueMicrotask(() => finish());
      player.onerror = (event) => finish(event.error);
      setPhase('playing');
      await player.play();
      if (player.paused) finish();
    } catch (cause) {
      finish(cause);
    }
  }

  return {
    toggle, stop, error,
    preparing: phase === 'downloading' || phase === 'generating',
    status: phase === 'downloading' ? { key: 'ai:voice.piper.preparing' }
      : phase === 'generating' ? { key: 'ai:voice.preparation.action' } : null,
    label: phase === 'playing' ? t('ai:queue.audio.stop') : t('ai:voice.preview.listen'),
  };
}
