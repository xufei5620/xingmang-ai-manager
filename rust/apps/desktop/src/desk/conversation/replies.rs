use super::*;
#[cfg(test)]
#[path = "replies_tests.rs"]
mod tests;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc::{SyncSender, TryRecvError, sync_channel},
};
use xingmang_account_service::{
    chat::{self, Chat},
    chat_stream::{Event, Outcome, StreamError},
};
use xingmang_records::conversations::{ContextRole, MAX_PARALLEL_REPLIES, Request, Role, Status};

pub(super) struct Attempt {
    request: Request,
    stop: Arc<AtomicBool>,
    sequence: u64,
    checkpoint: std::time::Instant,
}

impl Drop for Attempt {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
    }
}

/// Only the most recent assistant turn can be retried. The host invalidates
/// this marker on edits to the route or parameters. A restored transcript
/// does not carry the original request settings, so cannot authorize a retry.
pub(super) struct Turn {
    pub(super) id: u64,
    pub(super) notice: Option<&'static str>,
}

enum Update {
    Text(u64, String, String),
    End(Result<Outcome, &'static str>),
}

fn outbound(request: &Request) -> chat::Request {
    let p = request.parameters();
    let messages = request
        .messages()
        .iter()
        .map(|m| chat::Message {
            role: match m.role {
                ContextRole::System => chat::Role::System,
                ContextRole::User => chat::Role::User,
                ContextRole::Assistant => chat::Role::Assistant,
            },
            content: m.content.clone(),
        })
        .collect();
    chat::Request {
        group: request.group().to_owned(),
        model: request.model().to_owned(),
        messages,
        parameters: chat::Parameters {
            temperature: p.temperature,
            top_p: p.top_p,
            max_tokens: p.max_tokens,
            frequency_penalty: p.frequency_penalty,
            presence_penalty: p.presence_penalty,
            seed: p.seed,
        },
    }
}

fn pump(client: Chat, request: Request, stop: Arc<AtomicBool>, send: SyncSender<Update>) {
    if stop.load(Ordering::Acquire) || !client.current() {
        let _ = send.send(Update::End(Ok(Outcome::Canceled)));
        return;
    }
    let result = client.send(outbound(&request), &stop, |event| {
        if let Event::Delta {
            sequence,
            content,
            reasoning,
        } = event
            && send
                .send(Update::Text(sequence, content, reasoning))
                .is_err()
        {
            stop.store(true, Ordering::Release);
        }
    });
    // The service's return value includes preflight failures. It is the sole
    // terminal event even if the decoder also emitted End.
    let update = match result {
        Err(chat::Problem::Stopped) => Ok(Outcome::Canceled),
        other => other.map_err(|error| error.message()),
    };
    let _ = send.send(Update::End(update));
}

impl Session {
    pub(in crate::desk) fn can_send(&self) -> bool {
        let Some(workspace) = self.workspace() else {
            return false;
        };
        let chat = workspace.active();
        self.visible
            && !self.previous
            && !self.invalid_draft
            && self.pick.is_none()
            && !chat.is_busy()
            && self.pending.len() < MAX_PARALLEL_REPLIES
            && (!chat.draft.trim().is_empty() || !chat.draft_files.is_empty())
            && chat.draft_images.is_empty()
            && chat.draft_length_error().is_none()
            && self.check_model().is_ok()
    }

    pub(in crate::desk) fn can_retry_reply(&self) -> bool {
        let Some(workspace) = self.workspace() else {
            return false;
        };
        let chat = workspace.active();
        let Some(message) = chat.messages.last() else {
            return false;
        };
        self.visible
            && !self.previous
            && !self.invalid_draft
            && self.pick.is_none()
            && self.pending.len() < MAX_PARALLEL_REPLIES
            && message.role == Role::Assistant
            && matches!(message.status, Status::Error | Status::Canceled)
            && self.turns.get(&chat.id).is_some_and(|t| t.id == message.id)
            && self.check_model().is_ok()
    }

