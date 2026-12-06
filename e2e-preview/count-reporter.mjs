/* global process */
// Counts passed checks per kind ("[signed-in]" / "[blocked]" title prefix) and
// writes them to GITHUB_OUTPUT and the job summary. Result is success only when
// every test passed and both kinds have at least one passing check.
import { appendFileSync } from "node:fs";

export default class CountReporter {
  rows = [];

  onTestEnd(test, result) {
    const kind = /^\[(signed-in|blocked)\]/.exec(test.title)?.[1] ?? "unclassified";
    this.rows.push({ kind, title: test.title, status: result.status });
  }

  onEnd(result) {
    const passed = (kind) => this.rows.filter((r) => r.kind === kind && r.status === "passed").length;
    const signedIn = passed("signed-in");
    const blocked = passed("blocked");
    const allPassed = result.status === "passed" && this.rows.length > 0 && this.rows.every((r) => r.status === "passed" && r.kind !== "unclassified");
    const ok = allPassed && signedIn > 0 && blocked > 0;
    const summary = [
      "## Preview signed-in UI",
      `Target: ${process.env.PREVIEW_URL || "(none)"}`,
      `Signed-in checks passed: ${signedIn}`,
      `Signed-out / blocked checks passed: ${blocked}`,
      "",
      ...this.rows.map((r) => `- ${r.status === "passed" ? "PASS" : r.status.toUpperCase()} ${r.title}`),
    ].join("\n");
    process.stdout.write(`${summary}\n`);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + "\n");
    if (process.env.GITHUB_OUTPUT)
      appendFileSync(process.env.GITHUB_OUTPUT, `signed_in=${signedIn}\nblocked=${blocked}\nresult=${ok ? "success" : "failure"}\n`);
  }
}
