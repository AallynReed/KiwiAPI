use super::*;
use crate::blueprint::Voxel;
use crate::bpedit::codec;

fn vx(x: i64, y: i64, z: i64, rgb: (u8, u8, u8), w: u8, ty: u16) -> Voxel {
    Voxel { x, y, z, r: rgb.0, g: rgb.1, b: rgb.2, w, ty }
}

fn bp(voxels: &[Voxel]) -> Vec<u8> {
    codec::encode(voxels, 5, None, &[], [0, 0, 0], None).expect("encodes")
}

const WOOD: (u8, u8, u8) = (120, 80, 40);

#[test]
fn quarter_turns_come_back() {
    assert_eq!(assemble::turn(1, 0, 1), (0, -1));
    assert_eq!(assemble::turn(3, 7, 4), (3, 7));
}

#[test]
fn names_groups_and_tags() {
    assert_eq!(label("e_g_pvp_weenies[meowsifer]"), "E G Pvp Weenies");
    assert_eq!(group("lair/tundra/snowpile/snowhouse.dungeon"), "Lairs");
    assert_eq!(group("geode/dungeon_fivestar/flower/x.dungeon"), "Large dungeons");
    assert_eq!(group("dungeon/candyicecream/x.dungeon"), "Dungeons");
    assert_eq!(group("br_alien_01.blueprint"), "Other builds");
    assert_eq!(tags("br_alien_01.blueprint"), vec!["Arena"]);
    assert_eq!(tags("lair/holiday/sunfest/a.dungeon"), vec!["Seasonal"]);
    assert_eq!(leading_float(" 2.5 ; heavy"), 2.5);
    assert_eq!(leading_int("3x"), 3);
}

#[test]
fn manifests_name_their_pieces_and_credits() {
    let mut files = Files::new();
    let manifest = "[Dungeon]\nDungeon Name = Snow House\nCreator = KeKo\nType = LAIR\n\n[Room]\nBlueprint = Room_A.blueprint\n\n[Other]\nBlueprint = room_b\n[Gone]\nBlueprint = nowhere\n";
    files.insert("lair/test/test.dungeon".into(), manifest.as_bytes().to_vec());
    files.insert("lair/test/room_a.blueprint".into(), vec![1]);
    files.insert("lair/test/roomb.blueprint".into(), vec![1]);
    files.insert("br_one.blueprint".into(), vec![1]);
    files.insert("README.md".into(), vec![1]);
    let all = entries(&files);
    assert_eq!(all.len(), 2);
    let d = all.iter().find(|e| e.kind == Kind::Dungeon).expect("the dungeon");
    assert_eq!(d.name, "Snow House");
    assert_eq!(d.ty, "Lair");
    assert_eq!(d.credit, vec!["KeKo"]);
    assert_eq!(d.group, "Lairs");
    assert_eq!(
        d.pieces,
        vec![
            ("lair/test/room_a.blueprint".to_owned(), "Room".to_owned()),
            ("lair/test/roomb.blueprint".to_owned(), "Other".to_owned())
        ]
    );
    assert_eq!(d.missing, vec!["nowhere"]);
    assert!(all.iter().any(|e| e.kind == Kind::Blueprint && e.path == "br_one.blueprint"));
}

fn two_rooms() -> Files {
    let dark = (0, 0, 0);
    let mut root = vec![vx(0, 0, 0, dark, 0, 57), vx(6, 0, 0, (0, 0, 1), 0, 58)];
    root.extend((1..=4).map(|x| vx(x, 0, 0, WOOD, 0, 21)));
    let mut kid = vec![vx(0, 0, 0, (0, 0, 1), 0, 57)];
    kid.extend((1..=3).map(|x| vx(x, 0, 0, WOOD, 0, 21)));
    let mut files = Files::new();
    files.insert("hall/root.blueprint".into(), bp(&root));
    files.insert("hall/wing.blueprint".into(), bp(&kid));
    files
}

#[test]
fn a_folder_plugs_its_pieces_together() {
    let files = two_rooms();
    let all = entries(&files);
    let hall = all.iter().find(|e| e.kind == Kind::Folder).expect("the folder");
    assert!(model::is_whole(&files, hall));
    let d = model::dungeon(&files, hall, 0, model::VOXEL_CAP).expect("builds");
    assert_eq!(d.seed, 1);
    assert_eq!(d.pieces, vec!["root", "wing"]);
    assert_eq!(d.model.count, 7);
    assert_eq!(d.model.size, [9, 1, 1]);
}

#[test]
fn liquids_run_down_to_the_floor() {
    let raw = bp(&[vx(0, 0, 0, WOOD, 0, 21), vx(2, 3, 0, (0, 0, 0), 0, 19)]);
    let m = model::blueprint(&raw, model::VOXEL_CAP).expect("builds");
    assert_eq!(m.count, 5);
    assert!(matches!(model::blueprint(&raw, 2), Err(model::ModelError::TooLarge(_))));
}

#[test]
fn cornerstones_read_cells() {
    let text = b"{\"type\":\"meta\"}\n{\"type\":\"cell\",\"cell\":[0,49,0],\"kind\":24,\"data\":139016483}\n";
    let m = model::cornerstone(text, model::VOXEL_CAP).expect("builds");
    assert_eq!(m.count, 1);
    assert_eq!(m.rgb[0], 139_016_483 & 0xFF_FFFF);
}

#[test]
fn credits_link_into_the_archive() {
    let text = "# Credits\n\n| Who | Where |\n| --- | --- |\n| A \\| B | [x](v2.06/blueprints/poi/a%5Bb%5D.dungeon#L3) |\n\nSee `code` and [site](https://example.com).";
    let resolve = |t: &str| t.strip_prefix("v2.06/blueprints/poi/").map(|p| format!("/structure-archive/{p}"));
    let b = credits::blocks(text, &resolve);
    assert_eq!(b.len(), 3);
    assert_eq!(b[1]["rows"][0][0][0]["text"], "A | B");
    assert_eq!(b[1]["rows"][0][1][0]["href"], "/structure-archive/a[b].dungeon");
    assert_eq!(b[2]["text"][1]["code"], true);
    assert_eq!(b[2]["text"][3]["href"], "https://example.com");
}