    fn reserve(&mut self, retry: bool) -> Result<Request, String> {
        self.editable()?;
        if self.invalid_draft || self.pick.is_some() {
            return Err("请先处理草稿或等待附件读取完成。".into());
        }
        self.check_model()?;
        if retry && !self.can_retry_reply() {
            return Err("原回复或模型设置已变化，请确认后重新发送。".into());
        }
        let workspace = self.workspace.as_mut().ok_or("聊天记录未载入。")?;
        let chat = workspace.active();
        let request = if retry {
            // begin_edited_reply preserves attachments but also the image IDs
            // from the original turn. This transport is explicitly text only.
            if chat.messages.iter().any(|m| !m.images.is_empty()) {
                return Err(ChatError::NoVision.to_string());
            }
            let user = chat
                .messages
                .iter()
                .rev()
                .nth(1)
                .filter(|m| m.role == Role::User)
                .ok_or("原消息已不存在。")?;
            let (id, text) = (user.id, user.text.clone());
            workspace.begin_edited_reply(id, &text, now())
        } else {
            workspace.begin_reply_with_vision(now(), false)
        }
        .map_err(|e| e.to_string())?;
        self.confirmation = None;
        self.turns.insert(
            request.conversation_id(),
            Turn {
                id: request.message_id(),
                notice: None,
            },
        );
        self.pending.insert(
            request.conversation_id(),
            Attempt {
                request: request.clone(),
                stop: Arc::new(AtomicBool::new(false)),
                sequence: 0,
                checkpoint: std::time::Instant::now(),
            },
        );
        Ok(request)
    }

    pub(super) fn stop(&mut self) -> Result<(), String> {
        let workspace = self.workspace.as_mut().ok_or("聊天记录未载入。")?;
        let id = workspace.active().id;
        let attempt = self.pending.remove(&id).ok_or("当前没有正在生成的回复。")?;
        workspace
            .cancel_reply(&attempt.request)
            .map_err(|e| e.to_string())?;
        if !self.offline()
            && let Some(turn) = self.turns.get_mut(&id)
        {
            turn.notice = Some("已停止接收。服务端可能已经计费，请确认后再重试。");
        }
        Ok(())
    }

    pub(super) fn stop_all(&mut self) {
        for (_, attempt) in self.pending.drain() {
            if let Some(workspace) = &mut self.workspace
                && workspace.cancel_reply(&attempt.request).is_ok()
                && self.writer.is_some()
            {
                self.dirty = true;
            }
        }
    }

    fn accepts(&self, conversation: u64, message: u64) -> bool {
        self.pending
            .get(&conversation)
            .is_some_and(|attempt| attempt.request.message_id() == message)
    }

