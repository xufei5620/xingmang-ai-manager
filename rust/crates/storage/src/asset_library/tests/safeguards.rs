use super::*;
use sha2::{Digest, Sha256};
use xingmang_media::CropRect;

fn refs(lib: &AssetLibrary) -> References<'static> {
    References {
        account: lib.account(),
        workflow: None,
        candidate_ids: &[],
        chat_ids: &[],
    }
}

#[test]
fn picture_export_checks_the_login_and_never_overwrites_a_new_destination() {
    use crate::{StorageError, create_picture_checked};
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("保存.PNG");
    let image = picture();
    assert!(matches!(
        create_picture_checked(&target, &image, || false),
        Err(StorageError::Conflict)
    ));
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    assert!(matches!(
        create_picture_checked(&target.with_extension("jpg"), &image, || true),
        Err(StorageError::ImageExtension)
    ));
    assert!(
        create_picture_checked(&target, &image, || {
            fs::write(&target, b"user").unwrap();
            true
        })
        .is_err()
    );
    assert!(matches!(
        create_picture_checked(&target, &image, || true),
        Err(StorageError::AlreadyExists)
    ));
    assert_eq!(fs::read(&target).unwrap(), b"user");
    let second = dir.path().join("另存.png");
    create_picture_checked(&second, &image, || true).unwrap();
    assert_eq!(fs::read(second).unwrap(), image.original());
}

#[test]
fn paid_destination_is_bound_before_payment_and_cannot_be_redirected() {
    let dir = tempfile::tempdir().unwrap();
    let lib = library(&dir);
    let first = project(&lib);
    let second = project(&lib);
    let permit = lib.prepare_paid(Some(&first.id)).unwrap();
    let metadata = Metadata {
        source: Source::Generated,
        project_id: Some(second.id.clone()),
        ..Default::default()
    };
    assert!(permit.save_paid(&picture(), metadata).is_err());
    assert_eq!(lib.capacity().unwrap().entries, 0);
    lib.projects().archive(&first).unwrap();
    let metadata = Metadata {
        source: Source::Generated,
        project_id: Some(first.id.clone()),
        after_stop: true,
        ..Default::default()
    };
    let id = permit.save_paid(&picture(), metadata).unwrap();
    assert_eq!(lib.picture(&id).unwrap(), picture());
    let saved = lib.list(&Query::default()).unwrap().items.remove(0);
    assert!(saved.project_id.is_none() && saved.after_stop);
    assert_eq!(
        lib.list(&Query {
            project_id: Some(second.id.clone()),
            ..Default::default()
        })
        .unwrap()
        .total,
        0
    );
}

#[test]
fn competing_writer_and_late_session_change_leave_the_index_untouched() {
    let dir = tempfile::tempdir().unwrap();
    let lib = library(&dir);
    let a = lib.save(&picture(), Metadata::default()).unwrap();
    let root = lib.folder(false).unwrap().unwrap();
    let writer = root.lock().unwrap();
    assert!(lib.rename(&a, "占用时写入").is_err());
    drop(writer);
    let observer = Arc::new(AtomicBool::new(true));
    let active = observer.clone();
    let old = AssetLibrary::new(dir.path(), lib.account(), move || {
        active.load(Ordering::SeqCst)
    });
    let pending = old.list(&Query::default()).unwrap().items.remove(0);
    observer.store(false, Ordering::SeqCst);
    assert!(old.rename(&pending, "切换后写入").is_err());
    assert_eq!(lib.list(&Query::default()).unwrap().items[0].name, a.name);
    lib.rename(&a, "正常写入").unwrap();
}

fn history(id: &str, site: &str, linked: bool) -> Vec<u8> {
    let owner: [u8; 32] = Sha256::digest(site.as_bytes()).into();
    let images = if linked { vec![id] } else { vec![] };
    serde_json::to_vec(&serde_json::json!({
        "version":1,"owner":owner,
        "blank":{"draft_images":images,"messages":[]},
        "conversations":[{"title":id,"draft":id,"draft_images":images,"messages":[{"text":id,"images":images}]}]
    })).unwrap()
}

