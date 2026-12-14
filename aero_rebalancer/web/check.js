// Plain old JavaScript on purpose: if app.js cannot run on an outdated WebView, this still explains why.
(function () {
  window.setTimeout(function () {
    if (window.__aeroStarted) return;
    var app = document.getElementById('app');
    if (!app) return;
    app.textContent =
      'Die App konnte nicht starten. Bitte im Play Store „Android System WebView“ (oder Chrome) aktualisieren und die App neu öffnen.';
  }, 8000);
})();
