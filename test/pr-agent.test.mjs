import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  COMMENT_MARKER,
  DEFAULT_LLM_MODEL,
  LIMITS,
  buildUserPrompt,
  formatComment,
  normalizeRepoPath,
  parseArgv,
  parseTestExitCode,
  readFileSnippet,
  redactSecrets,
  requestChatCompletion,
  runAgent,
  tailLines,
  truncateDiff,
  upsertPullRequestComment,
} from '../scripts/pr-agent.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('../scripts/pr-agent.mjs', import.meta.url));

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-agent-guard-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFixture(root, relativePath, content) {
  const fullPath = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content);
  return fullPath;
}

function jsonResponse(data, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function chatResponse(message) {
  return jsonResponse({ choices: [{ message }] });
}

function toolCall(id, name, args) {
  return {
    id,
    type: 'function',
    function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
  };
}

function runCli(args, { cwd, env }) {
  return new Promise((resolve) => {
    execFile(process.execPath, [SCRIPT_PATH, ...args], { cwd, env, timeout: 20_000 }, (error, stdout, stderr) => {
      resolve({
        code: error ? (typeof error.code === 'number' ? error.code : -1) : 0,
        stdout,
        stderr,
      });
    });
  });
}

function minimalEnv(overrides = {}) {
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    ...overrides,
  };
  return Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined));
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return `http://127.0.0.1:${port}`;
}

async function readRequestBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

/* -------------------------------------------------------------------------- */
/* Evidence helpers                                                            */
/* -------------------------------------------------------------------------- */

test('truncateDiff caps input at 8,000 characters and keeps short diffs intact', () => {
  assert.equal(truncateDiff('short diff'), 'short diff');

  const longDiff = 'a'.repeat(20_000);
  const capped = truncateDiff(longDiff);
  assert.ok(capped.length <= LIMITS.diffChars);
  assert.match(capped, /diff truncated/);
  assert.ok(capped.startsWith('aaaa'));

  assert.equal(truncateDiff('abcdefghij', 10), 'abcdefghij');
  assert.ok(truncateDiff('abcdefghij', 5).length <= 5);
});

test('tailLines returns the trailing 100 lines and handles CRLF and trailing newlines', () => {
  const log = Array.from({ length: 150 }, (_, index) => `line ${index + 1}`).join('\r\n') + '\r\n';
  const tail = tailLines(log);
  const lines = tail.split('\n');
  assert.equal(lines.length, 100);
  assert.equal(lines[0], 'line 51');
  assert.equal(lines[99], 'line 150');
  assert.equal(tailLines(''), '');
  assert.equal(tailLines('one line'), 'one line');
});

test('redactSecrets hides common credential formats', () => {
  const fakeDeepSeek = 'sk-' + 'a1b2c3d4'.repeat(4);
  const fakeGithub = 'ghp_' + 'A'.repeat(36);
  const fakeAws = 'AKIAIOSFODNN7EXAMPLE';
  const fakeBearer = 'Bearer abcdefghijklmnopqrstuvwxyz0123456789';
  const fakePrivateKey =
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtestkeymaterial\n-----END RSA PRIVATE KEY-----';
  const input = [
    `key=${fakeDeepSeek}`,
    `token=${fakeGithub}`,
    `aws=${fakeAws}`,
    `auth=${fakeBearer}`,
    fakePrivateKey,
    'keep=src/app.js',
  ].join('\n');

  const output = redactSecrets(input);
  assert.ok(!output.includes(fakeDeepSeek));
  assert.ok(!output.includes(fakeGithub));
  assert.ok(!output.includes(fakeAws));
  assert.ok(!output.includes('abcdefghijklmnopqrstuvwxyz0123456789'));
  assert.ok(!output.includes('MIIEowIBAAKCAQEAtestkeymaterial'));
  assert.match(output, /\[REDACTED_API_KEY\]/);
  assert.match(output, /\[REDACTED_GITHUB_TOKEN\]/);
  assert.match(output, /\[REDACTED_AWS_KEY\]/);
  assert.match(output, /\[REDACTED_PRIVATE_KEY\]/);
  assert.match(output, /keep=src\/app\.js/);
});

