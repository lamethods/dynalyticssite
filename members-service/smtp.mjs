// A small SMTP client (Node built-ins only) for the members service's own emails: the newsletter
// confirmation and unsubscribe links, one plain-text message at a time.
//
//   mailConfigFromEnv(env)   { host, port, user, pass, from } from SMTP_* / MAIL_FROM, or null
//   sendMail(cfg, { to, subject, text })
//
// Port 465 speaks TLS from the start; any other port must offer STARTTLS, which is required before
// the password is sent. Only a server on this machine (127.0.0.1, localhost) may be used without
// TLS, which is what the tests do.
import net from "node:net";
import tls from "node:tls";
import { randomBytes } from "node:crypto";

const LOCAL = new Set(["127.0.0.1", "localhost", "::1"]);

// SMTP_PASS_B64 holds the password base64-encoded, so no character in it can upset the settings
// file's quoting; SMTP_PASS is read when it is absent.
export function mailConfigFromEnv(env = process.env) {
  const host = String(env.SMTP_HOST || "").trim();
  if (!host) return null;
  const pass = env.SMTP_PASS_B64 ? Buffer.from(env.SMTP_PASS_B64, "base64").toString("utf8") : String(env.SMTP_PASS || "");
  const user = String(env.SMTP_USER || "").trim();
  const from = String(env.MAIL_FROM || user).trim();
  const cfg = { host, port: Number(env.SMTP_PORT || 587), user, pass, from };
  if (!addressOf(from)) throw new Error("MAIL_FROM (or SMTP_USER) must be an email address, e.g. Dynalytics <news@example.org>");
  return cfg;
}

// "Name <a@b.org>" or "a@b.org" -> "a@b.org"; null when there is no plain address in it.
export function addressOf(from) {
  const m = /<([^<>\s@]+@[^<>\s@]+)>\s*$/.exec(String(from)) || /^([^<>\s@]+@[^<>\s@]+)$/.exec(String(from).trim());
  return m ? m[1] : null;
}

const encodeWord = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`);

// The whole message, CRLF line ends, the body base64 in 76-character lines (no line starts with a dot).
export function buildMessage({ from, to, subject, text, now = new Date() }) {
  if ([from, to, subject].some((v) => /[\r\n]/.test(String(v)))) throw new Error("a header contains a line break");
  const domain = (addressOf(from) || "localhost").split("@")[1];
  const body = Buffer.from(String(text).replace(/\r?\n/g, "\r\n"), "utf8").toString("base64").replace(/.{76}/g, "$&\r\n");
  return [
    `From: ${from}`, `To: <${to}>`, `Subject: ${encodeWord(subject)}`, `Date: ${now.toUTCString()}`,
    `Message-ID: <${randomBytes(12).toString("hex")}@${domain}>`, "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: base64", "", body
  ].join("\r\n");
}

// One SMTP conversation over a socket that may be swapped for a TLS one (STARTTLS).
class Conversation {
  constructor(socket, timeoutMs) { this.timeoutMs = timeoutMs; this.replies = []; this.waiting = []; this.attach(socket); }

  attach(socket) {
    if (this.socket) this.socket.removeAllListeners("data");
    this.socket = socket;
    this.buf = "";
    this.lines = [];
    socket.setTimeout(this.timeoutMs, () => socket.destroy(new Error("the mail server did not answer in time")));
    socket.on("data", (d) => {
      this.buf += d.toString("utf8");
      let i;
      while ((i = this.buf.indexOf("\r\n")) >= 0) {
        const line = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 2);
        this.lines.push(line);
        if (/^\d{3}(?: |$)/.test(line)) this.deliver({ code: Number(line.slice(0, 3)), lines: this.lines.splice(0) });
      }
    });
    socket.on("error", (e) => this.fail(e));
    socket.on("close", () => this.fail(new Error("the mail server closed the connection")));
  }

  deliver(reply) { const w = this.waiting.shift(); if (w) w.resolve(reply); else this.replies.push(reply); }
  fail(e) { this.error = this.error || e; this.waiting.splice(0).forEach((w) => w.reject(this.error)); }

  next() {
    if (this.replies.length) return Promise.resolve(this.replies.shift());
    if (this.error) return Promise.reject(this.error);
    return new Promise((resolve, reject) => this.waiting.push({ resolve, reject }));
  }

  // Sends a line (or nothing) and waits for a reply with one of the expected codes.
  async step(line, expect, shown = line) {
    if (line != null) this.socket.write(line + "\r\n");
    const r = await this.next();
    if (!expect.includes(r.code)) {
      throw new Error(`the mail server answered ${r.code} to ${shown ?? "the greeting"}: ${r.lines.at(-1).slice(4)}`);
    }
    return r;
  }
}

const connected = (socket, event) => new Promise((resolve, reject) => {
  socket.once(event, () => resolve(socket));
  socket.once("error", reject);
});

export async function sendMail(cfg, { to, subject, text }, { timeoutMs = 20000, helo = "dynasite.org" } = {}) {
  const fromAddr = addressOf(cfg.from);
  if (!fromAddr) throw new Error("no sender address");
  if (/[\s<>]/.test(to) || !to.includes("@")) throw new Error("not a recipient address");
  const local = LOCAL.has(cfg.host);
  const implicit = cfg.port === 465;
  const first = implicit
    ? await connected(tls.connect({ host: cfg.host, port: cfg.port, servername: cfg.host }), "secureConnect")
    : await connected(net.connect({ host: cfg.host, port: cfg.port }), "connect");
  const c = new Conversation(first, timeoutMs);
  try {
    await c.step(null, [220]);
    let ehlo = await c.step(`EHLO ${helo}`, [250]);
    if (!implicit) {
      if (ehlo.lines.some((l) => /^250[- ]STARTTLS\b/i.test(l))) {
        await c.step("STARTTLS", [220]);
        const secured = await connected(tls.connect({ socket: c.socket, servername: cfg.host }), "secureConnect");
        c.attach(secured);
        ehlo = await c.step(`EHLO ${helo}`, [250]);
      } else if (!local) {
        throw new Error(`${cfg.host}:${cfg.port} offers no STARTTLS; use port 465 or 587`);
      }
    }
    if (cfg.user) {
      const auth = ehlo.lines.find((l) => /^250[- ]AUTH[ =]/i.test(l)) || "";
      if (/\bPLAIN\b/i.test(auth)) {
        await c.step(`AUTH PLAIN ${Buffer.from(`\0${cfg.user}\0${cfg.pass}`).toString("base64")}`, [235], "AUTH PLAIN");
      } else {
        await c.step("AUTH LOGIN", [334]);
        await c.step(Buffer.from(cfg.user).toString("base64"), [334], "the user name");
        await c.step(Buffer.from(cfg.pass).toString("base64"), [235], "the password");
      }
    }
    await c.step(`MAIL FROM:<${fromAddr}>`, [250]);
    await c.step(`RCPT TO:<${to}>`, [250, 251]);
    await c.step("DATA", [354]);
    await c.step(`${buildMessage({ from: cfg.from, to, subject, text })}\r\n.`, [250], "the message");
    c.socket.write("QUIT\r\n");
  } finally {
    c.socket.end();
    c.socket.destroy();
  }
}
