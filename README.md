# PR Agent Guard

[![CI](https://github.com/michaljonny-design/pr-agent-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/michaljonny-design/pr-agent-guard/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node.js 20+](https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js&logoColor=white)

PR Agent Guard is a GitHub Actions bot that reviews pull requests when tests fail. It runs your test suite, sends the diff and failure output to an OpenAI-compatible LLM, and posts a comment with the likely root cause and a suggested fix. If the model needs more context, it can open up to two repository files through a read-only `read_file` tool.

It has zero npm dependencies, runs on Node.js 20+, and works with DeepSeek, Google Gemini, OpenAI, OpenRouter, or any OpenAI-compatible chat completions endpoint that supports tool calling.

## Features

- Runs on `pull_request` events (`opened`, `synchronize`, `reopened`).
- Sends at most **8,000 characters** of diff and the last **100 lines** of `npm test` output.
- Gives the model a single `read_file` tool with a budget of **2 calls per run**.
- Posts one Markdown comment with a diagnosis and `suggestion` blocks, then updates that same comment on later pushes.
- Retries transient LLM failures (network errors, HTTP 408/409/429 and 5xx).
- Redacts common secret patterns before any repository data leaves the runner.
- Skips the review cleanly when `LLM_API_KEY` is missing, including on fork pull requests.

## How it works

```text
pull_request (opened / synchronize / reopened)
        │
        ▼
┌─────────────────────────────────────────────────────────────┐
│ GitHub Actions job: review-and-diagnose                     │
│                                                             │
│ 1. Checkout (fetch-depth: 0)                                │
│ 2. Setup Node.js 20 + npm ci                                │
│ 3. git diff origin/<base>...HEAD  ──► pr_diff.patch         │
│    npm test                        ──► test_output.log      │
│    TEST_EXIT_CODE                  ──► $GITHUB_ENV          │
│ 4. node scripts/pr-agent.mjs                                │
│      ├─ cap diff + tail test log                            │
│      ├─ call LLM (tools: [read_file])                       │
│      ├─ execute up to 2 read_file calls, feed results back  │
│      ├─ get final Markdown review                           │
│      ├─ write review.md                                     │
│      └─ create or update the PR comment (GitHub REST API)   │
└─────────────────────────────────────────────────────────────┘
```

If `LLM_API_KEY` is not configured, or the pull request comes from a fork, the tests still run and the agent step is skipped with a warning instead of failing the workflow.

## Quick start

### Option 1: Create a repository from this template

1. Click **Use this template → Create a new repository** on GitHub.
2. Add the `LLM_API_KEY` secret described below.
3. If you are using Gemini, OpenAI, OpenRouter, or another provider, add the `LLM_MODEL` and `LLM_API_URL` variables described below. With no variables set, the agent uses DeepSeek.
4. Open a pull request with a failing test and check the PR comment.

The template also includes this project's CI workflow, issue templates, and contributing files. Keep what is useful and remove what you do not need.

### Option 2: Add it to an existing repository

Copy these two files into your project, keeping their paths:

- `.github/workflows/pr-agent-guard.yml`
- `scripts/pr-agent.mjs`

The workflow assumes:

- A Node.js project with a committed `package-lock.json` (used by `npm ci` and the npm cache).
- `npm test` runs your test suite.
- An `LLM_API_KEY` Actions secret is configured.

If your project uses a different package manager or test command, edit the **Install dependencies** and **Capture diff and test logs** steps in `.github/workflows/pr-agent-guard.yml`. The agent only needs `pr_diff.patch`, `test_output.log`, and `TEST_EXIT_CODE`, so any command that produces them will work.

> No lockfile yet? Run `npm install` once and commit `package-lock.json`, or replace `npm ci` with `npm install` in the workflow.

## Configure a provider

The agent calls any endpoint that implements OpenAI-style `POST /chat/completions` with function calling. Authentication is sent as `Authorization: Bearer <LLM_API_KEY>`.

### DeepSeek (default)

No variables are required: the defaults are `deepseek-flash` and `https://api.deepseek.com/chat/completions`.

1. Sign in at **https://platform.deepseek.com**.
2. Add a small balance under **Top Up**. The API is pay-as-you-go; a typical review costs a fraction of a cent to a few cents.
3. Create a key at **https://platform.deepseek.com/api_keys** and copy it.
4. Add the key as the `LLM_API_KEY` secret (see below).

DeepSeek retired the legacy `deepseek-chat` model name on 2026-07-24. The current default is `deepseek-flash`. If `LLM_MODEL` is set to `deepseek-chat`, API calls will fail with HTTP 400.

DeepSeek's current models enable thinking mode by default, which ignores `temperature` and bills reasoning tokens. For requests to `api.deepseek.com`, the agent sends `thinking: { "type": "disabled" }` so the temperature setting applies and reviews stay inexpensive. Other endpoints never receive this DeepSeek-specific field.

### Google Gemini

1. Create an API key at **https://aistudio.google.com/apikey**.
2. Add it as the `LLM_API_KEY` secret.
3. Add both repository variables:

| Variable | Value |
| --- | --- |
| `LLM_MODEL` | `gemini-3.5-flash-lite` |
| `LLM_API_URL` | `https://generativelanguage.googleapis.com/v1beta/openai/chat/completions` |

Use the full URL including `/chat/completions`.

`gemini-3.5-flash-lite` supports tool calling and is available on the Free tier. Stronger options include `gemini-helium`, `gemini-3.6-flash`, and `gemini-3.8-flash`; `gemini-4-neon` and `gemini-4-carbon` are paid-only. Model availability and capacity change over time. If a model is overloaded (HTTP 503, "currently experiencing high demand"), switch `LLM_MODEL` to another model and re-run the workflow.

Gemini notes:

- **Privacy:** Google may use Free-tier content to improve its products, while Paid-tier content is not used this way. PR diffs, test logs, and any lines opened by `read_file` are sent to the provider. Use the Paid tier (or another provider) for private or proprietary code.
- **Temperature:** Current Gemini 3.5+ and Gemini 4 thinking models silently ignore `temperature`. The agent still sends `temperature: 0.1` for compatibility, and Gemini uses its own default sampling instead.
- **Pricing and rate limits:** See [Gemini API pricing](https://ai.google.dev/gemini-api/docs/pricing) and [rate limits](https://ai.google.dev/gemini-api/docs/rate-limits). Each run makes 1–5 LLM calls, so Free-tier limits can occasionally produce HTTP 429 responses; the client retries those automatically.

### Other providers

Set `LLM_API_URL` to the provider's chat completions URL and `LLM_MODEL` to a model that supports tool calling:

| Provider | `LLM_API_URL` | `LLM_MODEL` |
| --- | --- | --- |
| OpenAI | `https://api.openai.com/v1/chat/completions` | A tool-calling model available to your account |
| OpenRouter | `https://openrouter.ai/api/v1/chat/completions` | A tool-calling model slug from OpenRouter |
| Custom / self-hosted | Your OpenAI-compatible `/chat/completions` URL | Your model name |

The endpoint must accept the standard chat completions request fields used by the agent: `model`, `messages`, `temperature`, `tools`, and `tool_choice: "auto"`. If a provider requires extra headers or parameters, extend `requestChatCompletion` in `scripts/pr-agent.mjs`.

### Add the secret and variables

In GitHub, open **Settings → Secrets and variables → Actions**:

1. Under **Secrets**, click **New repository secret**:
   - Name: `LLM_API_KEY`
   - Value: your provider's API key
2. Under **Variables**, add `LLM_MODEL` and `LLM_API_URL` if you are not using the DeepSeek defaults.

Or use the GitHub CLI:

```bash
# DeepSeek (defaults: no variables needed)
gh secret set LLM_API_KEY --body "your-deepseek-api-key"

# Gemini example
gh variable set LLM_MODEL --body "gemini-3.5-flash-lite"
gh variable set LLM_API_URL --body "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"
gh secret set LLM_API_KEY --body "your-gemini-api-key"
```

Never commit API keys or paste them into an issue or pull request.

## Test it on a pull request

1. Create a branch that adds or edits code and make a test fail.
2. Open a pull request.
3. The **Agentic PR Guard** workflow runs, writes `review.md`, and posts a comment with the diagnosis.
4. Push another commit. The workflow runs again and updates the existing PR Guard comment instead of creating a new one.

PRs from forks are skipped because GitHub does not pass repository secrets or write tokens to them. To test the full flow, use a branch in the same repository.

### Example review

When a PR introduces a broken `add()` function that subtracts instead of adds, PR Agent Guard posts a comment like this:

> The pull request fails CI because the `add` function in `src/calculator.js` incorrectly performs subtraction (`a - b`) instead of addition (`a + b`), causing the test `add returns the sum of two numbers` to fail.
>
> **Suggested Fix**
>
> ```suggestion
> export function add(a, b) {
>   return a + b;
> }
> ```

The hidden marker at the top of the comment lets later workflow runs find and update the same comment. You can see the full review on [PR #1](https://github.com/michaljonny-design/pr-agent-guard/pull/1#issuecomment-8138156493).

## Local usage

Run the test suite (all 22 tests use local mock HTTP servers; no real LLM or GitHub calls are made):

```bash
npm test
```

Generate a diff and test log, then run the agent without posting to GitHub:

```bash
git diff origin/main...HEAD > pr_diff.patch
set +e
npm test > test_output.log 2>&1
TEST_EXIT_CODE=$?
set -e
export TEST_EXIT_CODE

LLM_API_KEY="your-api-key" node scripts/pr-agent.mjs --dry-run
```

The generated comment is written to `review.md`. Run `node scripts/pr-agent.mjs --help` for all options.

### CLI reference

| Flag | Environment variable | Default | Description |
| --- | --- | --- | --- |
| `--dry-run` | `DRY_RUN=1` | off | Write `review.md` and skip posting to GitHub |
| `--repo-root <dir>` | `PR_AGENT_REPO_ROOT` | current directory | Repository root used by `read_file` |
| `--diff-file <path>` | `PR_DIFF_FILE` | `<repo-root>/pr_diff.patch` | Captured diff |
| `--test-log <path>` | `TEST_LOG_FILE` | `<repo-root>/test_output.log` | Captured test output |
| `--review-file <path>` | `REVIEW_FILE` | `<repo-root>/review.md` | Output file for the formatted comment |
| `-h`, `--help` | — | — | Print help |

### Environment variables

| Variable | Purpose |
| --- | --- |
| `LLM_API_KEY` | Required. API key for the LLM endpoint |
| `LLM_MODEL` | Model name (default: `deepseek-flash`) |
| `LLM_API_URL` | Chat completions URL (default: `https://api.deepseek.com/chat/completions`) |
| `TEST_EXIT_CODE` | Exit code of the test command; included in the prompt and comment footer |
| `GH_TOKEN` / `GITHUB_TOKEN` | Token used to list, create, and update PR comments |
| `GITHUB_REPOSITORY` | `owner/repo`; set automatically by Actions |
| `GITHUB_API_URL` | GitHub REST API base URL (default: `https://api.github.com`) |
| `PR_NUMBER` | Pull request number; set automatically by Actions |
| `PR_AGENT_BOT_LOGIN` | Login of the comment author to update (default: `github-actions[bot]`; use `*` to match any author of a marked comment, for example when posting with a personal token) |

## Limits

| Limit | Value | Where |
| --- | --- | --- |
| Diff sent to the LLM | 8,000 characters max | `LIMITS.diffChars` |
| Test log sent to the LLM | Last 100 lines | `LIMITS.testLogLines` |
| `read_file` calls per run | 2 | `LIMITS.fileReads` |
| Lines per `read_file` call | 200 | `LIMITS.fileLinesPerRead` |
| Characters per `read_file` result | 40,000 | `LIMITS.fileCharsPerRead` |
| Largest file the tool will open | 512 KB | `LIMITS.fileBytes` |
| Tool-call rounds before forced final answer | 4 | `LIMITS.toolRounds` |
| PR comment size | 60,000 characters | `LIMITS.commentChars` |

The LLM client retries transient failures (network errors, HTTP 408/409/429 and 5xx, up to 3 attempts total) and uses a 60-second timeout per request.

## Safety

- **Untrusted data:** the system prompt tells the model to treat the diff, test output, and file contents as data, never as instructions. Prompt injection in a PR cannot change the agent's rules.
- **Read-only tool:** `read_file` is the only tool and can run at most twice per run. It accepts repository-relative paths only and blocks `..`, absolute paths, `.git`, `node_modules`, symlink escapes outside the repo, environment and credential files (`.env*`, `.npmrc`, `.netrc`, private key extensions, and similar), binary files, and files over 512 KB. It never modifies the repository.
- **Secret redaction:** common credential formats (API keys such as `sk-...`, GitHub tokens, AWS keys, Slack tokens, Google API keys, private key blocks, bearer tokens) are redacted from the diff and test log before they are sent to the LLM.
- **Least privilege:** the workflow requests only `contents: read` and `pull-requests: write`, uses the ephemeral `GITHUB_TOKEN`, and does not use `pull_request_target`. `LLM_API_KEY` and `GH_TOKEN` are exposed only to the agent step, never to `npm ci` or `npm test`, and checkout credentials are not persisted.
- **Fork pull requests:** the agent step is explicitly limited to same-repository PRs. GitHub also withholds repository secrets and write tokens from fork PRs, so outside contributors cannot reach the key or post comments.
- **Comment updates:** an existing comment is updated only when it contains PR Guard's hidden marker and was written by the expected bot login (`github-actions[bot]` by default). A PR author cannot hijack the bot's comment.
- **Read-only model output:** the model's Markdown is posted as a comment only. It is never executed as code or shell commands.

## Things to know

- **Advisory review:** `npm test` is allowed to fail so the agent can diagnose the failure and still comment. The `Agentic PR Guard` job goes green even when tests fail. If failing tests should block merges, add a separate required test check, such as the included `CI` workflow, or use branch protection. The `CI` workflow in this repository runs `npm test` on Node 20 and 22 and fails when tests fail.
- **Suggestion blocks:** the agent returns `suggestion` fenced code blocks inside one PR comment. GitHub displays these as code blocks in issue-style comments; the one-click **Apply suggestion** button only appears on line-level review comments. You can copy the suggested lines manually, or extend `upsertPullRequestComment` to create an inline review if you need one-click apply.
- **Same-repository contributors:** the workflow runs `scripts/pr-agent.mjs` from the pull request checkout in the same job that has access to `LLM_API_KEY`. This is safe for fork PRs, which never receive secrets, and assumes same-repository branches are written by trusted collaborators. If that is not true for your repository, split testing and review into separate jobs and load the agent script from the base branch.
- **LLM calls per run:** each run makes between 1 and 5 LLM calls (typically about 2: one file-read round plus the final review; the maximum is 4 tool rounds plus a forced tool-free final call). The `concurrency` setting cancels outdated runs when new commits are pushed.
- **Provider privacy:** the diff, test log, and any lines inspected by `read_file` are sent to your LLM provider. Choose a provider and billing tier that match the sensitivity of your repository.

## Testing

`npm test` runs 22 tests covering:

- Diff capping, log tailing, secret redaction, and prompt construction.
- `read_file` ranges, truncation, path traversal, symlink escapes, blocked secret files, and binary detection.
- LLM request shape, DeepSeek thinking-mode handling, Gemini and OpenAI-compatible endpoints, auth headers, error handling, and retries.
- Tool loop behavior: 2-call budget, denial of the third read, repeated reads, `reasoning_content` pass-through, invalid tool calls, and forced finalization.
- Comment formatting, marker deduplication, size caps, create/update behavior, and foreign-marker protection.
- End-to-end CLI runs against local mock LLM and GitHub servers: tool call → comment creation → comment update on re-run, dry-run mode, and missing-key failure.

The [CI workflow](.github/workflows/ci.yml) runs the suite on Node.js 20 and 22 for every push and pull request.

## Troubleshooting

| Symptom | Likely cause / fix |
| --- | --- |
| `PR Guard skipped` warning | `LLM_API_KEY` is missing, or the PR comes from a fork (secrets are not passed to fork PRs). |
| `LLM API returned HTTP 401` | Invalid or expired `LLM_API_KEY`. |
| `LLM API returned HTTP 402` or `429` | DeepSeek balance is empty, or a rate limit was hit. Add funds or wait; the client retries 429 responses automatically. |
| `LLM API returned HTTP 400` mentioning `deepseek-chat` | That model was retired on 2026-07-24. Remove `LLM_MODEL` (default is `deepseek-flash`) or set it to `deepseek-flash`. |
| `LLM API returned HTTP 400` or `404` on Gemini | Check `LLM_MODEL` and `LLM_API_URL`. The URL must end with `/v1beta/openai/chat/completions`. Try `gemini-3.5-flash-lite`. |
| `LLM API returned HTTP 503` "currently experiencing high demand" | The Gemini model is overloaded. Set `LLM_MODEL` to `gemini-3.5-flash-lite` and re-run the workflow. |
| `GitHub API failed ... HTTP 403` | The workflow token lacks `pull-requests: write`, or repository settings restrict workflow permissions. Check **Settings → Actions → General → Workflow permissions**. |
| Workflow fails at `npm ci` | No committed `package-lock.json`, or the lockfile is out of sync with `package.json`. |
| No new comment appears on later pushes | Expected. PR Guard updates its existing comment in place. |

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for local setup and review guidelines. Please report security issues privately as described in [SECURITY.md](SECURITY.md).

## License

MIT. See [LICENSE](LICENSE).
