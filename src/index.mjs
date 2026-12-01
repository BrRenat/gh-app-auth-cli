/**
 * GitHub App authentication without dependencies: Node's crypto signs the app
 * JWT, fetch exchanges it for an installation access token.
 *
 * Every function takes plain options, so the CLI (`bin/gh-app-auth.mjs`) and
 * scripts that import this module share one implementation.
 */

import { execFileSync } from 'node:child_process'
import { createPrivateKey, createSign } from 'node:crypto'
import { readFileSync } from 'node:fs'

export const DEFAULT_API_URL = 'https://api.github.com'

/** An error worth showing to a person as is, without a stack trace. */
export class GhAppAuthError extends Error {
  constructor(message) {
    super(message)
    this.name = 'GhAppAuthError'
  }
}

/**
 * Accepts the PEM GitHub hands out, the same PEM base64-encoded (for secret
 * stores that only take one-line values) or with literal `\n` sequences.
 */
export function normalizePem(value) {
  let text = String(value ?? '').trim()

  if (!text.includes('-----BEGIN')) {
    const decoded = Buffer.from(text, 'base64').toString('utf8').trim()
    if (decoded.includes('-----BEGIN')) text = decoded
  }

  return text.replace(/\\n/g, '\n')
}

/**
 * The app's private key from `key` (text), `file` (path), or the
 * GH_APP_PRIVATE_KEY / GH_APP_PRIVATE_KEY_PATH environment variables.
 *
 * @returns {import('node:crypto').KeyObject}
 */
export function loadPrivateKey({ key, file, env = process.env } = {}) {
  const read = (path) => {
    try {
      return readFileSync(path, 'utf8')
    } catch (error) {
      throw new GhAppAuthError(`cannot read the private key file ${path}: ${error.code || error.message}`)
    }
  }

  // Explicit options first, then the environment; text before a path at each level.
  let pem = key
  if (!pem && file) pem = read(file)
  if (!pem && env.GH_APP_PRIVATE_KEY) pem = env.GH_APP_PRIVATE_KEY
  if (!pem && env.GH_APP_PRIVATE_KEY_PATH) pem = read(env.GH_APP_PRIVATE_KEY_PATH)

  if (!pem) {
    throw new GhAppAuthError('no private key: pass --file <path> or --key <pem>, or set GH_APP_PRIVATE_KEY_PATH or GH_APP_PRIVATE_KEY')
  }

  try {
    return createPrivateKey(normalizePem(pem))
  } catch (error) {
    throw new GhAppAuthError(`the private key is not a valid PEM key: ${error.message}`)
  }
}

/**
 * A JWT that authenticates as the app itself. `appId` may be the App ID or
 * the Client ID. Issued 60 s in the past to absorb clock drift; GitHub
 * rejects an expiry more than 10 minutes ahead, so it lives 9 minutes.
 */
