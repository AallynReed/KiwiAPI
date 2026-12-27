//! What the player reads touch: Postgres, the Redis snapshot keys, the claim
//! lookup in `site_users` and runtime settings.

use std::collections::HashMap;

use kiwi_core::lbplayers as core;
use mongodb::bson::{Document, doc};
use serde_json::Value;
use tokio_postgres::types::{FromSql, Type};

use crate::{
    auth::models::SITE_USERS,
    error::{ApiError, ApiResult},
    pyjson,
    routes::lb_names::store::{Rename, names_of},
    runtime_config,
    state::AppState,
};
use super::lookup::{self, Found, Player};

pub(crate) fn internal(err: impl std::fmt::Display) -> ApiError {
    tracing::error!("lb players: {err}");
    ApiError::internal()
}

/// A `pg_store.player_rows` / `player_rows_window` row.
#[derive(Clone, Debug, PartialEq)]
pub struct EntryRow {
    pub rank: i64,
    pub score: f64,
    pub leaderboard: i64,
    pub created_at: i64,
}

/// A `pg_store.player_board_summary` row.
#[derive(Clone, Debug, PartialEq)]
pub struct AggRow {
    pub leaderboard: i64,
    pub best_rank: i64,
    pub appearances: i64,
    pub first_seen: i64,
    pub last_seen: i64,
    pub latest_rank: i64,
    pub latest_score: f64,
}

/// One `pg_store.board_meta` value.
#[derive(Clone, Debug, PartialEq)]
pub struct BoardMeta {
    pub name: String,
    pub name_id: String,
    pub category: String,
    pub reset_kind: String,
}

/// The stores behind the player reads: Postgres/Redis/Mongo live, recorded
/// answers in tests.
pub(crate) trait Store: Sync {
    /// `time.time()`.
    fn now(&self) -> f64;
    /// `settings.leaderboards_pg_tier_after_days`, the fallback of `hot_window_days`.
    fn default_tier_days(&self) -> i64;
    /// `runtime_config.get_setting(key)`.
    async fn setting(&self, key: &str) -> anyhow::Result<Value>;
    /// The player a name or `uid:<n>` means.
    async fn find(&self, key: &str) -> ApiResult<Option<Found>>;
    async fn player_rows(
        &self,
        uid: i64,
        limit: i64,
        uuid: Option<i128>,
        window_start: Option<i64>,
    ) -> ApiResult<Vec<EntryRow>>;
    async fn player_rows_window(&self, uid: i64, window_start: i64) -> ApiResult<Vec<EntryRow>>;
    async fn player_board_summary(&self, uid: i64) -> ApiResult<Vec<AggRow>>;
    /// `excluded` is the parsed CSV, sorted.
    async fn player_last_played(&self, uid: i64, excluded: &[i128]) -> ApiResult<Option<i64>>;
    async fn board_meta(&self, uuids: &[i64]) -> ApiResult<HashMap<i64, BoardMeta>>;
    async fn board_kinds(&self, uuids: &[i64]) -> ApiResult<HashMap<i64, String>>;
    /// Renames, oldest first, and every name the player has had.
    async fn names_of(&self, uid: i64) -> ApiResult<(Vec<Rename>, Vec<String>)>;
    /// `list_timestamps(limit=1)`.
    async fn latest_anchor(&self) -> ApiResult<Option<i64>>;
    /// A verified claim names this player; any failure is `false`.
    async fn claim_verified(&self, player: &Player, name_is_unique: bool) -> bool;
    /// `cache.get_ready_anchor()`.
    async fn ready_anchor(&self) -> Option<i64>;
    /// `cache.get_cheaters(anchor)`.
    async fn cheaters_payload(&self, anchor: i64) -> Option<Value>;
}

/// Any integer column as asyncpg hands it over (a Python int).
struct Int(i64);

impl<'a> FromSql<'a> for Int {
    fn from_sql(ty: &Type, raw: &'a [u8]) -> Result<Self, Box<dyn std::error::Error + Sync + Send>> {
        Ok(Int(match *ty {
            Type::INT2 => i16::from_sql(ty, raw)?.into(),
            Type::INT4 => i32::from_sql(ty, raw)?.into(),
            _ => i64::from_sql(ty, raw)?,
        }))
    }

    fn accepts(ty: &Type) -> bool {
        matches!(*ty, Type::INT2 | Type::INT4 | Type::INT8)
    }
}

fn int(r: &tokio_postgres::Row, col: &str) -> ApiResult<i64> {
    r.try_get::<_, Int>(col).map(|v| v.0).map_err(internal)
}

fn opt_int(r: &tokio_postgres::Row, col: &str) -> ApiResult<Option<i64>> {
    r.try_get::<_, Option<Int>>(col).map(|v| v.map(|i| i.0)).map_err(internal)
}

fn col<'a, T: FromSql<'a>>(r: &'a tokio_postgres::Row, col: &str) -> ApiResult<T> {
    r.try_get(col).map_err(internal)
}

