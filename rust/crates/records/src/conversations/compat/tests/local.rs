use super::*;

fn old(owner: &str, version: u8, list: Value) -> Value {
    json!({"owner":owner,"version":version,"activeId":"c1","conversations":list,
        "draftConversation":{"id":"draft","messages":[],"draft":"旧草稿"}})
}

fn segment(owner: &str, id: &str) -> Vec<u8> {
    data(&json!({"version":3,"owner":owner,"conversation":row(id)}))
}

fn indexed<'a>(index: &'a [u8], files: &'a [(&'a str, &'a [u8])]) -> HistorySources<'a> {
    HistorySources {
        index: Some(index),
        files,
        ..Default::default()
    }
}

#[test]
fn partial_index_damage_identifies_missing_and_preserved_files_without_discarding_good_rows() {
    let mut doc = old(
        OWNER,
        3,
        json!([
            {"key":"first","id":"c1"},{"key":"bad","id":"c2"},
            {"key":"gone","id":"c3"},{"key":"other","id":"c4"},
            {"key":"swapped","id":"c5"},{"key":"last","id":"c6"}
        ]),
    );
    doc["activeId"] = json!("c2");
    doc["phrases"] = json!(["有效", null, 10, {}, "", "有效", "欢迎"]);
    let index = data(&doc);
    let c1 = segment(OWNER, "c1");
    let c6 = segment(OWNER, "c6");
    let other = segment("other:7", "c4");
    let files: &[(&str, &[u8])] = &[
        ("first", &c1),
        ("bad", b"no json"),
        ("other", &other),
        ("swapped", &c1),
        ("last", &c6),
    ];
    let loaded = Workspace::load_history(OWNER, indexed(&index, files), 2).unwrap();
    assert_eq!(loaded.source, HistorySource::Indexed);
    assert_eq!(loaded.workspace.conversations().len(), 2);
    assert_eq!(loaded.workspace.phrases(), ["有效", "欢迎"]);
    assert_eq!(loaded.workspace.active().draft, "旧草稿");
    assert_eq!(
        loaded.set_aside().collect::<Vec<_>>(),
        ["bad", "other", "swapped"]
    );
    use UnreadableReason::*;
    assert_eq!(
        loaded
            .unreadable
            .iter()
            .map(|i| i.reason)
            .collect::<Vec<_>>(),
        [Malformed, Missing, WrongOwner, WrongConversation]
    );
    assert_eq!(reopen(&loaded.workspace).conversations().len(), 2);
    assert_eq!(files[1].1, b"no json");
}

#[test]
fn a_bad_index_never_falls_back_or_accepts_ambiguous_or_path_like_keys() {
    let legacy = data(&old(OWNER, 2, json!([row("c1")])));
    for index in [
        b"broken".to_vec(),
        data(&old(OWNER, 3, json!([{"key":"../one","id":"c1"}]))),
        data(&old(OWNER, 3, json!([{"key":"safe","id":"draft"}]))),
        data(&old(
            OWNER,
            3,
            json!([{"key":"a","id":"c1"},{"key":"a","id":"c2"}]),
        )),
        data(&old(
            OWNER,
            3,
            json!([{"key":"a","id":"c1"},{"key":"b","id":"c1"}]),
        )),
        data(&old(OWNER, 9, json!([]))),
    ] {
        let supplied = HistorySources {
            workspace_v2: Some(&legacy),
            ..indexed(&index, &[])
        };
        assert!(matches!(
            Workspace::load_history(OWNER, supplied, 2),
            Err(ChatError::InvalidHistory)
        ));
    }
    let index = data(&old("other:7", 3, json!([])));
    assert!(matches!(
        Workspace::load_history(OWNER, indexed(&index, &[]), 2),
        Err(ChatError::WrongOwner)
    ));
    let empty = data(&old(OWNER, 3, json!([])));
    let sources = HistorySources {
        workspace_v2: Some(&legacy),
        ..indexed(&empty, &[])
    };
    let loaded = Workspace::load_history(OWNER, sources, 2).unwrap();
    assert!(loaded.workspace.conversations().is_empty());
    let source = HistorySources {
        snapshot: Some(b"not json"),
        ..sources
    };
    assert!(matches!(
        Workspace::load_history(OWNER, source, 2),
        Err(ChatError::InvalidHistory)
    ));
    let native = workspace().snapshot().unwrap();
    let loaded = Workspace::load_history(
        OWNER,
        HistorySources {
            snapshot: Some(&native),
            ..sources
        },
        2,
    )
    .unwrap();
    assert_eq!(loaded.source, HistorySource::Snapshot);
    assert_eq!(loaded.workspace.active().draft, "");
}

