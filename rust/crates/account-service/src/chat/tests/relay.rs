//! Synthetic account and SSE exchange. No socket, disk, real credential or
//! model request is involved even when built with the HTTPS adapter.
use super::*;
use crate::{
    chat_stream::{CutOff, ResponseHead},
    transport::{Exchange, Response, Route},
};
use serde_json::{Value, json};
use xingmang_route_policy::Line;

#[derive(Clone, Copy, Default, Eq, PartialEq)]
enum Case {
    #[default]
    Normal,
    Image,
    Create,
    Uncertain,
    NoGroup,
    NoModel,
    RejectedProbe,
    WrongOwner,
    Exhausted,
    Restricted,
    LoginAsKey,
    SecretModel,
    Partial,
    Filtered,
    Rejected,
    Late,
}

struct Relay {
    realm: Realm,
    case: Case,
    actions: Mutex<Vec<&'static str>>,
    name: Mutex<Option<String>>,
    stop: Arc<AtomicBool>,
}

impl Relay {
    fn login(realm: Realm, case: Case) -> (Session, Arc<Self>) {
        let mut session = sample(realm);
        let relay = Arc::new(Self {
            realm,
            case,
            name: Mutex::new(None),
            actions: Mutex::new(Vec::new()),
            stop: Arc::new(AtomicBool::new(false)),
        });
        session.owner.wire = relay.clone();
        (session, relay)
    }

    fn count(&self, op: &str) -> usize {
        self.actions
            .lock()
            .unwrap()
            .iter()
            .filter(|s| **s == op)
            .count()
    }

    fn mark(&self, op: &'static str) {
        self.actions.lock().unwrap().push(op);
    }

    fn wrap(&self, data: Value) -> Value {
        match self.realm {
            Realm::Xingmang => json!({"success":true, "data": data}),
            Realm::Legacy => json!({"code":0, "data":data}),
        }
    }

    fn row(&self, id: u64, name: &str) -> Value {
        let owner = if self.case == Case::WrongOwner {
            72
        } else {
            71
        };
        if self.realm == Realm::Xingmang {
            json!({"id":id,"name":name,"user_id":owner,
                "group": if self.case == Case::Image { "图片模型" } else { "GPT" }, "status":1,
                "expired_time":-1,"unlimited_quota":self.case != Case::Exhausted,"remain_quota":0,
                "model_limits_enabled":self.case==Case::Restricted})
        } else {
            json!({"id":id,"name":name,"user_id":owner,"group_id":9,"status":"active",
                "quota": if self.case==Case::Exhausted { 1 } else { 0 }, "quota_used":1,
                "ip_whitelist": if self.case==Case::Restricted {json!(["demo"])} else {json!([])}})
        }
    }

    fn existing(&self) -> Option<String> {
        match self.case {
            Case::Create | Case::Uncertain => self.name.lock().unwrap().clone(),
            _ if self.realm == Realm::Legacy => Some("xingmang-chat".to_owned()),
            _ => Some("xingmang-chat-synthetic".to_owned()),
        }
    }

    fn check_key(&self, key: &str) {
        match self.realm {
            Realm::Xingmang => assert!(key == "sk-local-demo-chat-only"),
            Realm::Legacy => assert!(key == "local-demo-chat-only"),
        }
    }

    fn reply(&self, status: u16, body: Value) -> Result<Response, Failure> {
        Ok(Response {
            status,
            body: Body::new(body.to_string().into_bytes()),
        })
    }
}

