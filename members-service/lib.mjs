// Dynalytics membership: the parts that need no network or server, so they can be
// tested on their own. server.mjs wires them to HTTP.
//
//   validateApplication  what an applicant may submit, and the errors they see
//   isOrcid              ORCID iD format and its ISO 7064 11,2 check digit
//   sign / unsign        HMAC-signed cookie values (the ORCID session, the OAuth state)
//   decodePhoto          a JPEG data URL: type, size and dimensions checked
//   fromOrcidRecord      name and affiliations from a public ORCID v3.0 record
//   Store                members.json + photos/, written atomically, one write at a time
//   loadJson, queuedWriter  the read and write both stores use (atomic, undone when a write fails)
//   adminOrcids, Activity   who may sign in to the admin page; who did what (activity.json)
import { createHmac, timingSafeEqual, createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { writeFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";

export const LIMITS = {
  name: [2, 100], affiliation: [2, 160], role: [0, 100], bio: [50, 600],
  website: [0, 200], email: [1, 200],
  photoBytes: 450 * 1024, photoMin: 160, photoMax: 2048
};

/* ---------- ORCID iD ---------- */

// 0000-0002-1825-0097: four groups of four, the last character a check digit (0-9 or X).
export function isOrcid(id) {
  if (typeof id !== "string" || !/^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/.test(id)) return false;
  const digits = id.replace(/-/g, "");
  const total = [...digits.slice(0, 15)].reduce((t, d) => (t + Number(d)) * 2, 0);
  const check = (12 - (total % 11)) % 11;
  return digits[15] === (check === 10 ? "X" : String(check));
}

/* ---------- signed values (cookies) ---------- */

const b64url = (buf) => Buffer.from(buf).toString("base64url");

export function sign(payload, secret) {
  const body = b64url(JSON.stringify(payload));
  const mac = createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${mac}`;
}

// The payload, or null when the value was altered, signed with another secret or has expired (`exp`, ms).
export function unsign(value, secret, now = Date.now()) {
  if (typeof value !== "string" || !value.includes(".")) return null;
  const [body, mac] = value.split(".", 2);
  // compare the signature as written, not decoded: base64url decoding ignores the spare bits
  // of the last character, so a decoded comparison accepts more than one spelling of a cookie
  const want = Buffer.from(createHmac("sha256", secret).update(body).digest("base64url"));
  const got = Buffer.from(mac);
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  let payload;
  try { payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")); } catch { return null; }
  if (!payload || typeof payload !== "object") return null;
  if (typeof payload.exp === "number" && payload.exp < now) return null;
  return payload;
}

export const randomToken = (bytes = 24) => randomBytes(bytes).toString("base64url");

// The first value of each name: browsers send the cookie with the longest path first, so a cookie of the
// same name for a wider path (another service on the same host: cookies ignore ports) never wins.
export function parseCookies(header) {
  const out = {};
  String(header || "").split(";").forEach((part) => {
    const i = part.indexOf("=");
    const name = i > 0 ? part.slice(0, i).trim() : "";
    if (name && !(name in out)) {
      try { out[name] = decodeURIComponent(part.slice(i + 1).trim()); } catch { out[name] = ""; }
    }
  });
  return out;
}

/* ---------- the application ---------- */

// Text as typed, without control characters; newlines kept only where `multiline`.
function clean(value, multiline = false) {
  if (value == null) return "";
  const s = String(value).normalize("NFC");
  const stripped = multiline ? s.replace(/\r\n?/g, "\n").replace(/[^\P{Cc}\n]/gu, "") : s.replace(/\p{Cc}/gu, " ");
  return (multiline ? stripped.replace(/\n{3,}/g, "\n\n") : stripped.replace(/\s+/g, " ")).trim();
}

const LABEL = { name: "Name", affiliation: "Affiliation", role: "Position", bio: "Short bio", website: "Website", email: "Email" };

// { ok: true, entry, email } or { ok: false, errors: { field: message } }.
// `hasPhoto`: an earlier submission's photo can be kept, so a new one is optional.
export function validateApplication(input, { hasPhoto = false } = {}) {
  const src = input && typeof input === "object" ? input : {};
  const v = {
    name: clean(src.name), affiliation: clean(src.affiliation), role: clean(src.role),
    bio: clean(src.bio, true), website: clean(src.website), email: clean(src.email)
  };
  const errors = {};
  for (const [field, [min, max]] of Object.entries(LIMITS).filter(([k]) => k in LABEL)) {
    const n = [...v[field]].length;
    if (min > 0 && n === 0) errors[field] = `${LABEL[field]} is required.`;
    else if (n > 0 && n < min) errors[field] = `${LABEL[field]} needs at least ${min} characters (now ${n}).`;
    else if (n > max) errors[field] = `${LABEL[field]} can have at most ${max} characters (now ${n}).`;
  }
  if (v.website && !errors.website) {
    let url = null;
    try { url = new URL(v.website); } catch { /* reported below */ }
    if (!url || !/^https?:$/.test(url.protocol) || !url.hostname.includes(".")) errors.website = "Website must be a full address starting with https://.";
    else v.website = url.href;
  }
  if (v.email && !errors.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.email)) errors.email = "Email does not look like an address.";
  if (src.consent !== true) errors.consent = "Please agree to your entry being shown publicly.";
  if (!src.photo && !hasPhoto) errors.photo = "Please add a photo.";
  if (Object.keys(errors).length) return { ok: false, errors };
  const { email, ...entry } = v;
  return { ok: true, entry, email };
}

/* ---------- photo ---------- */

// The page crops and re-encodes every photo to a JPEG in the browser (which also drops
// its EXIF data, location included); the server accepts nothing else.
export function decodePhoto(dataUrl) {
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ""));
  if (!m) return { ok: false, error: "The photo must be a JPEG image." };
  const buf = Buffer.from(m[1], "base64");
  if (buf.length > LIMITS.photoBytes) return { ok: false, error: `The photo is too large (${Math.round(buf.length / 1024)} KB; at most ${LIMITS.photoBytes / 1024} KB).` };
  const size = jpegSize(buf);
  if (!size) return { ok: false, error: "The photo is not a readable JPEG image." };
  const { width, height } = size;
  if (Math.min(width, height) < LIMITS.photoMin || Math.max(width, height) > LIMITS.photoMax) {
    return { ok: false, error: `The photo must be between ${LIMITS.photoMin} and ${LIMITS.photoMax} pixels on each side (it is ${width}×${height}).` };
  }
  return { ok: true, buf, width, height, hash: createHash("sha256").update(buf).digest("hex").slice(0, 12) };
}

// Width and height from the first start-of-frame marker, or null when the bytes are not a JPEG.
export function jpegSize(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) return null;
    const marker = buf[i + 1];
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { i += 2; continue; }
    const len = buf.readUInt16BE(i + 2);
    const isFrame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (isFrame) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    i += 2 + len;
  }
  return null;
}

/* ---------- ORCID public record ---------- */

const val = (o) => (o && typeof o === "object" ? o.value : undefined);

// { name, affiliations: [{ organization, role, department, current }] } from GET /v3.0/{id}/record.
// Current employments first, then past ones; an employment with no end date is current.
export function fromOrcidRecord(record) {
  const person = record?.person?.name || {};
  const name = clean(val(person["credit-name"]) || [val(person["given-names"]), val(person["family-name"])].filter(Boolean).join(" "));
  const groups = record?.["activities-summary"]?.employments?.["affiliation-group"] || [];
  const seen = new Set();
  const affiliations = groups
    .flatMap((g) => (g.summaries || []).map((s) => s["employment-summary"]).filter(Boolean))
    .map((s) => ({
      organization: clean(s.organization?.name), role: clean(s["role-title"]), department: clean(s["department-name"]),
      current: !s["end-date"]
    }))
    .filter((a) => a.organization && !seen.has(a.organization + "|" + a.role) && seen.add(a.organization + "|" + a.role))
    .sort((a, b) => Number(b.current) - Number(a.current));
  // the public record lists an email only when its owner made it public: the primary one first, then a verified one
  const emails = (record?.person?.emails?.email || []).filter((e) => isEmail(clean(e?.email)));
  const best = emails.find((e) => e.primary) || emails.find((e) => e.verified) || emails[0];
  return { name, affiliations, email: best ? clean(best.email) : "" };
}

/* ---------- JSON files ---------- */

// The parsed file, or `empty` when there is none. A file that does not parse stops the service with
// a message saying where the copy is: writes are atomic, so only a damaged disk or a hand edit does this.
// (No older copy is kept beside it: a withdrawn application must be gone at once.)
export function loadJson(file, empty) {
  if (!existsSync(file)) return empty;
  try { return JSON.parse(readFileSync(file, "utf8")); } catch (e) {
    throw new Error(`${file} does not parse (${e.message}): restore it from the nightly backup (backup-to-disk.sh config)`);
  }
}

// Runs `fn(data)` and writes `data` to `file`, one change at a time, as one serialised queue.
// The write is atomic (a temporary file, then rename). When `fn` or the write fails, `data` is put
// back as it was, so memory never runs ahead of the disk. `after` runs once the file is written.
export function queuedWriter(owner, file, getData, setData) {
  return (fn, after) => {
    const run = owner.queue.then(async () => {
      const before = JSON.stringify(getData());
      let result;
      try {
        result = await fn();
        const tmp = `${file}.${process.pid}.tmp`;
        await writeFile(tmp, JSON.stringify(getData(), null, 1));
        await rename(tmp, file);
      } catch (e) {
        setData(JSON.parse(before));
        throw e;
      }
      if (after) await after();
      return result;
    });
    owner.queue = run.catch(() => {});
    return run;
  };
}

/* ---------- store ---------- */

// members.json holds one record per ORCID iD:
//   { orcid, orcidName, email, consentAt, createdAt, updatedAt,
//     published: Entry|null, publishedAt, pending: Entry|null, submittedAt, rejected: {entry, reason, at}|null }
// Entry = { name, affiliation, role, bio, website, photo }. A change to a published entry waits in
// `pending` while the published one stays on the site, until it is approved.
export class Store {
  constructor(dir) {
    this.dir = dir;
    this.photos = join(dir, "photos");
    mkdirSync(this.photos, { recursive: true });
    this.file = join(dir, "members.json");
    this.data = loadJson(this.file, { version: 1, records: {} });
    if (!this.data.records || typeof this.data.records !== "object") throw new Error(`${this.file}: no records object`);
    this.queue = Promise.resolve();
    this.write = queuedWriter(this, this.file, () => this.data, (d) => { this.data = d; });
  }

  get(orcid) { return this.data.records[orcid] || null; }
  all() { return Object.values(this.data.records); }

  // Runs `fn(records)` and saves, one change at a time, so two requests never interleave a write;
  // a failed write leaves the records as they were.
  change(fn) {
    return this.write(() => fn(this.data.records), () => this.prunePhotos());
  }

  async savePhoto(orcid, photo) {
    const name = `${orcid}-${photo.hash}.jpg`;
    await writeFile(join(this.photos, name), photo.buf);
    return name;
  }

  // Deletes every photo no record refers to (replaced, rejected and removed applications).
  async prunePhotos() {
    const used = new Set(this.all().flatMap((r) => [r.published?.photo, r.pending?.photo, r.rejected?.entry?.photo]).filter(Boolean));
    const stale = readdirSync(this.photos).filter((f) => f.endsWith(".jpg") && !used.has(f));
    // a photo already gone (two prunes racing) is fine; any other failure is reported
    await Promise.all(stale.map((f) => unlink(join(this.photos, f)).catch((e) => { if (e.code !== "ENOENT") throw e; })));
  }

  // What the Members page shows: published entries only, never the email, newest member last.
  publicList() {
    return this.all()
      .filter((r) => r.published)
      .sort((a, b) => String(a.publishedAt).localeCompare(String(b.publishedAt)) || a.orcid.localeCompare(b.orcid))
      .map((r) => ({ orcid: r.orcid, ...r.published, since: String(r.publishedAt).slice(0, 10) }));
  }
}

/* ---------- newsletter subscribers ---------- */

const EMAIL_RE = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/;
export const isEmail = (s) => typeof s === "string" && s.length <= 200 && EMAIL_RE.test(s);

// Every address in a pasted text (an export from another newsletter service, one per line, with
// names or quotes around them), each once, in the order found.
export function emailsIn(text) {
  const found = String(text || "").match(/[^\s@,;<>"'()[\]]+@[^\s@,;<>"'()[\]]+\.[^\s@,;<>"'()[\].]+/g) || [];
  const seen = new Set();
  return found.filter((e) => isEmail(e) && !seen.has(e.toLowerCase()) && seen.add(e.toLowerCase()));
}

// subscribers.json: { version, subscribers: { <lowercase email>: { email, at, source } } }.
// The owner sends the newsletter; this only keeps the list.
export class Subscribers {
  constructor(dir) {
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, "subscribers.json");
    this.data = loadJson(this.file, { version: 1, subscribers: {} });
    if (!this.data.subscribers || typeof this.data.subscribers !== "object") throw new Error(`${this.file}: no subscribers object`);
    this.queue = Promise.resolve();
    this.write = queuedWriter(this, this.file, () => this.data, (d) => { this.data = d; });
  }

  change(fn) {
    return this.write(() => fn(this.data.subscribers));
  }

  // { added: true } for a new address; an address already on the list (any case) is kept as it was.
  async add(email, source, now = new Date().toISOString()) {
    const e = String(email).trim();
    if (!isEmail(e)) throw new Error(`not an email address: ${e}`);
    return this.change((subs) => {
      const key = e.toLowerCase();
      if (subs[key]) return { added: false };
      subs[key] = { email: e, at: now, source };
      return { added: true };
    });
  }

  remove(email) {
    const key = String(email || "").trim().toLowerCase();
    return this.change((subs) => { const had = Boolean(subs[key]); delete subs[key]; return { removed: had }; });
  }

  // Adds every address in `text`: { added, already, found }.
  importText(text, now = new Date().toISOString()) {
    const emails = emailsIn(text);
    return this.change((subs) => {
      let added = 0;
      emails.forEach((e) => { const key = e.toLowerCase(); if (!subs[key]) { subs[key] = { email: e, at: now, source: "import" }; added++; } });
      return { found: emails.length, added, already: emails.length - added };
    });
  }

  // Oldest first, ties by address, so the list and the pasted line read the same every time.
  list() {
    return Object.values(this.data.subscribers).sort((a, b) => String(a.at).localeCompare(String(b.at)) || a.email.localeCompare(b.email));
  }

  // "a@x.org, b@y.org": ready to paste into an email's Bcc field.
  line() { return this.list().map((s) => s.email).join(", "); }
}

/* ---------- admins and the activity log ---------- */

// MEMBERS_ADMIN_ORCIDS: the ORCID iDs that may sign in to the admin page, separated by commas or
// spaces. A malformed iD stops the service, so a typo never silently locks an admin out.
export function adminOrcids(text) {
  const ids = String(text || "").split(/[\s,]+/).filter(Boolean);
  const bad = ids.filter((id) => !isOrcid(id));
  if (bad.length) throw new Error(`MEMBERS_ADMIN_ORCIDS: not an ORCID iD: ${bad.join(", ")}`);
  return [...new Set(ids)];
}

// activity.json: { version, events: [Event], signedOutAt: { <admin orcid>: ms } }, newest event last.
//   Event = { at, action, by: Person, about?: Person, note? }   Person = { orcid?, name }
// Who did what: admins' sign-ins and reviews, applicants' submissions, newsletter joins and leaves
// (never the address). `forget(orcid)` takes a person's iD and name out of every event when their
// record is deleted, so "withdraw deletes at once" holds for the log too. The newest MAX are kept.
export const REMOVED = { name: "a removed applicant" };
export class Activity {
  static MAX = 5000;
  constructor(dir) {
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, "activity.json");
    this.data = loadJson(this.file, { version: 1, events: [], signedOutAt: {} });
    if (!Array.isArray(this.data.events)) throw new Error(`${this.file}: no events list`);
    this.data.signedOutAt ||= {};
    this.queue = Promise.resolve();
    this.write = queuedWriter(this, this.file, () => this.data, (d) => { this.data = d; });
  }

  record(action, by, about = null, note = "", now = new Date().toISOString()) {
    const person = (p) => (p ? (p.orcid ? { orcid: p.orcid, name: String(p.name || "") } : { name: String(p.name || "") }) : null);
    const event = { at: now, action, by: person(by), ...(about ? { about: person(about) } : {}), ...(note ? { note: String(note).slice(0, 300) } : {}) };
    return this.write(() => {
      this.data.events.push(event);
      if (this.data.events.length > Activity.MAX) this.data.events.splice(0, this.data.events.length - Activity.MAX);
      return event;
    });
  }

  // Newest first.
  list(limit = 500) { return this.data.events.slice(-limit).reverse(); }

  forget(orcid) {
    return this.write(() => {
      for (const e of this.data.events) {
        if (e.by?.orcid === orcid) e.by = { ...REMOVED };
        if (e.about?.orcid === orcid) e.about = { ...REMOVED };
      }
    });
  }

  signedOutAt(orcid) { return this.data.signedOutAt[orcid] || 0; }
  signOut(orcid, at) { return this.write(() => { this.data.signedOutAt[orcid] = at; }); }
}
