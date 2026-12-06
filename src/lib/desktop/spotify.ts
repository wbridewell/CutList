import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { z } from "zod";
import { alternateRecordingKinds, normalizeArtist, normalizeText } from "@/lib/shared/normalize";

const SPOTIFY_ACCOUNTS_BASE = "https://accounts.spotify.com";
const SPOTIFY_API_BASE = "https://api.spotify.com/v1";
const SPOTIFY_SCOPES = [
  "playlist-read-private",
  "playlist-read-collaborative",
  "playlist-modify-private",
  "playlist-modify-public"
].join(" ");
const OAUTH_TIMEOUT_MS = 120_000;

const StoredSpotifySessionSchema = z.object({
  clientId: z.string().min(16).max(64),
  userId: z.string().min(1),
  displayName: z.string().min(1),
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  expiresAt: z.number().int().nonnegative()
});

export type StoredSpotifySession = z.infer<typeof StoredSpotifySessionSchema>;

const ConnectSpotifyInputSchema = z.object({
  clientId: z.string().min(16).max(64),
  redirectUri: z.string().url()
});

const SendToSpotifyInputSchema = z.object({
  playlistTitle: z.string().max(200),
  playlistDescription: z.string().max(300).nullable().optional(),
  isPublic: z.boolean().optional(),
  tracks: z.array(z.object({
    title: z.string().min(1).max(300),
    artist: z.string().max(300),
    album: z.string().max(300).nullable().optional(),
    isrc: z.string().max(40).nullable().optional(),
    spotifyId: z.string().max(64).nullable().optional()
  })).min(1).max(200),
  session: StoredSpotifySessionSchema
});

const SessionOnlyInputSchema = z.object({
  session: StoredSpotifySessionSchema
});

const ReadSpotifyPlaylistInputSchema = z.object({
  playlistId: z.string().min(1).max(120),
  playlistName: z.string().max(200),
  session: StoredSpotifySessionSchema
});

function base64Url(buffer: Buffer): string {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function generateCodeVerifier(): string {
  return base64Url(randomBytes(48));
}

export function codeChallengeFor(verifier: string): string {
  return base64Url(createHash("sha256").update(verifier).digest());
}

export function buildSpotifyAuthorizeUrl(input: {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
}): string {
  const params = new URLSearchParams({
    client_id: input.clientId,
    response_type: "code",
    redirect_uri: input.redirectUri,
    code_challenge_method: "S256",
    code_challenge: input.codeChallenge,
    state: input.state,
    scope: SPOTIFY_SCOPES
  });
  return `${SPOTIFY_ACCOUNTS_BASE}/authorize?${params.toString()}`;
}

function openBrowserUrl(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const command = process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "cmd"
        : "xdg-open";
    const args = process.platform === "win32" ? ["/C", "start", "", url] : [url];
    execFile(command, args, (error) => {
      if (error) {
        reject(new Error(`Could not open browser for Spotify sign-in: ${error.message}`));
        return;
      }
      resolve();
    });
  });
}

function waitForLoopbackCallback(redirectUri: string, expectedState: string, authUrl: string): Promise<string> {
  const parsed = new URL(redirectUri);
  const port = Number(parsed.port || "80");
  const expectedPath = parsed.pathname || "/callback";

  return new Promise((resolve, reject) => {
    let settled = false;
    const server = createServer((req, res) => {
      const requestUrl = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
      if (requestUrl.pathname !== expectedPath) {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("Not found");
        return;
      }
      const errorParam = requestUrl.searchParams.get("error");
      const stateParam = requestUrl.searchParams.get("state");
      const codeParam = requestUrl.searchParams.get("code");

      const finish = (ok: boolean, html: string, onDone: () => void) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timeout);
        res.writeHead(ok ? 200 : 400, { "content-type": "text/html; charset=utf-8" });
        res.end(html);
        server.close(() => onDone());
      };

      if (errorParam) {
        finish(
          false,
          "<html><body style='font-family:system-ui;padding:2rem'><h2>Spotify sign-in cancelled</h2><p>You can close this tab and return to The CutList.</p></body></html>",
          () => reject(new Error(`Spotify sign-in was cancelled (${errorParam}).`))
        );
        return;
      }
      if (!codeParam || stateParam !== expectedState) {
        finish(
          false,
          "<html><body style='font-family:system-ui;padding:2rem'><h2>Invalid Spotify callback</h2><p>State mismatch. Please retry from The CutList.</p></body></html>",
          () => reject(new Error("Spotify sign-in returned an invalid state parameter."))
        );
        return;
      }
      finish(
        true,
        "<html><body style='font-family:system-ui;padding:2rem'><h2>Connected to The CutList</h2><p>Spotify is now linked. You can close this tab and return to The CutList.</p></body></html>",
        () => resolve(codeParam)
      );
    });

    const timeout = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      server.close();
      reject(new Error("Timed out waiting for Spotify sign-in in your browser. Please try again."));
    }, OAUTH_TIMEOUT_MS);

    server.on("error", (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      reject(new Error(`Could not start local Spotify sign-in listener on 127.0.0.1:${port}: ${error.message}`));
    });

    server.listen(port, "127.0.0.1", () => {
      void openBrowserUrl(authUrl).catch((error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timeout);
        server.close();
        reject(error);
      });
    });
  });
}

