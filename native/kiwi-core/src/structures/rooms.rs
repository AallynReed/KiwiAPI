//! The rooms of delves and Geode caves: a closed room without its roof, and a
//! recorded delve or cave put together from its rooms.

use std::collections::VecDeque;
use std::io::Read;

use serde_json::Value;

use super::assemble::{Mark, decode, hidden};
use super::model::{Model, ModelError, Part, build_still};
use super::{Entry, Files, Kind};
use crate::blueprint::Voxel;
use crate::kinds::{GLOW, LIQUID, SOLID, UNDRAWN, look};

pub const GROUP: &str = "Delves and caves";
pub const DELVE: &str = "Delve";
pub const CAVE: &str = "Geode cave";

const CELL: i32 = 64;
const STILL: Mark = Mark { x: 0, y: 0, z: 0, turns: 0, colour: 0 };

pub struct Room {
    pub cell: [i32; 3],
    pub piece: String,
    pub orient: u8,
}

pub struct Layout {
    /// Every room was recorded.
    pub whole: bool,
    pub rooms: Vec<Room>,
}

/// A biome's rooms, or a set's bare ones, with its recorded worlds.
pub struct RoomEntry {
    pub entry: Entry,
    pub cave: bool,
    pub layouts: Vec<Layout>,
}

fn json(files: &Files, path: &str) -> Option<Value> {
    serde_json::from_slice(files.get(path)?).ok()
}

fn layout(v: &Value) -> Option<(String, Layout)> {
    let mut rooms = Vec::new();
    for r in v.get("rooms")?.as_array()? {
        let c = r.get("cell")?.as_array()?;
        let at = |i: usize| i32::try_from(c.get(i)?.as_i64()?).ok();
        let orient = u8::try_from(r.get("orient")?.as_u64()?).ok().filter(|o| *o < 8)?;
        rooms.push(Room { cell: [at(0)?, at(1)?, at(2)?], piece: r.get("piece")?.as_str()?.to_lowercase(), orient });
    }
    let whole = v.get("whole").and_then(Value::as_bool).unwrap_or(false);
    Some((v.get("biome")?.as_str()?.to_owned(), Layout { whole, rooms }))
}

/// Every biome with its dressed rooms and recorded worlds, then every set's bare rooms.
pub fn entries(files: &Files) -> Vec<RoomEntry> {
    let (Some(index), Some(biomes)) = (json(files, "pieces.json"), json(files, "biomes.json")) else {
        return Vec::new();
    };
    let Some(pieces) = index.get("pieces").and_then(Value::as_object) else { return Vec::new() };
    let mut worlds: Vec<(String, Layout)> = Vec::new();
    if let Some(gz) = files.get("layouts.jsonl.gz") {
        let mut text = String::new();
        if flate2::read::GzDecoder::new(gz.as_slice()).read_to_string(&mut text).is_ok() {
            worlds.extend(text.lines().filter_map(|l| layout(&serde_json::from_str(l).ok()?)));
        }
    }
    let text = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_owned();
    let make = |path: String, name: String, cave: bool, pieces: Vec<(String, String)>, layouts| RoomEntry {
        entry: Entry {
            path,
            kind: Kind::Folder,
            name,
            ty: String::new(),
            credit: Vec::new(),
            group: GROUP,
            pieces,
            missing: Vec::new(),
        },
        cave,
        layouts,
    };
    let role = |v: &Value| match text(v, "role").as_str() {
        "start" => "Start",
        "lair" => "Lair",
        "deadend" => "Dead end",
        _ => "Path",
    };
    let mut out = Vec::new();
    for (key, b) in biomes.as_object().into_iter().flatten() {
        let rooms: Vec<(String, String)> = pieces
            .values()
            .filter_map(|v| {
                let path = v.get("dressed")?.get(key)?.as_str()?.to_lowercase();
                files.contains_key(&path).then(|| (path, role(v).to_owned()))
            })
            .collect();
        let mut layouts: Vec<Layout> = Vec::new();
        for (_, l) in worlds.extract_if(.., |(biome, _)| biome == key) {
            layouts.push(l);
        }
        if layouts.iter().any(|l| l.whole) {
            layouts.retain(|l| l.whole);
        }
        layouts.sort_by_key(|l| std::cmp::Reverse(l.rooms.len()));
        let cave = key.starts_with("cave_");
        out.push(make(format!("dressed/{key}"), text(b, "name"), cave, rooms, layouts));
    }
    for (key, name) in index.get("sets").and_then(Value::as_object).into_iter().flatten() {
        let rooms: Vec<(String, String)> = pieces
            .iter()
            .filter(|(p, v)| v.get("set").and_then(Value::as_str) == Some(key) && files.contains_key(&p.to_lowercase()))
            .map(|(p, v)| (p.to_lowercase(), role(v).to_owned()))
            .collect();
        let name = format!("{} (bare rooms)", name.as_str().unwrap_or(key));
        out.push(make(format!("pieces/{key}"), name, key.starts_with("cave_"), rooms, Vec::new()));
    }
    out.retain(|e| !e.entry.pieces.is_empty());
    out
}

