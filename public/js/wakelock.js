// Bildschirm anlassen (Screen Wake Lock API). Wird beim Zurückkehren in die App erneuert,
// weil der Browser die Sperre beim Verstecken automatisch freigibt.
let lock = null;
let wanted = false;

async function acquire() {
  if (!wanted || lock || document.visibilityState !== 'visible' || !('wakeLock' in navigator)) return;
  try {
    lock = await navigator.wakeLock.request('screen');
    lock.addEventListener('release', () => { lock = null; });
  } catch { /* z. B. Akku-Sparmodus – dann eben nicht */ }
}

document.addEventListener('visibilitychange', acquire);

export const wakeLock = {
  supported: 'wakeLock' in navigator,
  enable() { wanted = true; return acquire(); },
  disable() { wanted = false; lock?.release(); lock = null; },
};