test('buildUserPrompt caps and redacts evidence and reports test status', () => {
  const diff = `+const key = "sk-${'z'.repeat(32)}";\n` + '+x'.repeat(6000);
  const log = Array.from({ length: 150 }, (_, index) => `log line ${index + 1}`).join('\n');
  const prompt = buildUserPrompt({ diff, testLog: log, testExitCode: 1 });

  assert.match(prompt, /Test command status: failed \(exit code 1\)/);
  assert.match(prompt, /diff truncated/);
  assert.ok(!prompt.includes('z'.repeat(32)));
  assert.match(prompt, /\[REDACTED_API_KEY\]/);
  assert.match(prompt, /log line 51/);
  assert.match(prompt, /log line 150/);
  assert.doesNotMatch(prompt, /log line 50\n/);
  assert.ok(prompt.includes('PR_DIFF>>>'));
  assert.ok(prompt.includes('TEST_OUTPUT>>>'));

  const passed = buildUserPrompt({ diff: '', testLog: '', testExitCode: 0 });
  assert.match(passed, /passed \(exit code 0\)/);
  assert.match(passed, /\(no diff captured\)/);
  assert.match(passed, /\(no test output captured\)/);

  const unknown = buildUserPrompt({});
  assert.match(unknown, /exit code unavailable/);
});

/* -------------------------------------------------------------------------- */
/* Read-only file tool                                                         */
/* -------------------------------------------------------------------------- */

test('readFileSnippet returns numbered snippets with safe range and size limits', (t) => {
  const repo = makeTempDir(t);
  const lines = Array.from({ length: 300 }, (_, index) => `const line${index + 1} = ${index + 1};`);
  writeFixture(repo, 'src/app.js', lines.join('\n') + '\n');

  const firstChunk = readFileSnippet(repo, 'src/app.js');
  assert.match(firstChunk, /^File: src\/app\.js \(lines 1-200 of 300\)/);
  assert.match(firstChunk, /   1 \| const line1 = 1;/);
  assert.match(firstChunk, / 200 \| const line200 = 200;/);
  assert.ok(!firstChunk.includes('const line201'));
  assert.match(firstChunk, /call read_file with start_line\/end_line/);

  const range = readFileSnippet(repo, './src/app.js', { startLine: 250, endLine: 260 });
  assert.match(range, /^File: src\/app\.js \(lines 250-260 of 300\)/);
  assert.match(range, / 250 \| const line250 = 250;/);
  assert.match(range, / 260 \| const line260 = 260;/);
  assert.ok(!range.includes('const line249'));
  assert.ok(!range.includes('const line261'));

  const endOnly = readFileSnippet(repo, 'src/app.js', { endLine: 300 });
  assert.match(endOnly, /^File: src\/app\.js \(lines 101-300 of 300\)/);

  const stringArgs = readFileSnippet(repo, 'src/app.js', { startLine: '2', endLine: '3' });
  assert.match(stringArgs, /^File: src\/app\.js \(lines 2-3 of 300\)/);

  assert.throws(() => readFileSnippet(repo, 'src/app.js', { startLine: 0 }), /positive integer/);
  assert.throws(() => readFileSnippet(repo, 'src/app.js', { startLine: 10, endLine: 5 }), /greater than or equal/);
  assert.throws(() => readFileSnippet(repo, 'src/app.js', { startLine: 301 }), /past the end/);

  const narrow = readFileSnippet(repo, 'src/app.js', { maxChars: 500 });
  assert.match(narrow, /\[truncated: showing lines 1-/);
  assert.ok(narrow.length < 900);

  writeFixture(repo, 'long-lines.js', 'x'.repeat(5000) + '\n');
  const hugeLine = readFileSnippet(repo, 'long-lines.js', { maxChars: 200 });
  assert.match(hugeLine, /line truncated/);

  writeFixture(repo, 'empty.js', '');
  assert.equal(readFileSnippet(repo, 'empty.js'), 'File: empty.js (empty)');
});

test('readFileSnippet blocks sensitive paths, traversal, symlink escapes, and binaries', (t) => {
  const repo = makeTempDir(t);
  const outside = makeTempDir(t);
  writeFixture(repo, 'src/ok.js', 'export const ok = true;\n');
  writeFixture(repo, 'node_modules/pkg/index.js', 'module.exports = 1;\n');
  writeFixture(outside, 'secret.txt', 'top secret\n');
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(repo, 'src', 'escape.txt'));
  fs.writeFileSync(path.join(repo, 'src', 'binary.dat'), Buffer.from([1, 0, 2, 3]));

  assert.equal(normalizeRepoPath('./src//ok.js'), 'src/ok.js');
  assert.throws(() => normalizeRepoPath('../outside.txt'), /traversal/);
  assert.throws(() => normalizeRepoPath('src/../../outside.txt'), /traversal/);
  assert.throws(() => normalizeRepoPath(path.join(outside, 'secret.txt')), /relative/);
  assert.throws(() => normalizeRepoPath('/etc/passwd'), /relative/);
  assert.throws(() => normalizeRepoPath(''), /must not be empty/);
  assert.throws(() => normalizeRepoPath(undefined), /must be a string/);
  assert.throws(() => normalizeRepoPath('.env'), /environment and credential/);
  assert.throws(() => normalizeRepoPath('config/.env.production'), /environment and credential/);
  assert.throws(() => normalizeRepoPath('.env-production'), /environment and credential/);
  assert.throws(() => normalizeRepoPath('deploy/prod.env'), /environment and credential/);
  assert.throws(() => normalizeRepoPath('.aws/credentials'), /not readable/);
  assert.throws(() => normalizeRepoPath('.git/config'), /not readable/);
  assert.throws(() => normalizeRepoPath('node_modules/pkg/index.js'), /not readable/);
  assert.throws(() => normalizeRepoPath('certs/server.key'), /secret or database/);
  assert.throws(() => normalizeRepoPath('db/app.sqlite'), /secret or database/);
  assert.throws(() => normalizeRepoPath('home/.npmrc'), /environment and credential/);

  assert.throws(() => readFileSnippet(repo, '../outside.txt'), /traversal/);
  assert.throws(() => readFileSnippet(repo, '.env'), /environment and credential/);
  assert.throws(() => readFileSnippet(repo, 'src/missing.js'), /file not found/);
  assert.throws(() => readFileSnippet(repo, 'src'), /not a regular file/);
  assert.throws(() => readFileSnippet(repo, 'src/escape.txt'), /escapes the repository root/);
  assert.throws(() => readFileSnippet(repo, 'src/binary.dat'), /binary files/);
});

