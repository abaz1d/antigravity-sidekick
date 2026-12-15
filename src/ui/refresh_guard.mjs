/**
 * Coalesce concurrent workspace refreshes, enforce a short cooldown for manual spam,
 * and bound total refresh execution time so the UI never hangs or floods the bridge.
 */
export function createRefreshGuard({
  run,
  cooldownMs = 600,
  timeoutMs = 20000,
  now = () => Date.now(),
  onSkipped,
  onError,
} = {}) {
  let inFlight = null;
  let lastCompletedAt = 0;

  return function refresh({ force = false, clearGitLog } = {}) {
    if (inFlight) {
      onSkipped?.('in-flight');
      return inFlight;
    }
    if (!force && cooldownMs > 0 && lastCompletedAt > 0 && now() - lastCompletedAt < cooldownMs) {
      onSkipped?.('cooldown');
      return Promise.resolve(false);
    }

    let timer = null;
    inFlight = (async () => {
      try {
        clearGitLog?.();
        const work = Promise.resolve(run());
        // Prevent late rejection from triggering global unhandledrejection after timeout wins.
        work.catch(() => {});
        if (timeoutMs > 0) {
          await Promise.race([
            work,
            new Promise((_, reject) => {
              timer = setTimeout(
                () => reject(new Error(`Workspace refresh timed out after ${Math.round(timeoutMs / 1000)}s`)),
                timeoutMs,
              );
            }),
          ]);
        } else {
          await work;
        }
        lastCompletedAt = now();
        return true;
      } catch (err) {
        lastCompletedAt = 0;
        onError?.(err);
        return false;
      } finally {
        clearTimeout(timer);
        inFlight = null;
      }
    })();

    return inFlight;
  };
}
