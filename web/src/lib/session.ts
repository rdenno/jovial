import { useSyncExternalStore } from 'react'

let expired = false
const listeners = new Set<() => void>()

/** Flags that the auth proxy no longer accepts our session; the app shows a reload prompt. */
export function markSessionExpired() {
  if (expired) return
  expired = true
  listeners.forEach((l) => l())
}

export function useSessionExpired(): boolean {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    () => expired,
  )
}
