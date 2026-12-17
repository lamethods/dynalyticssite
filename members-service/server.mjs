#!/usr/bin/env node
// Dynalytics membership service. No dependencies (Node built-ins only).
//
// Two listeners:
//   public  (MEMBERS_PORT, behind nginx at https://pak.dynasite.org/members/)
//     GET    /members/api/members          approved members, for the Members page (CORS *)
//     GET    /members/photos/<file>.jpg    member photos
//     GET    /members/api/orcid/start      → Sign in with ORCID
//     GET    /members/api/orcid/callback   ← ORCID; sets the session, back to the Apply page
//     GET    /members/api/me               the signed-in applicant and their application (the Apply page only)
//     POST   /members/api/application      submit or change an application (waits for review)
//     DELETE /members/api/application      withdraw: the record and its photos are deleted
//     POST   /members/api/signout          ends this session, and every earlier one of the same applicant
//     POST   /members/api/subscribe        newsletter: { email } emails a confirmation link; { token } (from
//                                          that link, via the Join page's button) adds the address
//     POST   /members/api/unsubscribe      newsletter: { email } emails a removal link to a listed address;
//                                          { token } removes it. Without SMTP settings both act at once.
//     GET    /members/api/orcid/start?for=admin   → ORCID sign-in for the admin page (dynasite.org/admin);
//                                          only the iDs in MEMBERS_ADMIN_ORCIDS get an admin session
//     *      /members/api/admin/…          the admin API (below), for the admin page on dynasite.org only
//   admin API (one handler, `adminApi`, for both ways in; every change is recorded in activity.json
//   with the name of the admin who made it)
//     GET  me · records · subscribers · activity;  POST records/<iD>/approve|reject|unpublish,
//     subscribers/import, signout;  DELETE records/<iD>, subscribers?email=
//   tunnel  (MEMBERS_ADMIN_PORT, 127.0.0.1 only, never proxied: reached by an SSH tunnel; the fallback)
//     GET  /?token=…   the same admin page;  /api/admin/…  the admin API, as "SSH tunnel (token)"
//     POST /api/mail-test { to }   sends a test email (used by set-smtp.sh)
//
// Configuration (environment; on the server /etc/dynasite-members.env, see README.md).
import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { timingSafeEqual } from "node:crypto";
import {
  Store, Subscribers, Activity, REMOVED, adminOrcids, isOrcid, isEmail, sign, unsign, randomToken, parseCookies, validateApplication, decodePhoto, fromOrcidRecord
} from "./lib.mjs";
import { mailConfigFromEnv, sendMail } from "./smtp.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SESSION_MS = 2 * 60 * 60 * 1000;
const ADMIN_SESSION_MS = 8 * 60 * 60 * 1000;
const TUNNEL = { name: "SSH tunnel (token)" }; // who acts through the tunnel: the token names nobody
const VISITOR = { name: "a visitor" };          // a newsletter reader: never their address
const STATE_MS = 10 * 60 * 1000;
const BODY_LIMIT = 1024 * 1024;
const LINK_MS = 7 * 24 * 60 * 60 * 1000; // newsletter confirmation and removal links

export function configFromEnv(env = process.env) {
  const siteOrigin = env.MEMBERS_SITE_ORIGIN || "https://dynasite.org";
  return {
    port: Number(env.MEMBERS_PORT || 4060),
    adminPort: Number(env.MEMBERS_ADMIN_PORT || 4061),
    dataDir: env.MEMBERS_DATA || join(HERE, "..", ".members-data"),
    publicOrigin: env.MEMBERS_PUBLIC_ORIGIN || "https://pak.dynasite.org",
    siteOrigin,
    applyUrl: env.MEMBERS_APPLY_URL || `${siteOrigin}/apply`,
    adminUrl: env.MEMBERS_ADMIN_URL || `${siteOrigin}/admin`,
    adminOrcids: adminOrcids(env.MEMBERS_ADMIN_ORCIDS), // who may sign in to the admin page
    // origins allowed to call the signed-in endpoints (the Apply page); comma-separated extras for local work
    origins: [siteOrigin, "https://www.dynasite.org", ...String(env.MEMBERS_EXTRA_ORIGINS || "").split(",")].map((s) => s.trim()).filter(Boolean),
    orcidBase: env.ORCID_BASE || "https://orcid.org",
    orcidApi: env.ORCID_API || "https://pub.orcid.org/v3.0",
    orcidClientId: env.ORCID_CLIENT_ID || "",
    orcidClientSecret: env.ORCID_CLIENT_SECRET || "",
    sessionSecret: env.MEMBERS_SESSION_SECRET || "",
    adminToken: env.MEMBERS_ADMIN_TOKEN || "",
    mail: mailConfigFromEnv(env) // null: no SMTP settings, the newsletter acts without emails
  };
}

