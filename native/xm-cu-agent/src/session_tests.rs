//! 一条一条的请求，全接在假桌面上。这里没有一个用例碰得到真的鼠标键盘。

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::{Value, json};

use crate::fake::{FakeControl, FakeDesktop, FakeHands, Shared, World};
use crate::gate::{Gate, MAX_ACTIONS, MAX_RUN_MS};
use crate::protocol::{Failure, Observation, Owner, Payload, Rect, Request, Role, Session, parse_request};
use crate::rules;
use crate::session::Operator;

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

#[test]
fn does_nothing_in_a_window_it_may_not_touch() {
    type Change = fn(&mut World);
    let cases: [(Change, Failure); 18] = [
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
        assert!(seen.control.is_none() && seen.focused.is_none() && seen.dialog_text.is_none());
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
    assert_eq!(seen.dialog_text.as_deref(), Some("提示 确定要删除这 3 条记录吗？"));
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
    assert_eq!(names, ["出库单", "新增", "数量", "提交", "付款", "备注", "单价", "保存", "导出"]);
    assert_eq!(nodes.iter().map(|node| node.depth).collect::<Vec<_>>(), [0, 1, 1, 1, 1, 1, 1, 1, 1]);
    assert_eq!(nodes[2].value.as_deref().map(|value| value.encode_utf16().count()), Some(200));
    let Ok(Payload::Tree { nodes, truncated, .. }) = bench.run("inspect_tree", true, json!({ "maxNodes": 3, "maxDepth": 40 })) else { panic!() };
    assert!(nodes.len() == 3 && truncated);
    let Ok(Payload::Tree { nodes, truncated, .. }) = bench.run("inspect_tree", true, json!({ "maxNodes": 800, "maxDepth": 0 })) else { panic!() };
    assert!(nodes.len() == 1 && truncated);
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
    assert_eq!(bench.run("type_text", true, json!({ "at": at, "text": "12", "replace": true, "expect": { "role": "edit", "name": "数量" }, "confirmed": null })), Err(Failure::InputRejected));
    assert!(bench.journal().iter().all(|line| line.starts_with("click")), "{:?}", bench.journal());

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
    for (stop, expected) in [("cancel", Failure::Aborted), ("escape", Failure::Aborted), ("customer", Failure::CustomerInput), ("time", Failure::LimitReached)] {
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
        assert_eq!(bench.value(3).unwrap().chars().count(), 16, "{stop}");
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
