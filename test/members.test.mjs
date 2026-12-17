// Tests for the membership service (members-service/) and the pages that use it.  `npm test`
//
// The pure parts (lib.mjs) are tested directly. The service is run end to end on
// ephemeral ports against a fake ORCID (OAuth token + public record API), through
// sign-in, application, review, publication, change and withdrawal.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  isOrcid, sign, unsign, validateApplication, decodePhoto, jpegSize, fromOrcidRecord, LIMITS, Subscribers, emailsIn, isEmail, Store, loadJson
} from "../members-service/lib.mjs";
import { createMembersService } from "../members-service/server.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const SECRET = "s".repeat(40);
const TOKEN = "t".repeat(32);
const ORCID = "0000-0002-1825-0097";

// A JPEG header with a start-of-frame segment: enough for the size check, which is all the server reads.
function fakeJpeg(width, height) {
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]), sof, Buffer.from([0xff, 0xd9])]);
}
const dataUrl = (buf, type = "image/jpeg") => `data:${type};base64,${buf.toString("base64")}`;
const goodApplication = (over = {}) => ({
  name: "Josiah Carberry", role: "Professor", affiliation: "Brown University",
  bio: "Studies the psychoceramics of cracked pots with transition network analysis and sequence methods.",
  website: "https://example.org/josiah", email: "josiah@example.org", consent: true, photo: dataUrl(fakeJpeg(400, 400)), ...over
});

test("isOrcid checks the format and the ISO 7064 11,2 check digit", () => {
  assert.ok(isOrcid("0000-0002-1825-0097"));
  assert.ok(isOrcid("0000-0001-5109-3700"));
  assert.ok(isOrcid("0000-0002-1694-233X"), "check digit X");
  assert.ok(!isOrcid("0000-0002-1825-0098"), "wrong check digit");
  assert.ok(!isOrcid("0000000218250097"));
  assert.ok(!isOrcid("https://orcid.org/0000-0002-1825-0097"));
  assert.ok(!isOrcid(null));
});

test("signed values: round trip; altered, foreign or expired ones are refused", () => {
  const v = sign({ orcid: ORCID, exp: 2000 }, SECRET);
  assert.deepEqual(unsign(v, SECRET, 1000), { orcid: ORCID, exp: 2000 });
  assert.equal(unsign(v, SECRET, 3000), null, "expired");
  assert.equal(unsign(v, "x".repeat(40), 1000), null, "another secret");
  const [body, mac] = v.split(".");
  const forged = Buffer.from(JSON.stringify({ orcid: "0000-0001-5109-3700", exp: 2000 })).toString("base64url");
  assert.equal(unsign(`${forged}.${mac}`, SECRET, 1000), null, "payload swapped");
  assert.equal(unsign(`${body}.${mac.slice(0, -2)}`, SECRET, 1000), null, "mac cut");
  assert.equal(unsign("garbage", SECRET), null);
});

test("validateApplication: an email is required, so the applicant can be reached", () => {
  const missing = validateApplication(goodApplication({ email: "" }));
  assert.equal(missing.ok, false);
  assert.deepEqual(Object.keys(missing.errors), ["email"]);
  assert.equal(missing.errors.email, "Email is required.");
});

test("validateApplication: every rule has its message; a valid one is cleaned and the email kept apart", () => {
  const bad = validateApplication({ name: "J", affiliation: "", bio: "too short", website: "javascript:alert(1)", email: "nope", consent: false });
  assert.equal(bad.ok, false);
  assert.deepEqual(Object.keys(bad.errors).sort(), ["affiliation", "bio", "consent", "email", "name", "photo", "website"]);
  assert.match(bad.errors.bio, /at least 50/);
  assert.equal(validateApplication({ ...goodApplication(), bio: "x".repeat(LIMITS.bio[1] + 1) }).errors.bio, `Short bio can have at most ${LIMITS.bio[1]} characters (now ${LIMITS.bio[1] + 1}).`);
  const ok = validateApplication({ ...goodApplication(), name: "  Josiah\u0007  Carberry ", website: "https://Example.org", bio: "Line one about methods and software.\r\n\r\n\r\n\r\nLine two, after the gap; with enough text." });
  assert.equal(ok.ok, true);
  assert.equal(ok.entry.name, "Josiah Carberry", "control characters and runs of spaces removed");
  assert.equal(ok.entry.website, "https://example.org/");
  assert.equal(ok.entry.bio, "Line one about methods and software.\n\nLine two, after the gap; with enough text.");
  assert.equal(ok.email, "josiah@example.org");
  assert.ok(!("email" in ok.entry) && !("consent" in ok.entry) && !("photo" in ok.entry));
  assert.equal(validateApplication({ ...goodApplication(), photo: null }, { hasPhoto: true }).ok, true, "an earlier photo can be kept");
  assert.equal(validateApplication(null).ok, false);
});

