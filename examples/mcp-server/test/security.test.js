// Unit tests for the MCP server's access controls. Run with: npm test
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createApp } from "../index.js";

const API_KEY = "test-key-0123456789abcdef0123456789abcdef";

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
}

// A fake upstream that records what it receives (stands in for n8n and GitHub).
function fakeUpstream() {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      calls.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (req.url.startsWith("/webhook/redirect")) {
        res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" });
        return res.end();
      }
      if (req.url.startsWith("/repos/")) {
        res.writeHead(201, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ number: 7, html_url: "https://github.com/o/r/issues/7" }));
      }
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("received");
    });
  });
  return { server, calls };
}

describe("MCP server security controls", () => {
  const upstream = fakeUpstream();
  let upstreamUrl;
  let mcp;
  let base;

  before(async () => {
    upstreamUrl = await listen(upstream.server);
    const app = createApp({
      MCP_API_KEY: API_KEY,
      GITHUB_TOKEN: "ghp_test",
      GITHUB_API_URL: upstreamUrl,
      TARGET_REPO: "acme/app",
      ALLOWED_WEBHOOK_PREFIXES: `${upstreamUrl}/webhook/`,
    });
    mcp = http.createServer(app);
    base = await listen(mcp);
  });

  after(() => {
    mcp.close();
    upstream.server.close();
  });

  const post = (path, body, key = API_KEY) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify(body),
    });

  it("serves /health without a key", async () => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
  });

  it("rejects actions without an API key", async () => {
    const res = await post("/action/createGithubIssue", { title: "x" }, null);
    assert.equal(res.status, 401);
  });

  it("rejects actions with a wrong API key", async () => {
    const res = await post("/action/createGithubIssue", { title: "x" }, "wrong");
    assert.equal(res.status, 401);
  });

  it("disables actions when MCP_API_KEY is not configured", async () => {
    const server = http.createServer(createApp({ GITHUB_TOKEN: "x", TARGET_REPO: "acme/app" }));
    const url = await listen(server);
    const res = await fetch(`${url}/action/createGithubIssue`, { method: "POST" });
    server.close();
    assert.equal(res.status, 503);
  });

  it("refuses repos outside the allowlist", async () => {
    const res = await post("/action/createGithubIssue", { repo: "someone-else/repo", title: "x" });
    assert.equal(res.status, 403);
  });

  it("refuses repo values that could rewrite the API path", async () => {
    const res = await post("/action/createGithubIssue", { repo: "acme/app/../../../user/repos", title: "x" });
    assert.equal(res.status, 400);
  });

  it("creates an issue in the allowed repo", async () => {
    const res = await post("/action/createGithubIssue", { title: "Critical vuln", body: "details" });
    const json = await res.json();
    assert.equal(res.status, 200);
    assert.equal(json.issueNumber, 7);
    const call = upstream.calls.find((c) => c.url === "/repos/acme/app/issues");
    assert.ok(call, "GitHub issues endpoint was called");
    assert.equal(call.headers.authorization, "Bearer ghp_test");
  });

  it("blocks webhook URLs outside the allowlist (SSRF)", async () => {
    for (const url of [
      "http://169.254.169.254/latest/meta-data/",
      `${upstreamUrl}/rest/workflows`,
      `${upstreamUrl}/webhook/../rest/workflows`,
      `${upstreamUrl}/webhookevil`,
      "file:///etc/passwd",
    ]) {
      const res = await post("/action/triggerN8nWebhook", { url, payload: {} });
      assert.equal(res.status, 403, `expected 403 for ${url}`);
    }
  });

  it("forwards payloads to allowed webhooks", async () => {
    const res = await post("/action/triggerN8nWebhook", {
      url: `${upstreamUrl}/webhook/remediation`,
      payload: { op: "test" },
    });
    const json = await res.json();
    assert.equal(res.status, 200);
    assert.equal(json.body, "received");
    const call = upstream.calls.find((c) => c.url === "/webhook/remediation");
    assert.deepEqual(JSON.parse(call.body), { op: "test" });
  });

  it("does not follow redirects from an allowed webhook", async () => {
    const res = await post("/action/triggerN8nWebhook", { url: `${upstreamUrl}/webhook/redirect`, payload: {} });
    const json = await res.json();
    assert.equal(json.status, 302);
    assert.equal(json.ok, false);
  });
});
