import {
  alternateRecordingKinds,
  hasDiscouragedVersionTerms,
  normalizeArtist,
  normalizeText,
  tokenOverlapScore
} from "@/lib/shared/normalize";
import { albumsEquivalent, compareTitles } from "@/lib/shared/matchSemantics";
import { verificationPolicy, type MatchConfidence } from "@/lib/music/verificationPolicy";
import type { TrackSearchQuery, TrackSearchResult } from "@/lib/music/providers/providerTypes";

export type ScoredMatch = TrackSearchResult & {
  score: number;
  confidence: MatchConfidence;
};

export type ArtistMatchKind = "exact" | "backing-band" | "overlap" | "weak";

function normalizeForJoinerCheck(value: string): string {
  return normalizeText(value)
    .replace(/\b(?:feat|featuring|ft)\b\.?/g, " ")
    .replace(/^the\s+/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function hasBackingBandRelationship(queryArtist: string, resultArtist: string): boolean {
  const normalizedQuery = normalizeForJoinerCheck(queryArtist);
  const normalizedResult = normalizeForJoinerCheck(resultArtist);
  if (!normalizedQuery || !normalizedResult) {
    return false;
  }

  if (
    normalizedResult.startsWith(`${normalizedQuery} and `) ||
    normalizedResult.startsWith(`${normalizedQuery} with `)
  ) {
    return true;
  }

  const segments = normalizedResult
    .split(/\s+(?:and|with)\s+/)
    .map((segment) => segment.replace(/^the\s+/, "").trim())
    .filter(Boolean);
  return segments.length >= 2 && segments.includes(normalizedQuery);
}

export function artistMatchKind(queryArtist: string, resultArtist: string): ArtistMatchKind {
  const normalizedQuery = normalizeArtist(queryArtist);
  const normalizedResult = normalizeArtist(resultArtist);

  if (normalizedQuery && normalizedQuery === normalizedResult) {
    return "exact";
  }
  if (hasBackingBandRelationship(queryArtist, resultArtist)) {
    return "backing-band";
  }
  if (tokenOverlapScore(normalizedQuery, normalizedResult) >= 0.5) {
    return "overlap";
  }
  return "weak";
}

function artistScoreFor(kind: ArtistMatchKind, queryArtist: string, resultArtist: string): number {
  if (kind === "exact") {
    return 1;
  }
  if (kind === "backing-band") {
    return 0.72;
  }
  return tokenOverlapScore(normalizeArtist(queryArtist), normalizeArtist(resultArtist));
}

function hasRiskyAttribution(result: TrackSearchResult): boolean {
  return hasDiscouragedVersionTerms(result.artist) ||
    hasDiscouragedVersionTerms(result.title) ||
    hasDiscouragedVersionTerms(result.album ?? "");
}

/**
 * Alternate-recording markers on the result that the query never asked for. A marker
 * counts as asked-for only as many times as the query mentions it, so a studio title
 * like "Live Forever" does not excuse "Live Forever (Live in Paris)".
 */
export function unsolicitedAlternateKinds(query: TrackSearchQuery, result: TrackSearchResult): string[] {
  const requestedCounts = new Map<string, number>();
  for (const kind of alternateRecordingKinds(query.title, query.album, query.preferredAlbum, query.intentText)) {
    requestedCounts.set(kind, (requestedCounts.get(kind) ?? 0) + 1);
  }
  const seenCounts = new Map<string, number>();
  const unsolicited: string[] = [];
  for (const kind of alternateRecordingKinds(result.title, result.album)) {
    const seen = (seenCounts.get(kind) ?? 0) + 1;
    seenCounts.set(kind, seen);
    if (seen > (requestedCounts.get(kind) ?? 0)) {
      unsolicited.push(kind);
    }
  }
  return unsolicited;
}

export function scoreTrackMatch(query: TrackSearchQuery, result: TrackSearchResult): number {
  const titleComparison = compareTitles(query.title, result.title);
  const exactTitle = titleComparison.exact ? 1 : 0;
  const looseTitle = titleComparison.loose ? 0.99 : 0;
  const versionlessTitle = titleComparison.versionless ? 0.96 : 0;
  const hasArtistQuery = normalizeArtist(query.artist).length > 0;
  const artistKind = hasArtistQuery ? artistMatchKind(query.artist, result.artist) : "weak";
  const titleScore = Math.max(exactTitle, looseTitle, versionlessTitle, tokenOverlapScore(query.title, result.title));
  const artistScore = hasArtistQuery ? artistScoreFor(artistKind, query.artist, result.artist) : 0.6;
  const targetAlbum = query.album ?? query.preferredAlbum ?? null;
  const albumOverlap = targetAlbum && result.album ? tokenOverlapScore(targetAlbum, result.album) : null;
  // A wrong model-guessed album must never score worse than having no album hint.
  const albumScore = albumOverlap == null
    ? 0.55
    : query.album ? albumOverlap : Math.max(0.55, albumOverlap);
  const albumBoost = targetAlbum && result.album && albumsEquivalent(targetAlbum, result.album) ? 0.06 : 0;
  const alternateRecording = unsolicitedAlternateKinds(query, result).length > 0;
  const canonicalBoost = !alternateRecording && (exactTitle || looseTitle > 0) && artistKind === "exact" ? 0.03 : 0;
  const backingBandBoost = (exactTitle || looseTitle > 0) && artistKind === "backing-band" ? 0.02 : 0;
  const versionPenalty = hasRiskyAttribution(result) ? 0.18 : alternateRecording ? 0.25 : 0;
  const providerBoost = result.source === "musicbrainz" && (query.album ?? query.preferredAlbum) ? 0.02 : 0;
  const score = hasArtistQuery
    ? titleScore * 0.5 + artistScore * 0.38 + albumScore * 0.1 + albumBoost + canonicalBoost + backingBandBoost + providerBoost - versionPenalty
    : titleScore * 0.82 + albumScore * 0.12 + albumBoost + providerBoost - versionPenalty;

  return Math.max(0, Math.min(1, score));
}

export function rankMatches(query: TrackSearchQuery, results: TrackSearchResult[]): ScoredMatch[] {
  return results
    .map((result) => {
      const score = scoreTrackMatch(query, result);
      return { ...result, score, confidence: verificationPolicy.confidenceForScore(score) };
    })
    .sort((a, b) => b.score - a.score);
}
