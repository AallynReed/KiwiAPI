//! Name changes and names several players share: `/v1/leaderboards/{renames,
//! duplicates}` and their `/site` copies. Both follow from player UIDs: the
//! ingest records a rename when a UID turns up under a new name, and a shared
//! name is one that several UIDs hold now.

pub mod store;

#[cfg(test)]
mod tests;

use std::{cmp::Reverse, collections::HashSet};

use axum::{
    Router,
    extract::{FromRequestParts, State},
    http::{HeaderValue, StatusCode, Uri, header, request::Parts},
    response::{IntoResponse, Response},
    routing::get,
};
use serde_json::{Value, json};

use super::lb_players::lookup::{self, Player};
use crate::{
    auth::{Public, scopes::LEADERBOARDS_READ},
    error::ApiError,
    features::{self, LeaderboardDuplicates, LeaderboardRenames, Leaderboards, RequireFeature},
    middleware::pyurl::scope_path,
    pyjson,
    state::AppState,
    validation::{FromParams, Params, Query},
};
use store::Rename;

const CACHE: &str = "public, max-age=300";
/// A player who hasn't gained score for this long counts as idle.
const ACTIVE_SECONDS: i64 = 7 * 86_400;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/v1/leaderboards/renames", get(v1_renames))
        .route("/v1/leaderboards/renames/{name}", get(v1_rename_history))
        .route("/v1/leaderboards/duplicates", get(v1_duplicates))
        .route("/v1/leaderboards/duplicates/{name}", get(v1_duplicate_lookup))
        .route("/site/leaderboards/renames", get(site_renames))
        .route("/site/leaderboards/renames/{name}", get(site_rename_history))
        .route("/site/leaderboards/duplicates", get(site_duplicates))
        .route("/site/leaderboards/duplicates/{name}", get(site_duplicate_lookup))
}

fn internal(err: anyhow::Error) -> ApiError {
    tracing::error!("lb_names: {err:#}");
    ApiError::internal()
}

/// The `/site` router's feature gate for these paths: a bare 404 while the
/// leaderboards are off.
pub struct SiteLeaderboards;

impl FromRequestParts<AppState> for SiteLeaderboards {
    type Rejection = ApiError;

    async fn from_request_parts(_parts: &mut Parts, state: &AppState) -> Result<Self, ApiError> {
        match features::is_enabled(state, features::LEADERBOARDS_FLAG).await {
            Ok(true) => Ok(SiteLeaderboards),
            Ok(false) => Err(ApiError::http(StatusCode::NOT_FOUND, None)),
            Err(e) => Err(internal(e)),
        }
    }
}

pub struct Page {
    pub limit: i64,
    pub offset: i64,
}

impl FromParams for Page {
    fn from_params(p: &mut Params<'_>) -> Self {
        Page {
            limit: p.query("limit").int().ge(1).le(200).default(50),
            offset: p.query("offset").int().ge(0).default(0),
        }
    }
}

pub struct DupPage {
    pub page: Page,
    pub kind: Option<String>,
}

impl FromParams for DupPage {
    fn from_params(p: &mut Params<'_>) -> Self {
        let page = Page::from_params(p);
        DupPage { page, kind: p.query("kind").str().one_of_pattern(&["same_name", "case"]).optional() }
    }
}

/// The `{name}` segment as Starlette sees it (cut from the decoded path).
fn tail(uri: &Uri, prefix: &str) -> String {
    scope_path(uri).strip_prefix(prefix).unwrap_or_default().to_owned()
}

pub fn rename_value(r: &Rename) -> Value {
    json!({
        "id": r.id,
        "uid": r.uid,
        "player_name": r.player_name,
        "from_name": r.from_name,
        "to_name": r.to_name,
        "from_anchor": r.from_anchor,
        "to_anchor": r.to_anchor,
    })
}