test("photos: JPEG only, size and dimensions checked", () => {
  assert.deepEqual(jpegSize(fakeJpeg(640, 480)), { width: 640, height: 480 });
  assert.equal(jpegSize(Buffer.from("not a jpeg")), null);
  const ok = decodePhoto(dataUrl(fakeJpeg(512, 512)));
  assert.equal(ok.ok, true);
  assert.match(ok.hash, /^[0-9a-f]{12}$/);
  assert.match(decodePhoto(dataUrl(fakeJpeg(512, 512), "image/png")).error, /JPEG/);
  assert.match(decodePhoto(dataUrl(fakeJpeg(100, 100))).error, /between 160 and 2048/);
  assert.match(decodePhoto(dataUrl(Buffer.alloc(LIMITS.photoBytes + 1, 0xff))).error, /too large/);
  assert.match(decodePhoto(dataUrl(Buffer.from([0xff, 0xd8, 0xff, 0xd9]))).error, /not a readable JPEG/);
});

const record = {
  person: { name: { "given-names": { value: "Josiah" }, "family-name": { value: "Carberry" }, "credit-name": null },
    emails: { email: [{ email: "josiah@brown.example", primary: true, verified: true, visibility: "public" }] } },
  "activities-summary": { employments: { "affiliation-group": [
    { summaries: [{ "employment-summary": { organization: { name: "Wesleyan University" }, "role-title": "Lecturer", "end-date": { year: { value: "2010" } } } }] },
    { summaries: [{ "employment-summary": { organization: { name: "Brown University" }, "role-title": "Professor", "department-name": "Psychoceramics", "end-date": null } }] },
    { summaries: [{ "employment-summary": { organization: { name: "Brown University" }, "role-title": "Professor", "end-date": null } }] }
  ] } }
};

test("fromOrcidRecord: name, current employments first, duplicates once", () => {
  const p = fromOrcidRecord(record);
  assert.equal(p.name, "Josiah Carberry");
  assert.deepEqual(p.affiliations.map((a) => [a.organization, a.current]), [["Brown University", true], ["Wesleyan University", false]]);
  assert.equal(fromOrcidRecord({ person: { name: { "credit-name": { value: "J. S. Carberry" } } } }).name, "J. S. Carberry");
  assert.deepEqual(fromOrcidRecord({}), { name: "", affiliations: [], email: "" });
  const emails = (list) => fromOrcidRecord({ person: { emails: { email: list } } }).email;
  assert.equal(emails([{ email: "a@x.org" }, { email: "b@x.org", verified: true }, { email: "c@x.org", primary: true }]), "c@x.org", "the primary email first");
  assert.equal(emails([{ email: "a@x.org" }, { email: "b@x.org", verified: true }]), "b@x.org", "then a verified one");
  assert.equal(emails([{ email: "not an address" }]), "", "only a real address");
});

/* ---------- end to end ---------- */

const listen = (handler) => new Promise((resolve) => {
  const s = createServer(handler).listen(0, "127.0.0.1", () => resolve({ server: s, origin: `http://127.0.0.1:${s.address().port}` }));
});

