import type {
  AnalyzePlaylistRequest,
  AnalyzePlaylistResponse,
  CuratorProgressEvent,
  CuratorResponse,
  ExportRequest,
  ImportChatRequest,
  ImportChatResponse,
  PlaylistMessageRequest,
  ResolvedUserRequestPlan,
  UserRequestPlanRequest,
  VerifyRequest,
  VerifyResponse
} from "@/types/playlist";
import type { PersistedWorkspaceStateV1 } from "@/lib/playlist/io/localDraft";
import type { CuratorPersona, KeychainProvider, LLMProvider } from "@/lib/shared/settingsSchemas";

// Reported by desktop commands that spawn the Node backend (see classifyBackendError in
// src/lib/desktop/errors.ts, which is where most of these are actually produced).
// runtime_missing/spawn_failed/backend_protocol/cancelled are classified by Rust itself
// at the process boundary; the rest come from the Node backend's own exception types.
export type DesktopErrorCode =
  | "runtime_missing"
  | "spawn_failed"
  | "backend_protocol"
  | "invalid_payload"
  | "cancelled"
  | "llm_unconfigured"
  | "llm_timeout"
  | "llm_malformed_response"
  | "provider_unreachable"
  | "export_failed"
  | "workspace_unreadable"
  | "unknown";

export type DesktopError = {
  code: DesktopErrorCode;
  message: string;
};

export const desktopCommandNames = {
  analyzePlaylist: "desktop_analyze_playlist",
  cancelRequest: "desktop_cancel_request",
  connectSpotify: "desktop_connect_spotify",
  deleteProviderSecret: "desktop_delete_provider_secret",
  disconnectSpotify: "desktop_disconnect_spotify",
  exportPlaylist: "desktop_export_playlist",
  getAppleMusicStatus: "desktop_get_apple_music_status",
  getLlmSetup: "desktop_get_llm_setup",
  getLogPath: "desktop_get_log_path",
  getSpotifyStatus: "desktop_get_spotify_status",
  getWorkspaceState: "desktop_get_workspace_state",
  importChat: "desktop_import_chat",
  listAppleMusicPlaylists: "desktop_list_apple_music_playlists",
  listSpotifyPlaylists: "desktop_list_spotify_playlists",
  openExternalUrl: "desktop_open_external_url",
  planUserRequest: "desktop_plan_user_request",
  playlistMessage: "desktop_playlist_message",
  quarantineWorkspaceState: "desktop_quarantine_workspace_state",
  quit: "desktop_quit",
  readAppleMusicPlaylist: "desktop_read_apple_music_playlist",
  readSpotifyPlaylist: "desktop_read_spotify_playlist",
  revealInFileManager: "desktop_reveal_in_file_manager",
  saveLlmSetup: "desktop_save_llm_setup",
  saveWorkspaceState: "desktop_save_workspace_state",
  sendToAppleMusic: "desktop_send_to_apple_music",
  sendToSpotify: "desktop_send_to_spotify",
  setProviderSecret: "desktop_set_provider_secret",
  testLlmSetup: "desktop_test_llm_setup",
  toggleDevTools: "desktop_toggle_devtools",
  verifyTracks: "desktop_verify_tracks"
} as const;

export const desktopProgressEventName = "cutlist://curator-progress";

export type DesktopCommandName = (typeof desktopCommandNames)[keyof typeof desktopCommandNames];

export type { CuratorPersona, KeychainProvider, LLMProvider };

export type LLMSetupStatus = {
  provider: LLMProvider;
  model: string;
  ollamaBaseUrl?: string;
  timeoutMs: number;
  curatorPersona: CuratorPersona;
  configured: boolean;
  keyPresent: boolean;
  llmAssistedMatchReviewEnabled: boolean;
  keySource: "env" | "keychain" | "not_required" | "missing";
  envOverrides: {
    provider: boolean;
    key: boolean;
    model: boolean;
    timeout: boolean;
  };
};

// No apiKey field: provider keys go straight to the OS keychain via
// desktop_set_provider_secret, never through this payload or the local settings file.
export type LLMSetupPayload = {
  provider?: LLMProvider;
  curatorPersona?: CuratorPersona;
  model?: string;
  timeoutMs?: number;
  ollamaBaseUrl?: string;
  llmAssistedMatchReviewEnabled?: boolean;
};

