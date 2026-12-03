import {
  emptyConstraintDraft,
  extractConstraintsForScope,
  type ConstraintExtractionScope
} from "@/lib/playlist/constraints/extraction";
import { parseDiscoveryRadiusOverride } from "@/lib/playlist/discoveryRadius";
import { parseExplicitRequestedTracks } from "@/lib/playlist/explicitTrackRequests";
import type { ParsedTrackLine } from "@/lib/playlist/io/textImport";
import {
  inferLexedClauseOperations,
  isPlainConversationalMessage,
  normalizeClauseText,
  parseReplacementCount,
  parseRequestedTrackCount,
  parseShapeIntentStrength,
  parseTargetTotalTrackCount,
  splitOrderedClauses
} from "@/lib/playlist/requestLexing";
import type { DiscoveryRadius, PlaylistConstraints } from "@/types/playlist";

export type DeterministicOperationKind = "analyze" | "remove" | "replace" | "add" | "reorder";
export type DeterministicShapeIntentStrength = "none" | "advisory" | "strong";

export type DeterministicClause = {
  text: string;
  sourceOrder: number;
  operations: DeterministicOperationKind[];
};

export type DeterministicOperationSignals = {
  addition: boolean;
  removal: boolean;
  replacement: boolean;
  reorder: boolean;
  analyze: boolean;
  shapeStrength: DeterministicShapeIntentStrength;
  mixedEditAndGeneration: boolean;
};

export type DeterministicRequestParse = {
  constraintUpdates: PlaylistConstraints;
  guidanceUpdates: PlaylistConstraints;
  deterministicConstraints: PlaylistConstraints;
  deterministicPersistentConstraints: PlaylistConstraints;
  deterministicRequestScopedConstraints: PlaylistConstraints;
  explicitTrackRequests: ParsedTrackLine[];
  operationSignals: DeterministicOperationSignals;
  countSignals: {
    requestedAddCount: number | null;
    replacementCount: number | null;
    targetTotalTrackCount: number | null;
  };
  scopeSignals: {
    persistent: boolean;
    requestScoped: boolean;
  };
  sequencingSignals: {
    clauses: DeterministicClause[];
  };
  cleanupSignals: {
    conversationalOnly: boolean;
    versionCleanup: boolean;
    shouldPruneExistingForConstraints: boolean;
  };
  discoveryRadiusOverride: DiscoveryRadius | null;
  matchedRules: string[];
};

