import { candidatePrompt } from "@/lib/ai/prompts";
import { consumeRequiredGenreAdditions, persistableConstraintsAfterRequest } from "@/lib/ai/services/constraintLifecycle";
import { activeRequestScopedConstraints } from "@/lib/ai/services/constraintLifecycle";
import { attemptLlmContract } from "@/lib/ai/services/llmService";
import { enforceNewTracks, evaluatePlaylistConstraints } from "@/lib/playlist/constraints";
import { filteredSuppressedCandidates, promptSuppressedCandidateEntries } from "@/lib/playlist/candidateSuppression";
import { normalizeText } from "@/lib/shared/normalize";
import { verifyTrack } from "@/lib/music/verifyTrack";
import { insertTracksAfterTrack, insertTracksBeforeTrack } from "@/lib/playlist/state";
import type { CuratorRunOptions } from "@/lib/ai/curatorTypes";
import type { CandidateExecutionResult, ResolvedCuratorRequestPlan } from "@/lib/ai/services/workflowTypes";
import type { CuratorResponse, RejectedCandidate, Track } from "@/types/playlist";

const CANDIDATE_VERIFICATION_CONCURRENCY = 3;

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("Request interrupted.", "AbortError");
  }
}

function candidateKey(candidate: { artist: string; title: string }): string {
  return `${normalizeText(candidate.artist)}::${normalizeText(candidate.title)}`;
}

function rejectedCandidateKey(candidate: RejectedCandidate): string {
  return [
    candidateKey(candidate),
    normalizeText(candidate.reason),
    candidate.violatedConstraint ?? "",
    candidate.rejectionCode ?? ""
  ].join("::");
}

function mergeAttemptedMatches(
  first: RejectedCandidate["attemptedMatches"],
  second: RejectedCandidate["attemptedMatches"]
): RejectedCandidate["attemptedMatches"] {
  if (!first?.length) {
    return second;
  }
  if (!second?.length) {
    return first;
  }

  const seen = new Set<string>();
  const merged = [...first, ...second].filter((match) => {
    const key = [
      match.source,
      match.sourceId ?? "",
      normalizeText(match.artist),
      normalizeText(match.title),
      normalizeText(match.album ?? "")
    ].join("::");
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });

  return merged;
}

function mergeRejectedCandidateDetails(
  existing: RejectedCandidate,
  incoming: RejectedCandidate
): RejectedCandidate {
  return {
    ...existing,
    attemptedMatches: mergeAttemptedMatches(existing.attemptedMatches, incoming.attemptedMatches),
    rejectionCode: existing.rejectionCode ?? incoming.rejectionCode,
    llmReviewed: existing.llmReviewed ?? incoming.llmReviewed,
    prunedMatchCount: existing.prunedMatchCount ?? incoming.prunedMatchCount,
    reviewSummary: existing.reviewSummary ?? incoming.reviewSummary
  };
}

function pushUniqueRejectedCandidate(
  rejectedCandidates: RejectedCandidate[],
  candidate: RejectedCandidate
): void {
  const existingIndex = rejectedCandidates.findIndex((entry) => rejectedCandidateKey(entry) === rejectedCandidateKey(candidate));
  if (existingIndex === -1) {
    rejectedCandidates.push(candidate);
    return;
  }

  rejectedCandidates[existingIndex] = mergeRejectedCandidateDetails(rejectedCandidates[existingIndex], candidate);
}

function rejectionSummaryForRetry(rejectedCandidates: RejectedCandidate[]): string | null {
  if (rejectedCandidates.length === 0) {
    return null;
  }

  const grouped = new Map<string, string[]>();
  for (const candidate of rejectedCandidates) {
    const items = grouped.get(candidate.reason) ?? [];
    items.push(`${candidate.artist} - ${candidate.title}`);
    grouped.set(candidate.reason, items);
  }

  const lines = [...grouped].slice(0, 6).flatMap(([reason, candidates]) => [
    `Rejected because ${reason}`,
    ...candidates.slice(0, 8).map((candidate) => `- ${candidate}`)
  ]);
  return ["Previous rejected candidates in this request:", ...lines].join("\n");
}

