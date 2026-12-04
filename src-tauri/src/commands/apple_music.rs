// Local macOS Apple Music integration via direct Music.app JXA scripting (osascript):
// - Sending playlists creates a user playlist in Music.app, matches tracks in the user's
//   local/cloud library, and returns any catalog-only tracks with their Apple Music URLs.
// - Importing reads user playlists and track metadata directly from Music.app.
// All dynamic values pass through environment variables (never interpolated into JXA).

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
#[cfg(target_os = "macos")]
use std::process::Command;

use crate::error::DesktopError;

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AppleMusicTrackInput {
    pub(crate) title: String,
    pub(crate) artist: String,
    #[serde(default)]
    pub(crate) album: Option<String>,
    #[serde(default)]
    pub(crate) source_id: Option<String>,
    #[serde(default)]
    pub(crate) source_url: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AppleMusicSendPayload {
    pub(crate) playlist_title: String,
    pub(crate) tracks: Vec<AppleMusicTrackInput>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AppleMusicReadPlaylistPayload {
    #[serde(default)]
    pub(crate) playlist_id: Option<String>,
    pub(crate) playlist_name: String,
}

pub(crate) fn sanitize_playlist_name(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        "The CutList Playlist".to_string()
    } else {
        trimmed.chars().take(120).collect()
    }
}

pub(crate) fn build_send_payload(playlist_title: &str, tracks: &[AppleMusicTrackInput]) -> Value {
    let items: Vec<Value> = tracks
        .iter()
        .map(|track| {
            json!({
                "title": track.title,
                "artist": track.artist,
                "album": track.album,
                "sourceId": track.source_id,
                "sourceUrl": track.source_url
            })
        })
        .collect();
    json!({
        "playlistName": sanitize_playlist_name(playlist_title),
        "tracks": items
    })
}

#[cfg(target_os = "macos")]
fn run_jxa(script: &str, env_vars: &[(&str, &str)]) -> Result<String, DesktopError> {
    let mut command = Command::new("osascript");
    command.args(["-l", "JavaScript", "-e", script]);
    for (key, value) in env_vars {
        command.env(key, value);
    }
    let output = command.output().map_err(|error| {
        DesktopError::new(
            "spawn_failed",
            format!("Failed to run osascript for Apple Music: {error}"),
        )
    })?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let message = if stderr.contains("-1743")
            || stderr.to_lowercase().contains("not authorized")
        {
            "macOS denied Automation access to Music. Allow The CutList under System Settings -> Privacy & Security -> Automation.".to_string()
        } else if stderr.is_empty() {
            "Apple Music scripting command failed.".to_string()
        } else {
            format!("Apple Music command failed: {stderr}")
        };
        return Err(DesktopError::new("export_failed", message));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

#[cfg(target_os = "macos")]
const JXA_LIST_PLAYLISTS: &str = r#"
const app = Application("Music");
const playlists = app.userPlaylists();
const result = [];
for (let i = 0; i < playlists.length; i++) {
  try {
    const p = playlists[i];
    const special = p.specialKind();
    if (special && special !== "none") continue;
    const count = p.tracks.length;
    if (count <= 0) continue;
    result.push({
      id: String(p.persistentID()),
      name: String(p.name()),
      trackCount: count
    });
  } catch (_) {}
}
JSON.stringify({ playlists: result });
"#;

#[cfg(target_os = "macos")]
const JXA_READ_PLAYLIST: &str = r#"
ObjC.import("Foundation");
function envVar(name) {
  const value = $.NSProcessInfo.processInfo.environment.objectForKey(name);
  return value && !value.isNil() ? ObjC.unwrap(value) : "";
}
const targetId = envVar("CUTLIST_APPLE_MUSIC_PLAYLIST_ID");
const targetName = envVar("CUTLIST_APPLE_MUSIC_PLAYLIST_NAME");
const app = Application("Music");
const playlists = app.userPlaylists();
let found = null;
for (let i = 0; i < playlists.length; i++) {
  try {
    const p = playlists[i];
    if (targetId && String(p.persistentID()) === targetId) {
      found = p;
      break;
    }
    if (!found && targetName && String(p.name()) === targetName) {
      found = p;
    }
  } catch (_) {}
}
if (!found) {
  throw new Error("Playlist not found in Apple Music.");
}
const tracks = [];
const list = found.tracks();
for (let i = 0; i < list.length; i++) {
  try {
    const t = list[i];
    const title = String(t.name() || "").trim();
    const artist = String(t.artist() || "").trim();
    if (!title) continue;
    const albumRaw = String(t.album() || "").trim();
    const durationSec = Number(t.duration());
    tracks.push({
      title,
      artist,
      album: albumRaw || null,
      durationMs: Number.isFinite(durationSec) && durationSec > 0 ? Math.round(durationSec * 1000) : null
    });
  } catch (_) {}
}
JSON.stringify({ playlistName: String(found.name()), tracks });
"#;

#[cfg(target_os = "macos")]
const JXA_SEND_LIBRARY_PLAYLIST: &str = r#"
ObjC.import("Foundation");
function envVar(name) {
  const value = $.NSProcessInfo.processInfo.environment.objectForKey(name);
  return value && !value.isNil() ? ObjC.unwrap(value) : "";
}
function norm(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, " ")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
function normArtist(value) {
  return norm(value).replace(/^the\s+/, "").trim();
}
function stripTags(value) {
  return String(value || "").replace(/\([^)]*\)|\[[^\]]*\]/g, " ").replace(/\s+/g, " ").trim();
}
function findLibraryTrack(app, library, item) {
  const targetTitle = norm(item.title);
  const targetArtist = normArtist(item.artist);
  const queries = [item.title];
  const stripped = stripTags(item.title);
  if (stripped && stripped !== item.title) {
    queries.push(stripped);
  }
  for (const query of queries) {
    let hits = [];
    try {
      hits = app.search(library, { for: query }) || [];
    } catch (_) {
      hits = [];
    }
    for (let i = 0; i < hits.length; i++) {
      const candidate = hits[i];
      const candTitle = norm(candidate.name());
      const candArtist = normArtist(candidate.artist());
      if (
        candTitle === targetTitle &&
        (!targetArtist || candArtist === targetArtist || candArtist.includes(targetArtist) || targetArtist.includes(candArtist))
      ) {
        return candidate;
      }
    }
  }
  return null;
}
const payload = JSON.parse(envVar("CUTLIST_APPLE_MUSIC_PAYLOAD"));
const app = Application("Music");
const library = app.libraryPlaylists[0];
const playlist = app.UserPlaylist({ name: payload.playlistName }).make();
let matchedCount = 0;
const unmatchedTracks = [];
for (const item of payload.tracks) {
  const matchedTrack = findLibraryTrack(app, library, item);
  if (matchedTrack) {
    matchedTrack.duplicate({ to: playlist });
    matchedCount += 1;
  } else {
    unmatchedTracks.push({
      title: item.title,
      artist: item.artist,
      sourceUrl: item.sourceUrl || null
    });
  }
}
JSON.stringify({
  status: "sent",
  playlistName: payload.playlistName,
  matchedCount,
  unmatchedTracks
});
"#;

