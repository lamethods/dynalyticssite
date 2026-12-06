// The newsletter with SMTP settings: an address joins or leaves the list only through a link emailed
// to it. A fake SMTP server on 127.0.0.1 receives what the real client (members-service/smtp.mjs) sends.
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sendMail, buildMessage, addressOf, mailConfigFromEnv } from "../members-service/smtp.mjs";
import { createMembersService } from "../members-service/server.mjs";

const SECRET = "s".repeat(40);
const TOKEN = "t".repeat(32);
const SITE = { Origin: "https://dynasite.test" };

// A minimal SMTP server: EHLO with AUTH PLAIN LOGIN (no STARTTLS), one user, messages kept in `inbox`.
function fakeSmtp({ user = "news@dynasite.test", pass = "p@ss w0rd\"$", failRcpt = false, host = "127.0.0.1" } = {}) {
  const inbox = [];
  const server = net.createServer((sock) => {
    let buf = "", mode = "cmd", data = [], authed = false, loginStep = 0, loginUser = "", msg = {};
    const say = (l) => sock.write(l + "\r\n");
    say("220 fake ESMTP");
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      let i;
      while ((i = buf.indexOf("\r\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (mode === "data") {
          if (line === ".") { mode = "cmd"; inbox.push({ ...msg, raw: data.join("\r\n") }); data = []; say("250 queued"); }
          else data.push(line);
          continue;
        }
        if (loginStep === 1) { loginUser = Buffer.from(line, "base64").toString(); loginStep = 2; say("334 UGFzc3dvcmQ6"); continue; }
        if (loginStep === 2) { loginStep = 0; authed = loginUser === user && Buffer.from(line, "base64").toString() === pass; say(authed ? "235 ok" : "535 bad"); continue; }
        const [verb] = line.split(" ");
        if (/^EHLO$/i.test(verb)) { say("250-fake"); say("250-AUTH PLAIN LOGIN"); say("250 8BITMIME"); }
        else if (verb === "AUTH" && /^AUTH PLAIN /.test(line)) {
          const [, u, p] = Buffer.from(line.slice(11), "base64").toString().split("\0");
          authed = u === user && p === pass; say(authed ? "235 ok" : "535 bad credentials");
        } else if (line === "AUTH LOGIN") { loginStep = 1; say("334 VXNlcm5hbWU6"); }
        else if (verb === "MAIL") { if (!authed) { say("530 auth first"); continue; } msg = { from: /<(.*)>/.exec(line)[1] }; say("250 ok"); }
        else if (verb === "RCPT") { if (failRcpt) { say("550 no such user"); continue; } msg.to = /<(.*)>/.exec(line)[1]; say("250 ok"); }
        else if (verb === "DATA") { mode = "data"; say("354 go"); }
        else if (verb === "QUIT") { say("221 bye"); sock.end(); }
        else say("500 what");
      }
    });
    sock.on("error", () => {});
  });
  return new Promise((resolve) => server.listen(0, host, () => resolve({ server, inbox, port: server.address().port, user, pass })));
}

const bodyOf = (raw) => Buffer.from(raw.split("\r\n\r\n").slice(1).join("").replace(/\r\n/g, ""), "base64").toString("utf8");
const headerOf = (raw, name) => (new RegExp(`^${name}: (.*)$`, "mi").exec(raw) || [])[1];

test("addressOf, mailConfigFromEnv and buildMessage", () => {
  assert.equal(addressOf("Dynalytics <news@dynasite.org>"), "news@dynasite.org");
  assert.equal(addressOf("news@dynasite.org"), "news@dynasite.org");
  assert.equal(addressOf("Dynalytics"), null);
  assert.equal(mailConfigFromEnv({}), null, "no SMTP_HOST: no mail");
  const cfg = mailConfigFromEnv({ SMTP_HOST: "smtp.x.org", SMTP_USER: "a@x.org", SMTP_PASS_B64: Buffer.from("p\"$\\'w").toString("base64") });
  assert.deepEqual(cfg, { host: "smtp.x.org", port: 587, user: "a@x.org", pass: "p\"$\\'w", from: "a@x.org" }, "the base64 password keeps every character");
  assert.throws(() => mailConfigFromEnv({ SMTP_HOST: "h", SMTP_USER: "nobody" }), /MAIL_FROM/);
  const raw = buildMessage({ from: "Dynalytics <n@x.org>", to: "a@b.org", subject: "Möte", text: "Hei\nrivi kaksi ü\n" });
  assert.match(raw, /^Subject: =\?UTF-8\?B\?/m, "a non-ASCII subject is encoded");
  assert.equal(bodyOf(raw), "Hei\r\nrivi kaksi ü\r\n");
  assert.ok(raw.split("\r\n").every((l) => l.length <= 998 && !l.startsWith(".")), "short lines, none starting with a dot");
  assert.throws(() => buildMessage({ from: "n@x.org", to: "a@b.org\r\nBcc: x@y.org", subject: "s", text: "t" }), /line break/);
});

