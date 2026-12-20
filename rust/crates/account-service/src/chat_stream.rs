//! One decoder per paid chat attempt. The transport owns origin validation and
//! cancellation of the actual read. Pass headers once, then push raw bytes as
//! received. Wake at next_deadline even if the read is still pending. Deliver
//! returned events in order and drop the reader on End. Never reuse a decoder
//! or forward an old reader's bytes to a new attempt.
use std::{
    io::ErrorKind,
    mem,
    time::{Duration, Instant},
};
use xingmang_account_core::Realm;

mod errors;
mod sse;
#[cfg(test)]
mod tests;
use errors::Rejection;
pub use errors::{Received, ResponseHead, StreamError};
use sse::{Frame, Sse};

// Kept in sync with AI_CHAT_STREAM_LIMITS in electron/ai-chat-service.ts.
pub const CONNECTION_TIMEOUT: Duration = Duration::from_secs(60);
pub const IDLE_TIMEOUT: Duration = Duration::from_secs(180);
pub const TOTAL_TIMEOUT: Duration = Duration::from_secs(1800);
pub const BATCH_INTERVAL: Duration = Duration::from_millis(50);
pub const EVENT_BYTES: usize = 256 * 1024;
pub const FRAGMENT_BYTES: usize = 64 * 1024;
pub const OUTPUT_BYTES: usize = 2 * 1024 * 1024;
pub const RESPONSE_BYTES: usize = 8 * 1024 * 1024;
pub const ERROR_BYTES: usize = 16 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CutOff {
    Length,
    Filtered,
}

