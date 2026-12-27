//! Which player a URL or search term means: `uid:<n>` is that player, anything
//! else is a name, current or past.

use std::cmp::Reverse;

use tokio_postgres::GenericClient;

pub const UID_PREFIX: &str = "uid:";

#[derive(Clone, Debug, PartialEq)]
pub struct Player {
    pub uid: i64,
    pub name: String,
    /// Boards the player has been on.
    pub boards: i64,
    pub first_seen: Option<i64>,
    pub last_seen: Option<i64>,
    /// The last capture in which one of their scores rose.
    pub last_played: Option<i64>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Found {
    pub player: Player,
    /// The other players the name fits.
    pub same_name: Vec<Player>,
}

/// The UID in `uid:<n>`.
pub fn uid_of(key: &str) -> Option<i64> {
    let key = kiwi_core::pystr::strip(key);
    key.strip_prefix(UID_PREFIX)?.parse().ok().filter(|uid| *uid > 0)
}

const PLAYERS: &str = "SELECT p.id, p.name, count(a.board_uuid), min(a.first_seen), max(a.last_seen), max(a.last_rise) \
     FROM player p LEFT JOIN player_board_agg a ON a.player_id = p.id AND a.board_uuid <> ALL($2) \
     WHERE p.club_id IS NULL AND ";

fn boards() -> Vec<i32> {
    kiwi_core::lbplayers::NON_PLAYER_BOARDS.iter().map(|&b| b as i32).collect()
}

pub fn player_of(r: &tokio_postgres::Row) -> Player {
    Player {
        uid: r.get(0),
        name: r.get(1),
        boards: r.get(2),
        first_seen: r.get(3),
        last_seen: r.get(4),
        last_played: r.get(5),
    }
}

/// Everyone sharing their current name with another player, name by name.
pub async fn shared_names<C: GenericClient>(client: &C) -> Result<Vec<Player>, tokio_postgres::Error> {
    let sql = PLAYERS.replace("$2", "$1")
        + "p.name_lower IN (SELECT name_lower FROM player WHERE club_id IS NULL GROUP BY name_lower HAVING count(*) > 1) \
           GROUP BY p.id ORDER BY p.name_lower, p.id";
    Ok(client.query(&sql, &[&boards()]).await?.iter().map(player_of).collect())
}

async fn by_name<C: GenericClient>(client: &C, name: &str) -> Result<Vec<Player>, tokio_postgres::Error> {
    for condition in [
        "p.name_lower = lower($1) GROUP BY p.id",
        "p.id IN (SELECT player_id FROM player_name WHERE name_lower = lower($1)) GROUP BY p.id",
    ] {
        let rows = client.query(&format!("{PLAYERS}{condition}"), &[&name, &boards()]).await?;
        if !rows.is_empty() {
            let mut players: Vec<Player> = rows.iter().map(player_of).collect();
            players.sort_by_key(|p| (Reverse(p.last_played), Reverse(p.boards), p.uid));
            return Ok(players);
        }
    }
    Ok(Vec::new())
}

/// The player `key` means. A name goes to whoever has it now, or had it if
/// nobody does; of several, the one who played last, then the one on most boards.
pub async fn find<C: GenericClient>(client: &C, key: &str) -> Result<Option<Found>, tokio_postgres::Error> {
    let key = kiwi_core::pystr::strip(key);
    if !key.starts_with(UID_PREFIX) {
        let mut players = by_name(client, key).await?;
        if players.is_empty() {
            return Ok(None);
        }
        let player = players.remove(0);
        return Ok(Some(Found { player, same_name: players }));
    }
    let Some(uid) = uid_of(key) else { return Ok(None) };
    let rows = client.query(&format!("{PLAYERS}p.id = $1 GROUP BY p.id"), &[&uid, &boards()]).await?;
    let Some(player) = rows.first().map(player_of) else { return Ok(None) };
    let mut same_name = by_name(client, &player.name).await?;
    same_name.retain(|p| p.uid != uid);
    Ok(Some(Found { player, same_name }))
}

pub fn value(p: &Player) -> serde_json::Value {
    serde_json::json!({
        "uid": p.uid,
        "player_name": p.name,
        "boards": p.boards,
        "first_seen": p.first_seen,
        "last_seen": p.last_seen,
        "last_played": p.last_played,
    })
}
