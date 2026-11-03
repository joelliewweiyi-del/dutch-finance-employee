// An example plugin: adds one line to every run's summary. See src/agent/plugins.js for the hooks.
export default {
  name: "hello",
  afterRun(ctx, result) {
    result.summary.push(`hello from a plugin (${ctx.entities.length} company folder(s))`)
  },
}