function retryUserMessage(
  userMessage: string,
  remainingCount: number,
  blockedCandidates: Set<string>,
  rejectedCandidates: RejectedCandidate[],
  suppressedCount: number
): string {
  const blocked = [...blockedCandidates].slice(0, 80).join(", ");
  return [
    userMessage,
    "",
    `Retry instruction: propose at least ${remainingCount} additional real tracks that satisfy the existing playlist constraints.`,
    "Do not repeat tracks already in the playlist, already accepted, or previously rejected in this request.",
    "Prefer the primary studio release of a track by the requested artist and closely related artists over live versions, remasters, alternate mixes, covers, or soundtrack outliers, unless the user explicitly asks for one of those.",
    "This is about picking the standard release of a track, not a preference for famous songs over lesser-known ones; a real, lesser-known track is fine as long as it is not a joke guess or an invented title.",
    "Use only known released recordings that should appear in iTunes, Apple Music, MusicBrainz, Spotify, or similar catalogs.",
    "If the request is vibe-based, map the vibe to real catalog tracks instead of inventing atmospheric artist/title pairs.",
    suppressedCount > 0 ? `Avoid ${suppressedCount} artist/title pair${suppressedCount === 1 ? "" : "s"} that were already rejected as non-credible earlier in this session.` : null,
    rejectionSummaryForRetry(rejectedCandidates),
    blocked ? `Avoid these artist/title pairs: ${blocked}` : null
  ].filter(Boolean).join("\n");
}

function summarizeTracks(tracks: Track[], limit = 4): string {
  return tracks.slice(0, limit).map((track) => `${track.artist} - ${track.title}`).join("; ");
}

function placementSummaryText(plan: ResolvedCuratorRequestPlan, acceptedTracks: Track[]): string | null {
  if (acceptedTracks.length === 0) {
    return null;
  }
  const placement = plan.addPlacement;
  if (!placement) {
    return null;
  }

  switch (placement.mode) {
    case "prepend":
      return `Placed ${acceptedTracks.length} added track${acceptedTracks.length === 1 ? "" : "s"} at the beginning of the playlist.`;
    case "append":
      return `Placed ${acceptedTracks.length} added track${acceptedTracks.length === 1 ? "" : "s"} at the end of the playlist.`;
    case "after_track":
      return placement.anchorLabel
        ? `Placed ${acceptedTracks.length} added track${acceptedTracks.length === 1 ? "" : "s"} after ${placement.anchorLabel}.`
        : null;
    case "before_track":
      return placement.anchorLabel
        ? `Placed ${acceptedTracks.length} added track${acceptedTracks.length === 1 ? "" : "s"} before ${placement.anchorLabel}.`
        : null;
    default:
      return null;
  }
}

function buildPlacedTracks(plan: ResolvedCuratorRequestPlan, baseTracks: Track[], acceptedTracks: Track[]): Track[] | null {
  const placement = plan.addPlacement;
  if (!placement) {
    return null;
  }

  if (placement.mode === "append") {
    return null;
  }
  if (placement.mode === "prepend") {
    return [...acceptedTracks, ...baseTracks];
  }
  if (placement.mode === "after_track" && placement.anchorTrackId) {
    return insertTracksAfterTrack(
      { ...plan.playlist, tracks: baseTracks },
      placement.anchorTrackId,
      acceptedTracks
    ).tracks;
  }
  if (placement.mode === "before_track" && placement.anchorTrackId) {
    return insertTracksBeforeTrack(
      { ...plan.playlist, tracks: baseTracks },
      placement.anchorTrackId,
      acceptedTracks
    ).tracks;
  }
  return null;
}

function buildReplacementTracks(plan: ResolvedCuratorRequestPlan, removedTracks: Track[], acceptedTracks: Track[]): Track[] {
  const removedIds = new Set(removedTracks.map((track) => track.id));
  const replacementTracks: Track[] = [];
  let acceptedIndex = 0;

  for (const track of plan.playlist.tracks) {
    if (!removedIds.has(track.id)) {
      replacementTracks.push(track);
      continue;
    }
    if (acceptedIndex < acceptedTracks.length) {
      replacementTracks.push(acceptedTracks[acceptedIndex]);
      acceptedIndex += 1;
    }
  }

  if (acceptedIndex < acceptedTracks.length) {
    replacementTracks.push(...acceptedTracks.slice(acceptedIndex));
  }

  return replacementTracks;
}

