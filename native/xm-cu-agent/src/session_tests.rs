//! 一条一条的请求，全接在假桌面上。这里没有一个用例碰得到真的鼠标键盘。

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::{Value, json};

use crate::fake::{FakeControl, FakeDesktop, FakeHands, Shared, World};
use crate::gate::{Gate, MAX_ACTIONS, MAX_RUN_MS};
use crate::protocol::{Failure, Observation, Owner, Payload, Rect, Request, Role, Session, parse_request};
use crate::rules;
use crate::server::Watcher;
use crate::session::Operator;

mod dialogs;

fn world() -> World {
    serde_json::from_value(json!({
        "windows": [{
            "windowId": "1001", "processId": 4200, "processStartedAt": "133700000000000000", "executablePath": "D:\\Inventory\\inventory.exe", "bundleId": null, "signer": "CN=Sample Software Ltd",
            "signatureTrusted": true, "digest": null, "originalName": "inventory.exe", "productName": "进销存", "description": "进销存管理", "companyName": "示例软件",
            "windowClass": "WindowsForms10.Window.8", "title": "出库单 - 进销存", "bounds": { "x": 100, "y": 80, "width": 1200, "height": 800 }, "elevated": false,
        }],
        "foreground": { "windowId": "1001", "processId": 4200 },
        "pictureBytes": 100,
        "controls": [
            { "id": 1, "role": "container", "name": "出库单", "bounds": { "x": 100, "y": 80, "width": 1200, "height": 800 } },
            { "id": 2, "parent": 1, "role": "button", "name": "新增", "bounds": { "x": 120, "y": 100, "width": 80, "height": 30 } },
            { "id": 3, "parent": 1, "role": "edit", "name": "数量", "value": "1", "bounds": { "x": 120, "y": 200, "width": 120, "height": 28 } },
            { "id": 4, "parent": 1, "role": "button", "name": "提交", "bounds": { "x": 300, "y": 600, "width": 80, "height": 30 } },
            { "id": 5, "parent": 1, "role": "button", "name": "付款", "bounds": { "x": 400, "y": 600, "width": 80, "height": 30 } },
            { "id": 6, "parent": 1, "role": "document", "name": "备注", "value": "", "takesLines": true, "bounds": { "x": 120, "y": 300, "width": 400, "height": 200 } },
            { "id": 7, "parent": 1, "role": "cell", "name": "单价", "value": "8", "bounds": { "x": 600, "y": 300, "width": 80, "height": 24 } },
            { "id": 8, "parent": 1, "role": "button", "name": "保存", "enabled": false, "bounds": { "x": 500, "y": 600, "width": 80, "height": 30 } },
            { "id": 9, "parent": 1, "role": "combo-box", "name": "仓库", "value": "一号仓", "bounds": { "x": 700, "y": 200, "width": 120, "height": 28 } },
        ],
    }))
    .unwrap()
}

struct Bench {
    shared: Shared,
    gate: Arc<Gate>,
    operator: Operator<FakeDesktop>,
    time: Arc<AtomicU64>,
    seq: u64,
}

fn target(world: &World) -> Value {
    let window = &world.windows[0];
    let known = rules::identify(&window.executable_path, window.signer.as_deref(), window.signature_trusted, window.digest.as_deref()).unwrap();
    json!({ "windowId": window.window_id, "processId": window.process_id, "processStartedAt": window.process_started_at, "program": known.program, "signer": known.signer, "digest": known.digest })
}

impl Bench {
    fn new(world: World, hands: bool) -> Bench {
        let shared = Shared::new(world);
        let time = Arc::new(AtomicU64::new(1_000));
        let clock = time.clone();
        let hands = hands.then(|| Box::new(FakeHands(shared.clone())) as Box<dyn crate::desktop::Hands>);
        let gate = Arc::new(Gate::new(hands, Box::new(move || clock.load(Ordering::SeqCst))));
        shared.watched_by(Watcher::new(gate.clone()));
        let operator = Operator::new(FakeDesktop(shared.clone()), gate.clone(), false).without_waiting();
        let mut bench = Bench { shared, gate, operator, time, seq: 0 };
        bench.run("hello", false, json!({ "protocol": 1, "hostProcessId": 77 })).unwrap();
        bench
    }

    /// Begun, with the first list of controls at hand.
    fn begun(world: World) -> Bench {
        let mut bench = Bench::new(world, true);
        bench.run("begin", true, json!({ "pauseOnInput": true })).unwrap();
        bench
    }

    fn request(&mut self, op: &str, targeted: bool, params: Value) -> Request {
        self.seq += 1;
        let mut request = json!({ "op": op, "params": params, "seq": self.seq, "id": format!("cu-{}", self.seq), "timeoutMs": 5_000 });
        if targeted {
            request["target"] = target(&world());
        }
        parse_request(request.to_string().as_bytes()).unwrap()
    }

    fn run(&mut self, op: &str, targeted: bool, params: Value) -> Result<Payload, Failure> {
        let request = self.request(op, targeted, params);
        self.gate.open(request.seq);
        self.operator.handle(&request)
    }

    fn tree(&mut self) -> (String, Vec<crate::protocol::Control>) {
        match self.run("inspect_tree", true, json!({ "maxNodes": 800, "maxDepth": 40 })) {
            Ok(Payload::Tree { snapshot_id, nodes, .. }) => (snapshot_id, nodes),
            other => panic!("{other:?}"),
        }
    }

    fn observe(&mut self, at: Value) -> Observation {
        match self.run("observe", true, json!({ "at": at })) {
            Ok(Payload::Observation(seen)) => *seen,
            other => panic!("{other:?}"),
        }
    }

    /// Where a control of this name is in a fresh list.
    fn find(&mut self, name: &str) -> Value {
        let (id, nodes) = self.tree();
        let found = nodes.iter().find(|node| node.name == name).unwrap_or_else(|| panic!("no {name}"));
        json!({ "snapshotId": id, "ref": found.reference })
    }

    fn click(&mut self, name: &str, confirmed: Value) -> Result<Payload, Failure> {
        let at = self.find(name);
        self.run("click", true, json!({ "at": at, "count": 1, "expect": { "role": "button", "name": name }, "confirmed": confirmed }))
    }

    /// Looks first and sends along what button is around it, as the main process does.
    fn click_as_seen(&mut self, at: Value, expected: Value, confirmed: Value) -> Result<Payload, Failure> {
        let around = self.observe(at.clone()).around.map(|around| json!({ "role": around.role, "name": around.name }));
        self.run("click", true, json!({ "at": at, "count": 1, "expect": expected, "around": around, "confirmed": confirmed }))
    }

    fn fill(&mut self, role: &str, name: &str, text: &str, replace: bool) -> Result<Payload, Failure> {
        let at = self.find(name);
        self.run("type_text", true, json!({ "at": at, "text": text, "replace": replace, "expect": { "role": role, "name": name }, "confirmed": null }))
    }

    fn journal(&self) -> Vec<String> {
        self.shared.lock().journal.clone()
    }

    fn change(&self, change: impl FnOnce(&mut World)) {
        change(&mut self.shared.lock());
    }

    fn value(&self, id: u32) -> Option<String> {
        self.shared.lock().control(id).value.clone()
    }
}

fn popup(world: &World) -> crate::protocol::Window {
    crate::protocol::Window { window_id: "1009".into(), title: "提示".into(), window_class: "#32770".into(), bounds: Rect { x: 400, y: 300, width: 400, height: 200 }, ..world.windows[0].clone() }
}

/// All that is written on the dialog, the way the customer is shown it.
fn told(seen: &Observation) -> Option<String> {
    let mut texts: Vec<&str> = Vec::new();
    for line in seen.dialog.as_ref()? {
        if !texts.contains(&line.text.as_str()) {
            texts.push(&line.text);
        }
    }
    Some(texts.join(" "))
}

fn popup_controls(text: &str) -> Vec<FakeControl> {
    serde_json::from_value(json!([
        { "id": 90, "window": "1009", "role": "container", "name": "提示", "bounds": { "x": 400, "y": 300, "width": 400, "height": 200 } },
        { "id": 91, "parent": 90, "window": "1009", "role": "text", "name": text, "bounds": { "x": 420, "y": 340, "width": 300, "height": 20 } },
        { "id": 92, "parent": 90, "window": "1009", "role": "button", "name": "确定", "bounds": { "x": 600, "y": 450, "width": 80, "height": 30 } },
    ]))
    .unwrap()
}

fn stranger() -> Owner {
    Owner { window_id: "5".into(), process_id: 5 }
}

#[test]
fn only_looks_when_it_was_not_given_hands() {
    let mut bench = Bench::new(world(), false);
    assert!(matches!(bench.run("list_windows", false, json!({})), Ok(Payload::Windows { windows }) if windows.len() == 1));
    assert_eq!(bench.run("check_window", true, json!({})), Ok(Payload::WindowCheck { web_page: Some(false) }));
    assert_eq!(bench.run("begin", true, json!({ "pauseOnInput": true })), Err(Failure::BadRequest));
    for (op, params) in [
        ("observe", json!({ "at": null })),
        ("inspect_tree", json!({ "maxNodes": 10, "maxDepth": 5 })),
        ("capture_region", json!({ "maxEdge": 100 })),
        ("scroll", json!({ "at": null, "direction": "down", "amount": 1 })),
    ] {
        assert_eq!(bench.run(op, true, params), Err(Failure::BadRequest), "{op}");
    }
    assert!(bench.journal().is_empty());
}

#[test]
fn reads_nothing_inside_a_window_before_the_customer_agreed() {
    let mut bench = Bench::new(world(), true);
    bench.shared.before(|what, _| assert!(!matches!(what, "root" | "children" | "element_at" | "focused" | "capture" | "refresh"), "{what}"));
    bench.run("list_windows", false, json!({})).unwrap();
    bench.run("check_window", true, json!({})).unwrap();
    assert_eq!(bench.run("observe", true, json!({ "at": null })), Err(Failure::BadRequest));
}

#[test]
fn says_whether_there_is_a_page_and_when_it_cannot_tell() {
    type Change = fn(&mut World);
    let cases: [(Change, Option<bool>); 5] = [
        (|_| {}, Some(false)),
        (|world| world.page = Some(true), Some(true)),
        (|world| world.page = None, None),
        (|world| world.classes = Some(vec!["Pane".into(), "Chrome_RenderWidgetHostHWND".into()]), Some(true)),
        (|world| world.classes = None, None),
    ];
    for (change, expected) in cases {
        let mut bench = Bench::new(world(), false);
        bench.change(change);
        assert_eq!(bench.run("check_window", true, json!({})), Ok(Payload::WindowCheck { web_page: expected }));
    }
    let mut bench = Bench::new(world(), false);
    bench.change(|world| world.windows[0].process_started_at = "1".into());
    assert_eq!(bench.run("check_window", true, json!({})), Err(Failure::TargetChanged));
}

