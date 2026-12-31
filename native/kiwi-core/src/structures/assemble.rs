//! Whole dungeons from archive pieces: plugs (voxel type 57) go into sockets
//! (type 58) of the same colour (the blue byte), turned by quarter turns (bits
//! 3-4 of the finish byte). Editor-only voxels are left out ([`hidden`]). With
//! seed 0 a folder's `layout.txt`, written by Metaforge, picks the pieces;
//! otherwise the manifest's weights and quantities do, the way the game builds
//! a new copy. Coarse cells are 2x2x2 voxels.

use std::collections::HashMap;
use std::sync::LazyLock;

use regex::Regex;
use rustc_hash::{FxHashMap, FxHashSet};

use super::{Entry, Files, Kind, leading_float, leading_int, lines, name_key, stem};
use crate::blueprint::Voxel;
use crate::bpedit::codec;

pub const MAX_PIECES: usize = 300;
pub const MAX_SEED: u32 = 100;
const SEARCH: i64 = 20_000;

pub type C3 = (i32, i32, i32);

/// Types always shown; any other type with no colour of its own (every
/// channel <= 24) is an editor marker: spawns, triggers, collision.
const SHOWN: [u16; 21] = [1, 2, 3, 6, 19, 20, 30, 67, 70, 79, 80, 100, 102, 104, 174, 18, 21, 24, 54, 55, 56];

pub fn hidden(v: &Voxel) -> bool {
    !SHOWN.contains(&v.ty) && v.r <= 24 && v.g <= 24 && v.b <= 24
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Mark {
    pub x: i32,
    pub y: i32,
    pub z: i32,
    pub turns: u8,
    pub colour: u8,
}

fn mark(v: &Voxel) -> Mark {
    Mark { x: v.x as i32, y: v.y as i32, z: v.z as i32, turns: (v.w >> 3) & 3, colour: v.b }
}

pub fn decode(raw: &[u8]) -> Option<Vec<Voxel>> {
    if codec::is_empty(raw) {
        return None;
    }
    codec::decode(raw).ok().map(|d| d.voxels)
}

/// A piece's plug and sockets, or `None` without a plug.
pub fn marks(voxels: &[Voxel]) -> Option<(Mark, Vec<Mark>)> {
    let mut plug = None;
    let mut sockets = Vec::new();
    for v in voxels {
        match v.ty {
            57 => plug = Some(mark(v)),
            58 => sockets.push(mark(v)),
            _ => {}
        }
    }
    plug.map(|p| (p, sockets))
}

pub fn turn(mut x: i32, mut z: i32, turns: u8) -> (i32, i32) {
    for _ in 0..turns {
        (x, z) = (z, -x);
    }
    (x, z)
}

pub struct Piece {
    pub name: String,
    pub path: String,
    pub plug: Mark,
    pub sockets: Vec<Mark>,
    /// Coarse cells it fills, relative to its plug.
    cells: Vec<C3>,
    /// Shown voxels, relative to its plug.
    fine: Vec<C3>,
}

impl Piece {
    pub fn load(path: &str, raw: &[u8]) -> Option<Piece> {
        let voxels = decode(raw)?;
        let (plug, sockets) = marks(&voxels)?;
        let mut coarse = FxHashSet::default();
        let mut cells = Vec::new();
        let mut fine = Vec::new();
        for v in voxels.iter().filter(|v| !hidden(v)) {
            let r = (v.x as i32 - plug.x, v.y as i32 - plug.y, v.z as i32 - plug.z);
            let c = (r.0 >> 1, r.1 >> 1, r.2 >> 1);
            if coarse.insert(c) {
                cells.push(c);
            }
            fine.push(r);
        }
        Some(Piece { name: stem(path, ".blueprint").to_lowercase(), path: path.to_owned(), plug, sockets, cells, fine })
    }

    pub fn count(&self) -> usize {
        self.fine.len()
    }
}

/// A piece an entry can use: name, path, weight, quantity.
#[derive(Clone, Debug)]
pub struct Choice {
    pub name: String,
    pub path: String,
    pub weight: f64,
    pub quantity: i64,
}

/// The pieces an entry can use, from its manifest or, for a folder, every
/// blueprint once.
pub fn catalogue(files: &Files, entry: &Entry) -> Vec<Choice> {
    struct Section {
        weight: f64,
        quantity: i64,
        blueprint: Option<String>,
    }
    static EXT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\.blueprint$").expect("valid regex"));
    let mut sections: Vec<Section> = Vec::new();
    if entry.kind == Kind::Dungeon
        && let Some(text) = files.get(&entry.path)
    {
        for line in lines(text) {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
                continue;
            }
            if line.starts_with('[') {
                sections.push(Section { weight: 1.0, quantity: 1, blueprint: None });
            } else if let (Some(last), Some((k, v))) = (sections.last_mut(), line.split_once('=')) {
                let (k, v) = (k.trim().to_lowercase(), v.trim());
                if k == "blueprint" {
                    last.blueprint = Some(EXT.replace(v, "").to_lowercase());
                } else if k.starts_with("we") {
                    last.weight = leading_float(v).max(0.0);
                } else if k.starts_with("qu") {
                    last.quantity = leading_int(v).max(0);
                }
            }
        }
    }
    let mut by_name: HashMap<&str, &Section> = HashMap::new();
    let mut by_key: HashMap<String, Vec<&Section>> = HashMap::new();
    for s in &sections {
        if let Some(b) = &s.blueprint {
            by_name.insert(b, s);
            by_key.entry(name_key(b)).or_default().push(s);
        }
    }
    let mut out: Vec<Choice> = Vec::new();
    for (path, _) in &entry.pieces {
        let name = stem(path, ".blueprint").to_lowercase();
        let hit = by_name.get(name.as_str()).copied().or_else(|| match by_key.get(&name_key(&name)) {
            Some(v) if v.len() == 1 => Some(v[0]),
            _ => None,
        });
        let (weight, quantity) = hit.map_or((1.0, 1), |s| (s.weight, s.quantity));
        let item = Choice { name: name.clone(), path: path.clone(), weight, quantity };
        match out.iter_mut().find(|o| o.name == name) {
            Some(o) => *o = item,
            None => out.push(item),
        }
    }
    out
}

