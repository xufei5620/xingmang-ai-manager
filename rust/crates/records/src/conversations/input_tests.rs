use super::attachments::share_budget;
use super::*;

fn workspace() -> Workspace {
    Workspace::new("solov:7", 1).unwrap()
}

#[test]
fn picker_pins_the_original_session_and_rechecks_room_after_the_host_read() {
    let mut w = workspace();
    let files = [source("picked.txt", b"private text")];
    let pick = w.prepare_file_pick().unwrap();
    assert_eq!(
        pick.room(),
        FileRoom {
            files: 3,
            characters: 30_000
        }
    );
    let mut other = Workspace::new("solov-api:7", 1).unwrap();
    assert_eq!(other.finish_file_pick(pick, &files), Err(ChatError::Stale));
    assert!(other.active().draft_files.is_empty());
    complete(&mut w, "first", "first");
    let first = w.active().id;
    let pick = w.prepare_file_pick().unwrap();
    w.new_chat(3).unwrap();
    w.select(first).unwrap();
    assert_eq!(w.finish_file_pick(pick, &files), Err(ChatError::Stale));
    let pick = w.prepare_file_pick().unwrap();
    w.set_draft(&"y".repeat(40_000), 5).unwrap();
    assert_eq!(w.finish_file_pick(pick, &files), Err(ChatError::FileFull));
    assert_eq!(w.prepare_file_pick().unwrap_err(), ChatError::FileFull);
    assert!(w.active().draft_files.is_empty());
    w.set_draft("", 6).unwrap();
    let canceled = w.prepare_file_pick().unwrap();
    assert_eq!(w.finish_file_pick(canceled, &[]).unwrap(), "");
    assert!(w.active().draft_files.is_empty());
}

#[test]
fn older_snapshots_default_new_fields_and_reject_invalid_explicit_parameters() {
    let mut w = workspace();
    complete(&mut w, "保留问题", "保留回答");
    let mut json: serde_json::Value = serde_json::from_slice(&w.snapshot().unwrap()).unwrap();
    json.as_object_mut().unwrap().remove("phrases");
    for field in ["system_prompt", "parameters", "length_notice_dismissed"] {
        json["blank"].as_object_mut().unwrap().remove(field);
        json["conversations"][0]
            .as_object_mut()
            .unwrap()
            .remove(field);
    }
    let restored = Workspace::restore("solov:7", &serde_json::to_vec(&json).unwrap()).unwrap();
    assert!(restored.phrases().is_empty());
    assert_eq!(restored.active().parameters, Parameters::default());
    assert_eq!(restored.active().messages[1].text, "保留回答");
    json["conversations"][0]["parameters"] = serde_json::json!({"max_tokens": 0});
    assert_eq!(
        Workspace::restore("solov:7", &serde_json::to_vec(&json).unwrap()).unwrap_err(),
        ChatError::InvalidHistory
    );
}

#[test]
fn failed_replies_and_generated_images_are_excluded_from_warning_and_wire_content() {
    let mut w = workspace();
    w.set_draft("提问", 2).unwrap();
    let failed = w.begin_reply(3).unwrap();
    w.push_delta(&failed, &"x".repeat(85_000)).unwrap();
    w.fail_reply(&failed).unwrap();
    w.set_draft("图片", 4).unwrap();
    let image = w.begin_image_reply(5).unwrap();
    w.finish_images(&image, &["A".repeat(43)], 6).unwrap();
    assert!(!w.active().should_show_length_notice());
    assert_eq!(w.active().context_usage().messages, 2);
    w.set_draft("继续", 7).unwrap();
    let follow = w.begin_reply(8).unwrap();
    assert_eq!(follow.messages().len(), 3);
    assert_eq!(follow.usage().characters, 6);
    assert!(
        follow
            .messages()
            .iter()
            .all(|message| message.images.is_empty())
    );
}

