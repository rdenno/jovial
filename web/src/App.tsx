import { Link, Route, Routes } from 'react-router'
import { useSessionExpired } from './lib/session'
import { ToastProvider } from './lib/toast'
import { SessionExpired } from './components/SessionExpired'
import LibraryScreen from './screens/LibraryScreen'
import PlayerScreen from './screens/PlayerScreen'
import YoutubePlayerScreen from './screens/YoutubePlayerScreen'

export default function App() {
  const expired = useSessionExpired()
  return (
    <ToastProvider>
    <div className="min-h-dvh flex flex-col">
      <header className="sticky top-0 z-30 h-12 shrink-0 border-b border-line bg-bg/90 backdrop-blur flex items-center px-4 gap-2">
        <Link to="/" className="flex items-center gap-2 font-semibold tracking-wide">
          <img src="/favicon.svg" alt="" className="size-7 rounded-md" />
          Jovial
        </Link>
      </header>
      <main className="flex-1 min-w-0">
        <Routes>
          <Route path="/" element={<LibraryScreen />} />
          <Route path="/watch/:vodId" element={<PlayerScreen />} />
          <Route path="/watch/youtube/:videoId" element={<YoutubePlayerScreen />} />
          <Route
            path="*"
            element={
              <p className="p-8 text-muted">
                Nothing here. <Link className="text-accent underline" to="/">Back to the library</Link>
              </p>
            }
          />
        </Routes>
      </main>
      {expired && <SessionExpired />}
    </div>
    </ToastProvider>
  )
}
