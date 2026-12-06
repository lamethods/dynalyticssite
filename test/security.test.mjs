// The pages' Content-Security-Policy, the Join page without third-party scripts, and the Studio
// that refuses to run open on a network address or to serve dot-files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => readFileSync(join(root, f), "utf8");
const cspOf = (html) => (/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html) || [])[1];
const directive = (csp, name) => (csp.split(";").map((d) => d.trim().split(/\s+/)).find((d) => d[0] === name) || []).slice(1);

test("the hub and the Join page carry a Content-Security-Policy, right after the charset", () => {
  for (const f of ["index.html", "apply.html"]) {
    const html = read(f);
    assert.match(html, /<head>\n  <meta charset="utf-8" \/>\n  <meta http-equiv="Content-Security-Policy"/, f);
    const csp = cspOf(html);
    assert.deepEqual(directive(csp, "default-src"), ["'self'"], f);
    assert.deepEqual(directive(csp, "object-src"), ["'none'"], f);
    assert.deepEqual(directive(csp, "base-uri"), ["'self'"], f);
    assert.ok(!directive(csp, "script-src").some((s) => /unsafe/.test(s)), `${f}: no inline or eval'd scripts`);
    assert.ok(directive(csp, "connect-src").includes("https://pak.dynasite.org"), `${f}: the members service can be reached`);
  }
  assert.deepEqual(directive(cspOf(read("apply.html")), "script-src"), ["'self'"], "the Join page: this site's scripts only");
});

test("no inline scripts or inline event handlers, which the policy would block", () => {
  for (const f of ["index.html", "apply.html"]) {
    const html = read(f);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/, `${f}: every script is a file`);
    assert.doesNotMatch(html, /\son[a-z]+=/, `${f}: no on…= attributes`);
  }
  for (const f of ["assets/app.js", "assets/apply.js", "assets/navmenu.js", "assets/theme.js", "assets/theme-toggle.js"]) {
    assert.doesNotMatch(read(f), /\son(error|load|click|change|input|submit|mouse\w+)=/, `${f}: no inline handlers in generated HTML`);
  }
});

test("analytics: on the hub, after the policy; never on the Join page", () => {
  const index = read("index.html");
  assert.ok(index.indexOf("Content-Security-Policy") < index.indexOf("assets/analytics.js"), "the policy covers the script it loads");
  assert.ok(directive(cspOf(index), "script-src").includes("https://*.googletagmanager.com"));
  assert.doesNotMatch(read("apply.html"), /analytics\.js|googletagmanager/);
  const check = spawnSync(process.execPath, [join(root, "build/inject-analytics.mjs"), "--check"], { encoding: "utf8" });
  assert.equal(check.status, 0, check.stderr);
});

test("the Studio refuses to run without a password on a network address", () => {
  const r = spawnSync(process.execPath, [join(root, "server.mjs")], {
    cwd: root, encoding: "utf8", timeout: 10000,
    env: { ...process.env, STUDIO_HOST: "0.0.0.0", PORT: "0", STUDIO_PASSWORD: "" }
  });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /refusing to listen on 0\.0\.0\.0 without a password/);
});

test("the Studio never serves a dot-file, and still serves the site", async () => {
  const port = 18000 + Math.floor(Math.random() * 2000);
  const child = spawn(process.execPath, [join(root, "server.mjs")], { cwd: root, env: { ...process.env, PORT: String(port), STUDIO_HOST: "127.0.0.1", STUDIO_PASSWORD: "" }, stdio: ["ignore", "pipe", "pipe"] });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("the Studio did not start")), 10000);
      child.stdout.on("data", (d) => { if (/running/.test(String(d))) { clearTimeout(timer); resolve(); } });
      child.on("exit", (code) => { clearTimeout(timer); reject(new Error(`the Studio exited (${code})`)); });
    });
    const get = (p) => fetch(`http://127.0.0.1:${port}${p}`).then((r) => r.status);
    assert.equal(await get("/index.html"), 200);
    for (const p of ["/.gitignore", "/.git/HEAD", "/.studio-auth.json", "/assets/../.gitignore", "/%2Egitignore", "/studio/.hidden"]) {
      assert.equal(await get(p), 404, p);
    }
  } finally { child.kill(); }
});
