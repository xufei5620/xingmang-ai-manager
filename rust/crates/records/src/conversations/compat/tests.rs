use super::*;
mod local;
mod merging;
mod privacy_checks;
use serde_json::{Value, json};

const OWNER: &str = "xm-account:7";

fn data(value: &Value) -> Vec<u8> {
    serde_json::to_vec(value).unwrap()
}

fn row(id: &str) -> Value {
    json!({
        "id": id, "title": "周报", "createdAt": 100, "updatedAt": 200,
        "settings": {"group":"GPT-中转/订阅","model":"example",
            "parameters":{"temperature":0.0,"topP":0.4,"seed":-3},
            "systemPrompt":"按日期排序"},
        "messages":[
            {"id":"q1","role":"user","status":"complete","content":"你好"},
            {"id":"a1","role":"assistant","status":"complete","content":"收到","reasoning":"思考记录"}
        ]
    })
}

fn transfer(rows: &[Value]) -> Vec<u8> {
    data(&json!({
        "format":"xingmang-data-transfer","version":1,
        "settings":{"anonymousUsage":false}, "conversations":rows
    }))
}

fn workspace() -> Workspace {
    Workspace::new(OWNER, 1).unwrap()
}

fn reopen(value: &Workspace) -> Workspace {
    Workspace::restore(OWNER, &value.snapshot().unwrap()).unwrap()
}

#[test]
fn portable_envelope_reopens_with_separate_reasoning_and_no_live_requests() {
    let mut chat = row("private-id");
    chat["messages"][1]["status"] = json!("streaming");
    chat["messages"][1]["requestId"] = json!("private-request");
    chat["draft"] = json!("准备下一句");
    chat["draftFiles"] = json!([{"name":"plan.md","size":4,"text":"正文"}]);
    let mut bytes = b"\xef\xbb\xbf".to_vec();
    bytes.extend(transfer(&[chat]));
    let mut w = workspace();
    let blank = w.active().id;
    let report = w.import_transfer(&bytes).unwrap();
    assert_eq!(report.added, 1);
    assert_eq!(w.active().id, blank);
    let raw = String::from_utf8(w.snapshot().unwrap()).unwrap();
    assert!(!raw.contains("private-id") && !raw.contains("private-request"));
    let mut w = reopen(&w);
    let id = w.conversations()[0].id;
    w.select(id).unwrap();
    let c = w.active();
    assert_eq!(c.draft, "准备下一句");
    assert_eq!(c.draft_files[0].text, "正文");
    assert_eq!(c.group, "GPT");
    assert_eq!(c.parameters.seed, Some(-3));
    assert_eq!(c.parameters.temperature, Some(0.0));
    assert_eq!(c.messages[1].status, Status::Canceled);
    assert_eq!(c.messages[1].reasoning, "思考记录");
    assert_eq!(w.busy_count(), 0);
    assert_eq!(w.import_transfer(&bytes).unwrap(), ImportReport::default());
}
