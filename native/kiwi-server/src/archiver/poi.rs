//! The dungeon and lair blueprints the client never downloads, imported from
//! the community preservation archive as two read-only branches next to the
//! CDN ones. A master starts the import; it is pinned to one commit.

use std::{collections::HashSet, io::Read, sync::Mutex};

use axum::extract::State;
use chrono::{DateTime, Utc};
use mongodb::bson::{Document, doc};
use serde_json::{Value, json};

use super::{
    cas::ContentStore,
    repo::{Op, STATE, bulk_write, state_op},
};
use crate::{admin::Res, auth::Superuser, dt, error::ApiError, pyjson::PydanticJson, state::AppState};

pub const REPO: &str = "xigbotic/trove-dungeon-archive";
pub const COMMIT: &str = "3dc66e239e3ad4ed60d6550c5d2c93af8ab623a0";
/// `(branch, folder in the archive)`, newest first.
pub const BRANCHES: [(&str, &str); 2] = [("poi-v2.06", "v2.06"), ("poi-v1.00", "v1.00")];
const MAX_TARBALL: usize = 256 * 1024 * 1024;

/// Every branch the read routes serve: the CDN's, then these.
pub const READ_BRANCHES: [&str; 4] = ["live-us", "pts", "poi-v2.06", "poi-v1.00"];

pub fn is_poi(branch: &str) -> bool {
    BRANCHES.iter().any(|(b, _)| *b == branch)
}

/// Whole dungeon maps run to ~1.15M voxels; each builds once and is cached.
pub fn voxel_cap(branch: &str) -> usize {
    if is_poi(branch) { 1_500_000 } else { kiwi_core::voxel::RENDER_VOXEL_CAP }
}

#[derive(Debug, Clone, Default)]
pub struct Status {
    pub running: bool,
    pub started_at: Option<DateTime<Utc>>,
    pub finished_at: Option<DateTime<Utc>>,
    pub files: i64,
    pub removed: i64,
    pub error: Option<String>,
}

static STATUS: Mutex<Option<Status>> = Mutex::new(None);

fn status() -> Status {
    STATUS.lock().ok().and_then(|s| s.clone()).unwrap_or_default()
}

fn set_status(f: impl FnOnce(&mut Status)) {
    if let Ok(mut s) = STATUS.lock() {
        f(s.get_or_insert_with(Status::default));
    }
}

fn status_json() -> Value {
    let s = status();
    json!({
        "repo": REPO, "commit": COMMIT, "running": s.running, "files": s.files, "removed": s.removed,
        "started_at": s.started_at.as_ref().map(dt::pydantic),
        "finished_at": s.finished_at.as_ref().map(dt::pydantic),
        "error": s.error,
    })
}

/// One archived file: `(branch, path as the game names it, bytes)`.
pub type Entry = (&'static str, String, Vec<u8>);

/// The files of a `codeload` tarball that belong to a branch. Paths are
/// lowercased like the CDN's; anything outside a version folder is skipped
/// except the credits, which every branch carries.
pub fn entries(tar_gz: &[u8]) -> anyhow::Result<Vec<Entry>> {
    let mut out = Vec::new();
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(tar_gz));
    for item in archive.entries()? {
        let mut item = item?;
        if !item.header().entry_type().is_file() {
            continue;
        }
        let full = item.path()?.to_string_lossy().replace('\\', "/");
        let Some((_, rel)) = full.split_once('/') else { continue };
        if rel.split('/').any(|seg| seg == ".." || seg.is_empty()) {
            continue;
        }
        let mut data = Vec::new();
        item.read_to_end(&mut data)?;
        if rel.eq_ignore_ascii_case("CONTRIBUTORS.md") {
            for (b, _) in BRANCHES {
                out.push((b, "contributors.md".to_owned(), data.clone()));
            }
            continue;
        }
        let Some((folder, path)) = rel.split_once('/') else { continue };
        if let Some((b, _)) = BRANCHES.iter().find(|(_, f)| *f == folder) {
            out.push((b, path.to_lowercase(), data));
        }
    }
    Ok(out)
}

async fn download() -> anyhow::Result<Vec<u8>> {
    let url = format!("https://codeload.github.com/{REPO}/tar.gz/{COMMIT}");
    let client = crate::http::client_builder().timeout(std::time::Duration::from_secs(300)).build()?;
    let res = client.get(&url).send().await?.error_for_status()?;
    let body = res.bytes().await?;
    anyhow::ensure!(body.len() <= MAX_TARBALL, "archive is {} bytes, over the limit", body.len());
    Ok(body.to_vec())
}

