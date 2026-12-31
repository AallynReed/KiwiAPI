use std::io::Write;

use kiwi_core::structures::model::Model;

use super::{encode, packs};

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
fn packs_unpack_lower_case() {
    let files = packs::untar(&tarball(&[("README.md", b"r"), ("Lair/A.Blueprint", b"a")])).unwrap();
    assert_eq!(files.keys().collect::<Vec<_>>(), vec!["lair/a.blueprint", "readme.md"]);
}

#[test]
fn models_encode_as_kvx() {
    let m = Model {
        count: 2,
        size: [2, 1, 1],
        x: vec![0, 1],
        y: vec![0, 0],
        z: vec![0, 0],
        rgb: vec![0xff0000, 0x00ff00],
        kind: vec![0, 1],
        level: vec![255, 48],
        spec: vec![0, 0],
    };
    let whole = Some((vec!["root".to_owned()], 3));
    let bin = encode("dungeons/a.dungeon", &m, &whole, true).unwrap();
    assert_eq!(&bin[..4], b"KVX1");
    let len = u32::from_le_bytes(bin[4..8].try_into().unwrap()) as usize;
    let head: serde_json::Value = serde_json::from_slice(&bin[8..8 + len]).unwrap();
    assert_eq!(head["seed"], 3);
    assert_eq!(head["_bin"]["rgb"], serde_json::json!([12, 2, "u32"]));
    assert!(head["_bin"].get("spec").is_none());
    let json: serde_json::Value = serde_json::from_slice(&encode("x", &m, &None, false).unwrap()).unwrap();
    assert_eq!(json["level"], serde_json::json!([255, 48]));
    assert!(json.get("seed").is_none());
}

#[test]
#[ignore = "needs STRUCTURE_PACKS pointing at a server-assets folder"]
fn real_packs_build() {
    let Ok(dir) = std::env::var("STRUCTURE_PACKS") else { return };
    let dir = std::path::PathBuf::from(dir);
    let index = std::fs::read(dir.join("index.json")).unwrap();
    let t = std::time::Instant::now();
    let a = packs::load(&dir, &index, "t".into()).unwrap();
    println!("loaded {} entries in {:?}, {} credit blocks", a.items.len(), t.elapsed(), a.credits.len());
    let (mut worst, mut fails, mut biggest) = (0f64, 0, (0usize, String::new()));
    for item in &a.items {
        let t = std::time::Instant::now();
        if item.pack == packs::ROOMS {
            for (path, _) in &item.entry.pieces {
                let src = a.source(&format!("{}/{path}", item.pack)).unwrap();
                let super::Built::Model(m, _) = super::build(&a, &src, 0) else { panic!("{path}") };
                assert!(m.count > 100, "{path}: {}", m.count);
            }
            let copies = a.world(&item.id).map_or(0, |w| w.layouts.len());
            for seed in 0..copies as u32 {
                match super::build(&a, &a.source(&item.id).unwrap(), seed) {
                    super::Built::Model(m, _) => println!("{} {seed}: {} {:?}", item.id, m.count, m.size),
                    super::Built::Failed(_, e) => {
                        fails += 1;
                        println!("{} {seed}: {e}", item.id);
                    }
                }
            }
            continue;
        }
        let Some(src) = a.source(&item.id) else { panic!("{}", item.id) };
        match super::build(&a, &src, 0) {
            super::Built::Model(m, w) => {
                if m.count > biggest.0 {
                    biggest = (m.count, item.id.clone());
                }
                if let Some((p, seed)) = w {
                    if p.is_empty() {
                        println!("no pieces {}", item.id);
                    }
                    let _ = seed;
                }
            }
            super::Built::Failed(s, m) => {
                fails += 1;
                println!("{} {s} {m}", item.id);
            }
        }
        worst = worst.max(t.elapsed().as_secs_f64());
    }
    println!("fails {fails}, slowest {worst:.2}s, biggest {biggest:?}");
}

#[test]
#[ignore = "needs STRUCTURE_PACKS and STRUCTURE_DUMP"]
fn real_packs_dump() {
    use kiwi_core::structures::{Kind, assemble};
    let (Ok(dir), Ok(dump)) = (std::env::var("STRUCTURE_PACKS"), std::env::var("STRUCTURE_DUMP")) else { return };
    let dir = std::path::PathBuf::from(dir);
    let a = packs::load(&dir, &std::fs::read(dir.join("index.json")).unwrap(), "t".into()).unwrap();
    let mut out = String::new();
    for item in a.items.iter().filter(|i| i.pack == packs::DUNGEONS && i.entry.kind != Kind::Blueprint) {
        let files = a.files(&item.pack);
        let catalogue = assemble::catalogue(files, &item.entry);
        for seed in [0, 7] {
            match assemble::build(files, &item.entry, &catalogue, seed) {
                Ok((asm, used)) => {
                    let names: Vec<String> = asm
                        .placements()
                        .iter()
                        .map(|(p, o, t)| format!("{}@{},{},{},{t}", p.name.to_lowercase(), o.0, o.1, o.2))
                        .collect();
                    out += &format!("{}\t{seed}\t{used}\t{}\n", item.entry.path, names.join(";"));
                }
                Err(e) => out += &format!("{}\t{seed}\tERR\t{e}\n", item.entry.path),
            }
        }
    }
    std::fs::write(dump, out).unwrap();
}

/// Serves the archive's routes on `STRUCTURE_SERVE` (an address) for a page preview.
#[tokio::test]
#[ignore = "needs STRUCTURE_PACKS and STRUCTURE_SERVE"]
async fn serve_preview() {
    use std::sync::Arc;

    use crate::{config::Settings, db::Db, state::Inner};
    let (Ok(dir), Ok(addr)) = (std::env::var("STRUCTURE_PACKS"), std::env::var("STRUCTURE_SERVE")) else { return };
    let settings = Settings { server_assets_dir: dir, ..Settings::default() };
    let state =
        crate::state::AppState { inner: Arc::new(Inner { settings, db: Db { mongo: None, redis: None, pg: None } }) };
    async fn model(
        axum::extract::State(state): axum::extract::State<crate::state::AppState>,
        req: axum::extract::Request,
    ) -> axum::response::Response {
        match super::gate(&state, req).await {
            Ok((parts, archive)) => super::serve_model(&parts, archive).await,
            Err(r) => r,
        }
    }
    let app = axum::Router::new()
        .route("/site/structure-archive", axum::routing::get(super::list))
        .route("/site/structure-archive/entry", axum::routing::get(super::entry))
        .route("/site/structure-archive/model", axum::routing::get(model))
        .with_state(state);
    let listener = tokio::net::TcpListener::bind(addr).await.unwrap();
    axum::serve(listener, app).await.unwrap();
}