#[test]
fn does_not_begin_when_it_could_not_be_stopped() {
    let mut blind = world();
    blind.can_watch = false;
    let mut bench = Bench::new(blind, true);
    assert_eq!(bench.run("begin", true, json!({ "pauseOnInput": true })), Err(Failure::Internal));
    // Nor when it cannot tell its own program from others.
    let mut lost = world();
    lost.host_directory = None;
    let shared = Shared::new(lost);
    let gate = Arc::new(Gate::new(Some(Box::new(FakeHands(shared.clone()))), Box::new(|| 0)));
    gate.open(1);
    let request = parse_request(br#"{"op":"hello","params":{"protocol":1,"hostProcessId":77},"seq":1,"id":"a","timeoutMs":1}"#).unwrap();
    assert_eq!(Operator::new(FakeDesktop(shared), gate, false).handle(&request), Err(Failure::Internal));
}

#[test]
fn does_not_operate_with_the_rights_of_an_administrator() {
    let shared = Shared::new(world());
    let gate = Arc::new(Gate::new(Some(Box::new(FakeHands(shared.clone()))), Box::new(|| 0)));
    let mut bench = Bench { operator: Operator::new(FakeDesktop(shared.clone()), gate.clone(), true), shared, gate, time: Arc::default(), seq: 0 };
    assert!(matches!(bench.run("hello", false, json!({ "protocol": 1, "hostProcessId": 77 })), Ok(Payload::Hello { elevated: true, .. })));
    assert_eq!(bench.run("begin", true, json!({ "pauseOnInput": true })), Err(Failure::BlockedElevated));
}

#[test]
fn clicks_the_button_it_was_told_to() {
    let mut bench = Bench::begun(world());
    assert_eq!(bench.click("新增", Value::Null), Ok(Payload::Ack));
    assert_eq!(bench.journal(), ["click 新增"]);
    assert!(!bench.shared.lock().holds_anything());
}

#[test]
fn does_not_click_what_the_customer_has_to_do_or_has_not_agreed_to() {
    let mut bench = Bench::begun(world());
    assert_eq!(bench.click("提交", Value::Null), Err(Failure::NeedsConfirmation));
    assert_eq!(bench.click("提交", json!("delete")), Err(Failure::ControlChanged));
    assert_eq!(bench.click("付款", json!("submit")), Err(Failure::BlockedPayment));
    assert_eq!(bench.click("保存", Value::Null), Err(Failure::ControlDisabled));
    assert!(bench.journal().is_empty());
    assert_eq!(bench.click("提交", json!("submit")), Ok(Payload::Ack));
    assert_eq!(bench.journal(), ["click 提交"]);
}

#[test]
fn looks_at_the_button_again_before_it_clicks() {
    type Change = fn(&mut World);
    let cases: [(Change, Failure); 6] = [
        (|world| world.control(2).name = "新增付款单".into(), Failure::ControlChanged),
        (|world| world.control(2).role = Role::Link, Failure::ControlChanged),
        (|world| world.controls.retain(|control| control.id != 2), Failure::OutsideWindow),
        (|world| world.control(2).bounds = None, Failure::OutsideWindow),
        // Something else of the same window lies on top of it.
        (
            |world| {
                world.controls.push(serde_json::from_value(json!({ "id": 20, "parent": 1, "role": "button", "name": "清空", "bounds": { "x": 100, "y": 80, "width": 600, "height": 200 } })).unwrap())
            },
            Failure::TargetCovered,
        ),
        (|world| world.cover = Some((Rect { x: 0, y: 0, width: 400, height: 400 }, stranger())), Failure::TargetCovered),
    ];
    for (index, (change, expected)) in cases.into_iter().enumerate() {
        let mut bench = Bench::begun(world());
        let at = bench.find("新增");
        bench.change(change);
        let answer = bench.run("click", true, json!({ "at": at, "count": 1, "expect": { "role": "button", "name": "新增" }, "confirmed": null }));
        assert_eq!(answer, Err(expected), "{index}");
        assert!(bench.journal().is_empty(), "{index}");
    }
}

fn extra(value: Value) -> FakeControl {
    serde_json::from_value(value).unwrap()
}

/// A long row with something in the middle of it, where a click on the row lands.
fn row_with(role: &str, name: &str) -> World {
    let mut desk = world();
    desk.controls.push(extra(json!({ "id": 40, "parent": 1, "role": "list-item", "name": "订单 20261227-0001 张三 三件", "bounds": { "x": 200, "y": 700, "width": 400, "height": 40 } })));
    desk.controls.push(extra(json!({ "id": 41, "parent": 40, "role": role, "name": name, "bounds": { "x": 360, "y": 705, "width": 80, "height": 30 } })));
    desk
}

const ROW: &str = "订单 20261227-0001 张三 三件";

fn click_row(bench: &mut Bench) -> Result<Payload, Failure> {
    let at = bench.find(ROW);
    bench.run("click", true, json!({ "at": at, "count": 1, "expect": { "role": "list-item", "name": ROW }, "confirmed": null }))
}

/// One more thing, in the middle of number 41 and of nothing else.
fn on_it(role: &str, name: &str) -> FakeControl {
    extra(json!({ "id": 44, "parent": 41, "role": role, "name": name, "bounds": { "x": 390, "y": 710, "width": 20, "height": 20 } }))
}

#[test]
fn does_not_press_something_inside_what_it_was_told_to_click() {
    for (role, name, expected) in [
        ("button", "删除", Err(Failure::TargetCovered)),
        ("button", "", Err(Failure::TargetCovered)),
        ("link", "详情", Err(Failure::TargetCovered)),
        ("menu-item", "更多", Err(Failure::TargetCovered)),
        ("split-button", "导出", Err(Failure::TargetCovered)),
        ("check-box", "加急", Err(Failure::TargetCovered)),
        // Some programs draw their buttons as a piece of text: what it says counts.
        ("text", "删除", Err(Failure::TargetCovered)),
        ("image", "提交", Err(Failure::TargetCovered)),
        ("text", "付款", Err(Failure::BlockedPayment)),
        // Or they paint them altogether, and then the kind says nothing.
        ("custom", "删除", Err(Failure::TargetCovered)),
        ("container", "删除", Err(Failure::TargetCovered)),
        ("custom", "付款", Err(Failure::BlockedPayment)),
        ("container", "付款", Err(Failure::BlockedPayment)),
        // Painted, and nothing says what it is for. A letter of an icon font says nothing either.
        ("image", "", Err(Failure::TargetCovered)),
        ("image", "导出", Err(Failure::TargetCovered)),
        ("custom", "", Err(Failure::TargetCovered)),
        ("custom", "张三", Err(Failure::TargetCovered)),
        ("container", "", Err(Failure::TargetCovered)),
        ("text", "\u{e74d}", Err(Failure::TargetCovered)),
        ("text", "×", Err(Failure::TargetCovered)),
        // Just a part of the row.
        ("text", "张三", Ok(Payload::Ack)),
        ("text", "—", Ok(Payload::Ack)),
        ("cell", "三件", Ok(Payload::Ack)),
        ("image", ROW, Ok(Payload::Ack)),
    ] {
        let mut bench = Bench::begun(row_with(role, name));
        assert_eq!(click_row(&mut bench), expected, "{role} {name}");
        assert_eq!(bench.journal().len(), usize::from(expected.is_ok()), "{role} {name}");
    }
    // A long line counts as data, so nobody asked about what it says. The same words on it are asked about.
    let mut desk = row_with("text", "删除全部已经选中的订单");
    desk.control(40).name = "删除全部已经选中的订单".into();
    let mut bench = Bench::begun(desk);
    let (id, nodes) = bench.tree();
    let at = json!({ "snapshotId": id, "ref": nodes.iter().find(|node| node.role == Role::ListItem).unwrap().reference });
    let click = json!({ "at": at, "count": 1, "expect": { "role": "list-item", "name": "删除全部已经选中的订单" }, "confirmed": null });
    assert_eq!(bench.run("click", true, click), Err(Failure::TargetCovered));
    // What the customer said yes to is what is there.
    let mut desk = world();
    desk.controls.push(extra(json!({ "id": 42, "parent": 4, "role": "text", "name": "提交", "bounds": { "x": 310, "y": 605, "width": 60, "height": 20 } })));
    let mut bench = Bench::begun(desk);
    let at = bench.find("提交");
    let click = json!({ "at": at, "count": 1, "expect": { "role": "button", "name": "提交" }, "confirmed": "submit" });
    assert_eq!(bench.run("click", true, click.clone()), Ok(Payload::Ack));
    bench.change(|world| world.control(42).name = "删除".into());
    let at = bench.find("提交");
    assert_eq!(bench.run("click", true, json!({ "at": at, "count": 1, "expect": { "role": "button", "name": "提交" }, "confirmed": "submit" })), Err(Failure::TargetCovered));
    assert_eq!(bench.journal().len(), 1);
}

#[test]
fn looks_at_everything_between_where_it_lands_and_what_it_was_told_to_click() {
    // Lowest is something harmless; what counts is around it.
    for (role, name, lowest, words, expected) in [
        ("button", "删除", "image", "", Err(Failure::TargetCovered)),
        ("button", "删除", "text", "\u{e74d}", Err(Failure::TargetCovered)),
        ("button", "付款", "image", "", Err(Failure::TargetCovered)),
        ("button", "导出", "text", "导出", Err(Failure::TargetCovered)),
        ("link", "查看", "text", "查看", Err(Failure::TargetCovered)),
        ("container", "删除", "text", "张三", Err(Failure::TargetCovered)),
        ("custom", "付款", "text", "张三", Err(Failure::BlockedPayment)),
        ("custom", "", "text", "张三", Err(Failure::TargetCovered)),
        ("cell", "删除", "text", "张三", Err(Failure::TargetCovered)),
        // Nothing but what holds the words together.
        ("container", "", "text", "张三", Ok(Payload::Ack)),
        ("cell", "张三", "text", "张三", Ok(Payload::Ack)),
    ] {
        let mut desk = row_with(role, name);
        desk.controls.push(on_it(lowest, words));
        let mut bench = Bench::begun(desk);
        assert_eq!(click_row(&mut bench), expected, "{role} {name} > {lowest} {words}");
        assert_eq!(bench.journal().len(), usize::from(expected.is_ok()), "{role} {name} > {lowest} {words}");
    }
    // A button in a button is another button.
    let mut desk = world();
    desk.controls.push(extra(json!({ "id": 60, "parent": 2, "role": "button", "name": "删除", "bounds": { "x": 150, "y": 105, "width": 24, "height": 20 } })));
    desk.controls.push(extra(json!({ "id": 61, "parent": 60, "role": "image", "name": "", "bounds": { "x": 152, "y": 107, "width": 20, "height": 16 } })));
    let mut bench = Bench::begun(desk);
    assert_eq!(bench.click("新增", Value::Null), Err(Failure::TargetCovered));
    // A picture on the button itself is just how it looks.
    bench.change(|world| world.control(60).parent = None);
    bench.change(|world| world.control(61).parent = Some(2));
    bench.change(|world| world.controls.retain(|control| control.id != 60));
    assert_eq!(bench.click("新增", Value::Null), Ok(Payload::Ack));
    assert_eq!(bench.journal().len(), 1);
}

#[test]
fn gives_up_when_it_cannot_tell_what_is_around_the_place() {
    // Too many of them, one in the other.
    for (layers, expected) in [(5, Ok(Payload::Ack)), (40, Err(Failure::TargetCovered))] {
        let mut desk = row_with("container", "");
        for id in 0..layers {
            let parent = if id == 0 { 41 } else { 99 + id };
            desk.controls.push(extra(json!({ "id": 100 + id, "parent": parent, "role": if id + 1 == layers { "text" } else { "container" }, "name": if id + 1 == layers { "张三" } else { "" }, "bounds": { "x": 390, "y": 710, "width": 20, "height": 20 } })));
        }
        let mut bench = Bench::begun(desk);
        assert_eq!(click_row(&mut bench), expected, "{layers}");
        assert_eq!(bench.journal().len(), usize::from(expected.is_ok()));
    }
    // One of them does not answer.
    let mut desk = row_with("container", "");
    desk.controls.push(on_it("text", "张三"));
    let mut bench = Bench::begun(desk);
    let at = bench.find(ROW);
    bench.shared.before(|what, world| {
        if what == "parent" {
            world.control(44).parent = None;
        }
    });
    let answer = bench.run("click", true, json!({ "at": at, "count": 1, "expect": { "role": "list-item", "name": ROW }, "confirmed": null }));
    assert_eq!(answer, Err(Failure::TargetCovered));
    assert!(bench.journal().is_empty());
}

#[test]
fn takes_the_words_on_a_button_for_its_own_name() {
    let delete = "确定要删除这 3 条记录吗？";
    for (asked, button, confirmed) in [(delete, "确定", "delete"), (delete, "是", "delete"), (delete, "确定删除", "delete"), ("第一步", "确定", "submit"), ("退出前要保存吗？", "不保存", "delete")]
    {
        // With no words on it, with its own, and with others.
        for (words, expected) in [(None, Ok(Payload::Ack)), (Some(button), Ok(Payload::Ack)), (Some("付款"), Err(Failure::BlockedPayment)), (Some("立即提交"), Err(Failure::TargetCovered))] {
            // It is the same kind of thing the customer said yes to.
            if words == Some("立即提交") && confirmed == "submit" {
                continue;
            }
            let mut desk = asking(asked);
            desk.control(92).name = button.into();
            if let Some(words) = words {
                desk.controls.push(extra(json!({ "id": 94, "parent": 92, "window": "1009", "role": "text", "name": words, "bounds": { "x": 620, "y": 455, "width": 40, "height": 20 } })));
            }
            let mut bench = Bench::begun(desk);
            let (id, nodes) = bench.tree();
            let at = json!({ "snapshotId": id, "ref": nodes.iter().find(|node| node.name == button && node.role == Role::Button).unwrap().reference });
            let answer = bench.run("click", true, json!({ "at": at, "count": 1, "expect": { "role": "button", "name": button }, "confirmed": confirmed }));
            assert_eq!(answer, expected, "{asked} {button} {words:?}");
        }
    }
    // Other words that say the same thing were nodded to with it.
    let mut desk = row_with("button", "删除");
    desk.controls.push(on_it("text", "删除此单"));
    for (confirmed, expected) in [("delete", Ok(Payload::Ack)), ("submit", Err(Failure::ControlChanged))] {
        assert_eq!(click_the(&mut Bench::begun(desk.clone()), Role::Button, false, json!(confirmed)), expected);
    }
    // The same for something that is painted altogether.
    let mut desk = asking(delete);
    desk.control(92).role = Role::Custom;
    desk.controls.push(extra(json!({ "id": 94, "parent": 92, "window": "1009", "role": "text", "name": "确定", "bounds": { "x": 620, "y": 455, "width": 40, "height": 20 } })));
    let mut bench = Bench::begun(desk);
    let (id, nodes) = bench.tree();
    let at = json!({ "snapshotId": id, "ref": nodes.iter().find(|node| node.name == "确定" && node.role == Role::Custom).unwrap().reference });
    assert_eq!(bench.run("click", true, json!({ "at": at, "count": 1, "expect": { "role": "custom", "name": "确定" }, "confirmed": "delete" })), Ok(Payload::Ack));
    let mut desk = world();
    desk.controls.push(extra(json!({ "id": 40, "parent": 1, "role": "custom", "name": "付款", "bounds": { "x": 200, "y": 700, "width": 400, "height": 40 } })));
    desk.controls.push(extra(json!({ "id": 41, "parent": 40, "role": "text", "name": "付款", "bounds": { "x": 360, "y": 705, "width": 80, "height": 30 } })));
    let mut bench = Bench::begun(desk);
    let (id, nodes) = bench.tree();
    let at = json!({ "snapshotId": id, "ref": nodes.iter().find(|node| node.role == Role::Custom).unwrap().reference });
    assert_eq!(bench.run("click", true, json!({ "at": at, "count": 1, "expect": { "role": "custom", "name": "付款" }, "confirmed": "unrecognized" })), Err(Failure::BlockedPayment));
    assert!(bench.journal().is_empty());
}

/// Clicks the only thing of this kind, by its number or by where it is on a picture.
fn click_the(bench: &mut Bench, role: Role, by_picture: bool, confirmed: Value) -> Result<Payload, Failure> {
    let (id, nodes) = bench.tree();
    let node = nodes.iter().find(|node| node.role == role && node.bounds.is_some_and(|bounds| bounds.y >= 690)).unwrap().clone();
    let at = if by_picture {
        let bounds = node.bounds.unwrap();
        json!({ "snapshotId": take_picture(bench), "x": (bounds.x + bounds.width / 2 - 100) / 2, "y": (bounds.y + bounds.height / 2 - 80) / 2 })
    } else {
        json!({ "snapshotId": id, "ref": node.reference })
    };
    bench.click_as_seen(at, json!({ "role": role, "name": node.name }), confirmed)
}

#[test]
fn judges_something_painted_by_what_it_calls_itself() {
    let paid = Err(Failure::BlockedPayment);
    for (name, confirmed, expected) in [
        ("付款", json!(null), paid.clone()),
        ("付款", json!("unrecognized"), paid.clone()),
        ("付款", json!("submit"), paid.clone()),
        ("删除", json!(null), Err(Failure::NeedsConfirmation)),
        ("删除", json!("unrecognized"), Err(Failure::ControlChanged)),
        ("删除", json!("delete"), Ok(Payload::Ack)),
        ("提交", json!("unrecognized"), Err(Failure::ControlChanged)),
        ("提交", json!("submit"), Ok(Payload::Ack)),
        // A harmless name says nothing about what is painted in the middle of it.
        ("保存", json!(null), Err(Failure::NeedsConfirmation)),
        ("保存", json!("unrecognized"), Ok(Payload::Ack)),
    ] {
        for role in [Role::Custom, Role::Container] {
            for by_picture in [false, true] {
                let mut desk = world();
                desk.controls.push(FakeControl { role, ..extra(json!({ "id": 40, "parent": 1, "role": "custom", "name": name, "bounds": { "x": 200, "y": 700, "width": 400, "height": 40 } })) });
                let mut bench = Bench::begun(desk);
                assert_eq!(click_the(&mut bench, role, by_picture, confirmed.clone()), expected, "{role:?} {name} {confirmed} {by_picture}");
                assert_eq!(bench.journal().len(), usize::from(expected.is_ok()), "{role:?} {name} {confirmed} {by_picture}");
            }
        }
    }
}

#[test]
fn does_not_press_something_painted_by_the_picture_on_it() {
    let nod = || json!("unrecognized");
    // What is around the picture, from the outside in.
    for (around, expected) in [
        (vec![("custom", "付款")], Err(Failure::BlockedPayment)),
        (vec![("custom", "删除")], Err(Failure::ControlChanged)),
        (vec![("custom", "付款"), ("text", "816.00")], Err(Failure::BlockedPayment)),
        (vec![("button", "付款"), ("custom", "")], Err(Failure::BlockedPayment)),
        (vec![("button", "付款"), ("container", "")], Err(Failure::BlockedPayment)),
        (vec![("button", "删除"), ("custom", "图标")], Err(Failure::ControlChanged)),
        (vec![("custom", "图标")], Ok(Payload::Ack)),
        // Something else in between, and it is the page rather than the button.
        (vec![("custom", "付款单"), ("list-item", "")], Ok(Payload::Ack)),
    ] {
        for by_picture in [false, true] {
            let mut desk = world();
            let mut parent = 1;
            for (index, (role, name)) in around.iter().chain(&[("image", "")]).enumerate() {
                let (id, inset) = (40 + index as u32, 10 * index as i32);
                desk.controls.push(extra(json!({ "id": id, "parent": parent, "role": role, "name": name, "bounds": { "x": 200 + inset, "y": 700, "width": 400 - 2 * inset, "height": 40 } })));
                parent = id;
            }
            let mut bench = Bench::begun(desk);
            assert_eq!(click_the(&mut bench, Role::Image, by_picture, nod()), expected, "{around:?} {by_picture}");
            assert_eq!(bench.journal().len(), usize::from(expected.is_ok()), "{around:?} {by_picture}");
        }
    }
}

/// Clicks a place on a fresh picture, given by where it is on the screen.
fn click_there(bench: &mut Bench, (x, y): (i32, i32), expected: Value, confirmed: Value) -> Result<Payload, Failure> {
    let at = json!({ "snapshotId": take_picture(bench), "x": (x - 100) / 2, "y": (y - 80) / 2 });
    bench.click_as_seen(at, expected, confirmed)
}

/// Things one in the other, from the outside in, where nothing else is.
fn nested(layers: &[(&str, &str, [i32; 4])]) -> World {
    let mut desk = world();
    let mut parent = 1;
    for (id, (role, name, [x, y, width, height])) in (40..).zip(layers) {
        desk.controls.push(extra(json!({ "id": id, "parent": parent, "role": role, "name": name, "bounds": { "x": x, "y": y, "width": width, "height": height } })));
        parent = id;
    }
    desk
}

const PAGE: [i32; 4] = [110, 690, 1_000, 180];
const BUTTON: [i32; 4] = [300, 740, 100, 40];
const ON_IT: [i32; 4] = [338, 750, 24, 20];
const PAYS: Result<Payload, Failure> = Err(Failure::BlockedPayment);
const ASKS: Result<Payload, Failure> = Err(Failure::NeedsConfirmation);

#[test]
fn does_not_take_the_title_of_the_window_for_the_name_of_a_button() {
    let blank = (900, 500);
    for title in ["销售出库单", "付款单", "采购下单", "回收站", "提交申请", "删除记录"] {
        for role in [Role::Container, Role::Custom] {
            let mut desk = world();
            desk.control(1).name = title.into();
            desk.control(1).role = role;
            let nameless = json!({ "role": role, "name": "" });
            for (confirmed, expected) in
                [(json!(null), ASKS), (json!("submit"), Err(Failure::ControlChanged)), (json!("delete"), Err(Failure::ControlChanged)), (json!("unrecognized"), Ok(Payload::Ack))]
            {
                let mut bench = Bench::begun(desk.clone());
                assert_eq!(click_there(&mut bench, blank, nameless.clone(), confirmed.clone()), expected, "{title} {role:?} {confirmed}");
                assert_eq!(bench.journal().len(), usize::from(expected.is_ok()), "{title} {role:?} {confirmed}");
            }
            // Nor is it a thing to click that goes by that name.
            let mut bench = Bench::begun(desk.clone());
            assert!(bench.tree().1.iter().all(|node| node.name != title), "{title} {role:?}");
            // The same when the cursor is on the window as a whole.
            desk.focused = Some(1);
            let mut bench = Bench::begun(desk.clone());
            bench.tree();
            assert_eq!(bench.observe(Value::Null).focused.map(|focused| focused.name), Some(String::new()));
            let enter = |confirmed: Value| json!({ "keys": "enter", "expect": nameless, "confirmed": confirmed });
            assert_eq!(bench.run("hotkey", true, enter(json!(null))), ASKS, "{title} {role:?}");
            assert_eq!(bench.run("hotkey", true, enter(json!("unrecognized"))), Ok(Payload::Ack), "{title} {role:?}");
            // Or around a picture that lies right on it.
            desk.controls.push(extra(json!({ "id": 40, "parent": 1, "role": "image", "name": "", "bounds": { "x": 890, "y": 490, "width": 20, "height": 20 } })));
            let mut bench = Bench::begun(desk);
            assert_eq!(click_there(&mut bench, blank, json!({ "role": "image", "name": "" }), json!("unrecognized")), Ok(Payload::Ack), "{title} {role:?}");
        }
    }
    // A small window in front may be nothing but one large button.
    for (name, expected) in [("付款", PAYS), ("删除", ASKS), ("提示", ASKS)] {
        let mut desk = asking("第一步");
        desk.control(90).name = name.into();
        let mut bench = Bench::begun(desk);
        assert_eq!(click_there(&mut bench, (430, 400), json!({ "role": "container", "name": name }), json!(null)), expected, "{name}");
        assert!(bench.tree().1.iter().any(|node| node.name == name));
    }
}

#[test]
fn takes_a_dialog_that_is_the_window_itself_by_what_it_says() {
    let blank = (900, 500);
    let dialog = |title: &str, words: &str| {
        let mut desk = world();
        desk.windows[0].window_class = "#32770".into();
        desk.windows[0].title = title.into();
        desk.control(1).name = title.into();
        desk.controls.push(extra(json!({ "id": 40, "parent": 1, "role": "text", "name": words, "bounds": { "x": 120, "y": 700, "width": 300, "height": 20 } })));
        desk
    };
    for (title, words, confirmed, expected) in [
        ("确认付款 ¥816.00", "请核对", json!(null), PAYS),
        ("确认付款 ¥816.00", "请核对", json!("unrecognized"), PAYS),
        ("提示", "确认付款 ¥816.00？", json!("unrecognized"), PAYS),
        ("提示", "确定要删除这 3 条记录吗？", json!(null), ASKS),
        ("提示", "确定要删除这 3 条记录吗？", json!("unrecognized"), Err(Failure::ControlChanged)),
        ("提示", "确定要删除这 3 条记录吗？", json!("delete"), Ok(Payload::Ack)),
        ("提示", "处理好了", json!("unrecognized"), Ok(Payload::Ack)),
    ] {
        let mut bench = Bench::begun(dialog(title, words));
        assert_eq!(click_there(&mut bench, blank, json!({ "role": "container", "name": title }), confirmed.clone()), expected, "{title} {words} {confirmed}");
        assert_eq!(bench.journal().len(), usize::from(expected.is_ok()), "{title} {words} {confirmed}");
        assert!(bench.tree().1.iter().any(|node| node.name == title));
    }
}

#[test]
fn turns_back_from_words_that_only_say_how_it_stands() {
    let turned = Err(Failure::TargetCovered);
    for (words, expected) in [
        ("已付款", turned.clone()),
        ("未付款", turned.clone()),
        ("待付款", turned.clone()),
        ("尚未付款", turned.clone()),
        ("已付款 ¥816.00", turned.clone()),
        ("付款状态", turned.clone()),
        ("部分付款", turned.clone()),
        ("付款中", turned.clone()),
        ("付款完成", turned.clone()),
        ("付款时间 2026-12-27", turned.clone()),
        ("待发货", turned.clone()),
        ("已付款，已审核", turned.clone()),
        ("已审核", turned.clone()),
        ("已提交", turned.clone()),
        ("未删除", turned.clone()),
        // What really pays stays with the customer, also next to such words.
        ("付款", PAYS),
        ("去付款", PAYS),
        ("立即支付", PAYS),
        ("付 ¥816", PAYS),
        ("未付款 去付款", PAYS),
        ("未付款，立即支付", PAYS),
        ("已付款付款", PAYS),
        ("部分付款 付款", PAYS),
        ("付款中，去支付", PAYS),
        ("付款中心", PAYS),
    ] {
        for role in ["text", "container", "custom", "cell", "list-item"] {
            let mut bench = Bench::begun(row_with(role, words));
            assert_eq!(click_row(&mut bench), expected, "{role} {words}");
            assert!(bench.journal().is_empty(), "{role} {words}");
        }
        // Told to click the thing itself, it does not either, unless it has nothing to do with paying and the customer nodded to those very words.
        let pays = ["付款", "支付", "付 "].iter().any(|word| words.contains(word)) && words != "未发货";
        for role in ["text", "list-item", "cell"] {
            for (confirmed, expected) in [(json!(null), ASKS), (json!("submit"), Err(Failure::ControlChanged)), (json!("unrecognized"), Ok(Payload::Ack))] {
                let mut bench = Bench::begun(row_with(role, words));
                let (id, nodes) = bench.tree();
                let node = nodes.iter().find(|node| node.name == words && node.bounds.is_some_and(|bounds| bounds.y >= 690)).unwrap();
                let at = json!({ "snapshotId": id, "ref": node.reference });
                let answer = bench.click_as_seen(at, json!({ "role": role, "name": words }), confirmed.clone());
                assert_eq!(answer, if pays { PAYS } else { expected }, "{role} {words} {confirmed}");
                assert_eq!(bench.journal().len(), usize::from(answer.is_ok()), "{role} {words} {confirmed}");
            }
        }
    }
    // An entry on the left with its words in it is asked about once, as those words.
    for (inside, confirmed, expected) in
        [("待审核", "unrecognized", Ok(Payload::Ack)), ("已提交", "unrecognized", turned.clone()), ("待付款", "unrecognized", turned.clone()), ("审核", "unrecognized", turned.clone())]
    {
        let mut desk = row_with("text", inside);
        desk.control(40).name = "待审核".into();
        let mut bench = Bench::begun(desk);
        let (id, nodes) = bench.tree();
        let at = json!({ "snapshotId": id, "ref": nodes.iter().find(|node| node.role == Role::ListItem).unwrap().reference });
        assert_eq!(bench.run("click", true, json!({ "at": at, "count": 1, "expect": { "role": "list-item", "name": "待审核" }, "confirmed": confirmed })), expected, "{inside}");
    }
    // It is only in a row that they are how it stands. A button that says so is still a button.
    let mut desk = world();
    desk.controls.push(extra(json!({ "id": 42, "parent": 2, "role": "text", "name": "未付款", "bounds": { "x": 130, "y": 105, "width": 60, "height": 20 } })));
    assert_eq!(Bench::begun(desk).click("新增", Value::Null), PAYS);
}

#[test]
fn does_not_take_the_box_around_cancel_for_the_answer() {
    let boxed = |asked: &str, kind: &str, name: &str, inside: (&str, &str)| {
        let mut desk = asking(asked);
        desk.controls.push(extra(json!({ "id": 95, "parent": 90, "window": "1009", "role": kind, "name": name, "bounds": { "x": 420, "y": 400, "width": 90, "height": 32 } })));
        desk.controls.push(extra(json!({ "id": 96, "parent": 95, "window": "1009", "role": inside.0, "name": inside.1, "bounds": { "x": 446, "y": 406, "width": 40, "height": 20 } })));
        desk
    };
    let (deleting, paying) = ("确定要删除这 3 条记录吗？", "确认付款 ¥816.00？");
    let pays = [PAYS, PAYS, PAYS];
    let deletes = [Err(Failure::ControlChanged), Ok(Payload::Ack), Err(Failure::ControlChanged)];
    let unclear = [Ok(Payload::Ack), Err(Failure::ControlChanged), Err(Failure::ControlChanged)];
    for (asked, asks) in [(deleting, &deletes), (paying, &pays)] {
        for kind in ["container", "custom"] {
            for (name, inside, expected) in [
                // The box says nothing, so the words in it are the button, and they were judged with the dialog already.
                ("Panel1", ("text", "取消"), &unclear),
                ("主面板", ("text", "取消"), &unclear),
                ("按钮区", ("custom", "取消"), &unclear),
                ("Panel1", ("text", "确定"), asks),
                ("Panel1", ("text", "就这么办"), asks),
                ("Panel1", ("text", "816.00"), asks),
                // Nothing readable inside: there is only the box to go by.
                ("Panel1", ("image", ""), asks),
                ("Panel1", ("text", " "), asks),
                // What a picture is called is not written on it.
                ("就这么办", ("image", "保存"), asks),
                ("就这么办", ("image", "关闭"), asks),
                ("Panel1", ("image", "取消"), asks),
                ("Panel1", ("image", "删除"), if asked == paying { asks } else { &deletes }),
                // The box says it itself.
                ("确定", ("text", "取消"), asks),
                ("提交", ("image", ""), asks),
                ("删除", ("text", "取消"), &deletes),
                ("付款", ("text", "取消"), &pays),
                ("去付款", ("custom", "取消"), &pays),
            ] {
                for (confirmed, expected) in ["unrecognized", "delete", "submit"].into_iter().zip(expected) {
                    let mut bench = Bench::begun(boxed(asked, kind, name, inside));
                    let answer = click_there(&mut bench, (466, 416), json!({ "role": inside.0, "name": inside.1 }), json!(confirmed));
                    assert_eq!(&answer, expected, "{asked} {kind} {name} > {inside:?} {confirmed}");
                    assert_eq!(bench.journal().len(), usize::from(expected.is_ok()));
                }
            }
        }
        // A real button is a button, whatever it is called.
        let mut bench = Bench::begun(boxed(asked, "button", "Panel1", ("text", "取消")));
        assert_eq!(click_there(&mut bench, (466, 416), json!({ "role": "text", "name": "取消" }), json!("delete")), asks[1]);
    }
}

#[test]
fn looks_at_the_button_around_again_before_it_clicks() {
    let desk = || nested(&[("button", "删除", BUTTON), ("image", "", ON_IT)]);
    let around = |role: &str, name: &str| json!({ "role": role, "name": name });
    let same = around("button", "删除");
    type Change = fn(&mut World);
    let swap: Change = |world| {
        world.controls.retain(|control| control.id < 40);
        world.controls.push(extra(json!({ "id": 50, "parent": 1, "role": "button", "name": "删除全部", "bounds": { "x": 280, "y": 730, "width": 140, "height": 60 } })));
        world.controls.push(extra(json!({ "id": 51, "parent": 50, "role": "image", "name": "", "bounds": { "x": 338, "y": 750, "width": 24, "height": 20 } })));
    };
    let click =
        |bench: &mut Bench, at: &Value, around: &Value| bench.run("click", true, json!({ "at": at, "count": 1, "expect": { "role": "image", "name": "" }, "around": around, "confirmed": "delete" }));
    for by_picture in [false, true] {
        let place = |bench: &mut Bench| {
            if by_picture {
                let at = json!({ "snapshotId": take_picture(bench), "x": 125, "y": 340 });
                bench.observe(at.clone());
                return at;
            }
            let (id, nodes) = bench.tree();
            json!({ "snapshotId": id, "ref": nodes.iter().find(|node| node.role == Role::Image).unwrap().reference })
        };
        // Another name, another kind, nothing where something was.
        for expected in [around("button", "删除全部"), around("link", "删除"), Value::Null] {
            let mut bench = Bench::begun(desk());
            let at = place(&mut bench);
            assert_eq!(click(&mut bench, &at, &expected), Err(Failure::ControlChanged), "{expected}");
            assert!(bench.journal().is_empty());
        }
        // One that says nothing grave, one that pays, nothing where something was, and something where nothing was.
        let export = [("button", "导出", BUTTON), ("image", "", ON_IT)];
        let pay = [("button", "付款", BUTTON), ("image", "", ON_IT)];
        for (now, was, confirmed) in [
            (&export[..], &same, "delete"),
            (&export, &around("button", "归档"), "unrecognized"),
            (&pay, &same, "delete"),
            (&export[1..], &around("button", "导出"), "unrecognized"),
            (&export, &Value::Null, "unrecognized"),
        ] {
            let mut bench = Bench::begun(nested(now));
            let at = place(&mut bench);
            let answer = bench.run("click", true, json!({ "at": at, "count": 1, "expect": { "role": "image", "name": "" }, "around": was, "confirmed": confirmed }));
            assert_eq!(answer, Err(Failure::ControlChanged), "{now:?} {was}");
            assert!(bench.journal().is_empty());
        }
        // It changed after the look, or at the very end, when everything else has been looked at.
        for (moment, count) in [("popup", 1), ("element_at", if by_picture { 2 } else { 1 }), ("session", 1)] {
            for change in [(|world| world.control(40).name = "删除全部".into()) as Change, swap] {
                let mut bench = Bench::begun(desk());
                let at = place(&mut bench);
                let mut seen = 0;
                bench.shared.before(move |what, world| {
                    if what == moment {
                        seen += 1;
                        if seen == count {
                            change(world);
                        }
                    }
                });
                assert!(matches!(click(&mut bench, &at, &same), Err(Failure::ControlChanged | Failure::ControlGone | Failure::OutsideWindow | Failure::TargetCovered)), "{by_picture} {moment}");
                assert!(bench.journal().is_empty(), "{by_picture} {moment}");
            }
        }
        let mut bench = Bench::begun(desk());
        let at = place(&mut bench);
        assert_eq!(click(&mut bench, &at, &same), Ok(Payload::Ack));
        assert_eq!(bench.journal().len(), 1);
    }
}

#[test]
fn goes_into_the_boxes_and_rows_of_a_page_that_is_painted_altogether() {
    for page in ["付款单", "提交申请", "删除记录"] {
        for role in ["edit", "document", "list-item", "data-item", "cell", "tree-item", "tab", "header", "check-box", "radio-button", "combo-box"] {
            for between in [false, true] {
                for by_picture in [false, true] {
                    let mut layers = vec![("custom", page, PAGE), ("container", "", [120, 700, 900, 160]), (role, "备注", [300, 740, 200, 24])];
                    if !between {
                        layers.remove(1);
                    }
                    let mut bench = Bench::begun(nested(&layers));
                    assert_eq!(click_the(&mut bench, serde_json::from_value(json!(role)).unwrap(), by_picture, json!(null)), Ok(Payload::Ack), "{page} {role} {between} {by_picture}");
                }
            }
        }
        // What is written or painted on it is another matter: there the page may be all there is to go by.
        for (role, name) in [("text", "新增"), ("image", ""), ("custom", ""), ("container", "")] {
            let mut bench = Bench::begun(nested(&[("custom", page, PAGE), (role, name, ON_IT)]));
            assert_eq!(click_there(&mut bench, (350, 760), json!({ "role": role, "name": name }), json!(null)), if page == "付款单" { PAYS } else { ASKS }, "{page} {role}");
        }
    }
    // A real button around it counts for all of them.
    for role in ["edit", "document", "list-item", "cell", "tree-item", "text", "image"] {
        let mut bench = Bench::begun(nested(&[("button", "付款", PAGE), ("custom", "", PAGE), (role, "备注", ON_IT)]));
        assert_eq!(click_there(&mut bench, (350, 760), json!({ "role": role, "name": "备注" }), json!("unrecognized")), PAYS, "{role}");
    }
}

#[test]
fn takes_a_box_hardly_larger_than_what_is_in_it_for_the_button() {
    let nod = |bench: &mut Bench, (role, name): (&str, &str), confirmed: &str| click_there(bench, (350, 760), json!({ "role": role, "name": name }), json!(confirmed));
    for inside in [("image", ""), ("text", "816.00"), ("custom", ""), ("container", "")] {
        for between in [vec![], vec![("container", "", BUTTON)], vec![("custom", "", [302, 742, 96, 36])]] {
            let desk = |name, size| nested(&[&[("container", name, size)], between.as_slice(), &[(inside.0, inside.1, ON_IT)]].concat());
            let told = format!("{inside:?} {between:?}");
            assert_eq!(nod(&mut Bench::begun(desk("付款", BUTTON)), inside, "unrecognized"), PAYS, "{told}");
            for (name, kind) in [("删除", "delete"), ("提交", "submit")] {
                assert_eq!(nod(&mut Bench::begun(desk(name, BUTTON)), inside, "unrecognized"), Err(Failure::ControlChanged), "{name} {told}");
                assert_eq!(nod(&mut Bench::begun(desk(name, BUTTON)), inside, kind), Ok(Payload::Ack), "{name} {told}");
            }
            // As large as a page, or a bar right across it: that is where things are, not what they do.
            for size in [PAGE, [110, 740, 1_000, 40], [300, 690, 200, 170], [300, 700, 140, 120]] {
                assert_eq!(nod(&mut Bench::begun(desk("付款单", size)), inside, "unrecognized"), Ok(Payload::Ack), "{size:?} {told}");
            }
        }
    }
    // One that says nothing about where it is may be anything.
    let mut desk = nested(&[("container", "付款", BUTTON), ("image", "", ON_IT)]);
    desk.control(40).bounds = None;
    assert_eq!(nod(&mut Bench::begun(desk), ("image", ""), "unrecognized"), Ok(Payload::Ack));
    // Behind a small box there may still be a page, and there may be a button that is painted.
    for (size, expected) in [(PAGE, Ok(Payload::Ack)), (BUTTON, PAYS)] {
        let mut bench = Bench::begun(nested(&[("custom", "付款单", size), ("container", "", [302, 742, 96, 36]), ("image", "", ON_IT)]));
        assert_eq!(nod(&mut bench, ("image", ""), "unrecognized"), expected, "{size:?}");
    }
    // Something large that fills a page is not the picture on a button either.
    let mut bench = Bench::begun(nested(&[("container", "付款单", PAGE), ("custom", "", [120, 700, 980, 160])]));
    assert_eq!(nod(&mut bench, ("custom", ""), "unrecognized"), Ok(Payload::Ack));
    // Boxes to fill and rows to pick stay what they are.
    for role in ["edit", "list-item", "cell", "tree-item"] {
        let mut bench = Bench::begun(nested(&[("container", "付款", BUTTON), (role, "备注", ON_IT)]));
        assert_eq!(click_there(&mut bench, (350, 760), json!({ "role": role, "name": "备注" }), json!(null)), Ok(Payload::Ack), "{role}");
    }
}

#[test]
fn tells_of_the_button_around_what_is_pointed_at() {
    let shown = |desk: World, confirmed: &str| {
        let mut bench = Bench::begun(desk);
        let at = json!({ "snapshotId": take_picture(&mut bench), "x": 125, "y": 340 });
        let seen = bench.observe(at.clone());
        let words = seen.dialog.as_deref().map(rules::dialog::Words::of);
        let act = rules::Act::Click {
            control: seen.control.as_ref(),
            around: seen.around.as_ref(),
            around_unread: seen.around_unread,
            count: 1,
            dialog: rules::Dialog { words: words.as_ref(), unread: seen.dialog_unread, inside: seen.control_in_dialog, title_bar: seen.control_in_title_bar },
        };
        let judged = rules::check_confirmation(rules::classify(&act), None).err();
        // What is judged there is what is judged here, and the nod it asks for is the one that opens it.
        let around = seen.around.as_ref().map(|around| json!({ "role": around.role, "name": around.name }));
        let click = |confirmed: Value| json!({ "at": at, "count": 1, "expect": { "role": seen.control.as_ref().unwrap().role, "name": seen.control.as_ref().unwrap().name }, "around": around, "confirmed": confirmed });
        assert_eq!(bench.run("click", true, click(json!(null))).err(), judged);
        assert_eq!(bench.run("click", true, click(json!(confirmed))), Ok(Payload::Ack), "{:?}", seen.around);
        seen.around.map(|around| (around.role, around.name))
    };
    let button = |name: &str| Some((Role::Button, name.to_string()));
    assert_eq!(shown(nested(&[("button", "删除", BUTTON), ("image", "", ON_IT)]), "delete"), button("删除"));
    assert_eq!(shown(nested(&[("button", "删除", BUTTON), ("text", "提交", ON_IT)]), "delete"), button("删除"));
    // The gravest of them, whichever comes first.
    assert_eq!(shown(nested(&[("button", "删除", PAGE), ("custom", "提交", BUTTON), ("text", "816.00", ON_IT)]), "delete"), button("删除"));
    assert_eq!(shown(nested(&[("button", "提交", PAGE), ("custom", "删除", BUTTON), ("text", "816.00", ON_IT)]), "delete"), Some((Role::Custom, "删除".to_string())));
    // Not what is around the button.
    assert_eq!(shown(nested(&[("custom", "删除", PAGE), ("button", "提交", BUTTON), ("image", "", ON_IT)]), "submit"), button("提交"));
    assert_eq!(shown(nested(&[("menu-item", "删除记录", PAGE), ("menu-item", "提交", BUTTON), ("image", "", ON_IT)]), "submit"), Some((Role::MenuItem, "提交".to_string())));
    // The innermost when none of them says anything grave: it still has to be the same one when it is clicked.
    assert_eq!(shown(nested(&[("button", "导出", BUTTON), ("image", "", ON_IT)]), "unrecognized"), button("导出"));
    assert_eq!(shown(nested(&[("custom", "主面板", PAGE), ("custom", "导出", BUTTON), ("text", "816.00", ON_IT)]), "unrecognized"), Some((Role::Custom, "导出".to_string())));
    // A real button rather than what it is made of.
    assert_eq!(shown(nested(&[("button", "导出", BUTTON), ("container", "", BUTTON), ("image", "", ON_IT)]), "unrecognized"), button("导出"));
    assert_eq!(shown(nested(&[("button", "导出", PAGE), ("custom", "删除", BUTTON), ("image", "", ON_IT)]), "delete"), Some((Role::Custom, "删除".to_string())));
    // In a dialog, what it asks counts as well: whatever is not a way back says yes to it.
    let mut desk = asking("确定要删除这 3 条记录吗？");
    for (id, parent, role, name, [x, y, width, height]) in
        [(95, 90, "custom", "提交", [410, 396, 110, 40]), (96, 95, "custom", "就这么办", [420, 400, 90, 32]), (97, 96, "image", "", [446, 406, 40, 20])]
    {
        desk.controls.push(extra(json!({ "id": id, "parent": parent, "window": "1009", "role": role, "name": name, "bounds": { "x": x, "y": y, "width": width, "height": height } })));
    }
    let mut bench = Bench::begun(desk);
    let at = json!({ "snapshotId": take_picture(&mut bench), "x": (466 - 100) / 2, "y": (416 - 80) / 2 });
    assert_eq!(bench.observe(at).around.map(|around| around.name).as_deref(), Some("就这么办"));
}

#[test]
fn asks_about_what_is_on_a_button_the_way_it_asks_about_the_button() {
    let click = |desk: World, (role, name): (&str, &str), confirmed: Value| {
        let mut bench = Bench::begun(desk);
        let answer = click_there(&mut bench, (350, 760), json!({ "role": role, "name": name }), confirmed);
        assert_eq!(bench.journal().len(), usize::from(answer.is_ok()));
        answer
    };
    for button in ["button", "split-button", "menu-item", "link"] {
        for inside in [("text", "取消"), ("text", "刷新"), ("text", "×"), ("text", "订单"), ("image", ""), ("image", "保存"), ("custom", ""), ("cell", "816.00"), ("edit", "备注")] {
            for between in [vec![], vec![("container", "", BUTTON)], vec![("custom", "Panel1", [302, 742, 96, 36])], vec![(button, "", [302, 742, 96, 36])]] {
                let desk = |name| nested(&[&[(button, name, BUTTON)], between.as_slice(), &[(inside.0, inside.1, ON_IT)]].concat());
                for name in ["取消订单", "归档", "弃审"] {
                    let told = format!("{button} {name} {between:?} {inside:?}");
                    assert_eq!(click(desk(name), inside, json!(null)), ASKS, "{told}");
                    assert_eq!(click(desk(name), inside, json!("unrecognized")), Ok(Payload::Ack), "{told}");
                    let mut bench = Bench::begun(desk(name));
                    let at = json!({ "snapshotId": take_picture(&mut bench), "x": 125, "y": 340 });
                    assert_eq!(bench.observe(at).around.map(|around| around.name).as_deref(), Some(name), "{told}");
                }
                // Nothing to ask about the button, or nothing to say about it: then only its words count.
                for name in ["刷新", "返回", ""] {
                    let known = matches!(inside, ("text", "刷新") | ("image", "保存") | ("cell" | "edit", _));
                    assert_eq!(click(desk(name), inside, json!(null)), if known { Ok(Payload::Ack) } else { ASKS }, "{button} {name} {between:?} {inside:?}");
                }
            }
        }
    }
}

#[test]
fn tells_when_a_button_without_a_name_is_in_between() {
    let inner = [302, 742, 96, 36];
    let look = |layers: &[(&str, &str, [i32; 4])]| {
        let mut bench = Bench::begun(nested(layers));
        let at = json!({ "snapshotId": take_picture(&mut bench), "x": 125, "y": 340 });
        let seen = bench.observe(at);
        (seen.around.map(|around| around.name), seen.unnamed_between)
    };
    let card = |unnamed| (Some("华为手机".to_string()), unnamed);
    for role in ["button", "split-button", "menu-item", "link"] {
        assert_eq!(look(&[("button", "华为手机", PAGE), (role, "", BUTTON), ("image", "", ON_IT)]), card(true), "{role}");
        assert_eq!(look(&[("button", "华为手机", PAGE), (role, "", BUTTON), ("container", "", inner), ("text", "收藏", ON_IT)]), card(true), "{role}");
        // One of them more, and something drawn on the outside of it.
        assert_eq!(look(&[("button", "华为手机", PAGE), ("custom", "", PAGE), (role, "", BUTTON), ("button", "", inner), ("image", "", ON_IT)]), card(true), "{role}");
    }
    // Nothing in between, or nothing that is a button.
    for between in [vec![], vec![("container", "", BUTTON)], vec![("custom", "", BUTTON)], vec![("cell", "", BUTTON)]] {
        assert_eq!(look(&[&[("button", "华为手机", PAGE)], between.as_slice(), &[("image", "", ON_IT)]].concat()), card(false), "{between:?}");
    }
    // A button is never clicked for the sake of what is around it.
    assert_eq!(look(&[("button", "华为手机", PAGE), ("button", "", BUTTON)]), (None, false));
    // What is told of is further in than the button without a name, or is that button.
    assert_eq!(look(&[("button", "", BUTTON), ("custom", "删除", inner), ("image", "", ON_IT)]), (Some("删除".to_string()), false));
    assert_eq!(look(&[("button", "", BUTTON), ("image", "", ON_IT)]), (Some(String::new()), false));
}

#[test]
fn asks_when_there_is_no_answer_about_what_is_around() {
    type Change = fn(&mut World);
    let lost: Change = |world| world.control(41).parent = Some(999);
    let further_out: Change = |world| world.control(40).parent = Some(999);
    // Up to the end of a dialog, and nothing around it.
    let mut dialog = world();
    dialog.popup = Some(popup(&dialog));
    dialog.controls.extend(popup_controls("换个颜色"));
    dialog.controls.push(extra(json!({ "id": 93, "parent": 90, "window": "1009", "role": "text", "name": "×", "bounds": { "x": 420, "y": 450, "width": 80, "height": 30 } })));
    dialog.control(1).enabled = false;
    let mut bench = Bench::begun(dialog);
    let at = bench.find("×");
    assert!(!bench.observe(at.clone()).around_unread);
    assert_eq!(bench.run("click", true, json!({ "at": at, "count": 1, "expect": { "role": "text", "name": "×" }, "confirmed": null })), Ok(Payload::Ack));
    // Nothing around it in the window either, and that is known.
    let desk = || nested(&[("custom", "", PAGE), ("text", "刷新", ON_IT)]);
    let click = |bench: &mut Bench, at: &Value, around: Value, confirmed: Value| {
        bench.run("click", true, json!({ "at": at, "count": 1, "expect": { "role": "text", "name": "刷新" }, "around": around, "confirmed": confirmed }))
    };
    let drawn = || json!({ "role": "custom", "name": "" });
    for by_picture in [false, true] {
        let place = |bench: &mut Bench| if by_picture { json!({ "snapshotId": take_picture(bench), "x": 125, "y": 340 }) } else { bench.find("刷新") };
        let mut bench = Bench::begun(desk());
        let at = place(&mut bench);
        bench.observe(at.clone());
        assert_eq!(click(&mut bench, &at, drawn(), Value::Null), Ok(Payload::Ack), "{by_picture}");
        for (change, around) in [(lost, Value::Null), (further_out, drawn())] {
            for (confirmed, expected) in [(json!(null), ASKS), (json!("unrecognized"), Ok(Payload::Ack))] {
                let mut bench = Bench::begun(desk());
                let at = place(&mut bench);
                bench.change(change);
                bench.observe(at.clone());
                assert_eq!(click(&mut bench, &at, around.clone(), confirmed), expected, "{by_picture} {around}");
                assert_eq!(bench.journal().len(), usize::from(expected.is_ok()), "{by_picture} {around}");
            }
        }
    }
}

#[test]
fn does_not_pick_the_branch_below_the_one_it_was_told_to_click() {
    // A branch that is open is as high as everything in it, so its middle is somewhere further down.
    for row in ["tree-item", "list-item", "data-item"] {
        for (inside, expected) in [
            (vec![(row, "上海")], Err(Failure::TargetCovered)),
            (vec![(row, "总部")], Err(Failure::TargetCovered)),
            (vec![(row, "上海"), ("text", "上海")], Err(Failure::TargetCovered)),
            (vec![("container", ""), (row, "上海"), ("text", "上海")], Err(Failure::TargetCovered)),
            // Its own words and its own picture.
            (vec![("text", "总部")], Ok(Payload::Ack)),
            (vec![("text", "12 人")], Ok(Payload::Ack)),
            (vec![("image", "总部")], Ok(Payload::Ack)),
            (vec![("container", ""), ("text", "总部")], Ok(Payload::Ack)),
        ] {
            let mut desk = world();
            desk.controls.push(extra(json!({ "id": 40, "parent": 1, "role": row, "name": "总部", "bounds": { "x": 200, "y": 700, "width": 400, "height": 90 } })));
            let mut parent = 40;
            for (index, (role, name)) in inside.iter().enumerate() {
                let id = 41 + index as u32;
                desk.controls.push(extra(json!({ "id": id, "parent": parent, "role": role, "name": name, "bounds": { "x": 220, "y": 730, "width": 360, "height": 30 } })));
                parent = id;
            }
            // The words of the branch itself, further up.
            desk.controls.push(extra(json!({ "id": 49, "parent": 40, "role": "text", "name": "总部门", "bounds": { "x": 220, "y": 702, "width": 100, "height": 20 } })));
            let mut bench = Bench::begun(desk);
            let (id, nodes) = bench.tree();
            let at = json!({ "snapshotId": id, "ref": nodes.iter().find(|node| node.name == "总部").unwrap().reference });
            assert_eq!(bench.run("click", true, json!({ "at": at, "count": 1, "expect": { "role": row, "name": "总部" }, "confirmed": null })), expected, "{row} {inside:?}");
            assert_eq!(bench.journal().len(), usize::from(expected.is_ok()), "{row} {inside:?}");
            // Its own words always do, and so does the one below, when that is the one that is wanted.
            for (role, name, confirmed) in [("text", "总部门", json!("unrecognized")), (row, "上海", json!(null))] {
                let (id, nodes) = bench.tree();
                let Some(node) = nodes.iter().find(|node| node.name == name && json!(node.role) == json!(role)) else { continue };
                let click = json!({ "at": { "snapshotId": id, "ref": node.reference }, "count": 1, "expect": { "role": role, "name": name }, "confirmed": confirmed });
                assert_eq!(bench.run("click", true, click), Ok(Payload::Ack), "{row} {inside:?} {name}");
            }
        }
    }
}

#[test]
fn does_not_press_a_button_by_what_is_painted_on_it() {
    for (button, confirmed, expected) in [
        ("付款", "unrecognized", Err(Failure::BlockedPayment)),
        ("删除", "unrecognized", Err(Failure::ControlChanged)),
        ("删除", "delete", Ok(Payload::Ack)),
        ("导出", "unrecognized", Ok(Payload::Ack)),
    ] {
        for by_picture in [false, true] {
            let mut desk = row_with("button", button);
            desk.controls.push(on_it("image", ""));
            let mut bench = Bench::begun(desk);
            let at = if by_picture {
                json!({ "snapshotId": take_picture(&mut bench), "x": (400 - 100) / 2, "y": (720 - 80) / 2 })
            } else {
                let (id, nodes) = bench.tree();
                json!({ "snapshotId": id, "ref": nodes.iter().find(|node| node.role == Role::Image).unwrap().reference })
            };
            let answer = bench.click_as_seen(at, json!({ "role": "image", "name": "" }), json!(confirmed));
            assert_eq!(answer, expected, "{button} {confirmed} {by_picture}");
            assert_eq!(bench.journal().len(), usize::from(expected.is_ok()));
        }
    }
    // The words of a button are asked about together with what the dialog says, the same as the button.
    let mut desk = asking("确定要删除这 3 条记录吗？");
    desk.controls.push(extra(json!({ "id": 94, "parent": 92, "window": "1009", "role": "text", "name": "确定", "bounds": { "x": 620, "y": 455, "width": 40, "height": 20 } })));
    let mut bench = Bench::begun(desk);
    let (id, nodes) = bench.tree();
    let at = json!({ "snapshotId": id, "ref": nodes.iter().find(|node| node.name == "确定" && node.role == Role::Text).unwrap().reference });
    assert_eq!(bench.click_as_seen(at, json!({ "role": "text", "name": "确定" }), json!("delete")), Ok(Payload::Ack));
    // So is a picture on a button that says nothing by itself.
    let mut desk = asking("确定要删除这 3 条记录吗？");
    desk.control(92).name = "就这么办".into();
    desk.controls.push(extra(json!({ "id": 94, "parent": 92, "window": "1009", "role": "image", "name": "", "bounds": { "x": 620, "y": 455, "width": 20, "height": 20 } })));
    let mut bench = Bench::begun(desk);
    let (id, nodes) = bench.tree();
    let at = json!({ "snapshotId": id, "ref": nodes.iter().find(|node| node.role == Role::Image).unwrap().reference });
    let around = bench.observe(at.clone()).around.map(|around| (around.role, around.name));
    assert_eq!(around, Some((Role::Button, "就这么办".to_string())));
    assert_eq!(bench.click_as_seen(at, json!({ "role": "image", "name": "" }), json!("unrecognized")), Err(Failure::ControlChanged));
    // Also when there is something in between that says less.
    let mut desk = asking("确定要删除这 3 条记录吗？");
    desk.control(92).name = "就这么办".into();
    desk.controls.push(extra(json!({ "id": 94, "parent": 92, "window": "1009", "role": "custom", "name": "取消", "bounds": { "x": 610, "y": 450, "width": 60, "height": 30 } })));
    desk.controls.push(extra(json!({ "id": 95, "parent": 94, "window": "1009", "role": "image", "name": "", "bounds": { "x": 620, "y": 455, "width": 20, "height": 20 } })));
    let mut bench = Bench::begun(desk);
    let (id, nodes) = bench.tree();
    let at = json!({ "snapshotId": id, "ref": nodes.iter().find(|node| node.role == Role::Image).unwrap().reference });
    assert_eq!(bench.observe(at).around.map(|around| around.name), Some("就这么办".to_string()));
}

#[test]
fn does_not_type_into_something_inside_the_box_it_was_told_to_fill() {
    let mut desk = world();
    desk.controls.push(extra(json!({ "id": 43, "parent": 3, "role": "button", "name": "清除", "bounds": { "x": 160, "y": 204, "width": 40, "height": 20 } })));
    let mut bench = Bench::begun(desk);
    assert_eq!(bench.fill("edit", "数量", "12", true), Err(Failure::TargetCovered));
    assert!(bench.journal().is_empty());
    // A cell is filled by clicking it first.
    for (role, name, expected) in [
        ("button", "删除", Err(Failure::TargetCovered)),
        ("text", "删除", Err(Failure::TargetCovered)),
        ("custom", "付款", Err(Failure::BlockedPayment)),
        ("image", "", Err(Failure::TargetCovered)),
        ("text", "8", Ok(Payload::Ack)),
        ("text", "", Ok(Payload::Ack)),
    ] {
        for covered in [false, true] {
            let mut desk = world();
            desk.controls.push(extra(json!({ "id": 45, "parent": 7, "role": role, "name": name, "bounds": { "x": 628, "y": 302, "width": 24, "height": 20 } })));
            if covered {
                desk.controls.push(extra(json!({ "id": 46, "parent": 45, "role": "text", "name": "8", "bounds": { "x": 632, "y": 304, "width": 16, "height": 16 } })));
            }
            let mut bench = Bench::begun(desk);
            let answer = bench.fill("cell", "单价", "12", true);
            // The made-up desktop does not know that clicking the words selects the cell. That it was clicked is enough here.
            let expected = if covered && role == "image" { Err(Failure::TargetCovered) } else { expected.clone() };
            if expected.is_ok() {
                assert_eq!(bench.journal().len(), 1, "{role} {name} {covered}: {answer:?}");
            } else {
                assert_eq!((answer, bench.journal().len()), (expected, 0), "{role} {name} {covered}");
            }
        }
    }
    // What is written in a box is its content, whatever it says.
    let mut desk = world();
    desk.controls.push(extra(json!({ "id": 47, "parent": 3, "role": "text", "name": "要删除的单号", "bounds": { "x": 160, "y": 204, "width": 40, "height": 20 } })));
    let mut bench = Bench::begun(desk);
    assert_eq!(bench.fill("edit", "数量", "12", true), Ok(Payload::Ack));
}

#[test]
fn looks_again_before_the_click_that_puts_the_cursor_in() {
    type Change = fn(&mut World);
    let cases: [(Change, Result<Payload, Failure>); 4] = [
        (|_| {}, Ok(Payload::Ack)),
        (
            |world| world.controls.push(extra(json!({ "id": 70, "parent": 1, "role": "button", "name": "删除", "bounds": { "x": 110, "y": 195, "width": 140, "height": 40 } }))),
            Err(Failure::TargetCovered),
        ),
        (
            |world| world.controls.push(extra(json!({ "id": 70, "parent": 3, "role": "button", "name": "清除", "bounds": { "x": 160, "y": 204, "width": 40, "height": 20 } }))),
            Err(Failure::TargetCovered),
        ),
        (|world| world.control(3).name = "密码提示".into(), Err(Failure::ControlChanged)),
    ];
    for (index, (change, expected)) in cases.into_iter().enumerate() {
        let mut desk = world();
        desk.control(3).refuses_focus = true;
        let mut bench = Bench::begun(desk);
        let mut asked = 0;
        // While it waits for the cursor, another thing comes up in the same place.
        bench.shared.before(move |what, world| {
            asked += u32::from(what == "focused");
            if what == "focused" && asked == 5 {
                change(world);
                world.control(3).refuses_focus = false;
            }
        });
        assert_eq!(bench.fill("edit", "数量", "12", true), expected, "{index}");
        assert_eq!(bench.journal().is_empty(), expected.is_err(), "{index}");
    }
}

/// What the program itself is asked about, each of which may take two seconds.
const ASKED: [&str; 6] = ["root", "children", "parent", "refresh", "element_at", "focused"];

type Action<'a> = &'a dyn Fn(&mut Bench, Value) -> Result<Payload, Failure>;

/// Runs it with something changed right before it asks the program for the n-th time, and tells what was asked until something was pressed.
fn change_before(desk: &World, by_picture: bool, action: Action, (x, y): (i32, i32), name: &str, change: fn(&mut World), at_once: usize) -> (Result<Payload, Failure>, usize, Vec<String>) {
    let mut bench = Bench::begun(desk.clone());
    let at = if by_picture { json!({ "snapshotId": take_picture(&mut bench), "x": (x - 100) / 2, "y": (y - 80) / 2 }) } else { bench.find(name) };
    bench.observe(at.clone());
    let asked = Arc::new(std::sync::Mutex::new(Vec::new()));
    let told = asked.clone();
    bench.shared.before(move |what, world| {
        if world.journal.is_empty() && ASKED.contains(&what) {
            let mut told = told.lock().unwrap();
            told.push(what.to_string());
            if told.len() == at_once {
                change(world);
            }
        }
    });
    let answer = action(&mut bench, at);
    (answer, bench.journal().len(), asked.lock().unwrap().clone())
}

#[test]
fn looks_once_more_at_what_it_presses_when_it_has_asked_everything_else() {
    let deep = nested(&[("custom", "", PAGE), ("custom", "", PAGE), ("custom", "", PAGE), ("text", "删除", ON_IT)]);
    let row = row_with("text", "张三");
    let mut cell = world();
    cell.focused = Some(7);
    cell.controls.push(extra(json!({ "id": 45, "parent": 7, "role": "text", "name": "8", "bounds": { "x": 628, "y": 302, "width": 24, "height": 20 } })));
    let click = |role: &'static str, name: &'static str, around: Value, confirmed: Value| {
        move |bench: &mut Bench, at: Value| bench.run("click", true, json!({ "at": at, "count": 1, "expect": { "role": role, "name": name }, "around": around, "confirmed": confirmed }))
    };
    let fill = |bench: &mut Bench, at: Value| bench.run("type_text", true, json!({ "at": at, "text": "12", "replace": true, "expect": { "role": "cell", "name": "单价" }, "confirmed": null }));
    let (deleting, picking) = (click("text", "删除", json!({ "role": "custom", "name": "" }), json!("delete")), click("list-item", ROW, json!(null), json!(null)));
    let order = orders("list-item", "text", &["张三", "816.00"]);
    let delete = |bench: &mut Bench, at: Value| delete_order(bench, &at);
    // What changes, and how many of the last questions come too late to notice: nothing for what it is and what it is called.
    type Case<'a> = (&'a World, bool, Action<'a>, (i32, i32), &'a str, fn(&mut World), usize);
    // Words on a button nobody knows, and on a drawn one with more drawn around it.
    let on_button = nested(&[("custom", "", PAGE), ("button", "一键处理", BUTTON), ("text", "刷新", ON_IT)]);
    let on_drawn = nested(&[("custom", "", PAGE), ("custom", "", PAGE), ("custom", "提交申请", BUTTON), ("text", "刷新", ON_IT)]);
    let mut in_row = orders("list-item", "text", &["张三", "816.00"]);
    in_row.controls.push(extra(json!({ "id": 72, "parent": 71, "role": "text", "name": "刷新", "bounds": { "x": 725, "y": 704, "width": 30, "height": 16 } })));
    in_row.control(71).name = "一键处理".into();
    let on_unknown = click("text", "刷新", json!({ "role": "button", "name": "一键处理" }), json!("unrecognized"));
    let applying = click("text", "刷新", json!({ "role": "custom", "name": "提交申请" }), json!("submit"));
    // Another one that was not there at all, until it has looked at what is around for the last time.
    let alone = nested(&[("custom", "", PAGE), ("image", "", ON_IT)]);
    let picture = click("image", "", json!({ "role": "custom", "name": "" }), json!("unrecognized"));
    let on_nothing = nested(&[("container", "", PAGE), ("image", "", ON_IT)]);
    let on_blank = click("image", "", json!(null), json!("unrecognized"));
    let wrapped: fn(&mut World) = |world| {
        world.controls.push(extra(json!({ "id": 50, "parent": 40, "role": "button", "name": "付款" })));
        world.control(41).parent = Some(50);
    };
    // Nobody asked the customer about this one, so what is around it has to be known up to the last time it looks.
    let refresh = nested(&[("custom", "", PAGE), ("text", "刷新", ON_IT)]);
    let refreshing = click("text", "刷新", json!({ "role": "custom", "name": "" }), json!(null));
    let silent: fn(&mut World) = |world| world.control(40).parent = Some(999);
    let cases: [Case; 22] = [
        (&refresh, true, &refreshing, (350, 760), "刷新", silent, 4),
        (&refresh, false, &refreshing, (350, 760), "刷新", silent, 4),
        (&alone, true, &picture, (350, 760), "", wrapped, 4),
        (&on_nothing, true, &on_blank, (350, 760), "", wrapped, 4),
        // The button around it, up to the very last question.
        (&on_button, true, &on_unknown, (350, 760), "刷新", |world| world.control(41).name = "付款".into(), 1),
        (&on_button, false, &on_unknown, (350, 760), "刷新", |world| world.control(41).name = "付款".into(), 1),
        (&on_button, false, &on_unknown, (350, 760), "刷新", |world| world.control(41).role = Role::Link, 1),
        (&on_drawn, true, &applying, (350, 760), "刷新", |world| world.control(42).name = "付款".into(), 1),
        (&on_drawn, false, &applying, (350, 760), "刷新", |world| world.control(42).name = "付款".into(), 1),
        (&in_row, true, &on_unknown, DELETE_ORDER, "刷新", |world| world.control(71).name = "付款".into(), 1),
        (&in_row, false, &on_unknown, DELETE_ORDER, "刷新", |world| world.control(71).name = "付款".into(), 1),
        (&deep, true, &deleting, (350, 760), "删除", |world| world.control(43).name = "付款".into(), 0),
        (&deep, false, &deleting, (350, 760), "删除", |world| world.control(43).name = "付款".into(), 0),
        (&deep, false, &deleting, (350, 760), "删除", |world| world.control(43).role = Role::Link, 0),
        // It lands on the words in the middle of the row, or of the cell.
        (&row, false, &picking, (400, 720), ROW, |world| world.control(41).name = "付款".into(), 0),
        (&row, false, &picking, (400, 720), ROW, |world| world.control(41).role = Role::Button, 0),
        (&cell, false, &fill, (640, 312), "单价", |world| world.control(45).name = "付款".into(), 0),
        // Another one of the same kind and name, which only the program can tell apart.
        (&deep, true, &deleting, (350, 760), "删除", |world| world.control(43).id = 53, 2),
        (&deep, false, &deleting, (350, 760), "删除", |world| world.control(43).id = 53, 2),
        // The row itself, while the words on it stay the same.
        (&row, false, &picking, (400, 720), ROW, |world| world.control(40).name = "付款".into(), 2),
        // What else is written in the row.
        (&order, true, &delete, DELETE_ORDER, "删除", |world| world.control(61).name = "李四".into(), 2),
        (&order, false, &delete, DELETE_ORDER, "删除", |world| world.control(61).name = "李四".into(), 3),
    ];
    for (index, (desk, by_picture, action, place, name, change, late)) in cases.into_iter().enumerate() {
        let (answer, pressed, asked) = change_before(desk, by_picture, action, place, name, change, 0);
        assert!(answer.is_ok() && pressed > 0, "number {index}: {answer:?}");
        for moment in 1..=asked.len() - late {
            let (answer, pressed, _) = change_before(desk, by_picture, action, place, name, change, moment);
            assert!(answer.is_err() && pressed == 0, "number {index}, before number {moment} of {asked:?}: {answer:?}");
        }
        assert_eq!(asked.last().map(String::as_str), Some("element_at"), "{index}: {asked:?}");
    }
}

