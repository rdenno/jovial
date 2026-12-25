import { useCallback, useState } from 'react'

export function loadJson<T extends object>(key: string, defaults: T): T {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return defaults
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object') return { ...defaults, ...(parsed as Partial<T>) }
  } catch {
    /* corrupt or unavailable storage: use defaults */
  }
  return defaults
}

export function saveJson(key: string, value: object) {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    /* quota or private mode */
  }
}

/** useState persisted as JSON under `key`; patches are merged shallowly. */
export function usePersistedState<T extends object>(key: string, defaults: T) {
  const [value, setValue] = useState<T>(() => loadJson(key, defaults))
  const patch = useCallback(
    (p: Partial<T>) =>
      setValue((prev) => {
        const next = { ...prev, ...p }
        saveJson(key, next)
        return next
      }),
    [key],
  )
  return [value, patch] as const
}

export interface ChatSettings {
  mode: 'side' | 'overlay' | 'hidden'
  side: 'left' | 'right'
  /** chat width, percent of the player (CHAT_WIDTH_MIN - CHAT_WIDTH_MAX) */
  widthPct: number
  fontPx: number
  /** overlay background opacity 0.1 - 0.9 */
  opacity: number
}

export const CHAT_WIDTH_MIN = 12
export const CHAT_WIDTH_MAX = 60

export const CHAT_DEFAULTS: ChatSettings = { mode: 'side', side: 'right', widthPct: 28, fontPx: 14, opacity: 0.55 }

export interface PlayerPrefs {
  volume: number
  muted: boolean
}

export const PLAYER_DEFAULTS: PlayerPrefs = { volume: 1, muted: false }
