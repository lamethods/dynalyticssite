// News items: a card opens the item's page, and an item may carry extra links
// (`more: [{ label, url }]` in sources.json) shown under its text, e.g. a submission page.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { newsEntries } from "../build/curated.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => readFileSync(join(root, f), "utf8");

test("newsEntries: extra links are kept in order and join links for the link check", () => {
  const [e] = newsEntries([{ date: "2026-12-06", tag: "Workshop", title: "W", blurb: "b", url: "https://w.example/",
    more: [{ label: "Submit", url: "https://s.example/" }, { label: "Programme", url: "https://p.example/" }] }]);
  assert.deepEqual(e.more, [{ label: "Submit", url: "https://s.example/" }, { label: "Programme", url: "https://p.example/" }]);
  assert.deepEqual(e.links, { read: "https://w.example/", more1: "https://s.example/", more2: "https://p.example/" });
});

test("newsEntries: an item without extra links builds as before", () => {
  const [e] = newsEntries([{ date: "2026-01-01", title: "T", blurb: "b", url: "https://t.example/" }]);
  assert.equal("more" in e, false);
  assert.deepEqual(e.links, { read: "https://t.example/" });
  assert.equal(e.id, "news::1");
});

test("every extra link in sources.json has a label and an http(s) address, and reaches the built catalog", () => {
  const src = JSON.parse(read("build/sources.json"));
  const cat = JSON.parse(read("catalog.json"));
  const built = cat.entries.filter((e) => e.type === "news");
  assert.equal(built.length, src.news.length);
  src.news.forEach((n, i) => {
    for (const m of n.more || []) {
      assert.ok(m.label && /^https?:\/\//.test(m.url), `${n.title}: ${JSON.stringify(m)}`);
    }
    assert.deepEqual(built[i].more, n.more, n.title);
  });
  assert.ok(read("assets/catalog.js").includes("easychair.org/conferences?conf=tna27"), "the site's catalog has the EasyChair link");
});

test("the news card is a div whose title is the link, so the extra links are never nested in a link", () => {
  const app = read("assets/app.js");
  const body = app.slice(app.indexOf("function renderNews"), app.indexOf("function newsletterBlock"));
  assert.match(body, /el\("div", "news-item"\)/);
  assert.doesNotMatch(body, /el\("a", "news-item"\)/);
  assert.match(body, /class="news-title news-link" href="' \+ esc\(e\.url\)/);
  assert.match(body, /'<div class="news-more">'/);
  const css = read("assets/style.css");
  assert.match(css, /\.news-link::after \{[^}]*position: absolute; inset: 0;/);
  assert.match(css, /\.news-more \{[^}]*position: relative; z-index: 1;/);
});