/* -------------------------------------------------------------------------- */
/* LLM client                                                                  */
/* -------------------------------------------------------------------------- */

test('requestChatCompletion sends an OpenAI-compatible request and surfaces errors', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return chatResponse({ role: 'assistant', content: 'hello' });
  };

  const message = await requestChatCompletion({
    apiKey: 'secret-key',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 'read_file' } }],
    fetchImpl,
  });
  assert.equal(message.content, 'hello');
  assert.equal(calls[0].url, 'https://api.deepseek.com/chat/completions');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer secret-key');
  assert.equal(calls[0].body.model, DEFAULT_LLM_MODEL);
  assert.equal(calls[0].body.model, 'deepseek-flash');
  assert.equal(calls[0].body.temperature, 0.1);
  assert.deepEqual(calls[0].body.thinking, { type: 'disabled' });
  assert.equal(calls[0].body.tool_choice, 'auto');
  assert.equal(calls[0].body.tools.length, 1);

  const unauthorizedCalls = [];
  await assert.rejects(
    requestChatCompletion({
      apiKey: 'bad-key',
      messages: [{ role: 'user', content: 'hi' }],
      fetchImpl: async (url, init) => {
        unauthorizedCalls.push(url);
        return jsonResponse({ error: { message: 'invalid key' } }, { status: 401 });
      },
    }),
    /HTTP 401.*invalid key/,
  );
  assert.equal(unauthorizedCalls.length, 1);

  await assert.rejects(
    requestChatCompletion({
      apiKey: 'key',
      messages: [],
      fetchImpl: async () => jsonResponse({ choices: [] }),
    }),
    /missing choices\[0\]\.message/,
  );
});

test('requestChatCompletion supports Gemini OpenAI compatibility without DeepSeek-only fields', async () => {
  const bodies = [];
  const fetchImpl = async (url, init) => {
    bodies.push({ url, body: JSON.parse(init.body) });
    return chatResponse({ role: 'assistant', content: 'ok' });
  };

  await requestChatCompletion({
    apiKey: 'gemini-key',
    apiUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    model: 'gemini-helium',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 'read_file' } }],
    fetchImpl,
  });
  assert.equal(
    bodies[0].url,
    'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
  );
  assert.equal(bodies[0].body.model, 'gemini-helium');
  assert.equal(bodies[0].body.temperature, 0.1);
  assert.equal(bodies[0].body.tool_choice, 'auto');
  assert.equal(bodies[0].body.tools.length, 1);
  assert.equal('thinking' in bodies[0].body, false);

  await requestChatCompletion({
    apiKey: 'key',
    apiUrl: 'https://api.deepseek.com/chat/completions',
    messages: [{ role: 'user', content: 'hi' }],
    thinking: 'enabled',
    fetchImpl,
  });
  assert.deepEqual(bodies[1].body.thinking, { type: 'enabled' });
});