/// A room's shown voxels without the roof over it, nor blocks with every side covered.
fn opened(raw: &[u8]) -> Option<Vec<Voxel>> {
    open_voxels(decode(raw)?)
}

fn open_voxels(voxels: Vec<Voxel>) -> Option<Vec<Voxel>> {
    let kind = |v: &Voxel| if hidden(v) { UNDRAWN } else { look(v.r, v.g, v.b, v.w, v.ty).3 };
    let shown: Vec<(Voxel, u8)> = voxels
        .into_iter()
        .map(|v| {
            let k = kind(&v);
            (v, k)
        })
        .filter(|(_, k)| *k != UNDRAWN)
        .collect();
    let axis = |f: fn(&Voxel) -> i64| {
        let (lo, hi) = shown.iter().fold((i64::MAX, i64::MIN), |(lo, hi), (v, _)| (lo.min(f(v)), hi.max(f(v))));
        (lo, usize::try_from(hi - lo + 1).unwrap_or(0))
    };
    if shown.is_empty() {
        return None;
    }
    let ((x0, nx), (y0, ny), (z0, nz)) = (axis(|v| v.x), axis(|v| v.y), axis(|v| v.z));
    if nx.max(ny).max(nz) > 128 {
        return None;
    }
    let at = |x: usize, y: usize, z: usize| (y * nz + z) * nx + x;
    let place = |v: &Voxel| ((v.x - x0) as usize, (v.y - y0) as usize, (v.z - z0) as usize);
    let mut rock = vec![false; nx * ny * nz];
    for (v, k) in &shown {
        let (x, y, z) = place(v);
        rock[at(x, y, z)] = matches!(*k, SOLID | GLOW);
    }
    // The height each column is cut at: under its roof, or for a wall that of the nearest roof.
    let mut cut: Vec<Option<usize>> = vec![None; nx * nz];
    let mut next = VecDeque::new();
    for z in 0..nz {
        for x in 0..nx {
            let Some(top) = (0..ny).rev().find(|&y| rock[at(x, y, z)]) else { continue };
            if let Some(under) = (0..top).rev().find(|&y| !rock[at(x, y, z)]) {
                if (0..under).any(|y| rock[at(x, y, z)]) {
                    cut[z * nx + x] = Some(under + 1);
                    next.push_back((x, z));
                }
            }
        }
    }
    while let Some((x, z)) = next.pop_front() {
        let height = cut[z * nx + x];
        for (dx, dz) in [(1, 0), (-1, 0), (0, 1), (0, -1)] {
            let (Some(x), Some(z)) = (x.checked_add_signed(dx), z.checked_add_signed(dz)) else { continue };
            if x < nx && z < nz && cut[z * nx + x].is_none() {
                cut[z * nx + x] = height;
                next.push_back((x, z));
            }
        }
    }
    let kept = |x: usize, y: usize, z: usize| cut[z * nx + x].is_none_or(|h| y < h);
    let covered = |x: usize, y: usize, z: usize| rock[at(x, y, z)] && kept(x, y, z);
    Some(
        shown
            .iter()
            .filter(|(v, k)| {
                let (x, y, z) = place(v);
                if *k != LIQUID && !kept(x, y, z) {
                    return false;
                }
                let inside = x > 0 && y > 0 && z > 0 && x + 1 < nx && y + 1 < ny && z + 1 < nz;
                !(inside
                    && covered(x - 1, y, z)
                    && covered(x + 1, y, z)
                    && covered(x, y - 1, z)
                    && covered(x, y + 1, z)
                    && covered(x, y, z - 1)
                    && covered(x, y, z + 1))
            })
            .map(|(v, _)| *v)
            .collect(),
    )
}

