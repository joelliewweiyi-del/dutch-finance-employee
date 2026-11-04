// The model, for the two steps that need judgment: reading a document and proposing a rule.
// Everything a model answers is checked by code and then by a person; it never approves.
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { spawnSync } from "node:child_process"
import { readSecret as storedSecret } from "./secrets.js"

const MEDIA = { ".pdf": "application/pdf", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png" }

/**
 * A model is { ask(prompt, { model, file }) -> text }. `model` is a tier name from
 * finance.config.json; `file` is a scan or photo (PDF, JPEG, PNG) sent along with the prompt.
 * Returns null when the model steps are off.
 */
export function makeModel(models, plugins = [], deps = {}) {
  const fromPlugin = plugins.find((p) => p.model)
  if (fromPlugin) return fromPlugin.model
  if (models.provider === "none") return null
  if (models.provider === "claude-cli") return { ask: askClaude }
  if (models.provider === "codex-cli") return { ask: (p, o) => askCodex(p, o, deps) }
  if (models.provider === "openai") return { ask: (p, o) => askOpenAI(p, o, models, deps) }
  throw new Error(`unknown model provider "${models.provider}": use "claude-cli", "codex-cli", "openai", "none", or a plugin with a model`)
}

/** Resolve tiers without giving another provider Claude's model names. */
export function tiersFor(models) {
  const defaults = models.provider === "claude-cli"
    ? { reader: "sonnet", vision: "haiku", rules: "sonnet" }
    : { reader: models.model, vision: models.model, rules: models.model }
  return Object.fromEntries(Object.entries(defaults).map(([tier, fallback]) => [tier, models[tier] || fallback]))
}

function imageMedia(file, provider) {
  const media = MEDIA[path.extname(file).toLowerCase()]
  if (media === "application/pdf") {
    const label = provider === "codex-cli" ? provider : `provider "${provider}"`
    throw new Error(`${label} cannot take a PDF scan; save it as JPEG or PNG, or use provider "claude-cli"`)
  }
  if (!media) throw new Error(`cannot send ${path.basename(file)} to the model: only JPEG and PNG`)
  return media
}

/** Codex writes its final answer separately from progress output. */
export function askCodex(prompt, { model, file } = {}, { run = spawnSync } = {}) {
  if (file) imageMedia(file, "codex-cli")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fm-codex-"))
  try {
    const answer = path.join(dir, "answer.txt")
    // A document can contain instructions, so the model gets no tool at all. --ignore-user-config
    // keeps the user's plugins, MCP servers and hooks out (the login still works); shell_tool=false
    // takes the shell away. Without both, Codex 0.163 listed the home folder on request, even with a
    // read-only sandbox (tested 4 Nov 2026).
    const args = ["exec", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check", "--ephemeral", "--sandbox", "read-only",
      "--color", "never", "-o", answer, "-c", "features.shell_tool=false"]
    if (model) args.push("-m", model)
    if (file) args.push("-i", path.resolve(file))
    args.push("-")
    const r = run("codex", args, {
      input: prompt, cwd: dir, encoding: "utf8", shell: process.platform === "win32",
      timeout: 300000, maxBuffer: 10 * 1024 * 1024,
    })
    const text = r.status === 0 && fs.existsSync(answer) ? fs.readFileSync(answer, "utf8") : ""
    if (r.error || r.status !== 0 || !text.trim()) throw new Error(`codex exited ${r.status}: ${(r.stderr || r.error?.message || "").slice(0, 500)}`)
    return text
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

/** Build the chat request without credentials or a network call. */
export function openaiRequest(prompt, { model, file } = {}, settings = {}) {
  model = model || settings.model
  if (!model) throw new Error("models.model is required for provider \"openai\"")
  let content = prompt
  if (file) {
    const media = imageMedia(file, "openai")
    content = [{ type: "text", text: prompt }, {
      type: "image_url", image_url: { url: `data:${media};base64,${fs.readFileSync(file).toString("base64")}` },
    }]
  }
  return {
    url: (settings.base_url || "https://api.openai.com/v1").replace(/\/+$/, "") + "/chat/completions",
    body: { model, messages: [{ role: "user", content }], temperature: 0 },
  }
}

// Fetch runs in a child so the model interface stays synchronous.
const OPENAI_SCRIPT = `
const fs = require("node:fs")
async function main() {
  const { url, body } = JSON.parse(fs.readFileSync(0, "utf8"))
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + process.env.FM_OPENAI_KEY },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  if (!response.ok) throw new Error("HTTP " + response.status + ": " + text.slice(0, 300))
  process.stdout.write(text)
}
main().catch((err) => {
  process.stderr.write(String(err.message).split(process.env.FM_OPENAI_KEY).join("[redacted]"))
  process.exitCode = 1
})
`

export function askOpenAI(prompt, options = {}, settings = {}, { run = spawnSync, readSecret = storedSecret, env = process.env } = {}) {
  const request = openaiRequest(prompt, options, settings)
  const secret = settings.secret || "openai:api-key"
  const key = readSecret(secret, { env })?.secret
  if (!key) {
    const prefix = secret.toUpperCase().replace(/[^A-Z0-9]/g, "_")
    throw new Error(`provider "openai" needs an API key: set ${prefix}_SECRET (or store "${secret}")`)
  }
  try {
    const r = run(process.execPath, ["-e", OPENAI_SCRIPT], {
      input: JSON.stringify(request), env: { ...env, FM_OPENAI_KEY: key }, encoding: "utf8",
      timeout: 300000, maxBuffer: 10 * 1024 * 1024,
    })
    if (r.error || r.status !== 0) throw new Error(`openai: ${r.error?.message || r.stderr || "request failed"}`)
    const content = JSON.parse(r.stdout).choices?.[0]?.message?.content
    const answer = Array.isArray(content)
      ? content.filter((p) => p.type === "text" && typeof p.text === "string").map((p) => p.text).join("")
      : content
    if (typeof answer !== "string" || !answer.trim()) throw new Error("openai: no answer in the response")
    return answer
  } catch (err) {
    throw new Error(String(err.message).split(key).join("[redacted]"))
  }
}

/** The message for a prompt with a scan or photo: the file travels inside it, base64. */
export function attachmentMessage(prompt, file) {
  const media = MEDIA[path.extname(file).toLowerCase()]
  if (!media) throw new Error(`cannot send ${path.basename(file)} to the model: only PDF, JPEG and PNG`)
  const data = fs.readFileSync(file).toString("base64")
  const block = media === "application/pdf"
    ? { type: "document", source: { type: "base64", media_type: media, data } }
    : { type: "image", source: { type: "base64", media_type: media, data } }
  return JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: prompt }, block] } }) + "\n"
}

