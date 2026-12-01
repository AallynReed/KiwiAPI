//! One `.binfab` laid out for reading (the Mod Workshop's binfab preview). Every
//! field by index, typed, labelled with its real name from the `trove-binfab`
//! name table (falling back to our own evidence labels), enum values named; a
//! language table also as key/text rows.
//!
//! An upload is read under `UPLOAD_BUDGET` steps; past it, under the budget
//! Python's own fallback reader starts from, which stands in for its 30 s
//! child-process limit.

use serde_json::{Map, Value, json};
use trove_binfab::schema as names;

use super::{
    ability::{is_damage, is_healing},
    common::{
        ACTION_SECTION, DAMAGE, EFFECT_DESCRIPTION, EFFECT_DURATION, EFFECT_NAME, HEALING, IDENTITY, MOD_OPS,
        PROC_COOLDOWN, PROC_SECTION, PROC_SPAWNER, action_spec, is_effect, is_modifier, stat_key,
    },
    json::float_text,
    value::{Dict, K, Prefab, W, parse_budget},
};

pub const MAX_BYTES: usize = 1024 * 1024;
pub const MAX_NODES: usize = 60_000;
pub const UPLOAD_BUDGET: u64 = 3_000_000;
/// `wire.NATIVE_BUDGET`: what the child process's reader gets before Python's own.
pub const FALLBACK_BUDGET: u64 = 200_000_000;

pub const EMPTY: &str = "That file is empty.";
pub const TOO_LARGE: &str = "This file is too large to lay out.";
pub const UNREADABLE: &str = "This file couldn't be read as a Trove prefab.";
pub const TOO_SLOW: &str = "This file took too long to lay out.";

struct Budget {
    left: usize,
    truncated: bool,
}

impl Budget {
    fn spend(&mut self) -> bool {
        if self.left == 0 {
            self.truncated = true;
            return false;
        }
        self.left -= 1;
        true
    }
}

type Labels = Vec<(i128, &'static str)>;

/// Where a value sits in the name table: its class (if known) and its path
/// (`C49/0.3`, `S:Recipe/0.0[]`), plus the enum its ints belong to.
#[derive(Clone, Default)]
struct Ctx {
    class: Option<String>,
    path: String,
    enum_name: Option<String>,
}

fn component_name(cid: i128) -> Option<&'static str> {
    if let Some(n) = names::get().component_name(cid) {
        return Some(n);
    }
    if cid == IDENTITY {
        return Some("Identity");
    }
    if cid == PROC_SPAWNER {
        return Some("Combat-event effect spawner");
    }
    if action_spec(cid).is_some() {
        return Some("Ability action");
    }
    is_effect(cid).then_some("Effect")
}

fn put(labels: &mut Labels, idx: i128, label: &'static str) {
    match labels.iter_mut().find(|(i, _)| *i == idx) {
        Some(slot) => slot.1 = label,
        None => labels.push((idx, label)),
    }
}

fn section_of(out: &mut Vec<(usize, Labels)>, si: usize) -> &mut Labels {
    if let Some(i) = out.iter().position(|(s, _)| *s == si) {
        return &mut out[i].1;
    }
    out.push((si, Vec::new()));
    &mut out.last_mut().expect("pushed").1
}

fn component_labels(cid: i128, n_sections: usize) -> Vec<(usize, Labels)> {
    let mut out: Vec<(usize, Labels)> = Vec::new();
    if cid == IDENTITY {
        let leaf = n_sections.wrapping_sub(1);
        *section_of(&mut out, leaf) = vec![(1, "name"), (2, "category"), (5, "description"), (6, "icon")];
    }
    if let Some((energy, cooldown)) = action_spec(cid) {
        let labels = section_of(&mut out, ACTION_SECTION);
        if let Some(e) = energy {
            put(labels, e, "energy cost");
        }
        if let Some(c) = cooldown {
            put(labels, c, "cooldown");
        }
    }
    if is_effect(cid) {
        let labels = section_of(&mut out, 0);
        put(labels, EFFECT_DURATION, "duration (s)");
        put(labels, EFFECT_DESCRIPTION, "description");
        put(labels, EFFECT_NAME, "name");
    }
    if cid == PROC_SPAWNER {
        put(section_of(&mut out, PROC_SECTION), PROC_COOLDOWN, "proc cooldown");
    }
    out
}

/// Python `str()` of a scalar.
fn py_str(v: Option<&W>) -> String {
    match v {
        None | Some(W::None) => "None".into(),
        Some(W::Int(i)) => i.to_string(),
        Some(W::Float(f)) => crate::pyfloat::repr(*f),
        Some(W::Str(s)) => s.to_string(),
        Some(other) => format!("{other:?}"),
    }
}