impl Exchange for Relay {
    fn send(&self, route: Route, call: Call<'_>) -> Result<Response, Failure> {
        assert_eq!(route.realm, self.realm);
        assert_eq!(route.line, Line::preferred(self.realm));
        call.validate(route)?;
        let current = self.realm == Realm::Xingmang;
        let data = match call {
            Call::Logout(_) => return crate::sample::Offline.send(route, call),
            Call::GroupModels(auth, group) => {
                assert!(current);
                assert_eq!(auth.account.user_id(), 71);
                self.mark("menu");
                if self.case == Case::Image {
                    assert_eq!(group, "图片模型");
                    json!(["gpt-image-2", "gpt-5.6-sol", "sora-2"])
                } else {
                    assert_eq!(group, "GPT");
                    json!(["gpt-5.6-sol", "gpt-5.6-sol", "gpt-4o"])
                }
            }
            Call::Tool(auth, op) => {
                assert_eq!(auth.account.user_id(), 71);
                assert_eq!(auth.account.realm(), self.realm);
                match op {
                    Op::Groups => {
                        self.mark("groups");
                        if self.case == Case::NoGroup {
                            if current { json!({}) } else { json!([]) }
                        } else if self.case == Case::Image {
                            if current {
                                json!({"图片模型":{"ratio":"0.45x"}})
                            } else {
                                json!([{"id":9,"name":"图片模型","status":"active","platform":"openai","rate_multiplier":0.65}])
                            }
                        } else if current {
                            json!({"GPT":{"ratio":"0.45x"},"Claude-MAX":{"ratio":0.8}})
                        } else {
                            json!([{"id":9,"name":"Codex_pro","status":"active","platform":"openai","rate_multiplier":0.65}])
                        }
                    }
                    Op::Page(1) => {
                        self.mark("list");
                        let mut rows = vec![self.row(88, "xingmang-desktop-codex")];
                        if let Some(name) = self.existing() {
                            rows.push(self.row(41, &name));
                        }
                        json!({"items":rows,"total":rows.len(),"page_size":100,"page":1})
                    }
                    Op::Create(site, body) => {
                        self.mark("create");
                        assert_eq!(site, self.realm);
                        assert!(matches!(self.case, Case::Create | Case::Uncertain));
                        let receipt: Value = serde_json::from_slice(&body).unwrap();
                        let name = receipt["name"].as_str().unwrap();
                        if current {
                            assert!(name.ends_with("-GPT-对话"));
                            assert_eq!(receipt["group"], "GPT");
                        } else {
                            assert_eq!(name, "xingmang-chat");
                            assert_eq!(receipt["group_id"], 9);
                        }
                        assert!(
                            self.name
                                .lock()
                                .unwrap()
                                .replace(name.to_string())
                                .is_none()
                        );
                        if self.case == Case::Uncertain {
                            return Err(Failure::Timeout);
                        }
                        if current {
                            Value::Null
                        } else {
                            self.row(41, name)
                        }
                    }
                    Op::Detail(id) => {
                        self.mark("detail");
                        assert_eq!(id, 41, "a same-group tool key is not a chat key");
                        let mut value = self.row(id, &self.existing().unwrap());
                        value["key"] = if self.case == Case::LoginAsKey {
                            json!(auth.token.as_str())
                        } else {
                            json!("local-demo-chat-only")
                        };
                        value
                    }
                    _ => panic!("unexpected account operation"),
                }
            }
            Call::Models(site, key) => {
                self.mark("models");
                assert_eq!(site, self.realm);
                self.check_key(key);
                let model = match self.case {
                    Case::Image => {
                        return self.reply(
                            200,
                            json!({"data":[
                                {"id":"gpt-image-2"}, {"id":"gpt-5.6-sol"}, {"id":"sora-2"}
                            ]}),
                        );
                    }
                    Case::NoModel => "different-model",
                    Case::SecretModel => "local-demo-chat-only",
                    Case::RejectedProbe => {
                        return self.reply(
                            403,
                            json!({"error":{"code":"pre_consume_token_quota_failed"}}),
                        );
                    }
                    _ => "gpt-5.6-sol",
                };
                return self.reply(200, json!({"data":[{"id":model}]}));
            }
            _ => panic!("unexpected operation in chat"),
        };
        self.reply(200, self.wrap(data))
    }

