//! `/site/structure-archive/*`: the Structure Archive's list, entries and 3D
//! models, read from the server-asset packs under `server_assets_dir`. Only
//! decoded models leave the server; the packs stay behind `/v1/server-assets`.

mod packs;
#[cfg(test)]
mod tests;

use std::{
    collections::{HashMap, VecDeque},
    io::Write,
    sync::{Arc, LazyLock, Mutex},
    time::Instant,
};

use axum::{
    Router,
    extract::{FromRequestParts, Request, State},
    http::{StatusCode, request::Parts},
    response::{IntoResponse, Response},
    routing::get,
};
use kiwi_core::structures::{
    model::{self, DungeonError, Model, ModelError, VOXEL_CAP},
    rooms,
};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::Semaphore;

use self::packs::{Archive, Source};
use crate::{
    auth::client::client_ip,
    blueprints::cache::{self, Cached},
    error::{ApiError, ErrorCode},
    pyjson::PydanticJson,
    ratelimit,
    site_live::flags::SiteGate,
    state::AppState,
};

const MODEL_VERSION: u32 = 2;
const CACHE_BYTES: usize = 256 * 1024 * 1024;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/site/structure-archive", get(list))
        .route("/site/structure-archive/entry", get(entry))
        .route("/site/structure-archive/model", get(model_route))
}

/// One build at a time: a whole dungeon can hold over a million voxels.
static BUILDS: Semaphore = Semaphore::const_new(1);

#[derive(Default)]
struct Lru {
    order: VecDeque<String>,
    map: HashMap<String, Arc<Cached>>,
    bytes: usize,
}

static MODELS: LazyLock<Mutex<Lru>> = LazyLock::new(Default::default);

fn cached(key: &str) -> Option<Arc<Cached>> {
    let mut lru = MODELS.lock().ok()?;
    let hit = lru.map.get(key).cloned()?;
    lru.order.retain(|k| k != key);
    lru.order.push_back(key.to_owned());
    Some(hit)
}

fn remember(key: String, value: Arc<Cached>) {
    let Ok(mut lru) = MODELS.lock() else { return };
    if value.gz.len() > CACHE_BYTES / 4 || lru.map.contains_key(&key) {
        return;
    }
    lru.bytes += value.gz.len();
    lru.order.push_back(key.clone());
    lru.map.insert(key, value);
    while lru.bytes > CACHE_BYTES {
        let Some(old) = lru.order.pop_front() else { break };
        if let Some(v) = lru.map.remove(&old) {
            lru.bytes -= v.gz.len();
        }
    }
}

fn query(parts: &Parts) -> HashMap<String, String> {
    axum::extract::Query::<HashMap<String, String>>::try_from_uri(&parts.uri).map(|q| q.0).unwrap_or_default()
}

fn invalid(message: &str) -> Response {
    ApiError::new(StatusCode::UNPROCESSABLE_ENTITY, ErrorCode::ValidationError, message).into_response()
}

fn public(body: Value, max_age: u32) -> Response {
    let mut r = PydanticJson(body).into_response();
    if let Ok(v) = format!("public, max-age={max_age}").parse() {
        r.headers_mut().insert(axum::http::header::CACHE_CONTROL, v);
    }
    r
}

async fn gate(state: &AppState, req: Request) -> Result<(Parts, Arc<Archive>), Response> {
    let (mut parts, _) = req.into_parts();
    SiteGate::from_request_parts(&mut parts, state).await?;
    let archive = packs::archive(state).await.map_err(IntoResponse::into_response)?;
    Ok((parts, archive))
}

/// `GET /site/structure-archive`: every entry of every pack, and the credits.
async fn list(State(state): State<AppState>, req: Request) -> Response {
    let (_, archive) = match gate(&state, req).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let entries: Vec<Value> = archive
        .items
        .iter()
        .map(|i| {
            json!({
                "id": i.id, "name": i.entry.name, "group": i.group, "kind": i.kind, "tags": i.tags,
                "credit": i.entry.credit, "type": i.entry.ty, "pieces": i.entry.pieces.len(),
            })
        })
        .collect();
    let packs: Vec<Value> = archive
        .packs
        .iter()
        .map(|p| json!({"name": p.name, "version": p.version, "description": p.description}))
        .collect();
    public(json!({"packs": packs, "groups": archive.groups, "entries": entries, "credits": archive.credits}), 300)
}

