// Tiny IndexedDB key-value store used to cache big per-VOD payloads (emote catalogs).
const DB_NAME = 'jovial'
const STORE = 'kv'

interface Entry<T> {
  at: number
  value: T
}

let dbPromise: Promise<IDBDatabase> | null = null

function open(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1)
      req.onupgradeneeded = () => req.result.createObjectStore(STORE)
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    dbPromise.catch(() => {
      dbPromise = null
    })
  }
  return dbPromise
}

function wrap<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

/** Returns the cached value, or undefined when missing, expired or IndexedDB is unavailable. */
export async function cacheGet<T>(key: string, maxAgeMs = Infinity): Promise<T | undefined> {
  try {
    const db = await open()
    const entry = (await wrap(db.transaction(STORE).objectStore(STORE).get(key))) as Entry<T> | undefined
    if (!entry || Date.now() - entry.at > maxAgeMs) return undefined
    return entry.value
  } catch {
    return undefined
  }
}

export async function cacheSet<T>(key: string, value: T): Promise<void> {
  try {
    const db = await open()
    const entry: Entry<T> = { at: Date.now(), value }
    await wrap(db.transaction(STORE, 'readwrite').objectStore(STORE).put(entry, key))
  } catch {
    /* cache is best effort */
  }
}

/** Keeps only the `keep` most recently written keys that start with `prefix`. */
export async function cacheTrim(prefix: string, keep: number): Promise<void> {
  try {
    const db = await open()
    const store = db.transaction(STORE, 'readwrite').objectStore(STORE)
    const keys = (await wrap(store.getAllKeys())).filter((k): k is string => typeof k === 'string' && k.startsWith(prefix))
    if (keys.length <= keep) return
    const withAge = await Promise.all(
      keys.map(async (k) => ({ k, at: ((await wrap(store.get(k))) as Entry<unknown> | undefined)?.at ?? 0 })),
    )
    withAge.sort((a, b) => b.at - a.at)
    await Promise.all(withAge.slice(keep).map((e) => wrap(store.delete(e.k))))
  } catch {
    /* ignore */
  }
}
