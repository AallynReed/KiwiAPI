//! The packs the archive shows, read once per `index.json` and kept in memory.

use std::{
    collections::HashMap,
    io::Read,
    path::Path,
    sync::{Arc, LazyLock, Mutex},
};

use kiwi_core::structures::{
    self, Entry, Files, Kind, credits,
    rooms::{self, RoomEntry},
};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::{error::ApiError, state::AppState};

/// The dungeon archive: `.dungeon` manifests, folders and loose blueprints.
pub const DUNGEONS: &str = "dungeons";
/// `trv-cornerstone/1` builds.
pub const CORNERSTONES: &str = "starter-hut";
/// Delve and Geode cave rooms, with recorded layouts.
pub const ROOMS: &str = "delves-and-caves";

const MAX_FILE: u64 = 64 * 1024 * 1024;
const MAX_PACK: u64 = 1024 * 1024 * 1024;

pub struct PackInfo {
    pub name: String,
    pub version: String,
    pub description: String,
}

pub struct Item {
    pub id: String,
    pub pack: String,
    pub entry: Entry,
    pub group: String,
    pub kind: String,
    pub tags: Vec<String>,
    cornerstone: bool,
}

pub enum Source {
    Whole(usize),
    /// A recorded delve or cave.
    World(String),
    /// A closed room, shown without its roof.
    Room(String, String),
    Blueprint(String, String),
    Cornerstone(String, String),
}

pub struct Archive {
    pub stamp: String,
    pub packs: Vec<PackInfo>,
    pub groups: Vec<String>,
    pub items: Vec<Item>,
    pub credits: Vec<Value>,
    by_id: HashMap<String, usize>,
    worlds: HashMap<String, RoomEntry>,
    files: HashMap<String, Files>,
    whole: Mutex<HashMap<String, bool>>,
    none: Files,
}

impl Archive {
    pub fn empty(stamp: String) -> Self {
        Archive {
            stamp,
            packs: Vec::new(),
            groups: Vec::new(),
            items: Vec::new(),
            credits: Vec::new(),
            by_id: HashMap::new(),
            worlds: HashMap::new(),
            files: HashMap::new(),
            whole: Mutex::new(HashMap::new()),
            none: Files::new(),
        }
    }

    pub fn item(&self, id: &str) -> Option<&Item> {
        self.by_id.get(id).map(|&i| &self.items[i])
    }

    pub fn world(&self, id: &str) -> Option<&RoomEntry> {
        self.worlds.get(id).filter(|w| !w.layouts.is_empty())
    }

    pub fn files(&self, pack: &str) -> &Files {
        self.files.get(pack).unwrap_or(&self.none)
    }

    pub fn source(&self, id: &str) -> Option<Source> {
        if let Some(&i) = self.by_id.get(id) {
            let item = &self.items[i];
            if item.pack == ROOMS {
                return self.world(id).map(|_| Source::World(id.to_owned()));
            }
            return Some(if item.cornerstone {
                Source::Cornerstone(item.pack.clone(), item.entry.path.clone())
            } else if item.entry.kind == Kind::Blueprint {
                Source::Blueprint(item.pack.clone(), item.entry.path.clone())
            } else {
                Source::Whole(i)
            });
        }
        let (pack, path) = id.split_once('/')?;
        (path.ends_with(".blueprint") && self.files(pack).contains_key(path)).then(|| {
            let source = if pack == ROOMS { Source::Room } else { Source::Blueprint };
            source(pack.to_owned(), path.to_owned())
        })
    }

    /// Known without building: single blueprints are never whole.
    pub fn whole(&self, id: &str) -> Option<bool> {
        let item = self.item(id)?;
        if item.pack == ROOMS {
            return Some(self.world(id).is_some());
        }
        if item.cornerstone || item.entry.kind == Kind::Blueprint {
            return Some(false);
        }
        self.whole.lock().ok()?.get(id).copied()
    }

    pub fn compute_whole(&self, id: &str) -> bool {
        if let Some(w) = self.whole(id) {
            return w;
        }
        let Some(item) = self.item(id) else { return false };
        let w = structures::model::is_whole(self.files(&item.pack), &item.entry);
        if let Ok(mut m) = self.whole.lock() {
            m.insert(id.to_owned(), w);
        }
        w
    }
}

fn plain(name: &str) -> bool {
    let known = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '-' | '_' | '.');
    !name.is_empty() && name.len() <= 64 && !name.starts_with('.') && name.chars().all(known)
}

/// A pack's files, lower-cased, refusing paths that leave its folder.
pub fn untar(tar_gz: &[u8]) -> anyhow::Result<Files> {
    let mut files = Files::new();
    let mut total = 0u64;
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(tar_gz));
    for item in archive.entries()? {
        let item = item?;
        if !item.header().entry_type().is_file() {
            continue;
        }
        let path = item.path()?.to_string_lossy().replace('\\', "/");
        let path = path.trim_start_matches("./").to_lowercase();
        if path.is_empty() || path.split('/').any(|s| s.is_empty() || s == "." || s == "..") {
            continue;
        }
        let size = item.header().size()?;
        total += size;
        anyhow::ensure!(size <= MAX_FILE && total <= MAX_PACK, "pack is too large");
        let mut data = Vec::with_capacity(size as usize);
        item.take(MAX_FILE).read_to_end(&mut data)?;
        files.insert(path, data);
    }
    Ok(files)
}

