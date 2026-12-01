import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { keyPair } from './helpers.mjs'

const BIN = fileURLToPath(new URL('../bin/gh-app-auth.mjs', import.meta.url))
const MOCK = fileURLToPath(new URL('./fixtures/mock-github.mjs', import.meta.url))

const dir = mkdtempSync(join(tmpdir(), 'gh-app-auth-cli-'))
const keyFile = join(dir, 'app.pem')
writeFileSync(keyFile, keyPair().privateKey)

const ROUTES = {
  'GET /repos/acme/app/installation': { status: 200, body: { id: 7 } },
  'POST /app/installations/7/access_tokens': {
    status: 201,
    body: { token: 'ghs_cli', expires_at: '2030-01-01T00:00:00Z', permissions: {}, repositories: [{ full_name: 'acme/app' }] },
  },
  'DELETE /installation/token': { status: 204 },
}

/** Runs the CLI against the mocked API with a clean environment. */
function run(args, { env = {}, routes = ROUTES, shell } = {}) {
  const log = join(dir, `log-${Math.random().toString(36).slice(2)}.jsonl`)
  writeFileSync(log, '')

  const childEnv = {
    PATH: process.env.PATH,
    HOME: dir,
    MOCK_ROUTES: JSON.stringify(routes),
    MOCK_LOG: log,
    GH_APP_ID: '123',
    ...env,
  }

  const result = shell
    ? spawnSync('bash', ['-c', shell], { env: { ...childEnv, NODE: process.execPath, BIN, MOCK }, encoding: 'utf8', cwd: dir })
    : spawnSync(process.execPath, ['--import', MOCK, BIN, ...args], { env: childEnv, encoding: 'utf8', cwd: dir })

  const requests = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
  return { ...result, requests }
}

test('token (the default command) prints only the token', () => {
  const { status, stdout, stderr, requests } = run(['--file', keyFile, '--repo', 'acme/app'])

  assert.equal(status, 0, stderr)
  assert.equal(stdout, 'ghs_cli')
  assert.deepEqual(requests[1], { route: 'POST /app/installations/7/access_tokens', body: { repositories: ['app'] } })
})

test('the repository comes from CI variables when --repo is not given', () => {
  const { status, stdout } = run(['token', '-f', keyFile], { env: { SEMAPHORE_GIT_REPO_SLUG: 'acme/app' } })
  assert.equal(status, 0)
  assert.equal(stdout, 'ghs_cli')
})

test('--json prints the details', () => {
  const { stdout } = run(['token', '-f', keyFile, '-r', 'acme/app', '--json'])
  assert.deepEqual(JSON.parse(stdout), {
    token: 'ghs_cli',
    expiresAt: '2030-01-01T00:00:00Z',
    installationId: 7,
    permissions: {},
    repositories: ['acme/app'],
  })
})

test('eval "$(gh-app-auth login …)" exports the token and wires git', () => {
  const { status, stdout, stderr } = run([], {
    shell: [
      'set -e',
      'eval "$("$NODE" --import "$MOCK" "$BIN" login --file app.pem --repo acme/app --git)"',
      'echo "GH_TOKEN=$GH_TOKEN GITHUB_TOKEN=$GITHUB_TOKEN"',
      'printf "protocol=https\\nhost=github.com\\n\\n" | git credential fill',
    ].join('\n'),
  })

  assert.equal(status, 0, stderr)
  assert.match(stdout, /^GH_TOKEN=ghs_cli GITHUB_TOKEN=ghs_cli$/m)
  assert.match(stdout, /^username=x-access-token$/m)
  assert.match(stdout, /^password=ghs_cli$/m)
  assert.match(stderr, /GH_TOKEN set for acme\/app, expires 2030-01-01T00:00:00Z/)
})

test('a failed login makes eval fail instead of continuing without a token', () => {
  const { status, stdout, stderr } = run([], {
    routes: {},
    shell: 'eval "$("$NODE" --import "$MOCK" "$BIN" login --file app.pem --repo acme/app)" && echo CONTINUED',
  })

  assert.notEqual(status, 0)
  assert.doesNotMatch(stdout, /CONTINUED/)
  assert.match(stderr, /HTTP 404: Not Found \(the app is not installed there/)
})

test('missing credentials are reported without a stack trace', () => {
  const noKey = run(['-r', 'acme/app'])
  assert.equal(noKey.status, 1)
  assert.equal(noKey.stderr, 'gh-app-auth: no private key: pass --file <path> or --key <pem>, or set GH_APP_PRIVATE_KEY_PATH or GH_APP_PRIVATE_KEY\n')

  const noId = run(['-f', keyFile, '-r', 'acme/app'], { env: { GH_APP_ID: '' } })
  assert.equal(noId.status, 1)
  assert.match(noId.stderr, /^gh-app-auth: no app id/)
})

test('bad usage is reported', () => {
  assert.match(run(['frobnicate']).stderr, /unknown command "frobnicate"/)
  assert.match(run(['--nope']).stderr, /gh-app-auth: Unknown option '--nope'/)
  assert.match(run(['-f', keyFile, '--repo', 'nope']).stderr, /--repo must look like owner\/name/)
  assert.match(run(['-f', keyFile, '-r', 'acme/app', '--permissions', 'contents']).stderr, /needs a level/)
})

test('revoke uses GH_TOKEN by default', () => {
  const { status, stderr, requests } = run(['revoke'], { env: { GH_TOKEN: 'ghs_old' } })
  assert.equal(status, 0, stderr)
  assert.deepEqual(requests, [{ route: 'DELETE /installation/token', body: null }])
})

test('installations lists one per line', () => {
  const { stdout } = run(['installations', '-f', keyFile], {
    routes: {
      'GET /app/installations?per_page=100&page=1': {
        status: 200,
        body: [{ id: 7, account: { login: 'acme', type: 'Organization' }, target_type: 'Organization', repository_selection: 'selected' }],
      },
    },
  })
  assert.equal(stdout, '7\tacme\tOrganization\tselected\n')
})

test('--help and --version', () => {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(run(['--version']).stdout, `${version}\n`)
  assert.match(run(['-h']).stdout, /^gh-app-auth .* GitHub App installation tokens/)
})
