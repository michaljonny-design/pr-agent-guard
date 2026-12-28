# Contributing

Thanks for considering a contribution. Bug reports, documentation fixes, and focused pull requests are all welcome.

## Development setup

Requirements:

- Node.js 20 or newer
- Git

The project has no npm dependencies, so there is nothing to install beyond the repository itself:

```bash
git clone https://github.com/michaljonny-design/pr-agent-guard.git
cd pr-agent-guard
npm test
```

All tests use local mock HTTP servers and do not call a real LLM or GitHub API.

## Project layout

- `scripts/pr-agent.mjs` — agent loop, `read_file` tool, LLM client, GitHub comment client, and CLI.
- `.github/workflows/pr-agent-guard.yml` — workflow for pull request reviews.
- `.github/workflows/ci.yml` — test workflow for this repository.
- `test/pr-agent.test.mjs` — unit and end-to-end tests.

## Pull request guidelines

- Keep changes focused. Separate unrelated refactors from fixes or features.
- Add or update tests for behavior changes. `npm test` must pass on Node.js 20 and 22.
- Keep the runtime dependency count at zero unless a dependency has been discussed in an issue first.
- Update `README.md` when you change configuration, environment variables, limits, or safety behavior.
- Do not commit API keys, tokens, private repository content, or raw test output that contains credentials.
- If you change a workflow file, run `actionlint` on it when available.

## Reporting bugs

Open an issue using the bug report template and include:

- What you expected to happen and what actually happened.
- The provider and model you are using (for example, Gemini `gemini-3.5-flash-lite`).
- The relevant Actions log or review output with secrets and private code removed.
- Your Node.js version.

## Security

Do not report vulnerabilities through public issues. See [SECURITY.md](SECURITY.md) for the private reporting process.
