# PR Agent Guard

An agentic PR review and CI guard for GitHub Actions. On every pull request it:

1. Captures the PR diff (capped at **8,000 characters**) and the last **100 lines** of `npm test` output.
2. Sends the evidence to an OpenAI-compatible LLM (DeepSeek by default; Google Gemini, OpenAI, OpenRouter, etc. also work).
3. Runs a single-tool agent loop that lets the model call `read_file` **at most 2 times in total**, so it can inspect up to 2 repository files (with safe path handling and line/size limits).
4. Posts a concise Markdown review with root-cause diagnosis and `suggestion` blocks as a PR comment, or updates its previous comment on later pushes.

It has **zero npm dependencies** and runs on Node.js 20+.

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

If the `LLM_API_KEY` secret is not configured (for example on a pull request from a fork), the workflow emits a warning and skips the agent instead of failing.

## Project layout

```text
.
├── .github/workflows/pr-agent.yml   # GitHub Actions workflow
├── scripts/pr-agent.mjs             # Agent, read_file tool, GitHub client, CLI
├── test/pr-agent.test.mjs           # Unit + end-to-end tests with local mock servers
├── package.json
├── package-lock.json
└── README.md
```

## Quick start

### 1. Push this project to GitHub

This folder is a standalone project, already initialized as a local git repository with an initial commit. Create an empty GitHub repo (without a README, license, or `.gitignore`) and push it, or copy the workflow and script into an existing Node project (see below).

```bash
cd ~/pr-agent-guard
git remote add origin https://github.com/<you>/<repo>.git
git push -u origin main
```

If this folder is copied somewhere without its `.git` directory, run `git init -b main && git add . && git commit -m "Add agentic PR guard workflow and script"` first.

### 2. Get a DeepSeek API key (if you do not have one)

