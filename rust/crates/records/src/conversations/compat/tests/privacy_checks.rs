use super::*;

#[test]
fn redaction_preserves_code_references_but_not_literal_credentials_or_query_parameters() {
    let ordinary = [
        "const token = req.headers.authorization",
        "password: string",
        "api_key = os.environ[\"OPENAI_API_KEY\"]",
        "password = input(\"请输入密码：\")",
        "curl -H \"Authorization: Bearer $TOKEN\" https://example.test/v1/models",
        "secret: ${{ secrets.DEPLOY_KEY }}",
        "client = OpenAI(api_key=api_key)",
        "headers: { Authorization: `Bearer ${token}` }",
        "token: process.env.GITHUB_TOKEN,",
        "password=os.getenv(\"DB_PASSWORD\")",
        "api_key: Optional[str] = None",
        "interface Login { password: string; token?: string; secret: Uint8Array }",
        "token = ''",
        "OPENAI_API_KEY=<YOUR_API_KEY>",
        "export GITHUB_TOKEN=$(gh auth token)",
        "set API_KEY=%OPENAI_API_KEY%",
        "api_key: {{ .Values.apiKey }}",
        "const token = await getAccessToken()",
        "csrf_token = request.cookies.get(\"csrftoken\")",
        "token = document.getElementById(\"token\").value",
    ]
    .join("\n");
    let mut w = workspace();
    w.set_draft(&ordinary, 2).unwrap();
    let request = w.begin_reply(3).unwrap();
    let secret = ["a9Cde", "f45Xyz", "7Ty865"].concat();
    let mixed = format!(
        "api_key=\"{secret}\" password=literal123 token=getToken{secret}() https://example.test/?token=process.env.KEY&page=2"
    );
    w.finish_reply(&request, &mixed, 4).unwrap();
    let w = reopen(&w);
    assert_eq!(w.active().messages[0].text, ordinary);
    assert!(w.export_text(w.active().id).unwrap().contains(&ordinary));
    let saved = &w.active().messages[1].text;
    assert!(
        !saved.contains(&secret)
            && !saved.contains("literal123")
            && !saved.contains("process.env.KEY")
    );
    assert!(saved.contains("&page=2"));
    assert_eq!(&reopen(&w).active().messages[1].text, saved);
}

#[test]
fn originals_are_sanitized_in_all_durable_fields_and_txt_contains_only_display_content() {
    let mut chat = row("first");
    let token = "sk-synthetic-test-value";
    let notice = format!(
        "{} blob:local/private xingmang-asset://image/private data:image/png;base64,QUJDRA==",
        token
    );
    chat["title"] = json!(format!("../报告 | {token}"));
    chat["draft"] = json!(format!("下一句 {notice}"));
    chat["settings"]["systemPrompt"] = json!(format!("独立提示词 {notice}"));
    chat["messages"][0]["content"] = json!(format!("正文 {notice} https://example.test/docs"));
    chat["messages"][1]["reasoning"] = json!(format!("隐藏思考 {notice}"));
    chat["messages"][0]["files"] =
        json!([{"name":format!("file-{token}.txt"),"text":format!("文件正文 {notice}")}]);
    let asset = json!({"assetId":"a".repeat(43),"localUrl":"file:///private-folder/file"});
    chat["draftImages"] = json!([asset]);
    chat["messages"][1]["assets"] = json!([asset]);
    chat["messages"][1]["video"] = json!({"clip":{"url":"file:///private-folder/clip"}});
    let bytes = data(
        &json!({"format":"xingmang-data-transfer","version":1,"settings":{},
        "conversations":[chat],"phrases":[notice]}),
    );
    let mut w = workspace();
    w.import_transfer(&bytes).unwrap();
    let raw = String::from_utf8(w.snapshot().unwrap()).unwrap();
    for value in [
        token,
        "blob:",
        "xingmang-asset:",
        "QUJDRA==",
        "private-folder",
    ] {
        assert!(!raw.contains(value));
    }
    let c = &w.conversations()[0];
    assert!(c.draft_images.is_empty() && c.messages[1].images.is_empty());
    let export = w.conversation_export_job(c.id);
    w.rename(c.id, "稍后改名").unwrap();
    drop(w);
    let result = std::thread::spawn(export).join().unwrap().unwrap();
    assert!(result.file_name.contains("报告") && result.file_name.ends_with(".txt"));
    assert!(!result.file_name.contains(token));
    assert!(!result.file_name.contains(['/', '\\', '|']));
    for key in [
        "正文",
        "附件：file-",
        "https://example.test/docs",
        "图片未随记录迁移",
        "视频未随记录迁移",
    ] {
        assert!(result.text.contains(key));
    }
    for key in [
        "稍后改名",
        "隐藏思考",
        "文件正文",
        "独立提示词",
        "下一句",
        token,
        "private-folder",
    ] {
        assert!(!result.text.contains(key));
    }
    assert_eq!(file_name(" ..  "), "星芒聊天记录.txt");
    assert_eq!(file_name("NUL.name"), "星芒聊天记录.txt");
}