/// `GET /site/structure-archive/entry?id=`: one entry and its pieces.
async fn entry(State(state): State<AppState>, req: Request) -> Response {
    let (parts, archive) = match gate(&state, req).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let q = query(&parts);
    let Some(item) = q.get("id").and_then(|id| archive.item(id)) else {
        return ApiError::not_found("No such structure.").into_response();
    };
    let whole = match archive.whole(&item.id) {
        Some(w) => w,
        None => {
            let Ok(_permit) = BUILDS.acquire().await else { return ApiError::internal().into_response() };
            let (a, id) = (archive.clone(), item.id.clone());
            match tokio::task::spawn_blocking(move || a.compute_whole(&id)).await {
                Ok(w) => w,
                Err(_) => return ApiError::internal().into_response(),
            }
        }
    };
    let pack = item.pack.as_str();
    let pieces: Vec<Value> = item
        .entry
        .pieces
        .iter()
        .map(|(path, section)| {
            json!({"id": format!("{pack}/{path}"), "name": kiwi_core::structures::stem(path, ".blueprint"), "section": section})
        })
        .collect();
    public(
        json!({
            "id": item.id, "name": item.entry.name, "type": item.entry.ty, "group": item.group, "kind": item.kind,
            "tags": item.tags, "credit": item.entry.credit, "entry_kind": item.entry.kind.as_str(),
            "whole": whole, "pieces": pieces, "missing": item.entry.missing,
            "rooms": item.pack == packs::ROOMS, "copies": archive.world(&item.id).map(|w| w.layouts.len()),
            "partial": archive.world(&item.id).is_some_and(|w| w.layouts.iter().any(|l| !l.whole)),
        }),
        300,
    )
}

enum Built {
    Model(Model, Option<(Vec<String>, u32)>),
    Failed(StatusCode, String),
}

fn build(archive: &Archive, source: &Source, seed: u32) -> Built {
    let fail = |e: ModelError| match e {
        ModelError::TooLarge(n) => Built::Failed(
            StatusCode::PAYLOAD_TOO_LARGE,
            format!("This structure is too large to preview ({n} voxels)."),
        ),
        ModelError::Empty => {
            Built::Failed(StatusCode::UNPROCESSABLE_ENTITY, "This blueprint is empty or could not be decoded.".into())
        }
    };
    match source {
        Source::Whole(i) => {
            let item = &archive.items[*i];
            match model::dungeon(archive.files(&item.pack), &item.entry, seed, VOXEL_CAP) {
                Ok(d) => Built::Model(d.model, Some((d.pieces, d.seed))),
                Err(DungeonError::TooLarge(n)) => fail(ModelError::TooLarge(n)),
                Err(DungeonError::Empty) => Built::Failed(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "None of this structure's pieces could be read.".into(),
                ),
                Err(DungeonError::NoRoot) => {
                    Built::Failed(StatusCode::UNPROCESSABLE_ENTITY, kiwi_core::structures::assemble::NO_ROOT.into())
                }
            }
        }
        Source::World(id) => match archive.world(id) {
            Some(w) => rooms::world(archive.files(packs::ROOMS), w, seed, VOXEL_CAP)
                .map_or_else(fail, |(m, pieces)| Built::Model(m, Some((pieces, seed)))),
            None => Built::Failed(StatusCode::NOT_FOUND, "No such structure.".into()),
        },
        Source::Room(pack, path) => match archive.files(pack).get(path) {
            Some(raw) => rooms::room(raw, VOXEL_CAP).map_or_else(fail, |m| Built::Model(m, None)),
            None => Built::Failed(StatusCode::NOT_FOUND, "No such structure.".into()),
        },
        Source::Blueprint(pack, path) => match archive.files(pack).get(path) {
            Some(raw) => model::blueprint(raw, VOXEL_CAP).map_or_else(fail, |m| Built::Model(m, None)),
            None => Built::Failed(StatusCode::NOT_FOUND, "No such structure.".into()),
        },
        Source::Cornerstone(pack, path) => match archive.files(pack).get(path) {
            Some(raw) => model::cornerstone(raw, VOXEL_CAP).map_or_else(fail, |m| Built::Model(m, None)),
            None => Built::Failed(StatusCode::NOT_FOUND, "No such structure.".into()),
        },
    }
}

fn header(id: &str, m: &Model, whole: &Option<(Vec<String>, u32)>) -> Map<String, Value> {
    let mut h = Map::new();
    h.insert("path".into(), json!(id));
    h.insert("count".into(), json!(m.count));
    h.insert("size".into(), json!(m.size));
    if let Some((pieces, seed)) = whole {
        h.insert("seed".into(), json!(seed));
        h.insert("pieces".into(), json!(pieces));
    }
    h
}