1. Go to **https://platform.deepseek.com** and sign in (Google, email, or phone), creating an account if needed.
2. Open **Top Up** and add a small balance. The DeepSeek API is pay-as-you-go (no subscription); a typical PR review with `deepseek-flash` costs a fraction of a cent to a few cents. Top-up options include bank card, PayPal, Alipay, or WeChat Pay depending on your region.
3. Open **API keys** (**https://platform.deepseek.com/api_keys**) and click **Create new API key**. Name it something like `pr-agent-guard`.
4. Copy the key immediately (it starts with `sk-` and is only shown once) and keep it private. Never commit it or paste it into a PR, issue, or chat.

Without a key, the workflow still runs `npm test` and writes its step summary, but it logs a warning and skips the LLM review.

### 3. Add the `LLM_API_KEY` secret

In the repository: **Settings → Secrets and variables → Actions → New repository secret**

- Name: `LLM_API_KEY`
- Value: your DeepSeek API key (or an API key for any OpenAI-compatible chat completions endpoint)

Or with the GitHub CLI:

```bash
gh secret set LLM_API_KEY --body "your-api-key"
```

Optional repository **variables** (Settings → Secrets and variables → Actions → Variables):

| Variable | Default | Purpose |
| --- | --- | --- |
| `LLM_MODEL` | `deepseek-flash` | Model name sent to the chat completions endpoint |
| `LLM_API_URL` | `https://api.deepseek.com/chat/completions` | OpenAI-compatible chat completions URL |

> **Note:** DeepSeek discontinued the legacy `deepseek-chat` model name on 2026-07-24. The current default is `deepseek-flash` (DeepSeek-V4.1-Flash). If you set `LLM_MODEL` to a retired name, API calls will fail; leave it unset to use the default. Another provider works too: set `LLM_API_URL` and `LLM_MODEL` variables to its OpenAI-compatible chat completions URL and model, and put that provider's key in `LLM_API_KEY`.

### 4. Validate it on a broken PR

1. Create a branch that adds or edits code and make its test fail (or break a test).
2. Open a pull request.
3. The **Agentic PR Guard** workflow runs, writes `review.md`, and posts a comment with the diagnosis.
4. Push another commit: the workflow runs again and **updates the existing bot comment** instead of spamming a new one.

## Using Google Gemini instead of DeepSeek

Gemini exposes an OpenAI-compatible chat completions endpoint with function/tool calling, so no code changes are needed. Use repository **variables** to point the agent at Gemini and store your Gemini API key in the same `LLM_API_KEY` secret.

### 1. Get a Gemini API key

1. Go to **Google AI Studio → API keys**: **https://aistudio.google.com/apikey** and sign in with a Google account.
2. Accept the terms. New users get a default project and API key; otherwise click **Create API key**.
3. Copy the key. For better security, restrict it to the **Generative Language API** in AI Studio / Google Cloud if your project setup allows it.
4. Never commit the key or paste it into a PR, issue, or chat.

New accounts start on the **Free tier**, which includes `gemini-helium` at no charge within rate limits (RPM/TPM/RPD limits are shown on the AI Studio rate-limit page). The **Paid tier** is enabled by linking a billing account and prepaying (usually a $5 minimum) in AI Studio.

### 2. Configure the workflow

Set the secret:

- **Settings → Secrets and variables → Actions → New repository secret**
  - Name: `LLM_API_KEY`
  - Value: your Gemini API key

Set both repository **variables** (**Settings → Secrets and variables → Actions → Variables → New repository variable**):

| Variable | Value |
| --- | --- |
| `LLM_MODEL` | `gemini-helium` (current Gemini 4 Flash-class model; tool calling and Free tier supported) |
| `LLM_API_URL` | `https://generativelanguage.googleapis.com/v1beta/openai/chat/completions` |

Use the exact URL including `/chat/completions`; the `/v1beta/openai/` base URL alone is for SDKs that append the path themselves.

Or with the GitHub CLI:

```bash
gh variable set LLM_MODEL --body "gemini-helium"
gh variable set LLM_API_URL --body "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"
gh secret set LLM_API_KEY --body "your-gemini-api-key"
```

Other Gemini models work too if they support function calling: `gemini-4-neon` and `gemini-4-carbon` are stronger paid-only options (not available on the Free tier). If a model is unavailable on your tier, the workflow fails with an API error naming the model.

### 3. What changes on Gemini

- **Tool calling:** the single `read_file` tool and the 2-call budget stay enforced by this script; Gemini only decides which file/range to request. Path blocking, symlink escape checks, secret-file blocking, and redaction are unchanged.
- **Temperature:** Gemini 4 models (`gemini-helium`, `gemini-4-neon`, `gemini-4-carbon`, etc.) are thinking models and **silently ignore `temperature`** (HTTP 200, no warning), and thinking cannot be turned off. The script still sends `temperature: 0.1` for other providers; Gemini simply uses its own default sampling. The script does **not** send DeepSeek's `thinking` field to Gemini.
- **Privacy — free vs paid:** Google states that content sent on the **Free tier is used to improve Google products**, while **Paid tier content is not**. PR diffs, test logs, and any lines `read_file` inspects are sent to Gemini, so use the Paid tier (or another provider) for private/proprietary repositories; the Free tier is reasonable for public or test repos only.
- **Cost:** `gemini-helium` Paid tier is listed at $1.50 per 1M input tokens and $7.50 per 1M output tokens (thinking tokens count as output), so a PR review costs roughly a few cents or less; Free tier is $0 within limits.
- **Rate limits:** a PR run makes 1–5 Gemini calls. Free-tier RPM/RPD limits can produce HTTP 429 responses; the client retries transient 429s automatically, and `concurrency` cancels outdated runs when new commits are pushed.

## Using it in an existing repository

Copy these two files into your project:

- `.github/workflows/pr-agent.yml`
- `scripts/pr-agent.mjs`

The workflow matches the blueprint and assumes:

- The project is a Node project with a committed `package-lock.json` (needed by `npm ci` and the npm cache).
- `npm test` runs your test suite.
- The repository has an `LLM_API_KEY` Actions secret.

If your project uses a different package manager or test command, edit the **Install dependencies** and **Capture diff and test logs** steps in `.github/workflows/pr-agent.yml`. The agent only reads `pr_diff.patch`, `test_output.log`, and `TEST_EXIT_CODE`, so any command that produces those works.

> **Tip:** For a Node project without a lockfile, run `npm install` once and commit `package-lock.json`, or replace `npm ci` with `npm install`.

## Local usage

Run the test suite (all tests use local mock HTTP servers; no real LLM or GitHub calls):

```bash
npm test
```

Generate a local diff and test log, then run the agent without posting to GitHub:

```bash
git diff origin/main...HEAD > pr_diff.patch
npm test > test_output.log 2>&1 || true
export TEST_EXIT_CODE=$?

LLM_API_KEY="your-api-key" node scripts/pr-agent.mjs --dry-run
```

The review is written to `review.md`. Run `node scripts/pr-agent.mjs --help` for all flags.

### CLI reference

| Flag | Environment variable | Default | Description |
| --- | --- | --- | --- |
| `--dry-run` | `DRY_RUN=1` | off | Write `review.md`, skip posting to GitHub |
| `--repo-root <dir>` | `PR_AGENT_REPO_ROOT` | current directory | Repository root used by `read_file` |
| `--diff-file <path>` | `PR_DIFF_FILE` | `<repo-root>/pr_diff.patch` | Captured diff |
| `--test-log <path>` | `TEST_LOG_FILE` | `<repo-root>/test_output.log` | Captured test output |
| `--review-file <path>` | `REVIEW_FILE` | `<repo-root>/review.md` | Output file for the formatted comment |
| `-h`, `--help` | — | — | Print help |

Environment variables used when posting (normally set by GitHub Actions):

| Variable | Purpose |
| --- | --- |
| `LLM_API_KEY` | Required API key for the LLM endpoint |
| `LLM_MODEL` | Model name (default `deepseek-flash`) |
| `LLM_API_URL` | Chat completions URL (default `https://api.deepseek.com/chat/completions`) |
| `TEST_EXIT_CODE` | Exit code of the test command; shown to the model and in the comment footer |
| `GH_TOKEN` / `GITHUB_TOKEN` | Token used to list/create/update PR comments |
| `GITHUB_REPOSITORY` | `owner/repo`; set automatically by Actions |
| `GITHUB_API_URL` | REST base URL (default `https://api.github.com`) |
| `PR_NUMBER` | Pull request number; set automatically by Actions |
| `PR_AGENT_BOT_LOGIN` | Login of the comment author to update (default `github-actions[bot]`; use `*` to match any author of a marked comment, e.g. when posting with a personal token) |

## Agent behaviour and limits

| Limit | Value | Where |
| --- | --- | --- |
| Diff sent to the LLM | 8,000 characters max | `LIMITS.diffChars` |
| Test log sent to the LLM | Last 100 lines | `LIMITS.testLogLines` |
| `read_file` calls per run | 2 (at most 2 files) | `LIMITS.fileReads` |
| Lines per `read_file` call | 200 | `LIMITS.fileLinesPerRead` |
| Characters per `read_file` result | 40,000 | `LIMITS.fileCharsPerRead` |
| Largest file the tool will open | 512 KB | `LIMITS.fileBytes` |
| Tool-call rounds before forced final answer | 4 | `LIMITS.toolRounds` |
| PR comment size | 60,000 characters | `LIMITS.commentChars` |

The LLM client retries transient failures (network errors, HTTP 408/409/429 and 5xx, up to 3 attempts total) and uses a 60-second timeout per request.

**DeepSeek specifics:** current DeepSeek models (`deepseek-flash`, `deepseek-v4-pro`) enable thinking mode by default, which ignores `temperature` and bills extra reasoning tokens. Because this agent targets DeepSeek's own API (`api.deepseek.com`), it sends `thinking: { type: "disabled" }` so the blueprint's `temperature: 0.1` takes effect and tool calls stay cheap and predictable. If an endpoint returns `reasoning_content` anyway (for example a proxy or a custom endpoint), the agent echoes it back on assistant tool-call messages as DeepSeek requires. Other OpenAI-compatible endpoints never receive DeepSeek-only fields.

### Safety rails

- **Untrusted data:** the system prompt tells the model to treat the diff, test output, and file contents as data, never as instructions.
- **Read-only tool:** the only tool is `read_file`, and it can run at most twice per PR run. It accepts repository-relative paths only, blocks `..`, absolute paths, `.git`, `node_modules`, symlink escapes outside the repo, `.env*`/credential files (`.npmrc`, `.netrc`, private key extensions, etc.), binary files, and oversized files. It never modifies the repository.
- **Secret redaction:** obvious credential patterns (API keys such as `sk-...`, GitHub tokens, AWS keys, Slack tokens, Google keys, private key blocks, bearer tokens) are redacted from the diff and test log before they are sent to the LLM.
- **Least privilege:** the workflow requests only `contents: read` and `pull-requests: write`, uses the ephemeral `GITHUB_TOKEN`, and does not use `pull_request_target`. `LLM_API_KEY` and `GH_TOKEN` are exposed only to the agent step (never to `npm ci` or `npm test`), and checkout credentials are not persisted (`persist-credentials: false`).
- **Fork PRs:** GitHub does not expose repository secrets or write tokens to `pull_request` workflows from forks. The agent is skipped with a warning there; this is intentional and safe.
- **Comment updates:** an existing comment is updated only when it contains the hidden marker and was authored by the expected bot login (`github-actions[bot]` by default), so a PR author cannot hijack the bot's comment.
- **Read-only LLM output:** the model's Markdown is posted as a comment only; it is never executed as code or shell commands.

### Things to know

- **Advisory guard:** following the blueprint, `npm test` is run with failure capture (`|| true` semantics) so the agent can diagnose failures and still comment. The workflow job itself goes green even when tests fail. If you want failing tests to block merges, add a separate required test workflow (or branch protection check).
- **Suggestion blocks:** the blueprint posts one PR comment with ` ```suggestion ` blocks. GitHub renders these as code blocks in issue-style PR comments; the one-click **Apply suggestion** button only appears on line-level review comments. You can copy the suggested lines manually, or extend `upsertPullRequestComment` to create a review with inline comments if you need one-click apply.
- **Trusted same-repo contributors:** the workflow follows the blueprint's single-job design and runs the `scripts/pr-agent.mjs` from the PR checkout. Fork PRs never receive `LLM_API_KEY` or a write token, so outside contributors cannot reach the secret. Same-repo branches are assumed to be authored by trusted collaborators; if that assumption does not hold for your repository, split testing and review into separate jobs and load the agent script from the base branch.
- **Token cost:** each run makes between 1 and 5 LLM calls (a typical run is 2: one file-read round plus the final review; the upper bound is 4 tool rounds plus a forced tool-free final call). Concurrency cancels outdated runs on new pushes.

## Testing

`npm test` runs 22 tests covering:

- Diff capping, log tailing, secret redaction, and prompt construction.
- `read_file` ranges, truncation, path traversal, symlink escapes, blocked secret files, and binary detection.
- LLM request shape, DeepSeek thinking-mode handling, Gemini/OpenAI-compatible endpoint compatibility, auth header, error handling, and retry logic.
- Tool loop: 2-call budget, denial of the third read, repeated-read accounting, `reasoning_content` pass-through, invalid tool calls, and forced finalization.
- Comment formatting, marker deduplication, size caps, create/update behaviour, and foreign-marker protection.
- End-to-end CLI runs against local mock LLM and GitHub HTTP servers: tool call → comment creation → comment update on re-run, dry-run mode, and missing-key failure.

## Troubleshooting

| Symptom | Likely cause / fix |
| --- | --- |
| `::warning ... PR Guard skipped` annotation | `LLM_API_KEY` secret is missing, or the PR comes from a fork (secrets are not passed to fork PRs). |
| `LLM API returned HTTP 401` | Invalid or expired `LLM_API_KEY`. |
| `LLM API returned HTTP 402` / `429` | DeepSeek account balance is empty or rate limit was hit. Add funds under **Top Up**, or wait; the client retries 429s automatically. |
| `LLM API returned HTTP 400` mentioning `deepseek-chat` | Legacy model retired on 2026-07-24. Remove the `LLM_MODEL` variable (default is `deepseek-flash`) or set it to `deepseek-flash`. |
| `GitHub API failed ... HTTP 403` | Workflow token lacks `pull-requests: write`, or the PR is from a fork (read-only token). Check **Settings → Actions → General → Workflow permissions**. |
| Workflow fails at `npm ci` | No committed `package-lock.json`, or lockfile is out of sync with `package.json`. |
| No new comment appears on later pushes | That is expected: the existing PR Guard comment is updated in place. |

## License

MIT — use it, fork it, adapt it.
