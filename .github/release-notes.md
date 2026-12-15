- **Player recovers on its own after you've been away.** If a paused video hit a connection error while the app was in the background (often shown as `ERROR_CODE_FAILED_RUNTIME_CHECK`), coming back now reloads it at the same spot automatically instead of waiting for you to tap Retry.
- Errors while the app is in the background and paused no longer use up the automatic retries, and the error card stays hidden while an automatic retry is about to run.

Installs over v1.1.0 and later directly. If you're still on v1.0.0, uninstall it first; it was signed with a different key.