test('requestChatCompletion retries transient failures', async () => {
  let attempts = 0;
  const message = await requestChatCompletion({
    apiKey: 'key',
    messages: [{ role: 'user', content: 'hi' }],
    retryBaseMs: 0,
    sleep: async () => {},
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) return jsonResponse({ error: 'busy' }, { status: 503, headers: { 'Retry-After': '0' } });
      return chatResponse({ role: 'assistant', content: 'recovered' });
    },
  });
  assert.equal(attempts, 2);
  assert.equal(message.content, 'recovered');
});

/* -------------------------------------------------------------------------- */
/* Agent tool loop                                                             */
/* -------------------------------------------------------------------------- */

test('runAgent makes at most two read_file calls and sends tool results back to the LLM', async (t) => {
  const repo = makeTempDir(t);
  writeFixture(repo, 'src/a.js', 'export function a() {\n  return 1;\n}\n');
  writeFixture(repo, 'src/b.js', 'export function b() {\n  return 2;\n}\n');
  writeFixture(repo, 'src/c.js', 'export const c = "must not reach the model";\n');

  const requests = [];
  const responses = [
    chatResponse({
      role: 'assistant',
      content: '',
      tool_calls: [
        toolCall('call_a', 'read_file', { path: 'src/a.js' }),
        toolCall('call_b', 'read_file', { path: 'src/b.js' }),
      ],
    }),
    chatResponse({
      role: 'assistant',
      content: null,
      tool_calls: [toolCall('call_c', 'read_file', { path: 'src/c.js' })],
    }),
    chatResponse({
      role: 'assistant',
      content: '## Root cause\n\nSomething is wrong in `src/a.js`.\n\n```suggestion\nexport function a() {\n  return 3;\n}\n```',
    }),
  ];
  const logs = [];
  const result = await runAgent({
    repoRoot: repo,
    diff: '+export function a() { return 1; }\n',
    testLog: 'AssertionError: expected 3 to equal 1\n',
    testExitCode: 1,
    apiKey: 'test-key',
    model: 'deepseek-flash',
    fetchImpl: async (url, init) => {
      requests.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      const next = responses.shift();
      assert.ok(next, 'mock LLM ran out of responses');
      return next;
    },
    log: (message) => logs.push(message),
  });

  assert.equal(requests.length, 3);
  assert.equal(requests[0].headers.Authorization, 'Bearer test-key');
  assert.equal(requests[0].body.tools.length, 1);
  assert.equal(requests[0].body.tools[0].function.name, 'read_file');
  assert.match(requests[0].body.messages[1].content, /export function a\(\)/);
  assert.match(requests[0].body.messages[1].content, /AssertionError/);

  // Second request carries the assistant tool call and results for both files.
  const secondMessages = requests[1].body.messages;
  const assistantMessage = secondMessages.find((message) => message.role === 'assistant');
  assert.equal(assistantMessage.tool_calls.length, 2);
  const toolResults = secondMessages.filter((message) => message.role === 'tool');
  assert.equal(toolResults.length, 2);
  assert.equal(toolResults[0].tool_call_id, 'call_a');
  assert.match(toolResults[0].content, /File: src\/a\.js \(lines 1-3 of 3\)/);
  assert.match(toolResults[0].content, /2 \|   return 1;/);
  assert.match(toolResults[1].content, /File: src\/b\.js/);

  // Third file is denied by the budget and never read.
  const thirdRequestsTool = requests[2].body.messages.filter((message) => message.role === 'tool');
  assert.equal(thirdRequestsTool.length, 3);
  assert.equal(thirdRequestsTool[2].tool_call_id, 'call_c');
  assert.match(thirdRequestsTool[2].content, /file read limit reached \(2 read_file calls\)/);
  assert.ok(requests[2].body.messages.every((message) => !String(message.content).includes('must not reach the model')));
  assert.ok(!requests[1].body.messages.some((message) => String(message.content).includes('must not reach the model')));

  assert.equal(result.filesRead.length, 2);
  assert.deepEqual(result.filesRead, ['src/a.js', 'src/b.js']);
  assert.equal(result.toolRounds, 2);
  assert.match(result.review, /^## Root cause/);
  assert.match(result.review, /```suggestion/);
  assert.ok(logs.some((line) => line.includes('read_file denied')));
});

test('runAgent counts repeated reads of the same file against the two-call budget', async (t) => {
  const repo = makeTempDir(t);
  writeFixture(repo, 'src/a.js', 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n');

  const requests = [];
  const responses = [
    chatResponse({
      role: 'assistant',
      content: '',
      tool_calls: [toolCall('call_1', 'read_file', { path: 'src/a.js', start_line: 1, end_line: 1 })],
    }),
    chatResponse({
      role: 'assistant',
      content: '',
      tool_calls: [toolCall('call_2', 'read_file', { path: 'src/a.js', start_line: 2, end_line: 2 })],
    }),
    chatResponse({
      role: 'assistant',
      content: '',
      tool_calls: [toolCall('call_3', 'read_file', { path: 'src/a.js', start_line: 3, end_line: 3 })],
    }),
    chatResponse({ role: 'assistant', content: '## Review\n\nEnough context.' }),
  ];

  const result = await runAgent({
    repoRoot: repo,
    apiKey: 'test-key',
    fetchImpl: async (url, init) => {
      requests.push(JSON.parse(init.body));
      return responses.shift();
    },
  });

  assert.equal(requests.length, 4);
  // requests[2] carries the successful second read (call_2); requests[3] carries
  // the denied third read (call_3) followed by the final review.
  assert.equal(requests[2].messages.at(-1).tool_call_id, 'call_2');
  assert.match(requests[2].messages.at(-1).content, /lines 2-2 of 3/);
  const thirdCallResult = requests[3].messages.at(-1);
  assert.equal(thirdCallResult.tool_call_id, 'call_3');
  assert.match(thirdCallResult.content, /file read limit reached/);
  assert.deepEqual(result.filesRead, ['src/a.js']);
  assert.equal(result.toolRounds, 3);
});

test('runAgent echoes reasoning_content back when a DeepSeek response includes it', async (t) => {
  const repo = makeTempDir(t);
  writeFixture(repo, 'src/a.js', 'export const a = 1;\n');

  const requests = [];
  const responses = [
    chatResponse({
      role: 'assistant',
      content: '',
      reasoning_content: 'I need to inspect src/a.js before answering.',
      tool_calls: [toolCall('call_a', 'read_file', { path: 'src/a.js' })],
    }),
    chatResponse({ role: 'assistant', content: '## Review\n\nLooks good.' }),
  ];

  const result = await runAgent({
    repoRoot: repo,
    apiKey: 'test-key',
    thinking: 'enabled',
    fetchImpl: async (url, init) => {
      requests.push(JSON.parse(init.body));
      return responses.shift();
    },
  });

  assert.deepEqual(requests[0].thinking, { type: 'enabled' });
  const assistantMessage = requests[1].messages.find((message) => message.role === 'assistant');
  assert.equal(assistantMessage.reasoning_content, 'I need to inspect src/a.js before answering.');
  assert.equal(assistantMessage.tool_calls[0].id, 'call_a');
  assert.equal(result.review, '## Review\n\nLooks good.');
});

test('runAgent rejects invalid tool usage without reading outside the repo', async (t) => {
  const repo = makeTempDir(t);
  const outside = makeTempDir(t);
  writeFixture(repo, 'src/ok.js', 'export const ok = true;\n');
  writeFixture(outside, 'secret.txt', 'outside-content\n');

  const requests = [];
  const responses = [
    chatResponse({
      role: 'assistant',
      content: '',
      tool_calls: [
        toolCall('call_traversal', 'read_file', { path: '../secret.txt' }),
        toolCall('call_env', 'read_file', { path: '.env' }),
        toolCall('call_bad_json', 'read_file', '{not json'),
        toolCall('call_unknown', 'run_shell', { cmd: 'cat .env' }),
        toolCall('call_ok', 'read_file', { path: 'src/ok.js' }),
      ],
    }),
    chatResponse({ role: 'assistant', content: '## Review\n\nNo blocking issues.' }),
  ];

  const result = await runAgent({
    repoRoot: repo,
    diff: '',
    testLog: '',
    apiKey: 'test-key',
    fetchImpl: async (url, init) => {
      requests.push(JSON.parse(init.body));
      return responses.shift();
    },
  });

  assert.equal(requests.length, 2);
  const toolResults = requests[1].messages.filter((message) => message.role === 'tool');
  assert.equal(toolResults.length, 5);
  assert.match(toolResults[0].content, /traversal/);
  assert.match(toolResults[1].content, /environment and credential/);
  assert.match(toolResults[2].content, /valid JSON/);
  assert.match(toolResults[3].content, /unknown tool "run_shell"/);
  assert.match(toolResults[4].content, /File: src\/ok\.js/);
  assert.ok(toolResults.every((message) => !message.content.includes('outside-content')));
  assert.deepEqual(result.filesRead, ['src/ok.js']);
});

test('runAgent forces a final review without tools when the tool-round limit is reached', async (t) => {
  const repo = makeTempDir(t);
  writeFixture(repo, 'src/a.js', 'export const a = 1;\n');

  const requests = [];
  const responses = [
    chatResponse({
      role: 'assistant',
      content: '',
      tool_calls: [toolCall('call_a', 'read_file', { path: 'src/a.js' })],
    }),
    chatResponse({ role: 'assistant', content: '## Forced final review\n\nDone.' }),
  ];

  const result = await runAgent({
    repoRoot: repo,
    apiKey: 'test-key',
    maxToolRounds: 1,
    fetchImpl: async (url, init) => {
      requests.push(JSON.parse(init.body));
      return responses.shift();
    },
  });

  assert.equal(requests.length, 2);
  assert.ok(requests[0].tools);
  assert.equal(requests[1].tools, undefined);
  assert.equal(requests[1].messages.at(-1).role, 'user');
  assert.match(requests[1].messages.at(-1).content, /file-inspection phase is over/);
  assert.equal(result.toolRounds, 1);
  assert.match(result.review, /Forced final review/);
});

/* -------------------------------------------------------------------------- */
/* Comment formatting and GitHub posting                                       */
/* -------------------------------------------------------------------------- */

test('formatComment adds the hidden marker, status footer, and enforces the size cap', () => {
  const body = formatComment(`## Root cause\n\nBad line.\n\n${COMMENT_MARKER}`, { testExitCode: 2 });
  assert.ok(body.startsWith(`${COMMENT_MARKER}\n`));
  assert.equal(body.split(COMMENT_MARKER).length - 1, 1);
  assert.match(body, /Bad line\./);
  assert.match(body, /Test command failed \(exit code 2\)/);
  assert.match(body, /Verify suggestions before applying/);

  const passed = formatComment('Looks good.', { testExitCode: 0 });
  assert.match(passed, /Test command passed\./);

  const unknown = formatComment('Looks good.');
  assert.match(unknown, /Test exit code not available\./);

  const huge = formatComment('x'.repeat(80_000));
  assert.ok(huge.length <= LIMITS.commentChars);
  assert.match(huge, /review truncated by PR Guard/);
  assert.ok(huge.startsWith(COMMENT_MARKER));
});

test('upsertPullRequestComment creates a comment when none exists or only a foreign marker exists', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    calls.push({ url, method, headers: init.headers, payload: init.body ? JSON.parse(init.body) : null });
    if (method === 'GET') {
      return jsonResponse([
        {
          id: 12,
          body: `${COMMENT_MARKER}\nspoofed`,
          user: { login: 'mallory' },
        },
      ]);
    }
    return jsonResponse({ id: 101, html_url: 'https://github.com/acme/demo/pull/7#issuecomment-101' }, { status: 201 });
  };

  const body = `${COMMENT_MARKER}\n## Review`;
  const result = await upsertPullRequestComment({
    token: 'ghs_test_token',
    repository: 'acme/demo',
    prNumber: 7,
    body,
    fetchImpl,
  });

  assert.equal(result.action, 'created');
  assert.equal(result.id, 101);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].url, 'https://api.github.com/repos/acme/demo/issues/7/comments?per_page=100&page=1');
  assert.equal(calls[0].headers.Authorization, 'Bearer ghs_test_token');
  assert.equal(calls[0].headers.Accept, 'application/vnd.github+json');
  assert.equal(calls[1].method, 'POST');
  assert.equal(calls[1].url, 'https://api.github.com/repos/acme/demo/issues/7/comments');
  assert.deepEqual(calls[1].payload, { body });
});

