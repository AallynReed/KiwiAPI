//! The Postgres reads behind the rename and shared-name routes.

use anyhow::Context;

use crate::{
    routes::lb_players::lookup::{self, Found, Player},
    state::AppState,
};

/// A `player_rename` row with the player's name today.
#[derive(Clone, Debug, PartialEq)]
pub struct Rename {
    pub id: i64,
    pub uid: i64,
    pub player_name: String,
    pub from_name: String,
    pub to_name: String,
    pub from_anchor: i64,
    pub to_anchor: i64,
}

const RENAMES: &str = "SELECT r.id, r.player_id, p.name, r.from_name, r.to_name, r.from_anchor, r.to_anchor \
                       FROM player_rename r JOIN player p ON p.id = r.player_id ";

fn rename(r: &tokio_postgres::Row) -> Rename {
    Rename {
        id: r.get(0),
        uid: r.get(1),
        player_name: r.get(2),
        from_name: r.get(3),
        to_name: r.get(4),
        from_anchor: r.get(5),
        to_anchor: r.get(6),
    }
}

async fn client(state: &AppState) -> anyhow::Result<deadpool_postgres::Object> {
    let pool = state.inner.db.pg.as_ref().context("Postgres pool not initialized")?;
    pool.get().await.context("postgres pool")
}

/// One page of renames, newest first, and how many there are.
pub async fn list_renames(state: &AppState, limit: i64, offset: i64) -> anyhow::Result<(Vec<Rename>, i64)> {
    let c = client(state).await?;
    let total: i64 = c.query_one("SELECT count(*) FROM player_rename", &[]).await?.get(0);
    let sql = format!("{RENAMES}ORDER BY r.to_anchor DESC, r.id DESC LIMIT $1 OFFSET $2");
    Ok((c.query(&sql, &[&limit, &offset]).await?.iter().map(rename).collect(), total))
}

/// The renames of one player, oldest first, and every name they have had.
pub async fn names_of(state: &AppState, uid: i64) -> anyhow::Result<(Vec<Rename>, Vec<String>)> {
    let c = client(state).await?;
    let renames = c.query(&format!("{RENAMES}WHERE r.player_id = $1 ORDER BY r.to_anchor, r.id"), &[&uid]).await?;
    let names = c
        .query("SELECT name FROM player_name WHERE player_id = $1 ORDER BY first_seen, name_lower", &[&uid])
        .await?;
    Ok((renames.iter().map(rename).collect(), names.iter().map(|r| r.get(0)).collect()))
}

pub async fn find(state: &AppState, key: &str) -> anyhow::Result<Option<Found>> {
    Ok(lookup::find(&**client(state).await?, key).await?)
}

pub async fn shared_names(state: &AppState) -> anyhow::Result<Vec<Player>> {
    Ok(lookup::shared_names(&**client(state).await?).await?)
}