    fn chat(
        &self,
        route: Route,
        key: &str,
        body: Body,
        flow: &mut Flow<'_>,
    ) -> Result<(), Failure> {
        self.mark("submit");
        assert_eq!(route.realm, self.realm);
        assert_eq!(route.line, Line::preferred(self.realm));
        self.check_key(key);
        let request: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            request,
            json!({
                "model": "gpt-5.6-sol", "stream": true,
                "messages": [{"role":"user","content":"本地测试"}]
            })
        );
        if self.case == Case::Rejected {
            flow.headers(ResponseHead::new(403, "application/json"));
            flow.push(
                br#"{"error":{"message":"Bearer synthetic at https://private.example.invalid"}}"#,
            );
            return Ok(());
        }
        flow.headers(ResponseHead::new(200, "text/event-stream"));
        for b in
            "data: {\"choices\":[{\"delta\":{\"content\":\"你好\",\"reasoning\":\"想\"}}]}\r\n\r\n"
                .as_bytes()
                .chunks(1)
        {
            flow.push(b);
        }
        match self.case {
            Case::Partial => return Err(Failure::Network),
            Case::Filtered => {
                flow.push(b"data: {\"choices\":[{\"finish_reason\":\"content_filter\"}]}\n\n")
            }
            Case::Late => {
                self.stop.store(true, Ordering::Release);
                flow.push(b"data: {\"choices\":[{\"delta\":{\"content\":\"late\"}}]}\n\n");
            }
            _ => {}
        }
        flow.push(b"data: [DONE]\n\n");
        Ok(())
    }
}

#[test]
fn menu_discovery_and_private_group_keys_follow_the_original_realm() {
    for realm in [Realm::Xingmang, Realm::Legacy] {
        let (session, relay) = Relay::login(realm, Case::Normal);
        let chat = session.chat().unwrap();
        let request = request(realm);
        let groups = chat.groups().unwrap();
        let group = groups.iter().find(|g| g.name == request.group).unwrap();
        assert_eq!(
            group.ratio,
            Some(if realm == Realm::Legacy { 0.65 } else { 0.45 })
        );
        assert_eq!(group.recommended, realm == Realm::Xingmang);
        let models = chat.models(&request.group).unwrap();
        assert_eq!(models.iter().filter(|m| *m == &request.model).count(), 1);
        assert_eq!(relay.count("menu"), usize::from(realm == Realm::Xingmang));
        assert_eq!(relay.count("detail"), usize::from(realm == Realm::Legacy));
        assert_eq!(relay.count("create"), 0);
        assert_eq!(relay.count("submit"), 0);
    }
}

#[test]
fn image_groups_on_each_relay_use_only_their_own_chat_grant() {
    for realm in [Realm::Xingmang, Realm::Legacy] {
        let (session, relay) = Relay::login(realm, Case::Image);
        let chat = session.chat().unwrap();
        let image = "图片模型";
        let model = "gpt-image-2";
        assert!(matches!(
            chat.for_image(image, model, &relay.stop, Instant::now()),
            Err(Problem::Timeout)
        ));
        assert!(relay.actions.lock().unwrap().is_empty());
        let deadline = Instant::now() + std::time::Duration::from_secs(320);
        assert_eq!(chat.models(image).unwrap(), [model]);
        let access = chat.for_image(image, model, &relay.stop, deadline).unwrap();
        assert_eq!(access.permit.account(), chat.account());
        assert_eq!(access.key_id, Some(41));
        relay.check_key(&access.key);
        assert!(matches!(
            chat.for_image(image, "gpt-image-2.6-flare", &relay.stop, deadline),
            Err(Problem::Model)
        ));
        assert!(matches!(
            chat.for_image("missing", model, &relay.stop, deadline),
            Err(Problem::Group)
        ));
        assert_eq!(relay.count("create"), 0);
        assert_eq!(relay.count("submit"), 0);
    }
}

