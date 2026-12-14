- **Quality selector** in the player's top bar: **Native** (the file as Ganymede archived it, the default for every video), **360p**, and **Audio only**. Switching keeps your place and play/pause state.
- 360p and audio only are made on demand by jovial-server (it needs `MEDIA_ROOT` set and ffmpeg, which the Docker image now includes). Without that, the menu only offers Native.
- If a lower quality can't be loaded, the player goes back to Native on its own.

Installs over v1.1.0 and later directly. If you're still on v1.0.0, uninstall it first; it was signed with a different key.