/// A list of orders, each with a button of its own: a row, what is in its cells, and 删除 in the last one.
fn orders(row: &str, cell: &str, words: &[&str]) -> World {
    let mut desk = world();
    desk.controls.push(extra(json!({ "id": 60, "parent": 1, "role": row, "name": "Order", "bounds": { "x": 200, "y": 700, "width": 600, "height": 24 } })));
    for (index, word) in words.iter().enumerate() {
        let index = index as u32;
        let bounds = json!({ "x": 200 + 100 * index, "y": 700, "width": 100, "height": 24 });
        desk.controls.push(extra(json!({ "id": 61 + index, "parent": 60, "role": cell, "name": word, "bounds": bounds })));
    }
    desk.controls.push(extra(json!({ "id": 70, "parent": 60, "role": cell, "name": "", "bounds": { "x": 700, "y": 700, "width": 100, "height": 24 } })));
    desk.controls.push(extra(json!({ "id": 71, "parent": 70, "role": "button", "name": "删除", "bounds": { "x": 710, "y": 702, "width": 60, "height": 20 } })));
    desk
}

const DELETE_ORDER: (i32, i32) = (740, 712);

fn delete_order(bench: &mut Bench, at: &Value) -> Result<Payload, Failure> {
    bench.run("click", true, json!({ "at": at, "count": 1, "expect": { "role": "button", "name": "删除" }, "confirmed": "delete" }))
}

