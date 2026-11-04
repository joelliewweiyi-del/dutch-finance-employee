// All model calls are stubs, except the child fetch tested against a loopback server.
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Worker } from "node:worker_threads"
import { once } from "node:events"
import { askClaude, askCodex, askOpenAI, makeModel, openaiRequest, tiersFor } from "../src/agent/model.js"
import { DEFAULTS, initBooks, loadBooks } from "../src/agent/config.js"

function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fm-models-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

const key = "invented-test-key"
const credentials = () => ({ secret: key })
const reply = (content) => ({ status: 0, stdout: JSON.stringify({ choices: [{ message: { content } }] }) })

test("Claude keeps its old tiers, including explicit settings from existing books", () => {
  const expected = { reader: "sonnet", vision: "haiku", rules: "sonnet" }
  assert.deepEqual(tiersFor({ provider: "claude-cli" }), expected)
  assert.deepEqual(tiersFor({ provider: "claude-cli", ...expected }), expected)
  assert.deepEqual(tiersFor({ provider: "claude-cli", reader: "opus", model: "ignored" }), { ...expected, reader: "opus" })
  assert.equal(makeModel({ provider: "claude-cli" }).ask, askClaude)
})

test("other providers use their shared model or leave Codex's default alone", () => {
  for (const provider of ["openai", "codex-cli"]) {
    assert.deepEqual(tiersFor({ provider, model: "m1", vision: "v1" }), { reader: "m1", vision: "v1", rules: "m1" })
  }
  assert.deepEqual(tiersFor({ provider: "codex-cli" }), { reader: undefined, vision: undefined, rules: undefined })
})

test("new books keep a valid Claude config and OpenAI never inherits Claude tiers", (t) => {
  const dir = folder(t)
  initBooks(dir)
  assert.deepEqual(DEFAULTS.models, { provider: "claude-cli" })
  const file = path.join(dir, "finance.config.json")
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).models, { provider: "claude-cli" })
  fs.writeFileSync(file, JSON.stringify({ models: { provider: "openai", model: "m1" } }))
  assert.deepEqual(tiersFor(loadBooks(dir).config.models), { reader: "m1", vision: "m1", rules: "m1" })
})

test("a plugin still wins over every built-in provider, and unknown providers list all choices", () => {
  const model = { ask: () => "plugin answer" }
  for (const provider of ["claude-cli", "codex-cli", "openai", "none", "bogus"]) {
    assert.equal(makeModel({ provider }, [{}, { model }]), model)
  }
  assert.equal(makeModel({ provider: "none" }), null)
  assert.throws(() => makeModel({ provider: "bogus" }), /"claude-cli", "codex-cli", "openai", "none"/)
})

test("Codex uses stdin, the user's default model, and a temporary empty read-only folder", () => {
  let cwd
  const model = makeModel({ provider: "codex-cli" }, [], { run(command, args, options) {
    assert.equal(command, "codex")
    assert.equal(args[0], "exec")
    // Without these two, Codex loads the user's plugins and MCP servers: tools a document could steer.
    for (const flag of ["--skip-git-repo-check", "--ephemeral", "--ignore-user-config", "--ignore-rules"]) assert.ok(args.includes(flag), flag)
    assert.equal(args[args.indexOf("--sandbox") + 1], "read-only")
    assert.equal(args[args.indexOf("--color") + 1], "never")
    assert.equal(args[args.indexOf("-c") + 1], "features.shell_tool=false")
    assert.equal(args.at(-1), "-")
    assert.ok(!args.includes("-m"))
    assert.ok(!args.includes("-i"))
    assert.equal(options.input, "Read this invented document")
    assert.equal(options.shell, process.platform === "win32")
    assert.equal(options.timeout, 300000)
    assert.equal(options.maxBuffer, 10 * 1024 * 1024)
    cwd = options.cwd
    assert.deepEqual(fs.readdirSync(cwd), [])
    const answer = args[args.indexOf("-o") + 1]
    assert.equal(path.dirname(answer), cwd)
    fs.writeFileSync(answer, "final answer\n")
    return { status: 0, stdout: "progress is not the answer" }
  } })
  assert.equal(model.ask("Read this invented document"), "final answer\n")
  assert.ok(!fs.existsSync(cwd))
})