fn layout_text<'a>(files: &'a Files, entry: &Entry) -> Option<&'a [u8]> {
    let folder = entry.folder();
    let path = if folder.is_empty() { "layout.txt".to_owned() } else { format!("{folder}/layout.txt") };
    files.get(&path).map(Vec::as_slice)
}

/// `layout.txt`'s tree as nodes (name, children), or `None`.
pub fn layout(files: &Files, entry: &Entry) -> Option<Vec<(String, Vec<usize>)>> {
    static NODE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(\t*)\[\d+\]\s+(\S+)").expect("valid regex"));
    let text = layout_text(files, entry)?;
    let mut nodes: Vec<(String, Vec<usize>)> = Vec::new();
    let mut stack: HashMap<usize, usize> = HashMap::new();
    let mut inside = false;
    for line in lines(text) {
        if line.contains("== LAYOUT") {
            inside = true;
            continue;
        }
        if inside && line.contains("====") {
            break;
        }
        if !inside {
            continue;
        }
        let Some(m) = NODE.captures(&line) else { continue };
        let depth = m[1].len();
        if depth > 0 && !stack.contains_key(&(depth - 1)) {
            return None;
        }
        let id = nodes.len();
        nodes.push((m[2].to_lowercase(), Vec::new()));
        if depth > 0 {
            let p = stack[&(depth - 1)];
            nodes[p].1.push(id);
        }
        stack.insert(depth, id);
    }
    (!nodes.is_empty()).then_some(nodes)
}

/// Half the width the game allows around the red plug, in coarse cells (0 for
/// no limit): from `layout.txt`, else the type.
pub fn bounds(files: &Files, entry: &Entry) -> i32 {
    static TYPE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"Dungeon\.Type\s*=\s*\w+,\s*(\d+)x\d+x(\d+)").expect("valid regex"));
    if let Some(text) = layout_text(files, entry)
        && let Some(m) = TYPE.captures(&String::from_utf8_lossy(text))
    {
        let a: i64 = m[1].parse().unwrap_or(0);
        let b: i64 = m[2].parse().unwrap_or(0);
        return (a.max(b) as f64 / 4.0).ceil() as i32;
    }
    let mut ty = entry.ty.to_lowercase();
    if ty.is_empty() {
        ty = match entry.group {
            "Lairs" => "lair".into(),
            "Dungeons" | "Large dungeons" => "dungeon".into(),
            _ => String::new(),
        };
    }
    match ty.as_str() {
        "lair" => 11,
        "dungeon" => 32,
        _ => 0,
    }
}

