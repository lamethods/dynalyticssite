/* Dynalytics admin (admin.html, dynasite.org/admin).
   Sign in with ORCID; only the iDs in the members service's MEMBERS_ADMIN_ORCIDS get in. Then:
   review applications, the members on the site, the newsletter list, and the activity log of who
   did what. Talks to the members service (members-service/server.mjs) at data-members-api + /api/admin.
   The SSH tunnel serves this same page with data-members-api="" (its own /api/admin). */
(function () {
  "use strict";

  // a page that frames this one gets nothing: the admin cookie is SameSite=Strict, and the page stays blank
  if (window.top !== window.self) { document.body.textContent = ""; return; }

  var body = document.body;
  var MEMBERS = body.getAttribute("data-members-api");
  if (MEMBERS == null) MEMBERS = "https://pak.dynasite.org/members";
  var TUNNEL = body.hasAttribute("data-tunnel");
  // local work: ?api=http://localhost:4060/members, honoured only on a local address
  var q = new URLSearchParams(location.search);
  if (/^(localhost|127\.0\.0\.1)$/.test(location.hostname) && q.get("api")) MEMBERS = q.get("api");
  var API = MEMBERS + "/api/admin";
  var SIGNIN = MEMBERS + "/api/orcid/start?for=admin";

  var ERRORS = {
    "not-admin": "That ORCID iD is not on the admin list. Ask an admin to add it (MEMBERS_ADMIN_ORCIDS on the server).",
    "no-admins": "No admins are set up yet: MEMBERS_ADMIN_ORCIDS is empty on the server.",
    "not-configured": "ORCID sign-in is not configured on the server.",
    "busy": "Too many sign-in attempts from your network; please try again in a few minutes.",
    "orcid-cancelled": "ORCID sign-in was cancelled.",
    "expired": "The sign-in took too long or was started in another browser. Please try again.",
    "orcid-failed": "ORCID sign-in did not complete. Please try again."
  };
  var flash = q.get("error") ? (ERRORS[q.get("error")] || "Sign-in did not complete. Please try again.") : "";
  if (q.has("error")) { q.delete("error"); history.replaceState(null, "", location.pathname + (q.toString() ? "?" + q : "") + location.hash); }

  var ORCID_ICON =
    '<svg class="orcid-icon" viewBox="0 0 256 256" aria-hidden="true"><path fill="#A6CE39" d="M256 128c0 70.7-57.3 128-128 128S0 198.7 0 128 57.3 0 128 0s128 57.3 128 128z"/>' +
    '<path fill="#fff" d="M86.3 186.2H70.9V79.1h15.4v107.1zM108.9 79.1h41.6c39.6 0 57 28.3 57 53.6 0 27.5-21.5 53.6-56.8 53.6h-41.8V79.1zm15.4 93.3h24.5c34.9 0 42.9-26.5 42.9-39.7 0-21.5-13.7-39.7-43.7-39.7h-23.7v79.4zM88.7 56.8c0 5.5-4.5 10.1-10.1 10.1s-10.1-4.6-10.1-10.1 4.5-10.1 10.1-10.1 10.1 4.6 10.1 10.1z"/></svg>';

  var app = document.getElementById("app");
  var hero = document.getElementById("hero-copy");
  var HERO_TEXT = hero.innerHTML; // the signed-out introduction, written in admin.html
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function day(iso) { return iso ? String(iso).slice(0, 10) : ""; }
  function call(method, path, payload) {
    return fetch(API + path, {
      method: method, credentials: "include",
      headers: payload ? { "Content-Type": "application/json" } : {},
      body: payload ? JSON.stringify(payload) : undefined
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (r.status === 401) { showSignIn(); throw new Error("signed out"); }
        if (!r.ok) throw new Error(j.error || ("HTTP " + r.status));
        return j;
      });
    });
  }

  /* ---------- sign-in ---------- */
  // The site's own sign-in card (as on the Join page): kicker, title, the ORCID button.
  function showSignIn(message) {
    hero.innerHTML = HERO_TEXT;
    app.innerHTML = "";
    var wrap = el("div", "admin-signin");
    if (message || flash) wrap.appendChild(el("div", "admin-notice", message || flash));
    flash = "";
    var card = el("div", "join-card");
    card.appendChild(el("p", "site-kicker", "Admins only"));
    var box = el("div", "apply-signin");
    box.appendChild(el("h3", null, "Sign in"));
    box.appendChild(el("p", null, "Use your ORCID iD, as on the Join page. Only the iDs on the admin list get in; everything you do here is recorded under your name."));
    var a = el("a", "orcid-btn"); a.href = SIGNIN; a.innerHTML = ORCID_ICON; a.appendChild(el("span", null, "Sign in with ORCID"));
    box.appendChild(a);
    var small = el("p", "apply-small", "Looking to become a member? ");
    var join = el("a", null, "Join Dynalytics"); join.href = "apply"; small.appendChild(join); small.appendChild(document.createTextNode("."));
    box.appendChild(small);
    card.appendChild(box);
    wrap.appendChild(card);
    app.appendChild(wrap);
  }

  // Who is signed in, in the introduction under the title.
  function showWho(me) {
    hero.innerHTML = "";
    var p = el("p");
    if (me.tunnel || TUNNEL) { p.textContent = "Through the SSH tunnel: what you do here is recorded as \u201cSSH tunnel (token)\u201d."; hero.appendChild(p); return; }
    p.appendChild(document.createTextNode("Signed in as "));
    p.appendChild(el("strong", null, me.admin.name));
    p.appendChild(document.createTextNode(" with ORCID. Everything you do here is recorded under your name. "));
    var out = el("button", "linkish", "Sign out");
    out.addEventListener("click", function () {
      out.disabled = true;
      fetch(API + "/signout", { method: "POST", credentials: "include" }).then(function () { showSignIn(); }, function () { out.disabled = false; });
    });
    p.appendChild(out);
    hero.appendChild(p);
  }

  /* ---------- the layout: tabs ---------- */
  var TABS = [["review", "Review"], ["members", "Members"], ["newsletter", "Newsletter"], ["activity", "Activity"]];
  var panes = {}, counts = {}, info = { siteOrigin: "https://dynasite.org" };

  function layout() {
    app.innerHTML = "";
    var nav = el("nav", "admin-tabs"); nav.setAttribute("aria-label", "Admin sections");
    TABS.forEach(function (t) {
      var a = el("a", null, t[1]); a.href = "#" + t[0]; a.setAttribute("data-tab", t[0]);
      counts[t[0]] = el("span", "count"); a.appendChild(counts[t[0]]);
      nav.appendChild(a);
      panes[t[0]] = el("section", "admin-pane"); panes[t[0]].id = "pane-" + t[0];
    });
    app.appendChild(nav);
    TABS.forEach(function (t) { app.appendChild(panes[t[0]]); });
    window.addEventListener("hashchange", showTab);
    showTab();
  }
  function showTab() {
    var tab = location.hash.slice(1);
    if (!panes[tab]) tab = "review";
    TABS.forEach(function (t) { panes[t[0]].hidden = t[0] !== tab; });
    Array.prototype.forEach.call(document.querySelectorAll(".admin-tabs a"), function (a) { a.classList.toggle("on", a.getAttribute("data-tab") === tab); });
    if (tab === "activity") loadActivity();
  }
  function setCount(tab, n, hot) { counts[tab].textContent = String(n); counts[tab].className = "count" + (hot && n ? " hot" : ""); }

  /* ---------- applications and members ---------- */
  function entryBlock(rec, entry) {
    var box = el("div");
    var nm = el("div", "name", entry.name);
    if (rec.orcidName && rec.orcidName.toLowerCase() !== entry.name.toLowerCase()) nm.appendChild(el("span", "flag warn", "ORCID name: " + rec.orcidName));
    else nm.appendChild(el("span", "flag ok", "ORCID verified"));
    box.appendChild(nm);
    var meta = el("div", "meta");
    meta.appendChild(document.createTextNode([entry.role, entry.affiliation].filter(Boolean).join(" · ") + " · "));
    var o = el("a", null, rec.orcid); o.href = "https://orcid.org/" + rec.orcid; o.target = "_blank"; o.rel = "noopener noreferrer"; meta.appendChild(o);
    if (entry.website) { meta.appendChild(document.createTextNode(" · ")); var w = el("a", null, entry.website); w.href = entry.website; w.target = "_blank"; w.rel = "noopener noreferrer"; meta.appendChild(w); }
    box.appendChild(meta);
    box.appendChild(el("div", "bio", entry.bio));
    return box;
  }
  function byLine(text, person, at) {
    var line = el("div", "by");
    line.appendChild(document.createTextNode(text + " "));
    line.appendChild(el("strong", null, person && person.name ? person.name : "someone (before names were kept)"));
    if (at) line.appendChild(document.createTextNode(" on " + day(at)));
    return line;
  }

  function card(rec, entry, kind) {
    var row = el("div", "rec");
    var img = el("img"); img.alt = ""; if (entry.photo) img.src = entry.photo; row.appendChild(img);
    var main = el("div");
    main.appendChild(entryBlock(rec, entry));
    main.appendChild(el("div", "meta",
      (rec.email ? "email " + rec.email + " · " : "no email · ") +
      (kind === "pending" ? "submitted " + day(rec.submittedAt) : kind === "published" ? "member since " + day(rec.publishedAt) : "not accepted " + day(rec.rejected && rec.rejected.at))));
    if (kind === "published") main.appendChild(byLine("Approved by", rec.approvedBy, rec.approvedBy && rec.approvedBy.at));
    if (kind === "rejected") main.appendChild(byLine("Not accepted by", rec.rejected.by, rec.rejected.at));
    if (kind === "pending" && rec.published) {
      var prev = el("div", "prev");
      prev.appendChild(el("div", null, "This changes a published entry. Shown now:"));
      prev.appendChild(entryBlock(rec, rec.published));
      main.appendChild(prev);
    }
    if (kind === "rejected" && rec.rejected.reason) main.appendChild(el("div", "prev", "Reason: " + rec.rejected.reason));
    var actions = el("div", "actions"), msg = el("div", "msg");
    function act(label, cls, method, path, bodyFn) {
      var b = el("button", "btn" + (cls ? " " + cls : ""), label);
      b.addEventListener("click", function () {
        b.disabled = true; msg.textContent = "";
        call(method, path, bodyFn ? bodyFn() : null).then(refresh, function (e) { b.disabled = false; msg.textContent = e.message; });
      });
      return b;
    }
    function confirmAct(label, method, path) {
      var b = el("button", "btn danger", label), armed = false;
      b.addEventListener("click", function () {
        if (!armed) { armed = true; b.textContent = "Click again to " + label.toLowerCase(); return; }
        b.disabled = true;
        call(method, path).then(refresh, function (e) { b.disabled = false; msg.textContent = e.message; });
      });
      return b;
    }
    var base = "/records/" + rec.orcid;
    if (kind === "pending") {
      actions.appendChild(act("Approve", "primary", "POST", base + "/approve"));
      var reason = el("textarea", "field"); reason.placeholder = "Reason for not accepting (kept with the record; shown to the applicant)";
      actions.appendChild(reason);
      actions.appendChild(act("Not accept", "", "POST", base + "/reject", function () { return { reason: reason.value }; }));
    }
    if (kind === "published") actions.appendChild(confirmAct("Unpublish", "POST", base + "/unpublish"));
    actions.appendChild(confirmAct("Delete", "DELETE", base));
    main.appendChild(actions); main.appendChild(msg);
    row.appendChild(main);
    return row;
  }

  function group(pane, title, items, note) {
    pane.appendChild(el("div", "pane-h", title + " (" + items.length + ")"));
    if (note) pane.appendChild(el("div", "admin-hint", note));
    if (!items.length) pane.appendChild(el("div", "admin-empty", "None."));
    items.forEach(function (x) { pane.appendChild(x); });
  }

  function loadRecords() {
    return call("GET", "/records").then(function (d) {
      info = d;
      var recs = d.records;
      var pending = recs.filter(function (r) { return r.pending; });
      var published = recs.filter(function (r) { return r.published; });
      var rejected = recs.filter(function (r) { return r.rejected && !r.pending; });
      panes.review.innerHTML = "";
      group(panes.review, "Waiting for review", pending.map(function (r) { return card(r, r.pending, "pending"); }));
      group(panes.review, "Not accepted", rejected.map(function (r) { return card(r, r.rejected.entry, "rejected"); }));
      panes.members.innerHTML = "";
      group(panes.members, "Members on the site", published.map(function (r) { return card(r, r.published, "published"); }),
        "Approved members appear at " + d.siteOrigin + "/#/members within a minute.");
      setCount("review", pending.length, true);
      setCount("members", published.length);
    });
  }

  /* ---------- newsletter ---------- */
  function loadNews() {
    return call("GET", "/subscribers").then(function (d) {
      var pane = panes.newsletter; pane.innerHTML = "";
      setCount("newsletter", d.subscribers.length);
      pane.appendChild(el("div", "pane-h", "Newsletter subscribers (" + d.subscribers.length + ")"));
      var line = el("textarea", "field line"); line.readOnly = true; line.placeholder = "No subscribers yet."; line.value = d.line;
      pane.appendChild(line);
      line.style.marginTop = "16px";
      var row = el("div", "actions"), copy = el("button", "btn primary", "Copy all addresses"), msg = el("span", "msg");
      copy.addEventListener("click", function () {
        if (!line.value) { msg.className = "msg"; msg.textContent = "Nothing to copy yet."; return; }
        var done = function () { msg.className = "msg ok"; msg.textContent = "Copied " + line.value.split(", ").length + " addresses."; };
        (navigator.clipboard ? navigator.clipboard.writeText(line.value) : Promise.reject(new Error("no clipboard")))
          .then(done, function () { line.select(); document.execCommand("copy"); done(); });
      });
      row.appendChild(copy); row.appendChild(msg); pane.appendChild(row);
      var hint = el("div", "admin-hint", "Paste them into the Bcc field, so subscribers do not see each other's addresses. End each newsletter with the unsubscribe link: ");
      hint.appendChild(el("span", "meta", info.siteOrigin + "/apply#unsubscribe"));
      pane.appendChild(hint);

      var all = el("details"); all.appendChild(el("summary", null, "Every subscriber"));
      d.subscribers.slice().reverse().forEach(function (sub) {
        var r = el("div", "sub-row");
        r.appendChild(el("span", null, sub.email));
        r.appendChild(el("span", "meta", day(sub.at) + " · " + sub.source));
        var b = el("button", "btn small danger", "Remove"), armed = false;
        b.addEventListener("click", function () {
          if (!armed) { armed = true; b.textContent = "Click again"; return; }
          b.disabled = true;
          call("DELETE", "/subscribers?email=" + encodeURIComponent(sub.email)).then(loadNews, function (e) { b.disabled = false; b.textContent = e.message; });
        });
        r.appendChild(b); all.appendChild(r);
      });
      if (!d.subscribers.length) all.appendChild(el("div", "admin-empty", "None."));
      pane.appendChild(all);

      var imp = el("details"); imp.appendChild(el("summary", null, "Import addresses (for example an export from EmailOctopus)"));
      var box = el("textarea", "field import"); box.placeholder = "Paste addresses or a CSV export; every email address in the text is added once.";
      var go = el("button", "btn", "Import"), imsg = el("span", "msg"), irow = el("div", "actions");
      go.addEventListener("click", function () {
        call("POST", "/subscribers/import", { text: box.value }).then(function (r) {
          box.value = ""; loadNews().then(function () { panes.newsletter.querySelector(".import-msg").textContent = "Found " + r.found + ": " + r.added + " added, " + r.already + " already on the list."; });
        }, function (e) { imsg.className = "msg"; imsg.textContent = e.message; });
      });
      imsg.classList.add("import-msg");
      irow.appendChild(go); irow.appendChild(imsg); imp.appendChild(box); imp.appendChild(irow);
      pane.appendChild(imp);
    });
  }

  /* ---------- activity: who did what ---------- */
  var KINDS = [["all", "All"], ["member", "Reviews"], ["application", "Applications"], ["newsletter", "Newsletter"], ["admin", "Sign-ins"]];
  var filter = { kind: "all", who: "" }, events = [];
  // what each action reads as, after the name of who did it; `about` is the person it was done to
  var SAYS = {
    "admin.signin": "signed in", "admin.signout": "signed out", "admin.refused": "tried to sign in, but is not an admin",
    "application.new": "applied for membership", "application.change": "changed their entry (waits for review)",
    "application.withdraw": "withdrew their application and entry",
    "member.approve": "approved", "member.reject": "did not accept", "member.unpublish": "unpublished", "member.delete": "deleted the record of",
    "newsletter.join": "joined the newsletter", "newsletter.leave": "left the newsletter",
    "newsletter.remove": "removed an address from the newsletter", "newsletter.import": "imported newsletter addresses"
  };
  var ADMIN_ACTS = /^(member\.|admin\.sign|newsletter\.(remove|import))/;

  function loadActivity() {
    return call("GET", "/activity").then(function (d) { events = d.events; drawActivity(); });
  }
  function drawActivity() {
    var pane = panes.activity; pane.innerHTML = "";
    var bar = el("div", "filters");
    KINDS.forEach(function (k) {
      var c = el("button", "chip" + (filter.kind === k[0] ? " on" : ""), k[1]);
      c.addEventListener("click", function () { filter.kind = k[0]; drawActivity(); });
      bar.appendChild(c);
    });
    var names = [];
    events.forEach(function (e) { if (e.by && e.by.name && names.indexOf(e.by.name) < 0) names.push(e.by.name); });
    var sel = el("select", "field"); sel.setAttribute("aria-label", "Who");
    sel.appendChild(new Option("Everyone", ""));
    names.sort().forEach(function (n) { sel.appendChild(new Option(n, n)); });
    sel.value = filter.who;
    sel.addEventListener("change", function () { filter.who = sel.value; drawActivity(); });
    bar.appendChild(sel);
    pane.appendChild(bar);

    var shown = events.filter(function (e) {
      return (filter.kind === "all" || e.action.indexOf(filter.kind + ".") === 0) && (!filter.who || (e.by && e.by.name === filter.who));
    });
    if (!shown.length) { pane.appendChild(el("div", "admin-empty", events.length ? "Nothing matches." : "Nothing recorded yet. Every sign-in, review and newsletter change will appear here.")); return; }
    var lastDay = "";
    shown.forEach(function (e) {
      var when = new Date(e.at);
      var d = when.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric" });
      if (d !== lastDay) { pane.appendChild(el("div", "day", d)); lastDay = d; }
      var row = el("div", "ev");
      var t = el("time", null, when.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })); t.dateTime = e.at; t.title = e.at;
      row.appendChild(t);
      var text = el("div");
      text.appendChild(el("span", "who-name" + (ADMIN_ACTS.test(e.action) && e.action !== "admin.refused" ? " admin" : ""), (e.by && e.by.name) || "someone"));
      text.appendChild(document.createTextNode(" " + (SAYS[e.action] || e.action)));
      if (e.about) {
        text.appendChild(document.createTextNode(" "));
        if (e.about.orcid) { var a = el("a", null, e.about.name || e.about.orcid); a.href = "https://orcid.org/" + e.about.orcid; a.target = "_blank"; a.rel = "noopener noreferrer"; text.appendChild(a); }
        else text.appendChild(el("em", null, e.about.name));
      }
      if (e.note) { text.appendChild(document.createTextNode(" ")); text.appendChild(el("span", "note", "— " + e.note)); }
      row.appendChild(text);
      pane.appendChild(row);
    });
  }

  function refresh() {
    var jobs = [loadRecords(), loadNews()];
    if (!panes.activity.hidden) jobs.push(loadActivity());
    return Promise.all(jobs).catch(function (e) { if (e.message !== "signed out") app.insertBefore(el("div", "admin-notice", "Could not load: " + e.message), app.firstChild); });
  }

  /* ---------- start ---------- */
  fetch(API + "/me", { credentials: "include" }).then(function (r) {
    return r.json().catch(function () { return {}; }).then(function (j) { return { status: r.status, body: j }; });
  }).then(function (r) {
    if (r.status === 401) return showSignIn();
    if (r.status !== 200) throw new Error(r.body.error || "HTTP " + r.status);
    info.siteOrigin = r.body.siteOrigin || info.siteOrigin;
    showWho(r.body);
    layout();
    refresh();
  }).catch(function (e) {
    app.innerHTML = "";
    app.appendChild(el("div", "admin-notice", "The members service cannot be reached right now (" + e.message + "). Please try again later."));
  });
})();
