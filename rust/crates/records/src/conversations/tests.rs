use super::*;

fn workspace() -> Workspace {
    Workspace::new("solov:7", 1).unwrap()
}

fn send(w: &mut Workspace, text: &str, at: i64) -> Request {
    w.set_draft(text, at).unwrap();
    w.begin_reply(at).unwrap()
}

fn completed(w: &mut Workspace, text: &str, at: i64) -> u64 {
    let request = send(w, text, at);
    w.finish_reply(&request, "完成", at).unwrap();
    w.active().id
}

#[test]
fn blank_is_unique_and_typed_drafts_survive_new_select_and_reopen() {
    let mut w = workspace();
    let blank = w.active().id;
    w.new_chat(2).unwrap();
    w.new_chat(3).unwrap();
    assert!(w.conversations().is_empty());
    assert_eq!(w.active().id, blank);
    assert_eq!(w.begin_reply(3).unwrap_err(), ChatError::Empty);
    w.set_draft("  留到下次  ", 4).unwrap();
    w.new_chat(5).unwrap();
    assert_eq!(w.conversations().len(), 1);
    assert_eq!(w.conversations()[0].title, "留到下次");
    assert!(w.conversations()[0].messages.is_empty());
    let request = send(&mut w, "现在发", 6);
    assert_eq!(w.conversations().len(), 2);
    assert!(w.active().is_busy());
    let sent = w.active().id;
    w.select(blank).unwrap();
    w.finish_reply(&request, "后台答完", 7).unwrap();
    w.rename(blank, "  已改名  ").unwrap();
    w.pin(blank, true).unwrap();
    let mut reopened = Workspace::restore("solov:7", &w.snapshot().unwrap()).unwrap();
    assert_eq!(reopened.active().id, blank);
    assert_eq!(reopened.active().draft, "  留到下次  ");
    assert_eq!(reopened.active().title, "已改名");
    assert!(reopened.active().pinned);
    let original_date = reopened.active().updated_at;
    reopened.pin(blank, false).unwrap();
    assert_eq!(reopened.active().updated_at, original_date);
    reopened.select(sent).unwrap();
    assert_eq!(reopened.active().messages[1].text, "后台答完");
}

#[test]
fn same_numeric_ids_never_authorize_another_login_or_reopened_workspace() {
    let mut w = workspace();
    let old = send(&mut w, "旧问题", 2);
    w.push_delta(&old, "半句").unwrap();
    let snapshot = w.snapshot().unwrap();
    assert!(matches!(
        Workspace::restore("solov-api:7", &snapshot),
        Err(ChatError::WrongOwner)
    ));
    let mut second = Workspace::new("solov-api:7", 1).unwrap();
    let current = send(&mut second, "新问题", 2);
    assert_eq!(w.active().id, second.active().id);
    assert_eq!(second.push_delta(&old, "串号"), Err(ChatError::Stale));
    assert_eq!(second.cancel_reply(&old), Err(ChatError::Stale));
    assert!(second.active().messages[1].text.is_empty());
    second.finish_reply(&current, "自己的答案", 3).unwrap();
    assert_eq!(second.push_delta(&current, "迟到"), Err(ChatError::Stale));
    let mut restored = Workspace::restore("solov:7", &snapshot).unwrap();
    assert!(!restored.active().is_busy());
    assert_eq!(restored.active().messages[1].text, "半句");
    assert_eq!(restored.active().messages[1].status, Status::Canceled);
    assert_eq!(
        restored.finish_reply(&old, "旧回答", 4),
        Err(ChatError::Stale)
    );
}

#[test]
fn confirmed_deletion_removes_the_tail_and_never_acts_on_changed_data() {
    let mut w = workspace();
    let id = completed(&mut w, "问题一", 2);
    completed(&mut w, "问题二", 4);
    let target = DeleteTarget::Message {
        conversation_id: id,
        message_id: w.active().messages[1].id,
    };
    let before = w.snapshot().unwrap();
    drop(w.prepare_delete(target).unwrap());
    assert_eq!(w.snapshot().unwrap(), before);
    let stale = w.prepare_delete(target).unwrap();
    completed(&mut w, "问题三", 6);
    assert_eq!(w.confirm_delete(stale, 7), Err(ChatError::Stale));
    assert_eq!(w.active().messages.len(), 6);
    let confirmed = w.prepare_delete(target).unwrap();
    w.confirm_delete(confirmed, 8).unwrap();
    assert_eq!(w.active().messages.len(), 1);
    assert_eq!(w.active().messages[0].text, "问题一");
    let clear = w.prepare_delete(DeleteTarget::Clear(id)).unwrap();
    w.confirm_delete(clear, 9).unwrap();
    assert!(w.active().messages.is_empty());
    assert_eq!(w.active().title, "新对话");
}