fn section_labels(section: &W) -> (Labels, Option<String>) {
    if is_damage(section) {
        return (DAMAGE.to_vec(), Some("Damage parameters".into()));
    }
    if is_healing(section) {
        return (HEALING.to_vec(), Some("Healing parameters".into()));
    }
    if is_modifier(section) {
        let d = section.as_dict().expect("dict");
        let op = d.int(1).unwrap_or(0);
        let key = stat_key(d.int(0).unwrap_or(0));
        let stat = key.strip_prefix("$Stat_").unwrap_or(&key);
        let verb = if (0..7).contains(&op) { MOD_OPS[op as usize].to_owned() } else { format!("op {op}") };
        let labels = vec![(0, "stat"), (1, "operation"), (2, "value"), (3, "label"), (5, "flags")];
        return (labels, Some(format!("Stat modifier: {stat} {verb} {}", py_str(d.get(2)))));
    }
    (Vec::new(), None)
}

fn int_value(i: i128) -> Value {
    if i.unsigned_abs() < (1u128 << 53) { json!(i as i64) } else { Value::String(i.to_string()) }
}

fn scalar_value(v: &W) -> Value {
    match v {
        W::Int(i) => int_value(*i),
        W::Float(f) if f.is_finite() => json!(f),
        W::Float(f) => Value::String(match float_text(*f).as_str() {
            "NaN" => "nan".into(),
            "Infinity" => "inf".into(),
            _ => "-inf".into(),
        }),
        W::Str(s) => Value::String(s.to_string()),
        _ => Value::Null,
    }
}

fn scalar(v: &W, ctx: &Ctx) -> Value {
    match v {
        W::Int(i) => match ctx.enum_name.as_deref().and_then(|e| names::get().enum_value(e, *i)) {
            Some(e) => json!({"t": "i", "v": scalar_value(v), "e": e}),
            None => json!({"t": "i", "v": scalar_value(v)}),
        },
        W::Float(_) => json!({"t": "f", "v": scalar_value(v)}),
        W::Str(s) => json!({"t": "s", "v": s.to_string()}),
        W::Bytes(b) => json!({"t": "b", "n": b.len(), "v": hex::encode(&b[..b.len().min(48)])}),
        _ => json!({"t": "s", "v": format!("{v:?}")}),
    }
}

fn node(v: &W, budget: &mut Budget, labels: &[(usize, Labels)], ctx: &Ctx) -> Value {
    if !budget.spend() {
        return Value::Null;
    }
    match v {
        W::None => json!({"t": "z"}),
        W::Obj(sections) => {
            // A polymorphic holder: type name at 0.0, the held object at 0.1 (named per type).
            let tag = sections.first().and_then(W::as_dict).and_then(|d| {
                let ty = d.str(0).filter(|t| !t.is_empty())?;
                d.get(1).is_some_and(W::is_obj).then(|| ty.to_owned())
            });
            let mut out = Vec::new();
            for (si, s) in sections.iter().enumerate() {
                let (mut named, note) = section_labels(s);
                if let Some((_, extra)) = labels.iter().find(|(i, _)| *i == si) {
                    for (i, l) in extra {
                        put(&mut named, *i, l);
                    }
                }
                let at = Pos { si, tag: tag.as_deref() };
                out.push(section(s.as_dict().unwrap_or(&super::value::EMPTY), at, budget, &named, note, ctx));
            }
            json!({"t": "o", "v": out})
        }
        W::Rep(xs) => json!({"t": "r", "v": xs.iter().map(|x| node(x, budget, &[], ctx)).collect::<Vec<_>>()}),
        W::Tuple(xs) => json!({"t": "p", "v": xs.iter().map(scalar_value).collect::<Vec<_>>()}),
        W::List(xs) => {
            let elem = Ctx { path: format!("{}[]", ctx.path), ..ctx.clone() };
            json!({"t": "a", "v": xs.iter().map(|x| node(x, budget, &[], &elem)).collect::<Vec<_>>()})
        }
        W::Dict(d) => {
            let rows: Vec<Value> = d
                .items()
                .iter()
                .map(|(k, x)| {
                    let key = match k {
                        K::Str(s) => Value::String(s.to_string()),
                        K::Int(i) => int_value(*i),
                    };
                    json!([key, node(x, budget, &[], &Ctx::default())])
                })
                .collect();
            json!({"t": "m", "v": rows})
        }
        _ => scalar(v, ctx),
    }
}

/// A section's index in its object, and the object's holder type (see `node`).
struct Pos<'a> {
    si: usize,
    tag: Option<&'a str>,
}