#[test]
fn one_long_and_two_short_files_share_the_available_units_without_partial_success() {
    let room = FileRoom {
        files: 3,
        characters: 7,
    };
    let files = decode_text_files(
        &[
            source("1.txt", b"1234567890"),
            source("2.md", b"x"),
            source("3.csv", b"y"),
        ],
        room,
    )
    .unwrap();
    assert_eq!(files[0].text, "12345");
    assert!(files[0].truncated);
    assert_eq!(files[1].text, "x");
    assert_eq!(files[2].text, "y");
    assert!(matches!(
        decode_text_files(
            &[source("x.log", b"123"), source("y.log", b"456")],
            FileRoom {
                files: 2,
                characters: 1
            }
        ),
        Err(ChatError::FileFull)
    ));
    let mut w = workspace();
    w.save_phrase("token=not-saved-here").unwrap();
    let mut draft = w.parameter_draft();
    draft.system_prompt = "Bearer not-saved-either".into();
    w.apply_parameters(&draft).unwrap();
    let snapshot = String::from_utf8(w.snapshot().unwrap()).unwrap();
    assert!(!snapshot.contains("not-saved"));
}

#[test]
fn file_markers_precede_prompt_follow_up_and_edits_keep_original_attachments() {
    let mut w = workspace();
    w.add_text_files(&[
        source("notes.md", "# 会议记录".as_bytes()),
        TextFileInput {
            name: "big.log",
            bytes: b"start",
            complete: false,
        },
    ])
    .unwrap();
    w.set_draft("  帮我总结  ", 1).unwrap();
    let rendered = "<file name=\"notes.md\">\n# 会议记录\n</file>\n\n<file name=\"big.log\" truncated=\"true\">\nstart\n</file>\n\n帮我总结";
    assert_eq!(w.active().draft_length(), units(rendered));
    let request = w.begin_reply(2).unwrap();
    assert_eq!(request.messages().len(), 1);
    assert_eq!(request.messages()[0].content, rendered);
    assert!(w.active().draft_files.is_empty());
    assert_eq!(w.active().messages[0].text, "帮我总结");
    let user_id = w.active().messages[0].id;
    w.finish_reply(&request, "已完成", 3).unwrap();
    w.set_draft("追问", 4).unwrap();
    let follow = w.begin_reply(5).unwrap();
    assert_eq!(follow.messages()[0].content, rendered);
    assert_eq!(follow.usage().characters, units(rendered) + 3 + 2);
    w.finish_reply(&follow, "再答", 6).unwrap();
    w.set_draft("下一条", 7).unwrap();
    w.add_text_files(&[source("draft.txt", b"separate")])
        .unwrap();
    let previous = w.snapshot().unwrap();
    assert_eq!(
        w.begin_edited_reply(user_id, &"x".repeat(40_000), 8)
            .unwrap_err(),
        ChatError::TooLarge
    );
    assert_eq!(w.snapshot().unwrap(), previous);
    let edited = w.begin_edited_reply(user_id, "换成这样", 8).unwrap();
    assert_eq!(edited.messages().len(), 1);
    assert_eq!(
        edited.messages()[0].content,
        rendered.replace("帮我总结", "换成这样")
    );
    assert_eq!(w.active().draft, "下一条");
    assert_eq!(w.active().draft_files[0].name, "draft.txt");
    assert_eq!(w.active().messages.len(), 2);
    assert_eq!(w.push_delta(&follow, "迟到"), Err(ChatError::Stale));
    assert!(!format!("{edited:?}").contains("会议记录"));
    let mut only = workspace();
    only.add_text_files(&[source("a.csv", b"x,y")]).unwrap();
    let file_request = only.begin_reply(1).unwrap();
    assert_eq!(
        file_request.messages()[0].content,
        "<file name=\"a.csv\">\nx,y\n</file>"
    );
    assert_eq!(only.active().title, "a.csv");
}

