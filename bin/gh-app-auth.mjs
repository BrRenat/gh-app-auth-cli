#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'

import {
  DEFAULT_API_URL,
  GhAppAuthError,
  detectRepo,
  getInstallationToken,
  listInstallations,
  loadPrivateKey,
  loginScript,
  parsePermissions,
  parseRepo,
  revokeToken,
} from '../src/index.mjs'

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

const HELP = `gh-app-auth ${version} — GitHub App installation tokens for CI and scripts

Usage
  gh-app-auth [token] [options]        print an installation token (1 hour)
  gh-app-auth login [options]          print exports for GH_TOKEN / GITHUB_TOKEN, for eval
  gh-app-auth installations [options]  list the app's installations
  gh-app-auth revoke [--token <t>]     revoke a token early (default: $GH_TOKEN)

Credentials
  --app-id <id>            App ID or Client ID                    [$GH_APP_ID]
  -f, --file <path>        private key (.pem) file                [$GH_APP_PRIVATE_KEY_PATH]
  --key <pem>              private key text, or base64 of it      [$GH_APP_PRIVATE_KEY]

Scope
  -r, --repo <owner/name>  repository; default: CI variables, then the git remote
  --owner <login>          use the org/user installation instead of a repository
  --installation-id <id>   use this installation
  --repositories <a,b>     limit the token to these repositories
  --all-repos              with --repo: do not limit the token to that repository
  --permissions <list>     narrow permissions, e.g. contents=write,pull_requests=write

Output
  --json                   token: print token, expiry, permissions and repositories
  --git                    login: also let git use the token for https://<host>
  --api-url <url>          GitHub API (Enterprise Server)        [$GITHUB_API_URL]
  -h, --help               show this help
  -v, --version            show the version

Examples
  export GH_TOKEN=$(npx -y @brrenat/gh-app-auth-cli --app-id 123 --file app.pem)
  eval "$(npx -y @brrenat/gh-app-auth-cli login --file app.pem --git || echo false)"
  npx -y @brrenat/gh-app-auth-cli installations --app-id 123 --file app.pem

login prints "false" when it fails, and "|| echo false" covers npx itself
failing, so eval fails the step instead of continuing without a token.
`

const OPTIONS = {
  'app-id': { type: 'string' },
  file: { type: 'string', short: 'f' },
  key: { type: 'string' },
  repo: { type: 'string', short: 'r' },
  owner: { type: 'string' },
  'installation-id': { type: 'string' },
  repositories: { type: 'string' },
  'all-repos': { type: 'boolean', default: false },
  permissions: { type: 'string' },
  json: { type: 'boolean', default: false },
  git: { type: 'boolean', default: false },
  token: { type: 'string' },
  'api-url': { type: 'string' },
  help: { type: 'boolean', short: 'h', default: false },
  version: { type: 'boolean', short: 'v', default: false },
}

const COMMANDS = new Set(['token', 'login', 'installations', 'revoke'])

async function main(argv, env) {
  const { values, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true })
  const command = positionals[0] ?? 'token'

  if (values.help) return void process.stdout.write(HELP)
  if (values.version) return void process.stdout.write(`${version}\n`)

  if (!COMMANDS.has(command) || positionals.length > 1) {
    throw new GhAppAuthError(`unknown command "${positionals.join(' ')}" — see gh-app-auth --help`)
  }

  const apiUrl = values['api-url'] || env.GITHUB_API_URL || DEFAULT_API_URL

  if (command === 'revoke') {
    await revokeToken({ token: values.token || env.GH_TOKEN || env.GITHUB_TOKEN, apiUrl })
    process.stderr.write('gh-app-auth: token revoked\n')
    return
  }

  const appId = values['app-id'] || env.GH_APP_ID
  const privateKey = loadPrivateKey({ key: values.key, file: values.file, env })

  if (command === 'installations') {
    const installations = await listInstallations({ appId, privateKey, apiUrl })
    if (values.json) return void process.stdout.write(`${JSON.stringify(installations, null, 2)}\n`)
    for (const { id, account, type, repositorySelection } of installations) {
      process.stdout.write(`${id}\t${account}\t${type}\t${repositorySelection}\n`)
    }
    return
  }

  let repo = null
  if (values.repo) {
    repo = parseRepo(values.repo)
    if (!repo) throw new GhAppAuthError(`--repo must look like owner/name, got "${values.repo}"`)
  } else if (!values.owner && !values['installation-id']) {
    repo = detectRepo({ env })
  }

  const result = await getInstallationToken({
    appId,
    privateKey,
    repo,
    owner: values.owner,
    installationId: values['installation-id'],
    repositories: values.repositories?.split(',').map((name) => name.trim()).filter(Boolean),
    allRepos: values['all-repos'],
    permissions: parsePermissions(values.permissions),
    apiUrl,
  })

  const scope = result.repositories?.join(', ') || values.owner || `installation ${result.installationId}`

  if (command === 'login') {
    const host = new URL(apiUrl).hostname.replace(/^api\./, '')
    process.stdout.write(loginScript({ token: result.token, git: values.git, host, env }))
    process.stderr.write(`gh-app-auth: GH_TOKEN set for ${scope}, expires ${result.expiresAt}\n`)
    return
  }

  if (values.json) return void process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)

  process.stdout.write(process.stdout.isTTY ? `${result.token}\n` : result.token)
}

main(process.argv.slice(2), process.env).catch((error) => {
  const known = error instanceof GhAppAuthError || error.code?.startsWith?.('ERR_PARSE_ARGS')
  process.stderr.write(`gh-app-auth: ${known ? error.message : error.stack}\n`)

  // `eval "$(gh-app-auth login …)"` ignores the exit code of the substitution;
  // printing `false` makes the eval itself fail.
  if (process.argv.slice(2).includes('login')) process.stdout.write('false\n')

  process.exitCode = 1
})
