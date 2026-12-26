//! 收话、回话那一圈，接在内存里的管道上。

use std::io::{BufReader, Read, Write};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::fake::{FakeDesktop, FakeHands, Shared, World};
use crate::gate::Gate;
use crate::server::{Ending, Watcher, serve};
use crate::session::Operator;

struct Pipe {
    incoming: Receiver<Vec<u8>>,
    held: Vec<u8>,
}

impl Read for Pipe {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        if self.held.is_empty() {
            match self.incoming.recv() {
                Ok(bytes) => self.held = bytes,
                Err(_) => return Ok(0),
            }
        }
        let count = self.held.len().min(buffer.len());
        buffer[..count].copy_from_slice(&self.held[..count]);
        self.held.drain(..count);
        Ok(count)
    }
}

#[derive(Clone)]
struct Lines(Arc<Mutex<Sender<Value>>>, Arc<Mutex<Vec<u8>>>);

impl Write for Lines {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        let mut held = self.1.lock().unwrap();
        held.extend_from_slice(bytes);
        while let Some(end) = held.iter().position(|byte| *byte == b'\n') {
            let line: Vec<u8> = held.drain(..=end).collect();
            self.0.lock().unwrap().send(serde_json::from_slice(&line).unwrap()).map_err(|_| std::io::ErrorKind::BrokenPipe)?;
        }
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

struct Line {
    input: Option<Sender<Vec<u8>>>,
    output: Receiver<Value>,
    shared: Shared,
    gate: Arc<Gate>,
    watcher: Watcher,
    ending: JoinHandle<Ending>,
}

fn world() -> World {
    serde_json::from_str(include_str!("../examples/world.json")).unwrap()
}

fn target() -> Value {
    json!({ "windowId": "1001", "processId": 4200, "processStartedAt": "133700000000000000", "program": "d:\\inventory\\inventory.exe", "signer": "CN=Sample Software Ltd", "digest": null })
}

fn start() -> Line {
    let (input, incoming) = channel();
    let (sender, output) = channel();
    let shared = Shared::new(world());
    let began = Instant::now();
    let gate = Arc::new(Gate::new(Some(Box::new(FakeHands(shared.clone()))), Box::new(move || began.elapsed().as_millis() as u64)));
    let watcher = Watcher::new(gate.clone());
    shared.watched_by(watcher.clone());
    let ending = thread::spawn({
        let (gate, watcher, shared) = (gate.clone(), watcher.clone(), shared.clone());
        move || {
            let writer = Lines(Arc::new(Mutex::new(sender)), Arc::default());
            let create = {
                let gate = gate.clone();
                move || Operator::new(FakeDesktop(shared), gate, false)
            };
            serve(BufReader::new(Pipe { incoming, held: Vec::new() }), writer, gate, watcher, create, |host| assert_eq!(host, 77))
        }
    });
    Line { input: Some(input), output, shared, gate, watcher, ending }
}

impl Line {
    fn say(&self, text: &str) {
        self.input.as_ref().unwrap().send(format!("{text}\n").into_bytes()).unwrap();
    }

    fn ask(&self, seq: u64, op: &str, target: Option<Value>, params: Value) {
        let mut request = json!({ "op": op, "params": params, "seq": seq, "id": format!("cu-{seq}"), "timeoutMs": 5_000 });
        if let Some(target) = target {
            request["target"] = target;
        }
        self.say(&request.to_string());
    }

    /// The next one that is not a heartbeat.
    fn hear(&self) -> Value {
        loop {
            let message = self.output.recv_timeout(Duration::from_secs(5)).unwrap();
            if message["event"] != "beat" {
                return message;
            }
        }
    }

    fn begin(&self) -> Value {
        self.ask(1, "hello", None, json!({ "protocol": 1, "hostProcessId": 77 }));
        assert_eq!(self.hear()["payload"]["kind"], "hello");
        self.ask(2, "begin", Some(target()), json!({ "pauseOnInput": true }));
        assert_eq!(self.hear()["ok"], true);
        self.ask(3, "inspect_tree", Some(target()), json!({ "maxNodes": 800, "maxDepth": 40 }));
        let tree = self.hear();
        let found = tree["payload"]["nodes"].as_array().unwrap().iter().find(|node| node["name"] == "数量").unwrap().clone();
        json!({ "snapshotId": tree["payload"]["snapshotId"], "ref": found["ref"] })
    }