#[test]
fn pasted_tails_survive_restart_but_the_send_gate_counts_trimmed_text_and_file_tags() {
    let mut w = workspace();
    let log = format!("{}\n最后一行才是真正的报错", "x".repeat(44_990));
    w.set_draft(&log, 2).unwrap();
    assert_eq!(w.begin_reply(3).unwrap_err(), ChatError::TooLarge);
    assert_eq!(w.active().draft, log);
    assert!(!w.active().draft_file_room().can_pick());
    assert_eq!(w.active().draft_length(), units(&log));
    let mut w = Workspace::restore("solov:7", &w.snapshot().unwrap()).unwrap();
    assert_eq!(w.active().draft, log);
    assert!(w.conversations().is_empty());
    w.set_draft(&"x".repeat(30_000), 3).unwrap();
    assert_eq!(
        w.active().draft_file_room(),
        FileRoom {
            files: 3,
            characters: 9_098
        }
    );
    w.set_draft("", 4).unwrap();
    w.add_text_files(&[source("a.txt", &vec![b'a'; 30_000])])
        .unwrap();
    let room = MAX_PROMPT - w.active().draft_length() - 2;
    w.set_draft(&"y".repeat(room + 1), 5).unwrap();
    assert_eq!(
        w.active().draft_length_error().as_deref(),
        Some("最多 40000 字，当前 40001 字，请删减后发送。")
    );
    assert_eq!(w.begin_reply(6).unwrap_err(), ChatError::TooLarge);
    w.set_draft(&format!("  {}   ", "y".repeat(room)), 7)
        .unwrap();
    assert_eq!(w.active().draft_length_error(), None);
    let request = w.begin_reply(8).unwrap();
    assert_eq!(request.usage().characters, 40_000);
    assert_eq!(units(&request.messages()[0].content), MAX_PROMPT);
}

#[test]
fn exactly_one_hundred_messages_including_the_system_prompt_are_allowed() {
    let mut w = workspace();
    let mut options = w.parameter_draft();
    options.system_prompt = "system".into();
    w.apply_parameters(&options).unwrap();
    for _ in 0..49 {
        complete(&mut w, "x", "y");
    }
    assert_eq!(w.active().context_usage().messages, 99);
    w.set_draft("第 100 条", 4).unwrap();
    let request = w.begin_reply(5).unwrap();
    assert_eq!(request.usage().messages, 100);
    assert_eq!(request.messages().len(), 100);
    w.cancel_reply(&request).unwrap();
    w.set_draft("第 101 条", 6).unwrap();
    assert_eq!(w.begin_reply(7).unwrap_err(), ChatError::ContextTooLong);
    assert_eq!(w.active().draft, "第 101 条");
    assert!(!w.active().is_busy());
}

#[test]
fn context_limit_counts_utf16_units_and_images_bypass_old_text() {
    let mut w = workspace();
    let chinese = "我".repeat(40_000);
    let emoji = "🙂".repeat(20_000);
    complete(&mut w, &chinese, &emoji);
    w.set_draft(&chinese, 4).unwrap();
    let request = w.begin_reply(5).unwrap();
    assert_eq!(request.usage().characters, 120_000);
    assert_eq!(request.usage().longest_message, 40_000);
    w.cancel_reply(&request).unwrap();
    w.set_draft("x", 6).unwrap();
    assert_eq!(w.begin_reply(7).unwrap_err(), ChatError::ContextTooLong);
    let image = w.begin_image_reply(8).unwrap();
    assert_eq!(image.messages().len(), 1);
    assert_eq!(image.usage().characters, 1);
    let mut long = workspace();
    complete(&mut long, "hello", &"x".repeat(40_001));
    long.set_draft("继续", 5).unwrap();
    assert_eq!(long.begin_reply(6).unwrap_err(), ChatError::ReplyTooLong);
    assert!(long.begin_image_reply(7).is_ok());
}