pub struct Placed {
    pub origin: C3,
    pub turns: u8,
    pub piece: usize,
    parent: Option<usize>,
    kids: HashMap<usize, usize>,
    socket: Option<usize>,
    before: Vec<(C3, Option<usize>)>,
}

/// A socket a piece can go into: socket index, origin, turns, cells, score.
struct Fit {
    socket: usize,
    origin: C3,
    turns: u8,
    cells: Vec<C3>,
    score: f64,
}

pub struct Assembly<'a> {
    files: &'a Files,
    catalogue: &'a [Choice],
    folder: String,
    half: i32,
    pub pieces: Vec<Piece>,
    by_name: HashMap<String, Option<usize>>,
    pub placed: Vec<Placed>,
    coarse: FxHashMap<C3, usize>,
    shapes: HashMap<(usize, u8), FxHashMap<C3, Vec<C3>>>,
    voxels: HashMap<usize, FxHashSet<C3>>,
    pub solved: bool,
    pub searched: i64,
}

impl<'a> Assembly<'a> {
    pub fn new(files: &'a Files, catalogue: &'a [Choice], folder: &str, half: i32) -> Self {
        Assembly {
            files,
            catalogue,
            folder: folder.to_owned(),
            half,
            pieces: Vec::new(),
            by_name: HashMap::new(),
            placed: Vec::new(),
            coarse: FxHashMap::default(),
            shapes: HashMap::new(),
            voxels: HashMap::new(),
            solved: false,
            searched: 0,
        }
    }

    /// A catalogue piece, or any blueprint in the folder; names with a creator
    /// suffix the archive dropped (jungle_woodbox_stedms for jungle_woodbox)
    /// are shortened until one matches.
    pub fn piece(&mut self, name: &str) -> Option<usize> {
        if let Some(hit) = self.by_name.get(name) {
            return *hit;
        }
        let mut path = None;
        let mut try_ = name.to_owned();
        while path.is_none() && !try_.is_empty() {
            path = self.catalogue.iter().find(|o| o.name == try_).map(|o| o.path.clone()).or_else(|| {
                let p = if self.folder.is_empty() {
                    format!("{try_}.blueprint")
                } else {
                    format!("{}/{try_}.blueprint", self.folder)
                };
                self.files.contains_key(&p).then_some(p)
            });
            try_ = match try_.rfind('_') {
                Some(i) => try_[..i].to_owned(),
                None => String::new(),
            };
        }
        let piece = path.and_then(|p| Piece::load(&p, self.files.get(&p)?));
        let id = piece.map(|p| {
            self.pieces.push(p);
            self.pieces.len() - 1
        });
        self.by_name.insert(name.to_owned(), id);
        id
    }

    fn socket_at(&self, id: usize, s: &Mark) -> (C3, u8) {
        let p = &self.placed[id];
        let plug = self.pieces[p.piece].plug;
        let (x, z) = turn(s.x - plug.x, s.z - plug.z, p.turns);
        ((p.origin.0 + x, p.origin.1 + s.y - plug.y, p.origin.2 + z), (s.turns + p.turns) % 4)
    }

    fn cells(&self, piece: usize, o: C3, turns: u8) -> Vec<C3> {
        let b = (o.0 >> 1, o.1 >> 1, o.2 >> 1);
        self.pieces[piece]
            .cells
            .iter()
            .map(|c| {
                let (x, z) = turn(c.0, c.2, turns);
                (x + b.0, c.1 + b.1, z + b.2)
            })
            .collect()
    }

