export function isInstalledPhoneApp() {
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  return ios && (navigator.standalone || window.matchMedia('(display-mode: standalone)').matches);
}

export async function registerPushWorker() {
  // Keep the existing subscription scope, and wait for this script before
  // offering the test. An older worker can turn a newer link into Home.
  const script = new URL('/push-worker.js?v=3', window.location.origin).href;
  const registration = await navigator.serviceWorker.register(script, { updateViaCache: 'none' });
  if (registration.active?.scriptURL === script && registration.active.state === 'activated') return registration;
  const worker = registration.installing || registration.waiting || registration.active;
  if (!worker || worker.scriptURL !== script) throw new Error('Could not update the notification service. Reopen the app and try again.');
  await new Promise((resolve, reject) => {
    const onStateChange = () => {
      if (worker.state === 'activated') finish(resolve);
      if (worker.state === 'redundant') finish(reject, new Error('Could not update the notification service.'));
    };
    const finish = (complete, value) => {
      clearTimeout(timeout);
      worker.removeEventListener('statechange', onStateChange);
      complete(value);
    };
    const timeout = setTimeout(() => finish(reject, new Error('Notification setup timed out. Reopen the app and try again.')), 15000);
    worker.addEventListener('statechange', onStateChange);
    onStateChange();
  });
  return registration;
}