// What the forms say after an email has gone out, and the two emails themselves.
const SENT = {
  confirm: "Almost done: a confirmation link is on its way to that address. Open it within 7 days to join the list.",
  remove: "If that address is on the list, a link to unsubscribe has been sent to it. Open it within 7 days."
};
const confirmMail = (link) => ({
  subject: "Confirm your Dynalytics newsletter subscription",
  text: `Hello,\n\nThis address was entered to receive the Dynalytics newsletter. To confirm, open this link and press Confirm:\n\n${link}\n\nThe link works for 7 days. An address joins the list only once it is confirmed, so if you did not ask for this, simply ignore this email.\n\nDynalytics\nhttps://dynasite.org\n`
});
const removeMail = (link) => ({
  subject: "Unsubscribe from the Dynalytics newsletter",
  text: `Hello,\n\nThis address was entered to leave the Dynalytics newsletter. To unsubscribe, open this link and press Unsubscribe:\n\n${link}\n\nThe link works for 7 days. To keep receiving the newsletter, simply ignore this email.\n\nDynalytics\nhttps://dynasite.org\n`
});

export function createMembersService(config, { fetchImpl = fetch, log = console.log, mailer = sendMail } = {}) {
  if (!config.sessionSecret || config.sessionSecret.length < 32) throw new Error("MEMBERS_SESSION_SECRET must be at least 32 characters");
  if (!config.adminToken || config.adminToken.length < 24) throw new Error("MEMBERS_ADMIN_TOKEN must be at least 24 characters");
  const store = new Store(config.dataDir);
  const subscribers = new Subscribers(config.dataDir);
  const activity = new Activity(config.dataDir);
  const admins = new Set(config.adminOrcids || []);
  const secure = config.publicOrigin.startsWith("https:");
  const configured = Boolean(config.orcidClientId && config.orcidClientSecret);
  const mailOn = Boolean(config.mail);
  const redirectUri = `${config.publicOrigin}/members/api/orcid/callback`;
  const profiles = new Map(); // orcid -> { name, affiliations, email, at }: the ORCID record, kept for an hour
  const hits = new Map();     // rate-limit buckets: key -> [timestamps]
  const PROFILE_MS = 60 * 60 * 1000;
  const LONGEST_WINDOW_MS = 60 * 60 * 1000; // the longest window any limit below uses

  // the Apply page address with ?error=<code>, whatever query it already has
  const applyUrlWith = (error) => { const u = new URL(config.applyUrl); u.searchParams.set("error", error); return u.href; };
  const adminUrlWith = (error) => { const u = new URL(config.adminUrl); u.searchParams.set("error", error); return u.href; };

  // Records who did what. The change itself is already saved, so a log that cannot be written is
  // reported in the journal rather than turned into an error for the person who made the change.
  async function remember(action, by, about, note) {
    try { await activity.record(action, by, about, note); } catch (e) { log(`activity log not written (${action}): ${e.message}`); }
  }
  const photoUrl = (file, base = `${config.publicOrigin}/members/photos/`) => (file ? base + file : null);
  const withPhotoUrl = (entry, base) => (entry ? { ...entry, photo: photoUrl(entry.photo, base) } : null);

  // Drops the entries older than `ms` from a Map of { at } or of [timestamps], so it stays small.
  function prune(map, ms, now = Date.now()) {
    for (const [k, v] of map) {
      const last = Array.isArray(v) ? v.at(-1) : v.at;
      if (!(now - last < ms)) map.delete(k);
    }
  }

  function limited(key, max, windowMs) {
    const now = Date.now();
    if (hits.size > 5000) prune(hits, LONGEST_WINDOW_MS, now); // only the buckets no window still needs
    const recent = (hits.get(key) || []).filter((t) => now - t < windowMs);
    recent.push(now);
    hits.set(key, recent);
    return recent.length > max;
  }

  /* ---------- HTTP helpers ---------- */
  const cookie = (name, value, maxAgeS, extra = "") =>
    `${name}=${encodeURIComponent(value)}; Path=/members/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeS}${secure ? "; Secure" : ""}${extra}`;
  // The admin session: sent only to the admin API, and only from dynasite.org itself (SameSite=Strict:
  // never from a page that frames or links to the admin page from elsewhere).
  const adminCookie = (value, maxAgeS) =>
    `dm_admin=${encodeURIComponent(value)}; Path=/members/api/admin/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeS}${secure ? "; Secure" : ""}`;

  function send(res, code, body, headers = {}) {
    res.writeHead(code, { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer", ...headers });
    res.end(body);
  }
  const json = (res, code, obj, headers = {}) => send(res, code, JSON.stringify(obj), { "Content-Type": "application/json; charset=utf-8", ...headers });
  const redirect = (res, location, headers = {}) => send(res, 302, "", { Location: location, ...headers });

  function readJson(req) {
    // Too large: the rest is read and dropped (not the socket cut), so the client still gets the 413.
    const tooLarge = () => Object.assign(new Error("too large"), { status: 413 });
    return new Promise((resolve, reject) => {
      if (Number(req.headers["content-length"]) > BODY_LIMIT) { req.resume(); reject(tooLarge()); return; }
      let size = 0;
      let over = false;
      const chunks = [];
      req.on("data", (c) => {
        if (over) return;
        size += c.length;
        if (size > BODY_LIMIT) { over = true; chunks.length = 0; return; }
        chunks.push(c);
      });
      req.on("end", () => {
        if (over) { reject(tooLarge()); return; }
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); }
        catch { reject(Object.assign(new Error("The request is not valid JSON."), { status: 400 })); }
      });
      req.on("error", reject);
    });
  }

  function corsHeaders(req) {
    const origin = req.headers.origin;
    return origin && config.origins.includes(origin)
      ? { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Credentials": "true", Vary: "Origin" }
      : { Vary: "Origin" };
  }
  const clientIp = (req) => String(req.headers["x-real-ip"] || req.socket.remoteAddress || "?");
  // The signed session, unless its applicant signed out after it was issued (`signedOutAt` on their record).
  const session = (req) => {
    const s = unsign(parseCookies(req.headers.cookie).dm_session, config.sessionSecret);
    if (!s || s.kind || !isOrcid(s.orcid)) return null;
    const out = store.get(s.orcid)?.signedOutAt;
    return out && !(s.iat > out) ? null : s;
  };
  // The admin session: signed as kind "admin", its iD still on the list (taking an iD off the list
  // ends its sessions at once), and issued after that admin last signed out.
  const adminSession = (req) => {
    const s = unsign(parseCookies(req.headers.cookie).dm_admin, config.sessionSecret);
    if (!s || s.kind !== "admin" || !admins.has(s.orcid)) return null;
    return s.iat > activity.signedOutAt(s.orcid) ? s : null;
  };

  async function servePhoto(res, file) {
    if (!/^[\dX-]{19}-[0-9a-f]{12}\.jpg$/.test(file)) return send(res, 404, "Not found");
    try {
      const buf = await readFile(join(store.photos, file));
      send(res, 200, buf, { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=31536000, immutable" });
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
      send(res, 404, "Not found");
    }
  }

  /* ---------- ORCID ---------- */
  async function orcidProfile(orcid, fallbackName = "") {
    const cached = profiles.get(orcid);
    if (cached && Date.now() - cached.at < PROFILE_MS) return cached;
    if (profiles.size > 500) prune(profiles, PROFILE_MS);
    let profile = { name: fallbackName, affiliations: [], email: "", at: Date.now() };
    try {
      const r = await fetchImpl(`${config.orcidApi}/${orcid}/record`, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(10000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const parsed = fromOrcidRecord(await r.json());
      profile = { name: parsed.name || fallbackName, affiliations: parsed.affiliations, email: parsed.email, at: Date.now() };
    } catch (e) {
      // the public record only pre-fills the form; without it the applicant types their affiliation
      log(`orcid record ${orcid} unavailable: ${e.message}`);
    }
    profiles.set(orcid, profile);
    return profile;
  }

  function applicationView(record) {
    if (!record) return { status: "none" };
    const status = record.pending ? (record.published ? "published+pending" : "pending")
      : record.published ? "published" : record.rejected ? "rejected" : "none";
    return {
      status,
      published: withPhotoUrl(record.published),
      pending: withPhotoUrl(record.pending),
      rejected: record.rejected ? { reason: record.rejected.reason, at: record.rejected.at } : null,
      current: withPhotoUrl(record.pending || record.published || record.rejected?.entry || null),
      email: record.email || ""
    };
  }

  /* ---------- public listener ---------- */
  async function publicHandler(req, res) {
    const url = new URL(req.url, config.publicOrigin);
    const path = url.pathname;
    const method = req.method;

    if (path === "/members/api/members" && method === "GET") {
      const members = store.publicList().map((m) => ({ ...m, photo: photoUrl(m.photo) }));
      return json(res, 200, { members }, { "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=60" });
    }
    if (path === "/members/api/health") return json(res, 200, { ok: true, orcid: configured, mail: mailOn, admins: admins.size });
    if (path.startsWith("/members/photos/") && method === "GET") return servePhoto(res, path.slice("/members/photos/".length));

    if (path === "/members/api/orcid/start" && method === "GET") {
      const forAdmin = url.searchParams.get("for") === "admin";
      const back = forAdmin ? adminUrlWith : applyUrlWith;
      if (!configured) return redirect(res, back("not-configured"));
      if (forAdmin && !admins.size) return redirect(res, back("no-admins"));
      if (limited(`start:${clientIp(req)}`, 30, 10 * 60 * 1000)) return redirect(res, back("busy"));
      const state = randomToken();
      const auth = new URL(`${config.orcidBase}/oauth/authorize`);
      auth.search = new URLSearchParams({ client_id: config.orcidClientId, response_type: "code", scope: "/authenticate", redirect_uri: redirectUri, state });
      const signed = sign({ state, ...(forAdmin ? { for: "admin" } : {}), exp: Date.now() + STATE_MS }, config.sessionSecret);
      return redirect(res, auth.href, { "Set-Cookie": cookie("dm_state", signed, STATE_MS / 1000) });
    }

    if (path === "/members/api/orcid/callback" && method === "GET") {
      const clearState = cookie("dm_state", "", 0);
      const rawState = parseCookies(req.headers.cookie).dm_state;
      // which page started the sign-in, read even from an expired state, so its errors go back there
      const forAdmin = unsign(rawState, config.sessionSecret, 0)?.for === "admin";
      const fail = (code) => redirect(res, (forAdmin ? adminUrlWith : applyUrlWith)(code), { "Set-Cookie": clearState });
      if (url.searchParams.get("error")) return fail("orcid-cancelled");
      const saved = unsign(rawState, config.sessionSecret);
      const state = url.searchParams.get("state");
      if (!saved || !state || saved.state !== state) return fail("expired");
      const code = url.searchParams.get("code");
      if (!code) return fail("orcid-failed");
      let token;
      try {
        const r = await fetchImpl(`${config.orcidBase}/oauth/token`, {
          method: "POST",
          headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ client_id: config.orcidClientId, client_secret: config.orcidClientSecret, grant_type: "authorization_code", code, redirect_uri: redirectUri }).toString(),
          signal: AbortSignal.timeout(10000)
        });
        if (!r.ok) throw new Error(`token HTTP ${r.status}`);
        token = await r.json();
      } catch (e) {
        log(`orcid sign-in failed: ${e.message}`);
        return fail("orcid-failed");
      }
      if (!isOrcid(token?.orcid)) { log(`orcid sign-in: no valid iD in the token response`); return fail("orcid-failed"); }
      const profile = await orcidProfile(token.orcid, String(token.name || ""));
      if (forAdmin) {
        const person = { orcid: token.orcid, name: profile.name || String(token.name || "") || token.orcid };
        if (!admins.has(token.orcid)) {
          log(`admin sign-in refused: ${token.orcid} is not in MEMBERS_ADMIN_ORCIDS`);
          // once an hour per iD, so repeated attempts cannot push the real history out of the log
          if (!limited(`refused:${token.orcid}`, 1, 60 * 60 * 1000)) await remember("admin.refused", person);
          return fail("not-admin");
        }
        const iat = Math.max(Date.now(), activity.signedOutAt(token.orcid) + 1);
        const value = sign({ kind: "admin", orcid: token.orcid, name: person.name, iat, exp: Date.now() + ADMIN_SESSION_MS }, config.sessionSecret);
        log(`admin sign-in ${token.orcid} (${person.name})`);
        await remember("admin.signin", person);
        res.setHeader("Set-Cookie", [clearState, adminCookie(value, ADMIN_SESSION_MS / 1000)]);
        return redirect(res, config.adminUrl);
      }
      // issued after any earlier sign-out of this applicant, even within the same millisecond
      const iat = Math.max(Date.now(), (store.get(token.orcid)?.signedOutAt || 0) + 1);
      const value = sign({ orcid: token.orcid, name: profile.name, iat, exp: Date.now() + SESSION_MS }, config.sessionSecret);
      res.setHeader("Set-Cookie", [clearState, cookie("dm_session", value, SESSION_MS / 1000)]);
      return redirect(res, config.applyUrl);
    }

    // The newsletter; the owner sends it. With SMTP settings an address joins or leaves the list only
    // through a link emailed to it, so nobody can add or remove another person's address. The page
    // asks for a press of a button before the link acts, so a mail scanner that opens links does nothing.
    if (path === "/members/api/subscribe" || path === "/members/api/unsubscribe") {
      const cors = corsHeaders(req);
      if (method === "OPTIONS") {
        return send(res, 204, "", { ...cors, "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Max-Age": "600" });
      }
      if (method !== "POST") return json(res, 405, { error: "Method not allowed" }, cors);
      if (!config.origins.includes(req.headers.origin)) return json(res, 403, { error: "This request must come from dynasite.org." }, cors);
      if (limited(`news:${clientIp(req)}`, 10, 60 * 60 * 1000)) return json(res, 429, { error: "Too many requests; please try again in an hour." }, cors);
      let body;
      try { body = await readJson(req); } catch (e) { return json(res, e.status || 400, { error: e.message }, cors); }
      const joining = path === "/members/api/subscribe";

      // the link's token, sent back by the Join page's button
      if (body.token != null) {
        const t = unsign(String(body.token), config.sessionSecret);
        if (!t || t.nl !== (joining ? "confirm" : "remove") || !isEmail(t.email)) {
          return json(res, 410, { error: "This link has expired or is not valid. Please ask for a new one below." }, cors);
        }
        if (joining) {
          const { added } = await subscribers.add(t.email, t.source || "site");
          if (added) {
            log(`newsletter: new subscriber from ${t.source || "site"}, confirmed (${subscribers.list().length} on the list)`);
            await remember("newsletter.join", VISITOR, null, `from ${t.source || "site"}, confirmed by email`);
          }
          return json(res, 200, { ok: true, message: "Thank you. You are on the list." }, cors);
        }
        const { removed } = await subscribers.remove(t.email);
        if (removed) {
          log(`newsletter: one unsubscribed, confirmed (${subscribers.list().length} on the list)`);
          await remember("newsletter.leave", VISITOR, null, "confirmed by email");
        }
        return json(res, 200, { ok: true, message: "Done. The address has been removed from the list." }, cors);
      }

      const email = String(body.email || "").trim();
      if (!isEmail(email)) return json(res, 422, { error: "Please enter a valid email address." }, cors);
      const source = ["join", "home", "news"].includes(body.source) ? body.source : "site";
      if (joining && body.company) return json(res, 200, { ok: true, ...(mailOn ? { message: SENT.confirm } : {}) }, cors); // a bot: kept out, answered as if it worked

      if (!mailOn) {
        // no SMTP settings yet: the address is added or removed at once (single opt-in)
        if (joining) {
          const { added } = await subscribers.add(email, source);
          if (added) {
            log(`newsletter: new subscriber from ${source} (${subscribers.list().length} on the list)`);
            await remember("newsletter.join", VISITOR, null, `from ${source}`);
          }
        } else {
          const { removed } = await subscribers.remove(email);
          if (removed) {
            log(`newsletter: one unsubscribed (${subscribers.list().length} on the list)`);
            await remember("newsletter.leave", VISITOR);
          }
        }
        return json(res, 200, { ok: true }, cors); // the same answer either way: the form tells nobody who is listed
      }

      // with SMTP: a link to the address itself; at most 3 emails a day to one address
      const listed = subscribers.list().some((x) => x.email.toLowerCase() === email.toLowerCase());
      const worth = joining || listed; // a removal link only to an address on the list
      if (worth && !limited(`nlmail:${email.toLowerCase()}`, 3, 24 * 60 * 60 * 1000)) {
        const token = sign({ nl: joining ? "confirm" : "remove", email, source, exp: Date.now() + LINK_MS }, config.sessionSecret);
        const link = new URL(config.applyUrl);
        link.searchParams.set("nl", token);
        link.hash = joining ? "newsletter" : "unsubscribe";
        try {
          await mailer(config.mail, { to: email, ...(joining ? confirmMail(link.href) : removeMail(link.href)) });
          log(`newsletter: ${joining ? "confirmation" : "removal"} link sent`);
        } catch (e) {
          log(`newsletter: the ${joining ? "confirmation" : "removal"} email could not be sent: ${e.message}`);
          return json(res, 503, { error: "The email could not be sent right now. Please try again later." }, cors);
        }
      }
      return json(res, 200, { ok: true, message: joining ? SENT.confirm : SENT.remove }, cors);
    }

    // the signed-in endpoints, called by the Apply page on dynasite.org
    if (path === "/members/api/me" || path === "/members/api/application" || path === "/members/api/signout") {
      const cors = corsHeaders(req);
      if (method === "OPTIONS") {
        return send(res, 204, "", { ...cors, "Access-Control-Allow-Methods": "GET, POST, DELETE", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Max-Age": "600" });
      }
      // Every request must come from an allowed page. Browsers send Origin on every cross-origin
      // request, so the Apply page always has it; a page on this service's own origin (the package
      // sites and apps on pak.dynasite.org) sends none on a GET, or its own, and is refused.
      if (!config.origins.includes(req.headers.origin)) return json(res, 403, { error: "This request must come from the Apply page." }, cors);
      const who = session(req);

      if (path === "/members/api/me" && method === "GET") {
        if (!who) return json(res, 200, { configured, signedIn: false }, cors);
        const profile = await orcidProfile(who.orcid, who.name);
        return json(res, 200, {
          configured, signedIn: true, orcid: who.orcid, name: profile.name || who.name,
          affiliations: profile.affiliations, email: profile.email, application: applicationView(store.get(who.orcid)),
          ...(admins.has(who.orcid) ? { admin: true } : {}) // the Join page points an admin to the admin page
        }, cors);
      }
      if (path === "/members/api/signout" && method === "POST") {
        // an applicant's earlier sessions end too (a copied cookie, another browser)
        if (who && store.get(who.orcid)) {
          const at = Math.max(Date.now(), who.iat || 0);
          await store.change((records) => { if (records[who.orcid]) records[who.orcid].signedOutAt = at; });
        }
        return json(res, 200, { signedIn: false }, { ...cors, "Set-Cookie": cookie("dm_session", "", 0) });
      }
      if (!who) return json(res, 401, { error: "Please sign in with ORCID again (sessions last two hours)." }, cors);

      if (path === "/members/api/application" && method === "POST") {
        if (!String(req.headers["content-type"] || "").startsWith("application/json")) return json(res, 415, { error: "Send the application as JSON." }, cors);
        if (limited(`apply:${who.orcid}`, 20, 60 * 60 * 1000)) return json(res, 429, { error: "Too many submissions; please try again in an hour." }, cors);
        let body;
        try { body = await readJson(req); } catch (e) { return json(res, e.status || 400, { error: e.status === 413 ? "The application is too large (photo included, at most 1 MB)." : e.message }, cors); }
        const existing = store.get(who.orcid);
        const keptPhoto = (existing?.pending || existing?.published || existing?.rejected?.entry)?.photo || null;
        const checked = validateApplication(body, { hasPhoto: Boolean(keptPhoto) });
        let photo = null;
        if (body.photo) {
          photo = decodePhoto(body.photo);
          if (!photo.ok) return json(res, 422, { errors: { ...(checked.errors || {}), photo: photo.error } }, cors);
        }
        if (!checked.ok) return json(res, 422, { errors: checked.errors }, cors);
        const file = photo ? await store.savePhoto(who.orcid, photo) : keptPhoto;
        const now = new Date().toISOString();
        const record = await store.change((records) => {
          const r = records[who.orcid] || { orcid: who.orcid, createdAt: now, published: null, publishedAt: null, pending: null, rejected: null };
          Object.assign(r, {
            orcidName: who.name, email: checked.email, consentAt: now, updatedAt: now, submittedAt: now,
            pending: { ...checked.entry, photo: file }, rejected: null
          });
          records[who.orcid] = r;
          return r;
        });
        log(`application ${record.published ? "change" : "new"} ${who.orcid} (${checked.entry.name}) waits for review`);
        await remember(record.published ? "application.change" : "application.new", { orcid: who.orcid, name: checked.entry.name });
        return json(res, 200, { application: applicationView(record) }, cors);
      }

      if (path === "/members/api/application" && method === "DELETE") {
        const had = Boolean(store.get(who.orcid));
        await store.change((records) => { delete records[who.orcid]; });
        log(`application ${who.orcid} withdrawn by the member${had ? "" : " (there was none)"}`);
        if (had) {
          await activity.forget(who.orcid); // the log keeps that it happened, not who it was
          await remember("application.withdraw", REMOVED);
        }
        return json(res, 200, { application: { status: "none" } }, cors);
      }
      return json(res, 405, { error: "Method not allowed" }, cors);
    }

    // the admin page on dynasite.org (admin.html): ORCID sign-in, the iDs in MEMBERS_ADMIN_ORCIDS only
    if (path.startsWith("/members/api/admin/")) {
      const cors = corsHeaders(req);
      if (method === "OPTIONS") {
        return send(res, 204, "", { ...cors, "Access-Control-Allow-Methods": "GET, POST, DELETE", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Max-Age": "600" });
      }
      // as for the Apply page: only dynasite.org may call it, never a page on pak.dynasite.org
      if (!config.origins.includes(req.headers.origin)) return json(res, 403, { error: "This request must come from the admin page." }, cors);
      const route = path.slice("/members/api/admin".length);
      const who = adminSession(req);
      if (route === "/signout" && method === "POST") {
        // ends this session and every earlier one of the same admin (another browser, a copied cookie)
        if (who) {
          await activity.signOut(who.orcid, Math.max(Date.now(), who.iat || 0));
          await remember("admin.signout", who);
        }
        return json(res, 200, { signedIn: false }, { ...cors, "Set-Cookie": adminCookie("", 0) });
      }
      if (!who) return json(res, 401, { signedIn: false, error: "Please sign in with ORCID (admin sessions last 8 hours)." }, cors);
      return adminApi(req, res, route, { orcid: who.orcid, name: who.name }, cors);
    }
    return send(res, 404, "Not found");
  }

  /* ---------- the admin API (dynasite.org/admin after ORCID sign-in, or the SSH tunnel) ---------- */
  // `actor` is the admin making the request: { orcid, name } after sign-in, TUNNEL through the tunnel.
  // Every change is recorded in the activity log under that name; reviews also stay on the record.
  async function adminApi(req, res, route, actor, headers = {}, photoBase = undefined) {
    const reply = (code, obj) => json(res, code, obj, headers);
    const url = new URL(req.url, "http://127.0.0.1");
    const method = req.method;
    const by = actor.orcid ? { orcid: actor.orcid, name: actor.name } : { name: actor.name };
    const named = (r) => (r.pending || r.published || r.rejected?.entry)?.name || r.orcidName || r.orcid;

    if (route === "/me" && method === "GET") return reply(200, { signedIn: true, admin: by, tunnel: !actor.orcid, siteOrigin: config.siteOrigin });
    if (route === "/activity" && method === "GET") return reply(200, { events: activity.list(Math.min(Number(url.searchParams.get("limit")) || 500, Activity.MAX)) });
    if (route === "/subscribers" && method === "GET") return reply(200, { subscribers: subscribers.list(), line: subscribers.line() });
    if (route === "/subscribers" && method === "DELETE") {
      const result = await subscribers.remove(url.searchParams.get("email"));
      if (result.removed) await remember("newsletter.remove", by);
      return reply(result.removed ? 200 : 404, result);
    }
    if (route === "/subscribers/import" && method === "POST") {
      let body;
      try { body = await readJson(req); } catch (e) { return reply(e.status || 400, { error: e.message }); }
      const result = await subscribers.importText(body.text);
      log(`newsletter: ${by.name} imported ${result.added} of ${result.found} addresses`);
      if (result.added) await remember("newsletter.import", by, null, `${result.added} added, ${result.already} already on the list`);
      return reply(200, result);
    }
    if (route === "/records" && method === "GET") {
      const records = store.all()
        .map((r) => ({ ...r, published: withPhotoUrl(r.published, photoBase), pending: withPhotoUrl(r.pending, photoBase),
          rejected: r.rejected ? { ...r.rejected, entry: withPhotoUrl(r.rejected.entry, photoBase) } : null }))
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
      return reply(200, { records, publicOrigin: config.publicOrigin, siteOrigin: config.siteOrigin });
    }
    const m = /^\/records\/([\dX-]{19})(?:\/(approve|reject|unpublish))?$/.exec(route);
    if (m && isOrcid(m[1])) {
      const [, orcid, action] = m;
      const existing = store.get(orcid);
      if (!existing) return reply(404, { error: "No such record" });
      const now = new Date().toISOString();
      if (method === "DELETE" && !action) {
        await store.change((records) => { delete records[orcid]; });
        log(`admin ${by.name}: deleted ${orcid}`);
        await activity.forget(orcid); // as for a withdrawal: the log keeps that it happened, not who it was
        await remember("member.delete", by, REMOVED);
        return reply(200, { ok: true });
      }
      if (method !== "POST" || !action) return reply(405, { error: "Method not allowed" });
      let body = {};
      if (action === "reject") {
        try { body = await readJson(req); } catch (e) { return reply(e.status || 400, { error: e.message }); }
      }
      const about = { orcid, name: named(existing) };
      const reason = String(body.reason || "").trim().slice(0, 500);
      const result = await store.change((records) => {
        const r = records[orcid];
        if (action === "approve") {
          if (!r.pending) return { error: "Nothing waits for review" };
          r.published = r.pending; r.pending = null; r.rejected = null;
          r.publishedAt = r.publishedAt || now;
          r.approvedBy = { ...by, at: now };
        } else if (action === "reject") {
          if (!r.pending) return { error: "Nothing waits for review" };
          r.rejected = { entry: r.pending, reason, at: now, by }; r.pending = null;
        } else if (action === "unpublish") {
          r.published = null; r.publishedAt = null; r.approvedBy = null;
        }
        r.updatedAt = now;
        return { ok: true };
      });
      if (result.error) return reply(409, result);
      log(`admin ${by.name}: ${action} ${orcid}`);
      await remember(`member.${action}`, by, about, action === "reject" ? reason : "");
      return reply(200, result);
    }
    return reply(404, { error: "Not found" });
  }

  /* ---------- the tunnel listener (127.0.0.1 only; the fallback when ORCID is out of reach) ---------- */
  // The same admin page as on dynasite.org, pointed at this listener's own /api/admin/.
  const SITE_ROOT = join(HERE, "..");
  const adminHtml = readFileSync(join(SITE_ROOT, "admin.html"), "utf8")
    .replace(/data-members-api="[^"]*"/, 'data-members-api="" data-tunnel="1"');
  // the files the page loads from this site (fonts come from Google, as on dynasite.org)
  const TYPES = { js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8", png: "image/png" };
  const pageAssets = new Map(["admin.js", "theme.js", "theme-toggle.js", "style.css", "favicon.png", "logo-dynalytics.png"]
    .map((f) => [`/assets/${f}`, { body: readFileSync(join(SITE_ROOT, "assets", f)), type: TYPES[f.split(".").pop()] }]));
  const tokenOk = (t) => {
    const a = Buffer.from(String(t || "")), b = Buffer.from(config.adminToken);
    return a.length === b.length && timingSafeEqual(a, b);
  };

  async function adminHandler(req, res) {
    const url = new URL(req.url, "http://127.0.0.1");
    const path = url.pathname;
    if (path === "/" && url.searchParams.has("token")) {
      if (!tokenOk(url.searchParams.get("token"))) return send(res, 401, "Wrong token");
      return redirect(res, "/", { "Set-Cookie": `dm_admin=${encodeURIComponent(config.adminToken)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200` });
    }
    if (!tokenOk(parseCookies(req.headers.cookie).dm_admin)) {
      return send(res, 401, "Open the address the admin tunnel prints (it carries the token).", { "Content-Type": "text/plain; charset=utf-8" });
    }
    if (path === "/" && req.method === "GET") return send(res, 200, adminHtml, { "Content-Type": "text/html; charset=utf-8" });
    if (pageAssets.has(path) && req.method === "GET") return send(res, 200, pageAssets.get(path).body, { "Content-Type": pageAssets.get(path).type });
    if (path.startsWith("/photos/") && req.method === "GET") return servePhoto(res, path.slice("/photos/".length));
    if (path === "/api/mail-test" && req.method === "POST") {
      if (!mailOn) return json(res, 409, { error: "No SMTP settings (SMTP_HOST, SMTP_USER, SMTP_PASS_B64, MAIL_FROM)." });
      let body;
      try { body = await readJson(req); } catch (e) { return json(res, e.status || 400, { error: e.message }); }
      if (!isEmail(String(body.to || ""))) return json(res, 422, { error: "Give an address to send the test to." });
      try {
        await mailer(config.mail, { to: body.to, subject: "Dynalytics members service: test email", text: "This test email was sent by the Dynalytics members service. Its newsletter confirmation and unsubscribe links will come from the same address.\n" });
      } catch (e) { return json(res, 502, { error: e.message }); }
      log("mail test sent");
      return json(res, 200, { ok: true, from: config.mail.from });
    }
    if (path.startsWith("/api/admin/")) return adminApi(req, res, path.slice("/api/admin".length), TUNNEL, {}, "/photos/");
    return send(res, 404, "Not found");
  }

  const guard = (handler) => (req, res) => handler(req, res).catch((e) => {
    log(`error ${req.method} ${req.url}: ${e.stack || e.message}`);
    if (!res.headersSent) json(res, 500, { error: "Something went wrong on the server." });
    else res.end();
  });
  return { store, subscribers, activity, admins: admins.size, configured, publicHandler: guard(publicHandler), adminHandler: guard(adminHandler) };
}

/* ---------- run ---------- */
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const envFile = process.env.MEMBERS_ENV_FILE;
  if (envFile && existsSync(envFile)) process.loadEnvFile(envFile);
  const config = configFromEnv();
  const svc = createMembersService(config);
  createServer(svc.publicHandler).listen(config.port, "127.0.0.1", () =>
    console.log(`members: public on 127.0.0.1:${config.port} (ORCID sign-in ${svc.configured ? "configured" : "NOT configured: applications closed"}; ` +
      `newsletter ${config.mail ? `confirmed by email from ${config.mail.from}` : "single opt-in: no SMTP settings"})`));
  createServer(svc.adminHandler).listen(config.adminPort, "127.0.0.1", () =>
    console.log(`members: admin page ${config.adminUrl} for ${svc.admins} ORCID iD(s); tunnel on 127.0.0.1:${config.adminPort}; data in ${config.dataDir}`));
}
