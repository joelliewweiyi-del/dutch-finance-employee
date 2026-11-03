// The books folder: one or more company folders, plus finance.config.json at its root.
//
//   <books>/finance.config.json   how the agent runs (see DEFAULTS and docs/agent.md)
//   <books>/entities/<company>/   one company's books (see ../entity.js)
//   <books>/plugins/*.mjs         your own steps (see plugins.js)
//   <books>/runlog.md             one line per run
//   <books>/outbox/<date>.md      the messages for you
//   <books>/dashboard.html        one page for all companies
import fs from "node:fs"
import path from "node:path"

export const CONFIG_FILE = "finance.config.json"

export const DEFAULTS = {
  // Folder with one sub-folder per company, relative to the books folder.
  entities: "entities",
  // "claude-cli" asks the Claude Code CLI, headless, with every tool off. "none" switches the
  // model steps off; a plugin can also bring its own model (see plugins.js).
  models: { provider: "claude-cli", reader: "sonnet", vision: "haiku", rules: "sonnet" },
  steps: { fetch: true, intake: true, read: true, propose: true, dashboard: true },
  // One folder for documents of every company, relative to the books folder (see intake.js).
  intake: "intake",
  // A second judge on every document the model reads: "jev" (needs an OpenRouter key under
  // `secret`) or "none". It never approves; it marks rows "checked twice" or names its doubt.
  gate: { provider: "none", secret: "openrouter:api-key", model: "typesafe/jev-1.13" },
  // Secret names in the operating system's credential store. Environment variables win.
  sources: { qonto: { secret: "filing-machine:qonto", days_back: 40 } },
  // "file" writes outbox/<date>.md and is always on. "desktop" also shows a notification.
  notify: ["file"],
  // Commit the books folder after each run (it must be a git repository).
  commit: false,
  // Time of the daily run, used by `fm agent schedule`.
  schedule: "08:45",
  // Plugin files, relative to the books folder.
  plugins: [],
  // Messages of level "info" go out on this weekday only (0 = Sunday, 1 = Monday), so they are
  // not noise. Messages of level "act" go out every day.
  info_day: 1,
}

const isObject = (v) => v && typeof v === "object" && !Array.isArray(v)

function merge(base, over) {
  const out = { ...base }
  for (const [k, v] of Object.entries(over || {})) out[k] = isObject(v) && isObject(base[k]) ? merge(base[k], v) : v
  return out
}

/** The books folder with its settings merged over the defaults, and its company folders. */
export function loadBooks(dir) {
  const root = path.resolve(dir)
  const file = path.join(root, CONFIG_FILE)
  if (!fs.existsSync(file)) throw new Error(`not a books folder (no ${CONFIG_FILE}): ${root}. Create one with: fm agent init ${dir}`)
  const config = merge(DEFAULTS, JSON.parse(fs.readFileSync(file, "utf8")))
  if (!Array.isArray(config.notify)) throw new Error(`${CONFIG_FILE}: notify must be a list, e.g. ["file", "desktop"]`)
  const entitiesDir = path.resolve(root, config.entities)
  const entities = fs.existsSync(entitiesDir)
    ? fs.readdirSync(entitiesDir).sort().map((d) => path.join(entitiesDir, d)).filter((d) => fs.existsSync(path.join(d, "entity.json")))
    : []
  return {
    dir: root,
    config,
    entities,
    runlog: path.join(root, "runlog.md"),
    outbox: path.join(root, "outbox"),
    dashboard: path.join(root, "dashboard.html"),
  }
}

/** A new books folder: the settings file, an entities folder and a .gitignore. Never overwrites. */
export function initBooks(dir) {
  const root = path.resolve(dir)
  const file = path.join(root, CONFIG_FILE)
  if (fs.existsSync(file)) throw new Error(`${file} exists already`)
  fs.mkdirSync(path.join(root, DEFAULTS.entities), { recursive: true })
  fs.mkdirSync(path.join(root, DEFAULTS.intake), { recursive: true })
  const config = { entities: DEFAULTS.entities, models: DEFAULTS.models, notify: ["file"], commit: false, plugins: [] }
  fs.writeFileSync(file, JSON.stringify(config, null, 2) + "\n")
  const ignore = path.join(root, ".gitignore")
  // Database dumps hold login tokens and password hashes; they never go into git.
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, "*.sql\n*.tmp\n")
  return file
}
