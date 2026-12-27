use super::{Player, group};

fn player(uid: i64, name: &str, last_played: Option<i64>) -> Player {
    Player { uid, name: name.into(), boards: 1, first_seen: Some(1), last_seen: Some(9_000_000), last_played }
}

#[test]
fn shared_names_group_by_spelling_and_activity() {
    let now = 9_000_000;
    let shared = group(vec![
        player(1, "Ana", None),
        player(2, "ana", Some(now - 8 * 86_400)),
        player(3, "Bob", Some(now)),
        player(4, "Bob", Some(now - 86_400)),
        player(5, "BOB", None),
    ]);
    let got: Vec<(&str, &str, Vec<i64>)> =
        shared.iter().map(|s| (s.kind(), s.verdict(now), s.players.iter().map(|p| p.uid).collect())).collect();
    assert_eq!(got, vec![("same_name", "multi_live", vec![3, 4, 5]), ("case", "all_idle", vec![2, 1])]);
}