async fn run(state: &AppState) -> anyhow::Result<()> {
    let db = state.inner.db.mongo.as_ref().ok_or_else(|| anyhow::anyhow!("MONGO_URI not configured"))?;
    let tarball = download().await?;
    let store = ContentStore::new(&state.settings().trove_update_store_dir);
    let stored = tokio::task::spawn_blocking(move || -> anyhow::Result<Vec<(&'static str, String, String, i64)>> {
        entries(&tarball)?.into_iter().map(|(b, p, data)| Ok((b, p, store.put(&data)?.0, data.len() as i64))).collect()
    })
    .await??;
    for (branch, _) in BRANCHES {
        let rows: Vec<_> = stored.iter().filter(|(b, ..)| *b == branch).collect();
        let keep: HashSet<&str> = rows.iter().map(|(_, p, ..)| p.as_str()).collect();
        let ops: Vec<Op> =
            rows.iter().map(|(_, p, sha, size)| state_op(branch, p, sha, None, *size, None, None, 0)).collect();
        for chunk in ops.chunks(1000) {
            bulk_write(db, STATE, chunk).await?;
        }
        let mut cursor = db
            .collection::<Document>(STATE)
            .find(doc! {"branch": branch})
            .projection(doc! {"path": 1, "_id": 0})
            .await?;
        let mut stale = Vec::new();
        while cursor.advance().await? {
            if let Ok(p) = cursor.current().get_str("path")
                && !keep.contains(p)
            {
                stale.push(p.to_owned());
            }
        }
        if !stale.is_empty() {
            db.collection::<Document>(STATE).delete_many(doc! {"branch": branch, "path": {"$in": &stale}}).await?;
        }
        set_status(|s| {
            s.files += rows.len() as i64;
            s.removed += stale.len() as i64;
        });
    }
    Ok(())
}

async fn tracked(state: AppState) {
    match run(&state).await {
        Ok(()) => tracing::info!("poi archive: imported {} files at {COMMIT}", status().files),
        Err(e) => {
            tracing::error!("poi archive import failed: {e:#}");
            set_status(|s| s.error = Some(kiwi_core::pystr::prefix(&e.to_string(), 500).to_owned()));
        }
    }
    set_status(|s| {
        s.running = false;
        s.finished_at = Some(dt::now());
    });
}

pub async fn import(State(state): State<AppState>, _: Superuser) -> Res {
    if status().running {
        return Ok(PydanticJson(json!({"started": false, "message": "An import is already running."})));
    }
    set_status(|s| *s = Status { running: true, started_at: Some(dt::now()), ..Default::default() });
    tokio::spawn(tracked(state));
    Ok(PydanticJson(json!({"started": true, "message": "Import started."})))
}

pub async fn import_status(_: Superuser) -> Result<PydanticJson, ApiError> {
    Ok(PydanticJson(status_json()))
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use super::*;

    fn tarball(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut b = tar::Builder::new(Vec::new());
        for (path, data) in files {
            let mut h = tar::Header::new_gnu();
            h.set_size(data.len() as u64);
            h.set_mode(0o644);
            h.set_cksum();
            b.append_data(&mut h, path, *data).unwrap();
        }
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        gz.write_all(&b.into_inner().unwrap()).unwrap();
        gz.finish().unwrap()
    }

    #[test]
    fn maps_version_folders_to_branches() {
        let tgz = tarball(&[
            ("root/README.md", b"r"),
            ("root/CONTRIBUTORS.md", b"c"),
            ("root/v2.06/blueprints/poi/BR_Ark_00.blueprint", b"a"),
            ("root/v1.00/blueprints/poi/dungeon/x.dungeon", b"d"),
            ("root/v9.99/blueprints/poi/y.blueprint", b"y"),
        ]);
        let mut got: Vec<(&str, String)> = entries(&tgz).unwrap().into_iter().map(|(b, p, _)| (b, p)).collect();
        got.sort();
        assert_eq!(
            got,
            vec![
                ("poi-v1.00", "blueprints/poi/dungeon/x.dungeon".to_owned()),
                ("poi-v1.00", "contributors.md".to_owned()),
                ("poi-v2.06", "blueprints/poi/br_ark_00.blueprint".to_owned()),
                ("poi-v2.06", "contributors.md".to_owned()),
            ]
        );
    }
}
