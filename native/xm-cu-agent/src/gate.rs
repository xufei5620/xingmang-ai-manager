//! 闸门：鼠标键盘只握在这里。每一下出去之前都从这里过，叫停也停在这里。
//!
//! 叫停的那一头不等手上的活干完：它先把“停”记下，后面的就都过不去了。已经送出去、还没按下的那几下，
//! 由看着鼠标键盘的钩子来问 `lets_own_through`，不能做了就在那里吞掉。

use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError, TryLockError};
use std::time::{Duration, Instant};

use crate::desktop::{Event, Hands};
use crate::protocol::Failure;
use crate::watch::{Own, lets_through};

/// 从 `begin` 算起。主进程自己另数一份，先到的那个先停；客户点了“继续”，主进程再发一次 `begin`。
pub const MAX_ACTIONS: u32 = 200;
pub const MAX_RUN_MS: u64 = 30 * 60_000;

/// 送出去的几下，这么久还没在自己的钩子里看见，就是看不见了。
const ECHO_WAIT: Duration = Duration::from_millis(200);

/// 一次送出去的几下里，有几下“按下”真的放过去了。里面只有个数，没有按的是什么。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Reached {
    pub pressed: usize,
    pub presses: usize,
}

impl std::fmt::Display for Reached {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "pressed {}/{}", self.pressed, self.presses)
    }
}

/// 从程序开始算的毫秒数。用例里换成自己拨的。
pub type Clock = Box<dyn Fn() -> u64 + Send + Sync>;

struct State {
    /// 正在做的是哪一条请求。对不上的一下都过不去：那是上一条没收尾的活。
    current: Option<u64>,
    /// `None` 就是只看不动。
    hands: Option<Box<dyn Hands>>,
    began_at: Option<u64>,
    actions: u32,
    /// 按下去了、还没确定松开的。
    held: Vec<Event>,
}

pub struct Gate {
    state: Mutex<State>,
    /// 再也不动了：断了、按了 Esc。
    shut: AtomicBool,
    /// 客户动过鼠标键盘，从最近一次看窗口算起。
    touched: AtomicBool,
    /// 客户动了要不要停，设置里能关。Esc 关不掉。
    yields: AtomicBool,
    /// 叫停的那一条，记在锁外面，叫停的人不用等。
    cancelled: AtomicU64,
    /// 有人看着鼠标键盘了。从这以后，自己送出去的每一下都该在那里看得见。
    watched: AtomicBool,
    blind: AtomicBool,
    flight: Flight,
    clock: Clock,
    /// 测试机上的脚本要知道叫停停在哪一下，平时没有人听。
    tell: Option<Box<dyn Fn(Reached) + Send + Sync>>,
}

/// 最近送出去的那一串。看着鼠标键盘的线程照着它认自己的那几下，所以每一样都不上锁。
#[derive(Default)]
struct Flight {
    seq: AtomicU64,
    /// 说好按在哪一点，两个数拼成一个，免得读到一半新一半旧。
    point: AtomicU64,
    has_point: AtomicBool,
    swallowed: AtomicBool,
    seen: AtomicUsize,
    pressed: AtomicUsize,
}

impl Flight {
    fn start(&self, seq: u64, events: &[Event]) {
        let point = events.iter().find_map(|event| if let Event::Move { x, y } = event { Some((*x, *y)) } else { None });
        self.swallowed.store(false, Ordering::SeqCst);
        self.seen.store(0, Ordering::SeqCst);
        self.seq.store(seq, Ordering::SeqCst);
        if let Some((x, y)) = point {
            self.point.store(u64::from(x.cast_unsigned()) << 32 | u64::from(y.cast_unsigned()), Ordering::SeqCst);
        }
        self.has_point.store(point.is_some(), Ordering::SeqCst);
    }

    /// 等这么多下都看见了。平时送完就已经到齐了。
    fn wait_for(&self, count: usize) -> bool {
        let began = Instant::now();
        while self.seen.load(Ordering::SeqCst) < count {
            if began.elapsed() >= ECHO_WAIT {
                return false;
            }
            std::thread::sleep(Duration::from_millis(1));
        }
        true
    }

