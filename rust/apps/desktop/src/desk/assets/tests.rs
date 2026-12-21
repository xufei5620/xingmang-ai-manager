use super::*;

fn practice(stamp: &Arc<()>) -> Scope {
    Scope {
        account: None,
        login: Arc::downgrade(stamp),
        practice: true,
    }
}

#[test]
fn the_same_account_after_login_is_a_different_library_and_rejects_late_work() {
    let stamp = Arc::new(());
    let owner = AccountId::new(Realm::Xingmang, 7).unwrap();
    let login = Scope {
        account: Some(owner),
        login: Arc::downgrade(&stamp),
        practice: false,
    };
    let second = Arc::new(());
    assert!(!login.matches(&Scope {
        login: Arc::downgrade(&second),
        ..login.clone()
    }));
    assert!(!login.matches(&Scope {
        account: AccountId::new(Realm::Legacy, 7),
        ..login.clone()
    }));
    assert!(!login.matches(&Scope {
        practice: true,
        ..login.clone()
    }));
    let dir = tempfile::tempdir().unwrap();
    let stores = Stores::at(&login, dir.path(), None).unwrap();
    assert!(
        stores
            .library
            .list(&Query::default())
            .unwrap()
            .items
            .is_empty()
    );
    drop(stamp);
    assert!(!login.matches(&login));
    assert!(stores.library.list(&Query::default()).is_err());
    assert!(stores.projects.list().is_err());
}

#[test]
fn practice_only_uses_temporary_storage_and_cannot_open_real_user_files() {
    let stamp = Arc::new(());
    let login = practice(&stamp);
    let stores = Stores::practice(&login).unwrap();
    let base = stores.temporary.as_ref().unwrap().path().to_owned();
    assert_eq!(stores.library.list(&Query::default()).unwrap().total, 0);
    assert!(stores.permit_dialog().is_err());
    assert!(
        Stores::practice(&Scope {
            practice: false,
            ..login.clone()
        })
        .is_err()
    );
    assert!(Stores::at(&login, &base, None).is_err());
    drop(stores);
    assert!(!base.exists());
}

#[test]
fn a_new_search_cannot_receive_thumbnails_or_selection_from_the_old_request() {
    let mut token = Arc::new(());
    let old = Arc::downgrade(&token);
    assert!(current(&token, &old));
    token = Arc::new(());
    assert!(!current(&token, &old));
    assert_eq!(old.strong_count(), 0);
}

#[test]
fn tag_edits_keep_spaces_and_do_not_silently_truncate_extra_values() {
    assert_eq!(
        parse_tags(" 清晨， 山 海 , 书封 "),
        ["清晨", "山 海", "书封"]
    );
    assert!(parse_tags("  ").is_empty());
    assert_eq!(parse_tags(&["花"; 13].join(",")).len(), 13);
}

#[test]
fn example_materials_use_real_edits_project_copies_and_restoration_in_a_disposable_library() {
    use jobs::Change;
    let login = Arc::new(());
    let stores = Stores::practice(&practice(&login)).unwrap();
    let token = Arc::new(());
    let ticket = Arc::downgrade(&token);
    assert!(stores.change(Change::Example, &Weak::new()).is_err());
    stores.change(Change::Example, &ticket).unwrap();
    let library = &stores.library;
    let page = library.list(&Query::default()).unwrap();
    assert_eq!(page.total, 3);
    let first = &page.items[0];
    assert_eq!(first.tags, ["山海", "星夜"]);
    let fake = stores
        .temporary
        .as_ref()
        .unwrap()
        .path()
        .join("never-created.png");
    assert_eq!(
        stores.change(Change::Import(fake.clone()), &ticket),
        Err(SAMPLE_ONLY)
    );
    assert_eq!(
        stores.change(Change::Export(first.clone(), fake.clone()), &ticket),
        Err(SAMPLE_ONLY)
    );
    assert!(!fake.exists());
    let usage = library
        .usage(
            first,
            &References {
                account: library.account(),
                workflow: None,
                candidate_ids: &[],
                chat_ids: &[],
            },
        )
        .unwrap();
    assert_eq!(usage.saved_projects, 1);
    let project_id = stores.projects.list().unwrap().active[0].id.clone();
    stores
        .change(Change::Copy(first.clone(), project_id.clone()), &ticket)
        .unwrap();
    assert_eq!(
        library
            .list(&Query {
                project_id: Some(project_id),
                ..Default::default()
            })
            .unwrap()
            .total,
        1
    );
    stores
        .change(Change::Favorite(first.clone()), &ticket)
        .unwrap();
    assert!(
        stores
            .change(Change::Rename(first.clone(), "已过期".into()), &ticket)
            .is_err()
    );
    let favorite = library
        .list(&Query {
            view: View::Favorites,
            ..Default::default()
        })
        .unwrap()
        .items
        .remove(0);
    stores
        .change(Change::Rename(favorite, "湖面".into()), &ticket)
        .unwrap();
    let renamed = library
        .list(&Query {
            search: "湖面".into(),
            ..Default::default()
        })
        .unwrap()
        .items
        .remove(0);
    stores
        .change(Change::Tags(renamed, parse_tags("月色，湖泊")), &ticket)
        .unwrap();
    assert_eq!(
        library
            .list(&Query {
                tag: Some("月色".into()),
                ..Default::default()
            })
            .unwrap()
            .total,
        1
    );
    let trash = Query {
        view: View::Trash,
        ..Default::default()
    };
    let item = library.list(&trash).unwrap().items.remove(0);
    stores.change(Change::Restore(item), &ticket).unwrap();
    assert!(stores.change(Change::Example, &ticket).is_err());
    assert_eq!(library.list(&trash).unwrap().total, 0);
    assert_eq!(library.list(&Query::default()).unwrap().total, 4);
    let other = Arc::new(());
    let second = Stores::practice(&practice(&other)).unwrap();
    assert_eq!(second.library.list(&Query::default()).unwrap().total, 0);
    assert!(
        second
            .change(Change::Favorite(first.clone()), &ticket)
            .is_err()
    );
    drop(login);
    assert!(
        stores
            .change(Change::Favorite(first.clone()), &ticket)
            .is_err()
    );
}