test("sendMail: AUTH PLAIN, the message arrives; a refusal is reported with the server's words", async () => {
  const smtp = await fakeSmtp();
  try {
    const cfg = { host: "127.0.0.1", port: smtp.port, user: smtp.user, pass: smtp.pass, from: "Dynalytics <news@dynasite.test>" };
    await sendMail(cfg, { to: "ann@uni.example", subject: "Hello", text: "Body text\n" });
    assert.equal(smtp.inbox.length, 1);
    assert.equal(smtp.inbox[0].from, "news@dynasite.test");
    assert.equal(smtp.inbox[0].to, "ann@uni.example");
    assert.equal(bodyOf(smtp.inbox[0].raw), "Body text\r\n");
    await assert.rejects(sendMail({ ...cfg, pass: "wrong" }, { to: "ann@uni.example", subject: "s", text: "t" }), /535 to AUTH PLAIN: bad credentials/);
    await assert.rejects(sendMail(cfg, { to: "a b@x.org", subject: "s", text: "t" }), /not a recipient/);
  } finally { smtp.server.close(); }
});

test("sendMail refuses to send a password without TLS to any server but this machine", async () => {
  // 127.0.0.2 is a loopback address on Linux (where the tests run) that the client does not count as
  // this machine, so it stands for any remote server without STARTTLS
  const smtp = await fakeSmtp({ host: "127.0.0.2" });
  try {
    const cfg = { host: "127.0.0.2", port: smtp.port, user: smtp.user, pass: smtp.pass, from: "n@dynasite.test" };
    await assert.rejects(sendMail(cfg, { to: "a@b.org", subject: "s", text: "t" }, { timeoutMs: 3000 }), /127\.0\.0\.2:\d+ offers no STARTTLS/);
    assert.equal(smtp.inbox.length, 0);
  } finally { smtp.server.close(); }
});

const listen = (handler) => new Promise((resolve) => {
  const s = createServer(handler).listen(0, "127.0.0.1", () => resolve({ server: s, origin: `http://127.0.0.1:${s.address().port}` }));
});