function composeCuratorSummary(input: {
  acceptedTracks: Track[];
  acceptedCount: number;
  batchMessages: string[];
  constraintRemovedTracks: Track[];
  effectiveRequestedCount: number | null;
  operation: ResolvedCuratorRequestPlan["operation"];
  placementText: string | null;
  replacementRemovedTracks: Track[];
  rejectedCount: number;
  versionCleanup: ResolvedCuratorRequestPlan["preGenerationRemovalPlan"]["versionCleanup"];
}): string {
  const targetText = input.effectiveRequestedCount != null ? ` toward the requested ${input.effectiveRequestedCount}` : "";
  const versionRemovalText = input.versionCleanup && input.versionCleanup.removedTracks.length > 0
    ? `I kept the best versions and removed ${input.versionCleanup.removedTracks.length} alternate version${input.versionCleanup.removedTracks.length === 1 ? "" : "s"}.`
    : null;
  const constraintRemovalText = input.constraintRemovedTracks.length > 0
    ? `Removed ${input.constraintRemovedTracks.length} track${input.constraintRemovedTracks.length === 1 ? "" : "s"} to satisfy existing playlist constraints before adding replacements.`
    : null;
  const factualReplacementText = input.operation === "replace" && input.replacementRemovedTracks.length > 0
    ? [
      `Removed ${input.replacementRemovedTracks.length} track${input.replacementRemovedTracks.length === 1 ? "" : "s"} for replacement: ${summarizeTracks(input.replacementRemovedTracks)}.`,
      input.acceptedTracks.length > 0 ? `Added ${input.acceptedTracks.length} replacement track${input.acceptedTracks.length === 1 ? "" : "s"}: ${summarizeTracks(input.acceptedTracks)}.` : null
    ].filter(Boolean).join(" ")
    : null;
  const curatedMessageText = input.operation === "replace" ? null : input.batchMessages.join(" ");

  return [
    versionRemovalText,
    constraintRemovalText,
    factualReplacementText,
    curatedMessageText,
    input.placementText,
    input.acceptedCount > 0 ? `I verified and accepted ${input.acceptedCount} track${input.acceptedCount === 1 ? "" : "s"}${targetText}.` : "I could not accept any new tracks from this pass.",
    input.rejectedCount > 0 ? `I rejected ${input.rejectedCount} candidate${input.rejectedCount === 1 ? "" : "s"} because verification or constraints did not hold.` : null
  ].filter(Boolean).join(" ");
}