#[test]
fn deleting_or_exporting_a_busy_chat_is_blocked_even_when_it_is_in_the_background() {
    let mut w = workspace();
    let pending = send(&mut w, "排队", 2);
    let busy = w.active().id;
    w.new_chat(3).unwrap();
    let ready = completed(&mut w, "已完成", 4);
    for target in [
        DeleteTarget::All,
        DeleteTarget::Conversation(busy),
        DeleteTarget::Clear(busy),
        DeleteTarget::Message {
            conversation_id: busy,
            message_id: w.conversations()[1].messages[0].id,
        },
    ] {
        assert_eq!(w.prepare_delete(target).unwrap_err(), ChatError::Busy);
    }
    assert_eq!(w.export_markdown(busy), Err(ChatError::Busy));
    assert_eq!(w.export_text(busy), Err(ChatError::Busy));
    assert_eq!(w.export_json(busy), Err(ChatError::Busy));
    assert!(w.export_markdown(ready).is_ok());
    w.cancel_reply(&pending).unwrap();
    assert!(w.export_markdown(busy).is_ok());
    assert_eq!(w.finish_reply(&pending, "晚到了", 5), Err(ChatError::Stale));
    let delete = w.prepare_delete(DeleteTarget::Conversation(busy)).unwrap();
    w.confirm_delete(delete, 6).unwrap();
    assert_eq!(w.active().id, ready);
    w.new_chat(7).unwrap();
    w.set_draft("未发", 8).unwrap();
    drop(w.prepare_delete(DeleteTarget::All).unwrap());
    assert_eq!(w.active().draft, "未发");
    let clear = w.prepare_delete(DeleteTarget::All).unwrap();
    w.confirm_delete(clear, 9).unwrap();
    assert!(w.conversations().is_empty());
    assert!(w.active().draft.is_empty());
}

#[test]
fn confirmations_are_bound_to_the_account_and_clear_all_rechecks_current_work() {
    let mut w = workspace();
    let mut other = Workspace::new("solov:8", 1).unwrap();
    let id = completed(&mut w, "私人问题", 2);
    completed(&mut other, "其他账号", 2);
    let foreign = w.prepare_delete(DeleteTarget::Conversation(id)).unwrap();
    assert_eq!(other.confirm_delete(foreign, 3), Err(ChatError::Stale));
    assert_eq!(other.conversations().len(), 1);
    assert!(!w.can_clear_all());
    w.new_chat(3).unwrap();
    completed(&mut w, "另一段", 4);
    let all = w.prepare_delete(DeleteTarget::All).unwrap();
    let active = send(&mut w, "仍在生成", 5);
    assert_eq!(w.confirm_delete(all, 6), Err(ChatError::Busy));
    w.finish_reply(&active, "答完", 7).unwrap();
    let all = w.prepare_delete(DeleteTarget::All).unwrap();
    w.set_draft("又写了一句", 8).unwrap();
    assert_eq!(w.confirm_delete(all, 9), Err(ChatError::Stale));
    assert_eq!(w.conversations().len(), 2);
    assert_eq!(w.active().draft, "又写了一句");
}

