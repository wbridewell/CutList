"use client";

import { useCallback, useEffect, useState } from "react";
import { ExportMenu } from "@/components/ExportMenu";
import { PlaylistRulesDisclosure } from "@/components/PlaylistRulesDisclosure";
import { TrackCard } from "@/components/TrackCard";
import { createPlaylistHealth } from "@/components/playlist/playlistHealth";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { appCommandIds, dispatchAppCommand, exportCommandId, labelForCommand, registerAppCommand } from "@/lib/client/appCommands";
import {
  connectDesktopSpotify,
  disconnectDesktopSpotify,
  getDesktopAppleMusicStatus,
  getDesktopSpotifyStatus,
  openDesktopExternalUrl,
  revealDesktopPath,
  sendDesktopToAppleMusic,
  sendDesktopToSpotify
} from "@/lib/client/desktopApi";
import { downloadPlaylistExport } from "@/lib/client/desktopPlaylistBridge";
import { isTauriApp } from "@/lib/client/tauriRuntime";
import type {
  AppleMusicStatusResult,
  AppleMusicUnmatchedTrack,
  SpotifyStatusResult,
  SpotifyUnmatchedTrack
} from "@/lib/desktop/contracts";
import { exportFormatRegistry } from "@/lib/playlist/io/exports";
import type { PlaylistExportFormat } from "@/lib/playlist/io/exportFormats";
import {
  applyPlaylistOperationUndo,
  createRemoveOperationUndoPayload,
  destructiveLabelForPlaylistOperation,
  undoLabelForPlaylistOperation,
  undoSummaryForPlaylistOperation,
  type PlaylistOperationUndoPayload
} from "@/lib/playlist/operations";
import {
  nowIso,
  removePlaylistConstraint,
  removeTrackFromPlaylist,
  removeTracksFromPlaylist,
  reorderTrackInPlaylist,
  updatePlaylistTextField
} from "@/lib/playlist/state";
import type { PlaylistState } from "@/types/playlist";

type Props = {
  canResetDraft?: boolean;
  liveRejectedCount?: number;
  mobileActive?: boolean;
  onOpenIssues?: () => void;
  playlist: PlaylistState;
  onPlaylistChange: (playlist: PlaylistState) => void;
  onResetDraft: () => void;
};

type PlaylistUndoRevisionState = {
  armedUpdatedAt: string | null;
  sourceUpdatedAt: string;
};

function cleanAppleMusicUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const trackParam = parsed.searchParams.get("i");
    parsed.search = trackParam ? `?i=${encodeURIComponent(trackParam)}` : "";
    if (parsed.hostname === "music.apple.com" || parsed.hostname === "itunes.apple.com") {
      return parsed.toString().replace(/^https?:/, "music:");
    }
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

function pluralizeTrack(count: number): string {
  return `${count} flagged track${count === 1 ? "" : "s"}`;
}

function pluralizeWarning(count: number): string {
  return `${count} evidence warning${count === 1 ? "" : "s"}`;
}

export function advancePlaylistUndoRevisionState(
  state: PlaylistUndoRevisionState,
  playlistUpdatedAt: string
): PlaylistUndoRevisionState | null {
  if (state.armedUpdatedAt == null) {
    return playlistUpdatedAt === state.sourceUpdatedAt
      ? state
      : { ...state, armedUpdatedAt: playlistUpdatedAt };
  }
  return playlistUpdatedAt === state.armedUpdatedAt ? state : null;
}

