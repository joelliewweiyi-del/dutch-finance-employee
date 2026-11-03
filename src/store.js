// The ledger is plain JSON Lines files, one record per line, sorted for stable git diffs.
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"

export function stableId(prefix, ...parts) {
  const h = crypto.createHash("sha256").update(parts.map((p) => String(p ?? "")).join("␟")).digest("hex")
  return `${prefix}_${h.slice(0, 16)}`
}

export function readJsonl(file) {
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l, i) => {
      try {
        return JSON.parse(l)
      } catch (e) {
        throw new Error(`${file}:${i + 1}: ${e.message}`)
      }
    })
}

function byDateThenId(a, b) {
  return (a.date || "").localeCompare(b.date || "") || a.id.localeCompare(b.id)
}

export function writeJsonl(file, records) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const sorted = [...records].sort(byDateThenId)
  const text = sorted.map((r) => JSON.stringify(r)).join("\n") + (sorted.length ? "\n" : "")
  const tmp = file + ".tmp"
  fs.writeFileSync(tmp, text, "utf8")
  fs.renameSync(tmp, file)
}

/**
 * Insert records keyed on id. An existing id is left alone, except for the fields named in
 * `refresh`, so a repeated import cannot double book and cannot wipe a manual edit. Fields named
 * in `fill` are set only when the stored record has no value (a PDF has no balance; its CSV does).
 * Returns { added, unchanged }.
 */
export function upsert(file, incoming, { refresh = [], fill = [] } = {}) {
  const existing = readJsonl(file)
  const byId = new Map(existing.map((r) => [r.id, r]))
  let added = 0
  let unchanged = 0
  for (const r of incoming) {
    const old = byId.get(r.id)
    if (!old) {
      byId.set(r.id, r)
      added++
    } else {
      for (const k of refresh) if (r[k] !== undefined) old[k] = r[k]
      for (const k of fill) if ((old[k] === null || old[k] === undefined || old[k] === "") && r[k] != null && r[k] !== "") old[k] = r[k]
      unchanged++
    }
  }
  writeJsonl(file, [...byId.values()])
  return { added, unchanged }
}
