# Security Policy

This repository is an **educational reference implementation**. It is not
intended to be deployed as-is to production. The hardening hooks it ships with
(bearer-token auth, rate limiting, CORS, input-size limits) are **opt-in via
environment variables** — see the "Production notes" section of the README.

## Reporting a vulnerability

If you find a security issue in this example, please open a private report
rather than a public issue:

- Use GitHub's **"Report a vulnerability"** flow (Security → Advisories), or
- Email the maintainer listed in the repository profile.

Please include reproduction steps and the affected version/commit. We aim to
acknowledge reports within a few business days.

## Scope notes

- Secrets (`ANTHROPIC_API_KEY`, `A2A_AUTH_TOKEN`) are read from the
  environment / `.env` and are never logged. Tool arguments, which can carry
  whatever a user typed, are logged at `debug` only.
- The MCP server runs as a child process over stdio; it does not open a network
  port of its own, and it receives only the environment variables it needs
  (an allow-list), not the agent's credentials. It shares the agent's working
  directory, so from a `.env` file there it takes only its own `MCP_KB_*`
  settings.
- The CLI client sends its bearer token only to the origin named by `--agent`,
  never to an Agent Card `url` pointing somewhere else.
- Authentication and rate limiting run before request bodies are parsed; body
  size, message size, part count and batch size are all capped.
- Dependencies are audited in CI on every push with
  `npm audit --audit-level=high` (moderate advisories are reported but do not
  fail the build). Run `npm audit` locally after updating dependencies.
