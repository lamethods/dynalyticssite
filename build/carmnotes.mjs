#!/usr/bin/env node
/* carmnotes.mjs — render the CarmNotes page from the CarmNote Store.

   The store (carmstore.lacarm.com) is the source of truth for which notes
   exist, their latest release and their links. This script reads its public
   catalogue and writes static cards into carmnotes.html between
     <!-- carmnotes:start -->  …  <!-- carmnotes:end -->
   so the page needs no runtime fetch, works without JavaScript, and is indexed.

   Usage:  node build/carmnotes.mjs           (fetches the live catalogue)
           node build/carmnotes.mjs file.json (renders from a saved catalogue)
   Fails loudly — non-zero exit — if the catalogue cannot be read or is empty;
   the page is never rewritten with a partial list. */

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

export const STORE = "https://carmstore.lacarm.com";
const START = "<!-- carmnotes:start -->";
const END = "<!-- carmnotes:end -->";

const PRIVACY = {
  offline: "Offline",
  "byo-key": "With your AI model"
};

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function fmtDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso ?? ""));
  return m ? `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}` : "";
}

/** Latest non-yanked release with at least one available file (newest `released` wins). */
export function latestRelease(versions) {
  const live = (versions ?? []).filter((v) => !v.yanked && (v.files ?? []).some((f) => f.available));
  live.sort((a, b) => String(b.released).localeCompare(String(a.released)));
  return live[0] ?? null;
}

/** Store catalogue → [{ id, name, blurb, notes: [...] }] in the store's own category order. */
export function toModel(catalogue) {
  if (!catalogue || !Array.isArray(catalogue.notes) || catalogue.notes.length === 0) {
    throw new Error("CarmNote Store catalogue has no notes");
  }
  const notes = catalogue.notes.map((n) => {
    if (!n.id || !n.name || !n.collection) throw new Error(`note without id/name/collection: ${JSON.stringify(n).slice(0, 80)}`);
    const c = n.content ?? {};
    const links = Array.isArray(c.links) ? c.links : [];
    const find = (re) => links.find((l) => re.test(l.label ?? ""))?.url ?? null;
    const rel = latestRelease(n.versions);
    return {
      id: n.id,
      name: n.name,
      collection: n.collection,
      tagline: n.tagline ?? "",
      summary: n.summary ?? "",
      privacy: PRIVACY[n.privacy] ?? null,
      version: rel?.version ?? null,
      released: rel?.released ?? null,
      open: c.run_online ?? c.lacarm_page ?? null,
      docs: find(/documentation/i),
      page: c.run_online && c.lacarm_page && !/\/handai\/$/.test(c.lacarm_page) ? c.lacarm_page : null,
      releases: find(/^release repository$/i),
      store: `${STORE}/#/note/${encodeURIComponent(n.id)}`
    };
  });
  const cats = (catalogue.categories ?? []).slice().sort((a, b) => (a.position ?? 99) - (b.position ?? 99));
  const groups = cats
    .map((cat) => ({
      id: cat.id,
      name: cat.name,
      blurb: cat.blurb ?? "",
      notes: notes
        .filter((n) => n.collection === cat.id)
        // newest release first; name breaks ties so the order is deterministic
        .sort((a, b) => String(b.released ?? "").localeCompare(String(a.released ?? "")) || a.name.localeCompare(b.name))
    }))
    .filter((g) => g.notes.length > 0);
  const placed = new Set(groups.flatMap((g) => g.notes.map((n) => n.id)));
  const orphans = notes.filter((n) => !placed.has(n.id));
  if (orphans.length) throw new Error(`notes in no store category: ${orphans.map((n) => n.id).join(", ")}`);
  return groups;
}

function link(href, label, primary) {
  if (!href) return "";
  return `<a class="carm-link${primary ? " primary" : ""}" href="${esc(href)}">${esc(label)}&nbsp;↗</a>`;
}

/** One note = one row: identity | description + links | release facts. */
function row(n) {
  const short = n.name.replace(/^CarmNote\s+/, "");
  return `
          <li class="carm-row" id="note-${esc(n.id)}">
            <div class="carm-id">
              <h3>${esc(short)}</h3>
              <p>${esc(n.tagline)}</p>
            </div>
            <div class="carm-body">
              <p class="carm-desc">${esc(n.summary)}</p>
              <div class="carm-links">${[
                link(n.open, "Open notebook", true),
                link(n.store, "Download"),
                link(n.docs, "Documentation"),
                link(n.page, "About"),
                link(n.releases, "Releases")
              ].filter(Boolean).join("")}</div>
            </div>
            <dl class="carm-meta">
              ${n.version ? `<div><dt>Version</dt><dd>${esc(n.version)}</dd></div>` : ""}
              ${n.released ? `<div><dt>Released</dt><dd>${esc(fmtDate(n.released))}</dd></div>` : ""}
              ${n.privacy ? `<div><dt>Runs</dt><dd>${esc(n.privacy)}</dd></div>` : ""}
            </dl>
          </li>`;
}

export function renderBlock(groups) {
  return groups
    .map((g) => `
      <section class="carm-section" id="${esc(g.id)}" aria-labelledby="${esc(g.id)}-heading">
        <div class="carm-section-head">
          <h2 id="${esc(g.id)}-heading">${esc(g.name.replace(/^CarmNote\s+/, ""))} <span class="carm-count">${g.notes.length}</span></h2>
          <p>${esc(g.blurb)}</p>
        </div>
        <ol class="carm-list">${g.notes.map(row).join("\n")}
        </ol>
      </section>`)
    .join("\n");
}

/** Replace the marked region of `html` with `block`. Throws if the markers are missing or out of order. */
export function inject(html, block) {
  const a = html.indexOf(START);
  const b = html.indexOf(END);
  if (a < 0 || b < 0 || b < a) throw new Error("carmnotes.html is missing the carmnotes:start/end markers");
  return html.slice(0, a + START.length) + "\n" + block + "\n      " + html.slice(b);
}

async function readCatalogue(arg) {
  if (arg) return JSON.parse(readFileSync(arg, "utf8"));
  const res = await fetch(`${STORE}/api/catalogue`, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`GET ${STORE}/api/catalogue → HTTP ${res.status}`);
  return res.json();
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const page = join(root, "carmnotes.html");
  try {
    const groups = toModel(await readCatalogue(process.argv[2]));
    const before = readFileSync(page, "utf8");
    const after = inject(before, renderBlock(groups));
    if (after !== before) writeFileSync(page, after);
    const total = groups.reduce((s, g) => s + g.notes.length, 0);
    console.log(`carmnotes.html: ${total} notes in ${groups.length} collections (${groups.map((g) => `${g.id} ${g.notes.length}`).join(", ")})${after === before ? " — unchanged" : ""}`);
  } catch (err) {
    console.error(`carmnotes: ${err.message}`);
    process.exit(1);
  }
}
