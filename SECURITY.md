# Security Policy

## Supported versions

Security fixes are applied to the latest version on the `main` branch.

## Reporting a vulnerability

Please report security issues privately through GitHub Security Advisories:

**https://github.com/michaljonny-design/pr-agent-guard/security/advisories/new**

Do not open a public issue for a vulnerability. Include:

- A description of the issue and its impact.
- Steps to reproduce or a proof of concept.
- The affected commit or version.
- Any suggested mitigation.

Please remove real API keys, tokens, and private repository content from reports. You should receive a response as soon as the report is reviewed, and credit will be given in the advisory unless you prefer otherwise.

## Security model

PR Agent Guard is designed to run on untrusted pull request content:

- The diff, test log, and file contents are treated as untrusted data in the system prompt.
- The only tool is a read-only `read_file` limited to two calls per run. It blocks path traversal, symlink escapes, `.git`, `node_modules`, environment and credential files, binary files, and files larger than 512 KB.
- Common credential patterns are redacted before data is sent to the LLM provider.
- The agent step does not run for pull requests from forks, which never receive repository secrets or write tokens.
- The workflow does not use `pull_request_target`, and credentials are not persisted during checkout.

## Operational notes

- Same-repository branches are assumed to be authored by trusted collaborators because the workflow executes the PR's copy of `scripts/pr-agent.mjs` in the same job that holds `LLM_API_KEY`. If that assumption does not hold for your repository, run tests and review in separate jobs and use the base branch's copy of the script.
- The PR diff, test output, and any lines read by `read_file` are sent to your configured LLM provider. Review that provider's data-use terms before using the agent on private code.
- Never commit API keys or other secrets to the repository. Use GitHub Actions secrets and rotate any key that may have been exposed.