async function startAll(overrides = {}) {
  const orcidCalls = [];
  const orcid = await listen((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      orcidCalls.push({ method: req.method, url: req.url, body });
      if (req.url === "/oauth/token" && req.method === "POST") {
        const p = new URLSearchParams(body);
        if (p.get("code") !== "good-code" || p.get("client_secret") !== "secret") { res.writeHead(400); return res.end("{}"); }
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ access_token: "a", orcid: ORCID, name: "Josiah Carberry" }));
      }
      if (req.url === `/v3.0/${ORCID}/record`) { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify(record)); }
      res.writeHead(404); res.end();
    });
  });
  const dataDir = mkdtempSync(join(tmpdir(), "members-"));
  const logs = [];
  let svc;
  const pub = await listen((req, res) => svc.publicHandler(req, res));
  const admin = await listen((req, res) => svc.adminHandler(req, res));
  const config = {
    dataDir, publicOrigin: pub.origin, siteOrigin: "https://dynasite.test", applyUrl: "https://dynasite.test/apply",
    origins: ["https://dynasite.test"], orcidBase: orcid.origin, orcidApi: `${orcid.origin}/v3.0`,
    orcidClientId: "APP-TEST", orcidClientSecret: "secret", sessionSecret: SECRET, adminToken: TOKEN, ...overrides
  };
  svc = createMembersService(config, { log: (m) => logs.push(m) });
  const close = () => { [orcid, pub, admin].forEach((x) => x.server.close()); rmSync(dataDir, { recursive: true, force: true }); };
  return { svc, pub: pub.origin, admin: admin.origin, dataDir, logs, orcidCalls, close };
}

const setCookies = (r) => r.headers.getSetCookie().map((c) => c.split(";")[0]);
const SITE = { Origin: "https://dynasite.test" };

async function signIn(env) {
  const start = await fetch(`${env.pub}/members/api/orcid/start`, { redirect: "manual" });
  const auth = new URL(start.headers.get("location"));
  const stateCookie = setCookies(start).find((c) => c.startsWith("dm_state="));
  const cb = await fetch(`${env.pub}/members/api/orcid/callback?code=good-code&state=${auth.searchParams.get("state")}`, { redirect: "manual", headers: { Cookie: stateCookie } });
  return { start, auth, cb, session: setCookies(cb).find((c) => c.startsWith("dm_session=") && c.length > 12) };
}