#[test]
fn v2_and_original_aliases_are_strictly_scoped_and_never_resurrect_after_migration() {
    let v2 = data(&old(OWNER, 2, json!([row("c1")])));
    let a = data(&old("solov:7", 2, json!([row("c1")])));
    let mut fork = row("c1");
    fork["updatedAt"] = json!(300);
    fork["messages"][1]["content"] = json!("最新一条");
    let b = data(&old("sub2api:7", 2, json!([fork])));
    let aliases = HistorySources {
        solov_v2: Some(&a),
        sub2api_v2: Some(&b),
        ..Default::default()
    };
    let loaded = Workspace::load_history(OWNER, aliases, 1).unwrap();
    assert_eq!(loaded.source, HistorySource::AliasesV2);
    assert_eq!(loaded.workspace.conversations().len(), 2);
    assert_eq!(
        reopen(&loaded.workspace).active().messages[1].text,
        "最新一条"
    );
    let canonical = HistorySources {
        workspace_v2: Some(&v2),
        ..aliases
    };
    let loaded = Workspace::load_history(OWNER, canonical, 1).unwrap();
    assert_eq!(loaded.source, HistorySource::WorkspaceV2);
    assert_eq!(loaded.workspace.conversations().len(), 1);
    assert_eq!(loaded.workspace.active().messages[1].text, "收到");
    assert_eq!(
        Workspace::load_history("api-account:7", aliases, 1)
            .unwrap()
            .source,
        HistorySource::Empty
    );
    assert!(matches!(
        Workspace::load_history("xm-account:8", aliases, 1),
        Err(ChatError::WrongOwner)
    ));
    let migrated = HistorySources {
        migrated: true,
        ..canonical
    };
    assert_eq!(
        Workspace::load_history(OWNER, migrated, 1).unwrap().source,
        HistorySource::Empty
    );
}

#[test]
fn v1_is_only_for_the_original_xm_user_and_system_turns_stay_out_of_chat() {
    let bytes = data(
        &json!({"version":1,"userId":"7","data":{"group":"GPT","model":"example",
        "messages":[{"role":"system","content":"第一条"},{"role":"system","content":"第二条"},
            {"id":"one","role":"user","content":"用户"},{"id":"two","role":"assistant","content":"部分","reasoning":"依据","status":"pending"}]}}),
    );
    let source = HistorySources {
        legacy_v1: Some(&bytes),
        ..Default::default()
    };
    let loaded = Workspace::load_history(OWNER, source, 99).unwrap();
    assert_eq!(loaded.source, HistorySource::LegacyV1);
    let w = reopen(&loaded.workspace);
    assert_eq!(w.active().system_prompt, "第一条\n\n第二条");
    assert_eq!(w.active().messages.len(), 2);
    assert_eq!(w.active().messages[1].reasoning, "依据");
    assert_eq!(w.active().messages[1].status, Status::Canceled);
    assert!(matches!(
        Workspace::load_history("xm-account:8", source, 99),
        Err(ChatError::WrongOwner)
    ));
    for owner in [
        "api-account:7",
        "xm-account:07",
        "xm-account:9007199254740992",
    ] {
        assert_eq!(
            Workspace::load_history(owner, source, 99).unwrap().source,
            HistorySource::Empty
        );
    }
}

#[test]
fn a_repaired_index_recovers_prior_and_current_drafts_without_losing_active_edits() {
    let index = data(&old(OWNER, 3, json!([{"key":"one","id":"c1"}])));
    let first = segment(OWNER, "c1");
    let mut loaded =
        Workspace::load_history(OWNER, indexed(&index, &[("one", &first)]), 2).unwrap();
    let mut session = workspace();
    session.set_draft("今天编辑", 3).unwrap();
    session.save_phrase("新常用语").unwrap();
    let req = session.begin_reply(4).unwrap();
    assert_eq!(loaded.merge_session(&session), Err(ChatError::Busy));
    session.finish_reply(&req, "完成", 5).unwrap();
    session.new_chat(6).unwrap();
    session.set_draft("未发送", 7).unwrap();
    let original = loaded.workspace.snapshot().unwrap();
    assert_eq!(
        loaded.merge_session(&Workspace::new("other:7", 1).unwrap()),
        Err(ChatError::WrongOwner)
    );
    assert_eq!(loaded.workspace.snapshot().unwrap(), original);
    loaded.merge_session(&session).unwrap();
    let w = reopen(&loaded.workspace);
    assert_eq!(w.conversations().len(), 3);
    assert_eq!(w.active().draft, "未发送");
    assert_eq!(w.conversations()[0].messages[0].text, "今天编辑");
    assert_eq!(w.conversations()[1].draft, "旧草稿");
    assert_eq!(w.conversations()[2].messages[1].text, "收到");
    assert_eq!(w.phrases(), ["新常用语"]);
}