#[test]
fn reasoning_is_limited_session_bound_and_not_an_input_or_a_transcript_field() {
    let mut w = workspace();
    w.set_draft("第一句", 2).unwrap();
    let req = w.begin_reply(3).unwrap();
    w.push_reasoning(&req, "仅用于展开查看 sk-reasoning-fake-secret")
        .unwrap();
    w.push_delta(&req, "部分").unwrap();
    assert_eq!(
        w.push_reasoning(&req, &"x".repeat(MAX_REPLY_BYTES)),
        Err(ChatError::TooLarge)
    );
    let mut reopened = reopen(&w);
    assert_eq!(reopened.push_reasoning(&req, "太晚"), Err(ChatError::Stale));
    let c = reopened.active();
    assert_eq!(c.messages[1].status, Status::Canceled);
    assert!(c.messages[1].reasoning.contains("仅用于展开查看"));
    assert!(!c.messages[1].reasoning.contains("sk-reasoning"));
    w.finish_reply(&req, "正式结论", 4).unwrap();
    assert_eq!(w.push_reasoning(&req, "太晚"), Err(ChatError::Stale));
    assert!(
        !w.export_text(w.active().id)
            .unwrap()
            .contains("仅用于展开查看")
    );
    w.set_draft("第二句", 5).unwrap();
    let next = w.begin_reply(6).unwrap();
    assert!(
        next.messages()
            .iter()
            .all(|m| !m.content.contains("仅用于展开查看"))
    );
    w.cancel_reply(&next).unwrap();
    let mut old: Value = serde_json::from_slice(&w.snapshot().unwrap()).unwrap();
    old["conversations"][0]["messages"][1]
        .as_object_mut()
        .unwrap()
        .remove("reasoning");
    let legacy = Workspace::restore(OWNER, &data(&old)).unwrap();
    assert_eq!(legacy.active().messages[1].reasoning, "");
    old["conversations"][0]["messages"][1]["reasoning"] = json!("x".repeat(MAX_REPLY_BYTES + 1));
    assert!(matches!(
        Workspace::restore(OWNER, &data(&old)),
        Err(ChatError::InvalidHistory)
    ));
}

#[test]
fn oversize_legacy_sources_and_merged_native_snapshots_fail_before_applying_any_change() {
    let huge = vec![0; MAX_TRANSFER_BYTES + 1];
    let mut w = workspace();
    assert_eq!(w.import_transfer(&huge), Err(ChatError::TooLarge));
    let index = data(&json!({"owner":OWNER,"version":3,"conversations":[]}));
    let blob = &huge[..MAX_TRANSFER_BYTES];
    let files = [("a", blob), ("b", blob), ("c", blob), ("d", blob)];
    let source = HistorySources {
        index: Some(&index),
        files: &files,
        ..Default::default()
    };
    assert!(matches!(
        Workspace::load_history(OWNER, source, 1),
        Err(ChatError::TooLarge)
    ));
    drop(huge);
    w.set_draft(&"\0".repeat(MAX_DRAFT_BYTES), 2).unwrap();
    let mut item = row("large");
    item["draft"] = json!("\0".repeat(2 * 1024 * 1024));
    let before = w.active().id;
    assert_eq!(
        w.import_transfer(&transfer(&[item])),
        Err(ChatError::TooLarge)
    );
    assert!(w.conversations().is_empty());
    assert_eq!(w.active().id, before);
    assert_eq!(w.active().draft.len(), MAX_DRAFT_BYTES);
}

#[test]
fn media_notes_do_not_fork_or_erase_a_local_opaque_image_reference() {
    let mut item = row("asset-chat");
    item["messages"][1]["assets"] = json!([{"assetId":"x".repeat(43)}]);
    let old = data(&json!({"owner":OWNER,"version":2,"conversations":[item]}));
    let mut w = Workspace::load_history(
        OWNER,
        HistorySources {
            workspace_v2: Some(&old),
            ..Default::default()
        },
        1,
    )
    .unwrap()
    .workspace;
    assert_eq!(
        w.import_transfer(&transfer(std::slice::from_ref(&item)))
            .unwrap(),
        ImportReport::default()
    );
    append_one(&mut item);
    assert_eq!(w.import_transfer(&transfer(&[item])).unwrap().updated, 1);
    let w = reopen(&w);
    assert_eq!(w.conversations().len(), 1);
    assert_eq!(w.conversations()[0].messages[1].images, ["x".repeat(43)]);
    assert_eq!(w.conversations()[0].messages[1].text, "收到");
    fn append_one(item: &mut Value) {
        item["messages"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":"q-extra","role":"user","content":"后续"}));
    }
}