    fn update_turn(&mut self, conversation: u64, message: u64, update: Update) -> bool {
        if !self.accepts(conversation, message) {
            return false;
        }
        let Some(workspace) = &mut self.workspace else {
            return false;
        };
        let Some(turn) = self.turns.get_mut(&conversation) else {
            return false;
        };
        let Some(attempt) = self.pending.get_mut(&conversation) else {
            return false;
        };
        let req = &attempt.request;
        let outcome = match update {
            Update::Text(sequence, content, reasoning) => {
                if sequence != attempt.sequence + 1 {
                    Err("回复顺序异常，已停止接收。")
                } else if (!content.is_empty() && workspace.push_delta(req, &content).is_err())
                    || (!reasoning.is_empty() && workspace.push_reasoning(req, &reasoning).is_err())
                {
                    Err("回复过长，已停止接收。")
                } else {
                    attempt.sequence = sequence;
                    return true;
                }
            }
            Update::End(result) => result,
        };
        let (result, note) = match outcome {
            Ok(Outcome::Complete) => (workspace.finish_reply(req, "", now()), None),
            Ok(Outcome::CutOff(reason)) => (
                workspace.finish_reply(req, "", now()),
                Some(reason.notice(req.parameters().max_tokens.is_some())),
            ),
            Ok(Outcome::Canceled) => (workspace.cancel_reply(req), None),
            Ok(Outcome::Failed(error)) => (workspace.fail_reply(req), Some(error.message())),
            Err(error) => (workspace.fail_reply(req), Some(error)),
        };
        turn.notice = note;
        if let Err(error) = result {
            let _ = workspace.fail_reply(req);
            self.notice = Some(error.to_string());
        }
        self.pending.remove(&conversation);
        false
    }
}

impl Desk {
    pub(super) fn begin_chat_reply(
        &mut self,
        retry: bool,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), String> {
        let client = if self.conversation.offline() {
            None
        } else {
            Some(
                self.chat_client()
                    .ok_or("登录状态已变化，请重新登录后再发送。")?,
            )
        };
        let request = self.conversation.reserve(retry)?;
        let id = request.conversation_id();
        let message = request.message_id();
        let stamp = self.conversation.stamp.clone();
        if let Some(client) = client {
            let stop = self.conversation.pending[&id].stop.clone();
            self.stream_chat(client, request, stop, w, cx);
        } else {
            // The exercise never uses the prompt or attachments to produce
            // an answer. Only explicitly marked synthetic text is displayed.
            cx.spawn_in(w, async move |this, cx| {
                for (step, text) in [
                    "【离线练习】",
                    "这是一段示例回复。",
                    "没有向 AI 服务发送内容，也不会扣费。",
                ]
                .into_iter()
                .enumerate()
                {
                    cx.background_executor()
                        .timer(Duration::from_millis(380))
                        .await;
                    let active = this.update_in(cx, |desk, w, c| {
                        if !desk.chat_current(&stamp) {
                            return false;
                        }
                        let state = &mut desk.conversation;
                        if !state.update_turn(
                            id,
                            message,
                            Update::Text(step as u64 + 1, text.into(), String::new()),
                        ) {
                            return false;
                        }
                        if step == 2 {
                            state.update_turn(id, message, Update::End(Ok(Outcome::Complete)));
                            desk.save_chat(w, c);
                        }
                        c.notify();
                        true
                    });
                    if !matches!(active, Ok(true)) {
                        break;
                    }
                }
            })
            .detach();
        }
        Ok(())
    }

    fn stream_chat(
        &mut self,
        client: Chat,
        request: Request,
        stop: Arc<AtomicBool>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let stamp = self.conversation.stamp.clone();
        let id = request.conversation_id();
        let message = request.message_id();
        let (send, receive) = sync_channel(8);
        cx.spawn_in(w, async move |this, cx| {
            cx.background_executor()
                .spawn(async move { pump(client, request, stop, send) })
                .detach();

            loop {
                cx.background_executor()
                    .timer(Duration::from_millis(35))
                    .await;
                let next = this.update_in(cx, |desk, w, c| {
                    if !desk.chat_current(&stamp) || !desk.conversation.accepts(id, message) {
                        return false;
                    }
                    for _ in 0..8 {
                        let update = match receive.try_recv() {
                            Ok(update) => update,
                            Err(TryRecvError::Empty) => break,
                            Err(TryRecvError::Disconnected) => {
                                Update::End(Err(StreamError::Closed.message()))
                            }
                        };
                        let streaming = desk.conversation.update_turn(id, message, update);
                        c.notify();
                        // Periodic snapshots keep partial text after a crash.
                        // Restoring a pending row never replays the request.
                        if streaming
                            && let Some(attempt) = desk.conversation.pending.get_mut(&id)
                            && attempt.checkpoint.elapsed() >= Duration::from_secs(5)
                        {
                            attempt.checkpoint = std::time::Instant::now();
                            desk.save_chat(w, c);
                        }
                        if !streaming {
                            desk.conversation.settle_model();
                            desk.save_chat(w, c);
                            return false;
                        }
                    }
                    true
                });
                if !matches!(next, Ok(true)) {
                    break;
                }
            }
        })
        .detach();
    }
}
