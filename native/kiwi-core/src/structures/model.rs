//! The viewer payload of a structure: every shown voxel of its pieces, placed,
//! in the game's materials, with liquids run down to the floor.

use rustc_hash::FxHashMap;
use serde_json::Value;

use super::assemble::{C3, Mark, decode, hidden, turn};
use crate::blueprint::Voxel;
use crate::kinds::{LIQUID, UNDRAWN, look};

/// Whole dungeon maps run to ~1.15M voxels.
pub const VOXEL_CAP: usize = 1_500_000;

#[derive(Debug, PartialEq, Eq)]
pub enum ModelError {
    TooLarge(usize),
    Empty,
}

#[derive(Debug, Default)]
pub struct Model {
    pub count: usize,
    pub size: [i32; 3],
    pub x: Vec<i32>,
    pub y: Vec<i32>,
    pub z: Vec<i32>,
    pub rgb: Vec<u32>,
    pub kind: Vec<u8>,
    pub level: Vec<u16>,
    pub spec: Vec<u8>,
}

type Look = (u32, u8, u16, u8);

fn look_of(v: &Voxel) -> Look {
    let (r, g, b, kind, level, spec) = look(v.r, v.g, v.b, v.w, v.ty);
    ((u32::from(r) << 16) | (u32::from(g) << 8) | u32::from(b), kind, level, spec)
}

/// One part: its voxels, its plug, where the plug goes and how it is turned.
pub struct Part<'a> {
    pub voxels: &'a [Voxel],
    pub plug: Mark,
    pub origin: C3,
    pub turns: u8,
}