    fn shape(&mut self, piece: usize, turns: u8) {
        if self.shapes.contains_key(&(piece, turns)) {
            return;
        }
        let mut out: FxHashMap<C3, Vec<C3>> = FxHashMap::default();
        for f in &self.pieces[piece].fine {
            let (cx, cz) = turn(f.0 >> 1, f.2 >> 1, turns);
            let (fx, fz) = turn(f.0, f.2, turns);
            out.entry((cx, f.1 >> 1, cz)).or_default().push((fx, f.1, fz));
        }
        self.shapes.insert((piece, turns), out);
    }

    fn voxels_of(&mut self, id: usize) {
        if self.voxels.contains_key(&id) {
            return;
        }
        let (o, turns, piece) = (self.placed[id].origin, self.placed[id].turns, self.placed[id].piece);
        self.shape(piece, turns);
        let set = self.shapes[&(piece, turns)].values().flatten().map(|v| (v.0 + o.0, v.1 + o.1, v.2 + o.2)).collect();
        self.voxels.insert(id, set);
    }

    /// Share of a piece's cells outside the bounds, and share taken by pieces
    /// other than its parent and the root (often a frame).
    fn clash(&mut self, cells: &[C3], parent: usize, piece: usize, o: C3, turns: u8) -> (f64, f64) {
        if cells.is_empty() {
            return (0.0, 0.0);
        }
        let half = self.half;
        let outside = |k: &C3| half > 0 && (k.0.abs() > half || k.2.abs() > half);
        let mut others: Vec<usize> = Vec::new();
        for k in cells.iter().filter(|k| !outside(k)) {
            if let Some(&id) = self.coarse.get(k)
                && id != parent
                && id != 0
                && !others.contains(&id)
            {
                others.push(id);
            }
        }
        if !others.is_empty() {
            self.shape(piece, turns);
            for id in &others {
                self.voxels_of(*id);
            }
        }
        let b = (o.0 >> 1, o.1 >> 1, o.2 >> 1);
        let (mut hit, mut out) = (0usize, 0usize);
        for k in cells {
            if outside(k) {
                out += 1;
                continue;
            }
            let Some(&id) = self.coarse.get(k) else { continue };
            if id == parent || id == 0 {
                continue;
            }
            let other = &self.voxels[&id];
            let rel = (k.0 - b.0, k.1 - b.1, k.2 - b.2);
            if let Some(list) = self.shapes[&(piece, turns)].get(&rel)
                && list.iter().any(|v| other.contains(&(v.0 + o.0, v.1 + o.1, v.2 + o.2)))
            {
                hit += 1;
            }
        }
        let n = cells.len() as f64;
        (hit as f64 / n, out as f64 / n)
    }

    #[allow(clippy::too_many_arguments)]
    fn place(
        &mut self,
        piece: usize,
        parent: Option<usize>,
        socket: Option<usize>,
        o: C3,
        turns: u8,
        cells: Vec<C3>,
    ) -> usize {
        let id = self.placed.len();
        if let (Some(p), Some(s)) = (parent, socket) {
            self.placed[p].kids.insert(s, id);
        }
        let before = cells.iter().map(|k| (*k, self.coarse.insert(*k, id))).collect();
        self.placed.push(Placed { origin: o, turns, piece, parent, kids: HashMap::new(), socket, before });
        id
    }

    fn place_root(&mut self, piece: usize) -> usize {
        let cells = self.cells(piece, (0, 0, 0), 0);
        self.place(piece, None, None, (0, 0, 0), 0, cells)
    }

    fn undo(&mut self) {
        let Some(last) = self.placed.pop() else { return };
        self.voxels.remove(&self.placed.len());
        if let (Some(p), Some(s)) = (last.parent, last.socket) {
            self.placed[p].kids.remove(&s);
        }
        for (k, before) in last.before {
            match before {
                Some(id) => self.coarse.insert(k, id),
                None => self.coarse.remove(&k),
            };
        }
    }

    fn candidates(
        &mut self,
        piece: usize,
        parent: usize,
        only: Option<usize>,
    ) -> Vec<(usize, C3, u8, Vec<C3>, f64, f64)> {
        let plug = self.pieces[piece].plug;
        let sockets = self.pieces[self.placed[parent].piece].sockets.clone();
        let mut out = Vec::new();
        for (si, s) in sockets.iter().enumerate() {
            if s.colour != plug.colour || self.placed[parent].kids.contains_key(&si) || only.is_some_and(|o| o != si) {
                continue;
            }
            let (o, facing) = self.socket_at(parent, s);
            let turns = ((facing as i32 - plug.turns as i32).rem_euclid(4)) as u8;
            let cells = self.cells(piece, o, turns);
            let (c, off) = self.clash(&cells, parent, piece, o, turns);
            out.push((si, o, turns, cells, c, off));
        }
        out
    }

