//! The Structure Archive: dungeon and lair builds from the community archive
//! pack (manifests, folders, loose blueprints), how the game puts a whole
//! dungeon together from its pieces, and the viewer payload of a build.

pub mod assemble;
pub mod credits;
pub mod model;
pub mod rooms;

#[cfg(test)]
mod tests;

use std::collections::{BTreeMap, HashMap};
use std::sync::LazyLock;

use regex::Regex;

/// The archive's folder that every rule below is written against; a pack's
/// paths start inside it.
pub const ROOT: &str = "blueprints/poi/";

/// Files of a pack: lower-case path inside the pack => bytes.
pub type Files = BTreeMap<String, Vec<u8>>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Dungeon,
    Folder,
    Blueprint,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Dungeon => "dungeon",
            Kind::Folder => "folder",
            Kind::Blueprint => "blueprint",
        }
    }
}

#[derive(Clone, Debug)]
pub struct Entry {
    /// The `.dungeon`, the folder or the blueprint, inside the pack.
    pub path: String,
    pub kind: Kind,
    pub name: String,
    pub ty: String,
    pub credit: Vec<String>,
    pub group: &'static str,
    /// Blueprint path => manifest section, in manifest order.
    pub pieces: Vec<(String, String)>,
    pub missing: Vec<String>,
}

impl Entry {
    pub fn folder(&self) -> &str {
        match self.kind {
            Kind::Folder => &self.path,
            _ => parent(&self.path),
        }
    }
}

pub fn parent(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(d, _)| d)
}

pub fn stem<'a>(path: &'a str, ext: &str) -> &'a str {
    let name = path.rsplit_once('/').map_or(path, |(_, n)| n);
    name.strip_suffix(ext).unwrap_or(name)
}

/// A manifest name with case and underscores ignored.
pub fn name_key(name: &str) -> String {
    name.to_lowercase().replace('_', "")
}

pub const GROUPS: [&str; 5] = ["Lairs", "Dungeons", "Large dungeons", rooms::GROUP, "Other builds"];
pub const KINDS: [&str; 10] =
    ["PvP", "Minigame", "Hub", "Arena", "Fort", "Shrine", "Outpost", "Recipe lair", "Tutorial", "Geode cave"];

fn re(s: &str) -> Regex {
    Regex::new(s).expect("valid regex")
}

/// The game's star tier, from the archive folder.
pub fn group(path: &str) -> &'static str {
    static LARGE: LazyLock<Regex> =
        LazyLock::new(|| re("^blueprints/poi/(geode/dungeon_fivestar|dungeon/giantlands/fivestar)"));
    static DUNGEON: LazyLock<Regex> = LazyLock::new(|| re("^blueprints/poi/(dungeon/|geode/dungeon_threestar/)"));
    static LAIR: LazyLock<Regex> = LazyLock::new(|| re("^blueprints/poi/(lair/|geode/lair/|geode/cave_[a-z]+/lair/)"));
    let p = format!("{ROOT}{}", path.to_lowercase());
    if LARGE.is_match(&p) {
        "Large dungeons"
    } else if DUNGEON.is_match(&p) {
        "Dungeons"
    } else if LAIR.is_match(&p) {
        "Lairs"
    } else {
        "Other builds"
    }
}

/// What kind of build it is, Seasonal, Archived.
pub fn tags(path: &str) -> Vec<&'static str> {
    static KIND_RULES: LazyLock<Vec<(Regex, &str)>> = LazyLock::new(|| {
        [
            ("/e_g_pvp_", "PvP"),
            ("/e_g_minigame_", "Minigame"),
            ("^blueprints/poi/(geode/)?hub(/|$)", "Hub"),
            ("^blueprints/poi/br_", "Arena"),
            ("^blueprints/poi/fort/", "Fort"),
            ("^blueprints/poi/shrine/[^/]+/outpost", "Outpost"),
            ("^blueprints/poi/shrine/[^/]+/recipe", "Recipe lair"),
            ("^blueprints/poi/shrine/", "Shrine"),
            ("^blueprints/poi/tutorial", "Tutorial"),
            ("^blueprints/poi/geode/(cave_[a-z]+|delve)$", "Geode cave"),
        ]
        .into_iter()
        .map(|(r, t)| (re(r), t))
        .collect()
    });
    static SEASONAL: LazyLock<Regex> = LazyLock::new(|| {
        re(
            "snowfest|shadowseve|shadows_?eve|bunfest|sunfest|xmas|christmas|holiday|valentine|halloween|egghunt|_(spring|summer|autumn|winter)|/20\\d\\d_",
        )
    });
    let p = format!("{ROOT}{}", path.to_lowercase());
    let mut out = Vec::new();
    if let Some((_, t)) = KIND_RULES.iter().find(|(r, _)| r.is_match(&p)) {
        out.push(*t);
    }
    if SEASONAL.is_match(&p) {
        out.push("Seasonal");
    }
    if p.contains("/archive/") {
        out.push("Archived");
    }
    out
}