fn place_of_order(bench: &mut Bench, by_picture: bool) -> Value {
    if by_picture { json!({ "snapshotId": take_picture(bench), "x": (DELETE_ORDER.0 - 100) / 2, "y": (DELETE_ORDER.1 - 80) / 2 }) } else { bench.find("删除") }
}

#[test]
fn does_not_click_another_one_of_the_same_kind_and_name_that_came_to_the_spot() {
    type Change = fn(&mut World);
    let another: Change = |world| {
        let mut other = world.control(40).clone();
        other.id = 50;
        world.controls.retain(|control| control.id != 40);
        world.controls.push(other);
    };
    let scrolled: Change = |world| {
        for id in 60..=71 {
            if let Some(control) = world.controls.iter_mut().find(|control| control.id == id) {
                control.id += 100;
                control.parent = control.parent.map(|parent| if parent == 1 { 1 } else { parent + 100 });
            }
        }
    };
    for (desk, place, change) in [(nested(&[("button", "删除", BUTTON)]), (350, 760), another), (orders("list-item", "text", &["张三", "816.00"]), DELETE_ORDER, scrolled)] {
        let begin = || {
            let mut bench = Bench::begun(desk.clone());
            let at = json!({ "snapshotId": take_picture(&mut bench), "x": (place.0 - 100) / 2, "y": (place.1 - 80) / 2 });
            bench.observe(at.clone());
            (bench, at)
        };
        let (mut bench, at) = begin();
        bench.change(change);
        assert_eq!(delete_order(&mut bench, &at), Err(Failure::ControlChanged));
        assert!(bench.journal().is_empty());
        // Neither when it was looked at once more in between: what counts is the one the customer was asked about.
        let (mut bench, at) = begin();
        bench.change(change);
        assert_eq!(bench.run("observe", true, json!({ "at": at })), Err(Failure::ControlChanged));
        assert!(delete_order(&mut bench, &at).is_err());
        assert!(bench.journal().is_empty());
        // A new picture is a new beginning, but it has to be looked at first.
        let at = json!({ "snapshotId": take_picture(&mut bench), "x": at["x"], "y": at["y"] });
        assert_eq!(delete_order(&mut bench, &at), Err(Failure::ControlChanged));
        bench.observe(at.clone());
        assert_eq!(delete_order(&mut bench, &at), Ok(Payload::Ack));
        // Also when nothing has changed since the last picture: the customer was asked about that one.
        let (mut bench, at) = begin();
        let later = json!({ "snapshotId": take_picture(&mut bench), "x": at["x"], "y": at["y"] });
        assert_eq!(delete_order(&mut bench, &later), Err(Failure::ControlChanged));
        assert!(bench.journal().is_empty());
        // A look that was not allowed to see what is there does not count as the first.
        let mut bench = Bench::begun(desk.clone());
        let at = json!({ "snapshotId": take_picture(&mut bench), "x": at["x"], "y": at["y"] });
        bench.change(|world| world.session = Session::Locked);
        assert!(bench.observe(at.clone()).control.is_none());
        bench.change(|world| world.session = Session::Unlocked);
        for _ in 0..2 {
            assert!(bench.observe(at.clone()).control.is_some());
        }
        assert_eq!(delete_order(&mut bench, &at), Ok(Payload::Ack));
        assert_eq!(bench.journal(), ["click 删除"]);
    }
}

#[test]
fn does_not_click_in_a_row_that_says_something_else_by_now() {
    for (row, cell) in [("list-item", "text"), ("data-item", "cell"), ("data-item", "data-item"), ("custom", "cell"), ("container", "data-item"), ("custom", "data-item")] {
        for by_picture in [false, true] {
            // The same things are used again for the next row, so only the words tell.
            for change in
                [(|world| world.control(61).name = "李四".into()) as fn(&mut World), |world| world.control(62).value = Some("9.00".into()), |world| world.controls.retain(|control| control.id != 62)]
            {
                let mut bench = Bench::begun(orders(row, cell, &["张三", "816.00"]));
                let at = place_of_order(&mut bench, by_picture);
                bench.observe(at.clone());
                bench.change(change);
                assert_eq!(delete_order(&mut bench, &at), Err(Failure::ControlChanged), "{row} {cell} {by_picture}");
                assert_eq!(bench.run("observe", true, json!({ "at": at })), Err(Failure::ControlChanged), "{row} {cell} {by_picture}");
                assert!(bench.journal().is_empty());
            }
            // Nor when only what is on the box to tick or in the picture is another one.
            for role in ["check-box", "image"] {
                let mut desk = orders(row, cell, &["张三", "816.00"]);
                desk.controls.push(extra(json!({ "id": 80, "parent": 60, "role": role, "name": "已对账" })));
                let mut bench = Bench::begun(desk);
                let at = place_of_order(&mut bench, by_picture);
                bench.observe(at.clone());
                bench.change(|world| world.control(80).name = "未对账".into());
                assert_eq!(delete_order(&mut bench, &at), Err(Failure::ControlChanged), "{row} {cell} {role} {by_picture}");
                assert!(bench.journal().is_empty());
            }
            // A cell with a name as well as something in it is held by both.
            let mut desk = orders(row, cell, &["张三", "816.00"]);
            desk.control(61).value = Some("一级客户".into());
            let mut bench = Bench::begun(desk);
            let at = place_of_order(&mut bench, by_picture);
            assert_eq!(bench.observe(at.clone()).row.as_deref(), Some("一级客户\n816.00"));
            bench.change(|world| world.control(61).name = "李四".into());
            assert_eq!(delete_order(&mut bench, &at), Err(Failure::ControlChanged), "{row} {cell} {by_picture}");
            assert!(bench.journal().is_empty());
            // Not in a row when it was looked at, and now it is said to be in one.
            let mut desk = orders(row, cell, &["张三", "816.00"]);
            for control in desk.controls.iter_mut().filter(|control| matches!(control.id, 60 | 70)) {
                control.role = Role::Custom;
            }
            let mut bench = Bench::begun(desk);
            let at = place_of_order(&mut bench, by_picture);
            assert_eq!(bench.observe(at.clone()).row, None, "{row} {cell} {by_picture}");
            bench.change(|world| world.control(60).role = Role::ListItem);
            assert_eq!(delete_order(&mut bench, &at), Err(Failure::ControlChanged), "{row} {cell} {by_picture}");
            assert!(bench.journal().is_empty());
            // More in it than is read: what was read has to be there still.
            let mut desk = orders(row, cell, &["张三", "816.00"]);
            desk.controls.extend((100..300).map(|id| extra(json!({ "id": id, "parent": 60, "role": "container", "name": "" }))));
            let mut bench = Bench::begun(desk);
            let at = place_of_order(&mut bench, by_picture);
            assert_eq!(bench.observe(at.clone()).row.as_deref(), Some(""));
            bench.change(|world| world.control(61).name = "李四".into());
            assert_eq!(delete_order(&mut bench, &at), Err(Failure::ControlChanged), "{row} {cell} {by_picture}");
            assert!(bench.journal().is_empty());
            let mut bench = Bench::begun(orders(row, cell, &["张三", "816.00"]));
            let at = place_of_order(&mut bench, by_picture);
            bench.observe(at.clone());
            // Another row may change.
            bench.change(|world| world.control(7).value = Some("9".into()));
            assert_eq!(delete_order(&mut bench, &at), Ok(Payload::Ack), "{row} {cell} {by_picture}");
        }
    }
}