/// The model as JSON, or in the `KVX1` container `voxel_binary.js` reads.
pub fn encode(id: &str, m: &Model, whole: &Option<(Vec<String>, u32)>, bin: bool) -> Option<Vec<u8>> {
    let has_spec = m.spec.iter().any(|&s| s != 0);
    let mut h = header(id, m, whole);
    if !bin {
        let mut out = serde_json::to_vec(&Value::Object(h)).ok()?;
        out.pop();
        let mut field = |name: &str, list: Vec<u8>| {
            out.extend_from_slice(format!(",\"{name}\":").as_bytes());
            out.extend_from_slice(&list);
        };
        field("x", serde_json::to_vec(&m.x).ok()?);
        field("y", serde_json::to_vec(&m.y).ok()?);
        field("z", serde_json::to_vec(&m.z).ok()?);
        field("rgb", serde_json::to_vec(&m.rgb).ok()?);
        field("kind", serde_json::to_vec(&m.kind).ok()?);
        field("level", serde_json::to_vec(&m.level).ok()?);
        if has_spec {
            field("spec", serde_json::to_vec(&m.spec).ok()?);
        }
        out.push(b'}');
        return Some(out);
    }
    let mut body: Vec<u8> = Vec::with_capacity(m.count * 11);
    let mut index = Map::new();
    let mut put = |name: &str, dtype: &str, bytes: Vec<u8>, n: usize, body: &mut Vec<u8>| {
        index.insert(name.into(), json!([body.len(), n, dtype]));
        body.extend_from_slice(&bytes);
        body.resize(body.len().next_multiple_of(4), 0);
    };
    for (name, axis) in [("x", &m.x), ("y", &m.y), ("z", &m.z)] {
        let mut b = Vec::with_capacity(axis.len() * 2);
        for v in axis {
            b.extend_from_slice(&i16::try_from(*v).ok()?.to_le_bytes());
        }
        put(name, "i16", b, axis.len(), &mut body);
    }
    put("rgb", "u32", m.rgb.iter().flat_map(|v| v.to_le_bytes()).collect(), m.count, &mut body);
    put("kind", "u8", m.kind.clone(), m.count, &mut body);
    put("level", "u8", m.level.iter().map(|&l| l.min(255) as u8).collect(), m.count, &mut body);
    if has_spec {
        put("spec", "u8", m.spec.clone(), m.count, &mut body);
    }
    h.insert("_bin".into(), Value::Object(index));
    let head = serde_json::to_string(&Value::Object(h)).ok()?;
    let mut out = b"KVX1".to_vec();
    out.extend_from_slice(&(head.len() as u32).to_le_bytes());
    out.extend_from_slice(head.as_bytes());
    out.resize(out.len().next_multiple_of(4), 0);
    out.extend_from_slice(&body);
    Some(out)
}

fn gzip(data: &[u8]) -> Option<Vec<u8>> {
    let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::new(6));
    gz.write_all(data).ok()?;
    gz.finish().ok()
}

/// `GET /site/structure-archive/model?id=&seed=&fmt=`: an entry as a whole
/// (built with `seed`, 0 for the archive's own layout), or one piece.
async fn model_route(State(state): State<AppState>, req: Request) -> Response {
    let (parts, archive) = match gate(&state, req).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let (max, window) = ratelimit::get_rate_limit(&state, "structure_archive_rate_limit").await;
    let ip = client_ip(&parts).unwrap_or_else(|| "unknown".into());
    if let Err(r) = ratelimit::check_rate_limit(&state, &format!("structures:{ip}"), max, window).await {
        return r.into_response();
    }
    serve_model(&parts, archive).await
}

async fn serve_model(parts: &Parts, archive: Arc<Archive>) -> Response {
    let q = query(parts);
    let Some(id) = q.get("id") else { return invalid("Pass the id of a structure.") };
    let seed = match q.get("seed").map(|s| s.parse::<u32>()) {
        None => 0,
        Some(Ok(s)) if s <= kiwi_core::structures::assemble::MAX_SEED => s,
        Some(_) => return invalid("seed must be a whole number from 0 to 100."),
    };
    let bin = match q.get("fmt").map(String::as_str) {
        None | Some("json") => false,
        Some("bin") => true,
        Some(_) => return invalid("fmt must be json or bin."),
    };
    let Some(source) = archive.source(id) else {
        return ApiError::not_found("No such structure.").into_response();
    };
    let seed = if matches!(source, Source::Whole(_) | Source::World(_)) { seed } else { 0 };
    let key = format!("{MODEL_VERSION}:{}:{id}:{seed}:{bin}", archive.stamp);
    if let Some(hit) = cached(&key) {
        let mut c = (*hit).clone();
        c.hit = true;
        return cache::respond(&parts.headers, &c, 3600);
    }
    let Ok(_permit) = BUILDS.acquire().await else { return ApiError::internal().into_response() };
    let started = Instant::now();
    let (a, id2) = (archive.clone(), id.clone());
    let done = tokio::task::spawn_blocking(move || match build(&a, &source, seed) {
        Built::Model(m, whole) => {
            let count = m.count as i64;
            let raw = encode(&id2, &m, &whole, bin);
            drop(m);
            Ok((raw.and_then(|r| gzip(&r)), count))
        }
        Built::Failed(status, msg) => Err((status, msg)),
    })
    .await;
    let (gz, count) = match done {
        Ok(Ok((Some(gz), count))) => (gz, count),
        Ok(Ok((None, _))) => {
            return ApiError::new(
                StatusCode::PAYLOAD_TOO_LARGE,
                ErrorCode::BadRequest,
                "This structure is too large to preview.",
            )
            .into_response();
        }
        Ok(Err((status, msg))) => return ApiError::new(status, ErrorCode::BadRequest, msg).into_response(),
        Err(_) => return ApiError::internal().into_response(),
    };
    let etag = hex::encode(Sha256::digest(key.as_bytes()));
    let c = Arc::new(Cached {
        etag: etag[..40].to_owned(),
        gz,
        count,
        hit: false,
        build_ms: started.elapsed().as_secs_f64() * 1000.0,
        stored: true,
        media_type: if bin { "application/x-kiwi-voxel" } else { "application/json" },
    });
    remember(key, c.clone());
    cache::respond(&parts.headers, &c, 3600)
}