fn section(s: &Dict, at: Pos<'_>, budget: &mut Budget, labels: &Labels, note: Option<String>, ctx: &Ctx) -> Value {
    let si = at.si;
    let table = names::get();
    let mut items: Vec<(i128, &W)> = s
        .items()
        .iter()
        .filter_map(|(k, v)| match k {
            K::Int(i) => Some((*i, v)),
            K::Str(_) => None,
        })
        .collect();
    items.sort_by_key(|(i, _)| *i);
    let fields: Vec<Value> = items
        .into_iter()
        .map(|(idx, value)| {
            let pos = format!("{si}.{idx}");
            let known = table.field(ctx.class.as_deref(), &ctx.path, &pos);
            let mut f = Map::new();
            f.insert("i".into(), int_value(idx));
            let label = known.name.or_else(|| labels.iter().find(|(i, _)| *i == idx).map(|(_, l)| *l));
            if let Some(l) = label {
                f.insert("l".into(), Value::String(l.to_owned()));
            }
            let child = Ctx {
                class: known.class.map(str::to_owned),
                path: match at.tag {
                    Some(t) if pos == "0.1" => format!("{}/{pos}@{t}", ctx.path),
                    _ => format!("{}/{pos}", ctx.path),
                },
                enum_name: known.enum_name.map(str::to_owned),
            };
            f.insert("v".into(), node(value, budget, &[], &child));
            Value::Object(f)
        })
        .collect();
    let mut out = Map::new();
    out.insert("f".into(), Value::Array(fields));
    if let Some(n) = note {
        out.insert("note".into(), Value::String(n));
    }
    Value::Object(out)
}

fn locale_rows(root: Option<&W>) -> Option<Vec<Value>> {
    let rows = root?.leaf().get(0)?;
    if !rows.is_list() || rows.is_empty() {
        return None;
    }
    let mut out = Vec::new();
    for row in rows.elems() {
        let leaf = row.leaf();
        out.push(json!([leaf.str(0)?, leaf.str(1)?]));
    }
    Some(out)
}

fn describe_prefab(pf: &Prefab, size: usize, path: Option<&str>) -> Value {
    let table = names::get();
    let mut budget = Budget { left: MAX_NODES, truncated: false };
    let mut out = Map::new();
    out.insert("kind".into(), json!(if pf.entity { "entity" } else { "object" }));
    out.insert("size".into(), json!(size));
    if pf.entity {
        out.insert("type_id".into(), pf.type_id.map_or(Value::Null, int_value));
        let comps: Vec<Value> = pf
            .components
            .iter()
            .map(|(cid, obj)| {
                let mut c = Map::new();
                c.insert("id".into(), int_value(*cid));
                if let Some(n) = component_name(*cid) {
                    c.insert("name".into(), json!(n));
                }
                let labels = component_labels(*cid, obj.sections().len());
                let ctx = Ctx {
                    class: table.component_class(*cid).map(str::to_owned),
                    path: format!("C{cid}"),
                    enum_name: None,
                };
                c.insert("v".into(), node(obj, &mut budget, &labels, &ctx));
                Value::Object(c)
            })
            .collect();
        out.insert("components".into(), Value::Array(comps));
    } else if let Some(rows) = locale_rows(pf.root.as_ref()) {
        out.insert("kind".into(), json!("locale"));
        budget.truncated = rows.len() > MAX_NODES;
        out.insert("rows".into(), Value::Array(rows.into_iter().take(MAX_NODES).collect()));
    } else {
        let found = path.and_then(|p| table.table_for(p));
        let ctx = match found {
            Some((schema, class)) => {
                Ctx { class: class.map(str::to_owned), path: format!("S:{schema}"), enum_name: None }
            }
            None => Ctx { path: "S:?".into(), ..Ctx::default() },
        };
        if let Some((schema, _)) = found {
            out.insert("class".into(), json!(schema));
        }
        let root = pf.root.as_ref().map_or(Value::Null, |r| node(r, &mut budget, &[], &ctx));
        out.insert("root".into(), root);
    }
    out.insert("truncated".into(), json!(budget.truncated));
    Value::Object(out)
}

/// `describe_isolated`: the upload laid out, or the user-facing reason it can't be.
pub fn describe_upload(data: &[u8]) -> Result<Value, &'static str> {
    describe_upload_at(data, None)
}

/// As `describe_upload`; `path` (the file's client path) names data tables.
pub fn describe_upload_at(data: &[u8], path: Option<&str>) -> Result<Value, &'static str> {
    if data.len() > MAX_BYTES {
        return Err(TOO_LARGE);
    }
    if data.is_empty() {
        return Err(EMPTY);
    }
    let parsed = match parse_budget(data, UPLOAD_BUDGET) {
        Some(p) => p,
        None => parse_budget(data, FALLBACK_BUDGET).ok_or(TOO_SLOW)?,
    };
    let pf = parsed.map_err(|_| UNREADABLE)?;
    Ok(describe_prefab(&pf, data.len(), path))
}