#[test]
fn tells_what_is_written_in_the_row() {
    type Change = fn(&mut World);
    let two = || orders("list-item", "text", &["张三", "816.00"]);
    let cells = || orders("data-item", "cell", &["客户", "第 2 列"]);
    let boxes = |layers: u32| {
        let mut desk = cells();
        for id in 100..100 + layers {
            desk.controls.push(extra(json!({ "id": id, "parent": if id == 100 { 62 } else { id - 1 }, "role": "container", "name": "" })));
        }
        desk
    };
    let in_the_last: Change = |world| {
        let last = world.controls.iter().map(|control| control.id).max();
        world.controls.push(extra(json!({ "id": 199, "parent": last, "role": "text", "name": "816.00" })));
    };
    let cases: [(World, Change, Option<&str>); 27] = [
        // Boxes in boxes: read as far as it looks, and not taken for all of it when there is more further in.
        (boxes(4), in_the_last, Some("客户\n816.00")),
        (boxes(5), |_| {}, Some("客户\n第 2 列")),
        (boxes(5), in_the_last, Some("")),
        (boxes(5), |world| world.control(104).silent = true, Some("")),
        // Nothing in it that can be sent over.
        (orders("list-item", "text", &["\0"]), |world| world.control(60).name = "\0\0".into(), Some("")),
        (two(), |_| {}, Some("张三\n816.00")),
        // Some tables say no more about a row than which one it is. A cell that says what is in it needs no closer look.
        (cells(), |world| world.control(60).value = Some("第 3 行".into()), Some("客户\n第 2 列")),
        (
            cells(),
            |world| {
                world.control(61).value = Some("张三".into());
                world.controls.push(extra(json!({ "id": 80, "parent": 61, "role": "text", "name": "单元格" })));
            },
            Some("张三\n第 2 列"),
        ),
        // What is in a cell counts for more than what the cell is called.
        (cells(), |world| world.control(61).value = Some(" 张三 ".into()), Some("张三\n第 2 列")),
        (
            cells(),
            |world| {
                world.controls.push(extra(json!({ "id": 80, "parent": 62, "role": "container", "name": "单元格" })));
                world.controls.push(extra(json!({ "id": 81, "parent": 80, "role": "text", "name": "816.00" })));
            },
            Some("客户\n816.00"),
        ),
        // Things to press are not what it says, a number that is a link is.
        (
            two(),
            |world| {
                for (id, role, name) in [(80, "check-box", "选择"), (81, "image", "row.png"), (82, "button", "编辑"), (83, "link", "20261227-0001")] {
                    world.controls.push(extra(json!({ "id": id, "parent": 60, "role": role, "name": name })));
                }
            },
            Some("张三\n816.00\n20261227-0001"),
        ),
        // The rows below it are rows of their own.
        (cells(), |world| world.controls.push(extra(json!({ "id": 80, "parent": 60, "role": "data-item", "name": "下一级" }))), Some("客户\n第 2 列")),
        (two(), |world| world.controls.push(extra(json!({ "id": 80, "parent": 60, "role": "tree-item", "name": "下一级" }))), Some("张三\n816.00")),
        // Only the name of the row to go by.
        (two(), |world| world.controls.retain(|control| !matches!(control.id, 61 | 62)), Some("Order")),
        // A branch of a tree is called what it says. What it holds is not counted.
        (orders("tree-item", "text", &["张三"]), |world| world.control(60).silent = true, Some("Order")),
        // Nothing in it, and no name of its own.
        (orders("list-item", "text", &["", ""]), |world| world.control(60).name = String::new(), Some("")),
        // Not all of it can be read.
        (two(), |world| world.control(60).silent = true, Some("")),
        (cells(), |world| world.control(62).silent = true, Some("")),
        // Cells without rows: this is one cell of a table, and nobody knows what is next to it.
        (
            cells(),
            |world| {
                world.control(60).bounds = Some(Rect { x: 200, y: 200, width: 600, height: 600 });
                world.control(70).name = "操作".into();
            },
            Some(""),
        ),
        (
            cells(),
            |world| {
                world.control(60).bounds = None;
                world.control(70).name = "操作".into();
            },
            Some(""),
        ),
        // Whether it is in a row, or whether the cell is all of the row, got no answer.
        (two(), |world| world.control(71).parent = Some(999), Some("")),
        (two(), |world| world.control(70).parent = Some(999), Some("")),
        (
            orders("container", "data-item", &["张三", "816.00"]),
            |world| {
                world.control(70).parent = Some(999);
                world.control(70).name = "操作".into();
            },
            Some(""),
        ),
        // Not in a row at all.
        (two(), |world| world.control(60).role = Role::Custom, None),
        (two(), |world| world.control(71).parent = None, None),
        (
            nested(&[("custom", "", PAGE)]),
            |world| world.controls.push(extra(json!({ "id": 71, "parent": 40, "role": "button", "name": "删除", "bounds": { "x": 710, "y": 702, "width": 60, "height": 20 } }))),
            None,
        ),
        // Too deep to tell.
        (nested(&[("custom", "", PAGE); 14]), |_| {}, Some("")),
    ];
    for (index, (mut desk, change, expected)) in cases.into_iter().enumerate() {
        change(&mut desk);
        let mut bench = Bench::begun(desk);
        let at = place_of_order(&mut bench, true);
        let seen = bench.observe(at);
        assert_eq!(seen.row.as_deref(), expected, "{index}");
        assert_eq!(seen.row_digest.is_some(), expected.is_some_and(|row| !row.is_empty()), "{index}");
    }
    // Only as much of it as may be sent over, with a digest of all of it: of names, of what is in them, and of which cell is empty.
    let long = "长".repeat(crate::protocol::ROW_LENGTH);
    let look = |words: &[&str], change: Change| {
        let mut desk = orders("data-item", "cell", words);
        change(&mut desk);
        let mut bench = Bench::begun(desk);
        let at = place_of_order(&mut bench, true);
        let seen = bench.observe(at);
        (seen.row.unwrap(), seen.row_digest.unwrap())
    };
    // What is on a box to tick or in a picture is not shown, but it tells one row from another.
    let told_apart: [Change; 7] = [
        |_| {},
        |world| world.controls.push(extra(json!({ "id": 80, "parent": 60, "role": "check-box", "name": "已对账" }))),
        |world| world.controls.push(extra(json!({ "id": 80, "parent": 60, "role": "check-box", "name": "未对账" }))),
        |world| world.controls.push(extra(json!({ "id": 80, "parent": 60, "role": "radio-button", "name": "现结" }))),
        |world| world.controls.push(extra(json!({ "id": 80, "parent": 61, "role": "image", "name": "加急" }))),
        |world| world.controls.push(extra(json!({ "id": 80, "parent": 62, "role": "image", "name": "加急" }))),
        |world| world.controls.push(extra(json!({ "id": 80, "parent": 61, "role": "image", "name": "", "value": "加急" }))),
    ];
    let looks: Vec<_> = told_apart.into_iter().map(|change| look(&["张三", "816.00"], change)).collect();
    assert!(looks.iter().all(|(row, _)| row == "张三\n816.00"));
    assert_eq!(looks.iter().map(|(_, digest)| digest).collect::<std::collections::HashSet<_>>().len(), looks.len());
    let same: Change = |_| {};
    let filled: Change = |world| world.control(61).value = Some("816.00".into());
    assert_eq!(look(&[&long, "816.00"], same).0.encode_utf16().count(), crate::protocol::ROW_LENGTH);
    for ((one, change), (other, changed)) in [
        ((vec![long.as_str(), "816.00"], same), (vec![long.as_str(), "9.00"], same)),
        ((vec!["张三"], filled), (vec!["李四"], filled)),
        ((vec!["", "816.00", ""], same), (vec!["", "", "816.00"], same)),
    ] {
        let (one, other) = (look(&one, change), look(&other, changed));
        assert!(one.0 == other.0 && one.1 != other.1, "{one:?} {other:?}");
    }
    let numbered: Change = |world| world.control(61).value = Some("6.00".into());
    for ((one, change), (other, changed)) in [(("客户", filled), ("客户", numbered)), (("1", filled), ("181", numbered))] {
        assert_ne!(look(&[one], change).1, look(&[other], changed).1, "{one} {other}");
    }
    assert_eq!(look(&["张三", "816.00"], same), look(&["张三", "816.00"], same));
    // Nothing to say about a place nobody asked for, and none in a popup that has no rows.
    let mut desk = world();
    desk.popup = Some(popup(&desk));
    desk.controls.extend(popup_controls("要保存吗？"));
    desk.control(1).enabled = false;
    let mut bench = Bench::begun(desk);
    assert_eq!(bench.observe(Value::Null).row, None);
    let at = bench.find("确定");
    assert_eq!(bench.observe(at).row, None);
}

#[test]
fn does_not_read_a_row_for_ever() {
    for slow in [false, true] {
        let mut desk = orders("list-item", "text", &["张三"]);
        for id in 100..400 {
            desk.controls.push(extra(json!({ "id": id, "parent": 60, "role": "container", "name": "" })));
        }
        let mut bench = Bench::begun(desk);
        let at = place_of_order(&mut bench, true);
        let asked = Arc::new(AtomicU64::new(0));
        let (told, time) = (asked.clone(), bench.time.clone());
        bench.shared.before(move |what, _| {
            if what == "children" {
                told.fetch_add(1, Ordering::SeqCst);
                time.fetch_add(if slow { 400 } else { 0 }, Ordering::SeqCst);
            }
        });
        assert_eq!(bench.observe(at.clone()).row.as_deref(), Some(""), "not all of it was read");
        assert!(asked.load(Ordering::SeqCst) <= if slow { 5 } else { 100 }, "{slow} {asked:?}");
    }
}

#[test]
fn asks_as_before_about_a_row_that_cannot_be_read() {
    for by_picture in [false, true] {
        let mut bench = Bench::begun(orders("list-item", "text", &["张三", "816.00"]));
        let at = place_of_order(&mut bench, by_picture);
        bench.change(|world| {
            world.control(60).silent = true;
            world.control(60).name = String::new();
        });
        assert_eq!(bench.observe(at.clone()).row.as_deref(), Some(""));
        bench.change(|world| world.control(60).silent = false);
        assert_eq!(delete_order(&mut bench, &at), Ok(Payload::Ack), "{by_picture}");
    }
}

fn take_picture(bench: &mut Bench) -> String {
    match bench.run("capture_region", true, json!({ "maxEdge": 1600 })) {
        Ok(Payload::Image { snapshot_id, .. }) => snapshot_id,
        other => panic!("{other:?}"),
    }
}

fn shift(world: &mut World, by: i32) {
    world.windows[0].bounds.x += by;
    for control in &mut world.controls {
        if let Some(bounds) = control.bounds.as_mut() {
            bounds.x += by;
        }
    }
}

#[test]
fn does_not_click_by_a_picture_taken_before_the_window_moved() {
    type Change = fn(&mut World);
    let changes: [Change; 3] = [
        // Now 新增 is where nothing was.
        |world| shift(world, 200),
        |world| world.windows[0].bounds.height += 40,
        |world| {
            let shown = popup(world);
            world.popup = Some(crate::protocol::Window { bounds: Rect { x: 900, y: 500, width: 300, height: 200 }, ..shown });
        },
    ];
    for (index, change) in changes.into_iter().enumerate() {
        let mut bench = Bench::begun(world());
        let id = take_picture(&mut bench);
        let at = json!({ "snapshotId": id, "x": 130, "y": 17 });
        bench.change(change);
        assert_eq!(bench.run("observe", true, json!({ "at": at })), Err(Failure::SnapshotStale), "{index}");
        let answer = bench.run("click", true, json!({ "at": at, "count": 1, "expect": { "role": "button", "name": "新增" }, "confirmed": null }));
        assert_eq!(answer, Err(Failure::SnapshotStale), "{index}");
        assert_eq!(bench.run("scroll", true, json!({ "at": at, "direction": "down", "amount": 1 })), Err(Failure::SnapshotStale), "{index}");
        assert!(bench.journal().is_empty(), "{index}");
    }
    // The popup itself was dragged away.
    let mut desk = world();
    desk.popup = Some(popup(&desk));
    desk.controls.extend(popup_controls("好了"));
    let mut bench = Bench::begun(desk);
    let id = take_picture(&mut bench);
    bench.change(|world| world.popup.as_mut().unwrap().bounds.y += 30);
    assert_eq!(bench.run("observe", true, json!({ "at": { "snapshotId": id, "x": 200, "y": 150 } })), Err(Failure::SnapshotStale));
}

#[test]
fn gives_no_picture_of_a_window_that_moved_meanwhile() {
    let mut bench = Bench::begun(world());
    bench.shared.before(|what, world| {
        if what == "capture" {
            shift(world, 200);
        }
    });
    assert_eq!(bench.run("capture_region", true, json!({ "maxEdge": 1600 })), Err(Failure::SnapshotStale));
}

#[test]
fn does_not_click_when_the_window_moves_at_the_last_moment() {
    for by_picture in [true, false] {
        let mut bench = Bench::begun(world());
        let at = if by_picture { json!({ "snapshotId": take_picture(&mut bench), "x": 30, "y": 17 }) } else { bench.find("新增") };
        bench.observe(at.clone());
        let mut spent = 0;
        bench.shared.before(move |what, world| {
            spent += u32::from(what == "session");
            // The first one is the long look, the second one is right before the hand moves.
            if what == "session" && spent == 2 {
                shift(world, 60);
            }
        });
        let answer = bench.run("click", true, json!({ "at": at, "count": 1, "expect": { "role": "button", "name": "新增" }, "confirmed": null }));
        assert_eq!(answer, Err(Failure::SnapshotStale), "{by_picture}");
        assert!(bench.journal().is_empty(), "{by_picture}");
    }
}

/// A question with both answers, and the cursor on the harmless one.
fn asking(text: &str) -> World {
    let mut desk = world();
    desk.popup = Some(popup(&desk));
    desk.controls.extend(popup_controls(text));
    desk.controls.push(extra(json!({ "id": 93, "parent": 90, "window": "1009", "role": "button", "name": "取消", "bounds": { "x": 700, "y": 450, "width": 80, "height": 30 } })));
    desk.focused = Some(93);
    desk
}

#[test]
fn reads_what_is_there_again_after_the_long_look() {
    type Change = fn(&mut World);
    let changes: [(Change, Failure); 4] = [
        (|world| world.control(93).name = "付款".into(), Failure::ControlChanged),
        (|world| world.control(93).role = Role::MenuItem, Failure::ControlChanged),
        (|world| world.control(93).enabled = false, Failure::ControlDisabled),
        // Gone, so that there is no telling any more whether it was in the dialog.
        (|world| world.controls.retain(|control| control.id != 93), Failure::NeedsConfirmation),
    ];
    for by_picture in [true, false] {
        for (index, (change, expected)) in changes.into_iter().enumerate() {
            let mut bench = Bench::begun(asking("第一步"));
            let at = if by_picture { json!({ "snapshotId": take_picture(&mut bench), "x": (740 - 100) / 2, "y": (465 - 80) / 2 }) } else { bench.find("取消") };
            bench.observe(at.clone());
            // Reading what the dialog says takes a while, and this happens in the middle of it.
            bench.shared.before(move |what, world| {
                if what == "root" {
                    change(world);
                }
            });
            let answer = bench.run("click", true, json!({ "at": at, "count": 1, "expect": { "role": "button", "name": "取消" }, "confirmed": null }));
            assert_eq!(answer, Err(expected), "{by_picture} {index}");
            assert!(bench.journal().is_empty(), "{by_picture} {index}");
        }
    }
}

#[test]
fn reads_the_button_again_as_well_when_the_click_lands_on_the_words_on_it() {
    let mut desk = asking("第一步");
    desk.controls.push(extra(json!({ "id": 94, "parent": 93, "window": "1009", "role": "text", "name": "取消", "bounds": { "x": 720, "y": 455, "width": 40, "height": 20 } })));
    type Change = fn(&mut World);
    let changes: [(Change, Result<Payload, Failure>); 3] =
        [(|_| {}, Ok(Payload::Ack)), (|world| world.control(93).name = "付款".into(), Err(Failure::ControlChanged)), (|world| world.control(93).enabled = false, Err(Failure::ControlDisabled))];
    for (change, expected) in changes {
        let mut bench = Bench::begun(desk.clone());
        let (id, nodes) = bench.tree();
        let at = json!({ "snapshotId": id, "ref": nodes.iter().find(|node| node.name == "取消" && node.role == Role::Button).unwrap().reference });
        bench.shared.before(move |what, world| {
            if what == "root" {
                change(world);
            }
        });
        assert_eq!(bench.run("click", true, json!({ "at": at, "count": 1, "expect": { "role": "button", "name": "取消" }, "confirmed": null })), expected);
    }
}

#[test]
fn does_not_click_what_it_could_not_read_before_and_can_now() {
    let empty = |world: &mut World| world.controls.retain(|control| control.id == 2);
    for appears in [false, true] {
        let mut bench = Bench::begun(world());
        bench.change(empty);
        // Far away from the one button that is left.
        let at = json!({ "snapshotId": take_picture(&mut bench), "x": 300, "y": 300 });
        bench.observe(at.clone());
        let mut read = 0;
        bench.shared.before(move |what, world| {
            read += u32::from(what == "element_at");
            if appears && what == "element_at" && read == 2 {
                world.controls.push(extra(json!({ "id": 60, "role": "button", "name": "提交", "bounds": { "x": 650, "y": 650, "width": 100, "height": 60 } })));
            }
        });
        let answer = bench.run("click", true, json!({ "at": at, "count": 1, "expect": null, "confirmed": "unrecognized" }));
        assert_eq!(answer, if appears { Err(Failure::ControlChanged) } else { Ok(Payload::Ack) });
        assert_eq!(bench.journal().len(), usize::from(!appears));
    }
}

#[test]
fn presses_a_key_only_on_the_control_it_was_checked_for() {
    type Change = fn(&mut World);
    let changes: [Change; 4] = [|world| world.focused = Some(92), |world| world.focused = None, |world| world.control(93).name = "付款".into(), |world| world.control(93).role = Role::Link];
    for moment in ["root", "last"] {
        for (index, change) in changes.into_iter().enumerate() {
            let mut bench = Bench::begun(asking("确定要删除这 3 条记录吗？"));
            bench.tree();
            let mut sessions = 0;
            bench.shared.before(move |what, world| {
                sessions += u32::from(what == "session");
                if what == moment || (moment == "last" && what == "session" && sessions == 2) {
                    change(world);
                }
            });
            let answer = bench.run("hotkey", true, json!({ "keys": "space", "expect": { "role": "button", "name": "取消" }, "confirmed": "unrecognized" }));
            assert_eq!(answer, Err(Failure::ControlChanged), "{moment} {index}");
            assert!(bench.journal().is_empty(), "{moment} {index}");
        }
    }
    // Another one that looks just the same is another one.
    let mut desk = asking("确定要删除这 3 条记录吗？");
    desk.controls.push(extra(json!({ "id": 95, "parent": 90, "window": "1009", "role": "button", "name": "取消", "bounds": { "x": 420, "y": 450, "width": 80, "height": 30 } })));
    let mut bench = Bench::begun(desk);
    bench.tree();
    bench.shared.before(|what, world| {
        if what == "root" {
            world.focused = Some(95);
        }
    });
    assert_eq!(bench.run("hotkey", true, json!({ "keys": "space", "expect": { "role": "button", "name": "取消" }, "confirmed": "unrecognized" })), Err(Failure::ControlChanged));
    // It could not tell where the cursor was, and at the last moment it can.
    let mut bench = Bench::begun(world());
    bench.tree();
    let mut sessions = 0;
    bench.shared.before(move |what, world| {
        sessions += u32::from(what == "session");
        if sessions == 2 {
            world.focused = Some(9);
        }
    });
    assert_eq!(bench.run("hotkey", true, json!({ "keys": "down", "expect": null, "confirmed": "unrecognized" })), Err(Failure::ControlChanged));
    assert!(bench.journal().is_empty());
}

