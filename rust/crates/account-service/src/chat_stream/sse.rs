use super::{CutOff, EVENT_BYTES, Outcome, Realm, StreamError, errors::legacy_balance};
use serde_json::Value;
use std::{borrow::Cow, str};
use zeroize::{Zeroize, Zeroizing};

#[derive(Default)]
pub(super) struct Frame {
    pub content: String,
    pub reasoning: String,
    pub end: Option<Outcome>,
}

#[derive(Default)]
pub(super) struct Sse {
    bytes: Zeroizing<Vec<u8>>,
    validated: usize,
    // Defer counting the last line ending until we know whether it belongs
    // to a multiline event or the blank-line delimiter, even across reads.
    pending_eol: usize,
    after_cr: bool,
    started: bool,
    bare_balance: bool,
}

impl Sse {
    pub fn read(&mut self, input: &mut &[u8], realm: Realm) -> Result<Option<Frame>, StreamError> {
        while let Some((&byte, rest)) = input.split_first() {
            *input = rest;
            if self.after_cr {
                self.after_cr = false;
                if byte == b'\n' {
                    if self.pending_eol != 0 {
                        self.pending_eol = 2;
                    }
                    continue;
                }
            }
            if byte == b'\n' || byte == b'\r' {
                self.after_cr = byte == b'\r';
                if self.pending_eol != 0 {
                    return self.finish(realm).map(Some);
                }
                if !self.bytes.is_empty() {
                    self.pending_eol = 1;
                }
                continue;
            }
            if self.bytes.len() + self.pending_eol >= EVENT_BYTES {
                return Err(StreamError::EventLimit);
            }
            if self.pending_eol != 0 {
                if self.pending_eol == 2 {
                    self.bytes.push(b'\r');
                }
                self.bytes.push(b'\n');
                self.pending_eol = 0;
            }
            self.bytes.push(byte);
        }
        // Recheck at most the last incomplete scalar on the next push. A
        // byte-at-a-time sender cannot make us rescan a growing event.
        match str::from_utf8(&self.bytes[self.validated..]) {
            Ok(_) => self.validated = self.bytes.len(),
            Err(e) if e.error_len().is_none() && self.pending_eol == 0 => {
                self.validated += e.valid_up_to();
            }
            Err(_) => return Err(StreamError::InvalidStream),
        }
        Ok(None)
    }

    pub fn finish(&mut self, realm: Realm) -> Result<Frame, StreamError> {
        let text = str::from_utf8(&self.bytes).map_err(|_| StreamError::InvalidStream)?;
        let text = if self.started {
            text
        } else {
            text.strip_prefix('\u{feff}').unwrap_or(text)
        };
        self.started = true;
        let result = if let Some(data) = event_data(text) {
            parse(&data, realm)
        } else {
            // The legacy queue sometimes ends with a bare billing error after
            // a ping. Retain only the classification, never the raw payload.
            if realm == Realm::Legacy && text.trim_start().starts_with('{') {
                self.bare_balance = serde_json::from_str(text).is_ok_and(|v| legacy_balance(&v));
            }
            Ok(Frame::default())
        };
        // Clear only the occupied slice here. Scrubbing the full capacity
        // after each tiny ping would repeatedly wipe the largest prior frame.
        self.bytes.as_mut_slice().zeroize();
        self.bytes.clear();
        self.pending_eol = 0;
        self.validated = 0;
        result
    }

    pub fn closed(&self) -> StreamError {
        if self.bare_balance {
            StreamError::Balance
        } else {
            StreamError::Closed
        }
    }
}

fn event_data(frame: &str) -> Option<Cow<'_, str>> {
    let mut lines = frame.lines().filter_map(|line| {
        let value = line.strip_prefix("data:")?;
        Some(value.strip_prefix(' ').unwrap_or(value))
    });
    let mut result = Cow::Borrowed(lines.next()?);
    for line in lines {
        result.to_mut().push('\n');
        result.to_mut().push_str(line);
    }
    Some(result)
}

fn parse(data: &str, realm: Realm) -> Result<Frame, StreamError> {
    if data.is_empty() {
        return Ok(Frame::default());
    }
    if data.trim() == "[DONE]" {
        return Ok(Frame {
            end: Some(Outcome::Complete),
            ..Frame::default()
        });
    }
    let payload: Value = serde_json::from_str(data).map_err(|_| StreamError::InvalidStream)?;
    if !payload.is_object() {
        return Err(StreamError::InvalidStream);
    }
    if payload.get("error").is_some()
        || matches!(payload["type"].as_str(), Some("error" | "upstream_error"))
    {
        return Err(if realm == Realm::Legacy && legacy_balance(&payload) {
            StreamError::Balance
        } else {
            StreamError::Upstream
        });
    }
    // Role, queue and usage-only events count for liveness but add no text.
    let choice = &payload["choices"][0];
    let fields = if choice["delta"].is_object() {
        &choice["delta"]
    } else {
        &choice["message"]
    };
    let text = |primary: &str, fallback: &str| {
        fields[primary]
            .as_str()
            .or_else(|| fields[fallback].as_str())
            .unwrap_or_default()
            .to_owned()
    };
    let end = choice["finish_reason"]
        .as_str()
        .map(str::trim)
        .filter(|reason| !reason.is_empty())
        .map(|reason| match reason.to_ascii_lowercase().as_str() {
            "length" | "max_tokens" | "max_output_tokens" => Outcome::CutOff(CutOff::Length),
            "content_filter" | "safety" | "refusal" => Outcome::CutOff(CutOff::Filtered),
            _ => Outcome::Complete,
        });
    Ok(Frame {
        content: text("content", "refusal"),
        reasoning: text("reasoning_content", "reasoning"),
        end,
    })
}