#[tauri::command]
pub async fn desktop_get_apple_music_status() -> Result<Value, DesktopError> {
    Ok(json!({
        "supported": cfg!(target_os = "macos")
    }))
}

#[tauri::command]
pub async fn desktop_send_to_apple_music(payload: Option<Value>) -> Result<Value, DesktopError> {
    let payload_value = payload.ok_or_else(|| {
        DesktopError::new("invalid_payload", "Apple Music send payload is missing.")
    })?;
    let request: AppleMusicSendPayload =
        serde_json::from_value(payload_value).map_err(|error| {
            DesktopError::new(
                "invalid_payload",
                format!("Invalid Apple Music send payload: {error}"),
            )
        })?;
    if request.tracks.is_empty() {
        return Err(DesktopError::new(
            "invalid_payload",
            "Add at least one track before sending to Apple Music.",
        ));
    }

    #[cfg(target_os = "macos")]
    {
        tauri::async_runtime::spawn_blocking(move || {
            let send_payload = build_send_payload(&request.playlist_title, &request.tracks);
            let serialized = serde_json::to_string(&send_payload).map_err(|error| {
                DesktopError::new(
                    "export_failed",
                    format!("Failed to serialize Apple Music payload: {error}"),
                )
            })?;
            let stdout = run_jxa(
                JXA_SEND_LIBRARY_PLAYLIST,
                &[("CUTLIST_APPLE_MUSIC_PAYLOAD", &serialized)],
            )?;
            serde_json::from_str::<Value>(&stdout).map_err(|error| {
                DesktopError::new(
                    "backend_protocol",
                    format!("Failed to parse Apple Music response: {error}"),
                )
            })
        })
        .await
        .map_err(|error| {
            DesktopError::new(
                "spawn_failed",
                format!("Apple Music send task failed: {error}"),
            )
        })?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = request;
        Err(DesktopError::new(
            "export_failed",
            "Direct Apple Music integration is only available on macOS.",
        ))
    }
}

