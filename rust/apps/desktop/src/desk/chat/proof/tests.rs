// Built-in TestWindow only. Test builds never mount a host data directory,
// clipboard or connected account client.
use super::*;

fn mount(cx: &mut TestAppContext, width: f32, height: f32) -> (Entity<Desk>, VisualTestContext) {
    cx.update(gpui_kit::init);
    let mut desk = None;
    let window = cx.open_window(size(px(width), px(height)), |w, c| {
        let view = c.new(|c| {
            let mut s = Desk::new(w, c);
            s.entry = Entry::Workspace;
            s.nav.visit(Page::Create);
            s
        });
        desk = Some(view.clone());
        gpui_kit::base::Root::new(view, w, c)
    });
    let mut cx = VisualTestContext::from_window(window.into(), cx);
    cx.update(|w, c| {
        w.activate_window();
        draw(w, c);
        hit("create-chat", w, c).unwrap();
    });
    cx.run_until_parked();
    (desk.unwrap(), cx)
}

fn press(cx: &mut VisualTestContext, id: impl Into<ElementId>) {
    cx.update(|w, c| hit(id, w, c).unwrap());
    cx.run_until_parked();
}

#[gpui::test]
fn narrow_practice_uses_real_editor_events_and_keeps_replies_in_their_thread(
    cx: &mut TestAppContext,
) {
    let (desk, mut view) = mount(cx, 760., 490.);
    press(&mut view, "chat-attach");
    press(&mut view, ("chat-remove-file", 0usize));
    view.simulate_input("草稿🌙");
    view.simulate_keystrokes("shift-enter");
    view.update(|_, c| {
        let chat = workspace(&desk, c).unwrap().active();
        assert_eq!(chat.draft, "草稿🌙\n");
        assert!(chat.messages.is_empty());
    });
    view.simulate_keystrokes("enter");
    let id = view.update(|_, c| {
        let ws = workspace(&desk, c).unwrap();
        assert!(ws.active().is_busy());
        assert_eq!(ws.active().messages.len(), 2);
        assert_eq!(ws.active().messages[0].text, "草稿🌙");
        assert!(ws.active().draft.is_empty());
        ws.active().id
    });
    cx.executor().advance_clock(Duration::from_millis(410));
    view.run_until_parked();
    view.update(|_, c| {
        let reply = workspace(&desk, c)
            .unwrap()
            .active()
            .messages
            .last()
            .unwrap();
        assert_eq!(reply.status, Status::Streaming);
        assert!(!reply.text.is_empty());
    });
    press(&mut view, "chat-stop");
    press(&mut view, "chat-retry");
    press(&mut view, "chat-confirm-retry");
    press(&mut view, "chat-new");
    view.simulate_input("新对话的草稿");
    for _ in 0..3 {
        cx.executor().advance_clock(Duration::from_millis(410));
        view.run_until_parked();
    }
    view.update(|_, c| {
        let ws = workspace(&desk, c).unwrap();
        assert_eq!(ws.active().draft, "新对话的草稿");
        let old = ws.find(id).unwrap();
        assert_eq!(old.messages.len(), 2);
        assert_eq!(old.messages.last().unwrap().status, Status::Complete);
    });
    press(&mut view, "chat-list-toggle");
    press(&mut view, ("chat-select", id as usize));
    press(&mut view, "chat-manage");
    press(&mut view, "chat-delete");
    press(&mut view, "chat-cancel");
    view.update(|_, c| assert_eq!(workspace(&desk, c).unwrap().active().id, id));
    press(&mut view, "chat-manage");
    press(&mut view, "chat-delete");
    press(&mut view, "chat-confirm-delete");
    view.update(|_, c| {
        let ws = workspace(&desk, c).unwrap();
        assert!(ws.find(id).is_none());
        assert_eq!(ws.active().draft, "新对话的草稿");
    });
}

#[gpui::test]
fn wide_practice_restores_drafts_and_never_sends_a_clipped_prompt(cx: &mut TestAppContext) {
    let (desk, mut view) = mount(cx, 1220., 816.);
    let long = format!("{}末尾", "x".repeat(MAX_PROMPT));
    view.update(|w, c| {
        desk.read(c)
            .chat
            .input
            .clone()
            .update(c, |f, c| f.replace_all(long.clone(), w, c))
    });
    view.run_until_parked();
    view.simulate_keystrokes("enter");
    view.update(|_, c| {
        let chat = workspace(&desk, c).unwrap().active();
        assert!(chat.messages.is_empty());
        assert_eq!(chat.draft.len(), long.len());
        assert!(chat.draft == long);
        assert!(!desk.read(c).conversation.can_send());
    });
    press(&mut view, "chat-back");
    press(&mut view, "create-chat");
    view.update(|w, c| {
        let input = desk.read(c).chat.input.clone();
        assert!(input.read(c).value().as_str() == long);
        input.update(c, |f, c| f.replace_all("保存常用语", w, c));
    });
    view.run_until_parked();
    press(&mut view, "chat-phrases");
    press(&mut view, "chat-phrase-save");
    press(&mut view, "chat-sheet-close");
    press(&mut view, "chat-send");
    press(&mut view, "chat-stop");
    press(&mut view, "chat-manage");
    press(&mut view, "chat-rename");
    view.update(|w, c| {
        let Some(Sheet::Rename(_, field)) = &desk.read(c).chat.sheet else {
            panic!("rename")
        };
        field
            .clone()
            .update(c, |f, c| f.replace_all("测试标题", w, c));
    });
    press(&mut view, "chat-rename-save");
    view.update(|_, c| {
        let ws = workspace(&desk, c).unwrap();
        assert_eq!(ws.active().title, "测试标题");
        assert_eq!(ws.phrases(), ["保存常用语"]);
    });
    press(&mut view, "chat-new");
    press(&mut view, "chat-phrases");
    press(&mut view, ("chat-phrase-use", 0usize));
    view.update(|_, c| assert_eq!(workspace(&desk, c).unwrap().active().draft, "保存常用语"));
}
