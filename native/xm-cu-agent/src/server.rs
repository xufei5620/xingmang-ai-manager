//! 收话、回话。三个线程：一个只管收（叫停从这里直接进闸门，不排在活后面），一个干活，一个报心跳和“客户动了”。

use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{SyncSender, sync_channel};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::thread::{self, Thread};
use std::time::Duration;

use crate::desktop::Desktop;
use crate::gate::Gate;
use crate::protocol::{self, Failure, NoParams, Operation, Payload, Request};
use crate::rules;
use crate::session::Operator;
use crate::watch::Own;

const BEAT_MS: u64 = 1_000;
const INPUT_EVERY_MS: u64 = 200;
/// 这么久没人问话，自己退。客户答一句最多等 10 分钟，比它长。
const IDLE_MS: u64 = 15 * 60_000;

/// 客户动了。看着鼠标键盘的那个线程只碰这一个东西，每一样都不等锁。
#[derive(Clone)]
pub struct Watcher {
    gate: Arc<Gate>,
    seen: Arc<Seen>,
}

#[derive(Default)]
struct Seen {
    input: AtomicBool,
    escape: AtomicBool,
    teller: OnceLock<Thread>,
}

impl Watcher {
    pub fn new(gate: Arc<Gate>) -> Watcher {
        Watcher { gate, seen: Arc::default() }
    }

    pub fn input(&self) {
        if self.gate.touch() {
            self.seen.input.store(true, Ordering::SeqCst);
            self.wake();
        }
    }

    /// 按了 Esc：这个助手到此为止，不等主进程来说。
    pub fn escape(&self) {
        self.gate.shut_at_once();
        self.seen.escape.store(true, Ordering::SeqCst);
        self.wake();
    }

    /// 看见了我们自己的一下，放不放过去。
    pub fn lets_own_through(&self, own: Own) -> bool {
        self.gate.lets_own_through(own)
    }

    /// 看不见鼠标键盘了：停手，整个退。
    pub fn lost(&self) {
        self.gate.go_blind();
        self.wake();
    }

    fn wake(&self) {
        if let Some(teller) = self.seen.teller.get() {
            teller.unpark();
        }
    }
}

/// 为什么结束。都是正常退，数字只给主进程的日志看。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ending {
    /// 主进程断开了，或者没了。
    Disconnected,
    /// 对面说的话对不上，大概不是说好的那个版本。
    Malformed,
}

struct Outbox<W: Write> {
    output: Mutex<Option<W>>,
    /// 还没回的那一条。叫停和干活的两边谁先回，另一边就不再回。
    waiting: Mutex<Option<(u64, String)>>,
}

impl<W: Write> Outbox<W> {
    fn write(&self, line: &str) -> bool {
        let mut output = self.output.lock().unwrap_or_else(PoisonError::into_inner);
        let Some(writer) = output.as_mut() else { return false };
        let written = writer.write_all(line.as_bytes()).and_then(|()| writer.write_all(b"\n")).and_then(|()| writer.flush());
        // 写不出去就是对面没了，后面的也不用写了。
        if written.is_err() {
            *output = None;
        }
        written.is_ok()
    }

    fn take(&self) -> Option<(u64, String)> {
        self.waiting.lock().unwrap_or_else(PoisonError::into_inner).take()
    }

    /// 写完才放手：刚好这时叫停的，要等这一句出去了才说“停好了”。反过来主进程就认不出这一句是答谁的，只能当助手坏了。
    fn answer(&self, seq: u64, answer: &Result<Payload, Failure>) {
        let mut waiting = self.waiting.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some((seq, id)) = waiting.take_if(|(waiting, _)| *waiting == seq) {
            self.write(&protocol::encode_answer(seq, &id, answer));
        }
    }
}