export async function executeCandidateGeneration(
  plan: ResolvedCuratorRequestPlan,
  options: CuratorRunOptions,
  input: {
    baseTracks: Track[];
    replacementRemovedTracks: Track[];
    effectiveRequestedCount: number | null;
  }
): Promise<CandidateExecutionResult | CuratorResponse> {
  if (plan.replacementMode === "canonical_version" && plan.replacementTarget?.title && plan.replacementTarget.artist) {
    const acceptedTracks: Track[] = [];
    const rejectedCandidates: RejectedCandidate[] = [];
    let activeConstraints = plan.constraintState.activeConstraints;
    const targetTrack = plan.playlist.tracks.find((track) => track.id === plan.replacementTarget?.trackId) ?? null;
    const requestedAlbum = plan.requestedReplacementAlbum;
    const outcome = await verifyTrack(
      {
        title: plan.replacementTarget.title,
        artist: plan.replacementTarget.artist,
        album: requestedAlbum
      },
      {
        title: plan.replacementTarget.title,
        artist: plan.replacementTarget.artist,
        album: requestedAlbum,
        reason: "Canonical version replacement.",
        vibeTags: [],
        expectedFitNotes: "",
        energy: null
      },
      undefined,
      targetTrack?.source && targetTrack.sourceId
        ? {
          excludeSourceIdentity: {
            source: targetTrack.source,
            sourceId: targetTrack.sourceId
          }
        }
        : undefined
    );

    if (outcome.status === "verified") {
      const isSameRecording = targetTrack &&
        targetTrack.source === outcome.track.source &&
        targetTrack.sourceId != null &&
        targetTrack.sourceId === outcome.track.sourceId;
      if (!isSameRecording) {
        const enforcement = enforceNewTracks([...input.baseTracks, ...acceptedTracks], [outcome.track], activeConstraints);
        acceptedTracks.push(...enforcement.accepted);
        for (const rejected of enforcement.rejected) {
          pushUniqueRejectedCandidate(rejectedCandidates, rejected);
        }
        activeConstraints = consumeRequiredGenreAdditions(activeConstraints, enforcement.accepted);
      } else {
        pushUniqueRejectedCandidate(rejectedCandidates, {
          title: plan.replacementTarget.title,
          artist: plan.replacementTarget.artist,
          reason: "The best metadata match was still the same exact recording, so no canonical replacement was applied."
        });
      }
    } else {
      pushUniqueRejectedCandidate(rejectedCandidates, outcome.rejected);
    }

    return {
      acceptedTracks,
      rejectedCandidates,
      playlistMeta: null,
      activeConstraints,
      batchMessages: []
    };
  }

  const explicitRequestedTracks = plan.explicitTrackRequests;
  if (explicitRequestedTracks.length > 0) {
    const acceptedTracks: Track[] = [];
    const rejectedCandidates: RejectedCandidate[] = [];
    let activeConstraints = plan.constraintState.activeConstraints;

    for (let waveStart = 0; waveStart < explicitRequestedTracks.length; waveStart += CANDIDATE_VERIFICATION_CONCURRENCY) {
      throwIfAborted(options.signal);
      const wave = explicitRequestedTracks.slice(waveStart, waveStart + CANDIDATE_VERIFICATION_CONCURRENCY);
      const firstTrack = wave[0]!;
      const firstLabel = firstTrack.artist
        ? `${firstTrack.artist} - ${firstTrack.title}`
        : firstTrack.title;
      options.onProgress?.({
        stage: "verifying",
        message: wave.length > 1 ? `Verifying ${firstLabel} (+${wave.length - 1} more).` : `Verifying ${firstLabel}.`,
        acceptedCount: acceptedTracks.length,
        rejectedCount: rejectedCandidates.length
      });

      const outcomes = await Promise.all(wave.map((requestedTrack) => verifyTrack(requestedTrack)));
      for (const outcome of outcomes) {
        if (outcome.status === "verified") {
          const enforcement = enforceNewTracks([...input.baseTracks, ...acceptedTracks], [outcome.track], activeConstraints);
          acceptedTracks.push(...enforcement.accepted);
          for (const rejected of enforcement.rejected) {
            pushUniqueRejectedCandidate(rejectedCandidates, rejected);
          }
          activeConstraints = consumeRequiredGenreAdditions(activeConstraints, enforcement.accepted);
        } else {
          pushUniqueRejectedCandidate(rejectedCandidates, outcome.rejected);
        }
      }
    }

    return {
      acceptedTracks,
      rejectedCandidates,
      playlistMeta: null,
      activeConstraints,
      batchMessages: []
    };
  }

  const maxAttempts = input.effectiveRequestedCount != null ? 3 : 1;
  const acceptedTracks: Track[] = [];
  const rejectedCandidates: RejectedCandidate[] = [];
  const batchMessages: string[] = [];
  const blockedCandidates = new Set(plan.playlist.tracks.map(candidateKey));
  let filteredSuppressedCandidateCount = 0;
  let playlistMeta: CuratorResponse["playlistMeta"] = null;
  let activeConstraints = plan.constraintState.activeConstraints;

  for (let attemptIndex = 0; attemptIndex < maxAttempts; attemptIndex += 1) {
    throwIfAborted(options.signal);
    const remainingCount = input.effectiveRequestedCount == null ? 0 : input.effectiveRequestedCount - acceptedTracks.length;
    if (input.effectiveRequestedCount != null && remainingCount <= 0) {
      break;
    }

    const promptPlaylist = {
      ...plan.playlist,
      tracks: [...input.baseTracks, ...acceptedTracks],
      constraints: activeConstraints
    };
    const promptMessage = attemptIndex === 0
      ? plan.userMessage
      : retryUserMessage(plan.userMessage, remainingCount, blockedCandidates, rejectedCandidates, filteredSuppressedCandidateCount);
    options.onProgress?.({
      stage: attemptIndex === 0 ? "generating" : "retrying",
      message: attemptIndex === 0
        ? "Asking the curator for candidate tracks."
        : `Running extra query ${attemptIndex + 1} because only ${acceptedTracks.length}${input.effectiveRequestedCount == null ? "" : ` of ${input.effectiveRequestedCount}`} tracks were accepted.`,
      attempt: attemptIndex + 1,
      acceptedCount: acceptedTracks.length,
      rejectedCount: rejectedCandidates.length
    });

    const attempt = await attemptLlmContract<{
      message: string;
      playlistMeta: CuratorResponse["playlistMeta"];
      candidates: Array<{
        title: string;
        artist: string;
        album: string | null;
        reason: string;
        vibeTags: string[];
        expectedFitNotes: string;
        energy: number | null;
      }>;
    }>(
      "candidateBatch",
      candidatePrompt(promptPlaylist, promptMessage, {
        requestedTrackCount: remainingCount || input.effectiveRequestedCount,
        discoveryRadius: plan.effectiveDiscoveryRadius,
        conversationContext: plan.conversationContext,
        suppressedCandidates: promptSuppressedCandidateEntries(
          plan.suppressionState.entries,
          plan.suppressionState.overriddenFingerprints
        )
      }),
      { signal: options.signal }
    );

    if (attempt.status === "fallback") {
      if (attempt.reason === "disabled") {
        const persisted = persistableConstraintsAfterRequest(
          plan.playlist.constraints,
          activeConstraints,
          activeRequestScopedConstraints(plan.constraintState)
        );
        return {
          message: "LLM provider is disabled. Pasted track-list import, verification, export, and deterministic critique still work; set LLM_PROVIDER=ollama, LLM_PROVIDER=openai, or LLM_PROVIDER=gemini for natural-language generation.",
          playlistUpdate: null,
          playlistMeta: null,
          updatedConstraints: persisted,
          constraintReport: evaluatePlaylistConstraints(plan.playlist.tracks, persisted),
          rejectedCandidates
        };
      }
      throw attempt.error;
    }

    if (batchMessages.length === 0) {
      batchMessages.push(attempt.parsed.message);
    }
    playlistMeta = playlistMeta ?? attempt.parsed.playlistMeta ?? null;
    const suppressionFiltered = filteredSuppressedCandidates(
      attempt.parsed.candidates,
      plan.suppressionState.entries,
      plan.suppressionState.overriddenFingerprints
    );
    filteredSuppressedCandidateCount += suppressionFiltered.filtered.length;

    for (const candidate of suppressionFiltered.filtered) {
      blockedCandidates.add(candidateKey(candidate));
    }

    const uniqueAllowedCandidates = suppressionFiltered.allowed.filter((candidate) => {
      const key = candidateKey(candidate);
      if (blockedCandidates.has(key)) {
        return false;
      }
      blockedCandidates.add(key);
      return true;
    });

    let candidateCursor = 0;
    while (candidateCursor < uniqueAllowedCandidates.length) {
      throwIfAborted(options.signal);
      if (input.effectiveRequestedCount != null && acceptedTracks.length >= input.effectiveRequestedCount) {
        break;
      }

      const waveLimit = input.effectiveRequestedCount != null
        ? Math.min(CANDIDATE_VERIFICATION_CONCURRENCY, input.effectiveRequestedCount - acceptedTracks.length)
        : CANDIDATE_VERIFICATION_CONCURRENCY;
      const wave = uniqueAllowedCandidates.slice(candidateCursor, candidateCursor + waveLimit);
      candidateCursor += wave.length;

      const lead = wave[0]!;
      options.onProgress?.({
        stage: "verifying",
        message: wave.length > 1
          ? `Verifying ${lead.artist} - ${lead.title} (+${wave.length - 1} more).`
          : `Verifying ${lead.artist} - ${lead.title}.`,
        attempt: attemptIndex + 1,
        acceptedCount: acceptedTracks.length,
        rejectedCount: rejectedCandidates.length
      });

      const outcomes = await Promise.all(
        wave.map((candidate) => verifyTrack(
          {
            title: candidate.title,
            artist: candidate.artist,
            preferredAlbum: candidate.album,
            intentText: plan.userMessage
          },
          candidate
        ))
      );

      for (const outcome of outcomes) {
        if (input.effectiveRequestedCount != null && acceptedTracks.length >= input.effectiveRequestedCount) {
          break;
        }
        if (outcome.status === "verified") {
          const enforcement = enforceNewTracks([...input.baseTracks, ...acceptedTracks], [outcome.track], activeConstraints);
          acceptedTracks.push(...enforcement.accepted);
          for (const track of enforcement.accepted) {
            blockedCandidates.add(candidateKey(track));
          }
          for (const rejected of enforcement.rejected) {
            blockedCandidates.add(candidateKey(rejected));
            pushUniqueRejectedCandidate(rejectedCandidates, rejected);
          }
          activeConstraints = consumeRequiredGenreAdditions(activeConstraints, enforcement.accepted);
        } else {
          blockedCandidates.add(candidateKey(outcome.rejected));
          pushUniqueRejectedCandidate(rejectedCandidates, outcome.rejected);
        }
      }
    }

    if (attempt.parsed.candidates.length === 0) {
      break;
    }
  }

  if (resultedInOnlySuppressedCandidates(acceptedTracks.length, filteredSuppressedCandidateCount, rejectedCandidates.length)) {
    batchMessages.push("I skipped a few previously rejected non-credible tracks from this session instead of sending them back through verification.");
  }

  return {
    acceptedTracks,
    rejectedCandidates,
    playlistMeta,
    activeConstraints,
    batchMessages
  };
}