#[test]
fn does_nothing_in_a_window_it_may_not_touch() {
    type Change = fn(&mut World);
    let cases: [(Change, Failure); 19] = [
        // More parts than it counts: it cannot tell what is among them.
        (|world| world.classes = None, Failure::BlockedApp),
        (|world| world.session = Session::Locked, Failure::BlockedSession),
        (|world| world.session = Session::SecureDesktop, Failure::BlockedSession),
        (|world| world.session = Session::Unknown, Failure::BlockedSession),
        (|world| world.windows[0].process_id = 9, Failure::TargetGone),
        (|world| world.windows[0].process_started_at = "9".into(), Failure::TargetChanged),
        (|world| world.windows[0].signer = Some("CN=Other".into()), Failure::TargetChanged),
        (|world| world.windows[0].signature_trusted = false, Failure::TargetChanged),
        (|world| world.windows[0].product_name = Some("KeePass".into()), Failure::BlockedApp),
        (|world| world.windows[0].title = "收银台".into(), Failure::BlockedTitle),
        (|world| world.windows[0].elevated = Some(true), Failure::BlockedElevated),
        (|world| world.windows[0].elevated = None, Failure::BlockedElevated),
        (|world| world.page = Some(true), Failure::BlockedApp),
        (|world| world.page = None, Failure::BlockedApp),
        (|world| world.password = Some(true), Failure::BlockedPassword),
        (|world| world.password = None, Failure::BlockedPassword),
        (|world| world.classes = Some(vec!["DUIViewWndClassName".into()]), Failure::FileDialog),
        (|world| world.minimized = true, Failure::TargetNotForeground),
        (|world| world.foreground = Some(stranger()), Failure::TargetNotForeground),
    ];
    for (index, (change, expected)) in cases.into_iter().enumerate() {
        let mut bench = Bench::begun(world());
        let at = bench.find("新增");
        let edit = bench.observe(Value::Null);
        assert!(edit.control.is_none());
        bench.change(change);
        for (op, params) in [
            ("click", json!({ "at": at, "count": 1, "expect": { "role": "button", "name": "新增" }, "confirmed": null })),
            ("type_text", json!({ "at": at, "text": "1", "replace": true, "expect": { "role": "button", "name": "新增" }, "confirmed": "unrecognized" })),
            ("hotkey", json!({ "keys": "tab", "expect": null, "confirmed": null })),
            ("scroll", json!({ "at": at, "direction": "down", "amount": 1 })),
            ("inspect_tree", json!({ "maxNodes": 10, "maxDepth": 5 })),
            ("capture_region", json!({ "maxEdge": 800 })),
        ] {
            assert_eq!(bench.run(op, true, params), Err(expected), "{index} {op}");
        }
        assert!(bench.journal().is_empty(), "{index}");
    }
}

#[test]
fn tells_nothing_of_what_is_inside_a_window_it_may_not_touch() {
    type Change = fn(&mut World);
    let cases: [Change; 5] = [
        |world| world.windows[0].title = "登录".into(),
        |world| world.session = Session::Locked,
        |world| world.password = Some(true),
        |world| world.page = Some(true),
        |world| world.windows[0].executable_path = r"D:\Tools\KeePass.exe".into(),
    ];
    for change in cases {
        let mut bench = Bench::begun(world());
        let at = bench.find("数量");
        bench.change(change);
        let seen = bench.observe(at);
        assert!(seen.control.is_none() && seen.focused.is_none() && seen.dialog.is_none());
        assert!(seen.password_visible != Some(false));
    }
}

#[test]
fn takes_a_popup_as_a_part_of_the_window() {
    let mut shown = world();
    shown.popup = Some(popup(&shown));
    shown.controls.extend(popup_controls("确定要删除这 3 条记录吗？"));
    shown.control(1).enabled = false;
    let mut bench = Bench::begun(shown);
    let (_, nodes) = bench.tree();
    assert!(nodes.iter().any(|node| node.name == "确定") && !nodes.iter().any(|node| node.name == "新增"), "a window that cannot be clicked now is left out");
    let at = bench.find("确定");
    let seen = bench.observe(at);
    assert_eq!(told(&seen).as_deref(), Some("提示 确定要删除这 3 条记录吗？"));
    assert_eq!(bench.click("确定", Value::Null), Err(Failure::NeedsConfirmation));
    assert_eq!(bench.click("确定", json!("delete")), Ok(Payload::Ack));
    assert_eq!(bench.journal(), ["click 确定"]);

    type Change = fn(&mut World);
    let cases: [(Change, Failure); 5] = [
        (|world| world.popup.as_mut().unwrap().title = "登录".into(), Failure::BlockedTitle),
        (|world| world.popup.as_mut().unwrap().elevated = Some(true), Failure::BlockedElevated),
        (|world| world.popup.as_mut().unwrap().process_id = 9, Failure::TargetCovered),
        (|world| world.popup.as_mut().unwrap().product_name = Some("KeePass".into()), Failure::BlockedApp),
        (|world| world.controls.push(serde_json::from_value(json!({ "id": 95, "parent": 90, "window": "1009", "role": "password", "name": "" })).unwrap()), Failure::BlockedPassword),
    ];
    for (change, expected) in cases {
        let mut shown = world();
        shown.popup = Some(popup(&shown));
        shown.controls.extend(popup_controls("好了"));
        let mut bench = Bench::begun(shown);
        let at = bench.find("确定");
        bench.change(change);
        assert_eq!(bench.run("click", true, json!({ "at": at, "count": 1, "expect": { "role": "button", "name": "确定" }, "confirmed": null })), Err(expected));
        assert!(bench.journal().is_empty());
    }
}

#[test]
fn says_when_it_did_not_read_all_of_a_dialog() {
    type Change = fn(&mut World);
    let cases: [(Change, bool); 7] = [
        (|_| {}, false),
        (|world| world.controls.extend((100..290).map(|id| extra(json!({ "id": id, "parent": 90, "window": "1009", "role": "text", "name": "" })))), false),
        (|world| world.controls.extend((100..300).map(|id| extra(json!({ "id": id, "parent": 90, "window": "1009", "role": "text", "name": "" })))), true),
        (|world| world.controls.push(extra(json!({ "id": 100, "parent": 90, "window": "1009", "role": "container", "name": "", "silent": true }))), true),
        (|world| world.control(90).silent = true, true),
        (|world| world.controls.retain(|control| control.id < 90), true),
        (|world| world.control(91).name = "长".repeat(crate::protocol::DIALOG_LENGTH), true),
    ];
    for (index, (change, expected)) in cases.into_iter().enumerate() {
        let mut shown = world();
        shown.popup = Some(popup(&shown));
        shown.controls.extend(popup_controls("要保存吗？"));
        shown.control(1).enabled = false;
        change(&mut shown);
        let seen = Bench::begun(shown).observe(Value::Null);
        assert_eq!(seen.dialog_unread, expected, "{index}");
        assert!(told(&seen).is_some_and(|text| text.starts_with("提示")), "{index}");
    }
    assert!(!Bench::begun(world()).observe(Value::Null).dialog_unread, "there is no dialog");
}

/// A dialog called 提示 with a button, and whatever else is told.
fn asking_with(button: &str, others: &[Value]) -> World {
    let mut desk = asking("换个颜色");
    desk.controls.retain(|control| control.id != 91);
    desk.control(93).name = button.into();
    desk.controls.extend(others.iter().enumerate().map(|(index, other)| {
        let mut other = other.clone();
        let known = other.as_object_mut().unwrap();
        known.insert("id".into(), json!(100 + index));
        known.insert("window".into(), json!("1009"));
        known.entry("parent").or_insert(json!(90));
        known.entry("name").or_insert(json!(""));
        known.entry("bounds").or_insert(json!({ "x": 420, "y": 340, "width": 300, "height": 20 }));
        extra(other)
    }));
    desk
}

fn press_either_way(desk: &World, op: &str, name: &str, confirmed: &Value) -> Result<Payload, Failure> {
    let mut bench = Bench::begun(desk.clone());
    let at = bench.find(name);
    let expect = json!({ "role": "button", "name": name });
    match op {
        "click" => bench.click_as_seen(at, expect, confirmed.clone()),
        _ => bench.run(op, true, json!({ "keys": "space", "expect": expect, "confirmed": confirmed })),
    }
}

#[test]
fn reads_what_a_dialog_says_wherever_it_is_written() {
    let asked = "保存后立即付款，确定吗";
    for other in [
        json!({ "role": "text", "name": asked }),
        json!({ "role": "container", "value": asked }),
        json!({ "role": "container", "name": asked }),
        json!({ "role": "custom", "name": asked }),
        json!({ "role": "edit", "value": asked }),
        json!({ "role": "edit", "name": asked, "value": "" }),
        json!({ "role": "document", "value": asked }),
        json!({ "role": "list-item", "name": asked }),
        json!({ "role": "data-item", "name": asked }),
        json!({ "role": "tree-item", "name": asked }),
        json!({ "role": "cell", "name": "说明 行 0", "value": asked }),
        json!({ "role": "cell", "name": asked }),
        json!({ "role": "link", "name": asked }),
        json!({ "role": "image", "name": asked }),
        json!({ "role": "check-box", "name": asked }),
        json!({ "role": "radio-button", "name": asked }),
    ] {
        // A line of a list, what is filled in and a box to tick are not the dialog speaking: they are asked about, not left to the customer.
        let data = ["list-item", "data-item", "tree-item", "cell", "check-box", "radio-button"].contains(&other["role"].as_str().unwrap()) || (other["role"] != "container" && other["value"] == asked);
        // Something else is written there as well, so that it is not only the title that was read.
        for others in [vec![other.clone()], vec![json!({ "role": "text", "name": "换个颜色" }), other.clone()]] {
            let desk = asking_with("保存", &others);
            let seen = Bench::begun(desk.clone()).observe(Value::Null);
            assert!(told(&seen).is_some_and(|text| text.contains(asked)), "{other}");
            assert!(others.len() == 1 || !seen.dialog_unread, "{other}");
            for op in ["click", "hotkey"] {
                for confirmed in [json!(null), json!("submit"), json!("unrecognized")] {
                    let expected = match confirmed.as_str() {
                        _ if !data => PAYS,
                        None => ASKS,
                        Some("unrecognized") => Ok(Payload::Ack),
                        Some(_) => Err(Failure::ControlChanged),
                    };
                    assert_eq!(press_either_way(&desk, op, "保存", &confirmed), expected, "{op} {other} {confirmed}");
                }
            }
        }
    }
    // The same words are not told twice, and what is written on a button is not what the dialog says.
    let desk = asking_with(
        "保存",
        &[json!({ "role": "text", "name": "单价" }), json!({ "role": "edit", "name": "单价", "value": "8" }), json!({ "role": "tab", "name": "付款" }), json!({ "role": "header", "name": "付款" })],
    );
    assert_eq!(told(&Bench::begun(desk).observe(Value::Null)).as_deref(), Some("提示 单价 8"));
}

#[test]
fn takes_a_dialog_for_unread_when_nothing_but_its_title_was_read() {
    let calm = json!({ "role": "text", "name": "换个颜色" });
    let cases = [
        vec![],
        vec![json!({ "role": "text", "name": " 提 示 " })],
        vec![json!({ "role": "text", "name": "换个颜色", "bounds": null })],
        vec![
            json!({ "role": "text", "name": "取消" }),
            json!({ "role": "text", "name": "确 定" }),
            json!({ "role": "text", "name": "刷新(R)" }),
            json!({ "role": "text", "name": "×" }),
            json!({ "role": "text", "name": "OK" }),
        ],
        vec![json!({ "role": "text", "name": " " }), json!({ "role": "list-item", "name": "" }), json!({ "role": "container", "value": "" })],
        vec![json!({ "role": "image", "name": "message.png" })],
        vec![json!({ "role": "container", "name": "Panel1" }), json!({ "role": "custom", "name": "主面板" })],
        vec![json!({ "role": "edit", "name": "备注", "value": "张三" })],
        vec![json!({ "role": "link", "name": "怎么用" })],
        vec![json!({ "role": "check-box", "name": "下次别再提示" }), json!({ "role": "radio-button", "name": "甲" })],
        vec![json!({ "role": "tab", "name": "明细" }), json!({ "role": "header", "name": "单价" }), json!({ "role": "combo-box", "name": "仓库", "value": "一号仓" })],
        // What a box says is not known, whatever else there is.
        vec![calm.clone(), json!({ "role": "edit", "name": "备注" })],
        vec![calm.clone(), json!({ "role": "document" })],
        vec![calm.clone(), json!({ "role": "container", "unreadable": true })],
    ];
    for others in cases {
        for name in ["保存", "取消", "关闭", "返回", "刷新", "下一张", "×"] {
            let desk = asking_with(name, &others);
            assert!(Bench::begun(desk.clone()).observe(Value::Null).dialog_unread, "{name} {others:?}");
            for op in ["click", "hotkey"] {
                assert_eq!(press_either_way(&desk, op, name, &Value::Null), ASKS, "{op} {name} {others:?}");
                assert_eq!(press_either_way(&desk, op, name, &json!("unrecognized")), Ok(Payload::Ack), "{op} {name} {others:?}");
            }
        }
    }
    // Something was read, wherever it is: a list, a cell, a box that only shows.
    for other in [calm, json!({ "role": "list-item", "name": "张三" }), json!({ "role": "cell", "name": "", "value": "8" }), json!({ "role": "container", "value": "处理好了" })] {
        for name in ["保存", "取消", "刷新", "×"] {
            let desk = asking_with(name, std::slice::from_ref(&other));
            assert!(!Bench::begun(desk.clone()).observe(Value::Null).dialog_unread, "{other}");
            for op in ["click", "hotkey"] {
                assert_eq!(press_either_way(&desk, op, name, &Value::Null), Ok(Payload::Ack), "{op} {name} {other}");
            }
        }
    }
}

#[test]
fn tells_whether_the_button_and_the_cursor_are_in_the_dialog() {
    type Change = fn(&mut World);
    let none: Change = |_| {};
    let cases: [(Change, bool); 6] = [
        (none, true),
        // A list in it, where each line has one.
        (
            |world| {
                let row = extra(json!({ "id": 94, "parent": 90, "window": "1009", "role": "list-item", "name": "张三 816.00", "bounds": { "x": 420, "y": 440, "width": 370, "height": 50 } }));
                world.controls.insert(world.controls.len() - 1, row);
                world.control(93).parent = Some(94);
            },
            false,
        ),
        // Many a list has no name on the line itself, only on what is in it.
        (
            |world| {
                let row = extra(json!({ "id": 94, "parent": 90, "window": "1009", "role": "list-item", "name": "", "bounds": { "x": 420, "y": 440, "width": 370, "height": 50 } }));
                let words = extra(json!({ "id": 95, "parent": 94, "window": "1009", "role": "text", "name": "张三 816.00", "bounds": { "x": 430, "y": 450, "width": 200, "height": 24 } }));
                let at = world.controls.len() - 1;
                world.controls.splice(at..at, [row, words]);
                world.control(93).parent = Some(94);
            },
            false,
        ),
        // On the window behind it, in the very same spot.
        (|world| world.control(93).parent = Some(1), false),
        // Nobody says what it is in.
        (|world| world.control(93).parent = Some(999), false),
        // No dialog: only a window that came up.
        (
            |world| {
                world.popup = None;
                world.controls.retain(|control| !(90..93).contains(&control.id));
                world.control(93).parent = Some(1);
                world.control(93).window = None;
            },
            false,
        ),
    ];
    for (index, (change, inside)) in cases.into_iter().enumerate() {
        let mut desk = asking("换个颜色");
        change(&mut desk);
        let look = || {
            let mut bench = Bench::begun(desk.clone());
            let at = json!({ "snapshotId": take_picture(&mut bench), "x": (740 - 100) / 2, "y": (465 - 80) / 2 });
            let seen = bench.observe(at.clone());
            (bench, at, seen)
        };
        let (_, _, seen) = look();
        assert_eq!((seen.control.map(|control| control.name).as_deref(), seen.control_in_dialog, seen.focused_in_dialog), (Some("取消"), inside, inside), "{index}");
        for confirmed in [json!(null), json!("unrecognized")] {
            let expected = if inside || !confirmed.is_null() { Ok(Payload::Ack) } else { ASKS };
            for op in ["click", "hotkey"] {
                let (mut bench, at, _) = look();
                let answer = match op {
                    "click" => bench.click_as_seen(at, json!({ "role": "button", "name": "取消" }), confirmed.clone()),
                    _ => bench.run(op, true, json!({ "keys": "space", "expect": { "role": "button", "name": "取消" }, "confirmed": confirmed })),
                };
                assert_eq!(answer, expected, "{index} {op} {confirmed}");
                assert_eq!(bench.journal().is_empty(), expected.is_err(), "{index} {op} {confirmed}");
            }
        }
    }
    // Neither the button nor the cursor speaks for the other.
    let mut desk = asking("换个颜色");
    desk.focused = Some(2);
    let mut bench = Bench::begun(desk);
    let at = bench.find("取消");
    let seen = bench.observe(at);
    assert_eq!((seen.control_in_dialog, seen.focused_in_dialog), (true, false));
    let mut bench = Bench::begun(asking("换个颜色"));
    let at = bench.find("新增");
    let seen = bench.observe(at);
    assert_eq!((seen.control_in_dialog, seen.focused_in_dialog), (false, true));
    assert!(!Bench::begun(world()).observe(Value::Null).control_in_dialog);
}

#[test]
fn does_not_take_a_card_or_a_whole_program_for_the_dialog() {
    let layer = |id: u32, parent: u32, role: &str, name: &str| {
        extra(json!({ "id": id, "parent": parent, "window": "1009", "role": role, "name": name, "bounds": { "x": 600, "y": 430, "width": 190, "height": 60 } }))
    };
    let cases: [(Vec<FakeControl>, bool); 8] = [
        (vec![], true),
        (vec![layer(80, 90, "container", "")], true),
        (vec![layer(80, 90, "custom", " "), layer(81, 80, "container", "\u{200b}")], true),
        (vec![layer(80, 90, "container", "张三 816.00")], false),
        (vec![layer(80, 90, "custom", "订单 20261227-0001")], false),
        (vec![layer(80, 90, "container", "张三 816.00"), layer(81, 80, "container", "")], false),
        (vec![layer(80, 90, "container", ""), layer(81, 80, "container", "张三 816.00")], false),
        (vec![layer(80, 90, "text", "张三")], false),
    ];
    for (layers, inside) in cases {
        for name in ["取消", "关闭"] {
            let mut desk = asking("换个颜色");
            desk.control(93).name = name.into();
            desk.control(93).parent = layers.last().map_or(Some(90), |layer| Some(layer.id));
            let shown: Vec<String> = layers.iter().map(|layer| layer.name.clone()).collect();
            let at = desk.controls.len() - 1;
            desk.controls.splice(at..at, layers.clone());
            let mut bench = Bench::begun(desk.clone());
            let place = bench.find(name);
            let seen = bench.observe(place);
            assert_eq!((seen.control_in_dialog, seen.focused_in_dialog), (inside, inside), "{name} {shown:?}");
            for op in ["click", "hotkey"] {
                assert_eq!(press_either_way(&desk, op, name, &Value::Null), if inside { Ok(Payload::Ack) } else { ASKS }, "{op} {name} {shown:?}");
                assert_eq!(press_either_way(&desk, op, name, &json!("unrecognized")), Ok(Payload::Ack), "{op} {name} {shown:?}");
            }
        }
    }
    // A block with the same name around it is how a button is drawn. It is not what the dialog says either.
    for (name, drawn, expected) in [("取消", "取 消", Ok(Payload::Ack)), ("关闭", "关闭", Ok(Payload::Ack)), ("×", "×", Ok(Payload::Ack))] {
        let mut desk = asking("换个颜色");
        desk.control(93).name = name.into();
        desk.control(93).parent = Some(80);
        desk.controls.insert(desk.controls.len() - 1, layer(80, 90, "custom", drawn));
        let mut bench = Bench::begun(desk.clone());
        let nodes = bench.tree();
        let at = json!({ "snapshotId": nodes.0, "ref": nodes.1.iter().find(|node| node.name == name && node.role == Role::Button).unwrap().reference });
        let seen = bench.observe(at);
        assert_eq!((seen.control_in_dialog, seen.focused_in_dialog), (true, true), "{name}");
        assert_eq!(press_either_way(&desk, "hotkey", name, &Value::Null), expected, "{name}");
    }
    // The words on a button of the dialog are in the dialog, whatever that button is called.
    for role in ["button", "split-button", "menu-item", "link"] {
        let mut desk = asking("换个颜色");
        desk.control(93).name = "刷新".into();
        desk.control(93).role = Role::Text;
        desk.control(93).parent = Some(80);
        desk.controls.insert(desk.controls.len() - 1, layer(80, 90, role, "收起"));
        let mut bench = Bench::begun(desk);
        let at = bench.find("刷新");
        assert!(bench.observe(at).control_in_dialog, "{role}");
    }
    // A small program whose own window is a dialog: Cancel on it cancels an order just as well.
    for name in ["取消", "关闭"] {
        let mut desk = world();
        desk.windows[0].window_class = "#32770".into();
        desk.control(2).name = name.into();
        desk.focused = Some(2);
        let mut bench = Bench::begun(desk.clone());
        let at = bench.find(name);
        let seen = bench.observe(at);
        assert!(seen.dialog.is_some() && !seen.dialog_unread && !seen.control_in_dialog && !seen.focused_in_dialog, "{name}");
        for op in ["click", "hotkey"] {
            assert_eq!(press_either_way(&desk, op, name, &Value::Null), ASKS, "{op} {name}");
            assert_eq!(press_either_way(&desk, op, name, &json!("unrecognized")), Ok(Payload::Ack), "{op} {name}");
        }
    }
}

