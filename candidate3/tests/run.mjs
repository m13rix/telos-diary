import * as L from "./lib.mjs";

const FILES = ["t01_access", "t02_states", "t03_concurrent", "t04_restart", "t05_history", "t06_xss", "t07_nojs", "t08_limits", "t09_property", "t20_lineage", "t21_witness", "t22_migration", "t23_hardening", "t24_proxy", "t50_reports", "t51_holds", "t52_authority", "t53_failures", "t54_abuse", "t55_notescan", "t80_dev_access", "t81_dev_isolation", "t82_dev_reliability", "b01_browser", "b04_ui"];

const noBrowser = process.argv.includes("--no-browser");
const started = Date.now();
for (const f of FILES) {
  if (noBrowser && (f === "b01_browser" || f === "b04_ui")) continue;
  const before = L.counts();
  try {
    const mod = await import("./" + f + ".mjs");
    await mod.run();
  } catch (e) {
    L.check(false, f + ": threw " + (e?.stack ?? e));
  }
  const now = L.counts();
  const d = { pass: now.pass - before.pass, fail: now.fail - before.fail };
  console.log((d.fail ? "FAIL " : "ok   ") + f.padEnd(16) + d.pass + " assertions, " + d.fail + " failures");
}
const c = L.counts();
console.log("");
console.log(c.pass + " assertions, " + c.fail + " failures, " + ((Date.now() - started) / 1000).toFixed(1) + "s");
if (c.fail) {
  console.log("");
  for (const f of c.failures) console.log("  - " + f);
  process.exit(1);
}