test('upsertPullRequestComment updates the existing bot comment matching the marker', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    calls.push({ url, method, headers: init.headers, payload: init.body ? JSON.parse(init.body) : null });
    if (method === 'GET') {
      return jsonResponse([
        { id: 1, body: 'unrelated discussion', user: { login: 'octocat' } },
        { id: 55, body: `${COMMENT_MARKER}\nold review`, user: { login: 'github-actions[bot]' } },
      ]);
    }
    return jsonResponse({ id: 55, html_url: 'https://github.com/acme/demo/pull/7#issuecomment-55' });
  };

  const body = `${COMMENT_MARKER}\nnew review`;
  const result = await upsertPullRequestComment({
    token: 'token',
    repository: 'acme/demo',
    prNumber: 7,
    body,
    apiUrl: 'https://github.example.test/',
    fetchImpl,
  });

  assert.equal(result.action, 'updated');
  assert.equal(result.url, 'https://github.com/acme/demo/pull/7#issuecomment-55');
  assert.equal(calls[1].method, 'PATCH');
  assert.equal(calls[1].url, 'https://github.example.test/repos/acme/demo/issues/comments/55');
  assert.deepEqual(calls[1].payload, { body });
});

test('upsertPullRequestComment reports GitHub API failures and validates inputs', async () => {
  await assert.rejects(
    upsertPullRequestComment({
      token: 'token',
      repository: 'acme/demo',
      prNumber: 7,
      body: 'body',
      fetchImpl: async () =>
        jsonResponse({ message: 'Resource not accessible by integration' }, { status: 403 }),
    }),
    /failed to list PR comments \(HTTP 403\).*Resource not accessible/,
  );

  await assert.rejects(
    upsertPullRequestComment({ token: '', repository: 'acme/demo', prNumber: 7, body: 'body' }),
    /token/,
  );
  await assert.rejects(
    upsertPullRequestComment({ token: 'token', repository: 'not-a-repo', prNumber: 7, body: 'body' }),
    /owner\/repo/,
  );
  await assert.rejects(
    upsertPullRequestComment({ token: 'token', repository: 'acme/demo', prNumber: 0, body: 'body' }),
    /positive integer/,
  );
});

