// The model, for the two steps that need judgment: reading a document and proposing a rule.
// Everything a model answers is checked by code and then by a person; it never approves.
import fs from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"

const MEDIA = { ".pdf": "application/pdf", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png" }

/**
 * A model is { ask(prompt, { model, file }) -> text }. `model` is a tier name from
 * finance.config.json; `file` is a scan or photo (PDF, JPEG, PNG) sent along with the prompt.
 * Returns null when the model steps are off.
 */
export function makeModel(models, plugins = []) {
  const fromPlugin = plugins.find((p) => p.model)
  if (fromPlugin) return fromPlugin.model
  if (models.provider === "none") return null
  if (models.provider === "claude-cli") return { ask: askClaude }
  throw new Error(`unknown model provider "${models.provider}": use "claude-cli", "none", or a plugin with a model`)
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
