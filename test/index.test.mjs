import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  GhAppAuthError,
  createAppJwt,
  detectRepo,
  getInstallationToken,
  listInstallations,
  loadPrivateKey,
  loginScript,
  normalizePem,
  parsePermissions,
  parseRepo,
  revokeToken,
} from '../src/index.mjs'
import { decodeJwt, keyPair, mockFetch } from './helpers.mjs'

const { privateKey, publicKey } = keyPair()
const TOKEN = { status: 201, body: { token: 'ghs_test', expires_at: '2030-01-01T00:00:00Z', permissions: { contents: 'write' } } }

test('createAppJwt signs RS256 with iss, a backdated iat and a 9-minute expiry', () => {
  const now = Date.UTC(2030, 0, 1)
  const { header, payload, valid } = decodeJwt(createAppJwt({ appId: 123, privateKey, now }), publicKey)

  assert.equal(valid, true)
  assert.deepEqual(header, { alg: 'RS256', typ: 'JWT' })
  assert.equal(payload.iss, '123')
  assert.equal(payload.iat, now / 1000 - 60)
  assert.equal(payload.exp - now / 1000, 540)
})

test('createAppJwt requires an app id', () => {
  assert.throws(() => createAppJwt({ privateKey }), GhAppAuthError)
})

test('normalizePem accepts plain, base64 and \\n-escaped keys', () => {
  assert.equal(normalizePem(privateKey), privateKey.trim())
  assert.equal(normalizePem(Buffer.from(privateKey).toString('base64')), privateKey.trim())
  assert.equal(normalizePem(privateKey.trim().replace(/\n/g, '\\n')), privateKey.trim())
})

test('loadPrivateKey reads --key, --file, then the environment', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh-app-auth-'))
  const file = join(dir, 'app.pem')
  writeFileSync(file, privateKey)

  assert.equal(loadPrivateKey({ key: privateKey, env: {} }).asymmetricKeyType, 'rsa')
  assert.equal(loadPrivateKey({ file, env: {} }).asymmetricKeyType, 'rsa')
  assert.equal(loadPrivateKey({ env: { GH_APP_PRIVATE_KEY_PATH: file } }).asymmetricKeyType, 'rsa')
  assert.equal(loadPrivateKey({ env: { GH_APP_PRIVATE_KEY: privateKey } }).asymmetricKeyType, 'rsa')

  assert.throws(() => loadPrivateKey({ env: {} }), /no private key/)
  assert.throws(() => loadPrivateKey({ file: join(dir, 'missing.pem'), env: {} }), /ENOENT/)
  assert.throws(() => loadPrivateKey({ key: 'not a key', env: {} }), /not a valid PEM/)
})

test('parseRepo understands slugs, https and ssh remotes', () => {
  assert.equal(parseRepo('acme/app'), 'acme/app')
  assert.equal(parseRepo('https://github.com/acme/app.git'), 'acme/app')
  assert.equal(parseRepo('git@github.com:acme/app.git\n'), 'acme/app')
  assert.equal(parseRepo('ssh://git@ghe.example.com/acme/my.app/'), 'acme/my.app')
  assert.equal(parseRepo('nope'), null)
})

test('detectRepo prefers CI variables', () => {
  assert.equal(detectRepo({ env: { GITHUB_REPOSITORY: 'a/b' } }), 'a/b')
  assert.equal(detectRepo({ env: { SEMAPHORE_GIT_REPO_SLUG: 'c/d' } }), 'c/d')
  assert.equal(detectRepo({ env: { CIRCLE_PROJECT_USERNAME: 'e', CIRCLE_PROJECT_REPONAME: 'f' } }), 'e/f')
  assert.equal(detectRepo({ env: { GH_APP_REPO: 'g/h', GITHUB_REPOSITORY: 'a/b' } }), 'g/h')
})

test('parsePermissions', () => {
  assert.deepEqual(parsePermissions('contents=write, pull_requests:read'), { contents: 'write', pull_requests: 'read' })
  assert.equal(parsePermissions(''), undefined)
  assert.throws(() => parsePermissions('contents'), /needs a level/)
})

test('getInstallationToken narrows the token to the repository by default', async () => {
  const { fetchImpl, calls } = mockFetch({
    'GET /repos/acme/app/installation': { status: 200, body: { id: 7 } },
    'POST /app/installations/7/access_tokens': {
      ...TOKEN,
      body: { ...TOKEN.body, repositories: [{ full_name: 'acme/app' }] },
    },
  })

  const result = await getInstallationToken({ appId: 1, privateKey, repo: 'acme/app', fetchImpl })

  assert.deepEqual(result, {
    token: 'ghs_test',
    expiresAt: '2030-01-01T00:00:00Z',
    installationId: 7,
    permissions: { contents: 'write' },
    repositories: ['acme/app'],
  })
  assert.deepEqual(calls[1].body, { repositories: ['app'] })
  assert.match(calls[0].headers.authorization, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/)
  assert.equal(decodeJwt(calls[0].headers.authorization.slice(7), publicKey).valid, true)
})

