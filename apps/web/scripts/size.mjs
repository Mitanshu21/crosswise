// Fails the build when a chunk grows past its gzip budget, so the app stays fast to load.
import { readdirSync, readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";

const budgets = [
  // What every visit loads: the chat, tasks and approvals.
  { match: /^index-.*\.js$/, kb: 90 },
  { match: /^index-.*\.css$/, kb: 10 },
  // Loaded only when the terminal view opens.
  { match: /^XTerm-.*\.js$/, kb: 90 },
  { match: /^XTerm-.*\.css$/, kb: 4 },
  // Loaded only when a project page opens.
  { match: /^ProjectPage-.*\.js$/, kb: 10 },
  // The task list and queue switch, shared by the two above.
  { match: /^ProjectTasks-.*\.js$/, kb: 9 },
  // Loaded only when the phone guide opens, with its QR code maker.
  { match: /^PhonePage-.*\.js$/, kb: 12 },
  // Loaded only when Settings opens; with Notifications and Storage in it, about 6.4 kB.
  { match: /^SettingsPage-.*\.js$/, kb: 7 },
  // Loaded only when the live view opens: the page, then the 3D office.
  { match: /^LiveView-.*\.js$/, kb: 8 },
  { match: /^OfficeScene-.*\.js$/, kb: 270 },
];

const dir = new URL("../dist/assets/", import.meta.url);
let failed = false;
for (const file of readdirSync(dir)) {
  if (file.endsWith(".map")) continue;
  const kb = gzipSync(readFileSync(new URL(file, dir))).length / 1024;
  const budget = budgets.find((b) => b.match.test(file));
  if (!budget) {
    console.error(`size: ${file} has no budget`);
    failed = true;
    continue;
  }
  const ok = kb <= budget.kb;
  failed ||= !ok;
  console.log(
    `size: ${ok ? "ok  " : "OVER"} ${file} ${kb.toFixed(1)} kB gzip (budget ${budget.kb} kB)`,
  );
}
if (failed) process.exit(1);