#[test]
fn two_overlapping_preparations_share_one_check_but_a_later_turn_rechecks() {
    let realm = Realm::Xingmang;
    let (session, relay) = Relay::login(realm, Case::Create);
    let first = session.chat().unwrap();
    let second = session.chat().unwrap();
    let request = request(realm);
    let mut pending = Attempt::new(&second, &relay.stop);
    pending.started -= std::time::Duration::from_millis(1);
    let a = Attempt::new(&first, &relay.stop).prepare(&request).unwrap();
    let b = pending.prepare(&request).unwrap();
    assert!(Arc::ptr_eq(&a.key, &b.key));
    assert_eq!(relay.count("create"), 1);
    assert_eq!(relay.count("models"), 1);
    Attempt::new(&second, &relay.stop)
        .prepare(&request)
        .unwrap();
    assert_eq!(relay.count("models"), 2);
    assert_eq!(relay.count("submit"), 0);
}

#[test]
fn creates_only_chat_keys_and_probes_again_on_each_explicit_send() {
    for realm in [Realm::Xingmang, Realm::Legacy] {
        let (session, relay) = Relay::login(realm, Case::Create);
        let chat = session.chat().unwrap();
        for _ in 0..2 {
            let mut events = Vec::new();
            assert_eq!(
                chat.send(request(realm), &relay.stop, |event| events.push(event)),
                Ok(Outcome::Complete)
            );
            assert!(matches!(&events[..], [
                Event::Delta { content, reasoning, sequence:1 },
                Event::End { outcome:Outcome::Complete, sequence:2, .. }
            ] if content == "你好" && reasoning == "想"));
        }
        assert_eq!(relay.count("create"), 1);
        assert_eq!(relay.count("detail"), 1);
        assert_eq!(relay.count("models"), 2);
        assert_eq!(relay.count("submit"), 2);
    }
}

#[test]
fn failed_preparation_never_spends_or_bypasses_the_chat_key_limit() {
    for realm in [Realm::Xingmang, Realm::Legacy] {
        for (case, problem) in [
            (Case::NoGroup, Problem::Group),
            (Case::NoModel, Problem::Model),
            (Case::RejectedProbe, Problem::Quota),
            (Case::WrongOwner, Problem::Service(Failure::Stale)),
            (Case::Exhausted, Problem::Quota),
            (Case::Restricted, Problem::KeyUnavailable),
            (Case::LoginAsKey, Problem::KeyUnavailable),
            (Case::SecretModel, Problem::KeyUnavailable),
            (Case::Uncertain, Problem::Unconfirmed),
        ] {
            let (session, relay) = Relay::login(realm, case);
            let chat = session.chat().unwrap();
            let result = chat.send(request(realm), &relay.stop, |_| {
                panic!("no stream expected")
            });
            assert_eq!(result, Err(problem));
            assert_eq!(relay.count("submit"), 0);
            assert_eq!(relay.count("create"), usize::from(case == Case::Uncertain));
        }
    }
}

#[test]
fn end_signals_do_not_retry_even_when_the_reader_keeps_delivering_data() {
    for (case, expected) in [
        (Case::Partial, Outcome::Failed(StreamError::Closed)),
        (Case::Filtered, Outcome::CutOff(CutOff::Filtered)),
        (Case::Rejected, Outcome::Failed(StreamError::Forbidden)),
        (Case::Late, Outcome::Canceled),
    ] {
        let realm = Realm::Xingmang;
        let (session, relay) = Relay::login(realm, case);
        let chat = session.chat().unwrap();
        let mut events = Vec::new();
        assert_eq!(
            chat.send(request(realm), &relay.stop, |event| events.push(event)),
            Ok(expected)
        );
        assert_eq!(relay.count("submit"), 1);
        assert_eq!(
            events
                .iter()
                .filter(|e| matches!(e, Event::End { .. }))
                .count(),
            1
        );
        if matches!(case, Case::Partial | Case::Filtered) {
            assert!(
                matches!(&events[0], Event::Delta{ content, reasoning, .. } if content=="你好" && reasoning=="想")
            );
        } else {
            assert_eq!(events.len(), 1);
        }
    }
}
