// Theme before first paint: auto (system) unless he picked light or dark.
// A file, not an inline script, so the Content-Security-Policy can say script-src 'self'.
(function () {
  var t = null;
  try { t = localStorage.getItem('ddms-theme'); } catch (e) {}
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
})();