type SpotifyTokenResponse = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
};

async function exchangeSpotifyToken(params: URLSearchParams): Promise<SpotifyTokenResponse> {
  const response = await fetch(`${SPOTIFY_ACCOUNTS_BASE}/api/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: params.toString()
  });
  const body = await response.json().catch(() => ({})) as SpotifyTokenResponse;
  if (!response.ok || !body.access_token) {
    throw new Error(`Spotify token request failed: ${body.error_description ?? body.error ?? response.statusText}`);
  }
  return body;
}

async function spotifyApiJson<T>(accessToken: string, path: string, init: RequestInit = {}): Promise<T> {
  const url = path.startsWith("http") ? path : `${SPOTIFY_API_BASE}${path}`;
  const response = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(init.headers ?? {})
    }
  });
  if (!response.ok) {
    const rawText = await response.text().catch(() => "");
    let detail = rawText.trim();
    try {
      const parsed = JSON.parse(rawText) as { error?: { message?: string } | string; error_description?: string };
      if (typeof parsed.error === "string") {
        detail = parsed.error_description ?? parsed.error;
      } else if (parsed.error?.message) {
        detail = parsed.error.message;
      }
    } catch {
      // Plain-text 403 bodies from Spotify (e.g. "User not registered in the Developer Dashboard") fall through here.
    }
    const hint = response.status === 403 && !/premium/i.test(detail)
      ? " Check your Spotify Developer Dashboard app: ensure 'Web API' is checked and your Spotify account email is added under User Management."
      : "";
    throw new Error(`Spotify API error (${response.status}): ${detail || response.statusText || "Forbidden"}${hint}`);
  }
  return response.json() as Promise<T>;
}

async function ensureFreshSession(session: StoredSpotifySession): Promise<{
  accessToken: string;
  updatedSession: StoredSpotifySession | null;
}> {
  const nowSec = Math.floor(Date.now() / 1000);
  if (session.expiresAt > nowSec + 60) {
    return { accessToken: session.accessToken, updatedSession: null };
  }
  const token = await exchangeSpotifyToken(new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: session.refreshToken,
    client_id: session.clientId
  }));
  const updated: StoredSpotifySession = {
    ...session,
    accessToken: token.access_token!,
    refreshToken: token.refresh_token ?? session.refreshToken,
    expiresAt: nowSec + (token.expires_in ?? 3600)
  };
  return { accessToken: updated.accessToken, updatedSession: updated };
}

export async function desktopConnectSpotify(payload: unknown): Promise<{ session: StoredSpotifySession }> {
  const input = ConnectSpotifyInputSchema.parse(payload);
  const verifier = generateCodeVerifier();
  const challenge = codeChallengeFor(verifier);
  const state = base64Url(randomBytes(24));
  const authUrl = buildSpotifyAuthorizeUrl({
    clientId: input.clientId,
    redirectUri: input.redirectUri,
    codeChallenge: challenge,
    state
  });

  const code = await waitForLoopbackCallback(input.redirectUri, state, authUrl);
  const token = await exchangeSpotifyToken(new URLSearchParams({
    client_id: input.clientId,
    grant_type: "authorization_code",
    code,
    redirect_uri: input.redirectUri,
    code_verifier: verifier
  }));

  if (!token.refresh_token) {
    throw new Error("Spotify did not return a refresh token. Check your Spotify app settings and try again.");
  }

  const profile = await spotifyApiJson<{ id: string; display_name?: string | null }>(token.access_token!, "/me");
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    session: {
      clientId: input.clientId,
      userId: profile.id,
      displayName: profile.display_name?.trim() || profile.id,
      accessToken: token.access_token!,
      refreshToken: token.refresh_token,
      expiresAt: nowSec + (token.expires_in ?? 3600)
    }
  };
}

type SpotifySearchTrack = {
  uri: string;
  name: string;
  artists?: Array<{ name?: string }>;
  album?: { name?: string };
};

export function pickBestSpotifyMatch(
  query: { title: string; artist: string },
  candidates: SpotifySearchTrack[]
): SpotifySearchTrack | null {
  const targetTitle = normalizeText(query.title);
  const targetArtist = normalizeArtist(query.artist);
  const requestedAlternates = new Set(alternateRecordingKinds(query.title));

  let best: { track: SpotifySearchTrack; score: number } | null = null;
  for (const candidate of candidates) {
    const candTitle = normalizeText(candidate.name);
    const candArtists = (candidate.artists ?? []).map((a) => normalizeArtist(a.name ?? "")).filter(Boolean);
    const titleExact = candTitle === targetTitle;
    const titleClose = titleExact || candTitle.includes(targetTitle) || targetTitle.includes(candTitle);
    const artistExact = !targetArtist || candArtists.some((a) => a === targetArtist);
    const artistClose = artistExact || candArtists.some((a) => a.includes(targetArtist) || targetArtist.includes(a));
    if (!titleClose || !artistClose) {
      continue;
    }
    const unsolicitedAlt = alternateRecordingKinds(candidate.name, candidate.album?.name)
      .some((kind) => !requestedAlternates.has(kind));
    const score = (titleExact ? 4 : 2) + (artistExact ? 4 : 2) - (unsolicitedAlt ? 3 : 0);
    if (!best || score > best.score) {
      best = { track: candidate, score };
    }
  }
  return best?.track ?? null;
}

async function searchSpotifyTrack(
  accessToken: string,
  track: { title: string; artist: string; isrc?: string | null }
): Promise<string | null> {
  if (track.isrc?.trim()) {
    const isrcRes = await spotifyApiJson<{ tracks?: { items?: SpotifySearchTrack[] } }>(
      accessToken,
      `/search?${new URLSearchParams({ q: `isrc:${track.isrc.trim()}`, type: "track", limit: "3" }).toString()}`
    );
    const first = isrcRes.tracks?.items?.[0];
    if (first?.uri) {
      return first.uri;
    }
  }

  const queries = [
    track.artist.trim() ? `track:${track.title} artist:${track.artist}` : track.title,
    `${track.artist} ${track.title}`.trim()
  ];
  for (const q of queries) {
    const res = await spotifyApiJson<{ tracks?: { items?: SpotifySearchTrack[] } }>(
      accessToken,
      `/search?${new URLSearchParams({ q, type: "track", limit: "6" }).toString()}`
    );
    const match = pickBestSpotifyMatch(track, res.tracks?.items ?? []);
    if (match?.uri) {
      return match.uri;
    }
  }
  return null;
}

export async function desktopSendToSpotify(payload: unknown): Promise<{
  status: "sent";
  playlistName: string;
  playlistUrl: string | null;
  matchedCount: number;
  unmatchedTracks: Array<{ title: string; artist: string }>;
  updatedSession: StoredSpotifySession | null;
}> {
  const input = SendToSpotifyInputSchema.parse(payload);
  const { accessToken, updatedSession } = await ensureFreshSession(input.session);
  const playlistName = input.playlistTitle.trim() || "The CutList Playlist";

  const matchedUris: string[] = [];
  const unmatchedTracks: Array<{ title: string; artist: string }> = [];
  for (const track of input.tracks) {
    if (track.spotifyId?.trim()) {
      matchedUris.push(`spotify:track:${track.spotifyId.trim()}`);
      continue;
    }
    const uri = await searchSpotifyTrack(accessToken, track);
    if (uri) {
      matchedUris.push(uri);
    } else {
      unmatchedTracks.push({ title: track.title, artist: track.artist });
    }
  }

  const created = await spotifyApiJson<{ id: string; external_urls?: { spotify?: string } }>(
    accessToken,
    "/me/playlists",
    {
      method: "POST",
      body: JSON.stringify({
        name: playlistName,
        description: input.playlistDescription?.trim() || "Curated with The CutList.",
        public: input.isPublic ?? false
      })
    }
  );

  for (let offset = 0; offset < matchedUris.length; offset += 100) {
    await spotifyApiJson(accessToken, `/playlists/${encodeURIComponent(created.id)}/items`, {
      method: "POST",
      body: JSON.stringify({ uris: matchedUris.slice(offset, offset + 100) })
    });
  }

  return {
    status: "sent",
    playlistName,
    playlistUrl: created.external_urls?.spotify ?? null,
    matchedCount: matchedUris.length,
    unmatchedTracks,
    updatedSession
  };
}

export async function desktopListSpotifyPlaylists(payload: unknown): Promise<{
  playlists: Array<{ id: string; name: string; trackCount: number }>;
  updatedSession: StoredSpotifySession | null;
}> {
  const input = SessionOnlyInputSchema.parse(payload);
  const { accessToken, updatedSession } = await ensureFreshSession(input.session);
  const response = await spotifyApiJson<{
    items?: Array<{
      id: string;
      name: string;
      items?: { total?: number };
      tracks?: { total?: number };
    }>;
  }>(accessToken, "/me/playlists?limit=50");

  const playlists = (response.items ?? [])
    .map((item) => ({
      id: item.id,
      name: item.name,
      trackCount: item.items?.total ?? item.tracks?.total ?? 0
    }))
    .filter((item) => item.trackCount > 0);

  return { playlists, updatedSession };
}

type SpotifyApiPlaylistTrack = {
  id?: string | null;
  name?: string;
  artists?: Array<{ name?: string }>;
  album?: {
    name?: string;
    release_date?: string | null;
    images?: Array<{ url?: string }>;
  };
  duration_ms?: number;
  explicit?: boolean;
  external_ids?: { isrc?: string };
  external_urls?: { spotify?: string };
};

export async function desktopReadSpotifyPlaylist(payload: unknown): Promise<{
  playlistName: string;
  tracks: Array<{
    sourceId: string | null;
    title: string;
    artist: string;
    album: string | null;
    durationMs: number | null;
    explicit: boolean | null;
    releaseDate: string | null;
    artworkUrl: string | null;
    sourceUrl: string | null;
    isrcs: string[];
  }>;
  updatedSession: StoredSpotifySession | null;
}> {
  const input = ReadSpotifyPlaylistInputSchema.parse(payload);
  const { accessToken, updatedSession } = await ensureFreshSession(input.session);
  const tracks: Array<{
    sourceId: string | null;
    title: string;
    artist: string;
    album: string | null;
    durationMs: number | null;
    explicit: boolean | null;
    releaseDate: string | null;
    artworkUrl: string | null;
    sourceUrl: string | null;
    isrcs: string[];
  }> = [];
  let nextUrl: string | null = `/playlists/${encodeURIComponent(input.playlistId)}/items?limit=100`;

  while (nextUrl && tracks.length < 300) {
    const page: {
      items?: Array<{
        is_local?: boolean;
        item?: SpotifyApiPlaylistTrack | null;
        track?: SpotifyApiPlaylistTrack | null;
      }>;
      next?: string | null;
    } = await spotifyApiJson(accessToken, nextUrl);

    for (const entry of page.items ?? []) {
      const t = entry.item ?? entry.track;
      if (!t?.name?.trim()) {
        continue;
      }
      const isrc = t.external_ids?.isrc?.trim();
      tracks.push({
        sourceId: !entry.is_local && t.id?.trim() ? t.id.trim() : null,
        title: t.name.trim(),
        artist: (t.artists ?? []).map((a) => a.name?.trim()).filter(Boolean).join(", "),
        album: t.album?.name?.trim() || null,
        durationMs: typeof t.duration_ms === "number" && t.duration_ms > 0 ? t.duration_ms : null,
        explicit: typeof t.explicit === "boolean" ? t.explicit : null,
        releaseDate: t.album?.release_date?.trim() || null,
        artworkUrl: t.album?.images?.[0]?.url?.trim() || null,
        sourceUrl: t.external_urls?.spotify?.trim() || null,
        isrcs: isrc ? [isrc] : []
      });
    }
    nextUrl = page.next ?? null;
  }

  return {
    playlistName: input.playlistName.trim() || "Spotify Playlist",
    tracks,
    updatedSession
  };
}