test('parseArgv and parseTestExitCode parse CLI inputs', () => {
  assert.deepEqual(parseArgv(['--dry-run', '--repo-root', '/tmp/x', '--diff-file=a.patch']), {
    dryRun: true,
    help: false,
    repoRoot: '/tmp/x',
    diffFile: 'a.patch',
  });
  assert.equal(parseArgv(['--help']).help, true);
  assert.throws(() => parseArgv(['--unknown']), /Unknown option/);
  assert.throws(() => parseArgv(['--repo-root']), /requires a value/);
  assert.equal(parseTestExitCode('1'), 1);
  assert.equal(parseTestExitCode('0'), 0);
  assert.equal(parseTestExitCode(''), null);
  assert.equal(parseTestExitCode(undefined), null);
  assert.equal(parseTestExitCode('nope'), null);
});

/* -------------------------------------------------------------------------- */
/* End-to-end CLI tests (local mock LLM + GitHub API)                          */
/* -------------------------------------------------------------------------- */

test('CLI end-to-end: runs the tool loop, posts a comment, then updates it on re-run', async (t) => {
  const repo = makeTempDir(t);
  writeFixture(repo, 'src/math.js', 'export function add(a, b) {\n  return a - b;\n}\n');
  writeFixture(repo, 'package.json', JSON.stringify({ name: 'fixture', scripts: { test: 'node --test' } }));
  writeFixture(
    repo,
    'pr_diff.patch',
    [
      'diff --git a/src/math.js b/src/math.js',
      '--- a/src/math.js',
      '+++ b/src/math.js',
      '@@ -1,3 +1,3 @@',
      ' export function add(a, b) {',
      '-  return a + b;',
      '+  return a - b;',
      ' }',
      '',
    ].join('\n'),
  );
  writeFixture(
    repo,
    'test_output.log',
    ['not ok 1 - add', '  AssertionError: expected 5 to equal 3', '  at test/math.test.js:4:3', ''].join('\n'),
  );

  const llmRequests = [];
  const commentPosts = [];
  const commentPatches = [];
  let existingComment = null;

  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const rawBody = await readRequestBody(request);
    const send = (status, payload) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(payload));
    };

    if (request.method === 'POST' && url.pathname === '/chat/completions') {
      const payload = JSON.parse(rawBody);
      llmRequests.push(payload);
      const hasToolResult = payload.messages.some((message) => message.role === 'tool');
      if (!hasToolResult) {
        send(200, {
          choices: [
            {
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [
                  toolCall('call_read_math', 'read_file', { path: 'src/math.js', start_line: 1, end_line: 3 }),
                ],
              },
            },
          ],
        });
      } else {
        send(200, {
          choices: [
            {
              message: {
                role: 'assistant',
                content:
                  '## Root cause\n\n`add()` subtracts instead of adding.\n\n## Suggested fix\n\n```suggestion\n  return a + b;\n```',
              },
            },
          ],
        });
      }
      return;
    }

    if (request.method === 'GET' && url.pathname === '/repos/acme/widgets/issues/42/comments') {
      send(200, existingComment ? [existingComment] : []);
      return;
    }

    if (request.method === 'POST' && url.pathname === '/repos/acme/widgets/issues/42/comments') {
      const payload = JSON.parse(rawBody);
      commentPosts.push(payload);
      existingComment = { id: 700, body: payload.body, user: { login: 'github-actions[bot]' } };
      send(201, { id: 700, html_url: 'https://github.com/acme/widgets/pull/42#issuecomment-700' });
      return;
    }

    if (request.method === 'PATCH' && url.pathname === '/repos/acme/widgets/issues/comments/700') {
      const payload = JSON.parse(rawBody);
      commentPatches.push(payload);
      existingComment.body = payload.body;
      send(200, { id: 700, html_url: 'https://github.com/acme/widgets/pull/42#issuecomment-700' });
      return;
    }

    send(404, { message: `unexpected ${request.method} ${url.pathname}` });
  });

  const baseUrl = await listen(server);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const env = minimalEnv({
    LLM_API_KEY: 'test-key',
    LLM_MODEL: '',
    LLM_API_URL: `${baseUrl}/chat/completions`,
    GITHUB_API_URL: baseUrl,
    GH_TOKEN: 'ghs_test_token',
    GITHUB_REPOSITORY: 'acme/widgets',
    PR_NUMBER: '42',
    TEST_EXIT_CODE: '1',
    DRY_RUN: '',
  });

  const firstRun = await runCli([], { cwd: repo, env });
  assert.equal(firstRun.code, 0, firstRun.stderr);

  assert.equal(commentPosts.length, 1);
  assert.equal(commentPatches.length, 0);
  const commentBody = commentPosts[0].body;
  assert.ok(commentBody.startsWith(`${COMMENT_MARKER}\n`));
  assert.match(commentBody, /`add\(\)` subtracts instead of adding\./);
  assert.match(commentBody, /```suggestion\n  return a \+ b;\n```/);
  assert.match(commentBody, /Test command failed \(exit code 1\)\./);
  assert.equal(fs.readFileSync(path.join(repo, 'review.md'), 'utf8'), `${commentBody}\n`);

  assert.equal(llmRequests.length, 2);
  assert.equal(llmRequests[0].model, 'deepseek-flash');
  assert.equal('thinking' in llmRequests[0], false);
  assert.equal(llmRequests[0].messages[0].role, 'system');
  assert.equal(llmRequests[0].tools.length, 1);
  assert.equal(llmRequests[0].tools[0].function.name, 'read_file');
  assert.match(llmRequests[0].messages[1].content, /expected 5 to equal 3/);
  assert.match(llmRequests[0].messages[1].content, /\+  return a - b;/);

  const toolMessage = llmRequests[1].messages.find((message) => message.role === 'tool');
  assert.ok(toolMessage, 'second LLM call should include the read_file result');
  assert.equal(toolMessage.tool_call_id, 'call_read_math');
  assert.match(toolMessage.content, /^File: src\/math\.js \(lines 1-3 of 3\)/);
  assert.match(toolMessage.content, /2 \|   return a - b;/);
  assert.equal(toolMessage.content.includes('a + b'), false);

  // Re-running on synchronize should update the existing bot comment.
  const secondRun = await runCli([], { cwd: repo, env });
  assert.equal(secondRun.code, 0, secondRun.stderr);
  assert.equal(llmRequests.length, 4);
  assert.equal(commentPosts.length, 1);
  assert.equal(commentPatches.length, 1);
  assert.equal(commentPatches[0].body, commentBody);
  assert.match(secondRun.stderr, /updated PR comment: https:\/\/github\.com\/acme\/widgets\/pull\/42#issuecomment-700/);
});