export type SetProviderSecretPayload = {
  provider: KeychainProvider;
  secret: string;
};

export type DeleteProviderSecretPayload = {
  provider: KeychainProvider;
};

export type SetProviderSecretResult = {
  ok: true;
};

export type DeleteProviderSecretResult = {
  ok: true;
};

export type LLMSetupResponse = {
  status: LLMSetupStatus;
  localSettingsPresent: boolean;
};

export type LLMSetupTestResponse = {
  ok: boolean;
  message: string;
  status: LLMSetupStatus;
};

export type DesktopProgressPayload = {
  requestId: string;
  event: CuratorProgressEvent;
};

export type DesktopPlaylistMessagePayload = PlaylistMessageRequest & {
  requestId: string;
};

export type DesktopAnalyzePayload = AnalyzePlaylistRequest;
export type DesktopVerifyPayload = VerifyRequest;
export type DesktopImportPayload = ImportChatRequest;
export type DesktopExportPayload = ExportRequest;
export type DesktopUserRequestPlanPayload = UserRequestPlanRequest;

export type DesktopExportResult =
  | {
    status: "saved";
    filename: string;
    path: string;
  }
  | {
    status: "cancelled";
  };

export type DesktopWorkspaceStatePayload = {
  state: PersistedWorkspaceStateV1 | null;
};

export type DesktopWorkspaceStateResponse = {
  state: PersistedWorkspaceStateV1 | null;
};

// Reported by the native `desktop_get_workspace_state` Rust command, which reads the
// workspace file directly and does not run it through Zod. "unreadable" means the file's
// JSON could not even be parsed; Rust has already moved it aside to `recoveredPath`.
// A file that parses as JSON but fails our Zod schema still comes back as "ok" here —
// the client validates that with validatePersistedWorkspaceStateValue and, if invalid,
// calls quarantineWorkspaceState itself before treating the workspace as empty.
export type DesktopWorkspaceStateReadStatus = "ok" | "empty" | "unreadable";

export type DesktopWorkspaceStateReadResult = {
  status: DesktopWorkspaceStateReadStatus;
  state: unknown;
  recoveredPath: string | null;
};

export type DesktopQuarantineWorkspaceStateResult = {
  recoveredPath: string | null;
};

export type DesktopLogPathResult = {
  path: string;
};

export type DesktopRevealPathPayload = {
  path: string;
};

// Only URLs on the Rust-side allowlist (GitHub project links and Apple Music URLs) are accepted.
export type DesktopOpenExternalUrlPayload = {
  url: string;
};

export type AppleMusicStatusResult = {
  supported: boolean;
};

export type AppleMusicSendTrackInput = {
  title: string;
  artist: string;
  album?: string | null;
  sourceId?: string | null;
  sourceUrl?: string | null;
};

export type AppleMusicSendPayload = {
  playlistTitle: string;
  tracks: AppleMusicSendTrackInput[];
};

export type AppleMusicUnmatchedTrack = {
  title: string;
  artist: string;
  sourceUrl: string | null;
};

export type AppleMusicSendResult = {
  status: "sent";
  playlistName: string;
  matchedCount: number;
  unmatchedTracks: AppleMusicUnmatchedTrack[];
};

export type AppleMusicPlaylistSummary = {
  id: string;
  name: string;
  trackCount: number;
};

export type AppleMusicListPlaylistsResult = {
  playlists: AppleMusicPlaylistSummary[];
};

export type AppleMusicReadPlaylistPayload = {
  playlistId?: string | null;
  playlistName: string;
};

export type AppleMusicReadPlaylistTrack = {
  title: string;
  artist: string;
  album: string | null;
  durationMs: number | null;
};

export type AppleMusicReadPlaylistResult = {
  playlistName: string;
  tracks: AppleMusicReadPlaylistTrack[];
};

export type SpotifyStatusResult = {
  configured: boolean;
  connected: boolean;
  clientId: string | null;
  displayName: string | null;
  redirectUri: string;
};

export type SpotifyConnectPayload = {
  clientId: string;
};

export type SpotifySendTrackInput = {
  title: string;
  artist: string;
  album?: string | null;
  isrc?: string | null;
  spotifyId?: string | null;
};

