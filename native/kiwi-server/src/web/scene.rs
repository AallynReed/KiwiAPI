//! Which land the new design draws under the page titles: the running Trove
//! event when it has a scene of its own, otherwise the season (northern
//! calendar, the one Trove's own events follow: Snowfest in December, Sunfest
//! in July). `site/static/land.js` holds the scenes themselves.

use chrono::Datelike;
use serde_json::Value;

use super::internal::InternalApi;
use super::live::ssr::cached;

/// The flag-map key `Gate` carries the scene under.
pub const KEY: &str = "vx_land";

const EVENTS: [(&str, &str); 11] = [
    ("snowfest", "snowfest"),
    ("renewus", "renewus"),
    ("lunar new year", "lunar"),
    ("she'xia", "lunar"),
    ("heckbug", "hearts"),
    ("qubeslick", "qubeslick"),
    ("bunfest", "bunfest"),
    ("splendid summer", "splendid"),
    ("sunfest", "sunfest"),
    ("shadow's eve", "shadowseve"),
    ("turkeytopia", "turkeytopia"),
];

pub fn season(now: chrono::DateTime<chrono::Utc>) -> &'static str {
    match (now - chrono::Duration::hours(11)).month() {
        3..=5 => "spring",
        6..=8 => "summer",
        9..=11 => "autumn",
        _ => "winter",
    }
}

/// The first running event that has a scene.
pub fn event(calendar: &Value) -> Option<&'static str> {
    calendar.get("ongoing")?.as_array()?.iter().find_map(|e| {
        let name = e.get("name")?.as_str()?.to_lowercase().replace('\u{2019}', "'");
        EVENTS.iter().find(|(word, _)| name.contains(word)).map(|(_, scene)| *scene)
    })
}

pub async fn current(api: &InternalApi) -> &'static str {
    let calendar = cached(api, "/site/calendar/events", &[], 120.0).await;
    calendar.as_deref().and_then(event).unwrap_or_else(|| season(chrono::Utc::now()))
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;
    use serde_json::json;

    use super::*;

    #[test]
    fn events_have_scenes() {
        let on = |name: &str| event(&json!({"ongoing": [{"name": name}]}));
        assert_eq!(on("Snowfest '26"), Some("snowfest"));
        assert_eq!(on("Shadow\u{2019}s Eve"), Some("shadowseve"));
        assert_eq!(on("Lunar Plunge"), None);
        assert_eq!(event(&json!({"ongoing": [{"name": "Trove Cup"}, {"name": "Sunfest"}]})), Some("sunfest"));
        assert_eq!(event(&json!({"ongoing": []})), None);
    }

    #[test]
    fn seasons_follow_trove_time() {
        let at = |m, d, h| season(chrono::Utc.with_ymd_and_hms(2026, m, d, h, 0, 0).unwrap());
        assert_eq!(at(3, 1, 10), "winter");
        assert_eq!(at(3, 1, 12), "spring");
        assert_eq!(at(7, 4, 12), "summer");
        assert_eq!(at(12, 24, 12), "winter");
    }
}