async fn renames(state: &AppState, q: &Page) -> anyhow::Result<Value> {
    let enabled = features::is_enabled(state, features::RENAMES_FLAG).await?;
    let (rows, total) = if enabled { store::list_renames(state, q.limit, q.offset).await? } else { (Vec::new(), 0) };
    Ok(json!({
        "renames": rows.iter().map(rename_value).collect::<Vec<_>>(),
        "total": total,
        "limit": q.limit,
        "offset": q.offset,
        "enabled": enabled,
    }))
}

async fn rename_history(state: &AppState, name: &str) -> anyhow::Result<Value> {
    let player = store::find(state, name).await?.map(|f| f.player);
    let (edges, aliases) = match &player {
        Some(p) => store::names_of(state, p.uid).await?,
        None => (Vec::new(), Vec::new()),
    };
    Ok(json!({
        "query": name,
        "uid": player.as_ref().map(|p| p.uid),
        "current_name": player.as_ref().map_or(name, |p| p.name.as_str()),
        "aliases": aliases,
        "edges": edges.iter().map(rename_value).collect::<Vec<_>>(),
        "rename_count": edges.len(),
    }))
}

/// A name and the players who hold it.
#[derive(Debug, PartialEq)]
pub struct Shared {
    pub players: Vec<Player>,
}

impl Shared {
    /// `same_name` when two players spell it alike, `case` when only the
    /// capitals tell them apart.
    pub fn kind(&self) -> &'static str {
        let spellings: HashSet<&str> = self.players.iter().map(|p| p.name.as_str()).collect();
        if spellings.len() < self.players.len() { "same_name" } else { "case" }
    }

    pub fn last_played(&self) -> Option<i64> {
        self.players.iter().filter_map(|p| p.last_played).max()
    }

    /// How many of them still gain score, as of `latest`.
    pub fn verdict(&self, latest: i64) -> &'static str {
        match self.players.iter().filter(|p| p.last_played.is_some_and(|t| t > latest - ACTIVE_SECONDS)).count() {
            0 => "all_idle",
            1 => "one_live",
            _ => "multi_live",
        }
    }

    fn value(&self, latest: i64) -> Value {
        json!({
            "name": self.players.first().map(|p| &p.name),
            "kind": self.kind(),
            "verdict": self.verdict(latest),
            "players": self.players.iter().map(lookup::value).collect::<Vec<_>>(),
        })
    }
}

/// Players grouped by name, the names in use most recently first.
pub fn group(players: Vec<Player>) -> Vec<Shared> {
    let mut out: Vec<Shared> = Vec::new();
    for p in players {
        match out.last_mut().filter(|s| s.players[0].name.to_lowercase() == p.name.to_lowercase()) {
            Some(s) => s.players.push(p),
            None => out.push(Shared { players: vec![p] }),
        }
    }
    for s in &mut out {
        s.players.sort_by_key(|p| (Reverse(p.last_played), Reverse(p.boards), p.uid));
    }
    out.sort_by_key(|s| Reverse(s.last_played()));
    out
}

fn latest<'a>(players: impl Iterator<Item = &'a Player>) -> i64 {
    players.filter_map(|p| p.last_seen).max().unwrap_or(0)
}

async fn duplicates(state: &AppState, q: &DupPage) -> anyhow::Result<Value> {
    let enabled = features::is_enabled(state, features::DUPLICATES_FLAG).await?;
    let players = if enabled { store::shared_names(state).await? } else { Vec::new() };
    let latest = latest(players.iter());
    let mut shared = group(players);
    if let Some(kind) = &q.kind {
        shared.retain(|s| s.kind() == kind);
    }
    let page = shared.iter().skip(q.page.offset as usize).take(q.page.limit as usize);
    Ok(json!({
        "duplicates": page.map(|s| s.value(latest)).collect::<Vec<_>>(),
        "total": shared.len(),
        "limit": q.page.limit,
        "offset": q.page.offset,
        "enabled": enabled,
    }))
}

