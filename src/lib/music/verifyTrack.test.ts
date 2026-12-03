import { beforeEach, describe, expect, it, vi } from "vitest";
import { scoreTrackMatch } from "@/lib/music/matchScore";
import { verifyTrack, verifyTracks } from "@/lib/music/verifyTrack";
import { ItunesProvider } from "@/lib/music/providers/itunesProvider";
import { MetadataProviderError } from "@/lib/music/providers/providerTypes";
import type { MusicMetadataProvider } from "@/lib/music/providers/providerTypes";
import { verificationPolicy } from "@/lib/music/verificationPolicy";

vi.mock("@/lib/music/llmMatchReview", () => ({
  reviewAttemptedMatchesWithLLM: vi.fn(async () => null)
}));

const { reviewAttemptedMatchesWithLLM } = await import("@/lib/music/llmMatchReview");

const provider: MusicMetadataProvider = {
  name: "itunes",
  async searchTrack() {
    return [{
      source: "itunes",
      sourceId: "123",
      title: "Pink Moon",
      artist: "Nick Drake",
      album: "Pink Moon",
      durationMs: 121000,
      sourceUrl: "https://example.com/pink-moon",
      artworkUrl: null,
      explicit: false,
      releaseDate: "1972-01-01T00:00:00Z",
      primaryGenreName: "Singer/Songwriter"
    }];
  },
  async lookupTrack() {
    return null;
  }
};