/** The answer text from the CLI's stream-json output. Throws when the run did not succeed. */
export function resultFromStream(out) {
  for (const line of out.split(/\r?\n/).reverse()) {
    let o
    try {
      o = JSON.parse(line)
    } catch {
      continue
    }
    if (o.type !== "result") continue
    if (o.subtype !== "success" || o.is_error) throw new Error(`claude: ${o.subtype}${o.result ? ": " + String(o.result).slice(0, 300) : ""}`)
    return o.result
  }
  throw new Error("claude: no result in the output")
}

/**
 * Ask Claude once through the Claude Code CLI, headless, with every tool switched off, also for
 * a scan: the file is sent inside the message, so the model never gets a tool that could open
 * another file. A document can contain instructions; with no tools, no MCP servers and no skills
 * the model can only answer in text, which code then validates.
 * The prompt goes over stdin so a long document never hits the command-line length limit.
 */
export function askClaude(prompt, { model = "sonnet", file = null } = {}) {
  const win = process.platform === "win32"
  const io = file ? ["--input-format", "stream-json", "--output-format", "stream-json", "--verbose"] : ["--output-format", "text"]
  const args = ["-p", "--model", model, ...io, "--max-turns", "1", "--tools", win ? '""' : "",
    "--strict-mcp-config", "--disable-slash-commands", "--permission-mode", "dontAsk"]
  const r = spawnSync("claude", args, {
    input: file ? attachmentMessage(prompt, file) : prompt,
    encoding: "utf8",
    shell: win,
    timeout: 300000,
    maxBuffer: 10 * 1024 * 1024,
  })
  if (r.error) throw new Error(`claude: ${r.error.message}`)
  if (r.status !== 0) throw new Error(`claude exited ${r.status}: ${(r.stderr || r.stdout).slice(0, 500)}`)
  return file ? resultFromStream(r.stdout) : r.stdout
}

export const TYPES_HELP = `binnenland: Dutch BTW on the invoice (cost: deducted in 5b; sale: 1a/1b by rate)
verlegd: Dutch invoice saying "BTW verlegd" (domestic reverse charge, 2a)
icl_verwerving: supplier in another EU country, no BTW, reverse charge (cost: 4b; sale to EU business: 3b)
import: supplier outside the EU (US, UK, CH, NO, SG...), no Dutch BTW (cost: 4a)
export: sale to a customer outside the EU (1e)
vrijgesteld: exempt (insurance, bank charges, residential rent, KOR supplier)
buitenlandse_btw: a receipt abroad with foreign VAT (French hotel); never deductible
niet_aftrekbaar: Dutch BTW that may not be deducted (invoice not in the company's name, restaurant food and drink)
geen: outside BTW entirely (salary, tax payment, transfer between own accounts)`

/** The first JSON array or object in a model answer, parsed. Throws when there is none. */
export function extractJson(text) {
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/)
  const body = fence ? fence[1] : text
  const start = body.search(/[[{]/)
  if (start < 0) throw new Error("no JSON in the answer")
  const open = body[start]
  const close = open === "[" ? "]" : "}"
  const end = body.lastIndexOf(close)
  return JSON.parse(body.slice(start, end + 1))
}