fn item(pack: &str, entry: Entry) -> Item {
    let tags = structures::tags(&entry.path);
    Item {
        id: format!("{pack}/{}", entry.path),
        pack: pack.to_owned(),
        group: entry.group.to_owned(),
        kind: structures::kind_tag(&tags).to_owned(),
        tags: tags.into_iter().map(str::to_owned).collect(),
        entry,
        cornerstone: false,
    }
}

fn room_item(pack: &str, r: &RoomEntry) -> Item {
    let kind = if r.cave { rooms::CAVE } else { rooms::DELVE };
    Item {
        id: format!("{pack}/{}", r.entry.path),
        pack: pack.to_owned(),
        entry: r.entry.clone(),
        group: rooms::GROUP.to_owned(),
        kind: kind.to_owned(),
        tags: vec![kind.to_owned()],
        cornerstone: false,
    }
}

fn cornerstones(pack: &str, files: &Files) -> Vec<Item> {
    files
        .iter()
        .filter(|(p, raw)| {
            p.ends_with(".jsonl") && raw.starts_with(b"{") && raw.windows(18).any(|w| w == b"trv-cornerstone/1\"")
        })
        .map(|(p, _)| Item {
            id: format!("{pack}/{p}"),
            pack: pack.to_owned(),
            entry: Entry {
                path: p.clone(),
                kind: Kind::Blueprint,
                name: structures::label(structures::stem(p, ".jsonl")),
                ty: String::new(),
                credit: Vec::new(),
                group: "Other builds",
                pieces: Vec::new(),
                missing: Vec::new(),
            },
            group: "Other builds".into(),
            kind: "Cornerstone".into(),
            tags: vec!["Cornerstone".into()],
            cornerstone: true,
        })
        .collect()
}

pub fn load(root: &Path, index: &[u8], stamp: String) -> anyhow::Result<Archive> {
    let index: Value = serde_json::from_slice(index)?;
    let mut out = Archive::empty(stamp);
    out.groups = structures::GROUPS.iter().map(|g| (*g).to_owned()).collect();
    for p in index.get("packs").and_then(Value::as_array).into_iter().flatten() {
        let s = |k: &str| p.get(k).and_then(Value::as_str).unwrap_or("").to_owned();
        let (name, version, sha) = (s("name"), s("version"), s("sha256"));
        if ![DUNGEONS, CORNERSTONES, ROOMS].contains(&name.as_str()) || !plain(&name) || !plain(&version) {
            continue;
        }
        let raw = match std::fs::read(root.join(&name).join(format!("{version}.tar.gz"))) {
            Ok(r) => r,
            Err(e) => {
                tracing::error!("structure archive: {name} {version}: {e}");
                continue;
            }
        };
        if hex::encode(Sha256::digest(&raw)) != sha {
            tracing::error!("structure archive: {name} {version} does not match its sha256");
            continue;
        }
        let files = untar(&raw)?;
        drop(raw);
        let items: Vec<Item> = if name == DUNGEONS {
            structures::entries(&files).into_iter().map(|e| item(&name, e)).collect()
        } else if name == ROOMS {
            rooms::entries(&files)
                .into_iter()
                .map(|r| {
                    let i = room_item(&name, &r);
                    out.worlds.insert(i.id.clone(), r);
                    i
                })
                .collect()
        } else {
            cornerstones(&name, &files)
        };
        if name == DUNGEONS
            && let Some(text) = files.get("contributors.md")
        {
            let link = format!("{version}/{}", structures::ROOT);
            let resolve = |target: &str| -> Option<String> {
                let path = target.strip_prefix(&link)?.to_lowercase();
                let hit = items
                    .iter()
                    .find(|i| i.entry.path == path)
                    .or_else(|| items.iter().find(|i| i.entry.pieces.iter().any(|(p, _)| *p == path)))?;
                Some(format!("/structure-archive/{}", hit.id))
            };
            out.credits = credits::blocks(&String::from_utf8_lossy(text), &resolve);
        }
        out.packs.push(PackInfo { name: name.clone(), version, description: s("description") });
        out.items.extend(items);
        out.files.insert(name, files);
    }
    out.items
        .sort_by(|a, b| a.entry.name.to_lowercase().cmp(&b.entry.name.to_lowercase()).then_with(|| a.id.cmp(&b.id)));
    out.by_id = out.items.iter().enumerate().map(|(i, it)| (it.id.clone(), i)).collect();
    Ok(out)
}

static LOADED: LazyLock<tokio::sync::Mutex<Option<Arc<Archive>>>> = LazyLock::new(Default::default);

/// The packs as `index.json` lists them now; read again when it changes.
pub async fn archive(state: &AppState) -> Result<Arc<Archive>, ApiError> {
    let root = std::path::PathBuf::from(&state.settings().server_assets_dir);
    let index = match tokio::fs::read(root.join("index.json")).await {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(e) => {
            tracing::error!("structure archive index: {e}");
            return Err(ApiError::internal());
        }
    };
    let stamp = hex::encode(&Sha256::digest(&index)[..8]);
    let mut slot = LOADED.lock().await;
    if let Some(a) = slot.as_ref()
        && a.stamp == stamp
    {
        return Ok(a.clone());
    }
    let built = if index.is_empty() {
        Archive::empty(stamp)
    } else {
        let s = stamp.clone();
        match tokio::task::spawn_blocking(move || load(&root, &index, s)).await {
            Ok(Ok(a)) => a,
            Ok(Err(e)) => {
                tracing::error!("structure archive load: {e:#}");
                return Err(ApiError::internal());
            }
            Err(_) => return Err(ApiError::internal()),
        }
    };
    let built = Arc::new(built);
    *slot = Some(built.clone());
    Ok(built)
}
