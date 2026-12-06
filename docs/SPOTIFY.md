# Local Spotify Integration (Free, Bring-Your-Own Client ID)

The CutList integrates directly with Spotify using **OAuth 2.0 PKCE**—**local-only, no backend server, no extra developer fee, and no client secret**. Your OAuth tokens stay strictly in your OS Keychain and are never exposed to the webview UI or written to plaintext files.

> **Requirement:** Spotify requires the owner of a Development Mode app to have an active **Spotify Premium** subscription. Free-tier Spotify accounts cannot call the Spotify Web API in Development Mode.

Because Spotify restricts shared public apps under Extended Quota Mode, each user creates their own app in the Spotify Developer Dashboard (takes ~2 minutes).

## 1. One-Time Setup

1. Open **Outputs** in The CutList and click **Connect Spotify**.
2. Click **Open Spotify Dashboard** (opens `https://developer.spotify.com/dashboard`) and click **Create app**.
   - **App name / description:** Anything you like (e.g., `The CutList`).
   - **Redirect URI:** Click **Copy Redirect URI** in CutList and paste:
     ```text
     http://127.0.0.1:43821/callback
     ```
     *(Spotify requires `127.0.0.1` rather than `localhost` for loopback desktop apps.)*
   - **Which API/SDKs are you planning to use?** Check **Web API**.
   - Save the app, then open **Settings** and copy the **Client ID** (you do **not** need the Client Secret).
3. Paste the **Client ID** into The CutList and click **Sign in with Spotify**.
4. Approve access in your browser. The CutList catches the local callback on `127.0.0.1:43821`, exchanges the PKCE code for tokens, saves them in your OS Keychain, and shuts down the temporary listener.

## 2. Publish a Playlist to Spotify

1. Open **Outputs** in the playlist panel.
2. Optionally check **Make Spotify playlist public** (playlists are **private** by default).
3. Click **Send to Spotify**.

The CutList matches each verified track against Spotify's full catalog—reusing the exact `spotify:track:<id>` directly for Spotify-imported tracks, otherwise preferring exact `ISRC` matches first and then normalized `track + artist` while penalizing unsolicited live/remix versions—creates the playlist in your account, and adds all matched tracks. Click **Open in Spotify** to view it immediately.

## 3. Import a Playlist from Spotify

1. Open the **Import** drawer in The CutList.
2. Click **Load Spotify playlists**.
3. Pick any non-empty playlist and click **Import and verify playlist**.

Spotify catalog tracks are verified directly from Spotify's metadata (instant, with no MusicBrainz or iTunes re-lookup). Only local-only files in a Spotify playlist fall back to standard track verification.

## Disconnecting & Security

- Click **Disconnect** in **Outputs -> Spotify** at any time to delete the Spotify session from your OS Keychain.
- Access and refresh tokens are stored only in your OS Keychain (`the-cutlist` / `spotify-oauth`) and are passed to the local Node backend over stdin for Spotify commands only.