#[test]
fn context_warning_at_seventy_percent_is_dismissible_and_continuation_moves_only_the_draft() {
    let mut w = workspace();
    w.set_model("A", "model").unwrap();
    let mut options = w.parameter_draft();
    options.temperature = "0.3".into();
    options.system_prompt = "x".into();
    w.apply_parameters(&options).unwrap();
    for _ in 0..34 {
        complete(&mut w, "x", "y");
    }
    assert_eq!(w.active().context_usage().messages, 69);
    assert!(!w.active().should_show_length_notice());
    w.set_draft("x", 4).unwrap();
    let pending = w.begin_reply(5).unwrap();
    assert_eq!(w.active().context_usage().messages, 70);
    assert!(w.active().should_show_length_notice());
    w.finish_reply(&pending, "ok", 6).unwrap();
    w.dismiss_length_notice().unwrap();
    let mut w = Workspace::restore("solov:7", &w.snapshot().unwrap()).unwrap();
    assert!(!w.active().should_show_length_notice());
    let old = w.active().id;
    w.set_draft("待发", 7).unwrap();
    w.add_text_files(&[source("same.txt", b"one"), source("same.txt", b"two")])
        .unwrap();
    w.remove_draft_file(0).unwrap();
    w.set_draft_images(&["A".repeat(43)]).unwrap();
    w.continue_in_new(8).unwrap();
    assert_ne!(w.active().id, old);
    assert_eq!(w.active().draft, "待发");
    assert_eq!(w.active().draft_files[0].text, "two");
    assert_eq!(w.active().draft_images.len(), 1);
    assert_eq!(w.active().parameters.temperature, Some(0.3));
    assert_eq!(w.active().system_prompt, "x");
    assert_eq!(w.active().model, "model");
    assert!(!w.active().length_notice_dismissed);
    assert!(w.active().messages.is_empty());
    assert_eq!(w.busy_count(), 0);
    assert_eq!(w.find(old).unwrap().messages.len(), 70);
    assert!(!w.find(old).unwrap().has_draft());
    let carried = w.active().id;
    w.continue_edited_in_new("编辑框的字", 9).unwrap();
    assert_eq!(w.active().draft, "编辑框的字");
    assert!(w.active().draft_files.is_empty());
    assert_eq!(w.find(carried).unwrap().draft, "待发");
    let mut by_size = workspace();
    complete(&mut by_size, &"x".repeat(40_000), &"y".repeat(40_000));
    complete(&mut by_size, &"z".repeat(3999), "");
    assert!(!by_size.active().should_show_length_notice());
    by_size.set_draft("x", 6).unwrap();
    let _ = by_size.begin_reply(7).unwrap();
    assert_eq!(by_size.active().context_usage().characters, 84_000);
    assert!(by_size.active().should_show_length_notice());
}

#[test]
fn parallel_limit_is_shared_by_text_and_images_and_releases_after_completion() {
    let mut w = workspace();
    let mut requests = Vec::new();
    for i in 0..4 {
        w.new_chat(2).unwrap();
        w.set_draft("等待", 3).unwrap();
        let request = if i % 2 == 0 {
            w.begin_reply(4)
        } else {
            w.begin_image_reply(4)
        }
        .unwrap();
        requests.push(request);
        assert_eq!(w.begin_reply(5).unwrap_err(), ChatError::Busy);
    }
    assert_eq!(w.busy_count(), 4);
    w.new_chat(6).unwrap();
    w.set_draft("等到空位", 7).unwrap();
    let before = w.snapshot().unwrap();
    assert_eq!(w.begin_reply(8).unwrap_err(), ChatError::ParallelLimit);
    assert_eq!(
        w.begin_image_reply(8).unwrap_err(),
        ChatError::ParallelLimit
    );
    assert_eq!(w.snapshot().unwrap(), before);
    w.finish_reply(&requests[0], "完成", 9).unwrap();
    assert_eq!(w.busy_count(), 3);
    let fifth = w.begin_reply(10).unwrap();
    assert_eq!(fifth.messages()[0].content, "等到空位");
    assert_eq!(w.busy_count(), 4);
}

fn complete(w: &mut Workspace, input: &str, output: &str) {
    w.set_draft(input, 2).unwrap();
    let request = w.begin_reply(3).unwrap();
    w.finish_reply(&request, output, 4).unwrap();
}

fn source<'a>(name: &'a str, bytes: &'a [u8]) -> TextFileInput<'a> {
    TextFileInput {
        name,
        bytes,
        complete: true,
    }
}

