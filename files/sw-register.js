// Registers the service worker and subscribes to Web Push.
// Loaded as a plain <script> tag in index.html.

(async function initPush() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return;

  // Register the service worker
  let reg;
  try {
    reg = await navigator.serviceWorker.register('/sw.js');
  } catch (err) {
    console.warn('[SW] Registration failed:', err);
    return;
  }

  // Ask for notification permission (only prompts if not yet decided)
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') return;

  // Fetch the VAPID public key from the server
  let vapidPublicKey;
  try {
    const res = await fetch('/api/vapid-public-key');
    const data = await res.json();
    vapidPublicKey = data.publicKey;
  } catch (err) {
    console.warn('[SW] Could not fetch VAPID key:', err);
    return;
  }

  // Subscribe to push (no-op if already subscribed with the same key)
  let sub;
  try {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly:      true,
      applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
    });
  } catch (err) {
    console.warn('[SW] Push subscribe failed:', err);
    return;
  }

  // Send subscription to server
  try {
    await fetch('/api/push-subscribe', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify(sub),
    });
  } catch (err) {
    console.warn('[SW] Could not save subscription:', err);
  }
})();

// Converts the URL-safe base64 VAPID key to a Uint8Array expected by the browser
function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - base64String.length % 4) % 4);
  const base64  = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw     = atob(base64);
  return Uint8Array.from([...raw].map(c => c.charCodeAt(0)));
}
