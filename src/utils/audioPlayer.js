export function disposeAudioPlayerRef(audioRef) {
  audioRef.current?.destroy?.();
  audioRef.current = null;
}
