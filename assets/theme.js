/* Dynasite — the colour theme, set before first paint (loaded in <head>, not deferred).
   Light by default; dark only when the reader chose it (the toggle saves it) or the address
   says ?theme=dark. The OS setting is never consulted. A file, not an inline script, so the
   pages' Content-Security-Policy can refuse every inline script. */
(function () {
  try {
    var q = (location.search.match(/[?&]theme=(dark|light)/) || [])[1];
    if (q) localStorage.setItem("dyna-theme", q);
    var saved = q || localStorage.getItem("dyna-theme");
    document.documentElement.setAttribute("data-theme", saved === "dark" ? "dark" : "light");
  } catch (e) { document.documentElement.setAttribute("data-theme", "light"); }
})();
