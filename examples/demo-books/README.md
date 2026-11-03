# Demo books

An invented company, Voorbeeld B.V., to try the agent without real data. Every name, IBAN and
amount here is made up.

```sh
cp -r examples/demo-books /tmp/demo-books      # the run moves inbox files, so use a copy
node bin/fm.js agent run /tmp/demo-books --today 2026-10-20
```

Then open `/tmp/demo-books/dashboard.html`, `outbox/2026-10-20.md` and `runlog.md`.
The model is off (`"provider": "none"`); set it to `"claude-cli"` to let Claude read documents.
