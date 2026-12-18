import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { createGateway, readConfiguration, requireVerifiedDatabaseTls } from "./render-gateway.mjs";

const secret = () => randomBytes(32).toString("base64url");
const origin = "https://demo.example.test";
const bearer = secret();
const password = secret();
const config = readConfiguration({ REPOCOMPASS_PUBLIC_ORIGIN: origin, REPOCOMPASS_OWNER_TOKEN: bearer, REPOCOMPASS_GATEWAY_PASSWORD: password });

test("rejects missing, non-HTTPS and reused credentials", () => {
  assert.throws(() => readConfiguration({}));
  assert.throws(() => readConfiguration({ REPOCOMPASS_PUBLIC_ORIGIN: "http://example.test", REPOCOMPASS_OWNER_TOKEN: bearer, REPOCOMPASS_GATEWAY_PASSWORD: password }));
  assert.throws(() => readConfiguration({ REPOCOMPASS_PUBLIC_ORIGIN: origin, REPOCOMPASS_OWNER_TOKEN: bearer, REPOCOMPASS_GATEWAY_PASSWORD: bearer }));
});

test("rejects missing or downgraded database TLS settings", () => {
  const url = "postgresql://demo.example.test/db?sslmode=";
  assert.throws(() => requireVerifiedDatabaseTls({}));
  assert.throws(() => requireVerifiedDatabaseTls({ DATABASE_URL: url + "require" }));
  assert.throws(() => requireVerifiedDatabaseTls({ DATABASE_URL: url + "verify-full&sslmode=disable" }));
  assert.throws(() => requireVerifiedDatabaseTls({ DATABASE_URL: url + "verify-full", NODE_TLS_REJECT_UNAUTHORIZED: "0" }));
  assert.doesNotThrow(() => requireVerifiedDatabaseTls({ DATABASE_URL: url + "verify-full" }));
});

test("public reads, owner login, exact mutation authorization, expiry and logout", async t => {
  const received = [];
  const backend = createServer((req, res) => {
    received.push(req.headers);
    req.resume();
    res.writeHead(200, { "Set-Cookie": "private=1", "Cache-Control": "no-store" });
    res.end("ok");
  }).listen(0, "127.0.0.1");
  await once(backend, "listening");
  let time = 1000;
  const gateway = createGateway(config, backend.address().port, () => time).listen(0, "127.0.0.1");
  await once(gateway, "listening");
  t.after(() => { gateway.closeAllConnections(); gateway.close(); backend.closeAllConnections(); backend.close(); });
  const call = (path, method = "GET", headers = {}, data) => new Promise((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port: gateway.address().port, path, method,
      headers: { host: new URL(origin).host, ...headers } }, res => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers }));
    });
    req.on("error", reject);
    req.end(data);
  });
  assert.equal((await call("/api/repositories", "GET", { authorization: "Bearer " + bearer, cookie: "fake=1", "x-forwarded-host": "evil" })).status, 200);
  assert.equal(received[0].authorization, undefined);
  assert.equal(received[0].cookie, undefined);
  assert.equal(received[0]["x-forwarded-host"], undefined);
  assert.equal((await call("/api/repositories", "POST", { origin, authorization: "Bearer " + bearer }, "{}")).status, 401);
  assert.equal((await call("/api/repositories", "POST", { origin: "https://evil.test" }, "{}")).status, 403);
  assert.equal((await call("/", "GET", { host: "evil.test" })).status, 403);
  assert.equal((await call("/api/other", "POST", { origin }, "{}")).status, 405);
  const login = await call("/owner-login", "POST", { origin, "content-type": "application/x-www-form-urlencoded" }, new URLSearchParams({ password }).toString());
  assert.equal(login.status, 303);
  const cookie = login.headers["set-cookie"][0];
  assert.match(cookie, /Secure; HttpOnly; SameSite=Strict/);
  const owner = { origin, cookie: cookie.split(";")[0], "content-type": "application/json", authorization: "attacker" };
  const post = await call("/api/repositories", "POST", owner, "{}");
  assert.equal(post.status, 200);
  assert.equal(post.headers["set-cookie"], undefined);
  assert.equal(received.at(-1).authorization, "Bearer " + bearer);
  assert.equal(received.at(-1).origin, origin);
  assert.equal((await call("/api/repositories%2f", "POST", owner, "{}")).status, 405);
  assert.equal((await call("/api/repositories", "POST", { ...owner, "sec-fetch-site": "cross-site" }, "{}")).status, 403);
  assert.equal((await call("/owner-logout", "POST", owner)).status, 303);
  assert.equal((await call("/api/repositories", "POST", owner, "{}")).status, 401);
  const second = await call("/owner-login", "POST", { origin, "content-type": "application/x-www-form-urlencoded" }, new URLSearchParams({ password }).toString());
  time += 1800001;
  assert.equal((await call("/api/repositories", "POST", { ...owner, cookie: second.headers["set-cookie"][0].split(";")[0] }, "{}")).status, 401);
});