    /// Every free socket of `parent` that takes `piece` with at most `limit`
    /// overlap and `outside` of it out of bounds, least overlap first.
    fn fits(&mut self, piece: usize, parent: usize, limit: f64, outside: f64) -> Vec<Fit> {
        let mut out: Vec<Fit> = self
            .candidates(piece, parent, None)
            .into_iter()
            .filter(|c| c.4 <= limit && c.5 <= outside)
            .map(|(socket, origin, turns, cells, c, off)| Fit { socket, origin, turns, cells, score: c + off })
            .collect();
        out.sort_by(|a, b| a.score.total_cmp(&b.score));
        out
    }

    /// The best free socket of `parent` (or only `only`) for `piece`.
    fn fit(&mut self, piece: usize, parent: usize, limit: f64, only: Option<usize>) -> Option<Fit> {
        let plug = self.pieces[piece].plug;
        let sockets = self.pieces[self.placed[parent].piece].sockets.clone();
        let mut best: Option<Fit> = None;
        for (si, s) in sockets.iter().enumerate() {
            if s.colour != plug.colour || self.placed[parent].kids.contains_key(&si) || only.is_some_and(|o| o != si) {
                continue;
            }
            let (o, facing) = self.socket_at(parent, s);
            let turns = ((facing as i32 - plug.turns as i32).rem_euclid(4)) as u8;
            let cells = self.cells(piece, o, turns);
            let (c, off) = self.clash(&cells, parent, piece, o, turns);
            let score = c + off;
            if score <= limit && best.as_ref().is_none_or(|b| score < b.score) {
                best = Some(Fit { socket: si, origin: o, turns, cells, score });
            }
            if best.as_ref().is_some_and(|b| b.score == 0.0) {
                break;
            }
        }
        best
    }

    fn put(&mut self, piece: usize, parent: usize, fit: Fit) -> usize {
        self.place(piece, Some(parent), Some(fit.socket), fit.origin, fit.turns, fit.cells)
    }

    fn open(&self, id: usize) -> Vec<usize> {
        let p = &self.placed[id];
        (0..self.pieces[p.piece].sockets.len()).filter(|s| !p.kids.contains_key(s)).collect()
    }

    #[allow(clippy::too_many_arguments)]
    fn solve(
        &mut self,
        i: usize,
        order: &[(usize, usize)],
        layout: &[(String, Vec<usize>)],
        map: &mut HashMap<usize, usize>,
        budget: &mut i64,
    ) -> bool {
        if i == order.len() {
            return true;
        }
        let (node, parent) = order[i];
        let piece = self.piece(&layout[node].0);
        let (Some(piece), Some(&at)) = (piece, map.get(&parent)) else {
            return self.solve(i + 1, order, layout, map, budget);
        };
        let mut fits = self.fits(piece, at, 0.5, 0.02);
        if fits.is_empty() {
            fits = self.fits(piece, at, 1.0, 1.0);
            fits.truncate(1);
        }
        if fits.is_empty() {
            return self.solve(i + 1, order, layout, map, budget);
        }
        for fit in fits {
            *budget -= 1;
            if *budget < 0 {
                return false;
            }
            let id = self.put(piece, at, fit);
            map.insert(node, id);
            if self.solve(i + 1, order, layout, map, budget) {
                return true;
            }
            self.undo();
            map.remove(&node);
        }
        false
    }

    /// The (path, origin, turns) of every placed piece, in order.
    pub fn placements(&self) -> Vec<(&Piece, C3, u8)> {
        self.placed.iter().map(|p| (&self.pieces[p.piece], p.origin, p.turns)).collect()
    }
}

/// A small fixed generator: the same seed builds the same copy.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn float(&mut self) -> f64 {
        (self.next() >> 11) as f64 / (1u64 << 53) as f64
    }

    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
}