test("end to end: sign in with ORCID, apply, review, publish, change and withdraw", async () => {
  const env = await startAll();
  try {
    // signed out; CORS answers the Apply page's origin only
    let r = await fetch(`${env.pub}/members/api/me`, { headers: SITE });
    assert.deepEqual(await r.json(), { configured: true, signedIn: false });
    assert.equal(r.headers.get("access-control-allow-origin"), "https://dynasite.test");
    assert.equal(r.headers.get("access-control-allow-credentials"), "true");
    assert.equal(r.headers.get("x-frame-options"), "DENY");
    assert.equal(r.headers.get("referrer-policy"), "no-referrer");
    r = await fetch(`${env.pub}/members/api/me`, { headers: { Origin: "https://evil.test" } });
    assert.equal(r.status, 403, "a foreign page cannot read it");
    assert.equal(r.headers.get("access-control-allow-origin"), null);

    // sign-in: the authorize redirect, a wrong state refused, then the real callback
    const { start, auth, cb, session } = await signIn(env);
    assert.equal(start.status, 302);
    assert.equal(auth.pathname, "/oauth/authorize");
    assert.equal(auth.searchParams.get("client_id"), "APP-TEST");
    assert.equal(auth.searchParams.get("scope"), "/authenticate");
    assert.equal(auth.searchParams.get("redirect_uri"), `${env.pub}/members/api/orcid/callback`);
    assert.equal(cb.status, 302);
    assert.equal(cb.headers.get("location"), "https://dynasite.test/apply");
    assert.ok(session, "a session cookie is set");
    const forged = await fetch(`${env.pub}/members/api/orcid/callback?code=good-code&state=other`, { redirect: "manual", headers: { Cookie: setCookies(start)[0] } });
    assert.equal(forged.headers.get("location"), "https://dynasite.test/apply?error=expired");

    const me = await (await fetch(`${env.pub}/members/api/me`, { headers: { ...SITE, Cookie: session } })).json();
    assert.equal(me.signedIn, true);
    // a page on the service's own origin (pak.dynasite.org: package sites, apps) sends no Origin on a
    // GET, or its own: it cannot read a signed-in applicant's details
    assert.equal((await fetch(`${env.pub}/members/api/me`, { headers: { Cookie: session } })).status, 403, "no Origin");
    assert.equal((await fetch(`${env.pub}/members/api/me`, { headers: { Cookie: session, Origin: env.pub } })).status, 403, "its own origin");
    assert.equal(me.orcid, ORCID);
    assert.equal(me.affiliations[0].organization, "Brown University");
    assert.equal(me.email, "josiah@brown.example", "a public ORCID email fills in the form");
    assert.equal(me.application.status, "none");

    // a change must come from the Apply page, and must be valid
    const post = (body, headers = SITE) => fetch(`${env.pub}/members/api/application`, { method: "POST", headers: { ...headers, Cookie: session, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    assert.equal((await post(goodApplication(), {})).status, 403, "no Origin");
    assert.equal((await post(goodApplication(), { Origin: "https://evil.test" })).status, 403, "foreign Origin");
    r = await post(goodApplication({ bio: "short", photo: dataUrl(fakeJpeg(512, 512), "image/png") }));
    assert.equal(r.status, 422);
    assert.deepEqual(Object.keys((await r.json()).errors).sort(), ["bio", "photo"]);
    const noSession = await fetch(`${env.pub}/members/api/application`, { method: "POST", headers: { ...SITE, "Content-Type": "application/json" }, body: "{}" });
    assert.equal(noSession.status, 401);

    r = await post(goodApplication());
    assert.equal(r.status, 200);
    let app = (await r.json()).application;
    assert.equal(app.status, "pending");
    assert.match(app.current.photo, new RegExp(`^${env.pub}/members/photos/${ORCID}-[0-9a-f]{12}\\.jpg$`));
    assert.equal(readdirSync(join(env.dataDir, "photos")).length, 1);
    assert.ok(env.logs.some((l) => l.includes(`application new ${ORCID}`)), "a new application is logged for the journal");

    // waiting applications are not public
    let list = await (await fetch(`${env.pub}/members/api/members`)).json();
    assert.deepEqual(list.members, []);

    // the review page: token required; then approve
    assert.equal((await fetch(`${env.admin}/api/admin/records`)).status, 401);
    assert.equal((await fetch(`${env.admin}/?token=wrong`, { redirect: "manual" })).status, 401);
    const login = await fetch(`${env.admin}/?token=${TOKEN}`, { redirect: "manual" });
    const adminCookie = setCookies(login)[0];
    const records = (await (await fetch(`${env.admin}/api/admin/records`, { headers: { Cookie: adminCookie } })).json()).records;
    assert.equal(records[0].email, "josiah@example.org", "the reviewer sees the private email");
    const adminPost = (path, body) => fetch(`${env.admin}/api/admin/records/${ORCID}${path}`, { method: "POST", headers: { Cookie: adminCookie, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    assert.equal((await adminPost("/approve")).status, 200);
    assert.equal((await adminPost("/approve")).status, 409, "nothing left to approve");

    list = await (await fetch(`${env.pub}/members/api/members`)).json();
    assert.equal(list.members.length, 1);
    const [m] = list.members;
    assert.deepEqual(Object.keys(m).sort(), ["affiliation", "bio", "name", "orcid", "photo", "role", "since", "website"], "no email, no internals");
    const photo = await fetch(m.photo);
    assert.equal(photo.headers.get("content-type"), "image/jpeg");
    assert.match(photo.headers.get("cache-control"), /immutable/);

    // a change waits for review while the published entry stays
    r = await post(goodApplication({ bio: "A revised bio that is still long enough to pass the fifty character rule.", photo: null }));
    app = (await r.json()).application;
    assert.equal(app.status, "published+pending");
    assert.equal(app.pending.photo, app.published.photo, "the photo is kept when none is sent");
    list = await (await fetch(`${env.pub}/members/api/members`)).json();
    assert.match(list.members[0].bio, /psychoceramics/);
    assert.equal((await adminPost("/reject", { reason: "Please describe your Dynalytics work." })).status, 200);
    app = (await (await fetch(`${env.pub}/members/api/me`, { headers: { ...SITE, Cookie: session } })).json()).application;
    assert.equal(app.status, "published", "a rejected change leaves the published entry");

    // withdrawal deletes the record and every photo
    r = await fetch(`${env.pub}/members/api/application`, { method: "DELETE", headers: { ...SITE, Cookie: session } });
    assert.equal((await r.json()).application.status, "none");
    list = await (await fetch(`${env.pub}/members/api/members`)).json();
    assert.deepEqual(list.members, []);
    assert.deepEqual(readdirSync(join(env.dataDir, "photos")), []);

    // an altered session cookie is not a session
    const tampered = session.replace(/.$/, (c) => (c === "A" ? "B" : "A"));
    assert.equal((await (await fetch(`${env.pub}/members/api/me`, { headers: { ...SITE, Cookie: tampered } })).json()).signedIn, false);

    // the store survives a restart: written to disk
    const saved = JSON.parse(readFileSync(join(env.dataDir, "members.json"), "utf8"));
    assert.deepEqual(saved.records, {});
  } finally { env.close(); }
});

test("an oversized request is refused with 413; a bad ORCID code ends in an error, not a session", async () => {
  const env = await startAll();
  try {
    const { session } = await signIn(env);
    const big = JSON.stringify({ ...goodApplication(), bio: "x".repeat(1024 * 1024) });
    const r = await fetch(`${env.pub}/members/api/application`, { method: "POST", headers: { ...SITE, Cookie: session, "Content-Type": "application/json" }, body: big });
    assert.equal(r.status, 413);

    const start = await fetch(`${env.pub}/members/api/orcid/start`, { redirect: "manual" });
    const state = new URL(start.headers.get("location")).searchParams.get("state");
    const cb = await fetch(`${env.pub}/members/api/orcid/callback?code=bad-code&state=${state}`, { redirect: "manual", headers: { Cookie: setCookies(start)[0] } });
    assert.equal(cb.headers.get("location"), "https://dynasite.test/apply?error=orcid-failed");
    assert.ok(!setCookies(cb).some((c) => c.startsWith("dm_session=") && c.length > 12));
  } finally { env.close(); }
});

test("signing out ends every earlier session of that applicant, and a new sign-in works again", async () => {
  const env = await startAll();
  try {
    const first = (await signIn(env)).session;
    const copy = (await signIn(env)).session;   // the same applicant in another browser
    const me = (cookie) => fetch(`${env.pub}/members/api/me`, { headers: { ...SITE, Cookie: cookie } }).then((r) => r.json());
    const apply = await fetch(`${env.pub}/members/api/application`, { method: "POST", headers: { ...SITE, Cookie: first, "Content-Type": "application/json" }, body: JSON.stringify(goodApplication()) });
    assert.equal(apply.status, 200);
    assert.equal((await me(copy)).signedIn, true);

    const out = await fetch(`${env.pub}/members/api/signout`, { method: "POST", headers: { ...SITE, Cookie: first } });
    assert.equal(out.status, 200);
    assert.equal((await me(first)).signedIn, false, "the cookie that signed out");
    assert.equal((await me(copy)).signedIn, false, "and the copy in the other browser");
    const again = (await signIn(env)).session;
    assert.equal((await me(again)).signedIn, true, "a new sign-in, even in the same millisecond, is a session");
    assert.equal((await me(again)).application.status, "pending", "the application is untouched");
    assert.equal((await fetch(`${env.pub}/members/api/signout`, { method: "POST", headers: { Cookie: again } })).status, 403, "sign-out also needs the Apply page");
  } finally { env.close(); }
});

test("Store: a change that fails, in its own code or on disk, leaves memory as it was", async () => {
  const dir = mkdtempSync(join(tmpdir(), "store-"));
  try {
    const store = new Store(dir);
    await store.change((rs) => { rs.a = { orcid: "a", published: null }; });
    await assert.rejects(store.change((rs) => { rs.a.published = { name: "X" }; rs.b = {}; throw new Error("boom"); }), /boom/);
    assert.deepEqual(store.all(), [{ orcid: "a", published: null }], "the half-made change is undone");

    const runsAsRoot = typeof process.getuid === "function" && process.getuid() === 0;
    if (!runsAsRoot) {
      chmodSync(dir, 0o555);   // the temporary file cannot be created
      try {
        await assert.rejects(store.change((rs) => { rs.c = { orcid: "c" }; }));
        assert.equal(store.get("c"), null, "a failed write is undone in memory");
      } finally { chmodSync(dir, 0o755); }
    }
    await store.change((rs) => { rs.d = { orcid: "d" }; });
    assert.deepEqual(Object.keys(new Store(dir).data.records).sort(), ["a", "d"], "the queue goes on after a failure; the disk has only what was saved");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("loadJson: missing gives the empty value; a damaged file stops with where to restore it from", () => {
  const dir = mkdtempSync(join(tmpdir(), "json-"));
  try {
    assert.deepEqual(loadJson(join(dir, "none.json"), { records: {} }), { records: {} });
    writeFileSync(join(dir, "bad.json"), "{ not json");
    assert.throws(() => loadJson(join(dir, "bad.json"), {}), /does not parse.*nightly backup/);
    writeFileSync(join(dir, "members.json"), "{");
    assert.throws(() => new Store(dir), /members\.json does not parse/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("without ORCID credentials applications are closed, and secrets that are too short are refused", async () => {
  const env = await startAll({ orcidClientId: "", orcidClientSecret: "", applyUrl: "https://dynasite.test/apply?api=local" });
  try {
    const start = await fetch(`${env.pub}/members/api/orcid/start`, { redirect: "manual" });
    assert.equal(start.headers.get("location"), "https://dynasite.test/apply?api=local&error=not-configured", "the error joins an existing query");
    assert.equal((await (await fetch(`${env.pub}/members/api/me`, { headers: SITE })).json()).configured, false);
  } finally { env.close(); }
  const dataDir = mkdtempSync(join(tmpdir(), "members-"));
  assert.throws(() => createMembersService({ dataDir, sessionSecret: "short", adminToken: TOKEN, publicOrigin: "http://x" }), /SESSION_SECRET/);
  assert.throws(() => createMembersService({ dataDir, sessionSecret: SECRET, adminToken: "short", publicOrigin: "http://x" }), /ADMIN_TOKEN/);
  rmSync(dataDir, { recursive: true, force: true });
});

test("the hub's Members page, the Apply page and the admin page use the same members service", () => {
  const app = readFileSync(join(root, "assets", "app.js"), "utf8");
  const apply = readFileSync(join(root, "apply.html"), "utf8");
  const appApi = /return api && [^:]+\? api : "([^"]+)"/.exec(app)[1];
  const pageApi = /data-members-api="([^"]+)"/.exec(apply)[1];
  assert.equal(appApi, pageApi);
  assert.match(readFileSync(join(root, "index.html"), "utf8"), /class="mast-link" href="#\/members" data-route="members"/, "Members is linked beside search");
  assert.match(app, /else if \(r === "members"\) renderMembers\(view\)/, "and its route still renders");
  assert.match(apply, /assets\/apply\.js\?v=[0-9a-f]{8}/, "apply.js is cache-stamped");
  assert.doesNotMatch(apply, /googletagmanager|analytics\.js|data-dynasite-analytics/, "the Join page runs no third-party script");
  const admin = readFileSync(join(root, "admin.html"), "utf8");
  assert.doesNotMatch(admin, /googletagmanager|analytics\.js/, "the admin page is never tracked");
  assert.equal(/data-members-api="([^"]+)"/.exec(admin)[1], pageApi, "and talks to the same service");
});

test("a signed cookie has exactly one spelling: changing the spare bits of its last character is refused", () => {
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const v = sign({ orcid: "0000-0002-1825-0097", exp: Date.now() + 60000 }, "s3cret");
  assert.ok(unsign(v, "s3cret"));
  const twin = v.slice(0, -1) + A[A.indexOf(v.at(-1)) ^ 1];   // decodes to the same bytes
  assert.equal(unsign(twin, "s3cret"), null);
});

/* ---------- newsletter ---------- */

test("emailsIn finds every address once in a pasted export", () => {
  const csv = 'Email address,First name\n"Ann <ann@uni.example>",Ann\nBOB@x.org;bob@x.org, carl@y.co.uk\nnot-an-email\n';
  assert.deepEqual(emailsIn(csv), ["ann@uni.example", "BOB@x.org", "carl@y.co.uk"]);
  assert.deepEqual(emailsIn(""), []);
  assert.ok(isEmail("a@b.org") && !isEmail("a@b") && !isEmail("a b@c.org") && !isEmail("x".repeat(200) + "@b.org"));
});

test("Subscribers: one entry per address in any case, oldest first, a comma-separated line, removal, import", async () => {
  const dir = mkdtempSync(join(tmpdir(), "subs-"));
  try {
    const subs = new Subscribers(dir);
    assert.deepEqual(await subs.add("b@x.org", "join", "2026-12-02T00:00:00Z"), { added: true });
    assert.deepEqual(await subs.add("A@x.org", "home", "2026-12-01T00:00:00Z"), { added: true });
    assert.deepEqual(await subs.add("B@X.ORG", "home"), { added: false }, "the same address in another case");
    assert.equal(subs.line(), "A@x.org, b@x.org");
    await assert.rejects(subs.add("nope", "join"), /not an email/);
    assert.deepEqual(await subs.importText("a@x.org\nc@x.org, d@x.org", "2026-12-03T00:00:00Z"), { found: 3, added: 2, already: 1 });
    assert.equal(subs.line(), "A@x.org, b@x.org, c@x.org, d@x.org");
    assert.deepEqual(await subs.remove(" C@X.org "), { removed: true });
    assert.deepEqual(await subs.remove("c@x.org"), { removed: false });
    assert.equal(new Subscribers(dir).line(), "A@x.org, b@x.org, d@x.org", "kept on disk");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("newsletter end to end: subscribe from the site only, same answer for repeats, bots kept out, unsubscribe, owner's list", async () => {
  const env = await startAll();
  try {
    const post = (path, body, headers = SITE) => fetch(`${env.pub}/members/api/${path}`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const pre = await fetch(`${env.pub}/members/api/subscribe`, { method: "OPTIONS", headers: SITE });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get("access-control-allow-origin"), "https://dynasite.test");
    assert.equal((await post("subscribe", { email: "ann@uni.example" }, { Origin: "https://evil.test" })).status, 403);
    assert.equal((await post("subscribe", { email: "not an email" })).status, 422);
    assert.deepEqual(await (await post("subscribe", { email: "ann@uni.example", source: "join" })).json(), { ok: true });
    assert.deepEqual(await (await post("subscribe", { email: "ANN@uni.example", source: "home" })).json(), { ok: true }, "a repeat looks the same");
    assert.equal((await post("subscribe", { email: "bot@spam.example", company: "Acme" })).status, 200, "the honeypot answers like success");
    await post("subscribe", { email: "bo@uni.example", source: "made-up" });
    const login = await fetch(`${env.admin}/?token=${TOKEN}`, { redirect: "manual" });
    const cookie = { Cookie: setCookies(login)[0] };
    let list = await (await fetch(`${env.admin}/api/admin/subscribers`, { headers: cookie })).json();
    assert.equal(list.line, "ann@uni.example, bo@uni.example");
    assert.deepEqual(list.subscribers.map((x) => x.source), ["join", "site"], "unknown sources are stored as 'site'");
    assert.ok(env.logs.some((l) => /newsletter: new subscriber from join/.test(l)) && !env.logs.some((l) => l.includes("ann@")), "logged without the address");

    assert.deepEqual(await (await post("unsubscribe", { email: "Ann@Uni.example" })).json(), { ok: true });
    assert.deepEqual(await (await post("unsubscribe", { email: "never@x.org" })).json(), { ok: true }, "the same answer for an address not on the list");
    const imp = await (await fetch(`${env.admin}/api/admin/subscribers/import`, { method: "POST", headers: { ...cookie, "Content-Type": "application/json" }, body: JSON.stringify({ text: "Email\ncarl@y.co.uk\nbo@uni.example" }) })).json();
    assert.deepEqual(imp, { found: 2, added: 1, already: 1 });
    assert.equal((await fetch(`${env.admin}/api/admin/subscribers?email=carl%40y.co.uk`, { method: "DELETE", headers: cookie })).status, 200);
    list = await (await fetch(`${env.admin}/api/admin/subscribers`, { headers: cookie })).json();
    assert.equal(list.line, "bo@uni.example");
    assert.equal((await fetch(`${env.admin}/api/admin/subscribers`)).status, 401, "the list needs the review token");
    assert.equal((await fetch(`${env.pub}/members/api/subscribers`)).status, 404, "and is not on the public side");
  } finally { env.close(); }
});

test("the Join page offers both options, and no page still loads EmailOctopus", () => {
  const apply = readFileSync(join(root, "apply.html"), "utf8");
  assert.match(apply, /id="member"[\s\S]*id="apply-app"/, "membership option holds the application");
  assert.match(apply, /id="newsletter"[\s\S]*id="nl-form"[\s\S]*id="unsubscribe"/, "newsletter option: subscribe, then unsubscribe");
  for (const f of ["apply.html", "index.html", "carmnotes.html", "assets/app.js", "assets/apply.js", "build/sources.json", "assets/catalog.js"]) {
    assert.doesNotMatch(readFileSync(join(root, f), "utf8"), /eomail|emailoctopus/i, f);
  }
  const app = readFileSync(join(root, "assets", "app.js"), "utf8");
  assert.match(app, /MEMBERS_API \+ "\/api\/subscribe"/, "the hub box posts to the members service");
});
