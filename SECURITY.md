# Security

dutch-finance-employee handles a company's books: bank lines, invoices and tax figures. Please report a
weakness privately, through "Report a vulnerability" on the repository's Security tab. Do not open
a public issue for it. Expect an answer within a week.

## What the code promises

| Promise | Where |
|---|---|
| The machine never approves a booking or a rule, never moves money, never files a return, and never sends anything to a third party | `src/agent/` |
| Text inside a document is data. With `claude-cli` the model runs with no tools, so a document cannot make it open a file or run a command | `src/agent/model.js` |
| The review screen listens on 127.0.0.1 only. It needs a random token, checks the Host header, refuses writes without a token header, and serves only files inside the company's `documents/` | `src/agent/review.js` |
| Secrets come from environment variables or the operating system's credential store, never from the books folder | `src/agent/secrets.js` |
| Network calls go only to the services you configure: Qonto, OpenRouter, the model provider | `src/agent/fetch.js`, `src/agent/gate.js` |

A break of any of these is a security bug.

## What stays with you

- The books folder holds personal and financial data. Keep it private, and out of any public
  repository.
- A plugin is code you run with your own rights. Only load plugins you have read.
