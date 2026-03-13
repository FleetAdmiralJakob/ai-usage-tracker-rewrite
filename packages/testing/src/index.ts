import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AppPaths } from "@act/config";

export async function createTestPaths(prefix = "act-rewrite-"): Promise<{ root: string; paths: AppPaths }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  return {
    root,
    paths: {
      dataDir: root,
      databaseFile: path.join(root, "tracker.sqlite"),
      legacyStateFile: path.join(root, "tracker-state.json"),
      monitorFile: path.join(root, "monitor.json"),
    },
  };
}
