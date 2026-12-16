// Acquérir le jeton avant le travail garantit qu'un abandon précoce est conservé.
export async function invokeAudioSource(invoke, command, args, { signal } = {}) {
  signal?.throwIfAborted();
  let requestId;
  const cancel = () => { void invoke('audio_source_cancel', { requestId }).catch(() => {}); };
  const pending = invoke('audio_source_request').then((id) => {
    requestId = id;
    const work = invoke(command, { ...args, requestId });
    if (signal?.aborted) cancel();
    return work;
  });
  return new Promise((resolve, reject) => {
    const abort = () => {
      if (requestId) cancel();
      reject(new DOMException('Audio source request aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', abort, { once: true });
    pending.then(
      (result) => { signal?.removeEventListener('abort', abort); resolve(result); },
      (error) => { signal?.removeEventListener('abort', abort); reject(error); },
    );
    if (signal?.aborted) abort();
  });
}
