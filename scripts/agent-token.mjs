// Generates an agent token on the HOLDER's machine. No dependencies, no network.
//
//   node agent-token.mjs <file-to-write-the-token-to>
//
// The token goes into that file only (never to the screen). What is printed is its SHA-256,
// which is what the operator registers; the hash cannot be turned back into the token.

import { createHash, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";

const file = process.argv[2];
if (!file) {
  console.error("usage: node agent-token.mjs <token-file>");
  process.exit(1);
}
const token = `eln_agent_${randomBytes(32).toString("base64url")}`;
// "wx": refuse to overwrite an existing token file.
writeFileSync(file, token, { flag: "wx", mode: 0o600 });
console.log(`Token saved to ${file}. Send only this hash to the operator:`);
console.log(createHash("sha256").update(token).digest("hex"));