#[test]
fn redaction_handles_unicode_quoted_values_temporary_urls_and_interrupted_keys() {
    for (s, private) in [
        (
            "记录 Authorization: Bearer\talpha-beta-gamma",
            "alpha-beta-gamma",
        ),
        (r#"{"api_key":"contains \" quotes here"}"#, "quotes here"),
        ("https://example.invalid/?token=qwerty&x=1", "qwerty"),
        ("https://user:password@example.invalid", "user:password"),
        ("data:image/png;base64,QUJDREVGRw==", "QUJDRE"),
        ("blob:https://example.invalid/private-id", "private-id"),
        (
            "-----BEGIN OPENSSH PRIVATE KEY-----\ncut-off-material",
            "cut-off",
        ),
        ("eyJabcde12345678.payload.signature", "payload"),
        ("内容 password=中文字符多了", "中文字符"),
    ] {
        let filtered = privacy::redact(s);
        assert!(!filtered.contains(private));
        assert!(filtered.len() <= s.len());
        assert!(filtered.encode_utf16().count() <= s.encode_utf16().count());
    }
    let ordinary = "保留文本🙂\n这里介绍 token 总数、HTTP 连接和 @xai-official/grok";
    assert_eq!(privacy::redact(ordinary), ordinary);
}

#[test]
fn one_turn_never_partially_consumes_a_draft_if_ids_are_exhausted() {
    let mut w = workspace();
    w.set_draft("待发", 2).unwrap();
    let mut json: serde_json::Value = serde_json::from_slice(&w.snapshot().unwrap()).unwrap();
    json["blank"]["id"] = (ID_LIMIT - 3).into();
    let mut restored = Workspace::restore("solov:7", &serde_json::to_vec(&json).unwrap()).unwrap();
    let before = restored.snapshot().unwrap();
    assert_eq!(restored.begin_reply(3).unwrap_err(), ChatError::TooLarge);
    assert_eq!(restored.snapshot().unwrap(), before);
}

#[test]
fn file_only_messages_preserve_the_basename_and_reject_overflow_without_data_loss() {
    let mut w = workspace();
    let file = TextFile {
        name: "提纲.txt".to_owned(),
        text: "正文".to_owned(),
        truncated: false,
    };
    w.set_draft_files(vec![file.clone()]).unwrap();
    w.new_chat(2).unwrap();
    assert_eq!(w.active().draft_files.len(), 1);
    assert_eq!(w.set_draft_files(vec![file; 4]), Err(ChatError::TooLarge));
    w.set_draft(&"a".repeat(MAX_PROMPT), 3).unwrap();
    assert_eq!(w.begin_reply(3).unwrap_err(), ChatError::TooLarge);
    assert_eq!(w.active().draft_files.len(), 1);
    w.set_draft("", 4).unwrap();
    let pending = w.begin_reply(5).unwrap();
    assert_eq!(w.active().title, "提纲.txt");
    assert!(w.active().draft_files.is_empty());
    assert_eq!(w.active().messages[0].files[0].text, "正文");
    w.cancel_reply(&pending).unwrap();
}

#[test]
fn exports_hide_credentials_and_render_untrusted_lines_as_literal_markdown() {
    let mut w = workspace();
    let key = "sk-example_keypart.abcdefghijk";
    w.set_draft_files(vec![TextFile {
        name: "summary.txt".to_owned(),
        text: "attachment body\napi_key=attachment-secret".to_owned(),
        truncated: false,
    }])
    .unwrap();
    let request = send(&mut w, &format!("{} {key}", "题".repeat(27)), 2);
    assert!(!w.active().title.contains("sk-"));
    w.finish_reply(
        &request,
        "Bearer reply-password\r![bad](https://example.invalid)\u{2028}<script>",
        3,
    )
    .unwrap();
    w.set_draft("未发的字 password=\"draft secret\"", 4)
        .unwrap();
    let id = w.active().id;
    let snapshot = w.snapshot().unwrap();
    let transfer = w.export_json(id).unwrap();
    let plain = w.export_text(id).unwrap();
    let markdown = w.export_markdown(id).unwrap();
    for bytes in [
        snapshot.as_slice(),
        transfer.as_slice(),
        plain.as_bytes(),
        markdown.as_bytes(),
    ] {
        let serialized = std::str::from_utf8(bytes).unwrap();
        for private in [
            key,
            "reply-password",
            "attachment-secret",
            "draft secret",
            "solov:7",
        ] {
            assert!(!serialized.contains(private));
        }
    }
    for text in [&plain, &markdown] {
        assert!(text.contains("summary.txt"));
        assert!(!text.contains("attachment body"));
        assert!(!text.contains("未发的字"));
    }
    assert!(markdown.contains("\n    ![bad]"));
    assert!(markdown.contains("\n    <script>"));
    assert!(w.active().messages[0].text.contains(key));
    assert!(!format!("{w:?}").contains("题"));
}

#[test]
fn importing_is_atomic_account_scoped_and_never_retakes_a_live_message_id() {
    let mut w = workspace();
    let original = completed(&mut w, "original", 2);
    w.rename(original, "名字").unwrap();
    w.pin(original, true).unwrap();
    w.set_draft("待发", 3).unwrap();
    let bytes = w.export_json(original).unwrap();
    let mut other = Workspace::new("solov:8", 2).unwrap();
    assert_eq!(other.import_json(&bytes, 3), Err(ChatError::WrongOwner));
    assert!(other.conversations().is_empty());
    let preserved = w.snapshot().unwrap();
    let mut bad: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    bad["conversation"]["messages"][1]["id"] = bad["conversation"]["messages"][0]["id"].clone();
    assert_eq!(
        w.import_json(&serde_json::to_vec(&bad).unwrap(), 4),
        Err(ChatError::InvalidHistory)
    );
    assert_eq!(w.snapshot().unwrap(), preserved);
    let pending = send(&mut w, "新问题", 5);
    let added = w.import_json(&bytes, 6).unwrap();
    assert_ne!(original, added);
    assert_eq!(w.active().id, added);
    assert_ne!(
        w.active().messages[0].id,
        w.find(original).unwrap().messages[0].id
    );
    w.finish_reply(&pending, "原对话中的新消息", 7).unwrap();
    assert_eq!(w.active().messages.len(), 2);
    assert_eq!(w.active().draft, "待发");
    assert_eq!(w.active().title, "名字");
    assert!(w.active().pinned);
    let reopened = Workspace::restore("solov:7", &w.snapshot().unwrap()).unwrap();
    assert_eq!(
        reopened.find(original).unwrap().messages[3].text,
        "原对话中的新消息"
    );
    assert_eq!(reopened.active().id, added);
}

#[test]
fn restore_rejects_dangling_selection_duplicate_ids_unknown_fields_and_unsafe_files() {
    let mut w = workspace();
    completed(&mut w, "old", 2);
    let snapshot: serde_json::Value = serde_json::from_slice(&w.snapshot().unwrap()).unwrap();
    for name in ["active", "id", "role", "extra", "path", "version"] {
        let mut bad = snapshot.clone();
        match name {
            "active" => bad["active_id"] = 55.into(),
            "id" => bad["blank"]["id"] = bad["conversations"][0]["id"].clone(),
            "role" => bad["conversations"][0]["messages"][0]["role"] = "system".into(),
            "extra" => bad["conversations"][0]["apiKey"] = "not-accepted".into(),
            "path" => {
                bad["blank"]["draft_files"] =
                    serde_json::json!([{"name": "../bad.txt", "text": "", "truncated": false}])
            }
            _ => bad["version"] = 222.into(),
        }
        assert_eq!(
            Workspace::restore("solov:7", &serde_json::to_vec(&bad).unwrap()).unwrap_err(),
            ChatError::InvalidHistory
        );
    }
    assert_eq!(
        Workspace::new("bad\nowner", 1).unwrap_err(),
        ChatError::InvalidOwner
    );
    assert_eq!(
        Workspace::new("  ", 1).unwrap_err(),
        ChatError::InvalidOwner
    );
}

#[test]
fn limits_preserve_unsent_work_and_do_not_create_partial_turns() {
    let mut w = workspace();
    for i in 0..MAX_CONVERSATIONS as i64 {
        w.set_draft("保留", i).unwrap();
        w.new_chat(i).unwrap();
    }
    w.set_draft("最后一个草稿", 999).unwrap();
    let before = w.snapshot().unwrap();
    assert_eq!(w.new_chat(1000), Err(ChatError::Capacity));
    assert_eq!(w.begin_reply(1000).unwrap_err(), ChatError::Capacity);
    assert_eq!(
        w.set_draft(&"x".repeat(MAX_DRAFT_BYTES + 1), 1000),
        Err(ChatError::TooLarge)
    );
    assert_eq!(w.snapshot().unwrap(), before);
    assert_eq!(w.conversations().len(), MAX_CONVERSATIONS);
    let id = w.conversations()[0].id;
    w.select(id).unwrap();
    let request = w.begin_reply(1001).unwrap();
    assert_eq!(w.begin_reply(1001).unwrap_err(), ChatError::Busy);
    w.fail_reply(&request).unwrap();
    assert!(!w.active().is_busy());
    w.new_chat(1002).unwrap();
    assert_eq!(w.active().draft, "最后一个草稿");
}

#[test]
fn search_uses_sent_names_and_current_text_without_indexing_unsent_or_private_fields() {
    let mut w = workspace();
    w.set_draft_files(vec![TextFile {
        name: "BillING 说明.TXT".to_owned(),
        text: "文件里的字不参与检索".to_owned(),
        truncated: false,
    }])
    .unwrap();
    let request = send(&mut w, "项目进度", 2);
    let id = w.active().id;
    assert_eq!(w.search("  ").len(), 1);
    assert!(w.active().searchable.get().is_none());
    w.rename(id, "已改名").unwrap();
    assert_eq!(w.search("已改名").len(), 1);
    assert_eq!(w.search("  billing ").len(), 1);
    assert_eq!(w.search("项目进度").len(), 1);
    assert!(w.search("文件里的字").is_empty());
    assert!(w.search("进行中").is_empty());
    w.push_delta(&request, "进行中").unwrap();
    assert_eq!(w.search("进行中").len(), 1);
    w.finish_reply(&request, "最终结果", 4).unwrap();
    w.set_draft("未发送", 5).unwrap();
    assert!(w.search("进行中").is_empty());
    assert!(w.search("未发送").is_empty());
    assert_eq!(w.search("最终结果").len(), 1);
    w.new_chat(6).unwrap();
    completed(&mut w, "另一个问题", 7);
    assert_eq!(w.search(" billing ")[0].id, id);
    assert_eq!(w.search("").len(), 2);
}

#[test]
fn local_midnights_mixed_order_filters_and_pins_match_the_sidebar() {
    use ExtraKind::{Canvas, Video};
    const HOUR: i64 = 3_600_000;
    const TODAY: i64 = 100 * HOUR;
    const YESTERDAY: i64 = TODAY - 23 * HOUR;
    let days = LocalDays::new(TODAY, YESTERDAY).unwrap();
    let mut w = workspace();
    let old = completed(&mut w, "old", YESTERDAY - 1);
    w.new_chat(YESTERDAY).unwrap();
    completed(&mut w, "yesterday", YESTERDAY);
    w.new_chat(TODAY).unwrap();
    let morning = completed(&mut w, "morning", TODAY);
    w.new_chat(TODAY).unwrap();
    completed(&mut w, "noon", TODAY + 12 * HOUR);
    w.pin(old, true).unwrap();
    let extras = [
        CreationItem {
            kind: Video,
            id: "b",
            title: "Double 11",
            detail: "仅标题",
            updated_at: TODAY + 12 * HOUR,
        },
        CreationItem {
            kind: Canvas,
            id: "a",
            title: "Cover",
            detail: "画布项目",
            updated_at: TODAY + 12 * HOUR,
        },
        CreationItem {
            kind: Video,
            id: "v",
            title: "earlier",
            detail: "",
            updated_at: YESTERDAY - 1,
        },
    ];
    let all = w.creation_list(&extras, &[Canvas, Video], CreationFilter::All, "", days);
    let titles: Vec<_> = all
        .iter()
        .map(|section| {
            let names: Vec<_> = section
                .rows
                .iter()
                .map(|r| match r {
                    CreationRow::Chat(item) => item.title.as_str(),
                    CreationRow::Extra(item) => item.title,
                })
                .collect();
            (section.label, names)
        })
        .collect();
    assert_eq!(
        titles,
        vec![
            ("置顶", vec!["old"]),
            ("今天", vec!["noon", "Cover", "Double 11", "morning"]),
            ("昨天", vec!["yesterday"]),
            ("更早", vec!["earlier"]),
        ]
    );
    let video = w.creation_list(
        &extras,
        &[Canvas, Video],
        CreationFilter::Video,
        "  double ",
        days,
    );
    assert_eq!(video.len(), 1);
    assert!(matches!(video[0].rows.as_slice(), [CreationRow::Extra(item)] if item.id == "b"));
    assert!(
        w.creation_list(&extras, &[Video], CreationFilter::Video, "仅标题", days)
            .is_empty()
    );
    assert_eq!(
        CreationFilter::options(&[Canvas, Video])
            .iter()
            .map(|v| v.label())
            .collect::<Vec<_>>(),
        vec!["全部", "对话", "视频", "画布"]
    );
    assert_eq!(
        CreationFilter::Video.resolve(&[Canvas]),
        CreationFilter::All
    );
    assert_eq!(
        CreationFilter::Canvas.for_selection(CreationFilter::Chat),
        CreationFilter::All
    );
    w.pin(old, false).unwrap();
    w.select(morning).unwrap();
    completed(&mut w, "后来追加", TODAY + 13 * HOUR);
    let mixed = w.creation_list(&extras, &[Canvas, Video], CreationFilter::All, "", days);
    assert!(matches!(mixed[0].rows.first(), Some(CreationRow::Chat(item)) if item.title == "noon"));
    assert!(matches!(mixed[2].rows.first(), Some(CreationRow::Chat(item)) if item.id == old));
}

#[test]
fn leaving_the_page_dismisses_confirmations_but_not_drafts_or_background_work() {
    let mut w = workspace();
    let first = completed(&mut w, "已有的", 2);
    w.new_chat(3).unwrap();
    let request = send(&mut w, "后台", 4);
    w.set_draft("随后要问", 5).unwrap();
    let dialog = w.prepare_delete(DeleteTarget::Conversation(first)).unwrap();
    w.set_page_active(false);
    w.push_delta(&request, "分段").unwrap();
    w.push_delta(&request, "回复").unwrap();
    w.finish_reply(&request, "", 6).unwrap();
    w.set_page_active(true);
    assert_eq!(w.confirm_delete(dialog, 7), Err(ChatError::Stale));
    assert_eq!(w.active().draft, "随后要问");
    assert_eq!(w.active().messages[1].text, "分段回复");
    assert!(w.can_clear_all());
    let reopened = Workspace::restore("solov:7", &w.snapshot().unwrap()).unwrap();
    assert_eq!(reopened.active().draft, "随后要问");
    assert_eq!(reopened.active().messages[1].text, "分段回复");
}

#[test]
fn slow_catalog_calls_cannot_undo_new_choices_or_leak_between_accounts() {
    let mut w = workspace();
    let old = w.begin_model_request();
    let newer = w.begin_model_request();
    assert_eq!(w.apply_model(&old, "old", "slow"), Err(ChatError::Stale));
    w.apply_model(&newer, "A", "first").unwrap();
    let slow = w.begin_model_request();
    w.set_model("B", "chosen").unwrap();
    assert_eq!(w.apply_model(&slow, "A", "slow"), Err(ChatError::Stale));
    completed(&mut w, "发出", 2);
    let stale = w.begin_model_request();
    w.new_chat(3).unwrap();
    assert_eq!(w.active().model, "chosen");
    assert_eq!(w.apply_model(&stale, "A", "slow"), Err(ChatError::Stale));
    let foreign = w.begin_model_request();
    let mut other = Workspace::new("solov:8", 1).unwrap();
    let local = other.begin_model_request();
    assert_eq!(
        other.apply_model(&foreign, "B", "chosen"),
        Err(ChatError::Stale)
    );
    other.apply_model(&local, "C", "own").unwrap();
    assert_eq!(other.active().model, "own");
}

#[test]
fn image_callbacks_cannot_cross_accounts_or_use_remote_paths() {
    let mut w = workspace();
    let mut other = Workspace::new("solov-api:7", 1).unwrap();
    let asset = "A".repeat(43);
    for item in [&mut w, &mut other] {
        item.set_draft("画面", 2).unwrap();
        item.set_draft_images(std::slice::from_ref(&asset)).unwrap();
    }
    let first = w.begin_image_reply(3).unwrap();
    let second = other.begin_image_reply(3).unwrap();
    assert_eq!(
        other.finish_images(&first, std::slice::from_ref(&asset), 4),
        Err(ChatError::Stale)
    );
    assert_eq!(
        other.finish_images(&second, &["https://example.invalid/image".to_owned()], 5),
        Err(ChatError::InvalidInput)
    );
    assert!(other.active().is_busy());
    other
        .finish_images(&second, std::slice::from_ref(&asset), 6)
        .unwrap();
    assert_eq!(other.finish_images(&second, &[], 7), Err(ChatError::Stale));
    let id = other.active().id;
    let backup = other.export_json(id).unwrap();
    assert!(!String::from_utf8_lossy(&backup).contains(&asset));
    assert!(other.export_text(id).unwrap().contains("未包含在此文件中"));
    let reopened = Workspace::restore("solov-api:7", &other.snapshot().unwrap()).unwrap();
    assert_eq!(reopened.active().messages[1].images, vec![asset]);
    w.cancel_reply(&first).unwrap();
    assert!(w.active().messages[1].images.is_empty());
}
