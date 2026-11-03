# Contributing

Thank you for helping. A change is welcome when it keeps the books correct and the core small.

## Before you start

- Read [docs/architecture.md](docs/architecture.md). Most new work is an extension: an importer,
  a module or a plugin. A change to the core needs a reason in the pull request.
- Open an issue first for anything larger than a fix, so we agree on the approach.

## The rules

1. **Money is whole cents.** Never a float for an amount. Parse with `parseAmount`, show with
   `formatEUR`.
2. **No dependencies.** Node 20 and its standard library only. An external tool (pdf-inspector,
   the Claude Code CLI) is called as a program and is optional.
3. **No real data, anywhere.** Tests, examples and issues use invented companies, names, IBANs and
   amounts. Never paste a real bank statement or invoice.
4. **Every change has a test, and the test says why.** A test that cannot fail when the business
   rule changes is not a test. Name it after the rule: "a bill is late only when the bank data
   reaches past its due date".
5. **The machine never approves its own work.** Code may propose; only a person approves rules
   and bookings. No change may move money, send to a third party, or file a return.
6. **Say what is not known.** When the data cannot answer, show "unknown"; never guess.
7. **Plain English in text for people.** Short sentences, everyday words, one term for one thing.

## Run the tests

```sh
npm test
```

All tests run offline in a few seconds. A test that needs a model or a network uses a stub.

## Tax rules

The BTW rules and their sources are in [docs/sources.md](docs/sources.md). A change to how an
amount enters the return cites the Belastingdienst page it rests on. This software is not tax
advice; say so in anything a user reads about the return.
