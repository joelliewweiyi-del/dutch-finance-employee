// Plugins: your own steps, without changing this code. A plugin is a JavaScript module in the
// books folder, listed in finance.config.json under "plugins". Its default export is an object
// with any of these, all optional:
//
//   name                         shown in errors
//   beforeRun(ctx)               before the import, e.g. fetch a payout report into an inbox
//   afterRun(ctx, result)        after the run, with { messages, errors, summary }; may add messages
//   notify(text, result)         an extra channel for the run's message (you own what it sends)
//   model                        { ask(prompt, { model, file }) -> text }, replaces the model
//   modules                      [ module, ... ]: your own finance functions (see ../modules/index.js)
//   gate                         { check(text, read, company) }, a second judge (see gate.js)
//
// ctx is { books, config, entities, today, readSecret }. A failing hook is an error in the run's
// report; it never stops the other steps.
import path from "node:path"
import { pathToFileURL } from "node:url"

/** The plugins that load, and an error line for each one that does not. */
export async function loadPlugins(books) {
  const plugins = []
  const errors = []
  for (const rel of books.config.plugins || []) {
    try {
      const mod = await import(pathToFileURL(path.resolve(books.dir, rel)).href)
      const p = mod.default
      if (!p || typeof p !== "object") throw new Error("export default an object")
      plugins.push({ name: p.name || rel, ...p })
    } catch (err) {
      errors.push(`plugin ${rel} did not load: ${err.message}`)
    }
  }
  return { plugins, errors }
}