#[test]
fn parameter_dialog_changes_only_on_apply_and_reset_keeps_the_prompt() {
    let mut w = workspace();
    complete(&mut w, "first", "1");
    let first = w.active().id;
    w.new_chat(2).unwrap();
    complete(&mut w, "second", "2");
    let second = w.active().id;
    let mut canceled = w.parameter_draft();
    canceled.seed = "42".into();
    drop(canceled);
    assert_eq!(w.active().parameters, Parameters::default());
    let mut draft = w.parameter_draft();
    draft.system_prompt = "  只写摘要  ".into();
    draft.temperature = "2".into();
    draft.top_p = "0".into();
    draft.max_tokens = "131072".into();
    draft.frequency_penalty = "-2".into();
    draft.presence_penalty = "2".into();
    draft.seed = "-2147483648".into();
    w.apply_parameters(&draft).unwrap();
    let mut w = Workspace::restore("solov:7", &w.snapshot().unwrap()).unwrap();
    w.set_draft("continue", 4).unwrap();
    let request = w.begin_reply(5).unwrap();
    assert_eq!(request.messages()[0].role, ContextRole::System);
    assert_eq!(request.messages()[0].content, "只写摘要");
    assert_eq!(
        serde_json::to_value(request.parameters()).unwrap(),
        serde_json::json!({
            "temperature": 2.0, "top_p": 0.0, "max_tokens": 131072, "seed": -2147483648_i64,
            "frequency_penalty": -2.0, "presence_penalty": 2.0,
        })
    );
    w.cancel_reply(&request).unwrap();
    let mut reset = w.parameter_draft();
    reset.reset();
    assert_eq!(reset.system_prompt, "  只写摘要  ");
    assert_eq!(w.apply_parameters(&draft), Err(ChatError::Stale));
    w.select(first).unwrap();
    assert_eq!(w.apply_parameters(&reset), Err(ChatError::Stale));
    assert!(w.active().system_prompt.is_empty());
    assert_eq!(w.active().parameters, Parameters::default());
    w.select(second).unwrap();
    let mut reset = w.parameter_draft();
    reset.reset();
    w.apply_parameters(&reset).unwrap();
    assert_eq!(
        serde_json::to_value(w.active().parameters).unwrap(),
        serde_json::json!({})
    );
    assert_eq!(w.active().system_prompt, "  只写摘要  ");
}

#[test]
fn parameter_errors_distinguish_fraction_range_nonfinite_and_blank_values() {
    let mut w = workspace();
    let mut draft = w.parameter_draft();
    draft.temperature = "2.1".into();
    draft.top_p = "NaN".into();
    draft.max_tokens = "1.5".into();
    draft.frequency_penalty = "2.01".into();
    draft.presence_penalty = "-2.01".into();
    draft.seed = "Infinity".into();
    let errors = draft.parse().unwrap_err();
    assert_eq!(errors.len(), 6);
    assert_eq!(errors[0].message, "请输入 0 至 2 之间的数值");
    assert_eq!(errors[2].message, "要填整数，比如 4096（不填就是不限）");
    assert_eq!(errors[5].message, "随机种子要填整数");
    assert!(w.apply_parameters(&draft).is_err());
    assert_eq!(w.active().parameters, Parameters::default());
    draft.reset();
    for (tokens, seed) in [("0", "2147483648"), ("131073", "-2147483649")] {
        draft.max_tokens = tokens.into();
        draft.seed = seed.into();
        let errors = draft.parse().unwrap_err();
        assert_eq!(errors[0].message, "请输入 1 至 131072 之间的整数");
        assert_eq!(
            errors[1].message,
            "请输入 -2147483648 至 2147483647 之间的整数"
        );
    }
    draft.max_tokens = " 1 ".into();
    draft.seed = "2147483647".into();
    assert_eq!(draft.parse().unwrap().seed, Some(i32::MAX));
    draft.max_tokens = " ".into();
    draft.seed = "0".into();
    let parsed = draft.parse().unwrap();
    assert_eq!(parsed.seed, Some(0));
    assert_eq!(parsed.max_tokens, None);
}