describe("track verification", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const resultFor = (title: string, album: string, sourceId = title) => ({
    source: "itunes" as const,
    sourceId,
    title,
    artist: "Joy Division",
    album,
    durationMs: 200000,
    sourceUrl: null,
    artworkUrl: null,
    explicit: false,
    releaseDate: null,
    primaryGenreName: "Alternative"
  });
  const providerReturning = (...results: ReturnType<typeof resultFor>[]): MusicMetadataProvider => ({
    name: "itunes",
    async searchTrack() {
      return results;
    },
    async lookupTrack() {
      return null;
    }
  });

  it("keeps unrequested live and remix recordings below auto-accept", () => {
    const query = { artist: "Joy Division", title: "Disorder" };
    for (const title of ["Disorder (Live at Preston)", "Disorder [Hardfloor Remix]"]) {
      expect(scoreTrackMatch(query, resultFor(title, "Unknown Pleasures"))).toBeLessThan(verificationPolicy.autoAcceptScore);
    }
    expect(scoreTrackMatch(query, resultFor("Disorder", "Live in Concert"))).toBeLessThan(verificationPolicy.autoAcceptScore);
  });

  it("still auto-accepts live or remix recordings the request asked for", () => {
    expect(scoreTrackMatch(
      { artist: "Joy Division", title: "Disorder (Live)" },
      resultFor("Disorder (Live at Preston)", "Preston 28 February 1980")
    )).toBeGreaterThanOrEqual(verificationPolicy.autoAcceptScore);
    expect(scoreTrackMatch(
      { artist: "Joy Division", title: "Disorder", intentText: "add a live version of Disorder" },
      resultFor("Disorder (Live)", "Preston")
    )).toBeGreaterThanOrEqual(verificationPolicy.autoAcceptScore);
  });

  it("does not let a title containing 'Live' excuse a live recording", () => {
    const query = { artist: "Joy Division", title: "Live Forever" };
    expect(scoreTrackMatch(query, resultFor("Live Forever", "Definitely Maybe"))).toBeGreaterThanOrEqual(verificationPolicy.autoAcceptScore);
    expect(scoreTrackMatch(query, resultFor("Live Forever (Live in Paris)", "Definitely Maybe"))).toBeLessThan(verificationPolicy.autoAcceptScore);
  });

  it("does not penalize remaster and edition tags", () => {
    const query = { artist: "Joy Division", title: "Disorder" };
    for (const [title, album] of [
      ["Disorder (2007 Remaster)", "Unknown Pleasures (Deluxe Edition)"],
      ["Disorder", "Disorder - Single"],
      ["Disorder (Radio Edit)", "Substance (Collector's Edition)"]
    ]) {
      expect(scoreTrackMatch(query, resultFor(title, album))).toBeGreaterThanOrEqual(verificationPolicy.autoAcceptScore);
    }
  });

  it("verifies the studio cut even when a live or remix cut is returned first", async () => {
    const outcome = await verifyTrack(
      { artist: "Joy Division", title: "Disorder" },
      undefined,
      providerReturning(
        resultFor("Disorder (Live)", "Live at the Hacienda", "live"),
        resultFor("Disorder (Remix)", "Remixes", "remix"),
        resultFor("Disorder", "Unknown Pleasures", "studio")
      )
    );

    expect(outcome.status).toBe("verified");
    if (outcome.status === "verified") {
      expect(outcome.track.sourceId).toBe("studio");
    }
  });

  it("sends a lone unrequested live cut to review instead of auto-accepting", async () => {
    const outcome = await verifyTrack(
      { artist: "Joy Division", title: "Disorder" },
      undefined,
      providerReturning(resultFor("Disorder (Live)", "Live at the Hacienda"))
    );

    expect(outcome.status).toBe("rejected");
  });

  it("treats a model-guessed album as a soft hint but a user album as strict", async () => {
    const compilation = providerReturning(resultFor("Disorder", "Substance"));

    const soft = await verifyTrack(
      { artist: "Joy Division", title: "Disorder", preferredAlbum: "Unknown Pleasures" },
      undefined,
      compilation
    );
    expect(soft.status).toBe("verified");

    const strict = await verifyTrack(
      { artist: "Joy Division", title: "Disorder", album: "Unknown Pleasures" },
      undefined,
      compilation
    );
    expect(strict.status).toBe("rejected");
  });

  it("scores exact artist and title matches high enough to auto-accept", () => {
    const score = scoreTrackMatch(
      { artist: "Nick Drake", title: "Pink Moon" },
      {
        source: "itunes",
        sourceId: "123",
        title: "Pink Moon",
        artist: "Nick Drake",
        album: "Pink Moon",
        durationMs: 121000,
        sourceUrl: null,
        artworkUrl: null,
        explicit: false,
        releaseDate: null,
        primaryGenreName: "Singer/Songwriter"
      }
    );

    expect(score).toBeGreaterThanOrEqual(verificationPolicy.autoAcceptScore);
  });

  it("scores remastered title variants high enough when artist and album match", () => {
    const score = scoreTrackMatch(
      { artist: "The Clash", title: "White Riot", album: "The Clash" },
      {
        source: "itunes",
        sourceId: "clash-1",
        title: "White Riot (2013 Remastered)",
        artist: "The Clash",
        album: "The Clash (2013 Remastered)",
        durationMs: 119000,
        sourceUrl: null,
        artworkUrl: null,
        explicit: false,
        releaseDate: null,
        primaryGenreName: "Punk"
      }
    );

    expect(score).toBeGreaterThanOrEqual(verificationPolicy.autoAcceptScore);
  });

  it("scores leading-article artist variants as high confidence", () => {
    const score = scoreTrackMatch(
      { artist: "Charlie Daniels Band", title: "The Devil Went Down to Georgia" },
      {
        source: "itunes",
        sourceId: "charlie-1",
        title: "The Devil Went Down to Georgia",
        artist: "The Charlie Daniels Band",
        album: "Million Mile Reflections",
        durationMs: 215000,
        sourceUrl: null,
        artworkUrl: null,
        explicit: false,
        releaseDate: null,
        primaryGenreName: "Country"
      }
    );

    expect(score).toBeGreaterThanOrEqual(verificationPolicy.autoAcceptScore);
  });

  it("scores leading-article title variants as high confidence", () => {
    const score = scoreTrackMatch(
      { artist: "My Life with the Thrill Kill Kult", title: "Days of Swine and Roses" },
      {
        source: "itunes",
        sourceId: "tkk-1",
        title: "The Days of Swine & Roses",
        artist: "My Life with the Thrill Kill Kult",
        album: "Confessions of a Knife",
        durationMs: 247000,
        sourceUrl: null,
        artworkUrl: null,
        explicit: false,
        releaseDate: null,
        primaryGenreName: "Industrial"
      }
    );

    expect(score).toBeGreaterThanOrEqual(verificationPolicy.autoAcceptScore);
  });

  it("scores leading-article album variants as high confidence", () => {
    const score = scoreTrackMatch(
      { artist: "Nick Drake", title: "Pink Moon", album: "Pink Moon" },
      {
        source: "itunes",
        sourceId: "nick-2",
        title: "Pink Moon",
        artist: "Nick Drake",
        album: "The Pink Moon",
        durationMs: 121000,
        sourceUrl: null,
        artworkUrl: null,
        explicit: false,
        releaseDate: null,
        primaryGenreName: "Singer/Songwriter"
      }
    );

    expect(score).toBeGreaterThanOrEqual(verificationPolicy.autoAcceptScore);
  });

  it("scores backing-band artist variants as plausible but not high without stronger album evidence", () => {
    const score = scoreTrackMatch(
      { artist: "Ralph Stanley", title: "Man of Constant Sorrow" },
      {
        source: "itunes",
        sourceId: "ralph-1",
        title: "Man of Constant Sorrow",
        artist: "Ralph Stanley & The Clinch Mountain Boys",
        album: "Ralph Stanley & The Clinch Mountain Boys 1971-1973",
        durationMs: 170000,
        sourceUrl: null,
        artworkUrl: null,
        explicit: false,
        releaseDate: null,
        primaryGenreName: "Bluegrass"
      }
    );

    expect(score).toBeGreaterThanOrEqual(0.75);
    expect(score).toBeLessThan(verificationPolicy.autoAcceptScore);
  });

  it("scores backing-band artist variants as high when album evidence also matches", () => {
    const score = scoreTrackMatch(
      { artist: "Ralph Stanley", title: "Man of Constant Sorrow", album: "Man of Constant Sorrow" },
      {
        source: "itunes",
        sourceId: "ralph-2",
        title: "Man of Constant Sorrow",
        artist: "Ralph Stanley & The Clinch Mountain Boys",
        album: "Man of Constant Sorrow",
        durationMs: 170000,
        sourceUrl: null,
        artworkUrl: null,
        explicit: false,
        releaseDate: null,
        primaryGenreName: "Bluegrass"
      }
    );

    expect(score).toBeGreaterThanOrEqual(verificationPolicy.autoAcceptScore);
  });

  it("does not treat a coincidental word inside a longer joined artist name as a backing-band match", () => {
    const score = scoreTrackMatch(
      { artist: "Ministry", title: "Just Like You" },
      {
        source: "itunes",
        sourceId: "gospel-ministry-1",
        title: "Just Like You (feat. Vaughan Phoenix)",
        artist: "Bishop Paul S. Morton & The Full Gospel Ministry of Worship",
        album: "A Month of Sundays",
        durationMs: 280000,
        sourceUrl: null,
        artworkUrl: null,
        explicit: false,
        releaseDate: null,
        primaryGenreName: "Gospel"
      }
    );

    expect(score).toBeLessThan(verificationPolicy.ambiguousScore);
  });

  it("keeps tribute and karaoke matches below auto-accept confidence", () => {
    const score = scoreTrackMatch(
      { artist: "Nick Drake", title: "Pink Moon", album: "Pink Moon" },
      {
        source: "itunes",
        sourceId: "tribute-1",
        title: "Pink Moon (Karaoke Version)",
        artist: "Nick Drake Tribute",
        album: "Pink Moon Tribute",
        durationMs: 121000,
        sourceUrl: null,
        artworkUrl: null,
        explicit: false,
        releaseDate: null,
        primaryGenreName: "Singer/Songwriter"
      }
    );

    expect(score).toBeLessThan(verificationPolicy.ambiguousScore);
  });

  it("returns verified provider metadata instead of candidate claims", async () => {
    const outcome = await verifyTrack(
      { artist: "Nick Drake", title: "Pink Moon" },
      {
        artist: "Nick Drake",
        title: "Pink Moon",
        album: null,
        reason: "Fits the fragile mood.",
        vibeTags: ["haunted folk"],
        expectedFitNotes: "Short and spectral.",
        energy: 2
      },
      provider
    );

    expect(outcome.status).toBe("verified");
    if (outcome.status === "verified") {
      expect(outcome.track.durationMs).toBe(121000);
      expect(outcome.track.source).toBe("itunes");
      expect(outcome.track.verified).toBe(true);
      expect(outcome.track.fitNotes).toBe("Short and spectral.");
    }
  });

  it("can exclude the exact current recording when verifying a same-song replacement", async () => {
    const dualProvider: MusicMetadataProvider = {
      name: "itunes",
      async searchTrack() {
        return [
          {
            source: "itunes",
            sourceId: "old",
            title: "Blue Monday",
            artist: "New Order",
            album: "iTunes Originals",
            durationMs: 450000,
            sourceUrl: null,
            artworkUrl: null,
            explicit: false,
            releaseDate: null,
            primaryGenreName: "Alternative"
          },
          {
            source: "itunes",
            sourceId: "new",
            title: "Blue Monday",
            artist: "New Order",
            album: "Substance",
            durationMs: 450000,
            sourceUrl: null,
            artworkUrl: null,
            explicit: false,
            releaseDate: null,
            primaryGenreName: "Alternative"
          }
        ];
      },
      async lookupTrack() {
        return null;
      }
    };

    const outcome = await verifyTrack(
      { artist: "New Order", title: "Blue Monday" },
      undefined,
      dualProvider,
      {
        excludeSourceIdentity: {
          source: "itunes",
          sourceId: "old"
        }
      }
    );

    expect(outcome.status).toBe("verified");
    if (outcome.status === "verified") {
      expect(outcome.track.sourceId).toBe("new");
      expect(outcome.track.album).toBe("Substance");
    }
  });

  it("rejects ambiguous or nonexistent matches", async () => {
    const emptyProvider: MusicMetadataProvider = {
      name: "itunes",
      async searchTrack() {
        return [];
      },
      async lookupTrack() {
        return null;
      }
    };
    const outcome = await verifyTrack({ artist: "Fake Artist", title: "Fake Song" }, undefined, emptyProvider);

    expect(outcome.status).toBe("rejected");
  });

  it("falls back to a second metadata provider", async () => {
    const emptyProvider: MusicMetadataProvider = {
      name: "itunes",
      async searchTrack() {
        return [];
      },
      async lookupTrack() {
        return null;
      }
    };
    const fallbackProvider: MusicMetadataProvider = {
      name: "musicbrainz",
      async searchTrack() {
        return [{
          source: "musicbrainz",
          sourceId: "mb-1",
          title: "Carcass",
          artist: "Siouxsie and the Banshees",
          album: "The Scream",
          durationMs: 228000,
          sourceUrl: "https://musicbrainz.org/recording/mb-1",
          artworkUrl: null,
          explicit: null,
          releaseDate: "1978",
          primaryGenreName: "post-punk"
        }];
      },
      async lookupTrack() {
        return null;
      }
    };

    const outcome = await verifyTrack(
      { artist: "Siouxsie and The Banshees", title: "Carcass", album: "The Scream" },
      undefined,
      [emptyProvider, fallbackProvider]
    );

    expect(outcome.status).toBe("verified");
    if (outcome.status === "verified") {
      expect(outcome.track.source).toBe("musicbrainz");
      expect(outcome.track.verificationConfidence).toBe("high");
    }
  });

  it("does not call fallback providers after a high-confidence first match", async () => {
    let fallbackCalls = 0;
    const fallbackProvider: MusicMetadataProvider = {
      name: "musicbrainz",
      async searchTrack() {
        fallbackCalls += 1;
        return [];
      },
      async lookupTrack() {
        return null;
      }
    };

    const outcome = await verifyTrack(
      { artist: "Nick Drake", title: "Pink Moon", album: "Pink Moon" },
      undefined,
      [provider, fallbackProvider]
    );

    expect(outcome.status).toBe("verified");
    expect(fallbackCalls).toBe(0);
  });

  it("continues to fallback providers when a high-confidence match misses the requested album", async () => {
    let fallbackCalls = 0;
    const remixProvider: MusicMetadataProvider = {
      name: "itunes",
      async searchTrack() {
        return [{
          source: "itunes",
          sourceId: "vision-remix",
          title: "Vision Thing",
          artist: "The Sisters of Mercy",
          album: "Some Girls Wander by Mistake",
          durationMs: 438000,
          sourceUrl: "https://example.com/vision-remix",
          artworkUrl: null,
          explicit: false,
          releaseDate: null,
          primaryGenreName: "Rock"
        }];
      },
      async lookupTrack() {
        return null;
      }
    };
    const albumProvider: MusicMetadataProvider = {
      name: "musicbrainz",
      async searchTrack() {
        fallbackCalls += 1;
        return [{
          source: "musicbrainz",
          sourceId: "vision-album",
          title: "Vision Thing",
          artist: "The Sisters of Mercy",
          album: "Vision Thing",
          durationMs: 275000,
          sourceUrl: "https://example.com/vision-album",
          artworkUrl: null,
          explicit: false,
          releaseDate: "1990",
          primaryGenreName: "Rock"
        }];
      },
      async lookupTrack() {
        return null;
      }
    };

    const outcome = await verifyTrack(
      { artist: "The Sisters of Mercy", title: "Vision Thing", album: "Vision Thing" },
      undefined,
      [remixProvider, albumProvider]
    );

    expect(fallbackCalls).toBe(1);
    expect(outcome.status).toBe("verified");
    if (outcome.status === "verified") {
      expect(outcome.track.sourceId).toBe("vision-album");
      expect(outcome.track.album).toBe("Vision Thing");
    }
  });

  it("rejects a high-confidence title and artist match when the requested album does not match", async () => {
    const wrongAlbumProvider: MusicMetadataProvider = {
      name: "itunes",
      async searchTrack() {
        return [{
          source: "itunes",
          sourceId: "vision-remix",
          title: "Vision Thing",
          artist: "The Sisters of Mercy",
          album: "Some Girls Wander by Mistake",
          durationMs: 438000,
          sourceUrl: "https://example.com/vision-remix",
          artworkUrl: null,
          explicit: false,
          releaseDate: null,
          primaryGenreName: "Rock"
        }];
      },
      async lookupTrack() {
        return null;
      }
    };

    const outcome = await verifyTrack(
      { artist: "The Sisters of Mercy", title: "Vision Thing", album: "Vision Thing" },
      undefined,
      wrongAlbumProvider
    );

    expect(outcome.status).toBe("rejected");
    if (outcome.status === "rejected") {
      expect(outcome.rejected.reason).toContain("requested album");
      expect(outcome.rejected.attemptedMatches?.[0]).toMatchObject({
        sourceId: "vision-remix",
        album: "Some Girls Wander by Mistake"
      });
    }
  });

  it("auto-accepts a high-confidence match when close alternatives are equivalent versions", async () => {
    const charlieProvider: MusicMetadataProvider = {
      name: "itunes",
      async searchTrack() {
        return [
          {
            source: "itunes",
            sourceId: "charlie-1",
            title: "The Devil Went Down to Georgia",
            artist: "The Charlie Daniels Band",
            album: "Million Mile Reflections",
            durationMs: 215000,
            sourceUrl: "https://example.com/charlie-1",
            artworkUrl: null,
            explicit: false,
            releaseDate: null,
            primaryGenreName: "Country"
          },
          {
            source: "itunes",
            sourceId: "charlie-2",
            title: "The Devil Went Down to Georgia",
            artist: "The Charlie Daniels Band",
            album: "A Decade of Hits",
            durationMs: 215000,
            sourceUrl: "https://example.com/charlie-2",
            artworkUrl: null,
            explicit: false,
            releaseDate: null,
            primaryGenreName: "Country"
          }
        ];
      },
      async lookupTrack() {
        return null;
      }
    };

    const outcome = await verifyTrack(
      { artist: "Charlie Daniels Band", title: "The Devil Went Down to Georgia" },
      undefined,
      charlieProvider
    );

    expect(outcome.status).toBe("verified");
  });

  it("keeps high-scoring close distinct alternatives in manual review", async () => {
    const closeAlternativeProvider: MusicMetadataProvider = {
      name: "itunes",
      async searchTrack() {
        return [
          {
            source: "itunes",
            sourceId: "nick-1",
            title: "Pink Moon",
            artist: "Nick Drake",
            album: "Pink Moon",
            durationMs: 121000,
            sourceUrl: "https://example.com/nick",
            artworkUrl: null,
            explicit: false,
            releaseDate: null,
            primaryGenreName: "Singer/Songwriter"
          },
          {
            source: "musicbrainz",
            sourceId: "ensemble-1",
            title: "Pink Moon",
            artist: "Nick Drake Ensemble",
            album: "Pink Moon",
            durationMs: 121000,
            sourceUrl: "https://example.com/ensemble",
            artworkUrl: null,
            explicit: false,
            releaseDate: null,
            primaryGenreName: "Singer/Songwriter"
          }
        ];
      },
      async lookupTrack() {
        return null;
      }
    };

    const outcome = await verifyTrack(
      { artist: "Nick Drake", title: "Pink Moon", album: "Pink Moon" },
      undefined,
      closeAlternativeProvider
    );

    expect(outcome.status).toBe("rejected");
    if (outcome.status === "rejected") {
      expect(outcome.rejected.reason).toContain("ambiguous");
    }
  });

  it("includes scored provider candidates when a match needs review", async () => {
    const ambiguousProvider: MusicMetadataProvider = {
      name: "itunes",
      async searchTrack() {
        return [{
          source: "itunes",
          sourceId: "maybe-1",
          title: "Pink Moon Live",
          artist: "Nick Drake Tribute",
          album: "A Tribute",
          durationMs: 121000,
          sourceUrl: "https://example.com/maybe",
          artworkUrl: null,
          explicit: false,
          releaseDate: null,
          primaryGenreName: "Singer/Songwriter"
        }];
      },
      async lookupTrack() {
        return null;
      }
    };

    const outcome = await verifyTrack({ artist: "Nick Drake", title: "Pink Moon" }, undefined, ambiguousProvider);

    expect(outcome.status).toBe("rejected");
    if (outcome.status === "rejected") {
      expect(outcome.rejected.attemptedMatches?.[0]).toMatchObject({
        sourceId: "maybe-1",
        source: "itunes",
        confidence: expect.any(String),
        score: expect.any(Number)
      });
    }
  });

  it("can verify a title-only request when one provider match is clearly best", async () => {
    const titleOnlyProvider: MusicMetadataProvider = {
      name: "itunes",
      async searchTrack() {
        return [
          {
            source: "itunes",
            sourceId: "bjork-1",
            title: "Army of Me",
            artist: "Bjork",
            album: "Post",
            durationMs: 220000,
            sourceUrl: "https://example.com/bjork",
            artworkUrl: null,
            explicit: false,
            releaseDate: null,
            primaryGenreName: "Alternative"
          },
          {
            source: "itunes",
            sourceId: "bjork-live-1",
            title: "Army of Me (Live)",
            artist: "Bjork",
            album: "Telegram",
            durationMs: 240000,
            sourceUrl: "https://example.com/bjork-live",
            artworkUrl: null,
            explicit: false,
            releaseDate: null,
            primaryGenreName: "Alternative"
          }
        ];
      },
      async lookupTrack() {
        return null;
      }
    };

    const outcome = await verifyTrack({ artist: "", title: "Army of Me" }, undefined, titleOnlyProvider);

    expect(outcome.status).toBe("verified");
    if (outcome.status === "verified") {
      expect(outcome.track.artist).toBe("Bjork");
      expect(outcome.track.title).toBe("Army of Me");
    }
  });

  it("accepts a single reviewed provider match after pruning obvious non-matches", async () => {
    vi.mocked(reviewAttemptedMatchesWithLLM).mockResolvedValueOnce({
      attemptedMatches: [{
        sourceId: "nick-1",
        title: "Pink Moon",
        artist: "Nick Drake",
        album: "Pink Moon",
        durationMs: 121000,
        runtime: "2:01",
        source: "itunes",
        sourceUrl: "https://example.com/nick",
        isRecommended: true,
        recommendationReason: "Closest clean original release.",
        score: 0.83,
        confidence: "medium"
      }],
      prunedMatchCount: 1,
      reviewSummary: "Filtered out the ensemble false positive.",
      llmReviewed: true
    });

    const closeAlternativeProvider: MusicMetadataProvider = {
      name: "itunes",
      async searchTrack() {
        return [
          {
            source: "itunes",
            sourceId: "nick-1",
            title: "Pink Moon",
            artist: "Nick Drake",
            album: "Pink Moon",
            durationMs: 121000,
            sourceUrl: "https://example.com/nick",
            artworkUrl: null,
            explicit: false,
            releaseDate: null,
            primaryGenreName: "Singer/Songwriter"
          },
          {
            source: "musicbrainz",
            sourceId: "ensemble-1",
            title: "Pink Moon",
            artist: "Nick Drake Ensemble",
            album: "Pink Moon",
            durationMs: 121000,
            sourceUrl: "https://example.com/ensemble",
            artworkUrl: null,
            explicit: false,
            releaseDate: null,
            primaryGenreName: "Singer/Songwriter"
          }
        ];
      },
      async lookupTrack() {
        return null;
      }
    };

    const outcome = await verifyTrack(
      { artist: "Nick Drake", title: "Pink Moon", album: "Pink Moon" },
      undefined,
      closeAlternativeProvider
    );

    expect(outcome.status).toBe("verified");
    if (outcome.status === "verified") {
      expect(outcome.track.sourceId).toBe("nick-1");
      expect(outcome.track.verificationNote).toContain("pruning obvious non-matches");
    }
  });

  it("recovers seed lines entered as title dash artist", async () => {
    const swappedProvider: MusicMetadataProvider = {
      name: "itunes",
      async searchTrack(query) {
        if (query.artist === "Bon Jovi" && query.title === "You Give Love a Bad Name") {
          return [{
            source: "itunes",
            sourceId: "bon-jovi-1",
            title: "You Give Love a Bad Name",
            artist: "Bon Jovi",
            album: "Slippery When Wet",
            durationMs: 223000,
            sourceUrl: "https://example.com/bon-jovi",
            artworkUrl: null,
            explicit: false,
            releaseDate: "1986-01-01T00:00:00Z",
            primaryGenreName: "Rock"
          }];
        }
        return [];
      },
      async lookupTrack() {
        return null;
      }
    };

    const outcome = await verifyTrack(
      { title: "Bon Jovi", artist: "You Give Love a Bad Name" },
      undefined,
      swappedProvider
    );

    expect(outcome.status).toBe("verified");
    if (outcome.status === "verified") {
      expect(outcome.track.artist).toBe("Bon Jovi");
      expect(outcome.track.title).toBe("You Give Love a Bad Name");
      expect(outcome.track.verificationNote).toContain("swapping");
    }
  });

  it("aggregates attempted matches from swapped-field fallback rejection", async () => {
    const fallbackProvider: MusicMetadataProvider = {
      name: "itunes",
      async searchTrack(query) {
        if (query.artist === "Alpha" && query.title === "Beta") {
          return [{
            source: "itunes",
            sourceId: "first-attempt",
            title: "Beta Live",
            artist: "Alpha Tribute",
            album: null,
            durationMs: 180000,
            sourceUrl: null,
            artworkUrl: null,
            explicit: false,
            releaseDate: null,
            primaryGenreName: null
          }];
        }
        return [{
          source: "itunes",
          sourceId: "swapped-attempt",
          title: "Alpha Live",
          artist: "Beta Tribute",
          album: null,
          durationMs: 180000,
          sourceUrl: null,
          artworkUrl: null,
          explicit: false,
          releaseDate: null,
          primaryGenreName: null
        }];
      },
      async lookupTrack() {
        return null;
      }
    };

    const outcome = await verifyTrack({ artist: "Alpha", title: "Beta" }, undefined, fallbackProvider);

    expect(outcome.status).toBe("rejected");
    if (outcome.status === "rejected") {
      expect(outcome.rejected.attemptedMatches?.map((match) => match.sourceId)).toEqual([
        "first-attempt",
        "swapped-attempt"
      ]);
    }
  });

  it("surfaces iTunes rate limits as metadata provider errors", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response("Too Many Requests", { status: 429 });

    try {
      await expect(new ItunesProvider().searchTrack({ artist: "A", title: "B" }))
        .rejects.toMatchObject({ provider: "itunes", status: 429 });
      await expect(new ItunesProvider().searchTrack({ artist: "A", title: "B" }))
        .rejects.toBeInstanceOf(MetadataProviderError);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("verifies track batches with bounded concurrency of 3 while preserving query order", async () => {
    let inFlight = 0;
    let peakInFlight = 0;
    const provider: MusicMetadataProvider = {
      name: "itunes",
      async searchTrack(query) {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, query.title === "Song 1" ? 25 : 5));
        inFlight -= 1;
        return [{
          source: "itunes",
          sourceId: `id-${query.title}`,
          title: query.title,
          artist: query.artist,
          album: "Album",
          durationMs: 180000,
          sourceUrl: null,
          artworkUrl: null,
          explicit: false,
          releaseDate: null,
          primaryGenreName: "Rock"
        }];
      },
      async lookupTrack() {
        return null;
      }
    };

    const queries = [1, 2, 3, 4, 5].map((index) => ({
      artist: `Artist ${index}`,
      title: `Song ${index}`
    }));

    const batch = await verifyTracks(queries, provider);

    expect(peakInFlight).toBe(3);
    expect(batch.verified.map((track) => track.title)).toEqual([
      "Song 1",
      "Song 2",
      "Song 3",
      "Song 4",
      "Song 5"
    ]);
  });
});
