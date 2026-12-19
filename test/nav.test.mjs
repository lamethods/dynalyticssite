// The top menu is written three times: built by assets/app.js on the hub (index.html), and
// fixed in apply.html and carmnotes.html. These tests keep the three the same, check that the
// Resources group holds Readings, Selected articles and Book chapters, and that every page
// that has a group also loads the script that opens it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => readFileSync(join(root, f), "utf8");

// "index.html#/people", "#/people", "carmnotes", "package-sites" -> "people", "carmnotes", "package-sites"
const target = (href) => href.replace(/^index\.html/, "").replace(/^#\/?/, "").replace(/^\//, "");

// app.js's NAV array, as data
function hubMenu() {
  const src = read("assets/app.js");
  const m = src.match(/var NAV = (\[[\s\S]*?\n {2}\]);/);
  assert.ok(m, "app.js has a NAV array");
  const nav = new Function(`return ${m[1]};`)();
  return nav.map((n) => n.children
    ? { group: n.label, items: n.children.map((c) => ({ label: c.label, to: c.route })) }
    : { label: n.label, to: n.route != null ? n.route : target(n.href) });
}

// a page's fixed <nav class="nav">, as the same data
function pageMenu(file) {
  const html = read(file);
  const nav = html.match(/<nav class="nav"[^>]*>([\s\S]*?)<\/nav>/);
  assert.ok(nav, `${file} has a menu`);
  const out = [];
  const re = /<a class="navlink[^"]*" href="([^"]+)"[^>]*>([^<]+)<\/a>|<div class="nav-group">\s*<button[^>]*>([^<]+)<\/button>\s*<div class="nav-menu" hidden>([\s\S]*?)<\/div>\s*<\/div>/g;
  for (const m of nav[1].matchAll(re)) {
    if (m[1]) out.push({ label: m[2], to: target(m[1]) });
    else out.push({ group: m[3], items: [...m[4].matchAll(/<a href="([^"]+)"><b>([^<]+)<\/b>/g)].map((a) => ({ label: a[2], to: target(a[1]) })) });
  }
  return out;
}

test("the hub menu has a Resources group with Readings, Selected articles and Book chapters", () => {
  const menu = hubMenu();
  const resources = menu.find((n) => n.group === "Resources");
  assert.deepEqual(resources.items, [
    { label: "Readings", to: "writing" },
    { label: "Selected articles", to: "papers" },
    { label: "Book chapters", to: "chapters" }
  ]);
  const top = menu.filter((n) => !n.group).map((n) => n.to);
  for (const r of ["writing", "papers", "chapters"]) assert.ok(!top.includes(r), `${r} is only in the group`);
});

test("the Join, CarmNotes and Privacy pages show the same menu as the hub", () => {
  const hub = hubMenu();
  for (const f of ["apply.html", "carmnotes.html", "privacy.html"]) assert.deepEqual(pageMenu(f), hub, f);
});

test("every page with a menu group loads navmenu.js, before app.js on the hub", () => {
  for (const f of ["index.html", "apply.html", "carmnotes.html", "privacy.html"]) assert.match(read(f), /<script src="assets\/navmenu\.js\?v=[0-9a-f]{8}"><\/script>/, f);
  const index = read("index.html");
  assert.ok(index.indexOf("assets/navmenu.js") < index.indexOf("assets/app.js"), "navmenu.js first");
});

test("Members | Join sit beside search on every page, and Members is no longer in the menu bar", () => {
  for (const f of ["index.html", "apply.html", "carmnotes.html", "privacy.html"]) {
    const html = read(f);
    const pair = html.match(/<div class="mast-tools">\s*<nav class="mast-links"[^>]*>([\s\S]*?)<\/nav>/);
    assert.ok(pair, `${f}: the pair is the first thing in the masthead tools`);
    const links = [...pair[1].matchAll(/<a [^>]*href="([^"]+)"[^>]*>([^<]+)<\/a>/g)].map((m) => [m[2], target(m[1])]);
    assert.deepEqual(links, [["Members", "members"], ["Join", "apply"]], f);
  }
  assert.match(read("apply.html"), /class="mast-link mast-join active"[^>]*aria-current="page"/, "the Join page marks Join");
  for (const n of hubMenu()) assert.notEqual(n.to, "members");
});

test("every public page links the privacy page from its footer", () => {
  for (const f of ["index.html", "apply.html", "carmnotes.html", "admin.html", "privacy.html"]) {
    const foot = read(f).match(/<footer class="foot">([\s\S]*?)<\/footer>/);
    assert.ok(foot, `${f} has a footer`);
    assert.match(foot[1], /<a href="privacy"[^>]*>Privacy and cookies<\/a>/, f);
  }
});
