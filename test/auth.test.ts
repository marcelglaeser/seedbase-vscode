import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AuthError,
  initiateLogin,
  normalizeApiUrl,
  pollForToken,
  resolvePollUrl,
} from "../src/auth";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function fetchSequence(responses: Array<() => Response>): typeof fetch {
  let i = 0;
  return async () => {
    const make = responses[Math.min(i, responses.length - 1)];
    i += 1;
    return make();
  };
}

test("normalizeApiUrl accepts https and localhost http", () => {
  assert.equal(normalizeApiUrl("https://seedba.se/api/v1/"), "https://seedba.se/api/v1");
  assert.equal(normalizeApiUrl("http://localhost:8000/api/v1"), "http://localhost:8000/api/v1");
  assert.throws(() => normalizeApiUrl("http://evil.example/api/v1"), AuthError);
  assert.throws(() => normalizeApiUrl("not a url"), AuthError);
});

test("resolvePollUrl resolves relative to the API base", () => {
  const base = "https://seedba.se/api/v1";
  assert.equal(
    resolvePollUrl(base, "https://seedba.se/api/v1/cli/auth/poll/abc/"),
    "https://seedba.se/api/v1/cli/auth/poll/abc/",
  );
  assert.equal(
    resolvePollUrl(base, "/api/v1/cli/auth/poll/abc/"),
    "https://seedba.se/api/v1/cli/auth/poll/abc/",
  );
  assert.equal(
    resolvePollUrl(base, "cli/auth/poll/abc/"),
    "https://seedba.se/api/v1/cli/auth/poll/abc/",
  );
});

test("initiateLogin parses the initiate response", async () => {
  const fetchImpl = fetchSequence([
    () => jsonResponse({ code: "ABCD", browser_url: "https://seedba.se/cli-auth/ABCD", poll_url: "/api/v1/cli/auth/poll/ABCD/" }),
  ]);
  const result = await initiateLogin("https://seedba.se/api/v1", fetchImpl);
  assert.equal(result.code, "ABCD");
  assert.equal(result.browserUrl, "https://seedba.se/cli-auth/ABCD");
  assert.equal(result.pollUrl, "/api/v1/cli/auth/poll/ABCD/");
});

test("initiateLogin rejects incomplete responses", async () => {
  const fetchImpl = fetchSequence([() => jsonResponse({ code: "ABCD" })]);
  await assert.rejects(initiateLogin("https://seedba.se/api/v1", fetchImpl), AuthError);
});

test("pollForToken returns the token once authorized", async () => {
  const fetchImpl = fetchSequence([
    () => jsonResponse({ status: "pending" }),
    () => jsonResponse({ status: "pending" }),
    () => jsonResponse({ status: "authorized", token: "tok_123" }),
  ]);
  const token = await pollForToken("https://seedba.se/api/v1/cli/auth/poll/x/", {
    fetchImpl,
    intervalMs: 1,
  });
  assert.equal(token, "tok_123");
});

test("pollForToken fails on expired status", async () => {
  const fetchImpl = fetchSequence([() => jsonResponse({ status: "expired" })]);
  await assert.rejects(
    pollForToken("https://x/", { fetchImpl, intervalMs: 1 }),
    /expired/,
  );
});

test("pollForToken treats 404/410 as expired", async () => {
  for (const status of [404, 410]) {
    const fetchImpl = fetchSequence([() => jsonResponse({}, status)]);
    await assert.rejects(
      pollForToken("https://x/", { fetchImpl, intervalMs: 1 }),
      /expired/,
    );
  }
});

test("pollForToken fails when authorized without token", async () => {
  const fetchImpl = fetchSequence([() => jsonResponse({ status: "authorized" })]);
  await assert.rejects(
    pollForToken("https://x/", { fetchImpl, intervalMs: 1 }),
    /token missing/,
  );
});

test("pollForToken times out", async () => {
  const fetchImpl = fetchSequence([() => jsonResponse({ status: "pending" })]);
  await assert.rejects(
    pollForToken("https://x/", { fetchImpl, intervalMs: 5, timeoutMs: 20 }),
    /timed out/,
  );
});

test("pollForToken honors abort signals", async () => {
  const controller = new AbortController();
  const fetchImpl = fetchSequence([
    () => {
      controller.abort();
      return jsonResponse({ status: "pending" });
    },
  ]);
  await assert.rejects(
    pollForToken("https://x/", { fetchImpl, intervalMs: 1000, signal: controller.signal }),
    /cancelled/,
  );
});