    fn fill(&self, seq: u64, at: &Value, text: &str) {
        self.ask(seq, "type_text", Some(target()), json!({ "at": at, "text": text, "replace": true, "expect": { "role": "edit", "name": "数量" }, "confirmed": null }));
    }

    fn typed(&self) -> usize {
        self.shared.lock().controls.iter().find(|control| control.name == "数量").unwrap().value.as_ref().unwrap().chars().count()
    }
}

#[test]
fn answers_and_keeps_saying_that_it_is_there() {
    let line = start();
    line.begin();
    let began = Instant::now();
    while line.output.recv_timeout(Duration::from_secs(5)).unwrap()["event"] != "beat" {}
    while line.output.recv_timeout(Duration::from_secs(5)).unwrap()["event"] != "beat" {}
    assert!(began.elapsed() < Duration::from_secs(3));
}

#[test]
fn stops_within_a_tenth_of_a_second_and_goes_on_afterwards() {
    let line = start();
    let at = line.begin();
    line.fill(4, &at, &"零一二三四五六七八九".repeat(200));
    thread::sleep(Duration::from_millis(100));
    let began = Instant::now();
    line.ask(5, "abort", None, json!({}));
    // First what was stopped, then that it has stopped: the other way round the other side takes the first for nonsense.
    let (first, second) = (line.hear(), line.hear());
    assert!(began.elapsed() < Duration::from_millis(100), "{:?}", began.elapsed());
    assert_eq!((first["seq"].as_u64(), first["code"].as_str()), (Some(4), Some("aborted")));
    assert_eq!((second["seq"].as_u64(), second["ok"].as_bool()), (Some(5), Some(true)));
    let typed = line.typed();
    assert!(typed > 0 && typed < 2_000, "{typed}");
    thread::sleep(Duration::from_millis(80));
    assert_eq!(line.typed(), typed, "nothing after it said that it had stopped");
    assert!(!line.shared.lock().holds_anything());
    line.ask(6, "observe", Some(target()), json!({ "at": null }));
    assert_eq!(line.hear()["seq"], 6);
}

#[test]
fn tells_that_it_has_stopped_only_after_the_answer_of_what_was_just_done() {
    let line = start();
    line.ask(1, "hello", None, json!({ "protocol": 1, "hostProcessId": 77 }));
    line.hear();
    // Stopped at just the moment it is done, over and over, a little earlier and a little later.
    for round in 0..4_000_u64 {
        let seq = 2 + round * 2;
        line.ask(seq, "observe", Some(target()), json!({ "at": null }));
        let began = Instant::now();
        while began.elapsed() < Duration::from_nanos(round % 200 * 500) {
            std::hint::spin_loop();
        }
        line.ask(seq + 1, "abort", None, json!({}));
        assert_eq!((line.hear()["seq"].as_u64(), line.hear()["seq"].as_u64()), (Some(seq), Some(seq + 1)), "{round}");
    }
}

#[test]
fn never_answers_the_next_one_with_what_was_stopped() {
    let line = start();
    line.begin();
    let mut slow = true;
    line.shared.before(move |what, _| {
        // Only the first one takes its time, long after it was stopped.
        if slow && what == "window" {
            slow = false;
            thread::sleep(Duration::from_millis(80));
        }
    });
    line.ask(4, "observe", Some(target()), json!({ "at": null }));
    thread::sleep(Duration::from_millis(20));
    line.ask(5, "abort", None, json!({}));
    line.ask(6, "inspect_tree", Some(target()), json!({ "maxNodes": 800, "maxDepth": 40 }));
    let told: Vec<Value> = (0..3).map(|_| line.hear()).collect();
    let told: Vec<_> = told.iter().map(|message| (message["seq"].as_u64().unwrap(), message["payload"]["kind"].as_str())).collect();
    assert_eq!(told, [(4, None), (5, Some("ack")), (6, Some("tree"))]);
}

#[test]
fn ends_when_the_other_side_is_gone_and_lets_go_of_everything() {
    let mut line = start();
    let at = line.begin();
    line.fill(4, &at, &"零一二三四五六七八九".repeat(200));
    thread::sleep(Duration::from_millis(60));
    let began = Instant::now();
    line.input = None;
    assert_eq!(line.ending.join().unwrap(), Ending::Disconnected);
    assert!(began.elapsed() < Duration::from_millis(300));
    let typed = line.shared.lock().journal.len();
    thread::sleep(Duration::from_millis(80));
    assert_eq!(line.shared.lock().journal.len(), typed);
    assert!(line.gate.is_shut() && !line.shared.lock().holds_anything());
}

#[test]
fn ends_at_the_first_word_that_makes_no_sense() {
    for words in [
        "oops",
        "{}",
        r#"{"op":"observe","target":null,"params":{"at":null},"seq":2,"id":"a","timeoutMs":5}"#,
        r#"{"op":"hello","params":{},"seq":2,"id":"a","timeoutMs":5}"#,
        r#"{"op":"list_windows","params":{},"seq":1,"id":"a","timeoutMs":5}"#,
        r#"{"op":"abort","params":{"now":true},"seq":2,"id":"a","timeoutMs":5}"#,
    ] {
        let line = start();
        line.ask(1, "hello", None, json!({ "protocol": 1, "hostProcessId": 77 }));
        line.hear();
        line.say(words);
        assert_eq!(line.ending.join().unwrap(), Ending::Malformed, "{words}");
    }
    // Before it has introduced itself, and a line without an end.
    let line = start();
    line.ask(1, "list_windows", None, json!({}));
    assert_eq!(line.ending.join().unwrap(), Ending::Malformed);
    let line = start();
    line.input.as_ref().unwrap().send(vec![b' '; 70_000]).unwrap();
    assert_eq!(line.ending.join().unwrap(), Ending::Malformed);
}

#[test]
fn does_one_thing_at_a_time() {
    let line = start();
    let at = line.begin();
    line.fill(4, &at, &"零一二三四五六七八九".repeat(50));
    line.ask(5, "observe", Some(target()), json!({ "at": null }));
    let answer = line.hear();
    assert_eq!((answer["seq"].as_u64(), answer["code"].as_str()), (Some(5), Some("busy")));
    assert_eq!(line.hear()["seq"], 4);
}

#[test]
fn stops_first_and_tells_then_when_the_customer_moves() {
    let line = start();
    let at = line.begin();
    line.fill(4, &at, &"零一二三四五六七八九".repeat(200));
    thread::sleep(Duration::from_millis(60));
    line.watcher.input();
    let told: Vec<Value> = vec![line.hear(), line.hear()];
    assert!(told.iter().any(|message| message["event"] == "customer_input" && message["escape"] == false));
    assert!(told.iter().any(|message| message["seq"] == 4 && message["code"] == "customer_input"));
    // Moving on, it is told again, but not for every little step.
    let began = Instant::now();
    while began.elapsed() < Duration::from_millis(700) {
        line.watcher.input();
        thread::sleep(Duration::from_millis(5));
    }
    let told = line.output.try_iter().filter(|message| message["event"] == "customer_input").count();
    assert!((2..=5).contains(&told), "{told}");
}

#[test]
fn is_shut_before_the_escape_key_is_let_go_on() {
    let gate = Arc::new(Gate::new(None, Box::new(|| 0)));
    // Nobody is there to tell the main program yet. It does not wait for that.
    Watcher::new(gate.clone()).escape();
    assert!(gate.is_shut());
}

#[test]
fn leaves_altogether_when_nobody_watches_the_mouse_and_the_keyboard_any_more() {
    let line = start();
    let at = line.begin();
    line.fill(4, &at, &"零一二三四五六七八九".repeat(200));
    thread::sleep(Duration::from_millis(60));
    line.watcher.lost();
    assert_eq!(line.hear()["seq"], 4);
    let typed = line.typed();
    assert!(typed < 2_000 && line.gate.is_shut() && !line.shared.lock().holds_anything());
    // Here the program cannot really end. What it does instead is to say nothing any more, not even that it is there.
    thread::sleep(Duration::from_millis(100));
    line.output.try_iter().count();
    assert!(line.output.recv_timeout(Duration::from_millis(1_500)).is_err());
    assert_eq!(line.typed(), typed);
}

#[test]
fn stops_for_good_at_escape() {
    let line = start();
    let at = line.begin();
    line.fill(4, &at, &"零一二三四五六七八九".repeat(200));
    thread::sleep(Duration::from_millis(60));
    line.watcher.escape();
    let told: Vec<Value> = vec![line.hear(), line.hear()];
    assert!(told.iter().any(|message| message["escape"] == true) && told.iter().any(|message| message["code"] == "aborted"));
    line.ask(5, "begin", Some(target()), json!({ "pauseOnInput": true }));
    assert_eq!(line.hear()["code"], "aborted");
}
