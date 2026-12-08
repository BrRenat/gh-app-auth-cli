# gh-app-auth-cli

Mint **GitHub App installation tokens** from the command line, so CI jobs
outside GitHub Actions (Semaphore, CircleCI, Jenkins, GitLab, a cron box) can
push, release and comment as an app instead of with someone's personal access
token.

- One line in CI, one secret: the App ID and its private key.
- Tokens last one hour and are limited to the repository the job runs for.
- No dependencies: Node's own `crypto` signs the JWT, `fetch` exchanges it.

```bash
export GH_TOKEN=$(npx -y @brrenat/gh-app-auth-cli --app-id 123456 --file app.pem)
```

## 1. Create the GitHub App

GitHub → your organization → **Settings → Developer settings → GitHub Apps → New GitHub App**.

1. Give it a name (for example `acme-ci`) and any homepage URL; turn the **Webhook off**.
2. Under **Repository permissions** grant only what your jobs do. For
   semantic-release with `@semantic-release/github` and `@semantic-release/git`:

   | Permission    | Access       | Used for                                    |
   | ------------- | ------------ | ------------------------------------------- |
   | Contents      | Read & write | tags, GitHub releases, the changelog commit |
   | Issues        | Read & write | "released in vX" comments and labels         |
   | Pull requests | Read & write | the same on pull requests                   |
   | Metadata      | Read         | always on                                   |

3. **Where can this GitHub App be installed?** Only on this account.
4. Create it, note the **App ID**, and under **Private keys** click
   **Generate a private key** — a `.pem` file downloads.
5. **Install App** → your organization → *All repositories* to use one app
   across every project, or *Only select repositories*. Either way, each
   token this tool mints is limited to the one repository the job runs for
   (unless you pass `--all-repos`).