test("Codex passes a model override and absolute image paths from outside its working folder", (t) => {
  for (const ext of [".png", ".jpg", ".jpeg"]) {
    const file = path.join(folder(t), "scan" + ext)
    fs.writeFileSync(file, "invented image bytes")
    assert.equal(askCodex("Read image", { model: "gpt-x", file: path.relative(process.cwd(), file) }, { run(command, args) {
      assert.equal(args[args.indexOf("-m") + 1], "gpt-x")
      assert.equal(args[args.indexOf("-i") + 1], file)
      fs.writeFileSync(args[args.indexOf("-o") + 1], "image answer")
      return { status: 0 }
    } }), "image answer")
  }
})

test("PDF scans are rejected before either provider runs a command", () => {
  const run = () => assert.fail("PDF must not start a process")
  assert.throws(() => askCodex("Read", { file: "scan.PDF" }, { run }), {
    message: "codex-cli cannot take a PDF scan; save it as JPEG or PNG, or use provider \"claude-cli\"",
  })
  assert.throws(() => askOpenAI("Read", { model: "m1", file: "scan.pdf" }, {}, { run }), {
    message: "provider \"openai\" cannot take a PDF scan; save it as JPEG or PNG, or use provider \"claude-cli\"",
  })
})

test("Codex failures and empty answers report stderr and always remove the working folder", () => {
  for (const result of [
    { status: 1, stderr: "offline" },
    { status: 0, stderr: "empty" },
    { status: null, error: new Error("spawn failed") },
  ]) {
    let cwd
    assert.throws(() => askCodex("Read", {}, { run(command, args, options) {
      cwd = options.cwd
      fs.writeFileSync(args[args.indexOf("-o") + 1], " \n")
      return result
    } }), new RegExp(`codex exited ${result.status}: ${result.stderr || result.error.message}`))
    assert.ok(!fs.existsSync(cwd))
  }
  assert.throws(() => askCodex("Read", {}, { run: () => ({ status: 1, stderr: "x".repeat(600) }) }), {
    message: "codex exited 1: " + "x".repeat(500),
  })
})

test("OpenAI text requests use chat completions, a tier override, and one URL separator", () => {
  const body = { model: "m1", messages: [{ role: "user", content: "Read this" }], temperature: 0 }
  assert.deepEqual(openaiRequest("Read this", {}, { model: "m1" }), { url: "https://api.openai.com/v1/chat/completions", body })
  for (const base_url of ["http://example.invalid/v1", "http://example.invalid/v1/"]) {
    assert.deepEqual(openaiRequest("Read this", { model: "m1" }, { model: "fallback", base_url }), {
      url: "http://example.invalid/v1/chat/completions", body,
    })
  }
  assert.throws(() => openaiRequest("Read", {}, {}), { message: "models.model is required for provider \"openai\"" })
  assert.throws(() => makeModel({ provider: "openai" }).ask("Read"), /models.model is required/)
})