/// One room on its own, its roof off.
pub fn room(raw: &[u8], cap: usize) -> Result<Model, ModelError> {
    let voxels = opened(raw).ok_or(ModelError::Empty)?;
    build_still(&[Part { voxels: &voxels, plug: STILL, origin: (0, 0, 0), turns: 0 }], cap)
}

/// Where a piece's block stands in its cell once `orient` is applied.
pub fn oriented(mut x: i32, mut z: i32, orient: u8) -> (i32, i32) {
    if orient >= 4 {
        x = CELL - 1 - x;
    }
    for _ in 0..orient % 4 {
        (x, z) = (CELL - 1 - z, x);
    }
    (x, z)
}

/// The recorded world `seed` picks, in the biome's own dressing, and its rooms' names. One past
/// `cap` is shown from its start outwards, as far as whole rooms fit.
pub fn world(files: &Files, e: &RoomEntry, seed: u32, cap: usize) -> Result<(Model, Vec<String>), ModelError> {
    let layout = e.layouts.get(seed as usize % e.layouts.len().max(1)).ok_or(ModelError::Empty)?;
    let mut opened_rooms: std::collections::HashMap<&str, Vec<Voxel>> = std::collections::HashMap::new();
    let mut voxels = Vec::new();
    let mut names = Vec::new();
    let from = layout.rooms.iter().find(|r| r.piece.contains("entrance")).or(layout.rooms.first());
    let from = from.map_or([0; 3], |r| r.cell);
    let mut rooms: Vec<&Room> = layout.rooms.iter().collect();
    rooms.sort_by_key(|r| (0..3).map(|i| (r.cell[i] - from[i]).abs()).sum::<i32>());
    for r in rooms {
        let name = super::stem(&r.piece, ".blueprint");
        let dressed = format!("{}/{name}.blueprint", e.entry.path);
        let raw = files.get(&dressed).or_else(|| files.get(&r.piece)).ok_or(ModelError::Empty)?;
        if !opened_rooms.contains_key(r.piece.as_str()) {
            opened_rooms.insert(&r.piece, opened(raw).ok_or(ModelError::Empty)?);
        }
        let shown = &opened_rooms[r.piece.as_str()];
        if voxels.len() + shown.len() > cap {
            break;
        }
        for v in shown {
            let (x, z) = oriented(v.x as i32 + CELL / 2, v.z as i32 + CELL / 2, r.orient);
            voxels.push(Voxel {
                x: i64::from(x + r.cell[0] * CELL),
                y: v.y + i64::from(r.cell[1] * CELL),
                z: i64::from(z + r.cell[2] * CELL),
                ..*v
            });
        }
        names.push(name.to_owned());
    }
    let model = build_still(&[Part { voxels: &voxels, plug: STILL, origin: (0, 0, 0), turns: 0 }], cap)?;
    Ok((model, names))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stone(x: i64, y: i64, z: i64) -> Voxel {
        Voxel { x, y, z, r: 200, g: 100, b: 50, w: 0, ty: 21 }
    }

    #[test]
    fn rooms_turn_as_recorded() {
        assert_eq!(oriented(0, 10, 0), (0, 10));
        assert_eq!(oriented(0, 10, 1), (53, 0));
        assert_eq!(oriented(0, 10, 4), (63, 10));
        assert_eq!(oriented(0, 10, 5), (53, 63));
    }

    #[test]
    fn roof_is_left_off() {
        let mut v = Vec::new();
        for x in 0..7 {
            for y in 0..7 {
                for z in 0..7 {
                    let air = (2..5).contains(&x) && (2..5).contains(&y) && (2..5).contains(&z);
                    if !air {
                        v.push(stone(x, y, z));
                    }
                }
            }
        }
        let shown = open_voxels(v).unwrap();
        assert!(shown.iter().all(|v| v.y < 5), "nothing above the roof's underside");
        assert!(shown.iter().any(|v| (v.x, v.y, v.z) == (3, 1, 3)), "the floor shows");
        assert!(shown.iter().any(|v| (v.x, v.y, v.z) == (0, 4, 0)), "the walls stand");
    }
}