fn weighted(rng: &mut Rng, options: &[(String, f64)]) -> String {
    let total: f64 = options.iter().map(|o| o.1).sum();
    if total <= 0.0 {
        return options[rng.below(options.len())].0.clone();
    }
    let mut pick = rng.float() * total;
    for o in options {
        pick -= o.1;
        if pick <= 0.0 {
            return o.0.clone();
        }
    }
    options[options.len() - 1].0.clone()
}

pub const NO_ROOT: &str = "This dungeon has no piece with a red plug to start from.";

/// Builds one copy and says which seed it used (0 for the layout).
pub fn build<'a>(
    files: &'a Files,
    entry: &Entry,
    catalogue: &'a [Choice],
    seed: u32,
) -> Result<(Assembly<'a>, u32), &'static str> {
    let mut asm = Assembly::new(files, catalogue, entry.folder(), bounds(files, entry));
    let mut seed = seed;
    let mut tree = if seed == 0 { layout(files, entry) } else { None };
    if seed == 0 && tree.is_none() {
        seed = 1;
    }
    if let Some(nodes) = &tree {
        match asm.piece(&nodes[0].0) {
            None => tree = None,
            Some(root) => {
                let mut order: Vec<(usize, usize)> = Vec::new();
                let mut stack = vec![(0usize, usize::MAX)];
                while let Some((node, parent)) = stack.pop() {
                    order.push((node, parent));
                    for kid in nodes[node].1.iter().rev() {
                        stack.push((*kid, node));
                    }
                }
                let mut map = HashMap::from([(0usize, asm.place_root(root))]);
                let mut budget = SEARCH;
                asm.solved = asm.solve(1, &order, nodes, &mut map, &mut budget);
                asm.searched = SEARCH - budget;
                if !asm.solved {
                    while asm.placed.len() > 1 {
                        asm.undo();
                    }
                    let mut map = HashMap::from([(0usize, 0usize)]);
                    for &(node, parent) in &order[1..] {
                        let Some(piece) = asm.piece(&nodes[node].0) else { continue };
                        let Some(&at) = map.get(&parent) else { continue };
                        if let Some(fit) = asm.fit(piece, at, 1.0, None) {
                            let id = asm.put(piece, at, fit);
                            map.insert(node, id);
                        }
                    }
                }
            }
        }
    }
    if tree.is_none() {
        let mut rng = Rng(u64::from(seed));
        let mut left: HashMap<String, i64> = HashMap::new();
        let mut roots: Vec<(String, f64)> = Vec::new();
        for o in catalogue {
            left.insert(o.name.clone(), if o.quantity > 0 { o.quantity } else { 1 });
            if let Some(p) = asm.piece(&o.name)
                && asm.pieces[p].plug.colour == 0
            {
                roots.push((o.name.clone(), o.weight));
            }
        }
        if roots.is_empty() {
            return Err(NO_ROOT);
        }
        let name = weighted(&mut rng, &roots);
        *left.get_mut(&name).expect("root is in the catalogue") -= 1;
        let root = asm.piece(&name).expect("root loads");
        asm.place_root(root);
        let mut queue = std::collections::VecDeque::from([0usize]);
        while let Some(at) = queue.pop_front() {
            if asm.placed.len() >= MAX_PIECES {
                break;
            }
            for si in asm.open(at) {
                let colour = asm.pieces[asm.placed[at].piece].sockets[si].colour;
                let mut options: Vec<(String, f64)> = Vec::new();
                for o in catalogue {
                    if left[&o.name] > 0
                        && let Some(p) = asm.piece(&o.name)
                        && asm.pieces[p].plug.colour == colour
                    {
                        options.push((o.name.clone(), o.weight));
                    }
                }
                while !options.is_empty() {
                    let name = weighted(&mut rng, &options);
                    options.retain(|o| o.0 != name);
                    let piece = asm.piece(&name).expect("option loads");
                    let Some(fit) = asm.fit(piece, at, 0.15, Some(si)) else { continue };
                    *left.get_mut(&name).expect("option is in the catalogue") -= 1;
                    let id = asm.put(piece, at, fit);
                    queue.push_back(id);
                    break;
                }
            }
        }
    }
    Ok((asm, if tree.is_none() { seed } else { 0 }))
}
