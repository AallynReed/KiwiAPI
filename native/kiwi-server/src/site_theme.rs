//! The website theme schedule: which season or event the site shows on which
//! days, set by a master in the portal. Days are Trove days, so a theme starts
//! and ends at the server reset (11:00 UTC). Outside the schedule the website
//! picks the running Trove event or the season itself (`web::scene`).

use axum::{
    Router,
    extract::State,
    http::{HeaderValue, header},
    response::{IntoResponse, Response},
    routing::get,
};
use chrono::{DateTime, Duration, NaiveDate, Utc};
use mongodb::bson::{Document, doc};
use serde_json::{Value, json};

use crate::{
    auth::Superuser,
    dt,
    error::{self, ApiError},
    pyjson::PydanticJson,
    state::AppState,
    validation::{DepsThenBody, Field, FromBody},
    web::scene::{self, SCENES},
};

pub const COLLECTION: &str = "site_theme";
const ID: &str = "site";
const MAX_ENTRIES: usize = 100;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/site/theme", get(current))
        .route("/admin/site-theme", get(read).put(save).fallback(|| async { error::method_not_allowed("GET") }))
}

/// The day the game is on: it turns at 11:00 UTC.
pub fn trove_day(now: DateTime<Utc>) -> NaiveDate {
    (now - Duration::hours(11)).date_naive()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    pub theme: &'static str,
    pub first_day: NaiveDate,
    pub last_day: NaiveDate,
}

impl Entry {
    fn parse(theme: &str, first: &str, last: &str) -> Result<Entry, String> {
        let theme = scene::known(theme).ok_or_else(|| format!("Unknown theme '{theme}'."))?;
        let day = |s: &str| {
            NaiveDate::parse_from_str(s, "%Y-%m-%d").map_err(|_| format!("'{s}' is not a date (YYYY-MM-DD)."))
        };
        let (first_day, last_day) = (day(first)?, day(last)?);
        if last_day < first_day {
            return Err(format!("{} ends before it starts.", scene::label(theme)));
        }
        Ok(Entry { theme, first_day, last_day })
    }

