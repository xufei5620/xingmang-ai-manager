use super::*;

fn workspace() -> Workspace {
    Workspace::new("solov:7", 1).unwrap()
}

#[test]
fn queued_jobs_capture_account_and_content_before_edits_and_can_outlive_the_workspace() {
    let mut w = workspace();
    w.save_phrase("原来的常用语").unwrap();
    w.set_draft("提问", 2).unwrap();
    let pending = w.begin_reply(3).unwrap();
    w.push_delta(&pending, "第一段").unwrap();
    w.set_draft("原草稿", 4).unwrap();
    let first = w.snapshot_job();
    let expected = w.snapshot().unwrap();

    w.push_delta(&pending, "第二段").unwrap();
    w.finish_reply(&pending, "", 5).unwrap();
    w.rename(w.active().id, "后来改名").unwrap();
    w.set_draft("更新后的草稿", 6).unwrap();
    w.remove_phrase(0).unwrap();
    let second = w.snapshot_job();
    let all = w.prepare_delete(DeleteTarget::All).unwrap();
    w.confirm_delete(all, 7).unwrap();
    drop(w);

    // Complete the newer job first. Neither job may observe later edits.
    let after = std::thread::spawn(second).join().unwrap().unwrap();
    let before = std::thread::spawn(first).join().unwrap().unwrap();
    assert!(before == expected);
    assert_eq!(
        Workspace::restore("solov-api:7", &before).unwrap_err(),
        ChatError::WrongOwner
    );
    let original = Workspace::restore("solov:7", &before).unwrap();
    let changed = Workspace::restore("solov:7", &after).unwrap();
    assert_eq!(original.active().messages[1].text, "第一段");
    assert_eq!(original.active().messages[1].status, Status::Canceled);
    assert_eq!(original.active().draft, "原草稿");
    assert_eq!(original.phrases(), &["原来的常用语"]);
    assert_eq!(changed.active().title, "后来改名");
    assert_eq!(changed.active().messages[1].text, "第一段第二段");
    assert_eq!(changed.active().messages[1].status, Status::Complete);
    assert_eq!(changed.active().draft, "更新后的草稿");
    assert!(changed.phrases().is_empty());
}

#[test]
fn snapshots_share_unmodified_history_and_skip_the_ephemeral_search_cache() {
    let mut w = workspace();
    w.set_draft("旧对话", 1).unwrap();
    let old_request = w.begin_reply(2).unwrap();
    w.finish_reply(&old_request, &"历史".repeat(80_000), 3)
        .unwrap();
    let old = w.active().id;
    w.new_chat(4).unwrap();
    w.set_draft("保留首条消息", 5).unwrap();
    w.add_text_files(&[TextFileInput {
        name: "a.txt",
        bytes: &vec![b'a'; 30_000],
        complete: true,
    }])
    .unwrap();
    let live = w.begin_reply(6).unwrap();
    w.push_delta(&live, "待续").unwrap();
    assert_eq!(w.search("保留").len(), 1);
    assert!(w.active().searchable.get().is_some());

    let copy = w.state.clone();
    assert!(
        copy.conversations
            .iter()
            .all(|chat| chat.searchable.get().is_none())
    );
    let job = w.snapshot_job();
    assert!(Arc::ptr_eq(&copy.conversations[0].data, &w.active().data));
    assert_eq!(Arc::strong_count(&w.active().data), 3);
    w.push_delta(&live, "新的分段").unwrap();
    assert!(Arc::ptr_eq(
        &copy.conversations[1].data,
        &w.find(old).unwrap().data
    ));
    assert!(!Arc::ptr_eq(&copy.conversations[0].data, &w.active().data));
    // The current assistant slot changed. The earlier user's attachments
    // are still shared even in that same conversation.
    assert!(std::ptr::eq(
        w.active().messages[0].files[0].text.as_ptr(),
        copy.conversations[0].messages[0].files[0].text.as_ptr(),
    ));
    assert_eq!(copy.conversations[0].messages[1].text, "待续");
    drop(job);
    assert_eq!(Arc::strong_count(&copy.conversations[0].data), 1);
}

#[test]
fn background_encoder_uses_the_same_privacy_rules_and_reports_oversize_only_when_run() {
    let mut w = workspace();
    w.set_draft("token=secret-placeholder", 1).unwrap();
    let job = w.snapshot_job();
    w.set_draft(&"\0".repeat(MAX_DRAFT_BYTES), 2).unwrap();
    w.new_chat(3).unwrap();
    w.set_draft(&"\0".repeat(MAX_DRAFT_BYTES / 2), 4).unwrap();
    let oversize = w.snapshot_job();
    drop(w);
    let bytes = job().unwrap();
    assert!(!String::from_utf8_lossy(&bytes).contains("secret-placeholder"));
    assert_eq!(oversize().unwrap_err(), ChatError::TooLarge);
}
