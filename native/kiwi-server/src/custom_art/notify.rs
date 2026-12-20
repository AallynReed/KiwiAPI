//! Fox Hearth posts each new request to the review channel in
//! `custom_art.discord_channel_id`. Best effort: a failure is logged and never touches
//! the request. The requester's email stays out of the post.

use kiwi_core::pystr;
use serde_json::{Value, json};

use super::{ArtRequest, lane_label, lane_of};
use crate::{
    dt,
    outbound::discord::{API, Http, Payload, Transport},
    pyjson,
    runtime_config::get_setting,
    state::AppState,
};

pub const CHANNEL_KEY: &str = "custom_art.discord_channel_id";
const REVIEW_URL: &str = "https://dev.aallyn.net/#customart";

pub fn channel_id(raw: &str) -> Option<&str> {
    let id = raw.trim();
    (!id.is_empty() && id.len() <= 21 && id.bytes().all(|b| b.is_ascii_digit())).then_some(id)
}

pub fn message(r: &ArtRequest) -> Value {
    let who = if r.kind == "club" { "Club" } else { "Player" };
    let pictures: Vec<String> = r
        .pictures
        .iter()
        .map(|(slot, p)| {
            format!("{} {}×{}", lane_of(&r.kind, slot).map_or(slot.as_str(), |l| lane_label(l)), p.width, p.height)
        })
        .collect();
    let mut fields = vec![
        json!({"name": who, "value": pystr::prefix(&r.name, 1024), "inline": true}),
        json!({"name": "Pictures", "value": pictures.join("\n"), "inline": true}),
    ];
    if let Some(note) = r.note.as_deref().filter(|n| !n.trim().is_empty()) {
        fields.push(json!({"name": "Note", "value": pystr::prefix(note, 1024), "inline": false}));
    }
    json!({
        "embeds": [{
            "title": "New custom art request",
            "url": REVIEW_URL,
            "description": "Waiting for review in the dev portal.",
            "fields": fields,
            "timestamp": dt::isoformat(&r.created_at),
        }],
        "allowed_mentions": {"parse": []},
    })
}

pub async fn post(state: &AppState, r: &ArtRequest) {
    let raw = match get_setting(state, CHANNEL_KEY).await {
        Ok(Value::String(s)) => s,
        Ok(_) => return,
        Err(e) => {
            tracing::warn!("custom art notify: {e:#}");
            return;
        }
    };
    if raw.trim().is_empty() {
        return;
    }
    let Some(channel) = channel_id(&raw) else {
        tracing::warn!("custom art notify: {CHANNEL_KEY} is not a channel id");
        return;
    };
    let Some(token) = state.settings().discord_bot_token.as_deref().filter(|t| !t.is_empty()) else {
        tracing::warn!("custom art notify: DISCORD_BOT_TOKEN is not configured");
        return;
    };
    let url = format!("{API}/channels/{channel}/messages");
    let auth = format!("Bot {token}");
    match Http::bot().post(&url, Some(&auth), Payload::Json(pyjson::dumps(&message(r)))).await {
        Ok(reply) if (200..300).contains(&reply.status) => {}
        Ok(reply) => tracing::warn!("custom art notify: Discord answered {}: {}", reply.status, reply.text200()),
        Err(e) => tracing::warn!("custom art notify: {e}"),
    }
}
