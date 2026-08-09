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

- Secrets (`ANTHROPIC_API_KEY`) are read from the environment / `.env` and are
  never logged.
- The MCP server runs as a child process over stdio; it does not open a network
  port of its own.
- Dependencies are checked with `npm audit`; run `npm audit fix` after updates.
