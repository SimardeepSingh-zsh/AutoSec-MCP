import express from "express";
import { createHash, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Owner: 1-39 chars of letters, digits and hyphens. Repo: letters, digits, ".", "_" and "-".
const REPO_PATTERN = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const MAX_TITLE_LENGTH = 256;
const MAX_BODY_LENGTH = 65536;

function splitList(value) {
  return (value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function digest(value) {
  return createHash("sha256").update(String(value)).digest();
}

// Constant-time comparison that does not leak the key length.
function sameSecret(a, b) {
  return timingSafeEqual(digest(a), digest(b));
}

function readPresentedKey(req) {
  const header = req.get("authorization") || "";
  if (header.toLowerCase().startsWith("bearer ")) return header.slice(7).trim();
  return req.get("x-api-key") || "";
}

// Normalise each allowed prefix so that it always ends at a path boundary.
function normalizePrefix(prefix) {
  try {
    const url = new URL(prefix);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.href.endsWith("/") ? url.href : `${url.href}/`;
  } catch {
    return null;
  }
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function createApp(env = process.env) {
  const apiKey = env.MCP_API_KEY || "";
  const githubToken = env.GITHUB_TOKEN || "";
  const githubApi = (env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, "");
  const targetRepo = env.TARGET_REPO || "";
  const allowedRepos = new Set(
    [...splitList(env.ALLOWED_REPOS), targetRepo].filter(Boolean).map((repo) => repo.toLowerCase())
  );
  const allowedWebhookPrefixes = splitList(env.ALLOWED_WEBHOOK_PREFIXES).map(normalizePrefix).filter(Boolean);
  const timeoutMs = Number(env.OUTBOUND_TIMEOUT_MS) || 10000;

  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "100kb" }));

  app.get("/health", (_req, res) => res.json({ ok: true }));

  // Every action has side effects, so every action requires the shared API key.
  app.use("/action", (req, res, next) => {
    if (!apiKey) {
      return res.status(503).json({ ok: false, error: "MCP_API_KEY is not set; actions are disabled" });
    }
    const presented = readPresentedKey(req);
    if (!presented || !sameSecret(presented, apiKey)) {
      return res.status(401).json({ ok: false, error: "unauthorized" });
    }
    return next();
  });

  async function githubRequest(method, apiPath, body) {
    const resp = await fetch(`${githubApi}${apiPath}`, {
      method,
      headers: {
        "User-Agent": "autosec-mcp-server",
        Authorization: `Bearer ${githubToken}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await resp.text();
    if (!resp.ok) {
      // Keep GitHub's error details in the server log, not in the API response.
      console.error(`GitHub API ${method} ${apiPath} failed with ${resp.status}: ${text.slice(0, 500)}`);
      throw new HttpError(502, `GitHub API returned ${resp.status}`);
    }
    return text ? JSON.parse(text) : {};
  }

  app.post("/action/createGithubIssue", async (req, res, next) => {
    try {
      if (!githubToken) throw new HttpError(503, "GITHUB_TOKEN is not set");
      const { repo = targetRepo, title = "Automated issue", body = "Created by MCP server." } = req.body || {};
      if (typeof repo !== "string" || !REPO_PATTERN.test(repo)) {
        throw new HttpError(400, "repo must look like owner/name");
      }
      if (!allowedRepos.has(repo.toLowerCase())) {
        throw new HttpError(403, "repo is not in TARGET_REPO or ALLOWED_REPOS");
      }
      if (typeof title !== "string" || title.length === 0 || title.length > MAX_TITLE_LENGTH) {
        throw new HttpError(400, `title must be a string of 1-${MAX_TITLE_LENGTH} characters`);
      }
      if (typeof body !== "string" || body.length > MAX_BODY_LENGTH) {
        throw new HttpError(400, `body must be a string of at most ${MAX_BODY_LENGTH} characters`);
      }
      const result = await githubRequest("POST", `/repos/${repo}/issues`, { title, body });
      res.json({ ok: true, issueNumber: result.number, url: result.html_url });
    } catch (err) {
      next(err);
    }
  });

  app.post("/action/triggerN8nWebhook", async (req, res, next) => {
    try {
      const { url, payload = {} } = req.body || {};
      if (typeof url !== "string" || url.length === 0) throw new HttpError(400, "url required");
      let target;
      try {
        target = new URL(url);
      } catch {
        throw new HttpError(400, "url is not a valid URL");
      }
      if (target.username || target.password) throw new HttpError(400, "url must not contain credentials");
      // Only forward to explicitly allowed webhook locations (prevents SSRF to
      // cloud metadata endpoints, internal admin APIs and so on).
      if (!allowedWebhookPrefixes.some((prefix) => target.href.startsWith(prefix))) {
        throw new HttpError(403, "url is not under an ALLOWED_WEBHOOK_PREFIXES entry");
      }
      if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
        throw new HttpError(400, "payload must be a JSON object");
      }
      const r = await fetch(target, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        redirect: "manual", // never follow redirects to hosts outside the allowlist
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await r.text();
      res.json({ ok: r.ok, status: r.status, body: text.slice(0, 500) });
    } catch (err) {
      next(err);
    }
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err instanceof HttpError) {
      return res.status(err.status).json({ ok: false, error: err.message });
    }
    if (err.type === "entity.parse.failed" || err.type === "entity.too.large") {
      return res.status(err.status || 400).json({ ok: false, error: "invalid JSON body" });
    }
    if (err.name === "TimeoutError" || err.name === "AbortError") {
      return res.status(504).json({ ok: false, error: "upstream request timed out" });
    }
    if (err instanceof TypeError && err.message === "fetch failed") {
      return res.status(502).json({ ok: false, error: "upstream request failed" });
    }
    console.error(err);
    return res.status(500).json({ ok: false, error: "internal error" });
  });

  return app;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT) || 8090;
  const host = process.env.HOST || "127.0.0.1";
  if (!process.env.MCP_API_KEY) {
    console.warn("MCP_API_KEY is not set: /action/* endpoints will refuse every request.");
  } else if (process.env.MCP_API_KEY.length < 32) {
    console.warn("MCP_API_KEY is shorter than 32 characters; use a long random value (e.g. openssl rand -hex 32).");
  }
  createApp().listen(port, host, () => console.log(`MCP server listening on ${host}:${port}`));
}