#[test]
fn phrases_round_trip_per_owner_deduplicate_at_capacity_and_append_without_submitting() {
    let mut w = workspace();
    w.save_phrase("   ").unwrap();
    assert!(w.phrases().is_empty());
    for index in 0..30 {
        w.save_phrase(&format!("  第 {index} 句  ")).unwrap();
    }
    assert_eq!(w.save_phrase("超额"), Err(ChatError::PhraseCapacity));
    w.save_phrase(" 第 1 句 ").unwrap();
    assert_eq!(w.phrases().len(), 30);
    assert_eq!(w.phrases()[0], "第 1 句");
    w.remove_phrase(1).unwrap();
    assert!(!w.phrases().iter().any(|s| s == "第 29 句"));
    w.save_phrase(&format!("{}🙂", "文".repeat(1999))).unwrap();
    assert_eq!(w.phrases()[0], "文".repeat(1999));
    let archive = w.snapshot().unwrap();
    let mut restored = Workspace::restore("solov:7", &archive).unwrap();
    assert_eq!(restored.phrases(), w.phrases());
    assert!(Workspace::new("solov:8", 1).unwrap().phrases().is_empty());
    restored.use_phrase(1, 5).unwrap();
    assert_eq!(restored.active().draft, "第 1 句");
    restored.set_draft(" 原文 \n\n", 6).unwrap();
    restored.use_phrase(1, 7).unwrap();
    assert_eq!(restored.active().draft, " 原文\n第 1 句");
    assert!(restored.active().messages.is_empty());
}

#[test]
fn attachment_decoders_are_strict_bounded_and_handle_cut_character_prefixes() {
    for (bytes, expected) in [
        ("星芒,1\n".as_bytes(), "星芒,1\n"),
        (b"\xef\xbb\xbfabc", "abc"),
        (b"\xff\xfe\x2d\x4e\x87\x65", "中文"),
        (b"\xfe\xff\x4e\x2d\x65\x87", "中文"),
        (b"\xd6\xd0\xce\xc4", "中文"),
    ] {
        assert_eq!(decode_text_bytes(bytes, true).unwrap(), expected);
    }
    assert_eq!(decode_text_bytes(b"ab\xe6\x98", false).unwrap(), "ab");
    assert_eq!(decode_text_bytes(b"ab\xd6", false).unwrap(), "ab");
    assert!(decode_text_bytes(b"\xff\xfe\x2d", true).is_err());
    assert!(decode_text_bytes(b"PK\x03\x04\x00\x00", true).is_err());
    assert!(decode_text_bytes(&vec![b'x'; MAX_FILE_BYTES + 1], true).is_err());
    for valid in ["备注.md", "报表.CSV", "main.py"] {
        assert!(is_text_file_name(valid));
    }
    for invalid in [
        "report.pdf",
        "contract.docx",
        "Makefile",
        ".txt",
        "../x.txt",
    ] {
        assert!(!is_text_file_name(invalid));
    }
}

#[test]
fn attachment_batches_are_atomic_fair_and_never_split_a_surrogate_pair() {
    assert_eq!(share_budget(&[10, 10, 10], 9), vec![3, 3, 3]);
    assert_eq!(share_budget(&[100, 2, 50], 30), vec![14, 2, 14]);
    assert_eq!(share_budget(&[3, 4], 100), vec![3, 4]);
    assert_eq!(share_budget(&[5, 5], 1), vec![0, 1]);
    assert_eq!(clip_units("a😀b", 2), "a");
    assert_eq!(clip_units("a😀b", 3), "a😀");
    let mut w = workspace();
    assert!(
        w.add_text_files(&[source("ok.txt", b"a"), source("bad.txt", b"x\0")])
            .is_err()
    );
    assert!(w.active().draft_files.is_empty());
    w.add_text_files(&[source("used.txt", &vec![b'x'; 29_993])])
        .unwrap();
    assert_eq!(
        w.active().draft_file_room(),
        FileRoom {
            files: 2,
            characters: 7
        }
    );
    let notice = w
        .add_text_files(&[
            source("long.log", b"abcdefghij"),
            source("short.txt", b"12"),
        ])
        .unwrap();
    assert_eq!(notice, "「long.log」太长，只读了前 5 个字。");
    assert_eq!(w.active().draft_files[1].text, "abcde");
    assert!(w.active().draft_files[1].truncated);
    assert_eq!(w.active().draft_files[2].text, "12");
    assert!(!w.active().draft_files[2].truncated);
    assert!(!w.active().draft_file_room().can_pick());
    w.remove_draft_file(1).unwrap();
    let file = TextFileInput {
        name: "partial.log",
        bytes: b"abc",
        complete: false,
    };
    w.add_text_files(&[file]).unwrap();
    assert!(w.active().draft_files[2].truncated);
    assert!(w.add_text_files(&[source("fourth.txt", b"extra")]).is_err());
}