async function startWithMail(smtpOver = {}) {
  const smtp = await fakeSmtp(smtpOver);
  const dataDir = mkdtempSync(join(tmpdir(), "members-mail-"));
  const logs = [];
  let svc;
  const pub = await listen((req, res) => svc.publicHandler(req, res));
  const admin = await listen((req, res) => svc.adminHandler(req, res));
  svc = createMembersService({
    dataDir, publicOrigin: pub.origin, siteOrigin: "https://dynasite.test", applyUrl: "https://dynasite.test/apply",
    origins: ["https://dynasite.test"], sessionSecret: SECRET, adminToken: TOKEN,
    mail: { host: "127.0.0.1", port: smtp.port, user: smtp.user, pass: smtp.pass, from: "Dynalytics <news@dynasite.test>" }
  }, { log: (m) => logs.push(m) });
  const post = (path, body, headers = SITE) => fetch(`${pub.origin}/members/api/${path}`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const close = () => { [pub, admin].forEach((x) => x.server.close()); smtp.server.close(); rmSync(dataDir, { recursive: true, force: true }); };
  return { svc, smtp, post, pub: pub.origin, admin: admin.origin, logs, close };
}
const linkIn = (msg) => new URL(/https:\/\/dynasite\.test\/apply\?nl=[^\s]+/.exec(bodyOf(msg.raw))[0]);

test("subscribing emails a confirmation link; only that link's token adds the address", async () => {
  const env = await startWithMail();
  try {
    assert.equal((await (await fetch(`${env.pub}/members/api/health`)).json()).mail, true);
    const r = await env.post("subscribe", { email: "ann@uni.example", source: "join" });
    assert.equal(r.status, 200);
    assert.match((await r.json()).message, /confirmation link/);
    assert.equal(env.svc.subscribers.list().length, 0, "nothing is stored before the confirmation");
    assert.equal(env.smtp.inbox.length, 1);
    const mail = env.smtp.inbox[0];
    assert.equal(mail.to, "ann@uni.example");
    assert.match(headerOf(mail.raw, "Subject"), /Confirm your Dynalytics newsletter subscription/);
    const link = linkIn(mail);
    assert.equal(link.hash, "#newsletter");
    const token = link.searchParams.get("nl");

    assert.equal((await env.post("unsubscribe", { token })).status, 410, "a confirmation token cannot remove");
    assert.equal((await env.post("subscribe", { token: token.slice(0, -2) + "xx" })).status, 410, "an altered token is refused");
    const ok = await env.post("subscribe", { token });
    assert.equal(ok.status, 200);
    assert.match((await ok.json()).message, /on the list/);
    assert.deepEqual(env.svc.subscribers.list().map((x) => [x.email, x.source]), [["ann@uni.example", "join"]]);
    assert.ok(!env.logs.some((l) => l.includes("ann@")), "addresses never reach the log");
    assert.equal((await env.post("subscribe", { email: "bot@spam.example", company: "Acme" })).status, 200, "the honeypot answers like success");
    assert.equal(env.smtp.inbox.length, 1, "and sends nothing");
  } finally { env.close(); }
});

test("unsubscribing emails a removal link to a listed address only, and the same answer either way", async () => {
  const env = await startWithMail();
  try {
    await env.svc.subscribers.add("bo@uni.example", "import");
    const listed = await (await env.post("unsubscribe", { email: "BO@uni.example" })).json();
    const unknown = await (await env.post("unsubscribe", { email: "never@x.org" })).json();
    assert.deepEqual(listed, unknown, "the form tells nobody who is listed");
    assert.equal(env.smtp.inbox.length, 1, "a link only to the listed address");
    assert.equal(env.svc.subscribers.list().length, 1, "the address stays until its owner confirms");
    const link = linkIn(env.smtp.inbox[0]);
    assert.equal(link.hash, "#unsubscribe");
    assert.match(headerOf(env.smtp.inbox[0].raw, "Subject"), /Unsubscribe from the Dynalytics newsletter/);
    const r = await env.post("unsubscribe", { token: link.searchParams.get("nl") });
    assert.match((await r.json()).message, /removed/);
    assert.equal(env.svc.subscribers.list().length, 0);
  } finally { env.close(); }
});

test("at most 3 emails a day to one address; a send failure is a 503; the review page sends a test", async () => {
  const env = await startWithMail();
  try {
    for (let i = 0; i < 5; i++) await env.post("subscribe", { email: "cy@uni.example" });
    assert.equal(env.smtp.inbox.length, 3, "a fourth and fifth request send nothing");
    const login = await fetch(`${env.admin}/?token=${TOKEN}`, { redirect: "manual" });
    const cookie = login.headers.getSetCookie()[0].split(";")[0];
    const t = await fetch(`${env.admin}/api/mail-test`, { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: JSON.stringify({ to: "owner@uni.example" }) });
    assert.deepEqual(await t.json(), { ok: true, from: "Dynalytics <news@dynasite.test>" });
    assert.equal(env.smtp.inbox.at(-1).to, "owner@uni.example");
    assert.equal((await fetch(`${env.admin}/api/mail-test`, { method: "POST", body: "{}" })).status, 401, "the test needs the review token");
  } finally { env.close(); }
  const bad = await startWithMail({ failRcpt: true });
  try {
    const r = await bad.post("subscribe", { email: "dee@uni.example" });
    assert.equal(r.status, 503);
    assert.ok(bad.logs.some((l) => /could not be sent: the mail server answered 550/.test(l)));
  } finally { bad.close(); }
});