If the job pushes to a protected branch (semantic-release's changelog commit),
add the app to that branch rule's or ruleset's **bypass list**.

## 2. Use it in CI

The token goes to stdout and nothing else does, so it can be captured directly.
The repository is detected from the CI environment (`GITHUB_REPOSITORY`,
`SEMAPHORE_GIT_REPO_SLUG`, `CIRCLE_PROJECT_USERNAME/REPONAME`) or the `origin`
remote; pass `--repo owner/name` to override.

### Semaphore

```bash
sem create secret github-app \
  -e GH_APP_ID=123456 \
  -f ./acme-ci.private-key.pem:/home/semaphore/github-app.pem
```

```yaml
  - name: release
    task:
      secrets:
        - name: github-app
      prologue:
        commands:
          - checkout
          - eval "$(npx -y @brrenat/gh-app-auth-cli@0.1.0 login --file /home/semaphore/github-app.pem || echo false)"
      jobs:
        - name: release
          commands:
            - npx semantic-release
```

### CircleCI

Store `GH_APP_ID` and the key (as `GH_APP_PRIVATE_KEY`, base64 is fine) in a context:

```yaml
      - run: GH_TOKEN=$(npx -y @brrenat/gh-app-auth-cli) && echo "export GH_TOKEN=$GH_TOKEN GITHUB_TOKEN=$GH_TOKEN" >> "$BASH_ENV"
```

### GitHub Actions

Use [`actions/create-github-app-token`](https://github.com/actions/create-github-app-token)
there; this tool is for everything else.

## Commands

```
gh-app-auth [token] [options]        print an installation token (1 hour)
gh-app-auth login [options]          print exports for GH_TOKEN / GITHUB_TOKEN, for eval
gh-app-auth installations [options]  list the app's installations
gh-app-auth revoke [--token <t>]     revoke a token early (default: $GH_TOKEN)
```

### `token` (default)

Prints the token alone. `--json` prints the token, expiry, permissions and
repositories instead.

### `login`

```bash
eval "$(npx -y @brrenat/gh-app-auth-cli login --file app.pem --git || echo false)"
```

Exports `GH_TOKEN` and `GITHUB_TOKEN` in the current shell. With `--git`, git
also uses the token for `https://github.com` through a credential helper kept in
`GIT_CONFIG_*` variables (git 2.31+): nothing is written to `~/.gitconfig`, and
it ends with the shell.

`eval` ignores the exit code of `$(…)`, so a failure must not leave it with
nothing to run. `login` prints `false` when it fails, and the trailing
`|| echo false` covers `npx` itself failing (registry down, a mistyped
version): either way the `eval` fails the step instead of continuing without
a token.

### `installations`

Lists `id  account  type  repository-selection`, one per line — handy to check
an app is installed where you think it is.

### `revoke`

Revokes the token in `$GH_TOKEN` (or `--token`) before its hour is up, for
example from a job's epilogue.

## Options

| Option                     | Environment               | Meaning                                                         |
| -------------------------- | ------------------------- | --------------------------------------------------------------- |
| `--app-id <id>`            | `GH_APP_ID`               | App ID, or the app's Client ID                                  |
| `-f, --file <path>`        | `GH_APP_PRIVATE_KEY_PATH` | private key file                                                |
| `--key <pem>`              | `GH_APP_PRIVATE_KEY`      | private key text; base64 of it and `\n`-escaped text also work  |
| `-r, --repo <owner/name>`  | `GH_APP_REPO`             | repository (default: CI variables, then the `origin` remote)    |
| `--owner <login>`          |                           | org/user installation instead of a repository                   |
| `--installation-id <id>`   |                           | skip the installation lookup                                    |
| `--repositories <a,b>`     |                           | limit the token to these repositories                           |
| `--all-repos`              |                           | with `--repo`: don't limit the token to that one repository     |
| `--permissions <list>`     |                           | narrow permissions, e.g. `contents=write,pull_requests=write`   |
| `--json`                   |                           | `token`/`installations`: JSON output                            |
| `--git`                    |                           | `login`: wire git's credential helper too                       |
| `--api-url <url>`          | `GITHUB_API_URL`          | GitHub Enterprise Server API, e.g. `https://ghe.acme.com/api/v3` |

Explicit options win over the environment; for the key, `--key`, then
`--file`, then `GH_APP_PRIVATE_KEY`, then `GH_APP_PRIVATE_KEY_PATH`.

## Errors

Every failure exits with code 1 and one line on stderr, with the likely cause:

```
gh-app-auth: GET /repos/acme/app/installation → HTTP 404: Not Found (the app is not installed there, or the name is wrong)
gh-app-auth: GET /repos/acme/app/installation → HTTP 404: Integration not found (no GitHub App has this id: check --app-id / GH_APP_ID)
gh-app-auth: GET /repos/acme/app/installation → HTTP 401: … (check the app id, that the key belongs to this app, and the machine clock)
```

## As a library

```js
import { getInstallationToken } from '@brrenat/gh-app-auth-cli'

const { token, expiresAt } = await getInstallationToken({
  appId: process.env.GH_APP_ID,
  privateKey: process.env.GH_APP_PRIVATE_KEY,
  repo: 'acme/app',
})
```

Also exported: `createAppJwt`, `listInstallations`, `revokeToken`,
`loadPrivateKey`, `detectRepo`, `loginScript`.

## Security

- The private key can mint tokens for every repository the app is installed
  on: keep it in your CI's secret store, never in the repository.
- Installing on the whole organization is fine; the key's reach is what to
  guard. Limit which CI projects can read the secret (Semaphore: the
  organization secret's access policy; CircleCI: a restricted context), turn
  off debug/SSH sessions for jobs that use it, and never expose it to builds
  of pull requests from forks.
- Grant the app only the permissions your jobs need, and narrow a single
  token further with `--permissions`. If some repositories need a stricter
  boundary, give them their own app and secret.
- Pin the version in CI (`npx -y @brrenat/gh-app-auth-cli@0.1.0 …`) so a new
  release can't change what runs with your key.

## Development

```bash
npm test   # node:test, no network: GitHub is mocked
```

## License

MIT
