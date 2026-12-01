import { createVerify, generateKeyPairSync } from 'node:crypto'

/** A throwaway RSA key pair in GitHub's PKCS#1 PEM format. */
export function keyPair() {
  return generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  })
}

export function decodeJwt(jwt, publicKey) {
  const [header, payload, signature] = jwt.split('.')
  return {
    header: JSON.parse(Buffer.from(header, 'base64url')),
    payload: JSON.parse(Buffer.from(payload, 'base64url')),
    valid: createVerify('RSA-SHA256').update(`${header}.${payload}`).verify(publicKey, signature, 'base64url'),
  }
}

/**
 * A fetch stand-in: `routes` maps "METHOD /path" to `{ status, body }`.
 * Every call is recorded in `calls`.
 */
export function mockFetch(routes) {
  const calls = []

  const fetchImpl = async (url, init = {}) => {
    const { pathname, search } = new URL(url)
    const method = init.method ?? 'GET'
    const route = `${method} ${pathname}${search}`
    calls.push({ route, url, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined })

    const reply = routes[route] ?? { status: 404, body: { message: 'Not Found' } }
    return {
      ok: reply.status >= 200 && reply.status < 300,
      status: reply.status,
      json: async () => reply.body,
    }
  }

  return { fetchImpl, calls }
}