/// 一直跑到该结束为止。`create` 在干活的那个线程里叫，读控件的那些东西只能在同一个线程里用。
/// `on_hello` 告诉外面主进程是哪个，好另外看着它。
pub fn serve<D, W>(input: impl BufRead, output: W, gate: Arc<Gate>, watcher: Watcher, create: impl FnOnce() -> Operator<D> + Send + 'static, on_hello: impl Fn(u32)) -> Ending
where
    D: Desktop + 'static,
    W: Write + Send + 'static,
{
    rules::prepare();
    let outbox = Arc::new(Outbox { output: Mutex::new(Some(output)), waiting: Mutex::new(None) });
    let heard_at = Arc::new(AtomicU64::new(gate.now()));
    let (work, jobs) = sync_channel::<Request>(1);
    thread::spawn({
        let outbox = outbox.clone();
        move || {
            let mut operator = create();
            for request in jobs {
                outbox.answer(request.seq, &operator.handle(&request));
            }
        }
    });
    let teller = thread::spawn({
        let (outbox, gate, seen, heard_at) = (outbox.clone(), gate.clone(), watcher.seen.clone(), heard_at.clone());
        move || tell(&outbox, &gate, &seen, &heard_at)
    });
    // 早一步动的也不会丢：那边每一圈都会看一眼。
    let _ = watcher.seen.teller.set(teller.thread().clone());
    let ending = listen(input, &outbox, &gate, &work, &heard_at, on_hello);
    gate.shut();
    ending
}

/// 心跳和“客户动了”。写不出去、太久没人理、看不见鼠标键盘了，就整个退。
fn tell<W: Write>(outbox: &Outbox<W>, gate: &Gate, seen: &Seen, heard_at: &AtomicU64) {
    let (mut beat_at, mut told_at) = (gate.now(), 0);
    loop {
        let now = gate.now();
        if gate.is_blind() {
            gate.shut();
            leave();
        }
        if seen.escape.swap(false, Ordering::SeqCst) {
            // 松开按着的键，别的已经过不去了。
            gate.shut();
            outbox.write(&protocol::encode_customer_input(true));
        }
        if seen.input.load(Ordering::SeqCst) && now.saturating_sub(told_at) >= INPUT_EVERY_MS {
            seen.input.store(false, Ordering::SeqCst);
            told_at = now;
            outbox.write(&protocol::encode_customer_input(false));
        }
        if now >= beat_at {
            beat_at = now + BEAT_MS;
            if !outbox.write(protocol::BEAT) || now.saturating_sub(heard_at.load(Ordering::SeqCst)) >= IDLE_MS {
                gate.shut();
                leave();
            }
        }
        thread::park_timeout(Duration::from_millis(if seen.input.load(Ordering::SeqCst) { INPUT_EVERY_MS / 4 } else { BEAT_MS / 4 }));
    }
}

/// 收话的那个线程堵在读上，叫不醒，只能整个退。
#[cfg(not(test))]
fn leave() -> ! {
    std::process::exit(0)
}

#[cfg(test)]
fn leave() -> ! {
    loop {
        thread::park();
    }
}

fn listen<W: Write>(mut input: impl BufRead, outbox: &Outbox<W>, gate: &Gate, work: &SyncSender<Request>, heard_at: &AtomicU64, on_hello: impl Fn(u32)) -> Ending {
    let mut greeted = false;
    let mut last = 0;
    loop {
        let Some(line) = read_line(&mut input) else { return Ending::Disconnected };
        let Some(request) = line.as_deref().and_then(protocol::parse_request) else { return Ending::Malformed };
        // 序号只会往上走，倒着来的不是主进程在说话。
        if request.seq <= last || greeted == (request.op == Operation::Hello) {
            return Ending::Malformed;
        }
        last = request.seq;
        heard_at.store(gate.now(), Ordering::SeqCst);
        if request.op == Operation::Hello {
            greeted = true;
            if let Some(host) = request.params.get("hostProcessId").and_then(serde_json::Value::as_u64).and_then(|id| u32::try_from(id).ok()) {
                on_hello(host);
            }
        }
        if request.op == Operation::Abort {
            if serde_json::from_value::<NoParams>(request.params).is_err() {
                return Ending::Malformed;
            }
            // 先停手，再回话：回了“停好了”，就一下也不会再有。
            if let Some((seq, id)) = outbox.take() {
                gate.cancel(seq);
                outbox.write(&protocol::encode_answer(seq, &id, &Err(Failure::Aborted)));
            }
            outbox.write(&protocol::encode_answer(request.seq, &request.id, &Ok(Payload::Ack)));
            continue;
        }
        let (seq, id) = (request.seq, request.id.clone());
        {
            let mut waiting = outbox.waiting.lock().unwrap_or_else(PoisonError::into_inner);
            if waiting.is_some() {
                drop(waiting);
                outbox.write(&protocol::encode_answer(seq, &id, &Err(Failure::Busy)));
                continue;
            }
            *waiting = Some((seq, id));
        }
        gate.open(seq);
        // 上一条被叫停了还没收尾，这一条先排着；再来一条就是干活的卡死了。
        if work.try_send(request).is_err() {
            outbox.answer(seq, &Err(Failure::Busy));
        }
    }
}

/// 外面一层 `None` 是断了，里面一层 `None` 是这一行太长。
fn read_line(input: &mut impl BufRead) -> Option<Option<Vec<u8>>> {
    let mut line = Vec::new();
    loop {
        let (found, used) = {
            let chunk = input.fill_buf().ok().filter(|chunk| !chunk.is_empty())?;
            match chunk.iter().position(|byte| *byte == b'\n') {
                Some(end) => {
                    line.extend_from_slice(&chunk[..end]);
                    (true, end + 1)
                }
                None => {
                    line.extend_from_slice(chunk);
                    (false, chunk.len())
                }
            }
        };
        input.consume(used);
        if line.len() > protocol::REQUEST_BYTES {
            return Some(None);
        }
        if found {
            return Some(Some(line));
        }
    }
}
