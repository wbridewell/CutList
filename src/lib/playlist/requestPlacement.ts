import { titlesEquivalent } from "@/lib/shared/matchSemantics";
import { normalizeText } from "@/lib/shared/normalize";
import { parseDeclaredTrackPlacement, parseReplacementIntent } from "@/lib/playlist/requestLexing";
import type { BoundNamedTrack, BoundTrackPlacement, DeclaredTrackPlacement, PlaylistState } from "@/types/playlist";

const ORDINAL_WORDS: Record<string, number> = {
  first: 1, opening: 1, opener: 1, second: 2, third: 3, fourth: 4, fifth: 5,
  sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10
};

// "the first song", "the last track", "track 2", "song #3" -> zero-based playlist index.
function ordinalTrackIndex(query: string, trackCount: number): number | null {
  const text = query.trim().toLowerCase();
  const word = text.match(/^(?:the\s+)?(first|opening|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|last|final|closing)\s+(?:song|track)$/)?.[1]
    ?? text.match(/^the\s+(opener|closer)$/)?.[1];
  if (word) {
    if (/^(?:last|final|closing|closer)$/.test(word)) {
      return trackCount > 0 ? trackCount - 1 : null;
    }
    const position = ORDINAL_WORDS[word];
    return position != null && position <= trackCount ? position - 1 : null;
  }
  const numeric = text.match(/^(?:song|track)\s+(?:number\s+|no\.?\s*|#)?(\d{1,3})$/)?.[1];
  if (numeric) {
    const position = Number.parseInt(numeric, 10);
    return position >= 1 && position <= trackCount ? position - 1 : null;
  }
  return null;
}

export function resolveNamedTrack(playlist: PlaylistState, query: string): BoundNamedTrack {
  const exactIdMatch = playlist.tracks.find((track) => track.id === query);
  if (exactIdMatch) {
    return {
      query,
      trackId: exactIdMatch.id,
      title: exactIdMatch.title,
      artist: exactIdMatch.artist,
      resolution: "exact"
    };
  }

  const ordinalIndex = ordinalTrackIndex(query, playlist.tracks.length);
  if (ordinalIndex != null) {
    const track = playlist.tracks[ordinalIndex];
    return {
      query,
      trackId: track.id,
      title: track.title,
      artist: track.artist,
      resolution: "exact"
    };
  }

  const normalizedQuery = normalizeText(query);
  const exactMatches = playlist.tracks.filter((track) => {
    const titleMatch = titlesEquivalent(query, track.title);
    const artist = normalizeText(track.artist);
    const combo = normalizeText(`${track.artist} ${track.title}`);
    const dashed = normalizeText(`${track.artist} - ${track.title}`);
    return titleMatch || normalizedQuery === combo || normalizedQuery === dashed || normalizedQuery === artist;
  });
  if (exactMatches.length === 1) {
    const track = exactMatches[0];
    return {
      query,
      trackId: track.id,
      title: track.title,
      artist: track.artist,
      resolution: "exact"
    };
  }

  const queryTokens = normalizedQuery.split(" ").filter(Boolean);
  const fuzzyMatches = playlist.tracks.filter((track) => {
    const haystack = normalizeText(`${track.artist} ${track.title}`);
    return queryTokens.every((token) => haystack.includes(token));
  });
  if (fuzzyMatches.length === 1) {
    const track = fuzzyMatches[0];
    return {
      query,
      trackId: track.id,
      title: track.title,
      artist: track.artist,
      resolution: "fuzzy"
    };
  }
  if (exactMatches.length > 1 || fuzzyMatches.length > 1) {
    return {
      query,
      trackId: null,
      title: null,
      artist: null,
      resolution: "ambiguous"
    };
  }
  return {
    query,
    trackId: null,
    title: null,
    artist: null,
    resolution: "unresolved"
  };
}

export function detectDeclaredTrackPlacement(userMessage: string): DeclaredTrackPlacement | null {
  return parseDeclaredTrackPlacement(userMessage);
}

export function detectCanonicalReplacementTargetQuery(
  playlist: PlaylistState,
  userMessage: string
): string | null {
  const replacementIntent = parseReplacementIntent(userMessage);
  if (replacementIntent?.mode !== "canonical_version") {
    return null;
  }

  if (replacementIntent.targetQuery) {
    return replacementIntent.targetQuery;
  }

  const candidates = playlist.tracks.filter((track) => {
    const title = normalizeText(track.title);
    const combo = normalizeText(`${track.artist} ${track.title}`);
    const message = normalizeText(userMessage);
    return message.includes(title) || message.includes(combo);
  });

  return candidates.length === 1 ? candidates[0].title : null;
}

export function bindDeclaredTrackPlacement(
  playlist: PlaylistState,
  placement: DeclaredTrackPlacement | null
): BoundTrackPlacement | null {
  if (!placement) {
    return null;
  }
  if (placement.mode === "append" || placement.mode === "prepend") {
    return {
      mode: placement.mode,
      anchorQuery: null,
      anchorTrackId: null,
      anchorLabel: null,
      resolution: "not_needed"
    };
  }

  if (!placement.anchorQuery) {
    return {
      mode: placement.mode,
      anchorQuery: null,
      anchorTrackId: null,
      anchorLabel: null,
      resolution: "unresolved"
    };
  }

  const match = resolveNamedTrack(playlist, placement.anchorQuery);
  return {
    mode: placement.mode,
    anchorQuery: placement.anchorQuery,
    anchorTrackId: match.trackId,
    anchorLabel: match.trackId ? `${match.artist} - ${match.title}` : null,
    resolution: match.resolution
  };
}
