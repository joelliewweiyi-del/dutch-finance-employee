// Loaded before every test file (npm test): the file gets its own temporary folder, removed when
// it ends, so a test run leaves nothing behind. Commands the tests start inherit the folder.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "fm-test-"))
for (const k of ["TMPDIR", "TEMP", "TMP"]) process.env[k] = root
process.on("exit", () => {
  try {
    fs.rmSync(root, { recursive: true, force: true })
  } catch {}
})
