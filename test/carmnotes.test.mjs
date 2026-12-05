// Tests for the CarmNotes page generator (build/carmnotes.mjs).  `npm test`
//
// The generator is exercised on a small synthetic store catalogue shaped like
// GET https://carmstore.lacarm.com/api/catalogue, and the committed page is
// checked for the invariants the generator promises.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { latestRelease, toModel, renderBlock, inject } from "../build/carmnotes.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const file = (available = true) => ({ variant: "min", available });
const note = (over) => ({
  id: "x", name: "CarmNote X", collection: "analytics", tagline: "t", summary: "s",
  privacy: "offline", versions: [{ version: "1.0.0", released: "2026-01-01", yanked: false, files: [file()] }],
  content: { lacarm_page: "https://lacarm.com/CarmNote/x/", links: [] },
  ...over
});
const catalogue = (notes) => ({
  categories: [
    { id: "handai", name: "CarmNote AI notes", blurb: "AI", position: 2 },
    { id: "analytics", name: "CarmNote Analytics", blurb: "Analytics", position: 1 },
    { id: "community", name: "Community", blurb: "", position: 3 }
  ],
  notes
});

test("latestRelease skips yanked and file-less releases and takes the newest date", () => {
  const rel = latestRelease([
    { version: "3.0.0", released: "2026-03-01", yanked: true, files: [file()] },
    { version: "2.1.0", released: "2026-02-01", yanked: false, files: [file(false)] },
    { version: "1.0.0", released: "2026-01-01", yanked: false, files: [file()] },
    { version: "2.0.0", released: "2026-01-15", yanked: false, files: [file()] }
  ]);
  assert.equal(rel.version, "2.0.0");
  assert.equal(latestRelease([]), null);
});

test("toModel refuses an empty catalogue and notes outside every category", () => {
  assert.throws(() => toModel({ notes: [] }), /no notes/);
  assert.throws(() => toModel(null), /no notes/);
  assert.throws(() => toModel(catalogue([note({ collection: "nowhere" })])), /no store category: x/);
});

test("collections follow the store's position order; empty ones are dropped", () => {
  const groups = toModel(catalogue([
    note({ id: "a", collection: "handai", privacy: "byo-key" }),
    note({ id: "b", collection: "analytics" })
  ]));
  assert.deepEqual(groups.map((g) => g.id), ["analytics", "handai"]);
});

test("notes are ordered newest release first, ties by name (order-invariant)", () => {
  const notes = [
    note({ id: "old", name: "CarmNote B", versions: [{ version: "1", released: "2026-01-01", files: [file()] }] }),
    note({ id: "new", name: "CarmNote Z", versions: [{ version: "1", released: "2026-05-01", files: [file()] }] }),
    note({ id: "tie", name: "CarmNote A", versions: [{ version: "1", released: "2026-01-01", files: [file()] }] })
  ];
  const ids = (ns) => toModel(catalogue(ns))[0].notes.map((n) => n.id);
  assert.deepEqual(ids(notes), ["new", "tie", "old"]);
  assert.deepEqual(ids(notes.slice().reverse()), ["new", "tie", "old"]);
});

test("links come from the store: run_online opens, release repo only when listed", () => {
  const [g] = toModel(catalogue([
    note({ id: "ai", collection: "handai", content: {
      run_online: "https://lacarm.com/n/ai.html", lacarm_page: "https://lacarm.com/CarmNote/handai/ai/", links: [] } }),
    note({ id: "scr", collection: "handai", content: {
      run_online: "https://lacarm.com/n/scr.html", lacarm_page: "https://lacarm.com/CarmNote/handai/", links: [] } }),
    note({ id: "tna", content: { lacarm_page: "https://lacarm.com/CarmNote/tna/", links: [
      { label: "Documentation on lacarm.com", url: "https://lacarm.com/CarmNote/tna/docs/" },
      { label: "Release repository", url: "https://github.com/mohsaqr/CarmNote-TNA" }] } })
  ])).slice(-1);
  const by = Object.fromEntries(g.notes.map((n) => [n.id, n]));
  assert.equal(by.ai.open, "https://lacarm.com/n/ai.html");
  assert.equal(by.ai.page, "https://lacarm.com/CarmNote/handai/ai/");
  assert.equal(by.scr.page, null, "the generic AI-notes index is not a per-note page");
  assert.equal(by.ai.releases, null);
  const [a] = toModel(catalogue([note({ id: "tna", content: { lacarm_page: "https://lacarm.com/CarmNote/tna/", links: [
    { label: "Documentation on lacarm.com", url: "https://lacarm.com/CarmNote/tna/docs/" },
    { label: "Release repository", url: "https://github.com/mohsaqr/CarmNote-TNA" }] } })]));
  assert.equal(a.notes[0].open, "https://lacarm.com/CarmNote/tna/");
  assert.equal(a.notes[0].docs, "https://lacarm.com/CarmNote/tna/docs/");
  assert.equal(a.notes[0].releases, "https://github.com/mohsaqr/CarmNote-TNA");
  assert.equal(a.notes[0].store, "https://carmstore.lacarm.com/#/note/tna");
});

test("rendered cards escape store text", () => {
  const html = renderBlock(toModel(catalogue([note({ tagline: '<img src=x onerror="1">', summary: "a & b" })])));
  assert.ok(!html.includes("<img"));
  assert.ok(html.includes("&lt;img src=x onerror=&quot;1&quot;&gt;"));
  assert.ok(html.includes("a &amp; b"));
});

test("inject replaces only the marked region, is idempotent, and refuses a page without markers", () => {
  const page = "<main>A<!-- carmnotes:start -->old<!-- carmnotes:end -->B</main>";
  const once = inject(page, "NEW");
  assert.ok(once.startsWith("<main>A<!-- carmnotes:start -->") && once.endsWith("<!-- carmnotes:end -->B</main>"));
  assert.ok(once.includes("NEW") && !once.includes("old"));
  assert.equal(inject(once, "NEW"), once);
  assert.throws(() => inject("<main></main>", "x"), /markers/);
});

test("committed carmnotes.html: one row per id, every row opens a notebook, links to the store and shows a release", () => {
  const html = readFileSync(join(root, "carmnotes.html"), "utf8");
  const region = html.slice(html.indexOf("<!-- carmnotes:start -->"), html.indexOf("<!-- carmnotes:end -->"));
  const cards = region.split('<li class="carm-row"').slice(1);
  assert.ok(cards.length >= 3, `expected generated rows, found ${cards.length}`);
  const ids = cards.map((c) => /id="note-([a-z0-9-]+)"/.exec(c)[1]);
  assert.equal(new Set(ids).size, ids.length, "duplicate note ids");
  for (const c of cards) {
    assert.match(c, /class="carm-link primary" href="https:\/\/[^"]+">Open notebook/);
    assert.match(c, /href="https:\/\/carmstore\.lacarm\.com\/#\/note\/[a-z0-9-]+">Download/);
    assert.match(c, /<dt>Version<\/dt><dd>\d+\.\d+/, "row shows a version");
    assert.match(c, /<dt>Released<\/dt><dd>\d{1,2} [A-Z][a-z]{2} \d{4}</, "row shows a release date");
  }
});