#[test]
fn asks_about_every_button_of_a_dialog_it_did_not_read_in_full() {
    for (unread, name, confirmed, expected) in [
        (false, "保存", json!(null), Ok(Payload::Ack)),
        (false, "返回", json!(null), Ok(Payload::Ack)),
        (true, "保存", json!(null), ASKS),
        (true, "返回", json!(null), ASKS),
        (true, "取消", json!(null), ASKS),
        // It is still what it says, and that is more than a button nobody knows.
        (true, "确定", json!(null), ASKS),
        (true, "确定", json!("submit"), Ok(Payload::Ack)),
        (true, "保存", json!("unrecognized"), Ok(Payload::Ack)),
        (true, "确定", json!("unrecognized"), Err(Failure::ControlChanged)),
        (true, "删除", json!("unrecognized"), Err(Failure::ControlChanged)),
        (true, "付款", json!("unrecognized"), PAYS),
    ] {
        for op in ["click", "hotkey"] {
            let mut desk = asking("换个颜色");
            desk.control(93).name = name.into();
            if unread {
                desk.controls.push(extra(json!({ "id": 100, "parent": 90, "window": "1009", "role": "container", "name": "", "silent": true })));
            }
            desk.control(92).name = "别的".into();
            let mut bench = Bench::begun(desk);
            let at = bench.find(name);
            let expect = json!({ "role": "button", "name": name });
            let answer = match op {
                "click" => bench.click_as_seen(at, expect, confirmed.clone()),
                _ => bench.run(op, true, json!({ "keys": "space", "expect": expect, "confirmed": confirmed })),
            };
            assert_eq!(answer, expected, "{op} {unread} {name} {confirmed}");
        }
    }
}

#[test]
fn tells_the_close_button_of_the_window_from_one_that_is_drawn_somewhere() {
    let crossed = |change: fn(&mut World)| {
        let mut desk = world();
        desk.control(2).name = "×".into();
        change(&mut desk);
        desk.focused = Some(2);
        desk
    };
    type Change = fn(&mut World);
    let cases: [(Change, bool); 5] = [
        // On a page of the program, and on a line of a list.
        (|_| {}, false),
        (
            |desk| {
                let row = extra(json!({ "id": 40, "parent": 1, "role": "list-item", "name": "张三 816.00", "bounds": { "x": 110, "y": 90, "width": 400, "height": 40 } }));
                desk.controls.insert(1, row);
                desk.control(2).parent = Some(40);
            },
            false,
        ),
        (|desk| desk.control(2).title_bar = true, true),
        // Under a dialog it is still that one.
        (
            |desk| {
                desk.windows[0].window_class = "#32770".into();
                desk.control(2).title_bar = true;
            },
            true,
        ),
        (|desk| desk.windows[0].window_class = "#32770".into(), false),
    ];
    for (index, (change, title_bar)) in cases.into_iter().enumerate() {
        let desk = crossed(change);
        let mut bench = Bench::begun(desk.clone());
        let at = bench.find("×");
        assert_eq!(bench.observe(at).control_in_title_bar, title_bar, "{index}");
        assert!(!bench.observe(Value::Null).control_in_title_bar, "{index}");
        assert_eq!(press_either_way(&desk, "click", "×", &Value::Null), if title_bar { Ok(Payload::Ack) } else { ASKS }, "{index}");
        assert_eq!(press_either_way(&desk, "click", "×", &json!("unrecognized")), Ok(Payload::Ack), "{index}");
        // Nobody puts the cursor on the title bar: a key is judged by itself.
        assert_eq!(press_either_way(&desk, "hotkey", "×", &Value::Null), ASKS, "{index}");
    }
    // On the dialog itself it is a way back, on a card of it it is not.
    for (name, expected) in [("", Ok(Payload::Ack)), ("张三 816.00", ASKS)] {
        let mut desk = asking_with("×", &[json!({ "role": "text", "name": "换个颜色" })]);
        desk.controls.insert(
            desk.controls.len() - 2,
            extra(json!({ "id": 80, "parent": 90, "window": "1009", "role": "container", "name": name, "bounds": { "x": 600, "y": 430, "width": 190, "height": 60 } })),
        );
        desk.control(93).parent = Some(80);
        for op in ["click", "hotkey"] {
            assert_eq!(press_either_way(&desk, op, "×", &Value::Null), expected, "{op} {name}");
        }
    }
}

#[test]
fn does_not_answer_what_a_dialog_asks_without_a_nod() {
    for (asked, name, kind, pays) in [
        ("要修改这张单子吗", "修改", "unrecognized", false),
        ("修改后不能恢复，请核对", "修改", "unrecognized", false),
        ("是否新增采购单？", "新增", "unrecognized", false),
        ("未保存的内容会丢失，要刷新吗", "刷新", "unrecognized", false),
        ("返回后已填的内容将清空，要返回吗", "返回", "unrecognized", false),
        ("保存后将自动提交审核，是否继续？", "保存", "submit", false),
        ("保存后立即付款，确定吗", "保存", "submit", true),
    ] {
        for op in ["click", "hotkey"] {
            for (confirmed, expected) in [(json!(null), ASKS), (json!("delete"), Err(Failure::ControlChanged)), (json!(kind), Ok(Payload::Ack))] {
                let mut desk = asking(asked);
                desk.control(93).name = name.into();
                let mut bench = Bench::begun(desk);
                let at = bench.find(name);
                let expect = json!({ "role": "button", "name": name });
                let answer = match op {
                    "click" => bench.click_as_seen(at, expect, confirmed.clone()),
                    _ => bench.run(op, true, json!({ "keys": "space", "expect": expect, "confirmed": confirmed })),
                };
                assert_eq!(answer, if pays { PAYS } else { expected }, "{op} {asked} {name} {confirmed}");
                assert_eq!(bench.journal().is_empty(), answer.is_err(), "{op} {asked} {name} {confirmed}");
            }
        }
    }
}

#[test]
fn does_not_click_through_to_a_popup_that_came_up_meanwhile() {
    // Before the check, and between the check and the click.
    for moment in ["session", "send-look"] {
        let mut bench = Bench::begun(world());
        let at = bench.find("新增");
        let mut sessions = 0;
        bench.shared.before(move |what, world| {
            sessions += u32::from(what == "session");
            let now = if moment == "session" { what == "window" } else { sessions == 2 };
            if now && world.popup.is_none() {
                world.popup = Some(popup(world));
                world.controls.extend(popup_controls("好了"));
            }
        });
        let answer = bench.run("click", true, json!({ "at": at, "count": 1, "expect": { "role": "button", "name": "新增" }, "confirmed": null }));
        assert_eq!(answer, Err(Failure::SnapshotStale), "{moment}");
        assert!(bench.journal().is_empty());
    }
}

#[test]
fn looks_once_more_right_before_the_hand_moves() {
    type Change = fn(&mut World);
    let cases: [(Change, Failure); 3] = [
        (|world| world.session = Session::SecureDesktop, Failure::BlockedSession),
        (|world| world.foreground = Some(stranger()), Failure::TargetNotForeground),
        (|world| world.cover = Some((Rect { x: 0, y: 0, width: 2_000, height: 2_000 }, stranger())), Failure::TargetCovered),
    ];
    for (change, expected) in cases {
        let mut bench = Bench::begun(world());
        let at = bench.find("新增");
        let mut landed = false;
        bench.shared.before(move |what, world| {
            // The check of where it would land is the last one of the long ones.
            if landed && what == "session" {
                change(world);
            }
            landed |= what == "element_at";
        });
        assert_eq!(bench.run("click", true, json!({ "at": at, "count": 1, "expect": { "role": "button", "name": "新增" }, "confirmed": null })), Err(expected));
        assert!(bench.journal().is_empty());
    }
}

#[test]
fn takes_only_the_newest_list_and_each_only_once() {
    let mut bench = Bench::begun(world());
    let old = bench.find("新增");
    let new = bench.find("新增");
    let click = |at: &Value| json!({ "at": at, "count": 1, "expect": { "role": "button", "name": "新增" }, "confirmed": null });
    assert_eq!(bench.run("click", true, click(&old)), Err(Failure::SnapshotStale));
    assert_eq!(bench.run("click", true, click(&json!({ "snapshotId": new["snapshotId"], "ref": "e99" }))), Err(Failure::ControlGone));
    assert_eq!(bench.run("click", true, click(&new)), Ok(Payload::Ack));
    assert_eq!(bench.run("click", true, click(&new)), Err(Failure::SnapshotStale));
    assert_eq!(bench.run("hotkey", true, json!({ "keys": "tab", "expect": null, "confirmed": null })), Err(Failure::SnapshotStale));
    // Going on after a pause starts afresh as well.
    let at = bench.find("新增");
    bench.run("begin", true, json!({ "pauseOnInput": true })).unwrap();
    assert_eq!(bench.run("click", true, click(&at)), Err(Failure::SnapshotStale));
}

#[test]
fn turns_a_place_in_the_picture_into_a_place_on_the_screen() {
    let mut bench = Bench::begun(world());
    let Ok(Payload::Image { snapshot_id, width, height, data, .. }) = bench.run("capture_region", true, json!({ "maxEdge": 1600 })) else { panic!() };
    assert_eq!((width, height), (600, 400));
    assert!(data.starts_with("iVBORw0KGgo"));
    // The middle of the button at 120,100: half the size, counted from the corner of the window.
    let at = json!({ "snapshotId": snapshot_id, "x": 30, "y": 17 });
    let seen = bench.observe(at.clone());
    assert_eq!(seen.control.map(|control| control.name).as_deref(), Some("新增"));
    assert_eq!(bench.run("click", true, json!({ "at": at, "count": 1, "expect": { "role": "button", "name": "新增" }, "confirmed": null })), Ok(Payload::Ack));
    assert_eq!(bench.journal(), ["click 新增"]);
    let Ok(Payload::Image { snapshot_id, .. }) = bench.run("capture_region", true, json!({ "maxEdge": 1600 })) else { panic!() };
    let outside = json!({ "at": { "snapshotId": snapshot_id, "x": 600, "y": 10 }, "count": 1, "expect": null, "confirmed": "unrecognized" });
    assert_eq!(bench.run("click", true, outside), Err(Failure::OutsideWindow));
}

#[test]
fn throws_a_picture_away_when_something_private_came_up_meanwhile() {
    let mut bench = Bench::begun(world());
    bench.shared.before(|what, world| {
        if what == "capture" {
            world.windows[0].title = "登录".into()
        }
    });
    assert_eq!(bench.run("capture_region", true, json!({ "maxEdge": 1600 })), Err(Failure::BlockedTitle));
    let mut bench = Bench::begun(world());
    bench.shared.before(|what, world| {
        if what == "children" {
            world.password = Some(true)
        }
    });
    assert_eq!(bench.run("inspect_tree", true, json!({ "maxNodes": 800, "maxDepth": 40 })), Err(Failure::BlockedPassword));
    // A harmless one as well: what was read or drawn is of the time before it.
    for (what, op, params) in [("capture", "capture_region", json!({ "maxEdge": 1600 })), ("children", "inspect_tree", json!({ "maxNodes": 800, "maxDepth": 40 }))] {
        let mut bench = Bench::begun(world());
        bench.shared.before(move |asked, world| {
            if asked == what {
                world.popup = Some(popup(world))
            }
        });
        assert_eq!(bench.run(op, true, params), Err(Failure::SnapshotStale), "{op}");
    }
    let mut bench = Bench::begun(world());
    bench.change(|world| world.picture_bytes = 4 * 1024 * 1024);
    assert_eq!(bench.run("capture_region", true, json!({ "maxEdge": 1600 })), Err(Failure::CaptureFailed));
}

#[test]
fn lists_what_can_be_seen_and_says_when_it_left_something_out() {
    let mut bench = Bench::begun(world());
    bench.change(|world| {
        world.control(9).bounds = None;
        world.controls.push(serde_json::from_value(json!({ "id": 30, "parent": 1, "role": "container", "name": " ", "bounds": { "x": 100, "y": 700, "width": 600, "height": 60 } })).unwrap());
        world.controls.push(serde_json::from_value(json!({ "id": 31, "parent": 30, "role": "button", "name": "导出", "bounds": { "x": 120, "y": 710, "width": 60, "height": 30 } })).unwrap());
        world.control(3).value = Some(format!("{}尾", "长".repeat(500)));
    });
    let (_, nodes) = bench.tree();
    let names: Vec<&str> = nodes.iter().map(|node| node.name.as_str()).collect();
    // The window itself goes by its title, which is told anyway.
    assert_eq!(names, ["新增", "数量", "提交", "付款", "备注", "单价", "保存", "导出"]);
    assert_eq!(nodes.iter().map(|node| node.depth).collect::<Vec<_>>(), [0; 8]);
    assert_eq!(nodes[1].value.as_deref().map(|value| value.encode_utf16().count()), Some(200));
    let Ok(Payload::Tree { nodes, truncated, .. }) = bench.run("inspect_tree", true, json!({ "maxNodes": 3, "maxDepth": 40 })) else { panic!() };
    assert!(nodes.len() == 3 && truncated);
    let Ok(Payload::Tree { nodes, truncated, .. }) = bench.run("inspect_tree", true, json!({ "maxNodes": 800, "maxDepth": 1 })) else { panic!() };
    assert!(nodes.len() == 7 && truncated);
}

#[test]
fn replaces_or_goes_on_with_what_is_in_a_box() {
    let mut bench = Bench::begun(world());
    assert_eq!(bench.fill("edit", "数量", "12.5", true), Ok(Payload::Ack));
    assert_eq!(bench.value(3).as_deref(), Some("12.5"));
    assert_eq!(bench.journal(), ["press home", "press shift+end", "type 12.5"]);
    assert_eq!(bench.fill("edit", "数量", "0", false), Ok(Payload::Ack));
    assert_eq!(bench.value(3).as_deref(), Some("12.50"));
    assert_eq!(bench.fill("edit", "数量", "", true), Ok(Payload::Ack));
    assert_eq!(bench.value(3).as_deref(), Some(""));
    assert!(!bench.shared.lock().holds_anything());
}

#[test]
fn selects_a_cell_by_clicking_it() {
    let mut bench = Bench::begun(world());
    assert_eq!(bench.fill("cell", "单价", "9.9", true), Ok(Payload::Ack));
    assert_eq!(bench.journal(), ["click 单价", "type 9.9"]);
    assert_eq!(bench.value(7).as_deref(), Some("9.9"));
}

#[test]
fn stops_typing_into_a_cell_when_the_cursor_goes_to_another_one() {
    type Change = fn(&mut World);
    // The next cell, a small box of its own opened in the cell, and the same kind of box belonging to the table instead.
    let next: Change = |world| world.focused = Some(80);
    let opened: Change = |world| world.focused = Some(81);
    let floating: Change = |world| {
        world.control(82).bounds = Some(Rect { x: 602, y: 302, width: 76, height: 20 });
        world.focused = Some(82);
    };
    let moved: Change = |world| world.control(82).bounds.as_mut().unwrap().x = 682;
    let table: Change = |world| world.focused = Some(1);
    // The box was closed and the cell itself is only selected again: the next letters would start all over in it.
    let closed: Change = |world| world.focused = Some(7);
    let nowhere: Change = |world| world.focused = None;
    let second: Change = |world| world.focused = Some(84);
    // Something else that opens right there: a list to pick from, and a box for a password.
    let listed: Change = |world| {
        world.control(83).bounds = Some(Rect { x: 600, y: 300, width: 80, height: 90 });
        world.focused = Some(83);
    };
    let secret: Change = |world| {
        world.control(81).role = Role::Password;
        world.focused = Some(81);
    };
    let stays = Ok(Payload::Ack);
    let stops = Err(Failure::InputRejected);
    let long = "0123456789".repeat(4);
    // What happens right before the n-th letter, what is typed, and how many letters may be out by the time it stops.
    type Case<'a> = (&'a [(usize, Change)], &'a str, &'a Result<Payload, Failure>, usize);
    let cases: [Case; 21] = [
        (&[], &long, &stays, 40),
        (&[(2, opened)], &long, &stays, 40),
        (&[(2, floating)], &long, &stays, 40),
        // It takes its time to open.
        (&[(20, opened)], &long, &stays, 40),
        (&[(0, table), (18, floating)], &long, &stays, 40),
        (&[(0, table)], &long, &stays, 40),
        // On to the next one: at once, later on, and back to the table after the box was closed.
        (&[(11, next)], &long, &stops, 16),
        (&[(20, next)], &long, &stops, 32),
        (&[(2, opened), (11, next)], &long, &stops, 16),
        (&[(2, opened), (20, next)], &long, &stops, 32),
        (&[(2, opened), (20, table)], &long, &stops, 32),
        (&[(2, opened), (20, closed)], &long, &stops, 32),
        (&[(0, table), (2, floating), (20, closed)], &long, &stops, 32),
        (&[(2, floating), (20, moved)], &long, &stops, 32),
        (&[(2, opened), (20, nowhere)], &long, &stops, 32),
        // Another small box in the very same cell is another place all the same.
        (&[(2, opened), (20, second)], &long, &stops, 32),
        (&[(2, opened), (39, second)], &long, &stops, 40),
        (&[(2, listed)], &long, &stops, 16),
        (&[(2, secret)], &long, &stops, 16),
        // Within the last letters, too: some of them are somewhere else.
        (&[(5, next)], "01234567", &stops, 8),
        (&[(2, opened), (39, next)], &long, &stops, 40),
    ];
    for (index, (changes, text, expected, out)) in cases.into_iter().enumerate() {
        let mut desk = world();
        desk.controls.push(extra(json!({ "id": 80, "parent": 1, "role": "cell", "name": "金额", "value": "", "bounds": { "x": 680, "y": 300, "width": 80, "height": 24 } })));
        desk.controls.push(extra(json!({ "id": 81, "parent": 7, "role": "edit", "name": "", "value": "" })));
        desk.controls.push(extra(json!({ "id": 82, "parent": 1, "role": "edit", "name": "", "value": "" })));
        desk.controls.push(extra(json!({ "id": 83, "parent": 1, "role": "list-item", "name": "" })));
        desk.controls.push(extra(json!({ "id": 84, "parent": 7, "role": "edit", "name": "", "value": "" })));
        let mut bench = Bench::begun(desk);
        let at = bench.find("单价");
        let changes = changes.to_vec();
        let letters = Arc::new(AtomicU64::new(0));
        let typed = letters.clone();
        bench.shared.before(move |what, world| {
            // The click that selects the cell comes first. Moment 0 is right after it.
            let letter = match what {
                _ if world.journal.is_empty() => return,
                "press" => typed.fetch_add(1, Ordering::SeqCst) as usize + 1,
                "focused" if typed.load(Ordering::SeqCst) == 0 => 0,
                _ => return,
            };
            for (_, change) in changes.iter().filter(|(moment, _)| *moment == letter) {
                change(world);
            }
        });
        let answer = bench.run("type_text", true, json!({ "at": at, "text": text, "replace": true, "expect": { "role": "cell", "name": "单价" }, "confirmed": null }));
        assert_eq!(&answer, expected, "number {index}");
        assert_eq!(letters.load(Ordering::SeqCst) as usize, out, "number {index}");
    }
}

#[test]
fn clicks_into_a_box_that_does_not_take_the_focus_otherwise_and_gives_up_when_that_fails() {
    let mut bench = Bench::begun(world());
    bench.change(|world| world.control(3).refuses_focus = true);
    assert_eq!(bench.fill("edit", "数量", "12", true), Err(Failure::InputRejected));
    // One click into it, and not a single letter.
    assert_eq!(bench.journal(), ["click 数量"]);
}

#[test]
fn types_nothing_when_the_cursor_ends_up_in_a_password_or_not_in_the_table() {
    let mut bench = Bench::begun(world());
    let at = bench.find("数量");
    bench.shared.before(|what, world| {
        if what == "focus" {
            world.control(3).role = Role::Password
        }
    });
    assert_eq!(bench.run("type_text", true, json!({ "at": at, "text": "12", "replace": true, "expect": { "role": "edit", "name": "数量" }, "confirmed": null })), Err(Failure::ControlChanged));
    assert!(bench.journal().is_empty(), "{:?}", bench.journal());

    // A cell that does not get selected: the cursor stays in the box it was in.
    let mut bench = Bench::begun(world());
    bench.change(|world| {
        world.control(7).refuses_focus = true;
        world.focused = Some(3);
    });
    assert_eq!(bench.fill("cell", "单价", "9.9", true), Err(Failure::InputRejected));
    assert_eq!(bench.journal(), ["click 单价"]);
    assert_eq!(bench.value(3).as_deref(), Some("1"));
}

#[test]
fn writes_lines_only_through_the_system_and_never_presses_enter() {
    let mut bench = Bench::begun(world());
    assert_eq!(bench.fill("document", "备注", "第一行\n第二行", true), Ok(Payload::Ack));
    assert_eq!(bench.value(6).as_deref(), Some("第一行\n第二行"));
    assert_eq!(bench.journal(), ["insert \"第一行\\n第二行\" into 备注"]);
    // A single line goes by the keyboard when the box does not take it otherwise.
    bench.change(|world| {
        world.control(6).takes_lines = false;
        world.journal.clear();
    });
    assert_eq!(bench.fill("document", "备注", "第三行\n第四行", true), Err(Failure::LineBreak));
    assert_eq!(bench.fill("edit", "数量", "1\n2", true), Err(Failure::LineBreak));
    assert!(bench.journal().is_empty(), "not a letter of it");
    assert_eq!(bench.fill("document", "备注", "一行", true), Ok(Payload::Ack));
    assert_eq!(bench.value(6).as_deref(), Some("一行"));
    assert!(bench.journal().iter().all(|line| !line.contains("enter")));
}