#[tauri::command]
pub async fn desktop_list_apple_music_playlists() -> Result<Value, DesktopError> {
    #[cfg(target_os = "macos")]
    {
        tauri::async_runtime::spawn_blocking(move || {
            let stdout = run_jxa(JXA_LIST_PLAYLISTS, &[])?;
            serde_json::from_str::<Value>(&stdout).map_err(|error| {
                DesktopError::new(
                    "backend_protocol",
                    format!("Failed to parse Apple Music playlists: {error}"),
                )
            })
        })
        .await
        .map_err(|error| {
            DesktopError::new(
                "spawn_failed",
                format!("Apple Music playlist list task failed: {error}"),
            )
        })?
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err(DesktopError::new(
            "export_failed",
            "Direct Apple Music integration is only available on macOS.",
        ))
    }
}

#[tauri::command]
pub async fn desktop_read_apple_music_playlist(
    payload: Option<Value>,
) -> Result<Value, DesktopError> {
    let payload_value = payload.ok_or_else(|| {
        DesktopError::new(
            "invalid_payload",
            "Apple Music playlist payload is missing.",
        )
    })?;
    let request: AppleMusicReadPlaylistPayload =
        serde_json::from_value(payload_value).map_err(|error| {
            DesktopError::new(
                "invalid_payload",
                format!("Invalid Apple Music playlist payload: {error}"),
            )
        })?;
    if request.playlist_name.trim().is_empty()
        && request
            .playlist_id
            .as_deref()
            .unwrap_or("")
            .trim()
            .is_empty()
    {
        return Err(DesktopError::new(
            "invalid_payload",
            "Select an Apple Music playlist to import.",
        ));
    }

    #[cfg(target_os = "macos")]
    {
        tauri::async_runtime::spawn_blocking(move || {
            let playlist_id = request.playlist_id.unwrap_or_default();
            let stdout = run_jxa(
                JXA_READ_PLAYLIST,
                &[
                    ("CUTLIST_APPLE_MUSIC_PLAYLIST_ID", &playlist_id),
                    ("CUTLIST_APPLE_MUSIC_PLAYLIST_NAME", &request.playlist_name),
                ],
            )?;
            serde_json::from_str::<Value>(&stdout).map_err(|error| {
                DesktopError::new(
                    "backend_protocol",
                    format!("Failed to parse Apple Music playlist tracks: {error}"),
                )
            })
        })
        .await
        .map_err(|error| {
            DesktopError::new(
                "spawn_failed",
                format!("Apple Music read task failed: {error}"),
            )
        })?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = request;
        Err(DesktopError::new(
            "export_failed",
            "Direct Apple Music integration is only available on macOS.",
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_empty_and_long_playlist_names() {
        assert_eq!(sanitize_playlist_name("   "), "The CutList Playlist");
        assert_eq!(sanitize_playlist_name("  Night Drive "), "Night Drive");
        let long = "a".repeat(200);
        assert_eq!(sanitize_playlist_name(&long).len(), 120);
    }

    #[test]
    fn builds_send_payload_with_sanitized_playlist_name() {
        let payload = build_send_payload(
            "  Motorik Drive ",
            &[AppleMusicTrackInput {
                title: "Disorder".to_string(),
                artist: "Joy Division".to_string(),
                album: Some("Unknown Pleasures".to_string()),
                source_id: Some("12345".to_string()),
                source_url: Some("https://music.apple.com/us/album/disorder/12345".to_string()),
            }],
        );
        assert_eq!(payload["playlistName"], "Motorik Drive");
        assert_eq!(payload["tracks"][0]["title"], "Disorder");
        assert_eq!(payload["tracks"][0]["sourceId"], "12345");
    }
}
