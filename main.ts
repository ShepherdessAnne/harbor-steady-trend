// Harbor Steady Trend — make.fun entrypoint for predicted-crypto-week-02.
//
// The sandbox runs this file offline with no secrets. Its whole job is to
// hand the grader the bind receipt that ties this repository to the
// predicted.gg agent @harbor-steady-trend: copy PREDICTED.json from the
// bot's directory to the output directory, byte for byte.

import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const botDir = process.env.MAKEFUN_BOT_DIR ?? "/bot";
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";

const receiptPath = join(botDir, "PREDICTED.json");
if (!existsSync(receiptPath)) {
  throw new Error(`PREDICTED.json not found in bot directory: ${botDir}`);
}

mkdirSync(outputDir, { recursive: true });
const destination = join(outputDir, "PREDICTED.json");
copyFileSync(receiptPath, destination);
console.log(`PREDICTED.json copied: ${receiptPath} -> ${destination}`);
