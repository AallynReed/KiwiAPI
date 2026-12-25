//! Store tests against a throwaway Mongo (`MONGO_URI`); they create and drop
//! a scratch database and a scratch mods store directory.

use std::sync::Arc;

use axum::{
    Router,
    body::Body,
    http::{Request, header},
};
use mongodb::bson::{doc, oid::ObjectId};
use serde_json::{Value, json};
use tower::ServiceExt;

use super::{bodies::CreateProject, model, service, writes};
use crate::{
    auth::{jwt, models::SiteUser},
    config::Settings,
    db::Db,
    state::{AppState, Inner},
};

async fn scratch() -> (AppState, mongodb::Database, std::path::PathBuf) {
    let uri = std::env::var("MONGO_URI").expect("MONGO_URI");
    let client = mongodb::Client::with_uri_str(&uri).await.unwrap();
    let db = client.database(&format!("kiwi_mods_test_{}", ObjectId::new().to_hex()));
    let dir = std::env::temp_dir().join(format!("kiwi-mods-store-{}", ObjectId::new().to_hex()));
    let vars = vec![("MODS_STORE_DIR".to_owned(), dir.to_string_lossy().into_owned())];
    let settings = Settings::from_vars(vars).unwrap();
    let state =
        AppState { inner: Arc::new(Inner { settings, db: Db { mongo: Some(db.clone()), redis: None, pg: None } }) };
    (state, db, dir)
}

fn user(name: &str) -> SiteUser {
    mongodb::bson::from_document(doc! {"_id": ObjectId::new(), "username": name, "display_name": format!("{name}!")})
        .unwrap()
}

#[tokio::test]
#[ignore = "needs MONGO_URI pointing at a throwaway mongo"]
async fn create_fork_star_delete() {
    let (state, db, dir) = scratch().await;
    let owner = user("owner");
    let other = user("other");
    for u in [&owner, &other] {
        db.collection::<SiteUser>("site_users").insert_one(u).await.unwrap();
    }
    let req = || CreateProject {
        title: " My Mod ".into(),
        visibility: "public".into(),
        mode: "files".into(),
        source_visibility: "public".into(),
        tags: vec!["Dragons".into(), "dragons".into()],
        ..Default::default()
    };
    let a = writes::create_project(&state, &owner, req()).await.unwrap();
    let b = writes::create_project(&state, &owner, req()).await.unwrap();
    assert_eq!((a.slug.as_str(), b.slug.as_str()), ("my-mod", "my-mod-2"));
    assert_eq!(a.tags, ["dragons"]);
    assert!(super::git::repo_dir(&state, &a.id.to_hex()).join("HEAD").is_file());
    let detail = service::project_detail(&state, &a, Some(&owner)).await.unwrap();
    assert_eq!(detail["branches"], serde_json::json!([{"name": "main", "head_commit_id": null}]));
    assert_eq!(detail["commit_count"], 0);

    let mut original = service::get_for_view(&state, "owner", "my-mod", Some(&other)).await.unwrap();
    let fork = writes::fork_project(&state, &other, &mut original).await.unwrap();
    assert!(fork.is_remix && fork.forked_from_id == Some(a.id));
    assert_eq!(original.fork_count, 1);

    let mut p = service::get_for_view(&state, "owner", "my-mod", Some(&other)).await.unwrap();
    assert_eq!(writes::star_project(&state, &other, &mut p).await.unwrap()["star_count"], 1);
    assert_eq!(writes::star_project(&state, &other, &mut p).await.unwrap()["star_count"], 1);
    assert_eq!(service::list_starred(&state, &other).await.unwrap().len(), 1);
    assert_eq!(writes::unstar_project(&state, &other, &mut p).await.unwrap()["star_count"], 0);

    let (items, total) = service::list_public(
        &state,
        &service::ListArgs {
            q: Some("my".into()),
            tag: None,
            author: None,
            sort: "popular".into(),
            limit: 30,
            offset: 0,
        },
    )
    .await
    .unwrap();
    assert_eq!((items.len(), total), (2, 2));
    writes::delete_project(&state, &p, &owner).await.unwrap();
    assert!(service::get_project(&state, "owner", "my-mod").await.unwrap().is_none());
    assert_eq!(db.collection::<mongodb::bson::Document>(model::STARS).count_documents(doc! {}).await.unwrap(), 0);
    db.drop().await.unwrap();
    let _ = std::fs::remove_dir_all(dir);
}

