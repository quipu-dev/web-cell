/**
 * Register the app-shell service worker. Registration is best-effort: when
 * the browser refuses it, the site keeps working from the network.
 */
function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker
    .register("/sw.js", { scope: "/", updateViaCache: "none" })
    .catch((error) => {
      console.warn("Service worker registration failed", error);
    });
}

if (document.readyState === "complete") registerServiceWorker();
else window.addEventListener("load", registerServiceWorker, { once: true });
