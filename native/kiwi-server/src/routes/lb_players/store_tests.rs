//! Captures written, then read back as the player routes read them. Opt-in
//! because it writes: point POSTGRES_DSN at an empty database, REDIS_URL and
//! MONGO_URI at throwaway stores and run
//! `cargo test -p kiwi-server lb_players_live -- --ignored`.

use mongodb::bson::{Document, doc};
use serde_json::json;

use super::store::{Live, Store};
use crate::{config::Settings, lb_ingest, routes::lb_names, state::AppState};

const SCHEMA: &str = include_str!("../../startup/leaderboards.sql");
const A: i64 = 4_102_398_000 + 3600;
const HOUR: i64 = 3600;

/// Two player boards and the club board, whose third row is a club that has a
/// player's number.
fn dump(one: &str, two: &str) -> String {
    format!(
        "N$Leaderboard_Category_Stats$1 = Trove Mastery$STATS##{one}\n\
         N$Leaderboard_Category_Stats$1000 = Effort$STATS##{two}\n\
         N$Leaderboard_Category_Clubs$1100 = Clubs$CLUBS##1;Kiwis;9;-77|2;Foxes;8;11\n"
    )
}

async fn write(state: &AppState, anchor: i64, text: &str) {
    let boards = kiwi_core::lbparse::parse_dump(text).unwrap();
    lb_ingest::store::write_snapshot(state.pg(), &boards, anchor).await.unwrap();
}

#[tokio::test]
#[ignore = "writes to POSTGRES_DSN, REDIS_URL and MONGO_URI"]
async fn lb_players_live() {
    let state = AppState::new(Settings::from_env().unwrap()).await.unwrap();
    state.pg().get().await.unwrap().batch_execute(SCHEMA).await.unwrap();

    write(&state, A, &dump("1;Old;100;11|2;Twin;90;12|3;twin;80;13", "1;Old;50;11|2;Twin;40;12")).await;
    // Only the moved score carries the new name.
    write(&state, A + HOUR, &dump("1;New;101;11|2;Twin;90;12|3;twin;80;13", "1;Old;50;11|2;Twin;41;12")).await;
    write(&state, A + 2 * HOUR, &dump("1;New;101;11|2;Twin;90;12|3;twin;80;13", "1;Old;50;11|2;Twin;41;12")).await;

    let s = Live(&state);
    for key in ["uid:11", " NEW ", "old"] {
        let f = s.find(key).await.unwrap().unwrap();
        assert_eq!((f.player.uid, f.player.name.as_str(), f.same_name.len()), (11, "New", 0), "{key}");
        assert_eq!((f.player.boards, f.player.last_played), (2, Some(A + HOUR)), "{key}");
    }
    let twins = s.find("TWIN").await.unwrap().unwrap();
    assert_eq!((twins.player.uid, twins.same_name[0].uid), (12, 13), "the one who played last");
    assert_eq!(s.find("uid:13").await.unwrap().unwrap().same_name[0].uid, 12);
    for nobody in ["Kiwis", "uid:77", "uid:-1", "uid:x", "nobody"] {
        assert_eq!(s.find(nobody).await.unwrap(), None, "{nobody}");
    }

    let (renames, names) = s.names_of(11).await.unwrap();
    assert_eq!(names, ["Old", "New"]);
    let edge = &renames[0];
    assert_eq!(
        (renames.len(), edge.from_name.as_str(), edge.to_name.as_str(), edge.from_anchor, edge.to_anchor),
        (1, "Old", "New", A, A + HOUR)
    );
    assert_eq!(lb_names::store::list_renames(&state, 10, 0).await.unwrap().1, 1);
    let shared: Vec<i64> = lb_names::store::shared_names(&state).await.unwrap().iter().map(|p| p.uid).collect();
    assert_eq!(shared, [12, 13]);

    let rows = s.player_rows(11, 10, None, None).await.unwrap();
    assert_eq!(rows.len(), 6, "the club with the same number is someone else");
    assert_eq!(rows[0].created_at, A + 2 * HOUR);
    assert_eq!(s.player_rows(11, 1, Some(1000), Some(A)).await.unwrap()[0].score, 50.0);
    assert!(s.player_rows(11, 1, Some(1i128 << 40), None).await.is_err(), "int4 overflow is a 500");
    assert_eq!(s.player_rows_window(11, A + 1).await.unwrap().len(), 4);
    assert_eq!(s.player_board_summary(11).await.unwrap().len(), 2);
    assert_eq!(s.player_last_played(11, &[]).await.unwrap(), Some(A + HOUR));
    assert_eq!(s.player_last_played(11, &[1]).await.unwrap(), None);
    assert_eq!(s.board_meta(&[1, 1000, 990003]).await.unwrap().len(), 2);
    assert_eq!(s.latest_anchor().await.unwrap(), Some(A + 2 * HOUR));

    let clubs: Vec<(i64, i64, String)> = state
        .pg()
        .get()
        .await
        .unwrap()
        .query("SELECT id, club_id, name FROM player WHERE club_id IS NOT NULL ORDER BY club_id", &[])
        .await
        .unwrap()
        .iter()
        .map(|r| (r.get(0), r.get(1), r.get(2)))
        .collect();
    assert!(clubs.iter().all(|c| c.0 < 0));
    assert_eq!(clubs.iter().map(|c| (c.1, c.2.as_str())).collect::<Vec<_>>(), [(-77, "Kiwis"), (11, "Foxes")]);

    if let Some(mut redis) = state.inner.db.redis.clone() {
        let key = format!("lb:cache:cheaters:{A}");
        let _: () =
            redis::cmd("SET").arg(&key).arg(r#"{"clusters": [{"x": 1.0}]}"#).query_async(&mut redis).await.unwrap();
        assert_eq!(s.cheaters_payload(A).await, Some(json!({"clusters": [{"x": 1.0}]})));
        let _: () = redis::cmd("DEL").arg(&key).query_async(&mut redis).await.unwrap();
        assert_eq!(s.cheaters_payload(A).await, None);
    }
    if let Some(db) = state.inner.db.mongo.clone() {
        let users = db.collection::<Document>("site_users");
        let player = s.find("uid:12").await.unwrap().unwrap().player;
        users.insert_one(doc! { "claimed_trove_name": "twin", "claim_verified": true }).await.unwrap();
        assert!(s.claim_verified(&player, true).await);
        assert!(!s.claim_verified(&player, false).await, "an old claim on a shared name proves nothing");
        users.update_one(doc! {}, doc! { "$set": { "claimed_trove_uid": 12i64 } }).await.unwrap();
        assert!(s.claim_verified(&player, false).await);
        users.delete_many(doc! {}).await.unwrap();
    }
}
