// The admin page (dynasite.org/admin): ORCID sign-in for the iDs in MEMBERS_ADMIN_ORCIDS only, the
// admin API that only dynasite.org may call, and the activity log of who did what.  `npm test`
//
// The service runs end to end on ephemeral ports against a fake ORCID, which signs in a different
// person for each `code`: an admin, an applicant, and someone who is neither.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Activity, adminOrcids, sign, parseCookies } from "../members-service/lib.mjs";
import { createMembersService, configFromEnv } from "../members-service/server.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const SECRET = "s".repeat(40);
const TOKEN = "t".repeat(32);
const ADMIN = "0000-0001-5109-3700";     // Ada Admin, on the list
const APPLICANT = "0000-0002-1825-0097"; // Josiah Carberry, applies
const STRANGER = "0000-0002-1694-233X";  // signs in to the admin page, not on the list
const PEOPLE = { "admin-code": [ADMIN, "Ada Admin"], "applicant-code": [APPLICANT, "Josiah Carberry"], "stranger-code": [STRANGER, "Sam Stranger"] };
const SITE = { Origin: "https://dynasite.test" };

function listen(handler) {
  return new Promise((resolve) => {
    const server = createServer(handler).listen(0, "127.0.0.1", () => resolve({ server, origin: `http://127.0.0.1:${server.address().port}` }));
  });
}

async function startAll(overrides = {}) {
  const orcid = await listen((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      if (req.url === "/oauth/token") {
        const who = PEOPLE[new URLSearchParams(body).get("code")];
        if (!who) { res.writeHead(400); return res.end("{}"); }
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ access_token: "a", orcid: who[0], name: who[1] }));
      }
      res.writeHead(404); res.end(); // no public record: the name from the token is used
    });
  });
  const dataDir = mkdtempSync(join(tmpdir(), "members-admin-"));
  const logs = [];
  let svc;
  const pub = await listen((req, res) => svc.publicHandler(req, res));
  const tunnel = await listen((req, res) => svc.adminHandler(req, res));
  svc = createMembersService({
    dataDir, publicOrigin: pub.origin, siteOrigin: "https://dynasite.test", applyUrl: "https://dynasite.test/apply",
    adminUrl: "https://dynasite.test/admin", adminOrcids: [ADMIN], origins: ["https://dynasite.test"],
    orcidBase: orcid.origin, orcidApi: `${orcid.origin}/v3.0`, orcidClientId: "APP-TEST", orcidClientSecret: "secret",
    sessionSecret: SECRET, adminToken: TOKEN, ...overrides
  }, { log: (m) => logs.push(m) });
  const close = () => { [orcid, pub, tunnel].forEach((x) => x.server.close()); rmSync(dataDir, { recursive: true, force: true }); };
  return { svc, pub: pub.origin, tunnel: tunnel.origin, dataDir, logs, close };
}

const setCookies = (r) => r.headers.getSetCookie();
const pick = (r, name) => setCookies(r).map((c) => c.split(";")[0]).find((c) => c.startsWith(`${name}=`) && c.length > name.length + 1);

