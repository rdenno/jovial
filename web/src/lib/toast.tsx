import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'

type Notify = (message: string) => void
const ToastContext = createContext<Notify>(() => {})

export const useToast = () => useContext(ToastContext)

const TOAST_MS = 4500

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toast, setToast] = useState<{ id: number; message: string } | null>(null)
  const timer = useRef<number | undefined>(undefined)
  const seq = useRef(0)

  const notify = useCallback<Notify>((message) => {
    window.clearTimeout(timer.current)
    setToast({ id: ++seq.current, message })
    timer.current = window.setTimeout(() => setToast(null), TOAST_MS)
  }, [])
  useEffect(() => () => window.clearTimeout(timer.current), [])

  return (
    <ToastContext.Provider value={notify}>
      {children}
      <div className="pointer-events-none fixed inset-x-0 bottom-4 z-[60] flex justify-center px-4" role="status" aria-live="polite">
        {toast && (
          <div key={toast.id} className="pointer-events-auto max-w-md rounded-lg border border-line bg-surface-2 px-4 py-2.5 text-sm shadow-lg">
            {toast.message}
          </div>
        )}
      </div>
    </ToastContext.Provider>
  )
}
