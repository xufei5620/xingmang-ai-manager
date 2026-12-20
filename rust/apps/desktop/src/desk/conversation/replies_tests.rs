use super::*;

fn reserve(s: &mut Session, text: &str) -> Request {
    s.edit(Action::Draft(text.into())).unwrap();
    s.reserve(false).unwrap()
}

fn update(s: &mut Session, request: &Request, event: Update) -> bool {
    s.update_turn(request.conversation_id(), request.message_id(), event)
}

#[test]
fn cancel_retry_and_late_output_cannot_target_the_wrong_slot() {
    let mut s = super::super::tests::practice();
    let request = reserve(&mut s, "问题");
    let stop = s.pending[&request.conversation_id()].stop.clone();
    assert!(update(
        &mut s,
        &request,
        Update::Text(1, "部分回复".into(), "暂存思考".into())
    ));
    s.stop().unwrap();
    assert!(stop.load(Ordering::Acquire));
    assert!(s.can_retry_reply());
    let before = s.workspace().unwrap();
    assert_eq!(before.active().messages.last().unwrap().text, "部分回复");
    let reopened = Workspace::restore("offline-practice", &before.snapshot().unwrap()).unwrap();
    assert_eq!(reopened.active().messages[1].reasoning, "暂存思考");
    assert!(
        !reopened
            .export_text(reopened.active().id)
            .unwrap()
            .contains("暂存思考")
    );
    s.edit(Action::Draft("新草稿".into())).unwrap();
    let retry = s.reserve(true).unwrap();
    assert!(!update(
        &mut s,
        &request,
        Update::End(Ok(Outcome::Complete))
    ));
    assert!(s.workspace().unwrap().active().is_busy());
    assert!(update(
        &mut s,
        &retry,
        Update::Text(1, "新回复".into(), String::new())
    ));
    assert!(!update(&mut s, &retry, Update::End(Ok(Outcome::Complete))));
    let chat = s.workspace().unwrap().active();
    assert_eq!(chat.messages.len(), 2);
    assert_eq!(chat.messages[1].text, "新回复");
    assert_eq!(chat.draft, "新草稿");
    assert!(!s.can_retry_reply());
}

#[test]
fn send_and_stop_affect_only_the_selected_chat_and_logout_signals_all_workers() {
    let mut s = super::super::tests::practice();
    let first = reserve(&mut s, "第一条");
    s.edit(Action::New).unwrap();
    let second = reserve(&mut s, "第二条");
    let cancel = s.pending[&first.conversation_id()].stop.clone();
    s.set_visible(false);
    assert!(update(
        &mut s,
        &first,
        Update::Text(1, "来自第一条".into(), String::new())
    ));
    s.set_visible(true);
    assert_eq!(s.workspace().unwrap().active().id, second.conversation_id());
    s.stop().unwrap();
    assert!(!cancel.load(Ordering::Acquire));
    s.edit(Action::Select(first.conversation_id())).unwrap();
    assert_eq!(
        s.workspace().unwrap().active().messages[1].text,
        "来自第一条"
    );
    assert!(s.workspace().unwrap().active().is_busy());
    s.stop_all();
    assert!(cancel.load(Ordering::Acquire));
    assert_eq!(s.workspace().unwrap().busy_count(), 0);
    assert!(!update(&mut s, &first, Update::End(Ok(Outcome::Complete))));
}

#[test]
fn untrusted_stream_order_does_not_complete_a_partial_answer() {
    let mut s = super::super::tests::practice();
    let request = reserve(&mut s, "问题");
    assert!(update(
        &mut s,
        &request,
        Update::Text(1, "已收到".into(), String::new())
    ));
    assert!(!update(
        &mut s,
        &request,
        Update::Text(3, "乱序".into(), String::new())
    ));
    let last = &s.workspace().unwrap().active().messages[1];
    assert_eq!(last.status, Status::Error);
    assert_eq!(last.text, "已收到");
    assert!(s.error().unwrap().contains("顺序"));
    assert!(s.can_retry_reply());
    let draft = s.workspace().unwrap().parameter_draft();
    s.edit(Action::ApplyParameters(draft)).unwrap();
    assert!(!s.can_retry_reply());
}

#[test]
fn text_payload_uses_the_original_context_and_validated_parameters() {
    let mut s = super::super::tests::practice();
    let mut draft = s.workspace().unwrap().parameter_draft();
    draft.system_prompt = "系统".into();
    draft.temperature = "0".into();
    draft.max_tokens = "512".into();
    draft.seed = "-12".into();
    s.edit(Action::ApplyParameters(draft)).unwrap();
    let request = reserve(&mut s, "实际提问");
    s.edit(Action::Draft("只留在草稿".into())).unwrap();
    let body = outbound(&request);
    assert_eq!(body.messages.len(), 2);
    assert_eq!(body.messages[0].content, "系统");
    assert_eq!(body.messages[1].content, "实际提问");
    assert_eq!(body.parameters.temperature, Some(0.));
    assert_eq!(body.parameters.max_tokens, Some(512));
    assert_eq!(body.parameters.seed, Some(-12));
}

#[test]
fn both_sample_accounts_discover_models_and_finish_the_real_host_stream_path() {
    use xingmang_account_core::chat_models::Refresh;
    use xingmang_account_service::{Client, Login};
    for (realm, name, group) in [
        (Realm::Xingmang, "preview", "GPT"),
        (Realm::Legacy, "preview@example.test", "Codex_pro"),
    ] {
        let Login::Verified(login) = Client::sample(realm).login(name, "example", true).unwrap()
        else {
            panic!("synthetic login not verified")
        };
        let client = login.chat().unwrap();
        let marker = Arc::new(());
        let mut models = ChatModels::new(client.account());
        let listing = models.begin_refresh(Refresh::Manual).unwrap();
        models.complete_groups(listing, client.groups());
        while models.progress().pending > 0 {
            let batch = models.take_requests();
            assert!(!batch.is_empty());
            for item in batch {
                let data = client.models(item.group()).map(|ids| (item.group(), ids));
                models.complete_models(&item, data);
            }
        }
        let mut s = Session {
            scope: Some(Scope::Account(client.account(), Arc::downgrade(&marker))),
            models: Some(models),
            ..super::super::tests::practice()
        };
        s.choose_model("gpt-5.6-sol").unwrap();
        let request = reserve(&mut s, "示例输入");
        assert_eq!(request.group(), group);
        let stop = s.pending[&request.conversation_id()].stop.clone();
        let (tx, rx) = sync_channel(2);
        let job = request.clone();
        let worker = std::thread::spawn(move || pump(client, job, stop, tx));
        let mut ends = 0;
        for item in rx {
            if !update(&mut s, &request, item) {
                ends += 1;
            }
        }
        worker.join().unwrap();
        assert_eq!(ends, 1);
        let last = &s.workspace().unwrap().active().messages[1];
        assert_eq!(last.status, Status::Complete);
        assert!(last.text.contains("本地演示"));
        assert!(!last.reasoning.is_empty());
        assert!(login.sign_out());
    }
}
