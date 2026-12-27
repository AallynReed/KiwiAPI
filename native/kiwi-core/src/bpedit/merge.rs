//! `merge.py`: flatten a layer stack into one blueprint.

use std::collections::HashMap;

use serde_json::{Value, json};

use super::{
    Fault, Res,
    codec::{self, Doc},
    py::{commas, round_half_even},
    transform,
};
use crate::blueprint::Voxel;

pub const ALIGN_MODES: [(&str, &str); 3] = [
    ("attachment", "Line up the attachment points"),
    ("centre", "Line up the centres"),
    ("corner", "Line up the corners"),
];

const MAX_MERGED_VOXELS: usize = 150_000;

fn mg(msg: impl Into<String>) -> Fault {
    Fault::Merge(msg.into())
}

/// `align_offset(base, over, mode)` for a known mode.
fn align_offset(base: &Doc, over: &Doc, mode: &str) -> [i64; 3] {
    match mode {
        "corner" => [0, 0, 0],
        "centre" => {
            [0, 1, 2].map(|i| round_half_even((base.size[i] - 1) as f64 / 2.0 - (over.size[i] - 1) as f64 / 2.0))
        }
        _ => {
            let (a, b) = (codec::attachment(base), codec::attachment(over));
            [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
        }
    }
}

/// One layer: the model, its alignment mode and its manual nudge.
pub struct Layer {
    pub doc: Doc,
    pub mode: String,
    pub offset: [i64; 3],
}

/// `flatten(docs, anchor)`: the merged doc and its summary.
pub fn flatten(docs: &[Layer], anchor: usize) -> Res<(Doc, Value)> {
    if docs.is_empty() {
        return Err(mg("There's nothing to flatten."));
    }
    if anchor >= docs.len() {
        return Err(mg("The anchor layer isn't in the stack."));
    }
    let base = &docs[anchor].doc;
    if base.voxels.is_empty() {
        return Err(mg("The anchor blueprint needs at least one voxel."));
    }
    let total: usize = docs.iter().map(|d| d.doc.voxels.len()).sum();
    if total > MAX_MERGED_VOXELS {
        return Err(mg(format!(
            "Together those are more than {} voxels, past what the editor can hold.",
            commas(MAX_MERGED_VOXELS as i64)
        )));
    }

    let mut placements: Vec<[i64; 3]> = Vec::new();
    let mut at: HashMap<[i64; 3], usize> = HashMap::new();
    let mut cells: Vec<Voxel> = Vec::new();
    let mut owner: Vec<usize> = Vec::new();
    let mut hidden = 0i64;
    for (i, layer) in docs.iter().enumerate() {
        if layer.doc.voxels.is_empty() {
            return Err(mg("A layer has no voxels."));
        }
        let t = if i == anchor {
            [0, 0, 0]
        } else {
            if !ALIGN_MODES.iter().any(|(m, _)| *m == layer.mode) {
                return Err(mg(format!("Unknown alignment: {}.", layer.mode)));
            }
            let a = align_offset(base, &layer.doc, &layer.mode);
            [a[0] + layer.offset[0], a[1] + layer.offset[1], a[2] + layer.offset[2]]
        };
        placements.push(t);
        for v in &layer.doc.voxels {
            let key = [v.x + t[0], v.y + t[1], v.z + t[2]];
            let moved = Voxel { x: key[0], y: key[1], z: key[2], ..*v };
            match at.get(&key) {
                Some(&j) => {
                    hidden += 1;
                    cells[j] = moved;
                    owner[j] = i;
                }
                None => {
                    at.insert(key, cells.len());
                    cells.push(moved);
                    owner.push(i);
                }
            }
        }
    }

    let mn = [0, 1, 2].map(|k| cells.iter().map(|v| [v.x, v.y, v.z][k]).min().unwrap_or(0).min(0));
    let shift = [-mn[0], -mn[1], -mn[2]];
    let mut voxels: Vec<Voxel> =
        cells.into_iter().map(|v| Voxel { x: v.x + shift[0], y: v.y + shift[1], z: v.z + shift[2], ..v }).collect();
    voxels.sort_by_key(|v| (v.y, v.z, v.x));
    let size = [0, 1, 2].map(|k| {
        let top = voxels.iter().map(|v| [v.x, v.y, v.z][k]).max().unwrap_or(0) + 1;
        top.max(base.size[k] + shift[k])
    });

    let visible = |cell: &[i64; 3], layer: usize| at.get(cell).is_some_and(|&j| owner[j] == layer);
    let (entity, note) = merge_entities(anchor, docs, &placements, shift, visible)?;
    let a = codec::attachment(base);
    let attach = [a[0] + shift[0], a[1] + shift[1], a[2] + shift[2]];
    // v3 has no room for placed objects.
    let version = if base.version == 3 && codec::entity_count(&entity) > 0 { 5 } else { base.version };
    let (pos, offset) = transform::reorigin(version, attach);
    let merged = Doc { version, size, pos, voxels, entity, offset };
    let summary = json!({
        "voxels": merged.voxels.len(),
        "from_base": base.voxels.len(),
        "from_layers": total - base.voxels.len(),
        "layers": docs.len() - 1,
        "anchor": anchor,
        "hidden": hidden,
        "placed_at": placements,
        "size": size,
        "attachment": attach,
        "entities": note,
    });
    Ok((merged, summary))
}

/// Every layer's placed objects whose own voxel came through, moved into the flattened grid.
fn merge_entities(
    anchor: usize,
    docs: &[Layer],
    placed: &[[i64; 3]],
    shift: [i64; 3],
    visible: impl Fn(&[i64; 3], usize) -> bool,
) -> Res<(Vec<u8>, String)> {
    let reads: Option<Vec<_>> = docs.iter().map(|d| codec::read_entity_records(&d.doc.entity)).collect();
    let Some(reads) = reads else {
        let (kept, _) = transform::drop_entities(&docs[anchor].doc.entity, |cell| !visible(cell, anchor))?;
        return Ok((
            transform::translate_entities(&kept, shift)?,
            "the placed objects couldn't be read on one of the models, so only the anchor's were kept".into(),
        ));
    };
    let tail = reads[anchor].1.clone();
    let mut out: Vec<codec::Record> = Vec::new();
    let mut carried = 0usize;
    for (i, ((recs, _), t)) in reads.into_iter().zip(placed).enumerate() {
        for (x, y, z, sub) in recs {
            let to = [x + t[0], y + t[1], z + t[2]];
            if !visible(&to, i) {
                continue;
            }
            carried += usize::from(i != anchor);
            out.push((to[0] + shift[0], to[1] + shift[1], to[2] + shift[2], sub));
        }
    }
    if out.is_empty() && tail.is_empty() {
        return Ok((Vec::new(), String::new()));
    }
    let note = if carried > 0 {
        format!("{carried} placed object{} came across too", if carried != 1 { "s" } else { "" })
    } else {
        String::new()
    };
    Ok((codec::write_entity_records(&out, &tail), note))
}
