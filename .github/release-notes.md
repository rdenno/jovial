- **Quality selector** in the player's top bar: **Native** (the file as Ganymede archived it, the default for every video), **360p**, and **Audio only**. Switching keeps your place and play/pause state.
- 360p and audio only are made on demand by jovial-server (it needs `MEDIA_ROOT` set and ffmpeg, which the Docker image now includes). Without that, the menu only offers Native.
- If a lower quality can't be loaded, the player goes back to Native on its own.
- **YouTube**: with a jovial-server that has a YouTube library (Pinchflat downloads, `YOUTUBE_ROOT`), the library gets a **Twitch / YouTube** tab row. The YouTube tab has channel chips, title search, paged video cards (thumbnail, channel, date, duration, progress bar) and the same menu as Twitch cards: mark watched / unwatched, and delete when the server allows it.
- YouTube videos play in the same player without chat, with the Native / 360p / Audio only selector, resume, cross-device progress sync and background playback.

Installs over v1.1.0 and later directly. If you're still on v1.0.0, uninstall it first; it was signed with a different key.
