//! Pushes with a real git client; needs git and a throwaway Mongo (`MONGO_URI`).
//! It creates and drops a scratch database and a scratch mods store directory.

use std::{path::Path, sync::Arc};

use mongodb::bson::{Document, doc, oid::ObjectId};

use super::tokens;
use crate::{
    auth::models::SiteUser,
    config::Settings,
    db::Db,
    state::{AppState, Inner},
};

async fn git(dir: &Path, args: &[&str]) -> (bool, String) {
    let out = tokio::process::Command::new("git")
        .current_dir(dir)
        .args(args)
        .envs([
            ("GIT_CONFIG_NOSYSTEM", "1"),
            ("GIT_CONFIG_GLOBAL", "/dev/null"),
            ("GIT_TERMINAL_PROMPT", "0"),
            ("GIT_AUTHOR_NAME", "t"),
            ("GIT_AUTHOR_EMAIL", "t@example.test"),
            ("GIT_COMMITTER_NAME", "t"),
            ("GIT_COMMITTER_EMAIL", "t@example.test"),
        ])
        .output()
        .await
        .unwrap();
    (out.status.success(), String::from_utf8_lossy(&[out.stdout, out.stderr].concat()).into_owned())
}

async fn ok(dir: &Path, args: &[&str]) -> String {
    let (ok, out) = git(dir, args).await;
    assert!(ok, "{args:?}: {out}");
    out.trim().to_owned()
}

async fn commit(dir: &Path, name: &str) -> String {
    std::fs::write(dir.join(name), name).unwrap();
    ok(dir, &["add", "."]).await;
    ok(dir, &["commit", "-q", "-m", name]).await;
    ok(dir, &["rev-parse", "HEAD"]).await
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs git and MONGO_URI pointing at a throwaway mongo"]
async fn collaborators_push() {
    let client = mongodb::Client::with_uri_str(std::env::var("MONGO_URI").expect("MONGO_URI")).await.unwrap();
    let db = client.database(&format!("kiwi_git_test_{}", ObjectId::new().to_hex()));
    let root = std::env::temp_dir().join(format!("kiwi-git-{}", ObjectId::new().to_hex()));
    let vars = vec![("MODS_STORE_DIR".to_owned(), root.join("store").to_string_lossy().into_owned())];
    let state = AppState {
        inner: Arc::new(Inner {
            settings: Settings::from_vars(vars).unwrap(),
            db: Db { mongo: Some(db.clone()), redis: None, pg: None },
        }),
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = super::router().with_state(state.clone());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let mut ids = Vec::new();
    let mut urls = Vec::new();
    for name in ["owner", "collab", "other"] {
        let user: SiteUser =
            mongodb::bson::from_document(doc! {"_id": ObjectId::new(), "username": name, "is_active": true}).unwrap();
        db.collection::<SiteUser>("site_users").insert_one(&user).await.unwrap();
        let token = tokens::create(&state, &user, "laptop").await.unwrap();
        urls.push(format!("http://x:{}@{addr}/git/mods/owner/my-mod.git", token["token"].as_str().unwrap()));
        ids.push(user.id);
    }
    let [owner, collab, other]: [String; 3] = urls.try_into().unwrap();
    let projects = db.collection::<Document>("mod_projects");
    let project = ObjectId::new();
    projects
        .insert_one(doc! {
            "_id": project, "slug": "my-mod", "title": "My Mod", "owner_id": ids[0], "visibility": "draft",
            "mode": "files", "source_visibility": "private", "default_branch": "main",
            "collaborators": [{"user_id": ids[1], "username": "collab"}],
        })
        .await
        .unwrap();

    let a = root.join("a");
    std::fs::create_dir_all(&a).unwrap();
    ok(&a, &["init", "-q", "-b", "main"]).await;
    let first = commit(&a, "one.txt").await;
    ok(&a, &["push", &collab, "main"]).await;

    ok(&root, &["clone", "-q", &owner, "b"]).await;
    let b = root.join("b");
    assert_eq!(ok(&b, &["rev-parse", "HEAD"]).await, first);
    let second = commit(&b, "two.txt").await;
    ok(&b, &["push", &owner, "main"]).await;
    ok(&a, &["pull", "-q", "--ff-only", &collab, "main"]).await;
    assert_eq!(ok(&a, &["rev-parse", "HEAD"]).await, second);

    let anon = format!("http://{addr}/git/mods/owner/my-mod.git");
    commit(&a, "three.txt").await;
    for url in [&other, &anon] {
        let (pushed, out) = git(&a, &["push", url, "main"]).await;
        assert!(!pushed, "{out}");
    }
    let (deleted, out) = git(&a, &["push", &collab, ":main"]).await;
    assert!(!deleted, "{out}");

    projects.update_one(doc! {"_id": project}, doc! {"$set": {"collaborators": []}}).await.unwrap();
    let (pushed, out) = git(&a, &["push", &collab, "main"]).await;
    assert!(!pushed && out.contains("403"), "{out}");
    let head = ok(&root, &["ls-remote", &owner, "refs/heads/main"]).await;
    assert!(head.starts_with(&second), "{head}");

    db.drop().await.unwrap();
    let _ = std::fs::remove_dir_all(root);
}
