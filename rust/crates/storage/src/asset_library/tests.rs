use super::*;
use crate::project_center::Snapshot;
use crate::workspace_state::{self, Slot};
use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};
use tempfile::TempDir;
use xingmang_canvas_core::{Board, Kind};

mod safeguards;

fn owner(realm: Realm, id: u64) -> AccountId {
    AccountId::new(realm, id).unwrap()
}

fn library(dir: &TempDir) -> AssetLibrary {
    AssetLibrary::new(dir.path(), owner(Realm::Xingmang, 7), || true)
}

fn picture() -> Picture {
    Picture::from_base64(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "image/png", "431ced6916a2a21a156e38701afe55bbd7f88969fbbfc56d7fe099d47f265460"
    ).unwrap()
}

fn project(lib: &AssetLibrary) -> crate::project_center::ProjectSummary {
    lib.projects()
        .create("空画布", Snapshot::capture(&Board::blank(), None).unwrap())
        .unwrap()
}

#[test]
fn empty_queries_do_not_write_and_ids_never_authorize_another_account() {
    let dir = tempfile::tempdir().unwrap();
    let lib = library(&dir);
    assert_eq!(lib.list(&Query::default()).unwrap().total, 0);
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    let p = picture();
    let a = lib.save(&p, Metadata::default()).unwrap();
    assert_eq!(a.id.len(), 43);
    assert_eq!(a.cover().asset_id(), a.id);
    assert_eq!(a.picture_id, p.id());
    assert_eq!(library(&dir).picture(&a.id).unwrap(), p);
    for account in [owner(Realm::Legacy, 7), owner(Realm::Xingmang, 9)] {
        let other = AssetLibrary::new(dir.path(), account, || true);
        assert_eq!(other.list(&Query::default()).unwrap().total, 0);
        assert!(other.picture(&a.id).is_err());
        assert!(other.rename(&a, "错号").is_err());
        let b = other.save(&p, Metadata::default()).unwrap();
        assert_ne!(b.id, a.id);
    }
    assert!(library(&dir).favorite(&a, true).is_err());
    assert!(lib.picture("../x").is_err());
}

#[test]
fn project_copy_restores_only_the_destination_and_falls_back_to_a_live_copy() {
    let dir = tempfile::tempdir().unwrap();
    let lib = library(&dir);
    let project = project(&lib);
    let p = picture();
    let a = lib.save(&p, Metadata::default()).unwrap();
    let copy = lib.copy_to_project(&a, &project.id).unwrap();
    let query = Query {
        project_id: Some(project.id.clone()),
        ..Default::default()
    };
    assert_eq!(copy.id, a.id);
    assert_eq!(lib.list(&Query::default()).unwrap().total, 1);
    lib.trash(&copy).unwrap();
    assert_eq!(lib.list(&query).unwrap().total, 0);
    lib.copy_to_project(&a, &project.id).unwrap();
    lib.copy_to_project(&a, &project.id).unwrap();
    assert_eq!(lib.list(&query).unwrap().total, 1);
    let root = lib.folder(false).unwrap().unwrap();
    fs::remove_file(root.blob(&a)).unwrap();
    assert_eq!(lib.picture(&a.id).unwrap(), p);
    let page = lib.list(&Query::default()).unwrap();
    assert_eq!(page.total, 1);
    assert!(page.incomplete);
    let archived = lib.projects().list().unwrap().active.remove(0);
    lib.projects().archive(&archived).unwrap();
    assert!(lib.picture(&a.id).is_err());
    assert!(lib.preflight(Some(&project.id)).is_err());
    assert!(lib.list(&query).is_err());
}

