use super::*;

fn append(chat: &mut Value, answer: &str) {
    let messages = chat["messages"].as_array_mut().unwrap();
    let n = messages.len();
    messages
        .push(json!({"id":format!("q{n}"),"role":"user","content":"接着说","status":"complete"}));
    messages.push(
        json!({"id":format!("a{n}"),"role":"assistant","content":answer,"status":"complete"}),
    );
}

#[test]
fn merges_continuations_and_preserves_local_changes_and_idempotent_forks_across_reopens() {
    let mut w = workspace();
    let first = row("c1");
    let mut incoming = first.clone();
    w.import_transfer(&transfer(std::slice::from_ref(&first)))
        .unwrap();
    let id = w.conversations()[0].id;
    w.select(id).unwrap();
    w.set_draft("本地输入", 3).unwrap();
    w.rename(id, "本地标题").unwrap();
    w.pin(id, true).unwrap();
    let old_turn = w.active().messages[0].id;
    append(&mut incoming, "旧电脑上的回答");
    incoming["draft"] = json!("导入草稿");
    let report = w
        .import_transfer(&transfer(std::slice::from_ref(&incoming)))
        .unwrap();
    assert_eq!(report.updated, 1);
    assert_eq!(w.active().id, id);
    assert_eq!(w.active().messages[0].id, old_turn);
    assert_eq!(w.active().title, "本地标题");
    assert_eq!(w.active().draft, "本地输入");
    assert!(w.active().pinned);
    assert_eq!(
        w.import_transfer(&transfer(&[first])).unwrap(),
        ImportReport::default()
    );
    let mut fork = incoming.clone();
    fork["messages"][3]["content"] = json!("来自另一分支");
    fork["title"] = json!("长".repeat(40));
    let bytes = transfer(std::slice::from_ref(&fork));
    assert_eq!(w.import_transfer(&bytes).unwrap().added, 1);
    let mut w = reopen(&w);
    assert_eq!(w.import_transfer(&bytes).unwrap(), ImportReport::default());
    assert_eq!(w.conversations().len(), 2);
    let local = w.conversations().iter().find(|c| c.id != id).unwrap();
    assert!(local.title.ends_with("（导入）"));
    assert_eq!(units(&local.title), 40);
    let copy_id = local.id;
    append(&mut fork, "来自另一分支的后续");
    assert_eq!(w.import_transfer(&transfer(&[fork])).unwrap().updated, 1);
    assert_eq!(w.conversations().len(), 2);
    assert_eq!(
        w.find(copy_id).unwrap().messages[5].text,
        "来自另一分支的后续"
    );
    assert_eq!(w.active().messages[3].text, "旧电脑上的回答");
}

#[test]
fn same_turn_ids_do_not_hide_different_attachments_reasoning_or_message_ids() {
    let mut w = workspace();
    let original = row("source");
    w.import_transfer(&transfer(std::slice::from_ref(&original)))
        .unwrap();
    let mut files = original.clone();
    files["messages"][0]["files"] = json!([{"name":"a.md","text":"同名一"}]);
    let mut other = files.clone();
    other["messages"][0]["files"][0]["text"] = json!("同名二");
    let mut reasons = original.clone();
    reasons["messages"][1]["reasoning"] = json!("另一思考");
    let mut new_id = original;
    new_id["messages"][1]["id"] = json!("another-id");
    for next in [files, other, reasons, new_id] {
        let bytes = transfer(&[next]);
        assert_eq!(w.import_transfer(&bytes).unwrap().added, 1);
        assert_eq!(w.import_transfer(&bytes).unwrap(), ImportReport::default());
    }
    assert_eq!(reopen(&w).conversations().len(), 5);
}

#[test]
fn validates_the_entire_portable_archive_before_adding_any_chat_or_phrase() {
    let mut w = workspace();
    w.set_draft("保留", 5).unwrap();
    let before = w.snapshot().unwrap();
    let valid = row("first");
    let mut duplicate_message = row("second");
    duplicate_message["messages"][1]["id"] = json!("q1");
    let mut invalid_file = row("third");
    invalid_file["draftFiles"] = json!([{"name":"../a.txt","text":"内容"}]);
    let mut bad_route = row("fourth");
    bad_route["settings"]["parameters"]["temperature"] = json!(9.0);
    let mut excessive = row("large");
    excessive["messages"][0]["content"] = json!("a".repeat(MAX_PROMPT + 1));
    for invalid in [
        valid.clone(),
        duplicate_message,
        invalid_file,
        bad_route,
        excessive,
    ] {
        let bytes = transfer(&[valid.clone(), invalid]);
        assert!(matches!(
            w.import_transfer(&bytes),
            Err(ChatError::InvalidHistory)
        ));
        assert_eq!(w.snapshot().unwrap(), before);
    }
    let mut envelope: Value = serde_json::from_slice(&transfer(&[valid])).unwrap();
    for (field, bad) in [
        ("format", json!("other")),
        ("version", json!(2)),
        ("settings", json!(false)),
        ("phrases", json!([false])),
        ("phrases", json!(vec!["phrase"; MAX_PHRASES + 1])),
    ] {
        let mut rejected = envelope.clone();
        rejected[field] = bad;
        assert!(w.import_transfer(&data(&rejected)).is_err());
        assert_eq!(w.snapshot().unwrap(), before);
    }
    envelope["conversations"] = json!(vec![row("one"); MAX_CONVERSATIONS + 1]);
    assert!(w.import_transfer(&data(&envelope)).is_err());
    assert_eq!(w.snapshot().unwrap(), before);
}