/// Postgres, Redis and Mongo as the Python app reaches them.
pub(crate) struct Live<'a>(pub &'a AppState);

const COMMAND_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);

fn non_player_boards() -> Vec<i32> {
    core::NON_PLAYER_BOARDS.iter().map(|&b| b as i32).collect()
}

/// An int parameter asyncpg would refuse (`value out of int32 range`).
fn int4(v: i128) -> ApiResult<i32> {
    i32::try_from(v).map_err(|_| internal(format!("value out of int32 range: {v}")))
}

fn entry_rows(rows: &[tokio_postgres::Row]) -> ApiResult<Vec<EntryRow>> {
    rows.iter()
        .map(|r| {
            Ok(EntryRow {
                rank: int(r, "rank")?,
                score: col(r, "score")?,
                leaderboard: int(r, "leaderboard")?,
                created_at: int(r, "created_at")?,
            })
        })
        .collect()
}

impl Live<'_> {
    async fn client(&self) -> ApiResult<deadpool_postgres::Object> {
        let pool = self.0.inner.db.pg.as_ref().ok_or_else(|| internal("Postgres pool not initialized"))?;
        pool.get().await.map_err(internal)
    }

    async fn query(
        &self,
        sql: &str,
        params: &[&(dyn tokio_postgres::types::ToSql + Sync)],
    ) -> ApiResult<Vec<tokio_postgres::Row>> {
        let client = self.client().await?;
        let stmt = client.prepare_cached(sql).await.map_err(internal)?;
        // asyncpg's command_timeout: cancel server-side, then fail the request.
        match tokio::time::timeout(COMMAND_TIMEOUT, client.query(&stmt, params)).await {
            Ok(rows) => rows.map_err(internal),
            Err(_) => {
                let _ = client.cancel_token().cancel_query(tokio_postgres::NoTls).await;
                Err(internal(format!("query timed out after {COMMAND_TIMEOUT:?}")))
            }
        }
    }

    async fn redis_json(&self, key: &str) -> Option<Value> {
        let mut conn = self.0.inner.db.redis.clone()?;
        let raw: Option<Vec<u8>> = match redis::cmd("GET").arg(key).query_async(&mut conn).await {
            Ok(v) => v,
            Err(e) => {
                tracing::warn!("lb cache: get {key} failed: {e}");
                return None;
            }
        };
        pyjson::loads(&raw?).ok()
    }
}