function resultedInOnlySuppressedCandidates(
  acceptedCount: number,
  suppressedCount: number,
  rejectedCount: number
): boolean {
  return acceptedCount === 0 && suppressedCount > 0 && rejectedCount === 0;
}

export function composeGenerationResponse(
  plan: ResolvedCuratorRequestPlan,
  result: CandidateExecutionResult,
  input: {
    baseTracks: Track[];
    effectiveRequestedCount: number | null;
    preGenerationRemovedTracks: Track[];
  }
): CuratorResponse {
  const message = composeCuratorSummary({
    acceptedTracks: result.acceptedTracks,
    acceptedCount: result.acceptedTracks.length,
    batchMessages: result.batchMessages,
    constraintRemovedTracks: plan.preGenerationRemovalPlan.constraintRemovedTracks,
    effectiveRequestedCount: input.effectiveRequestedCount,
    operation: plan.operation,
    placementText: placementSummaryText(plan, result.acceptedTracks),
    replacementRemovedTracks: input.preGenerationRemovedTracks,
    rejectedCount: result.rejectedCandidates.length,
    versionCleanup: plan.preGenerationRemovalPlan.versionCleanup
  });
  const persistedConstraints = persistableConstraintsAfterRequest(
    plan.playlist.constraints,
    result.activeConstraints,
    activeRequestScopedConstraints(plan.constraintState)
  );

  const placedTracks = input.preGenerationRemovedTracks.length === 0
    ? buildPlacedTracks(plan, input.baseTracks, result.acceptedTracks)
    : null;
  const replacementTracks = input.preGenerationRemovedTracks.length > 0
    ? buildReplacementTracks(plan, input.preGenerationRemovedTracks, result.acceptedTracks)
    : null;
  const finalTracks = replacementTracks ?? placedTracks ?? [...input.baseTracks, ...result.acceptedTracks];

  return {
    message,
    playlistUpdate: input.preGenerationRemovedTracks.length > 0 || result.acceptedTracks.length > 0
      ? {
        action: input.preGenerationRemovedTracks.length > 0 || placedTracks ? "set" : "add",
        tracks: input.preGenerationRemovedTracks.length > 0
          ? replacementTracks!
          : placedTracks ?? result.acceptedTracks,
        orderRationale: null
      }
      : null,
    playlistMeta: result.playlistMeta,
    updatedConstraints: persistedConstraints,
    constraintReport: evaluatePlaylistConstraints(finalTracks, persistedConstraints),
    rejectedCandidates: result.rejectedCandidates
  };
}