/// The first of `tags` that is a kind, or "Other".
pub fn kind_tag(tags: &[&'static str]) -> &'static str {
    tags.iter().find(|t| KINDS.contains(t)).copied().unwrap_or("Other")
}

pub fn label(stem: &str) -> String {
    static BRACKETS: LazyLock<Regex> = LazyLock::new(|| re(r"\[[^\]]*\]"));
    static SPACES: LazyLock<Regex> = LazyLock::new(|| re(r"[_\s]+"));
    let s = BRACKETS.replace_all(stem, "");
    let s = SPACES.replace_all(&s, " ");
    s.trim()
        .split(' ')
        .map(|w| {
            let mut c = w.chars();
            c.next().map_or_else(String::new, |f| f.to_uppercase().chain(c).collect())
        })
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn lines(text: &[u8]) -> Vec<String> {
    String::from_utf8_lossy(text).replace("\r\n", "\n").replace('\r', "\n").split('\n').map(str::to_owned).collect()
}

/// A manifest's `[Dungeon]` facts (first value of each key) and its pieces as
/// (section, blueprint name).
pub fn parse_manifest(text: &[u8]) -> (HashMap<String, String>, Vec<(String, String)>) {
    static SECTION: LazyLock<Regex> = LazyLock::new(|| re(r"^\[(.+)\]$"));
    static PAIR: LazyLock<Regex> = LazyLock::new(|| re(r"^(#?)\s*([A-Za-z][A-Za-z ]*?)\s*=\s*(.*)$"));
    static EXT: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)\.blueprint$"));
    let mut meta = HashMap::new();
    let mut pieces = Vec::new();
    let mut section: Option<String> = None;
    for line in lines(text) {
        let line = line.trim();
        if let Some(m) = SECTION.captures(line) {
            section = Some(m[1].trim().to_owned());
            continue;
        }
        let Some(m) = PAIR.captures(line) else { continue };
        let key = m[2].to_lowercase();
        let value = m[3].trim().to_owned();
        match &section {
            Some(s) if !s.eq_ignore_ascii_case("dungeon") => {
                if m[1].is_empty() && key == "blueprint" && !value.is_empty() {
                    pieces.push((s.clone(), EXT.replace(&value, "").into_owned()));
                }
            }
            _ => {
                if !value.is_empty() {
                    meta.entry(key).or_insert(value);
                }
            }
        }
    }
    (meta, pieces)
}

/// Every `.dungeon` of a pack, and every folder without one, each with the
/// blueprints it shows; loose blueprints at the root are one entry each.
/// Sorted by name, then path.
pub fn entries(files: &Files) -> Vec<Entry> {
    let mut by_folder: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for path in files.keys() {
        if path.contains('/') || path.ends_with(".blueprint") || path.ends_with(".dungeon") {
            by_folder.entry(parent(path)).or_default().push(path);
        }
    }
    let mut out = Vec::new();
    for (folder, paths) in &by_folder {
        let dungeons: Vec<&str> = paths.iter().copied().filter(|p| p.ends_with(".dungeon")).collect();
        let blueprints: Vec<&str> = paths.iter().copied().filter(|p| p.ends_with(".blueprint")).collect();
        for dungeon in &dungeons {
            let (meta, refs) = parse_manifest(&files[*dungeon]);
            let mut pieces: Vec<(String, String)> = Vec::new();
            let put = |pieces: &mut Vec<(String, String)>, path: &str, section: &str| match pieces
                .iter_mut()
                .find(|(p, _)| p == path)
            {
                Some(hit) => hit.1 = section.to_owned(),
                None => pieces.push((path.to_owned(), section.to_owned())),
            };
            let mut missing: Vec<(String, String)> = Vec::new();
            for (section, name) in &refs {
                let want = format!("{}{}.blueprint", prefix(folder), name.to_lowercase());
                if files.contains_key(&want) {
                    put(&mut pieces, &want, section);
                } else if let Some(m) = missing.iter_mut().find(|(n, _)| n == name) {
                    m.1 = section.clone();
                } else {
                    missing.push((name.clone(), section.clone()));
                }
            }
            if !missing.is_empty() {
                let mut by_key: HashMap<String, Vec<&str>> = HashMap::new();
                for b in &blueprints {
                    by_key.entry(name_key(stem(b, ".blueprint"))).or_default().push(b);
                }
                let mut claims: Vec<(String, Vec<String>)> = Vec::new();
                for (name, _) in &missing {
                    let k = name_key(name);
                    match claims.iter_mut().find(|(c, _)| *c == k) {
                        Some(c) => c.1.push(name.clone()),
                        None => claims.push((k, vec![name.clone()])),
                    }
                }
                for (key, names) in claims {
                    let Some(hits) = by_key.get(&key) else { continue };
                    if names.len() == 1 && hits.len() == 1 && !pieces.iter().any(|(p, _)| p == hits[0]) {
                        let at = missing.iter().position(|(n, _)| *n == names[0]).expect("claimed name is missing");
                        let (_, section) = missing.remove(at);
                        put(&mut pieces, hits[0], &section);
                    }
                }
            }
            let mut credit: Vec<String> = Vec::new();
            for k in ["creator", "created by", "author", "designer"] {
                if let Some(v) = meta.get(k)
                    && !credit.contains(v)
                {
                    credit.push(v.clone());
                }
            }
            let name = ["dungeon name", "title", "name"]
                .iter()
                .find_map(|k| meta.get(*k).cloned())
                .unwrap_or_else(|| label(stem(dungeon, ".dungeon")));
            let ty = meta.get("type").map(|t| capitalise(&t.to_lowercase())).unwrap_or_default();
            out.push(Entry {
                path: (*dungeon).to_owned(),
                kind: Kind::Dungeon,
                name,
                ty,
                credit,
                group: group(dungeon),
                pieces,
                missing: missing.into_iter().map(|(n, _)| n).collect(),
            });
        }
        if dungeons.is_empty() && !blueprints.is_empty() {
            if folder.is_empty() {
                for b in &blueprints {
                    out.push(Entry {
                        path: (*b).to_owned(),
                        kind: Kind::Blueprint,
                        name: label(stem(b, ".blueprint")),
                        ty: String::new(),
                        credit: Vec::new(),
                        group: group(b),
                        pieces: vec![((*b).to_owned(), String::new())],
                        missing: Vec::new(),
                    });
                }
            } else {
                out.push(Entry {
                    path: (*folder).to_owned(),
                    kind: Kind::Folder,
                    name: label(stem(folder, "")),
                    ty: String::new(),
                    credit: Vec::new(),
                    group: group(&format!("{folder}/x")),
                    pieces: blueprints.iter().map(|b| ((*b).to_owned(), String::new())).collect(),
                    missing: Vec::new(),
                });
            }
        }
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()).then_with(|| a.path.cmp(&b.path)));
    out
}

fn prefix(folder: &str) -> String {
    if folder.is_empty() { String::new() } else { format!("{folder}/") }
}

fn capitalise(s: &str) -> String {
    let mut c = s.chars();
    c.next().map_or_else(String::new, |f| f.to_uppercase().chain(c).collect())
}

/// PHP's `(float)`: the number a string starts with, else 0.
pub fn leading_float(s: &str) -> f64 {
    static NUM: LazyLock<Regex> = LazyLock::new(|| re(r"^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?"));
    NUM.find(s).and_then(|m| m.as_str().trim().parse().ok()).unwrap_or(0.0)
}

/// PHP's `(int)`.
pub fn leading_int(s: &str) -> i64 {
    static NUM: LazyLock<Regex> = LazyLock::new(|| re(r"^\s*[+-]?\d+"));
    NUM.find(s).and_then(|m| m.as_str().trim().parse().ok()).unwrap_or(0)
}