export function PlaylistPanel({
  canResetDraft = true,
  liveRejectedCount = 0,
  mobileActive = true,
  onOpenIssues,
  playlist,
  onPlaylistChange,
  onResetDraft
}: Props) {
  const [expandedTrackId, setExpandedTrackId] = useState<string | null>(null);
  const [confirmResetOpen, setConfirmResetOpen] = useState(false);
  const [detailsInspectorOpen, setDetailsInspectorOpen] = useState(false);
  const [outputsInspectorOpen, setOutputsInspectorOpen] = useState(false);
  const [undoPayload, setUndoPayload] = useState<PlaylistOperationUndoPayload | null>(null);
  const [undoRevisionState, setUndoRevisionState] = useState<PlaylistUndoRevisionState | null>(null);
  const [draggedTrackId, setDraggedTrackId] = useState<string | null>(null);
  const [dropTargetTrackId, setDropTargetTrackId] = useState<string | null>(null);
  const [selectedFormat, setSelectedFormat] = useState<PlaylistExportFormat>("migration_csv");
  const [lastExportPath, setLastExportPath] = useState<string | null>(null);
  const [outputStatus, setOutputStatus] = useState<{ tone: "ok" | "bad"; message: string } | null>(null);
  const [appleMusicStatus, setAppleMusicStatus] = useState<AppleMusicStatusResult | null>(null);
  const [appleMusicBusy, setAppleMusicBusy] = useState(false);
  const [appleMusicUnmatched, setAppleMusicUnmatched] = useState<AppleMusicUnmatchedTrack[]>([]);
  const [spotifyStatus, setSpotifyStatus] = useState<SpotifyStatusResult | null>(null);
  const [spotifySetupOpen, setSpotifySetupOpen] = useState(false);
  const [spotifyClientIdInput, setSpotifyClientIdInput] = useState("");
  const [spotifyPublic, setSpotifyPublic] = useState(false);
  const [spotifyBusy, setSpotifyBusy] = useState(false);
  const [spotifyPlaylistUrl, setSpotifyPlaylistUrl] = useState<string | null>(null);
  const [spotifyUnmatched, setSpotifyUnmatched] = useState<SpotifyUnmatchedTrack[]>([]);

  useEffect(() => {
    if (!outputsInspectorOpen || !isTauriApp()) {
      return;
    }
    void getDesktopAppleMusicStatus()
      .then((status) => setAppleMusicStatus(status))
      .catch(() => setAppleMusicStatus(null));
    void getDesktopSpotifyStatus()
      .then((status) => {
        setSpotifyStatus(status);
        if (status.clientId) {
          setSpotifyClientIdInput(status.clientId);
        }
      })
      .catch(() => setSpotifyStatus(null));
  }, [outputsInspectorOpen]);

  async function copySpotifyRedirectUri() {
    const uri = spotifyStatus?.redirectUri ?? "http://127.0.0.1:43821/callback";
    try {
      await navigator.clipboard.writeText(uri);
      setOutputStatus({ tone: "ok", message: `Copied ${uri} to the clipboard.` });
    } catch {
      setOutputStatus({ tone: "bad", message: `Copy ${uri} manually.` });
    }
  }

  async function connectSpotify() {
    if (spotifyBusy) {
      return;
    }
    setSpotifyBusy(true);
    setOutputStatus({ tone: "ok", message: "Opening Spotify sign-in in your browser..." });
    try {
      const nextStatus = await connectDesktopSpotify({ clientId: spotifyClientIdInput.trim() });
      setSpotifyStatus(nextStatus);
      setSpotifySetupOpen(false);
      setOutputStatus({
        tone: "ok",
        message: `Connected Spotify as ${nextStatus.displayName ?? "your account"}.`
      });
    } catch (error) {
      setOutputStatus({
        tone: "bad",
        message: error instanceof Error ? error.message : "Could not connect Spotify."
      });
    } finally {
      setSpotifyBusy(false);
    }
  }

  async function disconnectSpotify() {
    if (spotifyBusy) {
      return;
    }
    setSpotifyBusy(true);
    setOutputStatus(null);
    try {
      await disconnectDesktopSpotify();
      setSpotifyStatus((current) => ({
        configured: false,
        connected: false,
        clientId: null,
        displayName: null,
        redirectUri: current?.redirectUri ?? "http://127.0.0.1:43821/callback"
      }));
      setSpotifyPlaylistUrl(null);
      setSpotifyUnmatched([]);
      setOutputStatus({ tone: "ok", message: "Disconnected Spotify and removed tokens from your keychain." });
    } catch (error) {
      setOutputStatus({
        tone: "bad",
        message: error instanceof Error ? error.message : "Could not disconnect Spotify."
      });
    } finally {
      setSpotifyBusy(false);
    }
  }

  async function sendToSpotify() {
    if (playlist.tracks.length === 0 || spotifyBusy) {
      return;
    }
    setSpotifyBusy(true);
    setOutputStatus(null);
    setSpotifyPlaylistUrl(null);
    setSpotifyUnmatched([]);
    try {
      const result = await sendDesktopToSpotify({
        playlistTitle: playlist.title ?? "The CutList Playlist",
        playlistDescription: playlist.mood ?? playlist.arc ?? null,
        isPublic: spotifyPublic,
        tracks: playlist.tracks.map((track) => ({
          title: track.title,
          artist: track.artist,
          album: track.album,
          isrc: track.isrcs?.[0] ?? null,
          spotifyId: track.source === "spotify" ? track.sourceId : null
        }))
      });
      setSpotifyPlaylistUrl(result.playlistUrl);
      setSpotifyUnmatched(result.unmatchedTracks);
      if (result.unmatchedTracks.length === 0) {
        setOutputStatus({
          tone: "ok",
          message: `Published "${result.playlistName}" to Spotify with ${result.matchedCount} track${result.matchedCount === 1 ? "" : "s"}.`
        });
      } else {
        setOutputStatus({
          tone: "ok",
          message: `Published "${result.playlistName}" to Spotify with ${result.matchedCount} track${result.matchedCount === 1 ? "" : "s"}. ${result.unmatchedTracks.length} track${result.unmatchedTracks.length === 1 ? "" : "s"} could not be matched.`
        });
      }
    } catch (error) {
      setOutputStatus({
        tone: "bad",
        message: error instanceof Error ? error.message : "Failed to publish playlist to Spotify."
      });
    } finally {
      setSpotifyBusy(false);
    }
  }

  async function openAppleMusicTrack(rawUrl: string) {
    try {
      await openDesktopExternalUrl({ url: cleanAppleMusicUrl(rawUrl) });
    } catch (error) {
      setOutputStatus({
        tone: "bad",
        message: error instanceof Error ? error.message : "Could not open track in Apple Music."
      });
    }
  }

  async function sendToAppleMusic() {
    if (playlist.tracks.length === 0 || appleMusicBusy) {
      return;
    }
    setAppleMusicBusy(true);
    setOutputStatus(null);
    setAppleMusicUnmatched([]);
    try {
      const result = await sendDesktopToAppleMusic({
        playlistTitle: playlist.title ?? "The CutList Playlist",
        tracks: playlist.tracks.map((track) => ({
          title: track.title,
          artist: track.artist,
          album: track.album,
          sourceId: track.source === "itunes" ? track.sourceId : null,
          sourceUrl: track.sourceUrl
        }))
      });
      setAppleMusicUnmatched(result.unmatchedTracks);
      if (result.unmatchedTracks.length === 0) {
        setOutputStatus({
          tone: "ok",
          message: `Created "${result.playlistName}" in Apple Music with ${result.matchedCount} track${result.matchedCount === 1 ? "" : "s"}.`
        });
      } else {
        setOutputStatus({
          tone: "ok",
          message: `Created "${result.playlistName}" in Apple Music with ${result.matchedCount} library track${result.matchedCount === 1 ? "" : "s"}. ${result.unmatchedTracks.length} track${result.unmatchedTracks.length === 1 ? " is" : "s are"} not in your local library yet.`
        });
      }
    } catch (error) {
      setOutputStatus({
        tone: "bad",
        message: error instanceof Error ? error.message : "Failed to send playlist to Apple Music."
      });
    } finally {
      setAppleMusicBusy(false);
    }
  }

  useEffect(() => {
    if (!undoPayload || !undoRevisionState) {
      return;
    }
    const nextState = advancePlaylistUndoRevisionState(undoRevisionState, playlist.updatedAt);
    if (nextState) {
      if (nextState !== undoRevisionState) {
        setUndoRevisionState(nextState);
      }
      return;
    }
    setUndoPayload(null);
    setUndoRevisionState(null);
  }, [playlist.updatedAt, undoPayload, undoRevisionState]);

  useEffect(() => {
    if (!detailsInspectorOpen && !outputsInspectorOpen) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setDetailsInspectorOpen(false);
        setOutputsInspectorOpen(false);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [detailsInspectorOpen, outputsInspectorOpen]);

  function selectedFormatLabel(): string {
    return exportFormatRegistry.find((format) => format.id === selectedFormat)?.label ?? "Export";
  }

  // Stable per playlist so the app-command registration effect below does not re-run on
  // every render.
  const exportWithFormat = useCallback((format: PlaylistExportFormat) => {
    return async () => {
      setSelectedFormat(format);
      setOutputStatus(null);
      const result = await downloadPlaylistExport(playlist, format);
      if (result.status === "cancelled") {
        return;
      }
      if (result.path) {
        setLastExportPath(result.path);
      }
      const label = exportFormatRegistry.find((item) => item.id === format)?.label ?? "export";
      setOutputStatus({ tone: "ok", message: `Exported ${label}.` });
    };
  }, [playlist]);

  function containingFolder(path: string): string {
    const separatorIndex = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
    return separatorIndex >= 0 ? path.slice(0, separatorIndex) : path;
  }

  function updatePlaylistText(field: "title" | "mood" | "arc", value: string) {
    onPlaylistChange(updatePlaylistTextField(playlist, field, value));
  }

  function removeConstraint(key: string) {
    onPlaylistChange(removePlaylistConstraint(playlist, key));
  }

  function dragTrack(trackId: string) {
    setDraggedTrackId(trackId);
    setDropTargetTrackId(trackId);
  }

  function previewDropTarget(trackId: string) {
    if (draggedTrackId) {
      setDropTargetTrackId(trackId);
    }
  }

  function dropTrack(targetTrackId: string | undefined) {
    if (!draggedTrackId || !targetTrackId) {
      cancelDrag();
      return;
    }
    const fromIndex = playlist.tracks.findIndex((track) => track.id === draggedTrackId);
    const toIndex = playlist.tracks.findIndex((track) => track.id === targetTrackId);
    if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) {
      cancelDrag();
      return;
    }
    onPlaylistChange(reorderTrackInPlaylist(playlist, fromIndex, toIndex));
    cancelDrag();
  }

  function cancelDrag() {
    setDraggedTrackId(null);
    setDropTargetTrackId(null);
  }

  function removeTrack(trackId: string) {
    const payload = createRemoveOperationUndoPayload(playlist, [trackId]);
    if (!payload) {
      return;
    }
    setUndoPayload(payload);
    setUndoRevisionState({ armedUpdatedAt: null, sourceUpdatedAt: playlist.updatedAt });
    onPlaylistChange(removeTrackFromPlaylist(playlist, trackId));
  }

  function undoRemoveTrack() {
    if (!undoPayload) {
      return;
    }
    onPlaylistChange(applyPlaylistOperationUndo(playlist, undoPayload, nowIso()));
    setUndoPayload(null);
    setUndoRevisionState(null);
  }

  function removeConstraintViolatingTracks() {
    const trackIds = [...new Set(constraintViolations.map((violation) => violation.trackId).filter((trackId): trackId is string => trackId != null))];
    if (trackIds.length === 0) {
      return;
    }

    const payload = createRemoveOperationUndoPayload(playlist, trackIds, { qualifier: "flagged" });
    if (!payload) {
      return;
    }

    setUndoPayload(payload);
    setUndoRevisionState({ armedUpdatedAt: null, sourceUpdatedAt: playlist.updatedAt });
    if (payload.operationId === "remove") {
      onPlaylistChange(removeTracksFromPlaylist(playlist, payload.removedTracks.map((item) => item.track.id)));
    }
  }

  function confirmResetDraft() {
    setConfirmResetOpen(false);
    setUndoPayload(null);
    setUndoRevisionState(null);
    setExpandedTrackId(null);
    setDetailsInspectorOpen(false);
    setOutputsInspectorOpen(false);
    onResetDraft();
  }

  async function copyTracklist() {
    try {
      setOutputStatus(null);
      await navigator.clipboard.writeText(playlist.tracks.map((track, index) => `${index + 1}. ${track.artist} - ${track.title}`).join("\n"));
      setOutputStatus({ tone: "ok", message: "Copied playlist text." });
    } catch {
      setOutputStatus({ tone: "bad", message: "Copy failed." });
    }
  }

  const exportPlaylist = exportWithFormat(selectedFormat);

  const revealOutput = useCallback(async () => {
    if (!lastExportPath) {
      setOutputStatus({ tone: "bad", message: "Export a playlist first, then use Reveal Output to open it." });
      return;
    }
    await revealDesktopPath({ path: lastExportPath });
    setOutputStatus({ tone: "ok", message: `${labelForCommand(appCommandIds.revealOutput)}.` });
  }, [lastExportPath]);

  useEffect(() => {
    const unbind = [
      registerAppCommand(appCommandIds.newWorkspace, () => {
        setConfirmResetOpen(true);
      }),
      registerAppCommand(appCommandIds.exportPlaylist, exportPlaylist),
      ...exportFormatRegistry.map((format) => registerAppCommand(exportCommandId(format.id), exportWithFormat(format.id))),
      registerAppCommand(appCommandIds.revealOutput, revealOutput),
      registerAppCommand(appCommandIds.changeOutputDestination, () => {
        setOutputStatus({ tone: "bad", message: "CutList asks where to save each export when you export it." });
      }),
      registerAppCommand(appCommandIds.toggleInspector, () => {
        setDetailsInspectorOpen((current) => !current);
      })
    ];
    return () => {
      for (const dispose of unbind) {
        dispose();
      }
    };
  }, [exportPlaylist, exportWithFormat, lastExportPath, playlist, revealOutput, selectedFormat]);

  const {
    constraintPresentation,
    constraintViolations,
    evidenceWarnings,
    hasConstraintSupport,
    runtime,
    verificationStatus
  } = createPlaylistHealth(playlist);

  return (
    <section className="panel playlist-panel" data-mobile-active={mobileActive}>
      <div className="section playlist-summary">
        <div className="section-header">
          <div className="playlist-summary-heading">
            <h2>{playlist.title ?? "Untitled CutList"}</h2>
            {playlist.mood ? <p className="muted playlist-summary-mood">{playlist.mood}</p> : null}
          </div>
          <div className="playlist-summary-actions">
            <button className="button-secondary button-compact" type="button" onClick={() => setDetailsInspectorOpen(true)}>
              Edit details
            </button>
            <button className="button-secondary button-compact" type="button" onClick={() => setOutputsInspectorOpen(true)}>
              Outputs
            </button>
            {canResetDraft ? (
              <button className="button-danger button-compact" type="button" onClick={() => void dispatchAppCommand(appCommandIds.newWorkspace)}>New session</button>
            ) : null}
          </div>
        </div>
        <div className="stats">
          <span className="chip">{playlist.tracks.length} tracks</span>
          <span className="chip">{runtime}</span>
          <span className={playlist.tracks.length > 0 && playlist.tracks.every((track) => track.verified) ? "chip chip-success" : "chip"}>{verificationStatus}</span>
          {liveRejectedCount > 0 ? (
            <button className="chip chip-danger chip-action" type="button" onClick={onOpenIssues}>
              Review {liveRejectedCount} rejected
            </button>
          ) : null}
        </div>
        {liveRejectedCount > 0 ? <p className="playlist-summary-note">Open Issues to resolve rejected matches and blocked tracks.</p> : null}
        {constraintPresentation.ruleChips.length > 0 || constraintPresentation.guidance.length > 0
          ? <PlaylistRulesDisclosure constraints={playlist.constraints} onRemove={removeConstraint} />
          : null}
        {hasConstraintSupport ? (
          <details className="playlist-support-drawer">
            <summary>
              <span>Verification details</span>
              <span className="playlist-support-meta">
                {constraintViolations.length > 0
                  ? `${constraintViolations.length} constraint issue${constraintViolations.length === 1 ? "" : "s"}`
                  : "No current issues"}
                {evidenceWarnings.length > 0
                  ? ` · ${evidenceWarnings.length} warning${evidenceWarnings.length === 1 ? "" : "s"}`
                  : ""}
              </span>
            </summary>
            {constraintPresentation.guidance.length > 0 ? (
              <div className="playlist-support-block">
                <strong>Curator guidance</strong>
                <p>{constraintPresentation.guidance.join(" · ")}</p>
              </div>
            ) : null}
            {constraintViolations.length > 0 ? (
              <div className="constraint-status constraint-status-failed" role="status">
                <div className="constraint-status-header">
                  <div>
                    <strong>Constraint issues</strong>
                    {constraintPresentation.violationTrackCount > 0 ? <p className="constraint-issue-count">{pluralizeTrack(constraintPresentation.violationTrackCount)} will be removed if you use the bulk action.</p> : null}
                  </div>
                  {constraintPresentation.violationTrackCount > 0 ? (
                    <button className="button-danger button-compact" type="button" onClick={removeConstraintViolatingTracks}>
                      {destructiveLabelForPlaylistOperation("remove", {
                        count: constraintPresentation.violationTrackCount,
                        qualifier: "flagged"
                      })}
                    </button>
                  ) : null}
                </div>
                <ul className="constraint-violation-list">
                  {constraintPresentation.violationViews.map((view) => (
                    <li key={view.key}>
                      {view.trackTitle ? (
                        <>
                          <strong>&quot;{view.trackTitle}&quot;</strong>: {view.summary}
                        </>
                      ) : view.summary}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {evidenceWarnings.length > 0 || constraintPresentation.evidenceCoverageSummary.length > 0 ? (
              <div className="constraint-status constraint-evidence-warning" role="status">
                <div className="constraint-status-header">
                  <div>
                    <strong>Not enough evidence for all verified rules</strong>
                    <p className="constraint-warning-count">
                      {constraintPresentation.evidenceCoverageSummary.length > 0
                        ? `${constraintPresentation.evidenceCoverageSummary.length} coverage note${constraintPresentation.evidenceCoverageSummary.length === 1 ? "" : "s"}`
                        : pluralizeWarning(evidenceWarnings.length)}
                      {constraintPresentation.evidenceWarningTrackCount > 0 ? ` across ${constraintPresentation.evidenceWarningTrackCount} track${constraintPresentation.evidenceWarningTrackCount === 1 ? "" : "s"}` : ""}.
                    </p>
                  </div>
                </div>
                {constraintPresentation.evidenceCoverageSummary.length > 0 ? (
                  <ul className="constraint-violation-list">
                    {constraintPresentation.evidenceCoverageSummary.map((summary) => (
                      <li key={summary}>{summary}</li>
                    ))}
                  </ul>
                ) : null}
                {constraintPresentation.evidenceWarningViews.length > 0 ? (
                  <ul className="constraint-violation-list">
                    {constraintPresentation.evidenceWarningViews.map((view) => (
                      <li key={view.key}>
                        {view.trackTitle ? (
                          <>
                            <strong>&quot;{view.trackTitle}&quot;</strong>: {view.summary}
                          </>
                        ) : view.summary}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ) : null}
          </details>
        ) : null}
      </div>

      <div className="section playlist-tracks">
        <div className="playlist-tracks-head">
          <h2>Playlist</h2>
          {playlist.arc ? <p className="muted playlist-arc">Arc: {playlist.arc}</p> : null}
        </div>
        {undoPayload ? (
          <div className="undo-banner" role="status">
            <span>{undoSummaryForPlaylistOperation(undoPayload)}</span>
            <button className="button-secondary button-compact" type="button" onClick={undoRemoveTrack}>{undoLabelForPlaylistOperation(undoPayload.operationId) ?? "Undo"}</button>
          </div>
        ) : null}
        <div className="playlist-track-scroll">
          {playlist.tracks.length === 0 ? (
            <div className="empty-state">
              <img src="/cutlist_mascot_app.webp" alt="" />
              <div>
                <strong>No tracks yet.</strong>
                <p>Start by describing the playlist you want in the Curator Console. Import a draft or verify seed tracks when you already know the songs. Nothing joins the list until it is verified.</p>
              </div>
            </div>
          ) : null}
          {playlist.tracks.map((track, index) => (
            <TrackCard
              key={track.id}
              dragging={draggedTrackId === track.id}
              dropTarget={dropTargetTrackId === track.id && draggedTrackId !== track.id}
              track={track}
              index={index}
              constraintViolationMessages={constraintPresentation.violationMessagesByTrackId.get(track.id) ?? []}
              expanded={expandedTrackId === track.id}
              onDragCancel={cancelDrag}
              onDragOver={previewDropTarget}
              onDragStart={() => dragTrack(track.id)}
              onDrop={dropTrack}
              onRemove={() => removeTrack(track.id)}
              onToggleExpand={() => setExpandedTrackId(expandedTrackId === track.id ? null : track.id)}
            />
          ))}
        </div>
      </div>
      {outputsInspectorOpen ? (
        <div className="dialog-backdrop" role="presentation" onClick={() => setOutputsInspectorOpen(false)}>
          <section
            aria-modal="true"
            className="dialog playlist-details-dialog"
            role="dialog"
            aria-labelledby="playlist-outputs-title"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="playlist-details-dialog-head">
              <h2 id="playlist-outputs-title">Copy or export this playlist</h2>
              <button className="button-secondary button-compact" type="button" onClick={() => setOutputsInspectorOpen(false)}>
                Done
              </button>
            </div>
            <div className="playlist-output-actions">
              <button className="button-secondary button-compact" type="button" disabled={playlist.tracks.length === 0} onClick={() => void copyTracklist()}>
                Copy tracklist
              </button>
              <ExportMenu
                playlist={playlist}
                selectedFormat={selectedFormat}
                onExport={() => void dispatchAppCommand(appCommandIds.exportPlaylist)}
                onSelectedFormatChange={setSelectedFormat}
              />
              <button className="button-secondary button-compact" type="button" disabled={!lastExportPath} onClick={() => void dispatchAppCommand(appCommandIds.revealOutput)}>
                {labelForCommand(appCommandIds.revealOutput)}
              </button>
            </div>
            <div className="playlist-output-summary">
              <p><strong>Destination:</strong> {lastExportPath ? containingFolder(lastExportPath) : "Choose during export"}</p>
              <p><strong>Format:</strong> {selectedFormatLabel()}</p>
            </div>
            {appleMusicStatus?.supported ? (
              <div className="shelf-block form apple-music-panel">
                <div className="drawer-panel-head">
                  <h4>Apple Music (macOS)</h4>
                  <span className="chip chip-success">Direct Music app</span>
                </div>
                <p className="drawer-note">
                  Creates the playlist directly in the local Music app and adds matching tracks from your library. Any catalog-only tracks not in your library yet are listed with one-click Open in Music links.
                </p>
                <div className="playlist-output-actions">
                  <button
                    className="button-primary button-compact"
                    type="button"
                    disabled={playlist.tracks.length === 0 || appleMusicBusy}
                    onClick={() => void sendToAppleMusic()}
                  >
                    {appleMusicBusy ? "Sending..." : "Send to Apple Music"}
                  </button>
                </div>
                {appleMusicUnmatched.length > 0 ? (
                  <div className="playlist-support-block">
                    <div className="apple-music-unmatched-header">
                      <strong>Not yet in your local Apple Music library</strong>
                      <span className="chip">{appleMusicUnmatched.length}</span>
                    </div>
                    <ul className="apple-music-unmatched-list">
                      {appleMusicUnmatched.map((track) => (
                        <li className="apple-music-unmatched-row" key={`${track.artist}:${track.title}`}>
                          <div className="apple-music-unmatched-track">
                            <span className="apple-music-unmatched-title" title={track.title}>{track.title}</span>
                            <span className="apple-music-unmatched-artist" title={track.artist}>{track.artist}</span>
                          </div>
                          {track.sourceUrl ? (
                            <button
                              className="button-secondary button-compact"
                              type="button"
                              onClick={() => void openAppleMusicTrack(track.sourceUrl!)}
                            >
                              Open in Music
                            </button>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            ) : null}
            {spotifyStatus ? (
              <div className="shelf-block form apple-music-panel">
                <div className="drawer-panel-head">
                  <h4>Spotify</h4>
                  <span className={spotifyStatus.connected ? "chip chip-success" : "chip"}>
                    {spotifyStatus.connected ? `Connected as ${spotifyStatus.displayName ?? "Spotify user"}` : "Not connected"}
                  </span>
                </div>
                {spotifyStatus.connected ? (
                  <>
                    <p className="drawer-note">
                      Matches each verified track against Spotify&apos;s full catalog (preferring exact ISRC) and creates a new playlist in your account.
                    </p>
                    <label className="field">
                      <span style={{ display: "flex", alignItems: "center", gap: "0.45rem" }}>
                        <input
                          type="checkbox"
                          checked={spotifyPublic}
                          disabled={spotifyBusy}
                          onChange={(event) => setSpotifyPublic(event.target.checked)}
                        />
                        Make Spotify playlist public
                      </span>
                    </label>
                    <div className="playlist-output-actions">
                      <button
                        className="button-primary button-compact"
                        type="button"
                        disabled={playlist.tracks.length === 0 || spotifyBusy}
                        onClick={() => void sendToSpotify()}
                      >
                        {spotifyBusy ? "Publishing..." : "Send to Spotify"}
                      </button>
                      {spotifyPlaylistUrl ? (
                        <button
                          className="button-secondary button-compact"
                          type="button"
                          onClick={() => void openDesktopExternalUrl({ url: spotifyPlaylistUrl })}
                        >
                          Open in Spotify
                        </button>
                      ) : null}
                      <button
                        className="button-secondary button-compact"
                        type="button"
                        disabled={spotifyBusy}
                        onClick={() => void disconnectSpotify()}
                      >
                        Disconnect
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <p className="drawer-note">
                      Connect with your own Spotify Developer app (requires an active Spotify Premium account; no extra developer fee, and tokens stay in your OS keychain).
                    </p>
                    <div className="playlist-output-actions">
                      <button
                        className="button-primary button-compact"
                        type="button"
                        disabled={spotifyBusy}
                        onClick={() => setSpotifySetupOpen((current) => !current)}
                      >
                        {spotifySetupOpen ? "Hide Spotify setup" : "Connect Spotify"}
                      </button>
                    </div>
                    {spotifySetupOpen ? (
                      <div className="playlist-support-block">
                        <strong>3-step free Spotify setup (~2 minutes)</strong>
                        <ol className="drawer-note">
                          <li>
                            Open the Spotify Developer Dashboard and click <strong>Create app</strong> (select <strong>Web API</strong>).
                          </li>
                          <li>
                            Add this exact Redirect URI in your Spotify app settings:
                          </li>
                          <li>
                            Paste your Spotify <strong>Client ID</strong> below and click <strong>Sign in with Spotify</strong>.
                          </li>
                        </ol>
                        <div className="playlist-output-actions">
                          <button
                            className="button-secondary button-compact"
                            type="button"
                            onClick={() => void openDesktopExternalUrl({ url: "https://developer.spotify.com/dashboard" })}
                          >
                            Open Spotify Dashboard
                          </button>
                          <button
                            className="button-secondary button-compact"
                            type="button"
                            onClick={() => void copySpotifyRedirectUri()}
                          >
                            Copy Redirect URI
                          </button>
                        </div>
                        <label className="field">
                          <span>Redirect URI</span>
                          <input readOnly value={spotifyStatus.redirectUri} />
                        </label>
                        <label className="field">
                          <span>Spotify Client ID</span>
                          <input
                            value={spotifyClientIdInput}
                            disabled={spotifyBusy}
                            onChange={(event) => setSpotifyClientIdInput(event.target.value)}
                            placeholder="Paste 32-character Client ID"
                          />
                        </label>
                        <div className="playlist-output-actions">
                          <button
                            className="button-primary button-compact"
                            type="button"
                            disabled={spotifyBusy || spotifyClientIdInput.trim().length < 16}
                            onClick={() => void connectSpotify()}
                          >
                            {spotifyBusy ? "Waiting for browser sign-in..." : "Sign in with Spotify"}
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </>
                )}
                {spotifyUnmatched.length > 0 ? (
                  <div className="playlist-support-block">
                    <div className="apple-music-unmatched-header">
                      <strong>Unmatched on Spotify</strong>
                      <span className="chip">{spotifyUnmatched.length}</span>
                    </div>
                    <ul className="apple-music-unmatched-list">
                      {spotifyUnmatched.map((track) => (
                        <li className="apple-music-unmatched-row" key={`${track.artist}:${track.title}`}>
                          <div className="apple-music-unmatched-track">
                            <span className="apple-music-unmatched-title" title={track.title}>{track.title}</span>
                            <span className="apple-music-unmatched-artist" title={track.artist}>{track.artist}</span>
                          </div>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            ) : null}
            {playlist.tracks.length === 0 ? <p className="muted">Add verified tracks before exporting.</p> : null}
            {outputStatus ? <p className={outputStatus.tone}>{outputStatus.message}</p> : null}
          </section>
        </div>
      ) : null}
      {detailsInspectorOpen ? (
        <div className="dialog-backdrop" role="presentation" onClick={() => setDetailsInspectorOpen(false)}>
          <section
            aria-modal="true"
            className="dialog playlist-details-dialog"
            role="dialog"
            aria-labelledby="playlist-details-title"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="playlist-details-dialog-head">
              <h2 id="playlist-details-title">Playlist details</h2>
              <button className="button-secondary button-compact" type="button" onClick={() => setDetailsInspectorOpen(false)}>
                Done
              </button>
            </div>
            <div className="form playlist-edit">
              <label className="field">
                <span>Title</span>
                <input value={playlist.title ?? ""} onChange={(event) => updatePlaylistText("title", event.target.value)} placeholder="Untitled CutList" />
              </label>
              <label className="field">
                <span>Mood</span>
                <textarea rows={3} value={playlist.mood ?? ""} onChange={(event) => updatePlaylistText("mood", event.target.value)} placeholder="Describe the current mood." />
              </label>
              <label className="field">
                <span>Arc</span>
                <textarea rows={3} value={playlist.arc ?? ""} onChange={(event) => updatePlaylistText("arc", event.target.value)} placeholder="Describe the sequence or emotional arc." />
              </label>
            </div>
          </section>
        </div>
      ) : null}
      {confirmResetOpen ? (
        <ConfirmDialog
          title="Start a new session?"
          message="This clears the local playlist, curator messages, and review history. This cannot be undone."
          confirmLabel="New session"
          onCancel={() => setConfirmResetOpen(false)}
          onConfirm={confirmResetDraft}
        />
      ) : null}
    </section>
  );
}