// The ORCID round trip: start (for the admin page or the Apply page), then the callback with `code`.
async function orcidSignIn(env, code, { admin = true } = {}) {
  const start = await fetch(`${env.pub}/members/api/orcid/start${admin ? "?for=admin" : ""}`, { redirect: "manual" });
  const state = new URL(start.headers.get("location")).searchParams.get("state");
  const cb = await fetch(`${env.pub}/members/api/orcid/callback?code=${code}&state=${state}`, { redirect: "manual", headers: { Cookie: pick(start, "dm_state") } });
  return { start, cb, admin: pick(cb, "dm_admin"), session: pick(cb, "dm_session") };
}
const adminCall = (env, cookie, method, path, body, headers = SITE) =>
  fetch(`${env.pub}/members/api/admin${path}`, { method, headers: { ...headers, Cookie: cookie, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
const activityOf = async (env, cookie) => (await (await adminCall(env, cookie, "GET", "/activity")).json()).events;

test("parseCookies keeps the first of two cookies with one name (the one for the longer path)", () => {
  assert.deepEqual(parseCookies("dm_admin=signed; other=1; dm_admin=tunnel-token"), { dm_admin: "signed", other: "1" });
  assert.deepEqual(parseCookies("bad=%E0%A4%A; ok=1"), { bad: "", ok: "1" }, "a malformed value is empty, not an error");
});

test("adminOrcids: commas or spaces, each iD once; a malformed iD stops the service", () => {
  assert.deepEqual(adminOrcids(`${ADMIN}, ${STRANGER} ${ADMIN}`), [ADMIN, STRANGER]);
  assert.deepEqual(adminOrcids(""), []);
  assert.throws(() => adminOrcids("0000-0001-5109-3701"), /not an ORCID iD/);
  assert.deepEqual(configFromEnv({ MEMBERS_ADMIN_ORCIDS: ADMIN }).adminOrcids, [ADMIN]);
  assert.equal(configFromEnv({}).adminUrl, "https://dynasite.org/admin");
});

test("Activity: newest first, capped, and forget() takes a person out of every event", async () => {
  const dir = mkdtempSync(join(tmpdir(), "activity-"));
  try {
    const log = new Activity(dir);
    await log.record("application.new", { orcid: APPLICANT, name: "Josiah" });
    await log.record("member.approve", { orcid: ADMIN, name: "Ada" }, { orcid: APPLICANT, name: "Josiah" });
    assert.deepEqual(log.list().map((e) => e.action), ["member.approve", "application.new"]);
    await log.forget(APPLICANT);
    const saved = readFileSync(join(dir, "activity.json"), "utf8");
    assert.doesNotMatch(saved, new RegExp(`${APPLICANT}|Josiah`), "nothing about the removed applicant is left");
    assert.match(saved, /Ada/, "the admin who acted stays");
    const max = Activity.MAX;
    Activity.MAX = 3;
    try {
      for (let i = 0; i < 5; i++) await log.record("newsletter.join", { name: "a visitor" }, null, `n${i}`);
      assert.deepEqual(log.list().map((e) => e.note), ["n4", "n3", "n2"]);
    } finally { Activity.MAX = max; }
    assert.equal(new Activity(dir).list().length, 3, "kept on disk");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an admin signs in with ORCID; the session works only from dynasite.org and only for the admin API", async () => {
  const env = await startAll();
  try {
    assert.equal((await (await fetch(`${env.pub}/members/api/health`)).json()).admins, 1);
    // signed out: 401, and the page offers the ORCID button
    let r = await adminCall(env, "", "GET", "/me");
    assert.equal(r.status, 401);
    assert.equal(r.headers.get("access-control-allow-origin"), "https://dynasite.test");

    const { start, cb, admin, session } = await orcidSignIn(env, "admin-code");
    assert.equal(start.status, 302);
    assert.equal(cb.headers.get("location"), "https://dynasite.test/admin", "back to the admin page, not the Apply page");
    assert.ok(admin, "an admin session cookie is set");
    assert.equal(session, undefined, "and no applicant session");
    const raw = setCookies(cb).find((c) => c.startsWith("dm_admin="));
    assert.match(raw, /Path=\/members\/api\/admin\//);
    assert.match(raw, /HttpOnly/);
    assert.match(raw, /SameSite=Strict/);

    r = await adminCall(env, admin, "GET", "/me");
    assert.deepEqual((await r.json()).admin, { orcid: ADMIN, name: "Ada Admin" });
    // like the Apply page's API: no page on pak.dynasite.org (no Origin, or its own) and no foreign page
    assert.equal((await adminCall(env, admin, "GET", "/records", null, {})).status, 403, "no Origin");
    assert.equal((await adminCall(env, admin, "GET", "/records", null, { Origin: env.pub })).status, 403, "the service's own origin");
    assert.equal((await adminCall(env, admin, "GET", "/records", null, { Origin: "https://evil.test" })).status, 403, "a foreign page");
    // the admin cookie is no applicant session, and an applicant session is no admin session
    const me = await (await fetch(`${env.pub}/members/api/me`, { headers: { ...SITE, Cookie: admin.replace("dm_admin=", "dm_session=") } })).json();
    assert.equal(me.signedIn, false);
    const applicant = (await orcidSignIn(env, "admin-code", { admin: false })).session;
    assert.equal((await adminCall(env, applicant.replace("dm_session=", "dm_admin="), "GET", "/me")).status, 401);
    // a forged-looking but validly signed admin cookie for an iD not on the list is refused
    const offList = `dm_admin=${encodeURIComponent(sign({ kind: "admin", orcid: STRANGER, name: "x", iat: Date.now(), exp: Date.now() + 60000 }, SECRET))}`;
    assert.equal((await adminCall(env, offList, "GET", "/me")).status, 401, "taking an iD off the list ends its sessions");
    assert.equal((await adminCall(env, admin, "GET", "/me")).status, 200);
  } finally { env.close(); }
});

test("an admin who signs in on the Join page is pointed to the admin page; nobody else is told anything", async () => {
  const env = await startAll();
  try {
    const me = async (code) => (await fetch(`${env.pub}/members/api/me`, { headers: { ...SITE, Cookie: (await orcidSignIn(env, code, { admin: false })).session } })).json();
    assert.equal((await me("admin-code")).admin, true);
    assert.equal("admin" in (await me("applicant-code")), false);
    assert.match(readFileSync(join(root, "assets/apply.js"), "utf8"), /if \(me\.admin\)[^\n]*href="admin"/);
  } finally { env.close(); }
});

test("someone not on the list is turned away, and the attempt is recorded once an hour", async () => {
  const env = await startAll();
  try {
    const first = await orcidSignIn(env, "stranger-code");
    assert.equal(first.cb.headers.get("location"), "https://dynasite.test/admin?error=not-admin");
    assert.equal(first.admin, undefined);
    await orcidSignIn(env, "stranger-code");
    const { admin } = await orcidSignIn(env, "admin-code");
    const refused = (await activityOf(env, admin)).filter((e) => e.action === "admin.refused");
    assert.equal(refused.length, 1);
    assert.deepEqual(refused[0].by, { orcid: STRANGER, name: "Sam Stranger" });
    // an expired or foreign state still sends the admin back to the admin page
    const start = await fetch(`${env.pub}/members/api/orcid/start?for=admin`, { redirect: "manual" });
    const cb = await fetch(`${env.pub}/members/api/orcid/callback?code=admin-code&state=wrong`, { redirect: "manual", headers: { Cookie: pick(start, "dm_state") } });
    assert.equal(cb.headers.get("location"), "https://dynasite.test/admin?error=expired");
  } finally { env.close(); }
});

test("with no admins listed, the admin sign-in says so and never reaches ORCID", async () => {
  const env = await startAll({ adminOrcids: [] });
  try {
    const r = await fetch(`${env.pub}/members/api/orcid/start?for=admin`, { redirect: "manual" });
    assert.equal(r.headers.get("location"), "https://dynasite.test/admin?error=no-admins");
  } finally { env.close(); }
});

test("who did what: applications, reviews and newsletter changes carry the name of who made them", async () => {
  const env = await startAll();
  try {
    const { admin } = await orcidSignIn(env, "admin-code");
    const applicant = (await orcidSignIn(env, "applicant-code", { admin: false })).session;
    const photo = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0]), Buffer.from([0xff, 0xc0, 0, 0x11, 8, 1, 144, 1, 144, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]), Buffer.from([0xff, 0xd9])]);
    const apply = (over = {}) => fetch(`${env.pub}/members/api/application`, {
      method: "POST", headers: { ...SITE, Cookie: applicant, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Josiah Carberry", role: "Professor", affiliation: "Brown University", email: "josiah@example.org", consent: true,
        bio: "Studies the psychoceramics of cracked pots with transition network analysis and sequence methods.", photo: `data:image/jpeg;base64,${photo.toString("base64")}`, ...over })
    });
    assert.equal((await apply()).status, 200);
    assert.equal((await adminCall(env, admin, "POST", `/records/${APPLICANT}/approve`)).status, 200);
    let rec = (await (await adminCall(env, admin, "GET", "/records")).json()).records[0];
    assert.equal(rec.approvedBy.name, "Ada Admin", "the record says who approved it");
    assert.match(rec.published.photo, new RegExp(`^${env.pub}/members/photos/`), "photos load from the service");

    assert.equal((await apply({ bio: "A changed bio, long enough to pass the fifty character rule for bios." , photo: null })).status, 200);
    assert.equal((await adminCall(env, admin, "POST", `/records/${APPLICANT}/reject`, { reason: "Keep the earlier bio." })).status, 200);
    rec = (await (await adminCall(env, admin, "GET", "/records")).json()).records[0];
    assert.equal(rec.rejected.by.name, "Ada Admin");
    const mine = await (await fetch(`${env.pub}/members/api/me`, { headers: { ...SITE, Cookie: applicant } })).json();
    assert.ok(!JSON.stringify(mine).includes("Ada Admin"), "the applicant does not see which admin reviewed them");

    // the newsletter: a visitor, never the address
    await fetch(`${env.pub}/members/api/subscribe`, { method: "POST", headers: { ...SITE, "Content-Type": "application/json" }, body: JSON.stringify({ email: "reader@uni.example", source: "home" }) });
    assert.equal((await adminCall(env, admin, "DELETE", "/subscribers?email=reader%40uni.example")).status, 200);

    // the tunnel still works, and says it was the tunnel
    const login = await fetch(`${env.tunnel}/?token=${TOKEN}`, { redirect: "manual" });
    const tunnelCookie = setCookies(login)[0].split(";")[0];
    const page = await (await fetch(`${env.tunnel}/`, { headers: { Cookie: tunnelCookie } })).text();
    assert.match(page, /data-members-api="" data-tunnel="1"/, "the same page, pointed at the tunnel's own API");
    for (const f of ["admin.js", "style.css", "theme.js", "theme-toggle.js", "logo-dynalytics.png"]) {
      assert.equal((await fetch(`${env.tunnel}/assets/${f}?v=1`, { headers: { Cookie: tunnelCookie } })).status, 200, `the tunnel serves ${f}`);
    }
    assert.equal((await fetch(`${env.tunnel}/api/admin/records/${APPLICANT}/unpublish`, { method: "POST", headers: { Cookie: tunnelCookie } })).status, 200);

    const events = await activityOf(env, admin);
    const said = events.map((e) => `${e.by.name}: ${e.action}${e.about ? ` ${e.about.name}` : ""}${e.note ? ` (${e.note})` : ""}`).reverse();
    assert.deepEqual(said, [
      "Ada Admin: admin.signin",
      "Josiah Carberry: application.new",
      "Ada Admin: member.approve Josiah Carberry",
      "Josiah Carberry: application.change",
      "Ada Admin: member.reject Josiah Carberry (Keep the earlier bio.)",
      "a visitor: newsletter.join (from home)",
      "Ada Admin: newsletter.remove",
      "SSH tunnel (token): member.unpublish Josiah Carberry"
    ]);
    assert.doesNotMatch(readFileSync(join(env.dataDir, "activity.json"), "utf8"), /reader@uni\.example/, "no newsletter address in the log");
    assert.ok(env.logs.some((l) => l === `admin Ada Admin: approve ${APPLICANT}`), "the journal names the admin too");

    // withdrawal: the log keeps what happened, not who it was
    await fetch(`${env.pub}/members/api/application`, { method: "DELETE", headers: { ...SITE, Cookie: applicant } });
    const after = await activityOf(env, admin);
    assert.equal(after[0].action, "application.withdraw");
    assert.doesNotMatch(readFileSync(join(env.dataDir, "activity.json"), "utf8"), /Josiah|0000-0002-1825-0097/);
  } finally { env.close(); }
});