impl Store for Live<'_> {
    fn now(&self) -> f64 {
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0)
    }

    fn default_tier_days(&self) -> i64 {
        self.0.settings().leaderboards_pg_tier_after_days
    }

    async fn setting(&self, key: &str) -> anyhow::Result<Value> {
        runtime_config::get_setting(self.0, key).await
    }

    async fn find(&self, key: &str) -> ApiResult<Option<Found>> {
        lookup::find(&**self.client().await?, key).await.map_err(internal)
    }

    async fn player_rows(
        &self,
        uid: i64,
        limit: i64,
        uuid: Option<i128>,
        window_start: Option<i64>,
    ) -> ApiResult<Vec<EntryRow>> {
        let boards = non_player_boards();
        let uuid = uuid.map(int4).transpose()?;
        let mut sql = String::from(
            "SELECT board_uuid AS leaderboard, anchor AS created_at, rank, score \
             FROM entry WHERE player_id = $1 AND NOT (board_uuid = ANY($2::int[]))",
        );
        let mut params: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> = vec![&uid, &boards];
        if let Some(w) = &window_start {
            params.push(w);
            sql += &format!(" AND anchor >= ${}", params.len());
        }
        if let Some(u) = &uuid {
            params.push(u);
            sql += &format!(" AND board_uuid = ${}", params.len());
        }
        params.push(&limit);
        sql += &format!(" ORDER BY anchor DESC LIMIT ${}", params.len());
        entry_rows(&self.query(&sql, &params).await?)
    }

    async fn player_rows_window(&self, uid: i64, window_start: i64) -> ApiResult<Vec<EntryRow>> {
        let rows = self
            .query(
                "SELECT board_uuid AS leaderboard, anchor AS created_at, rank, score \
                 FROM entry WHERE player_id = $1 AND anchor >= $2 \
                 AND NOT (board_uuid = ANY($3::int[]))",
                &[&uid, &window_start, &non_player_boards()],
            )
            .await?;
        entry_rows(&rows)
    }

    async fn player_board_summary(&self, uid: i64) -> ApiResult<Vec<AggRow>> {
        let rows = self
            .query(
                "SELECT a.board_uuid AS leaderboard, a.best_rank, a.appearances::int AS appearances,\
                        a.first_seen, a.last_seen, a.latest_rank, a.latest_score \
                 FROM player_board_agg a \
                 WHERE a.player_id = $1 AND NOT (a.board_uuid = ANY($2::int[])) \
                 ORDER BY a.best_rank ASC, a.last_seen DESC",
                &[&uid, &non_player_boards()],
            )
            .await?;
        rows.iter()
            .map(|r| {
                Ok(AggRow {
                    leaderboard: int(r, "leaderboard")?,
                    best_rank: int(r, "best_rank")?,
                    appearances: int(r, "appearances")?,
                    first_seen: int(r, "first_seen")?,
                    last_seen: int(r, "last_seen")?,
                    latest_rank: int(r, "latest_rank")?,
                    latest_score: col(r, "latest_score")?,
                })
            })
            .collect()
    }

    async fn player_last_played(&self, uid: i64, excluded: &[i128]) -> ApiResult<Option<i64>> {
        let mut all: Vec<i128> = excluded.iter().copied().chain(core::NON_PLAYER_BOARDS.map(i128::from)).collect();
        all.sort_unstable();
        all.dedup();
        let all = all.into_iter().map(int4).collect::<ApiResult<Vec<i32>>>()?;
        let rows = self
            .query(
                "SELECT max(a.last_rise) FROM player_board_agg a \
                 WHERE a.player_id = $1 AND NOT (a.board_uuid = ANY($2::int[]))",
                &[&uid, &all],
            )
            .await?;
        Ok(rows.first().map(|r| opt_int(r, "max")).transpose()?.flatten())
    }

    async fn board_meta(&self, uuids: &[i64]) -> ApiResult<HashMap<i64, BoardMeta>> {
        if uuids.is_empty() {
            return Ok(HashMap::new());
        }
        let ids = uuids.iter().map(|&u| int4(u.into())).collect::<ApiResult<Vec<i32>>>()?;
        let rows = self
            .query(
                "SELECT uuid, name, name_id, category, reset_kind_override \
                 FROM board WHERE uuid = ANY($1)",
                &[&ids],
            )
            .await?;
        rows.iter()
            .map(|r| {
                let uuid = int(r, "uuid")?;
                let ov: Option<String> = col(r, "reset_kind_override")?;
                let meta = BoardMeta {
                    name: col(r, "name")?,
                    name_id: col(r, "name_id")?,
                    category: col(r, "category")?,
                    reset_kind: core::effective_reset_kind(ov.as_deref(), uuid),
                };
                Ok((uuid, meta))
            })
            .collect()
    }

    async fn board_kinds(&self, uuids: &[i64]) -> ApiResult<HashMap<i64, String>> {
        if uuids.is_empty() {
            return Ok(HashMap::new());
        }
        let ids = uuids.iter().map(|&u| int4(u.into())).collect::<ApiResult<Vec<i32>>>()?;
        let rows = self.query("SELECT uuid, reset_kind_override FROM board WHERE uuid = ANY($1)", &[&ids]).await?;
        rows.iter()
            .map(|r| {
                let uuid = int(r, "uuid")?;
                let ov: Option<String> = col(r, "reset_kind_override")?;
                Ok((uuid, core::effective_reset_kind(ov.as_deref(), uuid)))
            })
            .collect()
    }

    async fn names_of(&self, uid: i64) -> ApiResult<(Vec<Rename>, Vec<String>)> {
        names_of(self.0, uid).await.map_err(|e| internal(format!("{e:#}")))
    }

    async fn latest_anchor(&self) -> ApiResult<Option<i64>> {
        let rows = self
            .query(
                "
                WITH RECURSIVE a AS (
                    SELECT (SELECT max(anchor) FROM entry) AS anchor
                    UNION ALL
                    SELECT (SELECT max(e.anchor) FROM entry e WHERE e.anchor < a.anchor)
                    FROM a WHERE a.anchor IS NOT NULL
                )
                SELECT anchor FROM a WHERE anchor IS NOT NULL LIMIT $1
                ",
                &[&1i64],
            )
            .await?;
        rows.first().map(|r| int(r, "anchor")).transpose()
    }

    async fn claim_verified(&self, player: &Player, name_is_unique: bool) -> bool {
        let Some(db) = self.0.inner.db.mongo.as_ref() else { return false };
        let mut any = vec![doc! { "claimed_trove_uid": player.uid }];
        // Claims from before UIDs only have the name.
        if name_is_unique {
            any.push(doc! { "claimed_trove_uid": null, "claimed_trove_name": player.name.to_lowercase() });
        }
        db.collection::<Document>(SITE_USERS)
            .find_one(doc! { "claim_verified": true, "$or": any })
            .await
            .is_ok_and(|d| d.is_some())
    }

    async fn ready_anchor(&self) -> Option<i64> {
        match self.redis_json("lb:cache:ready_anchor").await? {
            Value::Number(n) => n.as_i64(),
            Value::Bool(b) => Some(b.into()),
            _ => None,
        }
    }

    async fn cheaters_payload(&self, anchor: i64) -> Option<Value> {
        self.redis_json(&format!("lb:cache:cheaters:{anchor}")).await
    }
}