/// The parts put together; a later voxel at a taken place wins.
pub fn build(parts: &[Part<'_>], cap: usize) -> Result<Model, ModelError> {
    put_together(parts, cap, true)
}

/// The same for recorded parts, whose liquids have already run.
pub fn build_still(parts: &[Part<'_>], cap: usize) -> Result<Model, ModelError> {
    put_together(parts, cap, false)
}

fn put_together(parts: &[Part<'_>], cap: usize, run: bool) -> Result<Model, ModelError> {
    let mut at: FxHashMap<C3, usize> = FxHashMap::default();
    let mut pos: Vec<C3> = Vec::new();
    let mut looks: Vec<Look> = Vec::new();
    for part in parts {
        let (p, o) = (part.plug, part.origin);
        for v in part.voxels.iter().filter(|v| !hidden(v)) {
            let lk = look_of(v);
            if lk.1 == UNDRAWN {
                continue;
            }
            let (wx, wz) = turn(v.x as i32 - p.x, v.z as i32 - p.z, part.turns);
            let w = (wx + o.0, v.y as i32 - p.y + o.1, wz + o.2);
            match at.get(&w) {
                Some(&i) => looks[i] = lk,
                None => {
                    at.insert(w, pos.len());
                    pos.push(w);
                    looks.push(lk);
                }
            }
        }
        if pos.len() > cap {
            return Err(ModelError::TooLarge(pos.len()));
        }
    }
    if let Some(floor) = pos.iter().map(|p| p.1).min().filter(|_| run) {
        let sources: Vec<usize> = (0..pos.len()).filter(|&i| looks[i].1 == LIQUID).collect();
        'flow: for i in sources {
            let (x, top, z) = pos[i];
            for y in (floor..top).rev() {
                if at.contains_key(&(x, y, z)) {
                    break;
                }
                if pos.len() >= cap + 1 {
                    break 'flow;
                }
                at.insert((x, y, z), pos.len());
                pos.push((x, y, z));
                looks.push(looks[i]);
            }
        }
    }
    drop(at);
    if pos.len() > cap {
        return Err(ModelError::TooLarge(pos.len()));
    }
    if pos.is_empty() {
        return Err(ModelError::Empty);
    }
    let mut lo = [i32::MAX; 3];
    let mut hi = [i32::MIN; 3];
    for p in &pos {
        for (k, c) in [p.0, p.1, p.2].into_iter().enumerate() {
            lo[k] = lo[k].min(c);
            hi[k] = hi[k].max(c);
        }
    }
    let n = pos.len();
    let mut m = Model {
        count: n,
        size: [hi[0] - lo[0] + 1, hi[1] - lo[1] + 1, hi[2] - lo[2] + 1],
        x: Vec::with_capacity(n),
        y: Vec::with_capacity(n),
        z: Vec::with_capacity(n),
        rgb: Vec::with_capacity(n),
        kind: Vec::with_capacity(n),
        level: Vec::with_capacity(n),
        spec: Vec::with_capacity(n),
    };
    for (p, l) in pos.iter().zip(&looks) {
        m.x.push(p.0 - lo[0]);
        m.y.push(p.1 - lo[1]);
        m.z.push(p.2 - lo[2]);
        m.rgb.push(l.0);
        m.kind.push(l.1);
        m.level.push(l.2);
        m.spec.push(l.3);
    }
    Ok(m)
}

const STILL: Mark = Mark { x: 0, y: 0, z: 0, turns: 0, colour: 0 };

/// One blueprint on its own.
pub fn blueprint(raw: &[u8], cap: usize) -> Result<Model, ModelError> {
    let voxels = decode(raw).ok_or(ModelError::Empty)?;
    build(&[Part { voxels: &voxels, plug: STILL, origin: (0, 0, 0), turns: 0 }], cap)
}

/// The voxels of a `trv-cornerstone/1` file: one JSON object per line, cells
/// with a block `kind` and its colour word as `data`.
pub fn cornerstone_voxels(text: &[u8]) -> Vec<Voxel> {
    let mut out = Vec::new();
    for line in String::from_utf8_lossy(text).lines() {
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        if v.get("type").and_then(Value::as_str) != Some("cell") {
            continue;
        }
        let Some(c) = v.get("cell").and_then(Value::as_array) else { continue };
        let at = |i: usize| c.get(i).and_then(Value::as_i64);
        let (Some(x), Some(y), Some(z)) = (at(0), at(1), at(2)) else { continue };
        let (Some(ty), Some(data)) = (v.get("kind").and_then(Value::as_u64), v.get("data").and_then(Value::as_u64))
        else {
            continue;
        };
        let Ok(ty) = u16::try_from(ty) else { continue };
        out.push(Voxel {
            x,
            y,
            z,
            r: (data >> 16) as u8,
            g: (data >> 8) as u8,
            b: data as u8,
            w: (data >> 24) as u8,
            ty,
        });
    }
    out
}

pub fn cornerstone(text: &[u8], cap: usize) -> Result<Model, ModelError> {
    let voxels = cornerstone_voxels(text);
    build(&[Part { voxels: &voxels, plug: STILL, origin: (0, 0, 0), turns: 0 }], cap)
}

#[derive(Debug, PartialEq, Eq)]
pub enum DungeonError {
    NoRoot,
    TooLarge(usize),
    Empty,
}

pub struct Dungeon {
    pub model: Model,
    pub pieces: Vec<String>,
    pub seed: u32,
}

/// A whole dungeon: the layout's copy for seed 0, else the copy that seed builds.
pub fn dungeon(files: &super::Files, entry: &super::Entry, seed: u32, cap: usize) -> Result<Dungeon, DungeonError> {
    let catalogue = super::assemble::catalogue(files, entry);
    let (asm, used) = super::assemble::build(files, entry, &catalogue, seed).map_err(|_| DungeonError::NoRoot)?;
    let placed = asm.placements();
    let total: usize = placed.iter().map(|(p, ..)| p.count()).sum();
    if total > cap {
        return Err(DungeonError::TooLarge(total));
    }
    let mut decoded: FxHashMap<&str, Vec<Voxel>> = FxHashMap::default();
    for (p, ..) in &placed {
        if !decoded.contains_key(p.path.as_str())
            && let Some(v) = files.get(&p.path).and_then(|raw| decode(raw))
        {
            decoded.insert(&p.path, v);
        }
    }
    let parts: Vec<Part<'_>> = placed
        .iter()
        .filter_map(|(p, origin, turns)| {
            Some(Part { voxels: decoded.get(p.path.as_str())?, plug: p.plug, origin: *origin, turns: *turns })
        })
        .collect();
    let model = build(&parts, cap).map_err(|e| match e {
        ModelError::TooLarge(n) => DungeonError::TooLarge(n),
        ModelError::Empty => DungeonError::Empty,
    })?;
    Ok(Dungeon { model, pieces: placed.iter().map(|(p, ..)| p.name.clone()).collect(), seed: used })
}

/// Whether an entry builds into more than one piece.
pub fn is_whole(files: &super::Files, entry: &super::Entry) -> bool {
    if entry.kind == super::Kind::Blueprint {
        return false;
    }
    let catalogue = super::assemble::catalogue(files, entry);
    super::assemble::build(files, entry, &catalogue, 0).is_ok_and(|(asm, _)| asm.placed.len() > 1)
}
