/* Dynasite — dropdown groups in the top menu (Resources: Readings, Selected articles,
   Book chapters). Shared by index.html, whose menu app.js builds, and by apply.html and
   carmnotes.html, whose menus are written into the page. Markup:

     <div class="nav-group">
       <button class="navlink nav-group-btn" type="button" aria-expanded="false" aria-haspopup="true">Resources</button>
       <div class="nav-menu" hidden><a href="…"><b>Readings</b><span>…</span></a>…</div>
     </div>

   The menu bar scrolls sideways on a phone, which would clip a dropdown inside it, so the
   panel is position: fixed and placed under its button each time it opens. */
(function () {
  var open = null, closeTimer = null;
  var canHover = window.matchMedia && window.matchMedia("(hover: hover) and (pointer: fine)").matches;

  function parts(group) { return { btn: group.querySelector(".nav-group-btn"), menu: group.querySelector(".nav-menu") }; }

  function place(group) {
    var p = parts(group), r = p.btn.getBoundingClientRect();
    p.menu.style.top = Math.round(r.bottom + 8) + "px";
    p.menu.style.left = Math.round(Math.max(12, Math.min(r.left - 14, window.innerWidth - p.menu.offsetWidth - 12))) + "px";
  }
  function show(group, byHover) {
    clearTimeout(closeTimer);
    if (open && open !== group) hide(open);
    var p = parts(group);
    p.menu.hidden = false;
    p.btn.setAttribute("aria-expanded", "true");
    group.classList.add("open");
    if (byHover) group.setAttribute("data-hover", ""); else group.removeAttribute("data-hover");
    place(group);
    open = group;
  }
  function hide(group) {
    clearTimeout(closeTimer);
    var p = parts(group);
    p.menu.hidden = true;
    p.btn.setAttribute("aria-expanded", "false");
    group.classList.remove("open");
    group.removeAttribute("data-hover");
    if (open === group) open = null;
  }

  document.addEventListener("click", function (ev) {
    var btn = ev.target.closest && ev.target.closest(".nav-group-btn");
    if (btn) {
      var g = btn.closest(".nav-group");
      // a click on a menu opened by hovering keeps it open; otherwise a click toggles
      if (open === g && !g.hasAttribute("data-hover")) hide(g); else show(g, false);
      return;
    }
    if (!open) return;
    if (ev.target.closest(".nav-menu a") || !ev.target.closest(".nav-menu")) hide(open);
  });

  if (canHover) {
    document.addEventListener("mouseover", function (ev) {
      var g = ev.target.closest && ev.target.closest(".nav-group");
      if (g) { if (open !== g) show(g, true); else clearTimeout(closeTimer); }
    });
    document.addEventListener("mouseout", function (ev) {
      if (!open || !open.hasAttribute("data-hover")) return;
      if (ev.relatedTarget && open.contains(ev.relatedTarget)) return;
      var g = open;
      clearTimeout(closeTimer);
      closeTimer = setTimeout(function () { if (open === g) hide(g); }, 220);
    });
  }

  document.addEventListener("keydown", function (ev) {
    var btn = ev.target.closest && ev.target.closest(".nav-group-btn");
    if (btn && (ev.key === "ArrowDown" || ev.key === "Enter" || ev.key === " ")) {
      ev.preventDefault();
      var g = btn.closest(".nav-group");
      show(g, false);
      var first = g.querySelector(".nav-menu a");
      if (first) first.focus();
      return;
    }
    if (!open) return;
    var links = Array.prototype.slice.call(open.querySelectorAll(".nav-menu a"));
    var i = links.indexOf(document.activeElement);
    if (ev.key === "Escape") { var b = parts(open).btn; hide(open); b.focus(); }
    else if (ev.key === "ArrowDown" && i > -1) { ev.preventDefault(); links[Math.min(i + 1, links.length - 1)].focus(); }
    else if (ev.key === "ArrowUp" && i > -1) { ev.preventDefault(); if (i === 0) parts(open).btn.focus(); else links[i - 1].focus(); }
  });
  document.addEventListener("focusin", function (ev) { if (open && !open.contains(ev.target)) hide(open); });

  // the panel is fixed to the window: close it rather than leave it behind when anything moves
  function closeOpen() { if (open) hide(open); }
  window.addEventListener("hashchange", closeOpen);
  window.addEventListener("resize", closeOpen);
  document.addEventListener("scroll", function (ev) { if (open && !(ev.target.closest && ev.target.closest(".nav-menu"))) hide(open); }, true);
})();