async fn duplicate_lookup(state: &AppState, name: &str) -> anyhow::Result<Value> {
    let enabled = features::is_enabled(state, features::DUPLICATES_FLAG).await?;
    let found = if enabled { store::find(state, name).await? } else { None };
    let mut players: Vec<Player> = found.into_iter().flat_map(|f| [vec![f.player], f.same_name].concat()).collect();
    if players.len() < 2 {
        players.clear();
    }
    let shared = Shared { players };
    let mut out = if shared.players.is_empty() {
        json!({"name": null, "kind": null, "verdict": null, "players": []})
    } else {
        shared.value(latest(shared.players.iter()))
    };
    out["query"] = name.into();
    out["found"] = (!shared.players.is_empty()).into();
    out["enabled"] = enabled.into();
    Ok(out)
}

fn reply(payload: anyhow::Result<Value>, v1: bool) -> Result<Response, ApiError> {
    let payload = payload.map_err(internal)?;
    let body = if v1 { pyjson::pydantic(&payload) } else { pyjson::dumps(&payload) };
    let cache = (header::CACHE_CONTROL, HeaderValue::from_static(CACHE));
    Ok(([cache], pyjson::json_response(body)).into_response())
}

async fn v1_renames(
    _lb: RequireFeature<Leaderboards>,
    _on: RequireFeature<LeaderboardRenames>,
    State(state): State<AppState>,
    Public(ctx): Public<{ LEADERBOARDS_READ }>,
    Query(q): Query<Page>,
) -> Result<Response, ApiError> {
    Ok((ctx.rate_limit, reply(renames(&state, &q).await, true)?).into_response())
}

async fn v1_rename_history(
    _lb: RequireFeature<Leaderboards>,
    _on: RequireFeature<LeaderboardRenames>,
    State(state): State<AppState>,
    Public(ctx): Public<{ LEADERBOARDS_READ }>,
    uri: Uri,
) -> Result<Response, ApiError> {
    let name = tail(&uri, "/v1/leaderboards/renames/");
    Ok((ctx.rate_limit, reply(rename_history(&state, &name).await, true)?).into_response())
}

async fn v1_duplicates(
    _lb: RequireFeature<Leaderboards>,
    _on: RequireFeature<LeaderboardDuplicates>,
    State(state): State<AppState>,
    Public(ctx): Public<{ LEADERBOARDS_READ }>,
    Query(q): Query<DupPage>,
) -> Result<Response, ApiError> {
    Ok((ctx.rate_limit, reply(duplicates(&state, &q).await, true)?).into_response())
}

async fn v1_duplicate_lookup(
    _lb: RequireFeature<Leaderboards>,
    _on: RequireFeature<LeaderboardDuplicates>,
    State(state): State<AppState>,
    Public(ctx): Public<{ LEADERBOARDS_READ }>,
    uri: Uri,
) -> Result<Response, ApiError> {
    let name = tail(&uri, "/v1/leaderboards/duplicates/");
    Ok((ctx.rate_limit, reply(duplicate_lookup(&state, &name).await, true)?).into_response())
}

async fn site_renames(
    _gate: SiteLeaderboards,
    State(state): State<AppState>,
    Query(q): Query<Page>,
) -> Result<Response, ApiError> {
    reply(renames(&state, &q).await, false)
}

async fn site_rename_history(
    _gate: SiteLeaderboards,
    State(state): State<AppState>,
    uri: Uri,
) -> Result<Response, ApiError> {
    reply(rename_history(&state, &tail(&uri, "/site/leaderboards/renames/")).await, false)
}

async fn site_duplicates(
    _gate: SiteLeaderboards,
    State(state): State<AppState>,
    Query(q): Query<DupPage>,
) -> Result<Response, ApiError> {
    reply(duplicates(&state, &q).await, false)
}

async fn site_duplicate_lookup(
    _gate: SiteLeaderboards,
    State(state): State<AppState>,
    uri: Uri,
) -> Result<Response, ApiError> {
    reply(duplicate_lookup(&state, &tail(&uri, "/site/leaderboards/duplicates/")).await, false)
}
