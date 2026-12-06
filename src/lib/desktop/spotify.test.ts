import { describe, expect, it } from "vitest";
import {
  buildSpotifyAuthorizeUrl,
  codeChallengeFor,
  generateCodeVerifier,
  pickBestSpotifyMatch
} from "@/lib/desktop/spotify";

describe("spotify desktop helpers", () => {
  it("generates URL-safe PKCE verifiers and S256 challenges", () => {
    const verifier = generateCodeVerifier();
    const challenge = codeChallengeFor(verifier);

    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(verifier).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(challenge).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(challenge).not.toBe(verifier);
    expect(codeChallengeFor(verifier)).toBe(challenge);
  });

  it("builds a PKCE authorize URL with loopback redirect and playlist scopes", () => {
    const url = new URL(buildSpotifyAuthorizeUrl({
      clientId: "0123456789abcdef0123456789abcdef",
      redirectUri: "http://127.0.0.1:43821/callback",
      codeChallenge: "test-challenge",
      state: "test-state"
    }));

    expect(url.origin).toBe("https://accounts.spotify.com");
    expect(url.pathname).toBe("/authorize");
    expect(url.searchParams.get("client_id")).toBe("0123456789abcdef0123456789abcdef");
    expect(url.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:43821/callback");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBe("test-challenge");
    expect(url.searchParams.get("state")).toBe("test-state");
    expect(url.searchParams.get("scope")).toContain("playlist-modify-private");
  });

  it("prefers studio recordings over unrequested live/remix versions when matching Spotify search results", () => {
    const match = pickBestSpotifyMatch(
      { artist: "Joy Division", title: "Disorder" },
      [
        {
          uri: "spotify:track:live",
          name: "Disorder (Live at Preston)",
          artists: [{ name: "Joy Division" }],
          album: { name: "Preston 28 February 1980" }
        },
        {
          uri: "spotify:track:studio",
          name: "Disorder - 2007 Remaster",
          artists: [{ name: "Joy Division" }],
          album: { name: "Unknown Pleasures" }
        }
      ]
    );

    expect(match?.uri).toBe("spotify:track:studio");
  });
});
