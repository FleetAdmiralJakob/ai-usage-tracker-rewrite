import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createOpenApiDocument } from "../packages/api-contract/src/index";
import { MONITOR_URL } from "../packages/config/src/index";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(scriptDir, "..");
const docsDir = path.join(rootDir, "docs");
const targetFile = path.join(docsDir, "openapi.json");

async function main() {
  const document = createOpenApiDocument({
    serverUrl: MONITOR_URL,
  });

  await fs.mkdir(docsDir, { recursive: true });
  await fs.writeFile(targetFile, `${JSON.stringify(document, null, 2)}\n`, "utf8");

  console.log(`Wrote ${path.relative(rootDir, targetFile)}`);
}

void main();