#[test]
fn metadata_is_logical_versioned_and_queries_filter_the_whole_library() {
    let dir = tempfile::tempdir().unwrap();
    let lib = library(&dir);
    let metadata = Metadata {
        name: "生成图".into(),
        source: Source::Generated,
        prompt: Some("一只猫".into()),
        run_id: Some("run-A".into()),
        node_id: Some("node-A".into()),
        ..Default::default()
    };
    let a = lib.save(&picture(), metadata).unwrap();
    let root = lib.folder(false).unwrap().unwrap();
    let original = root.blob(&a);
    for name in ["", "../abc", "a|b", "x\nx", &"a".repeat(121)] {
        assert!(lib.rename(&a, name).is_err());
    }
    for tags in [
        vec!["Cat".to_owned(), "cat".into()],
        vec!["x".repeat(33)],
        (1..=13).map(|n| n.to_string()).collect(),
    ] {
        assert!(lib.tags(&a, &tags).is_err());
    }
    let named = lib.rename(&a, "  猫咪  ").unwrap();
    assert!(lib.favorite(&a, true).is_err());
    let tagged = lib.tags(&named, &["橘猫".into(), "CAt".into()]).unwrap();
    let favored = lib.favorite(&tagged, true).unwrap();
    let recent = Query {
        view: View::Recent,
        ..Default::default()
    };
    assert_eq!(lib.list(&recent).unwrap().total, 0);
    let used = lib.mark_used(&favored).unwrap();
    assert_eq!(lib.list(&recent).unwrap().total, 1);
    let mut query = Query {
        source: Some(Source::Generated),
        view: View::Favorites,
        search: "cat".into(),
        tag: Some("橘猫".into()),
        prompt: Some("一只猫".into()),
        run_id: Some("run-A".into()),
        node_id: Some("node-A".into()),
        offset: 50,
        limit: 2,
        ..Default::default()
    };
    let page = lib.list(&query).unwrap();
    assert_eq!((page.total, page.offset, page.has_more), (1, 0, false));
    assert_eq!(page.items[0].name, "猫咪");
    assert_eq!(page.tags.len(), 2);
    query.prompt = Some("一只".into());
    assert_eq!(lib.list(&query).unwrap().total, 0);
    assert_eq!(fs::read(original).unwrap(), picture().original());
    let trashed = lib.trash(&used).unwrap();
    assert!(lib.picture(&used.id).is_err());
    assert_eq!(
        lib.list(&Query {
            view: View::Trash,
            ..Default::default()
        })
        .unwrap()
        .total,
        1
    );
    assert!(lib.restore(&trashed).unwrap().favorite);
    assert_eq!(
        library(&dir).list(&Query::default()).unwrap().items[0].name,
        "猫咪"
    );
}

#[test]
fn paid_permit_is_write_only_and_retains_existing_tags_after_logout() {
    fn send_sync<T: Send + Sync>() {}
    send_sync::<AssetLibrary>();
    send_sync::<PaidSave>();
    let dir = tempfile::tempdir().unwrap();
    let current = Arc::new(AtomicBool::new(true));
    let active = current.clone();
    let lib = AssetLibrary::new(dir.path(), owner(Realm::Xingmang, 7), move || {
        active.load(Ordering::SeqCst)
    });
    let item = lib.save(&picture(), Metadata::default()).unwrap();
    lib.tags(&item, &["已有".into()]).unwrap();
    let permit = lib.prepare_paid(None).unwrap();
    current.store(false, Ordering::SeqCst);
    assert!(lib.picture(&item.id).is_err());
    assert!(lib.save(&picture(), Metadata::default()).is_err());
    assert!(lib.prepare_paid(None).is_err());
    assert_eq!(
        permit
            .save_paid(
                &picture(),
                Metadata {
                    source: Source::Generated,
                    ..Default::default()
                }
            )
            .unwrap(),
        item.id
    );
    let old = library(&dir)
        .list(&Query::default())
        .unwrap()
        .items
        .remove(0);
    assert!(old.after_stop);
    assert_eq!(old.tags, ["已有", STOP_TAG]);
    let other = AssetLibrary::new(dir.path(), owner(Realm::Legacy, 7), || true);
    assert_eq!(other.list(&Query::default()).unwrap().total, 0);
}