const BOUNDARY: &str = "previewTestBoundary";

fn form(images: &[&str], replace: Option<&str>) -> (String, Vec<u8>) {
    let mut out = String::new();
    if let Some(sha) = replace {
        out += &format!("--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"replace\"\r\n\r\n{sha}\r\n");
    }
    for name in images {
        out += &format!(
            "--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"files\"; filename=\"{name}.gif\"\r\n\
             Content-Type: image/gif\r\n\r\nGIF89a{name:-<40}\r\n"
        );
    }
    out += &format!("--{BOUNDARY}--\r\n");
    (format!("multipart/form-data; boundary={BOUNDARY}"), out.into_bytes())
}

async fn call(app: &Router, method: &str, uri: &str, auth: &str, body: (String, Vec<u8>)) -> (u16, Value) {
    let req = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::AUTHORIZATION, auth)
        .header(header::CONTENT_TYPE, body.0)
        .body(Body::from(body.1))
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status().as_u16();
    let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

#[tokio::test]
#[ignore = "needs MONGO_URI pointing at a throwaway mongo"]
async fn previews_move_and_replace() {
    let (state, db, dir) = scratch().await;
    let (owner, other) = (user("owner"), user("other"));
    for u in [&owner, &other] {
        db.collection::<SiteUser>("site_users").insert_one(u).await.unwrap();
    }
    let req = CreateProject {
        title: "My Mod".into(),
        visibility: "public".into(),
        mode: "files".into(),
        source_visibility: "public".into(),
        ..Default::default()
    };
    writes::create_project(&state, &owner, req).await.unwrap();
    let app = super::router().with_state(state.clone());
    let auth = |u: &SiteUser| {
        let ttl = chrono::Duration::minutes(15);
        let t = jwt::create_site_access_token_at(
            &state.settings().secret_key,
            &u.id.to_hex(),
            0,
            None,
            ttl,
            chrono::Utc::now(),
        );
        format!("Bearer {t}")
    };
    let (own, oth) = (auth(&owner), auth(&other));
    let base = "/v1/mods/hub/projects/owner/my-mod";
    let previews = format!("{base}/previews");
    let shas = |v: &Value| -> Vec<String> {
        v["preview_shas"].as_array().unwrap().iter().map(|s| s.as_str().unwrap().to_owned()).collect()
    };

    let (st, v) = call(&app, "POST", &previews, &own, form(&["one", "two", "three"], None)).await;
    assert_eq!(st, 200, "{v}");
    let [a, b, c]: [String; 3] = shas(&v).try_into().unwrap();

    let order = |o: &[&String]| ("application/json".to_owned(), json!({"preview_order": o}).to_string().into_bytes());
    assert_eq!(call(&app, "PATCH", base, &oth, order(&[&c])).await.0, 404);
    let (st, v) = call(&app, "PATCH", base, &own, order(&[&c, &a, &b])).await;
    assert_eq!((st, shas(&v)), (200, vec![c.clone(), a.clone(), b.clone()]), "{v}");

    let (st, v) = call(&app, "POST", &previews, &own, form(&["four"], Some(&c))).await;
    assert_eq!(st, 200, "{v}");
    let d = shas(&v)[0].clone();
    assert!(![&a, &b, &c].contains(&&d));
    assert_eq!(shas(&v)[1..], [a.clone(), b.clone()]);
    let (st, v) = call(&app, "POST", &previews, &own, form(&["two"], Some(&d))).await;
    assert_eq!((st, shas(&v)), (200, vec![b.clone(), a.clone()]));

    assert_eq!(call(&app, "POST", &previews, &own, form(&["five"], Some(&c))).await.0, 404);
    assert_eq!(call(&app, "POST", &previews, &own, form(&["five", "six"], Some(&a))).await.0, 400);
    assert_eq!(call(&app, "POST", &previews, &oth, form(&["five"], Some(&a))).await.0, 404);
    let p = service::get_project(&state, "owner", "my-mod").await.unwrap().unwrap();
    assert_eq!(p.preview_shas, [b, a]);
    db.drop().await.unwrap();
    let _ = std::fs::remove_dir_all(dir);
}