function unique(values: string[] = []): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function hasConstraintCleanupLanguage(userMessage: string): boolean {
  return /\b(remove|delete|drop|cut|prune|clear)\b/i.test(userMessage) ||
    /\bcuts\b/i.test(userMessage) ||
    /\btrim\b/i.test(userMessage) ||
    /\bget rid of\b/i.test(userMessage) ||
    /\b(?:keep|let'?s keep|lets keep|make sure|make|should be|must be|need(?:s)? to be)\b/i.test(userMessage);
}

function hasExistingTrackPrunableConstraint(constraints: PlaylistConstraints): boolean {
  return constraints.maxTracksPerArtist != null ||
    constraints.maxTrackDurationMs != null ||
    constraints.minTrackDurationMs != null ||
    constraints.allowExplicit === false ||
    (constraints.excludedArtists?.length ?? 0) > 0 ||
    (constraints.noMoreFromArtists?.length ?? 0) > 0 ||
    (constraints.excludedTerms?.length ?? 0) > 0 ||
    (constraints.excludedGenres?.length ?? 0) > 0 ||
    (constraints.noMoreFromGenres?.length ?? 0) > 0 ||
    (constraints.artistLimits?.length ?? 0) > 0 ||
    (constraints.genreLimits?.length ?? 0) > 0;
}

function inferClauseOperations(clause: string): DeterministicOperationKind[] {
  return inferLexedClauseOperations(clause) as DeterministicOperationKind[];
}

function pickConstraintUpdates(constraints: PlaylistConstraints): PlaylistConstraints {
  return constraints;
}

function pickGuidanceUpdates(constraints: PlaylistConstraints): PlaylistConstraints {
  return constraints;
}

export function parseDeterministicRequest(
  userMessage: string,
  currentConstraints: PlaylistConstraints = {}
): DeterministicRequestParse {
  const normalizedMessage = normalizeClauseText(userMessage);
  const explicitTrackRequests = parseExplicitRequestedTracks(userMessage);
  const clauses = splitOrderedClauses(userMessage).map((clause) => ({
    ...clause,
    operations: inferClauseOperations(clause.text)
  }));
  const scopeSignals = {
    persistent: /\b(from here on|going forward|always|keep this rule|keep that rule|lasting rule|make that permanent|persist(?:ent)?)\b/i.test(userMessage),
    requestScoped: /\b(for this batch|this batch|this time|just for these|for now|for this pass|for these additions|one[- ]shot)\b/i.test(userMessage)
  };

  const scope: ConstraintExtractionScope = scopeSignals.requestScoped && !scopeSignals.persistent ? "requestScoped" : "persistent";
  const scopedExtraction = extractConstraintsForScope(userMessage, scope);
  const deterministicConstraints = emptyConstraintDraft(currentConstraints);
  Object.assign(deterministicConstraints, scopedExtraction.constraints);
  deterministicConstraints.excludedArtists = unique([...(currentConstraints.excludedArtists ?? []), ...(scopedExtraction.constraints.excludedArtists ?? [])]);
  deterministicConstraints.noMoreFromArtists = unique([...(currentConstraints.noMoreFromArtists ?? []), ...(scopedExtraction.constraints.noMoreFromArtists ?? [])]);
  deterministicConstraints.artistLimits = [...(currentConstraints.artistLimits ?? []), ...(scopedExtraction.constraints.artistLimits ?? [])];
  deterministicConstraints.requiredGenreAdditions = [...(currentConstraints.requiredGenreAdditions ?? []), ...(scopedExtraction.constraints.requiredGenreAdditions ?? [])];
  deterministicConstraints.excludedGenres = unique([...(currentConstraints.excludedGenres ?? []), ...(scopedExtraction.constraints.excludedGenres ?? [])]);
  deterministicConstraints.noMoreFromGenres = unique([...(currentConstraints.noMoreFromGenres ?? []), ...(scopedExtraction.constraints.noMoreFromGenres ?? [])]);
  deterministicConstraints.genreLimits = [...(currentConstraints.genreLimits ?? []), ...(scopedExtraction.constraints.genreLimits ?? [])];
  deterministicConstraints.notes = unique([...(currentConstraints.notes ?? []), ...(scopedExtraction.constraints.notes ?? [])]);

  const operationSignals: DeterministicOperationSignals = {
    addition: clauses.some((clause) => clause.operations.includes("add")) || explicitTrackRequests.length > 0,
    removal: clauses.some((clause) => clause.operations.includes("remove")) || /\bsuggest\s+cuts\b/i.test(userMessage),
    replacement: clauses.some((clause) => clause.operations.includes("replace")),
    reorder: clauses.some((clause) => clause.operations.includes("reorder")),
    analyze: clauses.some((clause) => clause.operations.includes("analyze")),
    shapeStrength: parseShapeIntentStrength(userMessage),
    mixedEditAndGeneration: false
  };
  operationSignals.mixedEditAndGeneration = (operationSignals.addition || operationSignals.replacement) &&
    (operationSignals.removal || operationSignals.reorder);

  const constraintsForPruning = deterministicConstraints;
  const cleanupSignals = {
    conversationalOnly: isPlainConversationalMessage(normalizedMessage),
    versionCleanup: /\b(version|versions|alternate|alternates|duplicate|duplicates|same track)\b/i.test(userMessage) &&
      /\b(keep|best|remove|replace|replacements)\b/i.test(userMessage),
    shouldPruneExistingForConstraints: constraintsForPruning.maxTracksPerArtist != null &&
      (/\b(?:make|only|one|1|per artist|no repeated artists|no artist repeats|no repeats)\b/i.test(userMessage) || operationSignals.addition) ||
      (!operationSignals.addition && !operationSignals.replacement && hasConstraintCleanupLanguage(userMessage) && hasExistingTrackPrunableConstraint(constraintsForPruning))
  };

  const persistentConstraints = scope === "persistent" ? scopedExtraction.constraints : {};
  const requestScopedConstraints = scope === "requestScoped" ? scopedExtraction.constraints : {};
  const shouldDefaultRequiredArtistsToRequestScope = !scopeSignals.persistent && !scopeSignals.requestScoped;

  if (shouldDefaultRequiredArtistsToRequestScope && scopedExtraction.constraints.requiredArtists?.length) {
    const requestScopedRequiredArtists = [...scopedExtraction.constraints.requiredArtists];
    delete persistentConstraints.requiredArtists;
    requestScopedConstraints.requiredArtists = requestScopedRequiredArtists;
  }

  return {
    constraintUpdates: pickConstraintUpdates(scopedExtraction.constraints),
    guidanceUpdates: pickGuidanceUpdates(scopedExtraction.constraints),
    deterministicConstraints,
    deterministicPersistentConstraints: persistentConstraints,
    deterministicRequestScopedConstraints: requestScopedConstraints,
    explicitTrackRequests,
    operationSignals,
    countSignals: {
      requestedAddCount: explicitTrackRequests.length > 0 ? explicitTrackRequests.length : parseRequestedTrackCount(userMessage),
      replacementCount: parseReplacementCount(userMessage),
      targetTotalTrackCount: parseTargetTotalTrackCount(userMessage)
    },
    scopeSignals,
    sequencingSignals: { clauses },
    cleanupSignals,
    discoveryRadiusOverride: parseDiscoveryRadiusOverride(userMessage),
    matchedRules: scopedExtraction.matchedRules
  };
}

export { parseReplacementCount, parseTargetTotalTrackCount };

export { parseExplicitRequestedTracks };
