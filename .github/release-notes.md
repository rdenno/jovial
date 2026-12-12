- Watch progress can now sync between your devices. Start a video on one device and pick it up where you left off on another.
- To turn it on, run jovial-server and enter its address in the new **Sync server URL** field on the connect screen (for example `http://<server>:4810`, an address your phone can reach), plus the **Sync token** the server was started with. Leave the URL blank to keep progress on this device only, as before.
- Progress is sent every ~15 seconds while you watch, and right away when you pause, leave the player or switch apps. If the server can't be reached it is retried later, and playback is never affected.

Installs over v1.1.0 and later directly. If you're still on v1.0.0, uninstall it first; it was signed with a different key.