test('CLI dry run writes review.md without calling GitHub', async (t) => {
  const repo = makeTempDir(t);
  writeFixture(repo, 'pr_diff.patch', 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -0,0 +1 @@\n+hello\n');
  writeFixture(repo, 'test_output.log', '# tests 1\n# pass 1\n');

  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    await readRequestBody(request);
    if (request.method === 'POST' && url.pathname === '/chat/completions') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: '## Review\n\nNo issues found.' } }],
        }),
      );
      return;
    }
    response.writeHead(500, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ message: 'GitHub should not be called in dry-run mode' }));
  });

  const baseUrl = await listen(server);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const result = await runCli(['--dry-run'], {
    cwd: repo,
    env: minimalEnv({
      LLM_API_KEY: 'test-key',
      LLM_API_URL: `${baseUrl}/chat/completions`,
      TEST_EXIT_CODE: '0',
    }),
  });

  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /dry run enabled; skipping GitHub comment/);
  const review = fs.readFileSync(path.join(repo, 'review.md'), 'utf8');
  assert.match(review, /^<!-- pr-agent-guard:v1 -->\n## Review\n\nNo issues found\./);
  assert.match(review, /Test command passed\./);
});

test('CLI exits non-zero with a clear message when LLM_API_KEY is missing', async (t) => {
  const repo = makeTempDir(t);
  const result = await runCli(['--dry-run'], { cwd: repo, env: minimalEnv() });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /LLM_API_KEY is not set/);
});
