//! 真的那套收话、判断、回话，接一张编出来的假桌面。给主进程那边的用例起一个“真的程序”用，也可以拿来试一条条请求。
//!
//! `dry <假桌面.json> [--operate [--tell-presses]]`。做过的事一行一件写进假桌面文件里 `journalFile` 指的那个文件。它连不到真的鼠标键盘和屏幕：
//! 那些代码只在可执行文件自己的模块里。
//!
//! 坐在电脑前的人也是编的：`<假桌面.json>.person` 里写着 `mouse` 就当他一直在晃鼠标，写着 `escape` 就当他按了 Esc。

use std::io::{BufReader, Write, stderr, stdin, stdout};
use std::process::ExitCode;
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use xm_cu_agent::desktop::Hands;
use xm_cu_agent::fake::{FakeDesktop, FakeHands, Shared};
use xm_cu_agent::gate::Gate;
use xm_cu_agent::server::{Ending, Watcher, serve};
use xm_cu_agent::session::Operator;

fn main() -> ExitCode {
    let mut arguments = std::env::args_os().skip(1);
    let world = arguments.next().expect("第一个参数是假桌面的文件");
    let operate = arguments.next().is_some_and(|mode| mode == "--operate");
    let mut person = world.clone();
    person.push(".person");
    let shared = Shared::from_file(world.into());
    let hands = operate.then(|| Box::new(FakeHands(shared.clone())) as Box<dyn Hands>);
    let began = Instant::now();
    let mut gate = Gate::new(hands, Box::new(move || began.elapsed().as_millis() as u64));
    if arguments.next().is_some_and(|more| more == "--tell-presses") {
        gate = gate.telling(|reached| _ = writeln!(stderr(), "{reached}"));
    }
    let gate = Arc::new(gate);
    let watcher = Watcher::new(gate.clone());
    shared.watched_by(watcher.clone());
    thread::spawn({
        let watcher = watcher.clone();
        move || {
            loop {
                match std::fs::read_to_string(&person).as_deref() {
                    Ok("mouse") => watcher.input(),
                    Ok("escape") => watcher.escape(),
                    _ => {}
                }
                thread::sleep(Duration::from_millis(20));
            }
        }
    });
    let create = {
        let gate = gate.clone();
        move || Operator::new(FakeDesktop(shared), gate, false)
    };
    match serve(BufReader::new(stdin()), stdout(), gate, watcher, create, |_| {}) {
        Ending::Disconnected => ExitCode::SUCCESS,
        Ending::Malformed => ExitCode::from(2),
    }
}
