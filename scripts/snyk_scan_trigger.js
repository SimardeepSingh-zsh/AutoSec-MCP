#!/usr/bin/env node
/* eslint-disable no-console */
const { spawnSync } = require("child_process");
const http = require("http");
const https = require("https");

// Supports both "--name value" and "--name=value".
function getArg(name, def) {
  const prefix = `--${name}=`;
  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i];
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
    if (arg === `--${name}` && process.argv[i + 1]) return process.argv[i + 1];
  }
  return def;
}

const scanPath = getArg("path", ".");
const minSeverity = (getArg("minSeverity", "high") || "high").toLowerCase();
const webhook = process.env.N8N_SNYK_WEBHOOK_URL || getArg("webhook", "");
const snykToken = process.env.SNYK_TOKEN;

if (!webhook) {
  console.error("N8N webhook not set. Use env N8N_SNYK_WEBHOOK_URL or --webhook.");
  process.exit(1);
}
if (!snykToken) {
  console.error("SNYK_TOKEN not set.");
  process.exit(1);
}
// The path is passed as an argument (no shell on Linux/macOS); this check also
// keeps it safe on Windows, where npx has to be started through a shell.
if (!/^[\w./\\:-]+$/.test(scanPath) || scanPath.startsWith("-")) {
  console.error(`Refusing unusual scan path: ${scanPath}`);
  process.exit(1);
}

function postJSON(webhookUrl, payload) {
  const u = new URL(webhookUrl);
  const lib = u.protocol === "https:" ? https : http;
  const data = JSON.stringify(payload);
  const opts = {
    method: "POST",
    timeout: 30000,
    headers: {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(data),
    },
  };
  return new Promise((resolve, reject) => {
    const req = lib.request(u, opts, (res) => {
      let body = "";
      res.on("data", (d) => (body += d.toString()));
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("timeout", () => req.destroy(new Error("webhook request timed out")));
    req.on("error", reject);
    req.write(data);
    req.end();
  });
}

function severityRank(s) {
  return { low: 1, medium: 2, high: 3, critical: 4 }[s] || 0;
}

function normalizeIssue(i) {
  return {
    id: i.id || i.issueId || i.ruleId,
    title: i.title || i.message,
    package: i.package || i.packageName || i.pkgName,
    version: i.version || i.pkgVersion,
    severity: (i.severity || "unknown").toLowerCase(),
    path: i.from || i.path || [],
    cvssScore: i.cvssScore || i.cvss || null,
    identifiers: i.identifiers || { cve: i.cve ? [i.cve] : [] },
    remediation: i.fixedIn ? { fixedIn: i.fixedIn } : i.remediation || null,
    ecosystem: i.ecosystem || i.packageManager || "npm",
    file: i.file || i.location || null,
  };
}

function parseSnykJson(raw) {
  // Snyk CLI JSON may include `vulnerabilities` or `issues`; multi-project
  // scans return an array of results.
  const parsed = JSON.parse(raw);
  const results = Array.isArray(parsed) ? parsed : [parsed];
  return results.flatMap((obj) => (obj.vulnerabilities || obj.issues || []).map(normalizeIssue));
}

(async () => {
  try {
    console.log("[+] Running Snyk scan...");
    const npx = process.platform === "win32" ? "npx.cmd" : "npx";
    const scan = spawnSync(npx, ["snyk", "test", scanPath, "--json"], {
      env: { ...process.env, SNYK_TOKEN: snykToken },
      encoding: "utf8",
      maxBuffer: 50 * 1024 * 1024,
      shell: process.platform === "win32",
    });
    // snyk test exits 0 when clean and 1 when it found vulnerabilities; anything
    // else is a real failure.
    if (scan.error || (scan.status !== 0 && scan.status !== 1)) {
      throw new Error(`snyk exited with ${scan.status}: ${scan.error || (scan.stderr || "").slice(0, 500)}`);
    }

    const allIssues = parseSnykJson(scan.stdout);
    const filtered = allIssues.filter((i) => severityRank(i.severity) >= severityRank(minSeverity));

    const payload = {
      source: "snyk",
      timestamp: new Date().toISOString(),
      repo: process.env.REPO_NAME || null,
      commit: process.env.GIT_COMMIT || null,
      minSeverity,
      counts: {
        total: allIssues.length,
        filtered: filtered.length,
      },
      issues: filtered,
    };

    console.log(`[+] Posting ${filtered.length} issues to n8n webhook...`);
    const res = await postJSON(webhook, payload);
    console.log(`[+] n8n responded with ${res.status}: ${res.body.slice(0, 200)}...`);
  } catch (e) {
    console.error("Scan or post failed:", e.message);
    process.exit(2);
  }
})();