    fn to_json(&self) -> Value {
        json!({
            "theme": self.theme,
            "first_day": self.first_day.to_string(),
            "last_day": self.last_day.to_string(),
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Schedule {
    /// Show a running Trove event's theme on days with nothing scheduled.
    pub follow_events: bool,
    pub entries: Vec<Entry>,
}

impl Default for Schedule {
    fn default() -> Self {
        Schedule { follow_events: true, entries: Vec::new() }
    }
}

impl Schedule {
    /// Sorted by day; two themes may not share one.
    pub fn new(follow_events: bool, mut entries: Vec<Entry>) -> Result<Schedule, String> {
        if entries.len() > MAX_ENTRIES {
            return Err(format!("At most {MAX_ENTRIES} themes can be scheduled."));
        }
        entries.sort_by_key(|e| (e.first_day, e.last_day));
        if let Some(w) = entries.windows(2).find(|w| w[1].first_day <= w[0].last_day) {
            return Err(format!(
                "{} and {} overlap on {}.",
                scene::label(w[0].theme),
                scene::label(w[1].theme),
                w[1].first_day
            ));
        }
        Ok(Schedule { follow_events, entries })
    }

    pub fn on(&self, day: NaiveDate) -> Option<&'static str> {
        self.entries.iter().find(|e| e.first_day <= day && day <= e.last_day).map(|e| e.theme)
    }

    fn from_doc(d: &Document) -> Result<Schedule, String> {
        let follow = d.get_bool("follow_events").map_err(|e| e.to_string())?;
        let entries = d
            .get_array("entries")
            .map_err(|e| e.to_string())?
            .iter()
            .map(|e| {
                let e = e.as_document().ok_or("an entry is not a document")?;
                let text = |k: &str| e.get_str(k).map_err(|e| e.to_string());
                Entry::parse(text("theme")?, text("first_day")?, text("last_day")?)
            })
            .collect::<Result<_, String>>()?;
        Schedule::new(follow, entries)
    }

    fn admin_json(&self, now: DateTime<Utc>) -> Value {
        json!({
            "today": trove_day(now).to_string(),
            "themes": SCENES.iter().map(|(key, label)| json!({"key": key, "label": label})).collect::<Vec<_>>(),
            "follow_events": self.follow_events,
            "entries": self.entries.iter().map(Entry::to_json).collect::<Vec<_>>(),
        })
    }
}

/// The admin form: the whole schedule, replacing the stored one.
pub struct Update {
    follow_events: bool,
    entries: Vec<(String, String, String)>,
}

impl FromBody for Update {
    fn from_body(body: Field<'_>) -> Option<Self> {
        body.model(|m| {
            Some(Update {
                follow_events: m.field("follow_events").bool().required(),
                entries: m
                    .field("entries")
                    .list(|f| {
                        f.model(|e| {
                            (
                                e.field("theme").str().required(),
                                e.field("first_day").str().required(),
                                e.field("last_day").str().required(),
                            )
                        })
                        .required()
                    })
                    .required(),
            })
        })
        .required()
    }
}

fn internal(e: impl std::fmt::Display) -> ApiError {
    tracing::error!("site theme: {e}");
    ApiError::internal()
}

async fn load(state: &AppState) -> Result<Schedule, ApiError> {
    let found = state.mongo().collection::<Document>(COLLECTION).find_one(doc! {"_id": ID}).await.map_err(internal)?;
    found.as_ref().map_or_else(|| Ok(Schedule::default()), |d| Schedule::from_doc(d).map_err(internal))
}

async fn current(State(state): State<AppState>) -> Result<Response, ApiError> {
    let s = load(&state).await?;
    let mut res =
        PydanticJson(json!({"theme": s.on(trove_day(dt::now())), "follow_events": s.follow_events})).into_response();
    res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("public, max-age=5"));
    Ok(res)
}

async fn read(State(state): State<AppState>, _: Superuser) -> Result<PydanticJson, ApiError> {
    Ok(PydanticJson(load(&state).await?.admin_json(dt::now())))
}

async fn save(
    State(state): State<AppState>,
    DepsThenBody(Superuser(admin), body): DepsThenBody<Superuser, Update>,
) -> Result<PydanticJson, ApiError> {
    let entries = body.entries.iter().map(|(t, a, b)| Entry::parse(t, a, b)).collect::<Result<Vec<_>, _>>();
    let schedule = entries.and_then(|e| Schedule::new(body.follow_events, e)).map_err(ApiError::bad_request)?;
    let now = dt::now();
    let entries: Vec<Document> = schedule
        .entries
        .iter()
        .map(|e| {
            doc! {"theme": e.theme, "first_day": e.first_day.to_string(), "last_day": e.last_day.to_string()}
        })
        .collect();
    let set = doc! {
        "follow_events": schedule.follow_events,
        "entries": entries,
        "updated_at": dt::to_bson(now),
        "updated_by_user_id": admin.id,
    };
    state
        .mongo()
        .collection::<Document>(COLLECTION)
        .update_one(doc! {"_id": ID}, doc! {"$set": set})
        .upsert(true)
        .await
        .map_err(internal)?;
    Ok(PydanticJson(schedule.admin_json(now)))
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;

    use super::*;

    fn entry(theme: &str, a: &str, b: &str) -> Entry {
        Entry::parse(theme, a, b).expect("entry")
    }

    #[test]
    fn themes_turn_at_the_server_reset() {
        let s = Schedule::new(true, vec![entry("snowfest", "2026-12-15", "2026-12-28")]).unwrap();
        let at = |m, d, h, min| s.on(trove_day(Utc.with_ymd_and_hms(2026, m, d, h, min, 0).unwrap()));
        assert_eq!(at(12, 15, 10, 59), None);
        assert_eq!(at(12, 15, 11, 0), Some("snowfest"));
        assert_eq!(at(12, 29, 10, 59), Some("snowfest"));
        assert_eq!(at(12, 29, 11, 0), None);
    }

    #[test]
    fn overlaps_and_bad_days_are_refused() {
        let new = |e| Schedule::new(false, e);
        let next = vec![entry("lunar", "2027-02-10", "2027-02-20"), entry("hearts", "2027-02-01", "2027-02-09")];
        assert_eq!(new(next).unwrap().entries[0].theme, "hearts");
        let clash = vec![entry("lunar", "2027-02-10", "2027-02-20"), entry("hearts", "2027-02-01", "2027-02-10")];
        assert_eq!(new(clash).unwrap_err(), "Heckbugs In Love and Lunar New Year overlap on 2027-02-10.");
        assert!(Entry::parse("lunar", "2027-02-10", "2027-02-09").is_err());
        assert!(Entry::parse("lunar", "10/02/2027", "2027-02-11").is_err());
        assert!(Entry::parse("neon", "2027-02-10", "2027-02-11").is_err());
    }

    #[test]
    fn stored_schedule_reads_back() {
        let d = doc! {"_id": ID, "follow_events": false, "entries": [
        {"theme": "bunfest", "first_day": "2027-03-23", "last_day": "2027-04-06"}]};
        let s = Schedule::from_doc(&d).unwrap();
        assert_eq!(s, Schedule::new(false, vec![entry("bunfest", "2027-03-23", "2027-04-06")]).unwrap());
        assert!(Schedule::from_doc(&doc! {"_id": ID}).is_err());
    }

    /// Point MONGO_URI / MONGO_DB at a throwaway mongo and run with `--ignored`.
    #[tokio::test]
    #[ignore = "writes to MONGO_URI"]
    async fn saved_schedule_reaches_the_site() {
        let state = AppState::new(crate::config::Settings::from_env().unwrap()).await.unwrap();
        state.mongo().collection::<Document>(COLLECTION).delete_many(doc! {}).await.unwrap();
        let admin: crate::auth::models::User = mongodb::bson::from_document(
            doc! {"_id": mongodb::bson::oid::ObjectId::new(), "email": "master@example.test", "is_superuser": true},
        )
        .unwrap();
        let site = async || {
            let res = current(State(state.clone())).await.unwrap();
            let body = axum::body::to_bytes(res.into_body(), 1000).await.unwrap();
            serde_json::from_slice::<Value>(&body).unwrap()
        };
        let put = async |follow_events, days: &[(&str, NaiveDate, NaiveDate)]| {
            let entries: Vec<Value> =
                days.iter().map(|(t, a, b)| json!({"theme": t, "first_day": a, "last_day": b})).collect();
            let sent = json!({"follow_events": follow_events, "entries": entries});
            let body = crate::validation::validate::<Update>(&crate::validation::BodyInput::Json(sent)).unwrap();
            save(State(state.clone()), DepsThenBody(Superuser(admin.clone()), body)).await
        };
        let today = trove_day(dt::now());
        let (next, later) = (today + Duration::days(1), today + Duration::days(9));

        assert_eq!(site().await, json!({"theme": null, "follow_events": true}));
        let saved = put(true, &[("bunfest", next, later), ("lunar", today, today)]).await.unwrap().0;
        assert_eq!(saved["entries"][0]["theme"], "lunar");
        assert_eq!(site().await, json!({"theme": "lunar", "follow_events": true}));
        assert!(put(true, &[("bunfest", today, later), ("lunar", today, today)]).await.is_err());
        assert_eq!(read(State(state.clone()), Superuser(admin.clone())).await.unwrap().0, saved);
        put(false, &[("bunfest", next, later)]).await.unwrap();
        assert_eq!(site().await, json!({"theme": null, "follow_events": false}));
    }
}
