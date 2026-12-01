/**
 * Loaded with `node --import` by the CLI tests: replaces fetch with canned
 * replies from $MOCK_ROUTES (JSON, "METHOD /path" → { status, body }) and
 * appends each request to $MOCK_LOG.
 */
import { appendFileSync } from 'node:fs'

const routes = JSON.parse(process.env.MOCK_ROUTES || '{}')

globalThis.fetch = async (url, init = {}) => {
  const { pathname, search } = new URL(url)
  const route = `${init.method ?? 'GET'} ${pathname}${search}`

  if (process.env.MOCK_LOG) {
    appendFileSync(process.env.MOCK_LOG, `${JSON.stringify({ route, body: init.body ? JSON.parse(init.body) : null })}\n`)
  }

  const reply = routes[route] ?? { status: 404, body: { message: 'Not Found' } }
  return { ok: reply.status < 300, status: reply.status, json: async () => reply.body }
}