#[test]
fn both_chat_generations_are_checked_and_text_only_matches_do_not_count() {
    let dir = tempfile::tempdir().unwrap();
    let lib = library(&dir);
    let asset = lib.save(&picture(), Metadata::default()).unwrap();
    let a = lib.trash(&asset).unwrap();
    let state = refs(&lib);
    let slot = Slot::Conversation(lib.account());
    let first = history(&a.id, "solov:7", false);
    workspace_state::replace(dir.path(), slot, &first, None).unwrap();
    assert_eq!(lib.usage(&a, &state).unwrap(), Usage::default());
    let request = lib.prepare_remove(&a, &state).unwrap();
    let second = history(&a.id, "solov:7", true);
    workspace_state::replace(dir.path(), slot, &second, Some(&first)).unwrap();
    assert_eq!(lib.usage(&a, &state).unwrap().chat_images, 3);
    assert!(lib.finish_remove(request, true, &state).is_err());
    workspace_state::replace(dir.path(), slot, &first, Some(&second)).unwrap();
    assert!(lib.prepare_remove(&a, &state).is_err());
    for invalid in [history(&a.id, "solov-api:7", false), b"unknown".to_vec()] {
        workspace_state::replace(dir.path(), slot, &invalid, Some(&first)).unwrap();
        assert!(lib.usage(&a, &state).is_err());
        workspace_state::replace(dir.path(), slot, &first, Some(&invalid)).unwrap();
    }
    assert_eq!(lib.restore(&a).unwrap().id, asset.id);
}

#[test]
fn active_and_archived_graphs_and_covers_protect_without_changing_recency() {
    let dir = tempfile::tempdir().unwrap();
    let lib = library(&dir);
    let p = picture();
    let a = lib.save(&p, Metadata::default()).unwrap();
    let mut board = Board::blank();
    board.insert(Kind::Image, false);
    board.attach_picture(p).unwrap();
    let projects = lib.projects();
    let graph = projects
        .create("正文", Snapshot::capture(&board, None).unwrap())
        .unwrap();
    let cover = projects
        .create(
            "封面",
            Snapshot::capture(&Board::blank(), Some(a.cover())).unwrap(),
        )
        .unwrap();
    let archived = projects.archive(&graph).unwrap();
    let a = lib.trash(&a).unwrap();
    let live = References {
        workflow: Some(&board),
        candidate_ids: std::slice::from_ref(&a.id),
        chat_ids: std::slice::from_ref(&a.id),
        ..refs(&lib)
    };
    let usage = lib.usage(&a, &live).unwrap();
    assert_eq!(
        usage,
        Usage {
            current_nodes: 1,
            saved_projects: 1,
            archived_projects: 1,
            candidates: 1,
            chat_images: 1
        }
    );
    assert!(lib.prepare_remove(&a, &refs(&lib)).is_err());
    let listed = projects.list().unwrap();
    assert!(listed.active[0].same_version(&cover));
    assert!(listed.archived[0].same_version(&archived));
}

