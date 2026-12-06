// Local Spotify Web API integration (bring-your-own free Client ID + OAuth 2.0 PKCE):
// - OAuth tokens stay strictly in the OS keychain and are passed to the Node backend over
//   stdin for Spotify commands only; the webview never receives access or refresh tokens.
// - Node handles PKCE loopback login, token refresh, catalog search, and playlist calls.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::AppHandle;

use crate::backend::{run_backend_command, CommandEnvelope, DesktopState};
use crate::error::DesktopError;
use crate::secrets::{
    delete_spotify_session_json, get_spotify_session_json, set_spotify_session_json,
};

pub(crate) const SPOTIFY_REDIRECT_URI: &str = "http://127.0.0.1:43821/callback";

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoredSpotifySession {
    pub(crate) client_id: String,
    pub(crate) user_id: String,
    pub(crate) display_name: String,
    pub(crate) access_token: String,
    pub(crate) refresh_token: String,
    pub(crate) expires_at: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnectSpotifyPayload {
    client_id: String,
}

pub(crate) fn validate_spotify_client_id(raw: &str) -> Result<String, DesktopError> {
    let trimmed = raw.trim();
    let valid = trimmed.len() >= 16
        && trimmed.len() <= 64
        && trimmed
            .chars()
            .all(|character| character.is_ascii_alphanumeric());
    if !valid {
        return Err(DesktopError::new(
            "invalid_payload",
            "Enter a valid Spotify Client ID from your Spotify Developer Dashboard (32 alphanumeric characters).",
        ));
    }
    Ok(trimmed.to_string())
}

fn load_stored_session() -> Option<StoredSpotifySession> {
    let raw = get_spotify_session_json()?;
    serde_json::from_str::<StoredSpotifySession>(&raw).ok()
}

fn save_stored_session(session: &StoredSpotifySession) -> Result<(), DesktopError> {
    let serialized = serde_json::to_string(session).map_err(|error| {
        DesktopError::new(
            "export_failed",
            format!("Failed to serialize Spotify session: {error}"),
        )
    })?;
    set_spotify_session_json(&serialized)
        .map_err(|message| DesktopError::new("export_failed", message))
}

fn persist_updated_session_and_strip(mut response: Value) -> Result<Value, DesktopError> {
    if let Some(object) = response.as_object_mut() {
        if let Some(updated) = object.remove("updatedSession") {
            if !updated.is_null() {
                let parsed: StoredSpotifySession =
                    serde_json::from_value(updated).map_err(|error| {
                        DesktopError::new(
                            "backend_protocol",
                            format!("Failed to parse refreshed Spotify session: {error}"),
                        )
                    })?;
                save_stored_session(&parsed)?;
            }
        }
    }
    Ok(response)
}

pub(crate) fn status_json_from_session(session: Option<&StoredSpotifySession>) -> Value {
    match session {
        Some(stored) => json!({
            "configured": true,
            "connected": true,
            "clientId": stored.client_id,
            "displayName": stored.display_name,
            "redirectUri": SPOTIFY_REDIRECT_URI
        }),
        None => json!({
            "configured": false,
            "connected": false,
            "clientId": null,
            "displayName": null,
            "redirectUri": SPOTIFY_REDIRECT_URI
        }),
    }
}

#[tauri::command]
pub async fn desktop_get_spotify_status() -> Result<Value, DesktopError> {
    tauri::async_runtime::spawn_blocking(move || {
        let session = load_stored_session();
        Ok(status_json_from_session(session.as_ref()))
    })
    .await
    .map_err(|error| {
        DesktopError::new(
            "spawn_failed",
            format!("Spotify status task failed: {error}"),
        )
    })?
}

#[tauri::command]
pub async fn desktop_disconnect_spotify() -> Result<Value, DesktopError> {
    tauri::async_runtime::spawn_blocking(move || {
        delete_spotify_session_json()
            .map_err(|message| DesktopError::new("export_failed", message))?;
        Ok(json!({ "ok": true }))
    })
    .await
    .map_err(|error| {
        DesktopError::new(
            "spawn_failed",
            format!("Spotify disconnect task failed: {error}"),
        )
    })?
}

#[tauri::command]
pub async fn desktop_connect_spotify(
    app: AppHandle,
    state: tauri::State<'_, DesktopState>,
    payload: Option<Value>,
) -> Result<Value, DesktopError> {
    let payload_value = payload.ok_or_else(|| {
        DesktopError::new("invalid_payload", "Spotify connect payload is missing.")
    })?;
    let request: ConnectSpotifyPayload =
        serde_json::from_value(payload_value).map_err(|error| {
            DesktopError::new(
                "invalid_payload",
                format!("Invalid Spotify connect payload: {error}"),
            )
        })?;
    let client_id = validate_spotify_client_id(&request.client_id)?;
    let state = state.inner().clone();

    tauri::async_runtime::spawn_blocking(move || {
        let response = run_backend_command(
            &app,
            &state,
            None,
            CommandEnvelope {
                command: "connectSpotify".to_string(),
                payload: Some(json!({
                    "clientId": client_id,
                    "redirectUri": SPOTIFY_REDIRECT_URI
                })),
            },
        )?;
        let session: StoredSpotifySession = serde_json::from_value(response["session"].clone())
            .map_err(|error| {
                DesktopError::new(
                    "backend_protocol",
                    format!("Failed to parse Spotify OAuth session: {error}"),
                )
            })?;
        save_stored_session(&session)?;
        Ok(status_json_from_session(Some(&session)))
    })
    .await
    .map_err(|error| {
        DesktopError::new(
            "spawn_failed",
            format!("Spotify connect task failed: {error}"),
        )
    })?
}

#[tauri::command]
pub async fn desktop_send_to_spotify(
    app: AppHandle,
    state: tauri::State<'_, DesktopState>,
    payload: Option<Value>,
) -> Result<Value, DesktopError> {
    let mut payload_value = payload
        .ok_or_else(|| DesktopError::new("invalid_payload", "Spotify send payload is missing."))?;
    let state = state.inner().clone();

    tauri::async_runtime::spawn_blocking(move || {
        let session = load_stored_session().ok_or_else(|| {
            DesktopError::new(
                "invalid_payload",
                "Connect your Spotify account before sending a playlist.",
            )
        })?;
        let Some(object) = payload_value.as_object_mut() else {
            return Err(DesktopError::new(
                "invalid_payload",
                "Spotify send payload must be a JSON object.",
            ));
        };
        object.insert(
            "session".to_string(),
            serde_json::to_value(&session).map_err(|error| {
                DesktopError::new(
                    "export_failed",
                    format!("Failed to attach Spotify session: {error}"),
                )
            })?,
        );
        let response = run_backend_command(
            &app,
            &state,
            None,
            CommandEnvelope {
                command: "sendToSpotify".to_string(),
                payload: Some(payload_value),
            },
        )?;
        persist_updated_session_and_strip(response)
    })
    .await
    .map_err(|error| {
        DesktopError::new("spawn_failed", format!("Spotify send task failed: {error}"))
    })?
}

#[tauri::command]
pub async fn desktop_list_spotify_playlists(
    app: AppHandle,
    state: tauri::State<'_, DesktopState>,
) -> Result<Value, DesktopError> {
    let state = state.inner().clone();

    tauri::async_runtime::spawn_blocking(move || {
        let session = load_stored_session().ok_or_else(|| {
            DesktopError::new(
                "invalid_payload",
                "Connect your Spotify account in Outputs before importing Spotify playlists.",
            )
        })?;
        let response = run_backend_command(
            &app,
            &state,
            None,
            CommandEnvelope {
                command: "listSpotifyPlaylists".to_string(),
                payload: Some(json!({ "session": session })),
            },
        )?;
        persist_updated_session_and_strip(response)
    })
    .await
    .map_err(|error| {
        DesktopError::new(
            "spawn_failed",
            format!("Spotify playlist list task failed: {error}"),
        )
    })?
}

#[tauri::command]
pub async fn desktop_read_spotify_playlist(
    app: AppHandle,
    state: tauri::State<'_, DesktopState>,
    payload: Option<Value>,
) -> Result<Value, DesktopError> {
    let mut payload_value = payload.ok_or_else(|| {
        DesktopError::new("invalid_payload", "Spotify playlist payload is missing.")
    })?;
    let state = state.inner().clone();

    tauri::async_runtime::spawn_blocking(move || {
        let session = load_stored_session().ok_or_else(|| {
            DesktopError::new(
                "invalid_payload",
                "Connect your Spotify account in Outputs before importing Spotify playlists.",
            )
        })?;
        let Some(object) = payload_value.as_object_mut() else {
            return Err(DesktopError::new(
                "invalid_payload",
                "Spotify playlist payload must be a JSON object.",
            ));
        };
        object.insert(
            "session".to_string(),
            serde_json::to_value(&session).map_err(|error| {
                DesktopError::new(
                    "export_failed",
                    format!("Failed to attach Spotify session: {error}"),
                )
            })?,
        );
        let response = run_backend_command(
            &app,
            &state,
            None,
            CommandEnvelope {
                command: "readSpotifyPlaylist".to_string(),
                payload: Some(payload_value),
            },
        )?;
        persist_updated_session_and_strip(response)
    })
    .await
    .map_err(|error| {
        DesktopError::new(
            "spawn_failed",
            format!("Spotify playlist read task failed: {error}"),
        )
    })?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_spotify_client_id_format() {
        assert_eq!(
            validate_spotify_client_id("  0123456789abcdef0123456789abcdef  ").unwrap(),
            "0123456789abcdef0123456789abcdef"
        );
        assert!(validate_spotify_client_id("short").is_err());
        assert!(validate_spotify_client_id("invalid chars !@#$%^&*()_+123456").is_err());
    }

    #[test]
    fn status_json_never_exposes_tokens() {
        let session = StoredSpotifySession {
            client_id: "0123456789abcdef0123456789abcdef".to_string(),
            user_id: "user123".to_string(),
            display_name: "Listener".to_string(),
            access_token: "secret-access-token".to_string(),
            refresh_token: "secret-refresh-token".to_string(),
            expires_at: 9999999999,
        };
        let status = status_json_from_session(Some(&session));
        let serialized = status.to_string();
        assert!(!serialized.contains("secret-access-token"));
        assert!(!serialized.contains("secret-refresh-token"));
        assert_eq!(status["connected"], true);
        assert_eq!(status["displayName"], "Listener");
        assert_eq!(status["redirectUri"], SPOTIFY_REDIRECT_URI);
    }
}