test("signing out ends every earlier admin session; signing in again works", async () => {
  const env = await startAll();
  try {
    const a = (await orcidSignIn(env, "admin-code")).admin;
    const b = (await orcidSignIn(env, "admin-code")).admin; // another browser
    const out = await adminCall(env, a, "POST", "/signout");
    assert.match(setCookies(out)[0], /^dm_admin=; .*Max-Age=0/);
    assert.equal((await adminCall(env, a, "GET", "/me")).status, 401);
    assert.equal((await adminCall(env, b, "GET", "/me")).status, 401, "the other browser too");
    const c = (await orcidSignIn(env, "admin-code")).admin;
    assert.equal((await adminCall(env, c, "GET", "/me")).status, 200);
    const actions = (await activityOf(env, c)).map((e) => e.action);
    assert.deepEqual(actions.slice(0, 2), ["admin.signin", "admin.signout"]);
  } finally { env.close(); }
});

test("the admin page: its own script only, no analytics, not indexed, the API on pak.dynasite.org", () => {
  const html = readFileSync(join(root, "admin.html"), "utf8");
  const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)[1];
  assert.match(csp, /script-src 'self';/);
  assert.match(csp, /connect-src [^;]*https:\/\/pak\.dynasite\.org/);
  assert.match(html, /<meta name="robots" content="noindex, nofollow" \/>/);
  assert.match(html, /data-members-api="https:\/\/pak\.dynasite\.org\/members"/);
  assert.match(html, /<script src="assets\/admin\.js\?v=[0-9a-f]{8}"><\/script>/);
  assert.doesNotMatch(html, /analytics\.js|googletagmanager|<script(?![^>]*\bsrc=)[^>]*>|\son[a-z]+=/);
  assert.doesNotMatch(readFileSync(join(root, "assets/admin.js"), "utf8"), /\.innerHTML = (?!""|ORCID_ICON|HERO_TEXT)/, "text goes in as text, never as HTML");
});