test("OpenAI image requests embed JPEG and PNG bytes with the correct MIME type", (t) => {
  for (const [ext, mime] of [[".PNG", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"]]) {
    const file = path.join(folder(t), "scan" + ext)
    const bytes = Buffer.from([0, 1, 2, 253, 254, 255])
    fs.writeFileSync(file, bytes)
    assert.deepEqual(openaiRequest("Read image", { file, model: "v1" }).body.messages[0].content, [
      { type: "text", text: "Read image" },
      { type: "image_url", image_url: { url: `data:${mime};base64,${bytes.toString("base64")}` } },
    ])
  }
})

test("missing API keys name the environment variable derived from the selected secret", () => {
  for (const [secret, variable] of [[undefined, "OPENAI_API_KEY_SECRET"], ["sample:key-name", "SAMPLE_KEY_NAME_SECRET"]]) {
    assert.throws(() => askOpenAI("Read", {}, { model: "m1", secret }, {
      readSecret: () => null, run: () => assert.fail("no key must not start a process"),
    }), { message: `provider "openai" needs an API key: set ${variable} (or store "${secret || "openai:api-key"}")` })
  }
})

test("OpenAI sends the key only in the child's environment and parses string answers", () => {
  const env = { EXAMPLE_SETTING: "kept" }
  const model = makeModel({ provider: "openai", model: "m1", secret: "sample:key" }, [], {
    env,
    readSecret(name, options) {
      assert.equal(name, "sample:key")
      assert.equal(options.env, env)
      return credentials()
    },
    run(command, args, options) {
      assert.equal(command, process.execPath)
      assert.equal(args[0], "-e")
      assert.ok(!JSON.stringify(args).includes(key))
      assert.ok(!options.input.includes(key))
      assert.deepEqual(options.env, { ...env, FM_OPENAI_KEY: key })
      assert.equal(options.encoding, "utf8")
      assert.equal(options.timeout, 300000)
      assert.equal(options.maxBuffer, 10 * 1024 * 1024)
      assert.deepEqual(JSON.parse(options.input), openaiRequest("Read", {}, { model: "m1" }))
      return reply("invented answer")
    },
  })
  assert.equal(model.ask("Read"), "invented answer")
  assert.deepEqual(env, { EXAMPLE_SETTING: "kept" })
})

test("the real secret reader uses the injected environment for OpenAI", () => {
  assert.equal(askOpenAI("Read", {}, { model: "m1" }, {
    env: { OPENAI_API_KEY_SECRET: key },
    run(command, args, options) {
      assert.equal(options.env.FM_OPENAI_KEY, key)
      return reply("answer")
    },
  }), "answer")
})

test("OpenAI joins text parts and rejects missing or empty answers", () => {
  assert.equal(askOpenAI("Read", { model: "m1" }, {}, {
    readSecret: credentials,
    run: () => reply([{ type: "text", text: "first" }, { type: "image_url", image_url: {} }, { type: "text", text: " second" }]),
  }), "first second")
  for (const stdout of ["{}", ...[null, "", [], " ", 42].map((content) => reply(content).stdout)]) {
    assert.throws(() => askOpenAI("Read", { model: "m1" }, {}, {
      readSecret: credentials, run: () => ({ status: 0, stdout }),
    }), /no answer in the response/)
  }
})

test("HTTP, spawn, and malformed-response errors never reveal the API key", () => {
  for (const result of [
    { status: 1, stderr: `HTTP 401: rejected ${key}` },
    { status: null, error: new Error(`could not start ${key}`) },
    { status: 0, stdout: `bad JSON with ${key}` },
  ]) {
    assert.throws(() => askOpenAI("Read", { model: "m1" }, {}, {
      readSecret: credentials, run: () => result,
    }), (err) => {
      assert.ok(!err.message.includes(key))
      if (result.stderr) assert.match(err.message, /HTTP 401/)
      return true
    })
  }
})

test("the child fetch sends Authorization and JSON to a local HTTP server and returns its answer", async (t) => {
  // A worker serves HTTP while the main thread waits synchronously for the child.
  const server = new Worker(`
    const http = require("node:http")
    const { parentPort } = require("node:worker_threads")
    const server = http.createServer(async (req, res) => {
      let text = ""
      for await (const chunk of req) text += chunk
      const body = JSON.parse(text)
      parentPort.postMessage({ method: req.method, url: req.url, headers: req.headers, body })
      if (body.model === "error-model") {
        res.writeHead(429)
        res.end("try later " + req.headers.authorization.slice(7) + "x".repeat(400))
      } else {
        res.setHeader("Content-Type", "application/json")
        res.end(JSON.stringify({ choices: [{ message: { content: "local answer" } }] }))
      }
    })
    server.listen(0, "127.0.0.1", () => parentPort.postMessage(server.address().port))
  `, { eval: true })
  t.after(() => server.terminate())
  const [port] = await once(server, "message")
  const settings = { base_url: `http://127.0.0.1:${port}/v1/`, model: "local-model" }
  const received = once(server, "message")
  assert.equal(askOpenAI("Invented local prompt", {}, settings, { readSecret: credentials }), "local answer")
  const [request] = await received
  assert.equal(request.method, "POST")
  assert.equal(request.url, "/v1/chat/completions")
  assert.equal(request.headers.authorization, `Bearer ${key}`)
  assert.equal(request.headers["content-type"], "application/json")
  assert.deepEqual(request.body, openaiRequest("Invented local prompt", {}, settings).body)
  assert.throws(() => askOpenAI("Read", { model: "error-model" }, settings, { readSecret: credentials }), (err) => {
    assert.match(err.message, /HTTP 429: try later \[redacted\]/)
    assert.ok(!err.message.includes(key))
    assert.ok(err.message.length < 350)
    return true
  })
})