test('getInstallationToken: allRepos, explicit repositories and permissions', async () => {
  const routes = {
    'GET /repos/acme/app/installation': { status: 200, body: { id: 7 } },
    'POST /app/installations/7/access_tokens': TOKEN,
  }

  const all = mockFetch(routes)
  await getInstallationToken({ appId: 1, privateKey, repo: 'acme/app', allRepos: true, fetchImpl: all.fetchImpl })
  assert.deepEqual(all.calls[1].body, {})

  const some = mockFetch(routes)
  await getInstallationToken({
    appId: 1,
    privateKey,
    repo: 'acme/app',
    repositories: ['acme/one', 'two'],
    permissions: { contents: 'read' },
    fetchImpl: some.fetchImpl,
  })
  assert.deepEqual(some.calls[1].body, { repositories: ['one', 'two'], permissions: { contents: 'read' } })
})

test('getInstallationToken: --owner falls back from org to user installation', async () => {
  const { fetchImpl, calls } = mockFetch({
    'GET /users/someone/installation': { status: 200, body: { id: 9 } },
    'POST /app/installations/9/access_tokens': TOKEN,
  })

  const result = await getInstallationToken({ appId: 1, privateKey, owner: 'someone', fetchImpl })

  assert.equal(result.installationId, 9)
  assert.deepEqual(calls.map((call) => call.route), [
    'GET /orgs/someone/installation',
    'GET /users/someone/installation',
    'POST /app/installations/9/access_tokens',
  ])
  assert.deepEqual(calls[2].body, {})
})

test('getInstallationToken: --installation-id skips the lookup', async () => {
  const { fetchImpl, calls } = mockFetch({ 'POST /app/installations/5/access_tokens': TOKEN })
  await getInstallationToken({ appId: 1, privateKey, installationId: '5', fetchImpl })
  assert.deepEqual(calls.map((call) => call.route), ['POST /app/installations/5/access_tokens'])
})

test('errors explain the usual causes', async () => {
  const notInstalled = mockFetch({})
  await assert.rejects(
    getInstallationToken({ appId: 1, privateKey, repo: 'acme/app', fetchImpl: notInstalled.fetchImpl }),
    /HTTP 404: Not Found \(the app is not installed there/
  )

  // What api.github.com answers for an app id that does not exist.
  const unknownApp = mockFetch({ 'GET /repos/acme/app/installation': { status: 404, body: { message: 'Integration not found' } } })
  await assert.rejects(
    getInstallationToken({ appId: 999, privateKey, repo: 'acme/app', fetchImpl: unknownApp.fetchImpl }),
    /HTTP 404: Integration not found \(no GitHub App has this id/
  )

  const badKey = mockFetch({ 'GET /repos/acme/app/installation': { status: 401, body: { message: 'Bad credentials' } } })
  await assert.rejects(
    getInstallationToken({ appId: 1, privateKey, repo: 'acme/app', fetchImpl: badKey.fetchImpl }),
    /401: Bad credentials \(check the app id/
  )

  const offline = async () => {
    throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })
  }
  await assert.rejects(getInstallationToken({ appId: 1, privateKey, repo: 'acme/app', fetchImpl: offline }), /failed: ENOTFOUND/)

  await assert.rejects(getInstallationToken({ appId: 1, privateKey, fetchImpl: offline }), /no repository/)
})

test('a custom API URL is used for Enterprise Server', async () => {
  const { fetchImpl, calls } = mockFetch({ 'POST /api/v3/app/installations/5/access_tokens': TOKEN })
  await getInstallationToken({ appId: 1, privateKey, installationId: 5, apiUrl: 'https://ghe.example.com/api/v3/', fetchImpl })
  assert.equal(calls[0].url, 'https://ghe.example.com/api/v3/app/installations/5/access_tokens')
})

test('listInstallations pages through results', async () => {
  const page = (from, count) =>
    Array.from({ length: count }, (_, i) => ({ id: from + i, account: { login: `org${from + i}`, type: 'Organization' }, repository_selection: 'all' }))
  const { fetchImpl } = mockFetch({
    'GET /app/installations?per_page=100&page=1': { status: 200, body: page(1, 100) },
    'GET /app/installations?per_page=100&page=2': { status: 200, body: page(101, 2) },
  })

  const installations = await listInstallations({ appId: 1, privateKey, fetchImpl })

  assert.equal(installations.length, 102)
  assert.deepEqual(installations[101], { id: 102, account: 'org102', type: 'Organization', repositorySelection: 'all' })
})

test('revokeToken authenticates with the token itself', async () => {
  const { fetchImpl, calls } = mockFetch({ 'DELETE /installation/token': { status: 204 } })
  await revokeToken({ token: 'ghs_x', fetchImpl })
  assert.equal(calls[0].headers.authorization, 'token ghs_x')
  await assert.rejects(revokeToken({ fetchImpl }), /no token to revoke/)
})

test('loginScript quotes the token and appends git config without clobbering', () => {
  assert.equal(loginScript({ token: "a'b", env: {} }), `export GH_TOKEN='a'\\''b'\nexport GITHUB_TOKEN='a'\\''b'\n`)

  const script = loginScript({ token: 't', git: true, env: { GIT_CONFIG_COUNT: '2' } })
  assert.match(script, /GIT_CONFIG_KEY_2='credential\.https:\/\/github\.com\.helper' GIT_CONFIG_VALUE_2=''/)
  assert.match(script, /GIT_CONFIG_KEY_3=/)
  assert.match(script, /export GIT_CONFIG_COUNT=4\n$/)
})