export function createAppJwt({ appId, privateKey, now = Date.now() }) {
  if (!appId) throw new GhAppAuthError('no app id: pass --app-id or set GH_APP_ID')

  const key = typeof privateKey === 'string' ? loadPrivateKey({ key: privateKey }) : privateKey
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const iat = Math.floor(now / 1000) - 60
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat, exp: iat + 600, iss: String(appId) })}`

  return `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(key, 'base64url')}`
}

function hint(status, path, message = '') {
  // GitHub answers an app id it does not know with 404 on every endpoint.
  if (/integration not found/i.test(message)) return ' (no GitHub App has this id: check --app-id / GH_APP_ID)'
  if (status === 401) return ' (check the app id, that the key belongs to this app, and the machine clock)'
  if (status === 404 && path.endsWith('/installation')) return ' (the app is not installed there, or the name is wrong)'
  if (status === 422 && path.endsWith('/access_tokens')) return ' (a repository or permission the installation does not grant)'
  return ''
}

async function request({ apiUrl = DEFAULT_API_URL, path, method = 'GET', authorization, body, fetchImpl = globalThis.fetch }) {
  let response

  try {
    response = await fetchImpl(`${String(apiUrl).replace(/\/+$/, '')}${path}`, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization,
        'user-agent': 'gh-app-auth-cli',
        'x-github-api-version': '2022-11-28',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    })
  } catch (error) {
    throw new GhAppAuthError(`${method} ${path} failed: ${error.cause?.code || error.message}`)
  }

  if (response.status === 204) return null

  const data = await response.json().catch(() => ({}))

  if (!response.ok) {
    const message = data?.message ? `: ${data.message}` : ''
    const error = new GhAppAuthError(`${method} ${path} → HTTP ${response.status}${message}${hint(response.status, path, data?.message)}`)
    error.status = response.status
    throw error
  }

  return data
}

/** `owner/name` from an explicit value, a CI variable or a git remote URL. */
export function parseRepo(value) {
  const text = String(value ?? '').trim()
  const match = text.match(/^(?:.*[:/])?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/)

  return match ? `${match[1]}/${match[2]}` : null
}

/**
 * The repository the token is for, when none is given: the usual CI
 * variables (GitHub Actions, Semaphore, CircleCI, GitLab mirrors), then the
 * `origin` remote of the working directory.
 */
export function detectRepo({ env = process.env, cwd = process.cwd() } = {}) {
  const fromEnv =
    env.GH_APP_REPO ||
    env.GITHUB_REPOSITORY ||
    env.SEMAPHORE_GIT_REPO_SLUG ||
    (env.CIRCLE_PROJECT_USERNAME && env.CIRCLE_PROJECT_REPONAME
      ? `${env.CIRCLE_PROJECT_USERNAME}/${env.CIRCLE_PROJECT_REPONAME}`
      : '')

  if (fromEnv) return parseRepo(fromEnv)

  try {
    const remote = execFileSync('git', ['remote', 'get-url', 'origin'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return parseRepo(remote)
  } catch {
    return null
  }
}

/** `contents=write,pull_requests=write` (or `:`) → `{ contents: 'write', … }`. */
export function parsePermissions(value) {
  if (!value) return undefined

  const permissions = {}

  for (const pair of String(value).split(',')) {
    const [name, level] = pair.split(/[=:]/).map((part) => part?.trim())
    if (!name) continue
    if (!['read', 'write', 'admin'].includes(level)) {
      throw new GhAppAuthError(`permission "${pair.trim()}" needs a level: read, write or admin (e.g. contents=write)`)
    }
    permissions[name] = level
  }

  return permissions
}

/**
 * The installation to mint a token from: an explicit id, the installation
 * that covers `repo`, or the org/user installation of `owner`.
 */
export async function findInstallation({ jwt, repo, owner, installationId, apiUrl, fetchImpl }) {
  const authorization = `Bearer ${jwt}`

  if (installationId) return { id: Number(installationId) }

  if (repo) return request({ apiUrl, fetchImpl, authorization, path: `/repos/${repo}/installation` })

  if (owner) {
    try {
      return await request({ apiUrl, fetchImpl, authorization, path: `/orgs/${owner}/installation` })
    } catch (error) {
      if (error.status !== 404) throw error
      return request({ apiUrl, fetchImpl, authorization, path: `/users/${owner}/installation` })
    }
  }

  throw new GhAppAuthError('no repository: pass --repo owner/name, --owner <login> or --installation-id, or run inside a git checkout')
}

/**
 * An installation access token (valid one hour). With `repo` and no
 * `repositories`, the token is narrowed to that one repository unless
 * `allRepos` is set; `permissions` narrows it further.
 *
 * @returns {Promise<{ token: string, expiresAt: string, installationId: number, permissions: object, repositories: string[] | null }>}
 */
export async function getInstallationToken({
  appId,
  privateKey,
  repo,
  owner,
  installationId,
  repositories,
  allRepos = false,
  permissions,
  apiUrl = DEFAULT_API_URL,
  fetchImpl = globalThis.fetch,
  now,
}) {
  const jwt = createAppJwt({ appId, privateKey, now })
  const installation = await findInstallation({ jwt, repo, owner, installationId, apiUrl, fetchImpl })

  const names = repositories?.length ? repositories : repo && !allRepos ? [repo.split('/')[1]] : undefined
  const body = {
    ...(names ? { repositories: names.map((name) => name.split('/').pop()) } : {}),
    ...(permissions ? { permissions } : {}),
  }

  const data = await request({
    apiUrl,
    fetchImpl,
    method: 'POST',
    authorization: `Bearer ${jwt}`,
    path: `/app/installations/${installation.id}/access_tokens`,
    body,
  })

  return {
    token: data.token,
    expiresAt: data.expires_at,
    installationId: installation.id,
    permissions: data.permissions ?? {},
    repositories: data.repositories?.map((repository) => repository.full_name) ?? null,
  }
}

/** Every installation of the app: id, account and repository selection. */
export async function listInstallations({ appId, privateKey, apiUrl = DEFAULT_API_URL, fetchImpl = globalThis.fetch, now }) {
  const authorization = `Bearer ${createAppJwt({ appId, privateKey, now })}`
  const installations = []

  for (let page = 1; ; page++) {
    const batch = await request({ apiUrl, fetchImpl, authorization, path: `/app/installations?per_page=100&page=${page}` })
    installations.push(...batch)
    if (batch.length < 100) break
  }

  return installations.map((installation) => ({
    id: installation.id,
    account: installation.account?.login ?? null,
    type: installation.target_type ?? installation.account?.type ?? null,
    repositorySelection: installation.repository_selection ?? null,
  }))
}

/** Revokes an installation token before it expires. */
export async function revokeToken({ token, apiUrl = DEFAULT_API_URL, fetchImpl = globalThis.fetch }) {
  if (!token) throw new GhAppAuthError('no token to revoke: pass --token or set GH_TOKEN')

  await request({ apiUrl, fetchImpl, method: 'DELETE', authorization: `token ${token}`, path: '/installation/token' })
}

/** Single-quotes a value for POSIX shells. */
export const shellQuote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`

/**
 * The `eval`-able script `login` prints: GH_TOKEN and GITHUB_TOKEN, and with
 * `git` a credential helper for `https://<host>` that reads $GH_TOKEN at use
 * time. The helper lives in GIT_CONFIG_* variables (git ≥ 2.31), so nothing
 * is written to ~/.gitconfig and it ends with the shell.
 */
export function loginScript({ token, git = false, host = 'github.com', env = process.env }) {
  const lines = [`export GH_TOKEN=${shellQuote(token)}`, `export GITHUB_TOKEN=${shellQuote(token)}`]

  if (git) {
    const base = Number.parseInt(env.GIT_CONFIG_COUNT ?? '0', 10) || 0
    const key = `credential.https://${host}.helper`
    const helper = '!f() { test "$1" = get && echo username=x-access-token && echo "password=$GH_TOKEN"; }; f'

    // An empty helper first resets helpers configured elsewhere for this host.
    lines.push(
      `export GIT_CONFIG_KEY_${base}=${shellQuote(key)} GIT_CONFIG_VALUE_${base}=''`,
      `export GIT_CONFIG_KEY_${base + 1}=${shellQuote(key)} GIT_CONFIG_VALUE_${base + 1}=${shellQuote(helper)}`,
      `export GIT_CONFIG_COUNT=${base + 2}`
    )
  }

  return `${lines.join('\n')}\n`
}
