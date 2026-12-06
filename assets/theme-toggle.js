/* Dynasite — the light/dark button on pages without app.js (the Join page). app.js has its own. */
(function () {
  var button = document.getElementById("theme-toggle");
  var meta = document.getElementById("theme-color");
  var current = document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
  function apply(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    if (meta) meta.setAttribute("content", theme === "dark" ? "#0c0c0d" : "#ffffff");
  }
  apply(current);
  if (button) button.addEventListener("click", function () {
    current = current === "dark" ? "light" : "dark";
    apply(current);
    try { localStorage.setItem("dyna-theme", current); } catch (e) {}
  });
})();