#[test]
fn stale_async_previews_and_busy_imports_cannot_replace_the_current_selection_or_session() {
    let mut w = workspace();
    let bytes = transfer(&[row("one")]);
    let job = w.import_transfer_job();
    let request = std::thread::spawn(move || job(&bytes))
        .join()
        .unwrap()
        .unwrap();
    assert_eq!(request.report().added, 1);
    w.set_draft("等待时输入", 2).unwrap();
    assert_eq!(w.apply_import(request), Err(ChatError::Stale));
    let bytes = transfer(&[row("one")]);
    let pending = w.import_transfer_job()(&bytes).unwrap();
    w.save_phrase("后来加的").unwrap();
    assert_eq!(w.apply_import(pending), Err(ChatError::Stale));
    let pending = w.import_transfer_job()(&bytes).unwrap();
    assert_eq!(reopen(&w).apply_import(pending), Err(ChatError::Stale));
    let pending = w.import_transfer_job()(&bytes).unwrap();
    w.set_page_active(false);
    w.set_page_active(true);
    assert_eq!(w.apply_import(pending), Err(ChatError::Stale));
    assert_eq!(w.active().draft, "等待时输入");
    let req = w.begin_reply(3).unwrap();
    assert_eq!(w.import_transfer(&bytes), Err(ChatError::Busy));
    w.finish_reply(&req, "实时结果", 4).unwrap();
    let preview = w.import_transfer_job()(&bytes).unwrap();
    w.new_chat(5).unwrap();
    assert_eq!(w.apply_import(preview), Err(ChatError::Stale));
    assert_eq!(w.conversations().len(), 1);
}

#[test]
fn only_new_chats_count_against_capacity_and_phrases_are_merged_separately() {
    let mut w = workspace();
    let mut original = row("existing");
    w.import_transfer(&transfer(std::slice::from_ref(&original)))
        .unwrap();
    for n in 0..MAX_CONVERSATIONS - 2 {
        w.set_draft(&format!("本机 {n}"), 2).unwrap();
        w.new_chat(3).unwrap();
    }
    for n in 0..MAX_PHRASES - 1 {
        w.save_phrase(&format!("常用 {n}")).unwrap();
    }
    append(&mut original, "仍然可续接");
    let older = row("older");
    let mut newer = row("newer");
    newer["title"] = json!("更新的");
    newer["updatedAt"] = json!(999);
    let mut archive: Value = serde_json::from_slice(&transfer(&[older, newer, original])).unwrap();
    archive["phrases"] = json!(["常用 0", "新的", "新的", "存不下", "  "]);
    let report = w.import_transfer(&data(&archive)).unwrap();
    assert_eq!(
        report,
        ImportReport {
            added: 1,
            updated: 1,
            skipped: 1,
            phrases_added: 1,
            phrases_existing: 1,
            phrases_skipped: 1
        }
    );
    assert_eq!(w.conversations()[0].title, "更新的");
    assert_eq!(w.conversations().len(), MAX_CONVERSATIONS);
    assert_eq!(reopen(&w).phrases().last().unwrap(), "新的");
}

#[test]
fn same_message_import_fills_only_empty_drafts() {
    let mut w = workspace();
    let mut chat = row("one");
    w.import_transfer(&transfer(std::slice::from_ref(&chat)))
        .unwrap();
    chat["draftFiles"] = json!([{"name":"later.txt","text":"上次在输入框留的"}]);
    assert_eq!(
        w.import_transfer(&transfer(std::slice::from_ref(&chat)))
            .unwrap()
            .updated,
        1
    );
    chat["draft"] = json!("不覆盖本机附件");
    assert_eq!(
        w.import_transfer(&transfer(&[chat])).unwrap(),
        ImportReport::default()
    );
    assert_eq!(w.conversations()[0].draft, "");
    assert_eq!(w.conversations()[0].draft_files[0].name, "later.txt");
}
