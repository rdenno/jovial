import { markSessionExpired } from '../lib/session'

export class SessionExpiredError extends Error {
  constructor() {
    super('Session expired')
    this.name = 'SessionExpiredError'
  }
}

export class HttpError extends Error {
  status: number
  /** Response body text (error responses only), for callers that map error codes. */
  body: string
  constructor(status: number, url: string, body = '') {
    super(`HTTP ${status} for ${url}`)
    this.name = 'HttpError'
    this.status = status
    this.body = body
  }
}

/**
 * fetch for same-origin /api and /sync calls. An auth proxy (Authelia) answers an expired
 * session with a 401 or a redirect to an HTML login page; both become a SessionExpiredError and
 * flip the app into its "session expired" state instead of crashing on unparsable JSON.
 */
export async function request(url: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(url, { credentials: 'same-origin', redirect: 'manual', ...init })
  // Dev only: a 401 from the sync proxy just means JOVIAL_DEV_TOKEN is unset or wrong, not that a
  // login session lapsed. Treat it as "sync unavailable" so the rest of the UI stays usable.
  if (import.meta.env.DEV && res.status === 401 && url.startsWith('/sync')) {
    console.warn('[jovial] /sync returned 401: set JOVIAL_DEV_TOKEN for the dev proxy')
    throw new HttpError(401, url)
  }
  const type = res.headers.get('content-type') ?? ''
  if (
    res.type === 'opaqueredirect' ||
    res.redirected ||
    res.status === 401 ||
    (res.ok && type.includes('text/html'))
  ) {
    markSessionExpired()
    throw new SessionExpiredError()
  }
  if (!res.ok) throw new HttpError(res.status, url, await res.text().catch(() => ''))
  return res
}

export async function getJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await request(url, init)
  return (await res.json()) as T
}
