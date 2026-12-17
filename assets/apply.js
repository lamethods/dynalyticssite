/* Dynalytics membership application (apply.html).
   Talks to the members service (members-service/server.mjs) at data-members-api:
   ORCID sign-in, the applicant's current application, submit, withdraw.
   The photo is cropped to a square and re-encoded as a JPEG here in the browser,
   which also drops its EXIF data (camera, location) before anything is sent. */
(function () {
  "use strict";

  var root = document.getElementById("apply-app");
  if (!root) return;
  var API = document.body.getAttribute("data-members-api") || "https://pak.dynasite.org/members";
  // local work: ?api=http://localhost:4060/members, honoured only on a local address
  var q = new URLSearchParams(location.search);
  if (/^(localhost|127\.0\.0\.1)$/.test(location.hostname) && q.get("api")) API = q.get("api");

  var LIMITS = { bio: [50, 600] };
  var PHOTO_SIDE = 512, PHOTO_MIN = 160;
  var ERRORS = {
    "not-configured": "Membership applications open soon. Meanwhile, the newsletter is open.",
    "busy": "Too many sign-in attempts from your network; please try again in a few minutes.",
    "orcid-cancelled": "ORCID sign-in was cancelled.",
    "expired": "The sign-in took too long or was started in another browser. Please try again.",
    "orcid-failed": "ORCID sign-in did not complete. Please try again."
  };
  var ORCID_ICON =
    '<svg class="orcid-icon" viewBox="0 0 256 256" aria-hidden="true"><path fill="#A6CE39" d="M256 128c0 70.7-57.3 128-128 128S0 198.7 0 128 57.3 0 128 0s128 57.3 128 128z"/>' +
    '<path fill="#fff" d="M86.3 186.2H70.9V79.1h15.4v107.1zM108.9 79.1h41.6c39.6 0 57 28.3 57 53.6 0 27.5-21.5 53.6-56.8 53.6h-41.8V79.1zm15.4 93.3h24.5c34.9 0 42.9-26.5 42.9-39.7 0-21.5-13.7-39.7-43.7-39.7h-23.7v79.4zM88.7 56.8c0 5.5-4.5 10.1-10.1 10.1s-10.1-4.6-10.1-10.1 4.5-10.1 10.1-10.1 10.1 4.6 10.1 10.1z"/></svg>';

  function el(t, c, h) { var e = document.createElement(t); if (c) e.className = c; if (h != null) e.innerHTML = h; return e; }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }
  function call(method, path, body) {
    return fetch(API + path, {
      method: method, credentials: "include",
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) { return { ok: r.ok, status: r.status, body: j }; });
    });
  }

  // an error passed back by the sign-in (?error=…) is shown once, then dropped from the address
  var flash = q.get("error") ? (ERRORS[q.get("error")] || "Sign-in did not complete. Please try again.") : "";
  if (q.has("error")) { q.delete("error"); history.replaceState(null, "", location.pathname + (q.toString() ? "?" + q : "") + location.hash); }

  function notice(text, kind) { return el("div", "apply-notice" + (kind ? " " + kind : ""), esc(text)); }

  function load() {
    call("GET", "/api/me").then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      render(r.body);
    }).catch(function () {
      root.innerHTML = "";
      root.appendChild(notice("The membership service cannot be reached right now. Please try again later; the newsletter works meanwhile.", "err"));
    });
  }

  function render(me) {
    root.innerHTML = "";
    // signed in: the form takes the full width and the newsletter card moves below it
    var options = document.getElementById("join-options");
    if (options) options.classList.toggle("signed-in", Boolean(me.signedIn));
    // signed in: the page leads with the application; the introduction is for people deciding to join
    document.body.classList.toggle("joined", Boolean(me.signedIn));
    titleFor(me);
    if (flash) { root.appendChild(notice(flash, "err")); flash = ""; }
    if (!me.configured) { root.appendChild(notice("Membership applications open soon. Meanwhile, the newsletter is open.")); return; }
    if (!me.signedIn) root.appendChild(signInBlock());
    else {
      // an admin who signed in here, looking for the admin page: point them to it
      if (me.admin) root.appendChild(el("div", "apply-notice ok", 'You are a Dynalytics admin. To review applications and see who did what, <a href="admin">open the admin page</a>. The form below is only for your own member entry.'));
      root.appendChild(form(me));
    }
    // apply#newsletter: the form above may have grown after the browser jumped there
    var target = (location.hash === "#newsletter" || location.hash === "#unsubscribe") && document.getElementById(location.hash.slice(1));
    if (target) target.scrollIntoView();
  }

  // The member card's kicker and title: "Option 1 / Become a member", or a greeting once signed in.
  var card = document.getElementById("member");
  var kicker = card && card.querySelector(".site-kicker"), title = card && card.querySelector("h3");
  var TITLE = title ? [kicker.textContent, title.textContent] : null;
  function titleFor(me) {
    if (!TITLE) return;
    if (!me.signedIn) { kicker.textContent = TITLE[0]; title.textContent = TITLE[1]; return; }
    var first = String(me.name || "").trim().split(/\s+/)[0];
    var status = (me.application || {}).status || "none";
    kicker.textContent = status === "none" ? "Membership · Your application" : "Membership · Your entry";
    title.textContent = first ? "Welcome, " + first + "." : "Welcome.";
  }

  // Where the applicant is: signed in, writing the entry, review. Each status lights its step.
  function steps(status) {
    var at = { none: 1, rejected: 1, pending: 2, "published+pending": 2, published: 3 }[status] || 1;
    var labels = ["Signed in with ORCID", status === "rejected" ? "Revise your entry" : "Your entry",
      status === "published" ? "Listed on the Members page" : status === "pending" || status === "published+pending" ? "Waiting for review" : "Reviewed, then listed"];
    var ol = el("ol", "apply-steps");
    labels.forEach(function (text, i) {
      var li = el("li", i < at ? "done" : i === at ? "on" : "");
      li.appendChild(el("span", "apply-step-n", i < at || status === "published" ? "✓" : String(i + 1)));
      li.appendChild(el("span", null, esc(text)));
      ol.appendChild(li);
    });
    return ol;
  }

  function signInBlock() {
    var box = el("div", "apply-signin");
    box.appendChild(el("p", null, "We read only your public ORCID record (your name and employment, to fill in the form) and cannot change anything in it."));
    var a = el("a", "orcid-btn", ORCID_ICON + "<span>Sign in with ORCID</span>");
    a.href = API + "/api/orcid/start";
    box.appendChild(a);
    box.appendChild(el("p", "apply-small", 'No ORCID iD yet? It is free: <a href="https://orcid.org/register" target="_blank" rel="noopener">register at orcid.org</a>.'));
    return box;
  }

  var STATUS = {
    "pending": ["Your application is waiting for review. You can still change it below.", ""],
    "published": ["You are listed on the Members page. Changes you send here are reviewed before they appear.", "ok"],
    "published+pending": ["You are listed on the Members page; your latest changes are waiting for review.", "ok"],
    "rejected": ["Your application was not accepted.", "err"]
  };

  function field(label, input, hint, name, optional) {
    var f = el("div", "apply-field");
    var l = el("label", null, esc(label) + (optional ? ' <span class="apply-opt">optional</span>' : "")); l.htmlFor = input.id;
    f.appendChild(l);
    f.appendChild(input);
    if (hint) f.appendChild(el("div", "apply-hint", hint));
    var err = el("div", "apply-error"); err.setAttribute("data-error", name);
    f.appendChild(err);
    return f;
  }
  function input(id, value, attrs) {
    var i = el("input", "apply-input"); i.id = id; i.name = id; i.value = value || "";
    Object.keys(attrs || {}).forEach(function (k) { i.setAttribute(k, attrs[k]); });
    return i;
  }

  function form(me) {
    var app = me.application || { status: "none" };
    var cur = app.current || {};
    var currentAff = (me.affiliations || []).filter(function (a) { return a.current; })[0] || (me.affiliations || [])[0] || {};
    var box = el("div", "apply-box");

    var who = el("div", "apply-who");
    who.innerHTML = ORCID_ICON + '<span>Signed in as <strong>' + esc(me.name || me.orcid) + '</strong> · <a href="https://orcid.org/' + esc(me.orcid) + '" target="_blank" rel="noopener">' + esc(me.orcid) + "</a></span>";
    var out = el("button", "apply-link", "Sign out"); out.type = "button";
    out.addEventListener("click", function () { call("POST", "/api/signout").then(load); });
    who.appendChild(out);
    box.appendChild(who);

    box.appendChild(steps(app.status));
    var st = STATUS[app.status];
    if (st) {
      var n = notice(st[0], st[1]);
      if (app.status === "rejected" && app.rejected && app.rejected.reason) n.appendChild(el("div", "apply-reason", "Reason: " + esc(app.rejected.reason) + " You can send a revised application."));
      box.appendChild(n);
    }

    var cols = el("div", "apply-cols");
    var f = el("form", "apply-form"); f.noValidate = true;
    f.appendChild(el("p", "apply-intro", "Everything is needed except <b>Position</b> and <b>Website</b>. Your email stays private; the rest appears on the Members page once your application is reviewed."));
    var name = input("m-name", cur.name || me.name, { autocomplete: "name", maxlength: "100", required: "" });
    var role = input("m-role", cur.role || currentAff.role || "", { maxlength: "100", placeholder: "e.g. Associate Professor, PhD candidate" });
    var aff = input("m-affiliation", cur.affiliation || currentAff.organization || "", { maxlength: "160", required: "", list: "m-aff-list", autocomplete: "organization" });
    var list = el("datalist"); list.id = "m-aff-list";
    (me.affiliations || []).forEach(function (a) { var o = el("option"); o.value = a.organization; list.appendChild(o); });
    var bio = el("textarea", "apply-input apply-bio"); bio.id = "m-bio"; bio.maxLength = LIMITS.bio[1]; bio.value = cur.bio || "";
    bio.placeholder = "Two or three sentences: what you work on and how you use or contribute to Dynalytics methods or software.";
    var count = el("div", "apply-count");
    function counted() { var c = Array.from(bio.value.trim()).length; count.textContent = c + " / " + LIMITS.bio[1] + (c < LIMITS.bio[0] ? " (at least " + LIMITS.bio[0] + ")" : ""); count.classList.toggle("short", c < LIMITS.bio[0]); }
    bio.addEventListener("input", counted); counted();
    var site = input("m-website", cur.website || "", { type: "url", maxlength: "200", placeholder: "https://", autocomplete: "url" });
    var email = input("m-email", app.email || me.email || "", { type: "email", maxlength: "200", autocomplete: "email", required: "" });

    var grid = el("div", "apply-grid");
    grid.appendChild(field("Name", name, "As it should appear on the Members page.", "name"));
    grid.appendChild(field("Position", role, null, "role", true));
    var affField = field("Affiliation", aff, me.affiliations && me.affiliations.length ? "Filled in from your ORCID record; change it if needed." : "Your university or organisation.", "affiliation");
    affField.appendChild(list);
    grid.appendChild(affField);
    grid.appendChild(field("Email", email, (!app.email && me.email ? "Filled in from your ORCID record. " : "") + "Private: only to contact you about your membership. Never shown.", "email"));
    grid.appendChild(field("Website", site, "Your homepage or profile.", "website", true));
    f.appendChild(grid);
    var bioField = field("Short bio", bio, null, "bio"); bioField.insertBefore(count, bioField.lastChild);
    f.appendChild(bioField);

    // photo: chosen file → square crop → JPEG data URL
    var photoData = null;
    var pf = el("div", "apply-field apply-photo");
    pf.appendChild(el("label", null, "Photo"));
    var row = el("div", "apply-photo-row");
    var preview = el("div", "person-photo apply-preview");
    if (cur.photo) { var im = el("img"); im.src = cur.photo; im.alt = ""; preview.appendChild(im); } else { preview.classList.add("mono"); preview.textContent = initials(cur.name || me.name); }
    row.appendChild(preview);
    var pick = el("div");
    var file = el("input"); file.type = "file"; file.accept = "image/jpeg,image/png,image/webp"; file.id = "m-photo"; file.className = "apply-file";
    var choose = el("label", "apply-choose", cur.photo ? "Change photo" : "Choose a photo"); choose.htmlFor = "m-photo";
    pick.appendChild(file); pick.appendChild(choose);
    pick.appendChild(el("div", "apply-hint", "A clear photo of your face, cropped to a circle as shown. JPEG, PNG or WebP."));
    preview.title = "Choose a photo";
    preview.addEventListener("click", function () { file.click(); });
    var perr = el("div", "apply-error"); perr.setAttribute("data-error", "photo"); pick.appendChild(perr);
    row.appendChild(pick); pf.appendChild(row); f.appendChild(pf);
    file.addEventListener("change", function () {
      perr.textContent = ""; photoData = null;
      var chosen = file.files && file.files[0];
      if (!chosen) return;
      squareJpeg(chosen).then(function (dataUrl) {
        photoData = dataUrl;
        preview.classList.remove("mono"); preview.textContent = "";
        var img = el("img"); img.src = dataUrl; img.alt = ""; preview.appendChild(img);
        choose.textContent = "Change photo";
        drawPreview();
      }, function (e) { perr.textContent = e.message; file.value = ""; });
    });


    var consentWrap = el("div", "apply-field apply-consent");
    var consent = el("input"); consent.type = "checkbox"; consent.id = "m-consent";
    consent.checked = app.status === "published" || app.status === "published+pending";
    var cl = el("label", null, "I agree that my name, photo, position, affiliation, ORCID iD, short bio and website are shown publicly on dynasite.org. I can change or remove my entry at any time by signing in here."); cl.htmlFor = "m-consent";
    consentWrap.appendChild(consent); consentWrap.appendChild(cl);
    var cerr = el("div", "apply-error"); cerr.setAttribute("data-error", "consent"); consentWrap.appendChild(cerr);
    f.appendChild(consentWrap);

    var actions = el("div", "apply-actions");
    var submit = el("button", "nl-btn", app.status === "none" ? "Send application" : "Send changes"); submit.type = "submit";
    actions.appendChild(submit);
    var status = el("div", "apply-status");
    actions.appendChild(status);
    f.appendChild(actions);

    // the server's rules, checked here first, so a missing field is marked before anything is sent
    function missing() {
      var errs = {}, bioLen = Array.from(bio.value.trim()).length;
      if (name.value.trim().length < 2) errs.name = "Please enter your name.";
      if (aff.value.trim().length < 2) errs.affiliation = "Please enter your university or organisation.";
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.value.trim())) errs.email = "Please enter an email address we can reach you at.";
      if (bioLen < LIMITS.bio[0]) errs.bio = "Please write at least " + LIMITS.bio[0] + " characters (now " + bioLen + ").";
      if (!photoData && !cur.photo) errs.photo = "Please choose a photo.";
      if (!consent.checked) errs.consent = "Please tick the box to agree that your entry is shown.";
      return errs;
    }
    function showErrors(errs) {
      Object.keys(errs).forEach(function (k) { var slot = f.querySelector('[data-error="' + k + '"]'); if (slot) slot.textContent = errs[k]; });
      var first = f.querySelector(".apply-error:not(:empty)");
      if (first) first.parentNode.scrollIntoView({ behavior: "smooth", block: "center" });
    }

    f.addEventListener("submit", function (ev) {
      ev.preventDefault();
      Array.prototype.forEach.call(f.querySelectorAll(".apply-error"), function (e) { e.textContent = ""; });
      var local = missing();
      if (Object.keys(local).length) {
        showErrors(local);
        status.textContent = Object.keys(local).length === 1 ? "One thing is missing: see the field marked above." : Object.keys(local).length + " things are missing: see the fields marked above.";
        status.className = "apply-status err";
        return;
      }
      status.textContent = "Sending…"; status.className = "apply-status"; submit.disabled = true;
      call("POST", "/api/application", {
        name: name.value, role: role.value, affiliation: aff.value, bio: bio.value, website: site.value,
        email: email.value, consent: consent.checked, photo: photoData
      }).then(function (r) {
        submit.disabled = false;
        if (r.ok) {
          flash = "";
          render({ configured: true, signedIn: true, orcid: me.orcid, name: me.name, affiliations: me.affiliations, application: r.body.application });
          root.insertBefore(notice("Thank you. Your application was received and will appear on the Members page once it is reviewed.", "ok"), root.firstChild);
          window.scrollTo({ top: root.offsetTop - 20, behavior: "smooth" });
          return;
        }
        var errs = r.body.errors || {};
        showErrors(errs);
        status.textContent = r.body.error || (Object.keys(errs).length ? "Please check the fields marked above." : "Sending failed (" + r.status + ").");
        status.className = "apply-status err";
        if (r.status === 401) load();
      }, function () { submit.disabled = false; status.textContent = "Sending failed: the service cannot be reached."; status.className = "apply-status err"; });
    });
    cols.appendChild(f);
    var side = el("aside", "apply-preview-col");
    side.appendChild(el("div", "apply-field-label", "Preview · Members page"));
    var pv = el("div", "person member apply-member-preview");
    side.appendChild(pv);
    side.appendChild(el("p", "apply-hint", "This is how your entry will look once it is reviewed. Your email is never shown."));
    cols.appendChild(side);
    box.appendChild(cols);

    function drawPreview() {
      pv.innerHTML = "";
      var ph = el("div", "person-photo"), src = photoData || cur.photo;
      if (src) { var pimg = el("img"); pimg.src = src; pimg.alt = ""; ph.appendChild(pimg); }
      else { ph.classList.add("mono"); ph.textContent = initials(name.value); }
      pv.appendChild(ph);
      var main = el("div", "person-main");
      main.appendChild(el("div", "person-name" + (name.value.trim() ? "" : " apply-ph"), esc(name.value.trim() || "Your name")));
      var roleLine = [role.value.trim(), aff.value.trim()].filter(Boolean).join(" · ");
      main.appendChild(el("div", "person-role" + (roleLine ? "" : " apply-ph"), esc(roleLine || "Position · Affiliation")));
      main.appendChild(el("div", "person-blurb" + (bio.value.trim() ? "" : " apply-ph"), esc(bio.value.trim() || "Your short bio appears here.")));
      var links = el("div", "member-links");
      links.appendChild(el("span", "member-link", ORCID_ICON + esc(me.orcid)));
      var host = site.value.trim().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
      if (host) links.appendChild(el("span", "member-link", esc(host) + " ↗"));
      main.appendChild(links);
      pv.appendChild(main);
    }
    [name, role, aff, bio, site].forEach(function (x) { x.addEventListener("input", drawPreview); });
    drawPreview();

    if (app.status !== "none") {
      var wd = el("div", "apply-withdraw");
      var wb = el("button", "apply-link danger", app.published ? "Remove my entry from the Members page" : "Withdraw my application"); wb.type = "button";
      var armed = false;
      wb.addEventListener("click", function () {
        if (!armed) { armed = true; wb.textContent = "Click again to delete your application and photo for good"; return; }
        wb.disabled = true;
        call("DELETE", "/api/application").then(function (r) {
          if (!r.ok) { wb.disabled = false; wb.textContent = r.body.error || "Could not remove it"; return; }
          load();
        });
      });
      wd.appendChild(wb);
      box.appendChild(wd);
    }
    return box;
  }

  function initials(n) {
    var parts = String(n || "").trim().split(/\s+/).filter(Boolean);
    return parts.length ? (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase() : "?";
  }

  // Center-crops the image to a square, scales it to at most PHOTO_SIDE px and re-encodes it as JPEG.
  function squareJpeg(fileObj) {
    return new Promise(function (resolve, reject) {
      if (!/^image\/(jpeg|png|webp)$/.test(fileObj.type)) { reject(new Error("Please choose a JPEG, PNG or WebP image.")); return; }
      if (fileObj.size > 15 * 1024 * 1024) { reject(new Error("That file is over 15 MB; please choose a smaller photo.")); return; }
      var url = URL.createObjectURL(fileObj);
      var img = new Image();
      img.onload = function () {
        URL.revokeObjectURL(url);
        var side = Math.min(img.naturalWidth, img.naturalHeight);
        if (side < PHOTO_MIN) { reject(new Error("The photo is too small (" + img.naturalWidth + "×" + img.naturalHeight + "); it needs at least " + PHOTO_MIN + " pixels on each side.")); return; }
        var out = Math.min(side, PHOTO_SIDE);
        var c = document.createElement("canvas"); c.width = out; c.height = out;
        var ctx = c.getContext("2d");
        ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, out, out); // transparent PNGs get a white background
        ctx.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, out, out);
        resolve(c.toDataURL("image/jpeg", 0.86));
      };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error("This file could not be read as an image.")); };
      img.src = url;
    });
  }

  /* ---------- newsletter (the list is kept by the members service; the owner sends it) ---------- */
  var unsubBox = document.getElementById("unsubscribe");
  function newsletterForm(formId, inputId, statusId, path, done) {
    var f = document.getElementById(formId);
    if (!f) return;
    var input = document.getElementById(inputId), status = document.getElementById(statusId), btn = f.querySelector("button");
    f.addEventListener("submit", function (ev) {
      ev.preventDefault();
      var email = input.value.trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { status.className = "apply-status err"; status.textContent = "Please enter a valid email address."; input.focus(); return; }
      var hp = f.querySelector(".nl-hp");
      btn.disabled = true; status.className = "apply-status"; status.textContent = "Sending…";
      call("POST", path, { email: email, source: "join", company: hp ? hp.value : "" }).then(function (r) {
        btn.disabled = false;
        if (!r.ok) { status.className = "apply-status err"; status.textContent = r.body.error || "That did not work (" + r.status + ")."; return; }
        f.reset(); status.className = "apply-status ok"; status.textContent = (r.body && r.body.message) || done;
      }, function () { btn.disabled = false; status.className = "apply-status err"; status.textContent = "The service cannot be reached right now; please try again later."; });
    });
  }
  newsletterForm("nl-form", "nl-email", "nl-status", "/api/subscribe", "Thank you. You are on the list.");
  newsletterForm("unsub-form", "unsub-email", "unsub-status", "/api/unsubscribe", "Done. If that address was on the list, it has been removed.");

  // A link from a newsletter email (?nl=<token>): show the address and a button; the press sends the
  // token back. The token's payload is readable (base64url JSON); only its signature is checked, there.
  (function () {
    var token = q.get("nl");
    if (!token) return;
    q.delete("nl");
    history.replaceState(null, "", location.pathname + (q.toString() ? "?" + q : "") + location.hash);
    var data = null;
    try { data = JSON.parse(atob(token.split(".")[0].replace(/-/g, "+").replace(/_/g, "/"))); } catch (e) { /* shown as not valid below */ }
    var joining = data && data.nl === "confirm";
    var leaving = data && data.nl === "remove";
    var holder = document.getElementById(joining ? "nl-status" : "unsub-status");
    if (leaving && unsubBox) unsubBox.open = true;
    if (!holder || !(joining || leaving) || typeof data.email !== "string") {
      var h = document.getElementById("nl-status");
      if (h) { h.className = "apply-status err"; h.textContent = "This link is not valid. Please ask for a new one."; }
      return;
    }
    holder.className = "apply-status";
    holder.textContent = "";
    var line = el("p", "nl-confirm-line");
    line.textContent = (joining ? "Confirm the newsletter subscription of " : "Unsubscribe ") + data.email + (joining ? "?" : " from the newsletter?");
    var btn = el("button", "nl-btn", joining ? "Confirm" : "Unsubscribe"); btn.type = "button";
    holder.appendChild(line); holder.appendChild(btn);
    (joining ? document.getElementById("newsletter") : unsubBox || holder).scrollIntoView();
    btn.addEventListener("click", function () {
      btn.disabled = true;
      call("POST", joining ? "/api/subscribe" : "/api/unsubscribe", { token: token }).then(function (r) {
        holder.className = "apply-status " + (r.ok ? "ok" : "err");
        holder.textContent = (r.body && (r.body.message || r.body.error)) || "That did not work (" + r.status + ").";
      }, function () { btn.disabled = false; holder.className = "apply-status err"; holder.textContent = "The service cannot be reached right now; please try again later."; });
    });
  })();
  // apply#unsubscribe (the link at the end of every newsletter) opens the unsubscribe form
  var unsub = unsubBox;
  function openUnsub() { if (unsub && location.hash === "#unsubscribe" && !unsub.open) { unsub.open = true; unsub.scrollIntoView(); var i = document.getElementById("unsub-email"); if (i) i.focus(); } }
  window.addEventListener("hashchange", openUnsub);
  openUnsub();

  load();
})();
