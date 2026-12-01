type Config = {
  onUpdate: (worker: ServiceWorker) => void;
};

export function register({ onUpdate }: Config) {
  if (!('serviceWorker' in navigator)) return;

  const container = navigator.serviceWorker;
  const listeners = new AbortController();
  const { signal } = listeners;
  let registration: ServiceWorkerRegistration | undefined;
  let controller = container.controller;
  let checking = false;
  let reloading = false;

  function checkController() {
    const next = container.controller;
    // The first install claims this page too. Only a replacement needs a reload.
    if (next && controller && next !== controller && !reloading) {
      reloading = true;
      window.location.reload();
    }
    controller = next;
  }

  function checkWaiting() {
    // Installation may already be in progress (or finished) when we attach.
    registration?.installing?.addEventListener('statechange', checkWaiting, { signal });
    if (registration?.waiting && container.controller) onUpdate(registration.waiting);
  }

  async function checkForUpdate() {
    checkController();
    checkWaiting();
    if (checking || reloading) return;
    checking = true;
    try {
      if (!registration) {
        registration = await container.register('/sw.js', { scope: '/', updateViaCache: 'none' });
        if (signal.aborted) return;
        registration.addEventListener('updatefound', checkWaiting, { signal });
        checkWaiting();
      }
      if (registration.active && !registration.installing) await registration.update();
    } catch (error) {
      // A deployment or a lost connection can interrupt registration or an update.
      console.debug('PWA update check will retry when the app resumes or reconnects.', error);
    } finally {
      checking = false;
    }
  }

  container.addEventListener('controllerchange', checkController, { signal });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void checkForUpdate();
  }, { signal });
  window.addEventListener('pageshow', checkForUpdate, { signal });
  window.addEventListener('online', checkForUpdate, { signal });
  const interval = window.setInterval(checkForUpdate, 30 * 60 * 1000);
  void checkForUpdate();

  return () => {
    listeners.abort();
    window.clearInterval(interval);
  };
}

export function unregister() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.ready
      .then((registration) => {
        registration.unregister();
      })
      .catch((error) => {
        console.error(error.message);
      });
  }
}
