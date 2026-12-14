// End-to-end check against a running MCP server. This creates a real GitHub
// issue, so it only runs when MCP_INTEGRATION=1 is set:
//   MCP_INTEGRATION=1 MCP_API_KEY=... TARGET_REPO=owner/repo npm run test:integration
import { describe, it } from "node:test";
import assert from "node:assert/strict";

const base = process.env.MCP_SERVER_URL || "http://localhost:8090";
const enabled = process.env.MCP_INTEGRATION === "1";

describe("MCP Server Actions (integration)", { skip: !enabled && "set MCP_INTEGRATION=1 to run" }, () => {
  it("should create a GitHub issue", async () => {
    const res = await fetch(`${base}/action/createGithubIssue`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${process.env.MCP_API_KEY}`,
      },
      body: JSON.stringify({ repo: process.env.TARGET_REPO, title: "Test Issue", body: "Test body" }),
    });
    const json = await res.json();
    assert.strictEqual(json.ok, true);
    assert.ok(json.issueNumber);
  });
});
