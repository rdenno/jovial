import { LogIn } from 'lucide-react'

export function SessionExpired() {
  return (
    <div role="alertdialog" aria-modal="true" className="fixed inset-0 z-50 grid place-items-center bg-black/80 p-6">
      <div className="max-w-sm rounded-2xl border border-line bg-surface p-6 text-center shadow-2xl">
        <LogIn className="mx-auto mb-3 size-8 text-accent" />
        <h2 className="text-lg font-semibold">Session expired</h2>
        <p className="mt-2 text-sm text-muted">
          The login session is no longer valid. Reload the page to sign in again.
        </p>
        <button
          onClick={() => window.location.reload()}
          className="mt-5 rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-bg hover:brightness-110"
        >
          Reload
        </button>
      </div>
    </div>
  )
}
