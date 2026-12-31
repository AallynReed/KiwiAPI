//! `/v1/server-assets`: an archive of the game's buildings, in packs. Only
//! the holder of a key gets them. `scripts/server_assets.py` writes everything read here, under
//! `server_assets_dir`: `index.json`, `<pack>/<version>.tar.gz` and `keys`, a
//! line per holder with a name and the SHA-256 of its key.

use std::path::{Path, PathBuf};

use axum::{
    Router,
    extract::{Path as UrlPath, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use sha2::{Digest, Sha256};

use crate::{
    auth::{extract::bearer, tokens::ct_eq},
    error::{ApiError, ApiResult, ErrorCode},
    state::AppState,
};

pub fn router() -> Router<AppState> {
    Router::new().route("/v1/server-assets", get(index)).route("/v1/server-assets/{pack}/{version}", get(pack))
}

/// The holder a line of `keys` gives `key` to.
fn holder<'a>(keys: &'a str, key: &str) -> Option<&'a str> {
    let sha = hex::encode(Sha256::digest(key));
    keys.lines()
        .filter_map(|line| line.trim().split_once(' '))
        .find(|(_, held)| ct_eq(held.trim().as_bytes(), sha.as_bytes()))
        .map(|(name, _)| name)
}

/// A name that stays inside its folder.
fn is_plain(name: &str) -> bool {
    let known = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '-' | '_' | '.');
    !name.is_empty() && name.len() <= 64 && !name.starts_with('.') && name.chars().all(known)
}

async fn read(path: &Path) -> ApiResult<Vec<u8>> {
    tokio::fs::read(path).await.map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            return ApiError::not_found("No such pack.");
        }
        tracing::error!("server assets: {}: {e}", path.display());
        ApiError::internal()
    })
}

async fn allowed(state: &AppState, headers: &HeaderMap) -> ApiResult<PathBuf> {
    let root = PathBuf::from(&state.settings().server_assets_dir);
    let denied =
        || ApiError::new(StatusCode::UNAUTHORIZED, ErrorCode::NotAuthenticated, "A valid server key is required.");
    let key = bearer(headers).ok_or_else(denied)?;
    let keys = tokio::fs::read_to_string(root.join("keys")).await.unwrap_or_default();
    let server = holder(&keys, &key).ok_or_else(denied)?;
    tracing::info!("server assets: asked by {server}");
    Ok(root)
}

fn private(kind: &'static str, body: Vec<u8>) -> Response {
    let headers = [(header::CONTENT_TYPE, kind), (header::CACHE_CONTROL, "private, no-store")];
    (headers.map(|(name, value)| (name, HeaderValue::from_static(value))), body).into_response()
}

async fn index(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    let root = allowed(&state, &headers).await?;
    Ok(private("application/json", read(&root.join("index.json")).await?))
}

async fn pack(
    State(state): State<AppState>,
    UrlPath((pack, version)): UrlPath<(String, String)>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let root = allowed(&state, &headers).await?;
    if !is_plain(&pack) || !is_plain(&version) {
        return Err(ApiError::not_found("No such pack."));
    }
    let file = root.join(pack).join(format!("{version}.tar.gz"));
    Ok(private("application/gzip", read(&file).await?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_listed_key_names_its_server() {
        let sha = |key: &str| hex::encode(Sha256::digest(key));
        let keys = format!("one {}\ntwo {}\n\nbroken\n", sha("k1"), sha("k2"));
        assert_eq!(holder(&keys, "k2"), Some("two"));
        assert_eq!(holder(&keys, "k3"), None);
        assert_eq!(holder(&keys, ""), None);
        assert_eq!(holder("", "k1"), None);
        assert_eq!(holder(&keys, &sha("k1")), None);
    }

    #[test]
    fn names_stay_in_the_folder() {
        for name in ["dungeons", "starter-hut", "2.06", "1"] {
            assert!(is_plain(name), "{name}");
        }
        for name in ["", ".", "..", "../keys", "a/b", "a\\b", "Keys", ".hidden", "a\0"] {
            assert!(!is_plain(name), "{name}");
        }
    }
}
