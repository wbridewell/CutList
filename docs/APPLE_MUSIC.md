# Local Apple Music Integration (macOS)

The CutList integrates directly with the local **Music** app on macOS via `osascript` (JXA)—**free, local-only, and with zero setup, no Shortcuts, no Apple Developer account, and no OAuth**.

## 1. Send a CutList Playlist to Apple Music

1. Open **Outputs** in the playlist panel.
2. Click **Send to Apple Music**.
3. The first time you do this, macOS prompts for Automation permission (`The CutList wants to control Music`). Click **Allow**.

What happens:
- The CutList creates a new user playlist in `Music.app` with your playlist's title.
- It searches your local/cloud Apple Music library for each track (matching normalized title and artist, including stripping remaster/edition tags when needed) and adds every match in order.
- Any catalog-only tracks that aren't in your library yet are listed in the dialog with one-click **Open in Music** buttons so you can add them directly.

### Why catalog-only tracks aren't auto-added
macOS's `Music.app` scripting interface can only add tracks that already exist in your Apple Music library, and macOS Shortcuts' `Create Playlist` action silently drops `Search iTunes Store` items on desktop macOS. Adding arbitrary unowned Apple Music catalog tracks directly requires the paid Apple Music API / MusicKit developer program (or a third-party transfer tool such as Playlisty, which can import CutList's **Migration CSV** with ISRCs and Apple Music URLs).

## 2. Import a Playlist from Apple Music

1. Open the **Import** drawer in The CutList.
2. Click **Load Apple Music playlists**.
3. Pick any non-empty user playlist from the dropdown and click **Import and verify playlist**.

The CutList reads the playlist's tracks directly from `Music.app` and runs them through verification automatically.

## Troubleshooting

- **Automation permission denied (`-1743`):** Open **System Settings -> Privacy & Security -> Automation** and enable **Music** under **The CutList**.
- **Non-macOS platforms:** Direct Apple Music actions are hidden on Windows and Linux; file exports (`Migration CSV`, `M3U`, `Apple Music XML`, `JSON`, `TXT`) remain available everywhere.