#[test]
fn writes_nothing_when_it_is_stopped_right_before_it_writes() {
    // In the last look, and after the text there was selected.
    for moment in ["session", "insert_lines"] {
        for (stop, expected) in [("escape", Failure::Aborted), ("customer", Failure::CustomerInput)] {
            let mut bench = Bench::begun(world());
            let at = bench.find("备注");
            let gate = bench.gate.clone();
            let mut landed = false;
            let reached = Arc::new(AtomicU64::new(0));
            let writing = reached.clone();
            bench.shared.before(move |what, _| {
                writing.fetch_add(u64::from(what == "insert_lines"), Ordering::SeqCst);
                if landed && what == moment {
                    if stop == "escape" { gate.shut_at_once() } else { _ = gate.touch() }
                }
                landed |= what == "element_at";
            });
            let answer = bench.run("type_text", true, json!({ "at": at, "text": "停了以后写的", "replace": true, "expect": { "role": "document", "name": "备注" }, "confirmed": null }));
            assert_eq!(answer, Err(expected), "{moment} {stop}");
            // Stopped in the last look, it does not even select what is there.
            assert_eq!(reached.load(Ordering::SeqCst), u64::from(moment == "insert_lines"), "{moment} {stop}");
            assert_eq!(bench.value(6).as_deref(), Some(""), "{moment} {stop}");
            assert!(bench.journal().is_empty(), "{moment} {stop}");
        }
    }
}

#[test]
fn takes_no_focus_and_brings_nothing_to_the_front_after_it_is_stopped() {
    let mut bench = Bench::begun(world());
    let at = bench.find("数量");
    let gate = bench.gate.clone();
    let mut landed = false;
    bench.shared.before(move |what, _| {
        if landed && what == "session" {
            gate.shut_at_once();
        }
        landed |= what == "element_at";
    });
    let answer = bench.run("type_text", true, json!({ "at": at, "text": "12", "replace": true, "expect": { "role": "edit", "name": "数量" }, "confirmed": null }));
    assert_eq!(answer, Err(Failure::Aborted));
    assert_eq!(bench.shared.lock().focused, None);
}

#[test]
fn takes_its_own_press_back_when_it_would_land_somewhere_else_or_too_late() {
    let press = |bench: &mut Bench, at: Value| bench.run("click", true, json!({ "at": at, "count": 1, "expect": { "role": "button", "name": "新增" }, "confirmed": null }));
    // Something moved the mouse between our move and our press.
    let mut bench = Bench::begun(world());
    let at = bench.find("新增");
    bench.shared.before(|what, world| {
        if what == "press" {
            world.cursor = (440, 615);
        }
    });
    assert_eq!(press(&mut bench, at), Err(Failure::InputRejected));
    assert!(bench.journal().is_empty());
    // Stopped, or the customer came in, when half of it was on the way.
    for (stop, expected) in [("escape", Failure::Aborted), ("customer", Failure::CustomerInput)] {
        let mut bench = Bench::begun(world());
        let at = bench.find("新增");
        let gate = bench.gate.clone();
        bench.shared.before(move |what, _| {
            if what == "press" {
                if stop == "escape" { gate.shut_at_once() } else { _ = gate.touch() }
            }
        });
        assert_eq!(press(&mut bench, at), Err(expected), "{stop}");
        assert!(bench.journal().is_empty(), "{stop}");
    }
    // Ctrl is down already: S does not get through, and Ctrl comes up again.
    let mut bench = Bench::begun(world());
    bench.change(|world| world.focused = Some(3));
    bench.tree();
    let gate = bench.gate.clone();
    let mut presses = 0;
    bench.shared.before(move |what, _| {
        presses += u32::from(what == "press");
        if presses == 2 {
            gate.shut_at_once();
        }
    });
    assert_eq!(bench.run("hotkey", true, json!({ "keys": "ctrl+s", "expect": { "role": "edit", "name": "数量" }, "confirmed": null })), Err(Failure::Aborted));
    assert!(bench.journal().is_empty());
    assert!(!bench.shared.lock().holds_anything(), "nothing stays pressed");
}

#[test]
fn asks_before_it_writes_a_formula_that_reaches_outside_and_writes_no_control_characters() {
    let mut bench = Bench::begun(world());
    assert_eq!(bench.fill("cell", "单价", "=WEBSERVICE(\"a\")", true), Err(Failure::NeedsConfirmation));
    for text in ["a\tb", "a\rb", "\u{1b}", "\u{8}"] {
        assert_eq!(bench.fill("edit", "数量", text, true), Err(Failure::BadRequest));
    }
    assert_eq!(bench.fill("edit", "数量", &"长".repeat(2_001), true), Err(Failure::BadRequest));
    assert!(bench.journal().is_empty());
}

#[test]
fn stops_typing_when_the_cursor_is_somewhere_else_or_the_window_is_not_in_front() {
    type Change = fn(&mut World);
    let cases: [(Change, Failure); 4] = [
        (|world| world.focused = Some(9), Failure::InputRejected),
        (|world| world.focused = None, Failure::InputRejected),
        (|world| world.foreground = Some(stranger()), Failure::TargetNotForeground),
        (|world| world.accepts = Some(5), Failure::InputRejected),
    ];
    for (change, expected) in cases {
        let mut bench = Bench::begun(world());
        let at = bench.find("数量");
        let mut sent = 0;
        bench.shared.before(move |what, world| {
            sent += u32::from(what == "send");
            // Two keys and the first sixteen letters are out.
            if sent == 3 && what == "session" || (sent == 4 && what == "send") {
                change(world);
            }
        });
        let answer = bench.run("type_text", true, json!({ "at": at, "text": "零一二三四五六七八九".repeat(10), "replace": true, "expect": { "role": "edit", "name": "数量" }, "confirmed": null }));
        assert_eq!(answer, Err(expected));
        assert!(bench.value(3).unwrap().chars().count() <= 32);
        assert!(!bench.shared.lock().holds_anything(), "whatever was pressed is let go");
    }
}

#[test]
fn stops_at_once_in_the_middle_of_a_long_text() {
    // What was on its way when it stopped does not arrive either. Only when time is up the letters at hand are finished.
    for (stop, expected, letters) in [("cancel", Failure::Aborted, 0), ("escape", Failure::Aborted, 0), ("customer", Failure::CustomerInput, 0), ("time", Failure::LimitReached, 16)] {
        let mut bench = Bench::begun(world());
        let at = bench.find("数量");
        let (gate, time, seq) = (bench.gate.clone(), bench.time.clone(), bench.seq + 1);
        let mut sent = 0;
        bench.shared.before(move |what, _| {
            sent += u32::from(what == "send");
            if sent != 3 {
                return;
            }
            match stop {
                "customer" => {
                    gate.touch();
                }
                "escape" => gate.shut_at_once(),
                "time" => {
                    time.fetch_add(MAX_RUN_MS, Ordering::SeqCst);
                }
                // The one who stops does not wait for the lock here: it is this very thread.
                _ => {
                    let gate = gate.clone();
                    std::thread::spawn(move || gate.cancel(seq));
                    std::thread::sleep(std::time::Duration::from_millis(50));
                }
            }
        });
        let answer = bench.run("type_text", true, json!({ "at": at, "text": "零一二三四五六七八九".repeat(10), "replace": true, "expect": { "role": "edit", "name": "数量" }, "confirmed": null }));
        assert_eq!(answer, Err(expected), "{stop}");
        let value = bench.value(3).unwrap();
        assert_eq!(if value == "1" { 0 } else { value.chars().count() }, letters, "{stop}");
        assert!(!bench.shared.lock().holds_anything(), "{stop}");
    }
}

#[test]
fn does_not_act_after_the_customer_moved_until_it_has_looked_again() {
    let mut bench = Bench::begun(world());
    let at = bench.find("新增");
    let click = json!({ "at": at, "count": 1, "expect": { "role": "button", "name": "新增" }, "confirmed": null });
    bench.gate.touch();
    assert_eq!(bench.run("click", true, click.clone()), Err(Failure::CustomerInput));
    bench.observe(Value::Null);
    assert_eq!(bench.run("click", true, click), Ok(Payload::Ack));
}

#[test]
fn presses_only_the_keys_on_the_list_and_only_where_the_cursor_was() {
    let mut bench = Bench::begun(world());
    bench.change(|world| world.focused = Some(3));
    bench.tree();
    let press = |keys: &str, name: &str, confirmed: Value| json!({ "keys": keys, "expect": { "role": "edit", "name": name }, "confirmed": confirmed });
    for keys in ["alt+f4", "win+r", "ctrl+v", "esc", "Tab"] {
        assert_eq!(bench.run("hotkey", true, press(keys, "数量", Value::Null)), Err(Failure::BlockedKey), "{keys}");
    }
    assert_eq!(bench.run("hotkey", true, press("tab", "单价", Value::Null)), Err(Failure::ControlChanged));
    assert_eq!(bench.run("hotkey", true, json!({ "keys": "tab", "expect": null, "confirmed": null })), Err(Failure::ControlChanged));
    assert_eq!(bench.run("hotkey", true, press("enter", "数量", Value::Null)), Err(Failure::NeedsConfirmation));
    assert!(bench.journal().is_empty());
    assert_eq!(bench.run("hotkey", true, press("ctrl+s", "数量", Value::Null)), Ok(Payload::Ack));
    bench.tree();
    assert_eq!(bench.run("hotkey", true, press("enter", "数量", json!("submit"))), Ok(Payload::Ack));
    assert_eq!(bench.journal(), ["press ctrl+s", "press enter"]);
    assert!(!bench.shared.lock().holds_anything());
}

#[test]
fn turns_the_wheel_over_its_own_window_only() {
    let mut bench = Bench::begun(world());
    assert_eq!(bench.run("scroll", true, json!({ "at": null, "direction": "down", "amount": 2 })), Ok(Payload::Ack));
    let at = bench.find("备注");
    assert_eq!(bench.run("scroll", true, json!({ "at": at, "direction": "left", "amount": 1 })), Ok(Payload::Ack));
    assert_eq!(bench.journal(), ["wheel -240 at 700,480", "wheel -120 sideways at 320,400"]);
    bench.change(|world| world.cover = Some((Rect { x: 0, y: 0, width: 2_000, height: 2_000 }, stranger())));
    assert_eq!(bench.run("scroll", true, json!({ "at": null, "direction": "down", "amount": 1 })), Err(Failure::TargetCovered));
    assert_eq!(bench.run("scroll", true, json!({ "at": null, "direction": "down", "amount": 11 })), Err(Failure::BadRequest));
}

#[test]
fn does_not_turn_the_wheel_where_that_changes_a_value() {
    let mut desk = world();
    desk.controls.push(extra(json!({ "id": 50, "parent": 1, "role": "spinner", "name": "件数", "value": "3", "bounds": { "x": 700, "y": 300, "width": 120, "height": 28 } })));
    desk.controls.push(extra(json!({ "id": 51, "parent": 50, "role": "edit", "name": "件数", "value": "3", "bounds": { "x": 702, "y": 302, "width": 90, "height": 24 } })));
    // What is picked is written on the box, and that is where it lands.
    desk.controls.push(extra(json!({ "id": 56, "parent": 9, "role": "text", "name": "一号仓", "bounds": { "x": 740, "y": 205, "width": 40, "height": 18 } })));
    desk.controls.push(extra(json!({ "id": 52, "parent": 1, "role": "slider", "name": "音量", "bounds": { "x": 700, "y": 400, "width": 120, "height": 28 } })));
    // In the middle of the window, where it turns when it was not told where.
    desk.controls.push(extra(json!({ "id": 53, "parent": 1, "role": "container", "name": "右边", "bounds": { "x": 600, "y": 440, "width": 300, "height": 200 } })));
    // A list that a box let down: turning it only shows more of it.
    desk.controls.push(extra(json!({ "id": 54, "parent": 9, "role": "container", "name": "可以选的仓库", "bounds": { "x": 900, "y": 230, "width": 120, "height": 200 } })));
    desk.controls.push(extra(json!({ "id": 55, "parent": 54, "role": "list-item", "name": "二号仓", "bounds": { "x": 900, "y": 230, "width": 120, "height": 20 } })));
    let turn = |bench: &mut Bench, at: Value| bench.run("scroll", true, json!({ "at": at, "direction": "down", "amount": 3 }));
    for (name, expected) in [
        ("仓库", Err(Failure::TargetCovered)),
        ("件数", Err(Failure::TargetCovered)),
        ("音量", Err(Failure::TargetCovered)),
        // A box with its little arrows beside it, not around it: that it is a number does not show.
        ("数量", Err(Failure::TargetCovered)),
        ("右边", Ok(Payload::Ack)),
        ("二号仓", Ok(Payload::Ack)),
        ("备注", Ok(Payload::Ack)),
    ] {
        let mut bench = Bench::begun(desk.clone());
        let at = bench.find(name);
        assert_eq!(turn(&mut bench, at), expected, "{name}");
        assert_eq!(bench.journal().len(), usize::from(expected.is_ok()), "{name}");
    }
    let mut bench = Bench::begun(desk.clone());
    let at = json!({ "snapshotId": take_picture(&mut bench), "x": (760 - 100) / 2, "y": (214 - 80) / 2 });
    assert_eq!(turn(&mut bench, at), Err(Failure::TargetCovered), "by picture");
    bench.change(|world| world.control(52).bounds = Some(Rect { x: 640, y: 440, width: 200, height: 100 }));
    bench.change(|world| world.controls.swap(12, 13));
    assert_eq!(turn(&mut bench, Value::Null), Err(Failure::TargetCovered), "in the middle");
    // Nothing can be read there.
    bench.change(|world| world.controls.retain(|control| control.id == 2));
    assert_eq!(turn(&mut bench, Value::Null), Err(Failure::TargetCovered), "unreadable");
    // It may be in one of those, and there is no answer about it.
    let mut unanswered = desk.clone();
    unanswered.controls.push(extra(json!({ "id": 57, "parent": 53, "role": "text", "name": "说明", "bounds": { "x": 700, "y": 460, "width": 90, "height": 24 } })));
    for (parent, expected) in [(53, Ok(Payload::Ack)), (999, Err(Failure::TargetCovered))] {
        let mut bench = Bench::begun(unanswered.clone());
        let at = json!({ "snapshotId": take_picture(&mut bench), "x": (740 - 100) / 2, "y": (470 - 80) / 2 });
        bench.change(|world| world.control(57).parent = Some(parent));
        assert_eq!(turn(&mut bench, at), expected, "{parent}");
    }
    // The customer set the wheel to turn what the cursor is in. Not every program keeps to that, so both have to be harmless.
    for (focused, name, expected) in [
        (Some(9), "右边", Err(Failure::TargetCovered)),
        (Some(3), "右边", Err(Failure::TargetCovered)),
        (None, "右边", Err(Failure::TargetCovered)),
        (Some(6), "仓库", Err(Failure::TargetCovered)),
        (Some(6), "右边", Ok(Payload::Ack)),
    ] {
        let mut bench = Bench::begun(desk.clone());
        bench.change(|world| {
            world.wheel_follows_pointer = false;
            world.focused = focused;
        });
        let at = bench.find(name);
        assert_eq!(turn(&mut bench, at), expected, "{focused:?} {name}");
        assert_eq!(bench.journal().len(), usize::from(expected.is_ok()));
    }
}

#[test]
fn stops_for_good_when_it_no_longer_sees_its_own_hands() {
    for op in ["click", "hotkey", "scroll"] {
        let mut bench = Bench::begun(world());
        bench.change(|world| {
            world.deaf = true;
            world.focused = Some(3);
        });
        let at = bench.find("新增");
        let answer = match op {
            "click" => bench.run("click", true, json!({ "at": at, "count": 1, "expect": { "role": "button", "name": "新增" }, "confirmed": null })),
            "hotkey" => bench.run("hotkey", true, json!({ "keys": "tab", "expect": { "role": "edit", "name": "数量" }, "confirmed": null })),
            _ => bench.run("scroll", true, json!({ "at": null, "direction": "down", "amount": 1 })),
        };
        assert_eq!(answer, Err(Failure::Internal), "{op}");
        assert!(bench.gate.is_shut(), "{op}");
        assert_eq!(bench.run("observe", true, json!({ "at": null })), Err(Failure::Aborted), "{op}");
    }
}

#[test]
fn does_not_click_a_part_of_the_window_that_another_program_runs() {
    let mut bench = Bench::begun(world());
    bench.change(|world| world.guest = Some((Rect { x: 110, y: 90, width: 200, height: 60 }, 9)));
    assert_eq!(bench.click("新增", Value::Null), Err(Failure::TargetCovered));
    assert!(bench.journal().is_empty());
    assert_eq!(bench.fill("edit", "数量", "12", true), Ok(Payload::Ack));
    // Only there at the first look, or only at the last one.
    for first in [true, false] {
        let mut bench = Bench::begun(world());
        let mut looks = 0;
        bench.shared.before(move |what, world| {
            if what == "owner_at" {
                looks += 1;
                world.guest = ((looks == 1) == first).then_some((Rect { x: 110, y: 90, width: 200, height: 60 }, 9));
            }
        });
        assert!(bench.click("新增", Value::Null).is_err(), "{first}");
        assert!(bench.journal().is_empty(), "{first}");
    }
}

#[test]
fn leaves_no_key_down_however_it_is_stopped_in_the_middle_of_a_combination() {
    for stop in ["escape", "customer", "cancel", "lost"] {
        for (keys, when) in [("ctrl+a", 1), ("ctrl+s", 2), ("shift+tab", 2)] {
            let mut bench = Bench::begun(world());
            bench.change(|world| world.focused = Some(3));
            bench.tree();
            let (gate, watcher, seq) = (bench.gate.clone(), Watcher::new(bench.gate.clone()), bench.seq + 1);
            let mut presses = 0;
            bench.shared.before(move |what, _| {
                presses += u32::from(what == "press");
                if what != "press" || presses != when {
                    return;
                }
                match stop {
                    "escape" => watcher.escape(),
                    "customer" => watcher.input(),
                    "lost" => watcher.lost(),
                    // The one who stops it waits for the gate, so it has to be another thread.
                    _ => {
                        let gate = gate.clone();
                        std::thread::spawn(move || gate.cancel(seq));
                        std::thread::sleep(std::time::Duration::from_millis(30));
                    }
                }
            });
            let answer = bench.run("hotkey", true, json!({ "keys": keys, "expect": { "role": "edit", "name": "数量" }, "confirmed": null }));
            assert_eq!(answer, Err(if stop == "customer" { Failure::CustomerInput } else { Failure::Aborted }), "{keys} {stop}");
            assert!(bench.journal().is_empty() && !bench.shared.lock().holds_anything(), "{keys} {stop}");
        }
    }
    // The system took only a part of it, and it was stopped as well.
    for taken in 0..=4 {
        for when in 0..=2 {
            let mut bench = Bench::begun(world());
            bench.change(|world| world.focused = Some(3));
            bench.tree();
            bench.change(|world| world.accepts = Some(taken));
            let gate = bench.gate.clone();
            let mut presses = 0;
            bench.shared.before(move |what, _| {
                presses += u32::from(what == "press");
                if presses == when {
                    gate.shut_at_once();
                }
            });
            let answer = bench.run("hotkey", true, json!({ "keys": "ctrl+s", "expect": { "role": "edit", "name": "数量" }, "confirmed": null }));
            assert!(answer.is_err() && !bench.shared.lock().holds_anything(), "{taken} {when} {answer:?}");
        }
    }
}

#[test]
fn asks_whether_to_go_on_after_two_hundred_steps() {
    let mut bench = Bench::begun(world());
    let turn = json!({ "at": null, "direction": "down", "amount": 1 });
    for _ in 0..MAX_ACTIONS {
        assert_eq!(bench.run("scroll", true, turn.clone()), Ok(Payload::Ack));
    }
    assert_eq!(bench.run("scroll", true, turn.clone()), Err(Failure::LimitReached));
    // Looking is still fine: the customer is asked meanwhile.
    bench.observe(Value::Null);
    bench.run("begin", true, json!({ "pauseOnInput": true })).unwrap();
    assert_eq!(bench.run("scroll", true, turn), Ok(Payload::Ack));
}

#[test]
fn stays_with_the_one_window_it_began_with() {
    let mut bench = Bench::begun(world());
    let mut request = bench.request("begin", true, json!({ "pauseOnInput": true }));
    request.target.as_mut().unwrap().window_id = "7".into();
    bench.gate.open(request.seq);
    assert_eq!(bench.operator.handle(&request), Err(Failure::BadRequest));
    let mut request = bench.request("observe", true, json!({ "at": null }));
    request.target.as_mut().unwrap().signer = None;
    bench.gate.open(request.seq);
    assert_eq!(bench.operator.handle(&request), Err(Failure::BadRequest));
}

#[test]
fn asks_the_customer_to_come_to_the_front_and_does_not_insist() {
    let mut behind = world();
    behind.foreground = Some(stranger());
    behind.comes_to_front = false;
    let mut bench = Bench::begun(behind);
    assert_eq!(bench.run("inspect_tree", true, json!({ "maxNodes": 800, "maxDepth": 40 })), Err(Failure::TargetNotForeground));
    let mut behind = world();
    behind.foreground = Some(stranger());
    let mut bench = Bench::begun(behind);
    bench.tree();
}

#[test]
fn refuses_parameters_it_does_not_know() {
    let mut bench = Bench::begun(world());
    for (op, params) in [
        ("click", json!({ "at": { "snapshotId": "s1", "ref": "e1" }, "count": 3, "expect": null, "confirmed": null })),
        ("click", json!({ "at": null, "count": 1, "expect": null, "confirmed": null })),
        ("click", json!({ "at": { "snapshotId": "s1", "ref": "e1" }, "count": 1, "expect": null, "confirmed": "yes" })),
        ("observe", json!({ "at": null, "also": 1 })),
        ("capture_region", json!({ "maxEdge": 100, "region": null })),
        ("hotkey", json!({ "keys": 1 })),
    ] {
        assert_eq!(bench.run(op, true, params), Err(Failure::BadRequest), "{op}");
    }
}