export type SpotifySendPayload = {
  playlistTitle: string;
  playlistDescription?: string | null;
  isPublic?: boolean;
  tracks: SpotifySendTrackInput[];
};

export type SpotifyUnmatchedTrack = {
  title: string;
  artist: string;
};

export type SpotifySendResult = {
  status: "sent";
  playlistName: string;
  playlistUrl: string | null;
  matchedCount: number;
  unmatchedTracks: SpotifyUnmatchedTrack[];
};

export type SpotifyPlaylistSummary = {
  id: string;
  name: string;
  trackCount: number;
};

export type SpotifyListPlaylistsResult = {
  playlists: SpotifyPlaylistSummary[];
};

export type SpotifyReadPlaylistPayload = {
  playlistId: string;
  playlistName: string;
};

export type SpotifyReadPlaylistTrack = {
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
};

export type SpotifyReadPlaylistResult = {
  playlistName: string;
  tracks: SpotifyReadPlaylistTrack[];
};

export type DesktopBackendPayloadMap = {
  analyzePlaylist: DesktopAnalyzePayload;
  connectSpotify: SpotifyConnectPayload;
  disconnectSpotify: undefined;
  exportPlaylist: DesktopExportPayload;
  getAppleMusicStatus: undefined;
  getLlmSetup: undefined;
  getLogPath: undefined;
  getSpotifyStatus: undefined;
  getWorkspaceState: undefined;
  importChat: DesktopImportPayload;
  listAppleMusicPlaylists: undefined;
  listSpotifyPlaylists: undefined;
  openExternalUrl: DesktopOpenExternalUrlPayload;
  planUserRequest: DesktopUserRequestPlanPayload;
  playlistMessage: DesktopPlaylistMessagePayload;
  quarantineWorkspaceState: undefined;
  quit: undefined;
  readAppleMusicPlaylist: AppleMusicReadPlaylistPayload;
  readSpotifyPlaylist: SpotifyReadPlaylistPayload;
  revealInFileManager: DesktopRevealPathPayload;
  saveLlmSetup: LLMSetupPayload;
  saveWorkspaceState: DesktopWorkspaceStatePayload;
  sendToAppleMusic: AppleMusicSendPayload;
  sendToSpotify: SpotifySendPayload;
  setProviderSecret: SetProviderSecretPayload;
  deleteProviderSecret: DeleteProviderSecretPayload;
  testLlmSetup: LLMSetupPayload;
  toggleDevTools: undefined;
  verifyTracks: DesktopVerifyPayload;
};

export type DesktopBackendResultMap = {
  analyzePlaylist: AnalyzePlaylistResponse;
  connectSpotify: SpotifyStatusResult;
  disconnectSpotify: {
    ok: true;
  };
  exportPlaylist: DesktopExportResult;
  getAppleMusicStatus: AppleMusicStatusResult;
  getLlmSetup: LLMSetupResponse;
  getLogPath: DesktopLogPathResult;
  getSpotifyStatus: SpotifyStatusResult;
  getWorkspaceState: DesktopWorkspaceStateReadResult;
  importChat: ImportChatResponse;
  listAppleMusicPlaylists: AppleMusicListPlaylistsResult;
  listSpotifyPlaylists: SpotifyListPlaylistsResult;
  openExternalUrl: {
    ok: true;
  };
  planUserRequest: ResolvedUserRequestPlan;
  playlistMessage: CuratorResponse;
  quarantineWorkspaceState: DesktopQuarantineWorkspaceStateResult;
  quit: {
    ok: true;
  };
  readAppleMusicPlaylist: AppleMusicReadPlaylistResult;
  readSpotifyPlaylist: SpotifyReadPlaylistResult;
  revealInFileManager: {
    ok: true;
  };
  saveLlmSetup: LLMSetupResponse;
  saveWorkspaceState: DesktopWorkspaceStateResponse;
  sendToAppleMusic: AppleMusicSendResult;
  sendToSpotify: SpotifySendResult;
  setProviderSecret: SetProviderSecretResult;
  deleteProviderSecret: DeleteProviderSecretResult;
  testLlmSetup: LLMSetupTestResponse;
  toggleDevTools: {
    ok: true;
  };
  verifyTracks: VerifyResponse;
};