#[test]
fn confirmation_rechecks_version_candidates_and_account_and_keeps_the_original() {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("用户图片.PNG");
    fs::write(&source, picture().original()).unwrap();
    let lib = library(&dir);
    let item = lib.import_file(&source, Metadata::default()).unwrap();
    assert_eq!(item.name, "用户图片");
    let state = refs(&lib);
    assert!(lib.prepare_remove(&item, &state).is_err());
    let a = lib.trash(&item).unwrap();
    let confirm = || lib.prepare_remove(&a, &state).unwrap();
    assert!(!lib.finish_remove(confirm(), false, &state).unwrap());
    let foreign = References {
        account: owner(Realm::Legacy, 7),
        ..refs(&lib)
    };
    assert!(lib.finish_remove(confirm(), true, &foreign).is_err());
    let live = References {
        candidate_ids: std::slice::from_ref(&a.id),
        ..refs(&lib)
    };
    assert!(lib.finish_remove(confirm(), true, &live).is_err());
    let stale = confirm();
    let restored = lib.restore(&a).unwrap();
    assert!(lib.finish_remove(stale, true, &state).is_err());
    let trashed = lib.trash(&restored).unwrap();
    let ticket = lib.prepare_remove(&trashed, &state).unwrap();
    assert!(lib.finish_remove(ticket, true, &state).unwrap());
    assert_eq!(lib.capacity().unwrap().entries, 0);
    assert_eq!(fs::read(source).unwrap(), picture().original());
    assert!(lib.restore(&trashed).is_err());
}

#[test]
fn malformed_bytes_extensions_and_linked_paths_never_reach_the_index() {
    let dir = tempfile::tempdir().unwrap();
    let lib = library(&dir);
    for raw in [vec![], vec![1, 2, 3], vec![0; MAX_IMAGE_BYTES + 1]] {
        assert!(lib.import_bytes(raw, Metadata::default()).is_err());
    }
    let source = dir.path().join("wrong.jpg");
    let linked = dir.path().join("link.png");
    fs::write(&source, picture().original()).unwrap();
    assert!(lib.import_file(&source, Metadata::default()).is_err());
    fs::hard_link(&source, &linked).unwrap();
    assert!(lib.import_file(&linked, Metadata::default()).is_err());
    assert_eq!(lib.capacity().unwrap().entries, 0);
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    let a = lib
        .import_bytes(picture().original().to_vec(), Metadata::default())
        .unwrap();
    let root = lib.folder(false).unwrap().unwrap();
    fs::hard_link(root.blob(&a), dir.path().join("alias.png")).unwrap();
    assert!(lib.picture(&a.id).is_err());
    assert!(lib.rename(&a, "失败").is_err());
    let page = lib.list(&Query::default()).unwrap();
    assert_eq!(page.total, 0);
    assert!(page.incomplete);
}

#[test]
fn unknown_or_linked_indexes_and_replaced_originals_cannot_be_clobbered() {
    let dir = tempfile::tempdir().unwrap();
    let lib = library(&dir);
    let a = lib.save(&picture(), Metadata::default()).unwrap();
    let root = lib.folder(false).unwrap().unwrap();
    let index = root.path.join(format!("index-{:x}.json", shard_id(&a.id)));
    let raw = fs::read(&index).unwrap();
    let blob = root.blob(&a);
    fs::write(&blob, vec![b'X'; a.bytes]).unwrap();
    let page = lib.list(&Query::default()).unwrap();
    assert_eq!(page.total, 0);
    assert!(page.incomplete);
    assert!(lib.save(&picture(), Metadata::default()).is_err());
    assert_eq!(fs::read(&blob).unwrap(), vec![b'X'; a.bytes]);
    assert_eq!(fs::read(&index).unwrap(), raw);
    fs::write(&blob, picture().original()).unwrap();
    assert_eq!(lib.list(&Query::default()).unwrap().total, 1);
    let mut value: serde_json::Value = serde_json::from_slice(&raw).unwrap();
    value["version"] = serde_json::json!(99);
    let newer = serde_json::to_vec(&value).unwrap();
    fs::write(&index, &newer).unwrap();
    assert!(lib.capacity().is_err());
    assert!(lib.rename(&a, "失败").is_err());
    assert_eq!(fs::read(&index).unwrap(), newer);
    fs::write(&index, &raw).unwrap();
    let alias = dir.path().join("alias");
    fs::hard_link(&index, &alias).unwrap();
    assert!(lib.rename(&a, "失败").is_err());
    assert!(lib.preflight(None).is_err());
    assert_eq!(fs::read(alias).unwrap(), raw);
}