    fn point(&self) -> Option<(i32, i32)> {
        let packed = self.point.load(Ordering::SeqCst);
        self.has_point.load(Ordering::SeqCst).then_some((((packed >> 32) as u32).cast_signed(), (packed as u32).cast_signed()))
    }
}

impl Gate {
    pub fn new(hands: Option<Box<dyn Hands>>, clock: Clock) -> Gate {
        let state = State { current: None, hands, began_at: None, actions: 0, held: Vec::new() };
        Gate {
            state: Mutex::new(state),
            shut: AtomicBool::new(false),
            touched: AtomicBool::new(false),
            yields: AtomicBool::new(true),
            cancelled: AtomicU64::new(0),
            watched: AtomicBool::new(false),
            blind: AtomicBool::new(false),
            flight: Flight::default(),
            clock,
            tell: None,
        }
    }

    /// 每送一次都说一声放过去了几下，叫停的、没做成的也说。
    pub fn telling(self, tell: impl Fn(Reached) + Send + Sync + 'static) -> Gate {
        Gate { tell: Some(Box::new(tell)), ..self }
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn now(&self) -> u64 {
        (self.clock)()
    }

    pub fn can_act(&self) -> bool {
        self.lock().hands.is_some()
    }

    /// 收到一条新请求。
    pub fn open(&self, seq: u64) {
        self.lock().current = Some(seq);
    }

    /// 停下手上那一条。回来以后，它一下也过不去了。
    pub fn cancel(&self, seq: u64) {
        self.cancelled.store(seq, Ordering::SeqCst);
        let mut state = self.lock();
        state.current = None;
        release(&mut state);
    }

    /// 再也不动了，把按住的松开。对面的软件卡死时闸门可能握着不放，最多等 0.2 秒：反正程序马上就退。
    pub fn shut(&self) {
        self.shut_at_once();
        let began = Instant::now();
        while began.elapsed() < Duration::from_millis(200) {
            let mut state = match self.state.try_lock() {
                Ok(state) => state,
                Err(TryLockError::Poisoned(state)) => state.into_inner(),
                Err(TryLockError::WouldBlock) => {
                    std::thread::sleep(Duration::from_millis(2));
                    continue;
                }
            };
            state.current = None;
            release(&mut state);
            return;
        }
    }

    /// 只记下来，不等锁。看着鼠标键盘的那个线程用：系统正等着它放行客户的那一下。
    pub fn shut_at_once(&self) {
        self.shut.store(true, Ordering::SeqCst);
    }

    /// 客户动了。给回要不要停。跟上面一样不等锁。
    pub fn touch(&self) -> bool {
        let yields = self.yields.load(Ordering::SeqCst);
        if yields {
            self.touched.store(true, Ordering::SeqCst);
        }
        yields
    }

    /// 看着鼠标键盘的线程看见了我们自己的一下，问放不放过去。跟上面一样不等锁。
    pub fn lets_own_through(&self, own: Own) -> bool {
        let stopped = self.shut.load(Ordering::SeqCst) || self.touched.load(Ordering::SeqCst) || self.cancelled.load(Ordering::SeqCst) == self.flight.seq.load(Ordering::SeqCst);
        let through = lets_through(own, stopped, self.flight.point());
        if !through {
            self.flight.swallowed.store(true, Ordering::SeqCst);
        } else if matches!(own, Own::Press | Own::PressAt { .. }) {
            self.flight.pressed.fetch_add(1, Ordering::SeqCst);
        }
        // 最后才数：那边数够了就去看有没有吞掉过的。
        if own != Own::Move {
            self.flight.seen.fetch_add(1, Ordering::SeqCst);
        }
        through
    }

    /// 看着鼠标键盘的那个线程准备好了。
    pub fn set_watched(&self) {
        self.watched.store(true, Ordering::SeqCst);
    }

    /// 看不见鼠标键盘了。客户一动就停、按 Esc 就停都做不到了，所以当场关上，程序跟着就退（见 `server.rs`）。
    pub fn go_blind(&self) {
        self.blind.store(true, Ordering::SeqCst);
        self.shut_at_once();
    }

    pub fn is_blind(&self) -> bool {
        self.blind.load(Ordering::SeqCst)
    }

    pub fn is_shut(&self) -> bool {
        self.shut.load(Ordering::SeqCst)
    }

    /// 重新看窗口之前叫：客户在这之前动的，这一眼已经看得到了。
    pub fn look_again(&self) {
        self.touched.store(false, Ordering::SeqCst);
    }

    /// 从头开始数。
    pub fn begin(&self, yields: bool) {
        self.yields.store(yields, Ordering::SeqCst);
        let now = self.now();
        let mut state = self.lock();
        state.began_at = Some(now);
        state.actions = 0;
    }

    fn check_running(&self, state: &State, seq: u64) -> Result<(), Failure> {
        let stopped = self.shut.load(Ordering::SeqCst) || self.cancelled.load(Ordering::SeqCst) == seq || state.current != Some(seq);
        if stopped { Err(Failure::Aborted) } else { Ok(()) }
    }

    fn check_moving(&self, state: &State, seq: u64) -> Result<(), Failure> {
        self.check_running(state, seq)?;
        if self.touched.load(Ordering::SeqCst) {
            return Err(Failure::CustomerInput);
        }
        let Some(began_at) = state.began_at else { return Err(Failure::BadRequest) };
        if self.now().saturating_sub(began_at) >= MAX_RUN_MS { Err(Failure::LimitReached) } else { Ok(()) }
    }

    /// 只看不动的也要问一声：叫停以后不再读、不再截。
    pub fn check(&self, seq: u64) -> Result<(), Failure> {
        self.check_running(&self.lock(), seq)
    }

    /// 一个动作开头叫一次，用掉一步。
    pub fn spend(&self, seq: u64) -> Result<(), Failure> {
        let mut state = self.lock();
        self.check_moving(&state, seq)?;
        if state.actions >= MAX_ACTIONS {
            return Err(Failure::LimitReached);
        }
        state.actions += 1;
        Ok(())
    }

    /// 握着闸门做一下。`step` 里先核最后一眼，再把手上的事一次送出去；叫停的人要等它，所以里面不许有慢的。
    /// 给它的那个是“还能不能做”：核最后一眼要一会儿，真的动手之前要再问一次。
    pub fn act<T>(&self, seq: u64, step: impl FnOnce(&dyn Fn() -> Result<(), Failure>) -> Result<T, Failure>) -> Result<T, Failure> {
        let state = self.lock();
        self.check_moving(&state, seq)?;
        if state.hands.is_none() {
            return Err(Failure::BadRequest);
        }
        step(&|| self.check_moving(&state, seq))
    }

    /// 动鼠标键盘。`guard` 是最后一眼，跟送出去之间没有别的事。
    pub fn send(&self, seq: u64, events: &[Event], guard: impl FnOnce() -> Result<(), Failure>) -> Result<(), Failure> {
        self.flight.pressed.store(0, Ordering::SeqCst);
        let sent = self.deliver(seq, events, guard);
        if let Some(tell) = &self.tell {
            tell(Reached { pressed: self.flight.pressed.load(Ordering::SeqCst), presses: events.iter().filter(|event| event.is_press()).count() });
        }
        sent
    }

    fn deliver(&self, seq: u64, events: &[Event], guard: impl FnOnce() -> Result<(), Failure>) -> Result<(), Failure> {
        let mut state = self.lock();
        self.check_moving(&state, seq)?;
        guard()?;
        // 看最后一眼的工夫里也可能叫停、客户也可能动了。
        self.check_moving(&state, seq)?;
        let Some(hands) = state.hands.as_mut() else { return Err(Failure::BadRequest) };
        if hands.modifier_held() {
            return Err(Failure::CustomerInput);
        }
        self.flight.start(seq, events);
        let taken = hands.send(events).min(events.len());
        if taken == events.len() {
            drop(state);
            // 系统会把慢了的钩子悄悄摘掉，不说一声。数得到自己的这几下，才算还看得见客户的。
            let count = events.iter().filter(|event| !matches!(event, Event::Move { .. })).count();
            if self.watched.load(Ordering::SeqCst) && !self.flight.wait_for(count) {
                self.go_blind();
                return Err(Failure::Internal);
            }
            if !self.flight.swallowed.load(Ordering::SeqCst) {
                return Ok(());
            }
            // 有一下在按下之前吞掉了：是叫停了、客户动了，还是位置被挪走了。
            self.check_moving(&self.lock(), seq)?;
            return Err(Failure::InputRejected);
        }
        // 没送完：已经按下去的要松开，不能留一个按着的 Shift 给客户。
        state.held = still_down(&events[..taken]);
        release(&mut state);
        Err(Failure::InputRejected)
    }
}

fn release(state: &mut State) {
    let Some(hands) = state.hands.as_mut() else { return };
    for _ in 0..3 {
        if state.held.is_empty() {
            return;
        }
        let taken = hands.send(&state.held).min(state.held.len());
        state.held.drain(..taken);
    }
}

/// 按下去以后没有松开的，给回松开它们要送的，后按的先松。
fn still_down(events: &[Event]) -> Vec<Event> {
    let mut down: Vec<Event> = Vec::new();
    for event in events {
        let (up, pressed) = match *event {
            Event::Button { down } => (Event::Button { down: false }, down),
            Event::Key { key, down } => (Event::Key { key, down: false }, down),
            Event::Unit { unit, down } => (Event::Unit { unit, down: false }, down),
            Event::Move { .. } | Event::Wheel { .. } => continue,
        };
        if pressed {
            down.push(up);
        } else if let Some(index) = down.iter().rposition(|held| *held == up) {
            down.remove(index);
        }
    }
    down.reverse();
    down
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::keys::{Key, press};

    #[derive(Clone, Default)]
    struct Log(Arc<Mutex<Vec<Event>>>);

    /// Takes everything, or only the first few of the first call.
    struct RecordingHands {
        log: Log,
        first: Option<usize>,
        modifier: bool,
    }

    impl Hands for RecordingHands {
        fn send(&mut self, events: &[Event]) -> usize {
            let taken = self.first.take().unwrap_or(events.len());
            self.log.0.lock().unwrap().extend_from_slice(&events[..taken]);
            taken
        }

        fn modifier_held(&mut self) -> bool {
            self.modifier
        }
    }

    fn create(first: Option<usize>, modifier: bool) -> (Arc<Gate>, Log, Arc<AtomicU64>) {
        let log = Log::default();
        let time = Arc::new(AtomicU64::new(1_000));
        let clock = time.clone();
        let gate = Gate::new(Some(Box::new(RecordingHands { log: log.clone(), first, modifier })), Box::new(move || clock.load(Ordering::SeqCst)));
        gate.open(1);
        gate.begin(true);
        (Arc::new(gate), log, time)
    }

    fn sent(log: &Log) -> Vec<Event> {
        log.0.lock().unwrap().clone()
    }

    fn save() -> Vec<Event> {
        press(&[Key::Ctrl, Key::S])
    }

    #[test]
    fn lets_only_the_request_at_hand_through() {
        let (gate, log, _) = create(None, false);
        assert_eq!(gate.send(2, &save(), || Ok(())), Err(Failure::Aborted));
        assert_eq!(gate.send(1, &save(), || Ok(())), Ok(()));
        assert_eq!(sent(&log), save());
        gate.cancel(1);
        assert_eq!(gate.send(1, &save(), || Ok(())), Err(Failure::Aborted));
        // The next one goes on, the one before stays stopped.
        gate.open(2);
        assert_eq!(gate.send(1, &save(), || Ok(())), Err(Failure::Aborted));
        assert_eq!(gate.send(2, &save(), || Ok(())), Ok(()));
        gate.shut();
        gate.open(3);
        assert_eq!(gate.send(3, &save(), || Ok(())), Err(Failure::Aborted));
        assert_eq!(gate.check(3), Err(Failure::Aborted));
    }

    #[test]
    fn stops_between_the_last_look_and_the_hand() {
        let (gate, log, _) = create(None, false);
        assert_eq!(
            gate.send(1, &save(), || {
                gate.shut_at_once();
                Ok(())
            }),
            Err(Failure::Aborted)
        );
        let (gate, other, _) = create(None, false);
        assert_eq!(
            gate.send(1, &save(), || {
                gate.touch();
                Ok(())
            }),
            Err(Failure::CustomerInput)
        );
        assert_eq!(gate.send(1, &save(), || Err(Failure::TargetCovered)), Err(Failure::CustomerInput));
        gate.look_again();
        assert_eq!(gate.send(1, &save(), || Err(Failure::TargetCovered)), Err(Failure::TargetCovered));
        assert!(sent(&log).is_empty() && sent(&other).is_empty());
    }

    #[test]
    fn tells_its_own_hook_what_may_still_be_pressed() {
        let (gate, _, _) = create(None, false);
        let click = [Event::Move { x: -7, y: 640 }, Event::Button { down: true }, Event::Button { down: false }];
        assert_eq!(gate.send(1, &click, || Ok(())), Ok(()));
        assert!(gate.lets_own_through(Own::PressAt { x: -7, y: 640 }));
        assert!(!gate.lets_own_through(Own::PressAt { x: 640, y: -7 }));
        assert_eq!(gate.send(1, &save(), || Ok(())), Ok(()));
        assert!(gate.lets_own_through(Own::Press));
        assert!(!gate.lets_own_through(Own::PressAt { x: -7, y: 640 }), "that was for the click before");
        // Every way to stop holds here as well, and a release always gets through.
        gate.cancel(1);
        assert!(!gate.lets_own_through(Own::Press) && gate.lets_own_through(Own::Release));
        gate.open(2);
        assert_eq!(gate.send(2, &save(), || Ok(())), Ok(()));
        assert!(gate.lets_own_through(Own::Press));
        gate.touch();
        assert!(!gate.lets_own_through(Own::Press) && gate.lets_own_through(Own::Release));
        gate.look_again();
        assert!(gate.lets_own_through(Own::Press));
        gate.shut_at_once();
        assert!(!gate.lets_own_through(Own::Press) && gate.lets_own_through(Own::Release));
    }

    #[test]
    fn shuts_itself_when_what_it_sent_is_not_seen_by_its_own_hook() {
        let (gate, log, _) = create(None, false);
        gate.set_watched();
        let echo = |gate: &Arc<Gate>, own: Own| {
            let hook = gate.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(60));
                (0..4).for_each(|_| _ = hook.lets_own_through(own));
            })
        };
        // Four of them, and only moving the mouse is seen: that does not count.
        let watching = echo(&gate, Own::Move);
        assert_eq!(gate.send(1, &save(), || Ok(())), Err(Failure::Internal));
        watching.join().unwrap();
        assert_eq!(sent(&log), save());
        assert!(gate.is_blind() && gate.is_shut());
        assert_eq!(gate.send(1, &save(), || Ok(())), Err(Failure::Aborted));
        // Seen a little later is seen.
        let (gate, _, _) = create(None, false);
        gate.set_watched();
        let watching = echo(&gate, Own::Press);
        assert_eq!(gate.send(1, &save(), || Ok(())), Ok(()));
        watching.join().unwrap();
        assert!(!gate.is_blind());
        // What was seen of those says nothing about the next ones.
        assert_eq!(gate.send(1, &save(), || Ok(())), Err(Failure::Internal));
    }

    #[test]
    fn tells_how_far_it_came_when_somebody_listens() {
        let told: Arc<Mutex<Vec<String>>> = Arc::default();
        let listener = told.clone();
        let (gate, _, _) = create(None, false);
        let gate = Arc::new(Arc::into_inner(gate).unwrap().telling(move |reached| listener.lock().unwrap().push(reached.to_string())));
        gate.set_watched();
        let hook = |own: Vec<Own>, stop_after: usize| {
            let gate = gate.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(40));
                for (index, own) in own.into_iter().enumerate() {
                    if index == stop_after {
                        // Not `cancel`: that one waits until this is over.
                        gate.touch();
                    }
                    gate.lets_own_through(own);
                }
            })
        };
        let all = vec![Own::Press, Own::Press, Own::Release, Own::Release];
        let watching = hook(all.clone(), 9);
        assert_eq!(gate.send(1, &save(), || Ok(())), Ok(()));
        watching.join().unwrap();
        let watching = hook(all, 1);
        assert_eq!(gate.send(1, &save(), || Ok(())), Err(Failure::CustomerInput));
        watching.join().unwrap();
        // It did not even begin.
        assert_eq!(gate.send(1, &save(), || Ok(())), Err(Failure::CustomerInput));
        assert_eq!(*told.lock().unwrap(), ["pressed 2/2", "pressed 1/2", "pressed 0/2"]);
    }

    #[test]
    fn lets_go_of_what_was_pressed_when_not_everything_was_taken() {
        let (gate, log, _) = create(Some(2), false);
        assert_eq!(gate.send(1, &save(), || Ok(())), Err(Failure::InputRejected));
        assert_eq!(
            sent(&log),
            [Event::Key { key: Key::Ctrl, down: true }, Event::Key { key: Key::S, down: true }, Event::Key { key: Key::S, down: false }, Event::Key { key: Key::Ctrl, down: false },]
        );
    }

    #[test]
    fn keeps_still_while_the_customer_holds_a_key() {
        let (gate, log, _) = create(None, true);
        assert_eq!(gate.send(1, &save(), || Ok(())), Err(Failure::CustomerInput));
        assert!(sent(&log).is_empty());
    }

    #[test]
    fn goes_on_while_the_customer_moves_when_they_asked_for_that_but_never_after_it_is_shut() {
        let (gate, _, _) = create(None, false);
        gate.begin(false);
        assert!(!gate.touch());
        assert_eq!(gate.send(1, &save(), || Ok(())), Ok(()));
        gate.shut_at_once();
        gate.begin(false);
        gate.look_again();
        assert_eq!(gate.send(1, &save(), || Ok(())), Err(Failure::Aborted));
    }

    #[test]
    fn does_not_wait_for_a_program_that_hangs() {
        let (gate, _, _) = create(None, false);
        let stuck = gate.clone();
        let (entered, wait) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            stuck.act(1, |_| {
                entered.send(()).unwrap();
                std::thread::sleep(Duration::from_secs(3));
                Ok(())
            })
        });
        wait.recv().unwrap();
        let began = Instant::now();
        gate.shut();
        assert!(began.elapsed() < Duration::from_secs(1));
        assert!(gate.is_shut());
    }

    #[test]
    fn stops_after_two_hundred_actions_and_after_thirty_minutes_until_told_to_go_on() {
        let (gate, _, time) = create(None, false);
        for _ in 0..MAX_ACTIONS {
            assert_eq!(gate.spend(1), Ok(()));
        }
        assert_eq!(gate.spend(1), Err(Failure::LimitReached));
        gate.begin(true);
        assert_eq!(gate.spend(1), Ok(()));
        time.fetch_add(MAX_RUN_MS - 1, Ordering::SeqCst);
        assert_eq!(gate.send(1, &save(), || Ok(())), Ok(()));
        time.fetch_add(1, Ordering::SeqCst);
        // In the middle of a long text as well, not only at the start of a step.
        assert_eq!(gate.send(1, &save(), || Ok(())), Err(Failure::LimitReached));
        assert_eq!(gate.act(1, |_| Ok(())), Err(Failure::LimitReached));
        gate.begin(true);
        assert_eq!(gate.send(1, &save(), || Ok(())), Ok(()));
    }

    #[test]
    fn cannot_move_anything_without_hands_or_before_it_begins() {
        let gate = Gate::new(None, Box::new(|| 0));
        gate.open(1);
        gate.begin(true);
        assert!(!gate.can_act());
        assert_eq!(gate.send(1, &save(), || Ok(())), Err(Failure::BadRequest));
        assert_eq!(gate.act(1, |_| Ok(())), Err(Failure::BadRequest));
        let calls = AtomicUsize::new(0);
        let gate = Gate::new(Some(Box::new(RecordingHands { log: Log::default(), first: None, modifier: false })), Box::new(|| 0));
        gate.open(1);
        assert_eq!(
            gate.act(1, |_| {
                calls.fetch_add(1, Ordering::SeqCst);
                Ok(())
            }),
            Err(Failure::BadRequest)
        );
        assert_eq!(calls.load(Ordering::SeqCst), 0);
    }
}
