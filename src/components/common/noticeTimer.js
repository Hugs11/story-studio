export const NOTICE_DEFAULT_MS = 6000;

export function createNoticeTimer({
  durationMs,
  onExpire,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  now = () => performance.now(),
}) {
  const pauses = new Set();
  let remaining = durationMs;
  let handle = null;
  let startedAt = 0;
  let running = false;
  let disposed = false;

  function cancel() {
    if (handle === null) return;
    clearTimer(handle);
    handle = null;
  }

  function schedule() {
    if (handle !== null || !running || pauses.size) return;
    startedAt = now();
    handle = setTimer(() => {
      handle = null;
      running = false;
      onExpire();
    }, remaining);
  }

  return {
    start() {
      if (disposed || running) return;
      running = true;
      schedule();
    },
    pause(reason) {
      pauses.add(reason);
      if (handle === null) return;
      remaining = Math.max(0, remaining - (now() - startedAt));
      cancel();
    },
    resume(reason) {
      pauses.delete(reason);
      schedule();
    },
    restart() {
      if (disposed) return;
      cancel();
      remaining = durationMs;
      running = true;
      schedule();
    },
    dispose() {
      disposed = true;
      running = false;
      cancel();
    },
  };
}