#[test]
fn import_window_accounts_for_concurrency_attempts_bytes_and_expiry() {
    let now = Instant::now();
    let mut budget = Budget::default();
    for _ in 0..2 {
        budget.reserve(now, MAX_IMAGE_BYTES).unwrap();
    }
    assert!(budget.reserve(now, 1).is_err());
    budget.active = 0;
    for _ in 0..3 {
        budget.reserve(now, MAX_IMAGE_BYTES).unwrap();
        budget.active -= 1;
    }
    assert!(budget.reserve(now, 1).is_err());
    let later = now + Duration::from_secs(60);
    for _ in 0..20 {
        budget.reserve(later, 1).unwrap();
        budget.active -= 1;
    }
    assert!(budget.reserve(later, 1).is_err());
    assert!(budget.reserve(later + Duration::from_secs(60), 1).is_ok());
}

fn scaled(width: u32) -> Picture {
    picture()
        .crop(
            CropRect {
                x: 0,
                y: 0,
                width: 1,
                height: 1,
            },
            (width, 1),
        )
        .unwrap()
}

#[test]
fn sorting_and_exact_filters_apply_before_pagination_and_batch_order_survives() {
    let dir = tempfile::tempdir().unwrap();
    let lib = library(&dir);
    let mut saved = vec![];
    for (i, name) in ["Zulu", "alpha", "bravo"].into_iter().enumerate() {
        let item = lib
            .save(
                &scaled(i as u32 + 1),
                Metadata {
                    name: name.into(),
                    source: Source::Generated,
                    prompt: Some("插画".into()),
                    node_id: Some(format!("node-{i}")),
                    run_id: Some(if i == 2 { "B" } else { "A" }.into()),
                    ..Default::default()
                },
            )
            .unwrap();
        saved.push(item);
    }
    for (sort, expected) in [
        (Sort::Default, "bravo"),
        (Sort::CreatedAsc, "Zulu"),
        (Sort::NameAsc, "alpha"),
    ] {
        let page = lib
            .list(&Query {
                limit: 1,
                sort,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(page.items[0].name, expected);
        assert!(page.has_more);
    }
    let page = lib
        .list(&Query {
            limit: 1,
            run_id: Some("A".into()),
            node_id: Some("node-0".into()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(page.total, 1);
    assert_eq!(page.items[0].name, "Zulu");
    let selection = lib
        .selection(&[saved[1].clone(), saved[0].clone(), saved[1].clone()])
        .unwrap();
    assert_eq!(
        selection
            .iter()
            .map(|a| a.name.as_str())
            .collect::<Vec<_>>(),
        ["alpha", "Zulu"]
    );
    lib.trash(&saved[1]).unwrap();
    assert!(lib.selection(&saved).is_err());
    assert_eq!(
        (
            lib.capacity().unwrap().entries,
            lib.capacity().unwrap().trashed
        ),
        (3, 1)
    );
}

#[test]
fn backup_is_readable_and_external_replacement_cannot_be_overwritten() {
    let dir = tempfile::tempdir().unwrap();
    let lib = library(&dir);
    let a = lib.save(&picture(), Metadata::default()).unwrap();
    let root = lib.folder(false).unwrap().unwrap();
    let index = root.path.join(format!("index-{:x}.json", shard_id(&a.id)));
    let raw = fs::read(&index).unwrap();
    let renamed = lib.rename(&a, "修改名称").unwrap();
    let backup = crate::backup_path(&index);
    assert_eq!(fs::read(&backup).unwrap(), raw);
    fs::write(&backup, b"user file").unwrap();
    assert!(lib.favorite(&renamed, true).is_err());
    assert_eq!(fs::read(&backup).unwrap(), b"user file");
    assert!(!lib.list(&Query::default()).unwrap().items[0].favorite);
}