impl CutOff {
    pub fn notice(self, explicit_token_limit: bool) -> &'static str {
        match self {
            Self::Length if explicit_token_limit => {
                "回答已达到「一次最多回多长」设置的上限，内容不完整。如需查看后续内容，请发送「继续」，或调大该设置后重新生成。"
            }
            Self::Length => {
                "回答已达到单次输出长度上限，内容不完整。如需查看后续内容，请发送「继续」。"
            }
            Self::Filtered => "回答因触发内容安全审核而中止，内容不完整。请调整提问方式后重试。",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Complete,
    CutOff(CutOff),
    Failed(StreamError),
    Canceled,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Stats {
    pub duration_ms: u64,
    pub received_bytes: usize,
    pub output_bytes: usize,
}

/// No Debug on deltas or the decoder. Only stats and closed outcome variants
/// are safe to send to diagnostics. An empty field means nothing to append.
pub enum Event {
    Delta {
        sequence: u64,
        content: String,
        reasoning: String,
    },
    End {
        sequence: u64,
        outcome: Outcome,
        stats: Stats,
    },
}

enum Phase {
    Headers,
    Body(Sse),
    Rejected(Rejection),
    End(Outcome),
}

pub struct ChatStream {
    realm: Realm,
    phase: Phase,
    started: Instant,
    now: Instant,
    stage_deadline: Instant,
    batch_deadline: Option<Instant>,
    received: Received,
    received_bytes: usize,
    output_bytes: usize,
    sequence: u64,
    content: String,
    reasoning: String,
}

impl ChatStream {
    /// Start when the request is dispatched.
    pub fn new(realm: Realm, now: Instant) -> Self {
        Self::with_start(realm, now, now)
    }

    /// Include time spent preparing the request in the total time, while
    /// applying the response-header timeout only from dispatch.
    pub fn with_start(realm: Realm, started: Instant, dispatched: Instant) -> Self {
        Self {
            realm,
            phase: Phase::Headers,
            started: started.min(dispatched),
            now: dispatched,
            stage_deadline: dispatched + CONNECTION_TIMEOUT,
            batch_deadline: None,
            received: Received::None,
            received_bytes: 0,
            output_bytes: 0,
            sequence: 0,
            content: String::new(),
            reasoning: String::new(),
        }
    }

    pub fn outcome(&self) -> Option<Outcome> {
        match self.phase {
            Phase::End(outcome) => Some(outcome),
            _ => None,
        }
    }

    pub fn next_deadline(&self) -> Option<Instant> {
        self.outcome().is_none().then(|| {
            let timeout = self.stage_deadline.min(self.started + TOTAL_TIMEOUT);
            self.batch_deadline
                .map_or(timeout, |batch| batch.min(timeout))
        })
    }

    /// A late read cannot revive a timed-out request, even if the caller
    /// wakes up after several timers expired. The first deadline wins.
    pub fn tick(&mut self, now: Instant) -> Vec<Event> {
        let mut events = Vec::new();
        if self.outcome().is_some() {
            return events;
        }
        self.now = self.now.max(now);
        let total = self.started + TOTAL_TIMEOUT;
        if self.now >= total.min(self.stage_deadline) {
            let error = if total <= self.stage_deadline {
                StreamError::TotalTimeout(self.received)
            } else if matches!(self.phase, Phase::Headers) {
                StreamError::ConnectionTimeout
            } else {
                StreamError::IdleTimeout(self.received)
            };
            self.end(Outcome::Failed(error), &mut events);
        } else if self.batch_deadline.is_some_and(|at| self.now >= at) {
            self.flush(&mut events);
        }
        events
    }

    /// Only pass a response from the validated endpoint. Redirects never
    /// change the destination. Error responses have a separate small budget.
    pub fn headers(&mut self, head: ResponseHead<'_>, now: Instant) -> Vec<Event> {
        let mut events = self.tick(now);
        if self.outcome().is_some() {
            return events;
        }
        if !matches!(self.phase, Phase::Headers) {
            self.end(Outcome::Failed(StreamError::InvalidStream), &mut events);
            return events;
        }
        self.stage_deadline = self.now + IDLE_TIMEOUT;
        match head.validate() {
            Ok(None) => self.phase = Phase::Body(Sse::default()),
            Ok(Some(rejection)) => self.phase = Phase::Rejected(rejection),
            Err(error) => self.end(Outcome::Failed(error), &mut events),
        }
        events
    }

    pub fn push(&mut self, bytes: &[u8], now: Instant) -> Vec<Event> {
        let mut events = self.tick(now);
        if bytes.is_empty() || self.outcome().is_some() {
            return events;
        }
        if let Err(error) = self.read(bytes, &mut events) {
            self.end(Outcome::Failed(error), &mut events);
        }
        events
    }

    fn read(&mut self, bytes: &[u8], events: &mut Vec<Event>) -> Result<(), StreamError> {
        match &mut self.phase {
            Phase::Headers => return Err(StreamError::InvalidStream),
            Phase::Rejected(rejection) => return rejection.push(bytes),
            Phase::End(_) => return Ok(()),
            Phase::Body(_) => {}
        }
        self.received_bytes = self.received_bytes.saturating_add(bytes.len());
        if self.received_bytes > RESPONSE_BYTES {
            return Err(StreamError::ResponseLimit);
        }
        // Any byte counts, including a partial UTF-8 scalar or a ping.
        self.stage_deadline = self.now + IDLE_TIMEOUT;
        let mut remaining = bytes;
        while let Phase::Body(parser) = &mut self.phase {
            let Some(frame) = parser.read(&mut remaining, self.realm)? else {
                break;
            };
            self.append(frame, events)?;
        }
        Ok(())
    }

    /// Clean EOF may terminate a last, unterminated frame. Without a finish
    /// marker the answer is partial even when the HTTP body ended cleanly.
    pub fn finish(&mut self, now: Instant) -> Vec<Event> {
        let mut events = self.tick(now);
        let error = match &mut self.phase {
            Phase::End(_) => return events,
            Phase::Headers => StreamError::Network,
            Phase::Rejected(rejection) => rejection.classify(self.realm),
            Phase::Body(parser) => {
                let tail = parser.finish(self.realm);
                let closed = parser.closed();
                match tail.and_then(|frame| self.append(frame, &mut events)) {
                    Err(error) => error,
                    Ok(()) if self.outcome().is_some() => return events,
                    Ok(()) => closed,
                }
            }
        };
        self.end(Outcome::Failed(error), &mut events);
        events
    }

    /// An I/O error must not parse an incomplete frame as a successful EOF.
    /// Accept only the error kind, never the raw transport error or URL.
    pub fn interrupt(&mut self, kind: ErrorKind, now: Instant) -> Vec<Event> {
        let mut events = self.tick(now);
        let error = match self.phase {
            Phase::End(_) => return events,
            Phase::Rejected(ref rejection) => rejection.status_only(),
            _ if matches!(
                kind,
                ErrorKind::ConnectionReset
                    | ErrorKind::ConnectionAborted
                    | ErrorKind::ConnectionRefused
            ) =>
            {
                StreamError::ConnectionReset
            }
            Phase::Headers => StreamError::Network,
            Phase::Body(_) => StreamError::Closed,
        };
        self.end(Outcome::Failed(error), &mut events);
        events
    }

    /// Preserve already emitted text. The pending, not-yet-visible batch is
    /// discarded on explicit stop, as in cancelRequest in the desktop host.
    pub fn cancel(&mut self, now: Instant) -> Vec<Event> {
        let mut events = self.tick(now);
        if self.outcome().is_none() {
            self.end(Outcome::Canceled, &mut events);
        }
        events
    }

    fn append(&mut self, frame: Frame, events: &mut Vec<Event>) -> Result<(), StreamError> {
        let Frame {
            content,
            reasoning,
            end,
        } = frame;
        if content.len() > FRAGMENT_BYTES || reasoning.len() > FRAGMENT_BYTES {
            return Err(StreamError::FragmentLimit);
        }
        let added = content.len() + reasoning.len();
        if self.output_bytes + added > OUTPUT_BYTES {
            return Err(StreamError::OutputLimit);
        }
        if added > 0 {
            self.output_bytes += added;
            self.content.push_str(&content);
            self.reasoning.push_str(&reasoning);
            if !content.is_empty() {
                self.received = Received::Content;
            } else if self.received == Received::None {
                self.received = Received::Reasoning;
            }
            self.batch_deadline.get_or_insert(self.now + BATCH_INTERVAL);
        }
        if let Some(outcome) = end {
            self.end(outcome, events);
        }
        Ok(())
    }

    fn flush(&mut self, events: &mut Vec<Event>) {
        if self.batch_deadline.take().is_some() {
            self.sequence += 1;
            events.push(Event::Delta {
                sequence: self.sequence,
                content: mem::take(&mut self.content),
                reasoning: mem::take(&mut self.reasoning),
            });
        }
    }

    fn end(&mut self, outcome: Outcome, events: &mut Vec<Event>) {
        if outcome == Outcome::Canceled {
            self.batch_deadline = None;
            self.content = String::new();
            self.reasoning = String::new();
        } else {
            self.flush(events);
        }
        self.phase = Phase::End(outcome);
        self.sequence += 1;
        events.push(Event::End {
            sequence: self.sequence,
            outcome,
            stats: Stats {
                duration_ms: (self.now - self.started)
                    .as_millis()
                    .try_into()
                    .unwrap_or(u64::MAX),
                received_bytes: self.received_bytes,
                output_bytes: self.output_bytes,
            },
        });
    }
}
