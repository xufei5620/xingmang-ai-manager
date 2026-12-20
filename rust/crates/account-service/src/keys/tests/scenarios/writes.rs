use super::*;
use std::sync::{Barrier, Mutex};
use xingmang_route_policy::Line;

#[test]
fn saves_only_the_edit_and_preserves_current_constraints_without_resending_a_secret() {
    let enabled = Arc::new(AtomicBool::new(false));
    let sent = enabled.clone();
    let s = scripted(Xingmang, move |r, c| {
        if let Call::Keys(_, op) = &c {
            match &op.action {
                Action::Read(id) => {
                    let mut row = example(*id);
                    row["group"] = json!("GPT");
                    row["expired_time"] = json!(2112322333);
                    return ok(json!({"success":true,"data":row}));
                }
                Action::Update(id, body) => {
                    assert_eq!(op.path(r.realm, op.account).unwrap(), "/api/token/");
                    assert!(op.query().is_empty());
                    #[cfg(feature = "https")]
                    assert_eq!(op.method(), reqwest::Method::PUT);
                    let fields: Value = serde_json::from_slice(body).unwrap();
                    assert_eq!(
                        fields,
                        json!({
                            "name":"新名字","group":"GPT","remain_quota":1250000,"unlimited_quota":false,
                            "id":id,"expired_time":2112322333,"model_limits":"model-1,model-2",
                            "model_limits_enabled":true,"cross_group_retry":false,"allow_ips":"192.0.2.10"
                        })
                    );
                    sent.store(true, Ordering::Relaxed);
                    return ok(json!({"success":true}));
                }
                _ => (),
            }
        }
        Offline.send(r, c)
    });
    let m = s.keys().unwrap();
    let row = m.list(&Query::default()).unwrap().keys.remove(0);
    assert!(row.unlimited);
    m.edit(&row, &rename("新名字")).unwrap();
    assert!(enabled.load(Ordering::Relaxed));
}

#[test]
fn incomplete_or_mismatched_detail_does_not_issue_a_write() {
    for missing in [
        "allow_ips",
        "model_limits_enabled",
        "model_limits",
        "cross_group_retry",
        "remain_quota",
        "unlimited_quota",
        "expired_time",
        "id",
        "user_id",
    ] {
        let s = scripted(Xingmang, move |r, c| {
            if let Call::Keys(_, op) = &c {
                match op.action {
                    Action::Read(id) => {
                        let mut detail = example(id);
                        if missing == "user_id" || missing == "id" {
                            detail[missing] = json!(999);
                        } else {
                            detail.as_object_mut().unwrap().remove(missing);
                        }
                        return ok(json!({"success":true,"data":detail}));
                    }
                    Action::Update(..) => panic!("the incomplete detail may not be written back"),
                    _ => (),
                }
            }
            Offline.send(r, c)
        });
        let m = s.keys().unwrap();
        let key = m.list(&Query::default()).unwrap().keys.remove(0);
        assert!(m.edit(&key, &rename("新名字")).is_err());
    }
}

#[test]
fn legacy_converts_a_remaining_amount_to_the_current_used_plus_remaining() {
    let saved = Arc::new(Mutex::new(Vec::new()));
    let receipts = saved.clone();
    let s = scripted(Legacy, move |r, c| {
        if let Call::Keys(_, op) = &c {
            match &op.action {
                Action::Read(id) => {
                    let row = json!({"id":id,"user_id":71,"name":"最新名字","status":"active",
                        "group_id":101,"quota":25.321987,"quota_used":2.123456,
                        "expires_at":"2036-12-01T00:00:00.555+08:00"});
                    return ok(json!({"code":0,"data":row}));
                }
                Action::Update(id, body) => {
                    assert_eq!(
                        op.path(r.realm, op.account).unwrap(),
                        format!("/api/v1/keys/{id}")
                    );
                    let mut data: Value = serde_json::from_slice(body).unwrap();
                    receipts.lock().unwrap().push(data.clone());
                    data["id"] = json!(id);
                    data["user_id"] = json!(71);
                    data["status"] = json!("active");
                    data["quota_used"] = json!(2.123456);
                    return ok(json!({"code":0,"data":data}));
                }
                _ => (),
            }
        }
        Offline.send(r, c)
    });
    let m = s.keys().unwrap();
    let key = m.list(&Query::default()).unwrap().keys.remove(0);
    m.edit(
        &key,
        &Changes {
            limit: Some(Limit::Dollars("3.750001".into())),
            ..Default::default()
        },
    )
    .unwrap();
    m.edit(&key, &rename("新名字")).unwrap();
    m.edit(
        &key,
        &Changes {
            limit: Some(Limit::Unlimited),
            ..Default::default()
        },
    )
    .unwrap();
    let values = saved.lock().unwrap();
    assert_eq!(
        values[0],
        json!({"name":"最新名字","group_id":101,"quota":5.873457,"expires_at":"2036-12-01T00:00:00.555+08:00"})
    );
    assert_eq!(values[1]["quota"], json!(25.321987));
    assert_eq!(values[2]["quota"], json!(0));
}

#[test]
fn only_enabled_eligible_current_site_keys_emit_a_status_only_put() {
    for state in 0..8 {
        let sends = Arc::new(AtomicUsize::new(0));
        let counter = sends.clone();
        let s = scripted(Xingmang, move |r, c| {
            if let Call::Keys(_, op) = &c {
                match &op.action {
                    Action::Read(id) => {
                        assert_eq!(
                            op.path(r.realm, op.account).unwrap(),
                            format!("/api/token/{id}")
                        );
                        #[cfg(feature = "https")]
                        assert_eq!(op.method(), reqwest::Method::GET);
                        let mut record = example(*id);
                        record["status"] = json!(2);
                        match state {
                            0 => record["status"] = json!(1),
                            1 => record["expired_time"] = json!(now() / 1000),
                            2 => record["remain_quota"] = json!(0),
                            3 => {
                                record.as_object_mut().unwrap().remove("unlimited_quota");
                            }
                            4 => record["id"] = json!(999),
                            5 => record["status"] = json!(3),
                            6 => record["status"] = json!(4),
                            _ => (),
                        };
                        return ok(json!({"success":true,"data":record}));
                    }
                    Action::Enable(body) => {
                        counter.fetch_add(1, Ordering::Relaxed);
                        assert_eq!(op.path(r.realm, op.account).unwrap(), "/api/token/");
                        assert_eq!(op.query(), [("status_only", "true".into())]);
                        #[cfg(feature = "https")]
                        assert_eq!(op.method(), reqwest::Method::PUT);
                        assert_eq!(
                            serde_json::from_slice::<Value>(body).unwrap(),
                            json!({"id":104,"status":1})
                        );
                        return ok(json!({"success":true}));
                    }
                    _ => (),
                }
            }
            Offline.send(r, c)
        });
        let m = s.keys().unwrap();
        let key = m
            .list(&Query::default().search("演示项目"))
            .unwrap()
            .keys
            .remove(0);
        assert!(key.can_enable());
        let expected = match state {
            0 => Ok(EnableResult::AlreadyEnabled),
            1 => Err(Problem::Expired),
            2 => Err(Problem::Exhausted),
            3 => Err(Problem::MissingDetails),
            4 => Err(Problem::Service(Failure::Stale)),
            _ => Ok(EnableResult::Enabled),
        };
        assert_eq!(m.enable(&key), expected);
        assert_eq!(sends.load(Ordering::Relaxed), usize::from(state >= 5));
    }
    let s = login(Legacy);
    let m = s.keys().unwrap();
    let page = m.list(&Query::default()).unwrap();
    assert!(page.keys.iter().all(|k| !k.can_enable()));
    assert_eq!(
        m.enable(&page.keys[0]),
        Err(Problem::Service(Failure::WrongRealm))
    );
}

#[test]
fn a_lost_response_is_not_replayed_or_reported_as_success() {
    for scenario in 0..5 {
        let n = Arc::new(AtomicUsize::new(0));
        let count = n.clone();
        let s = scripted(Xingmang, move |r, c| {
            if let Call::Keys(_, op) = &c
                && let Action::Common(Op::Create(_, body)) = &op.action
            {
                count.fetch_add(1, Ordering::Relaxed);
                let data: Value = serde_json::from_slice(body).unwrap();
                assert_eq!(data["remain_quota"], json!(5_000_000));
                return match scenario {
                    0 => Err(Failure::Timeout),
                    1 => ok(json!({"success":true,"user_id":999})),
                    2 => ok(json!({"message":"sk-never-forward"})),
                    3 => ok(json!({"success":false,"message":"sk-never-forward"})),
                    _ => Ok(Response {
                        status: 401,
                        body: Body::new(Vec::new()),
                    }),
                };
            }
            Offline.send(r, c)
        });
        let m = s.keys().unwrap();
        let result = m.create(&NewKey {
            name: "项目".into(),
            group: "GPT".into(),
            ..Default::default()
        });
        assert_eq!(
            result,
            Err(match scenario {
                3 => Problem::Refused,
                4 => Problem::Service(Failure::SessionLost),
                _ => Problem::Unconfirmed,
            })
        );
        assert_eq!(n.load(Ordering::Relaxed), 1);
    }
}

#[test]
fn another_selection_or_logout_drops_an_inflight_disclosure_and_prevents_later_writes() {
    for logout in [false, true] {
        let gate = Arc::new(Barrier::new(2));
        let peer = gate.clone();
        let s = scripted(Xingmang, move |r, c| {
            if let Call::Keys(_, op) = &c
                && matches!(op.action, Action::Common(Op::Detail(100)))
            {
                peer.wait();
                peer.wait();
            }
            Offline.send(r, c)
        });
        let m = Arc::new(s.keys().unwrap());
        let page = m.list(&Query::default()).unwrap();
        let first = page.keys[0].clone();
        let worker = m.clone();
        let task = std::thread::spawn(move || worker.reveal(&first));
        gate.wait();
        if logout {
            assert!(s.sign_out());
        } else {
            m.hide();
        }
        gate.wait();
        assert!(matches!(
            task.join().unwrap(),
            Err(Problem::Service(Failure::Stale))
        ));
        if logout {
            assert!(m.edit(&page.keys[0], &rename("新名字")).is_err());
        }
    }
}

#[test]
fn account_tokens_or_wrong_record_ids_never_become_revealed_keys() {
    for scenario in 0..5 {
        let s = scripted(Xingmang, move |r, c| {
            if let Call::Keys(_, op) = &c
                && let Action::Common(Op::Detail(id)) = op.action
            {
                let data = match scenario {
                    0 => json!({"id":id,"key":"sk-local-example"}),
                    1 => json!({"id":id,"key":"******abcd"}),
                    2 => json!({"id":999,"key":"sk-other-example"}),
                    3 => json!({"id":id,"user_id":77,"key":"sk-other-example"}),
                    _ => json!({"id":id,"key":"sk-...bad"}),
                };
                return ok(json!({"success":true,"data":data}));
            }
            Offline.send(r, c)
        });
        let manager = s.keys().unwrap();
        let p = manager.list(&Query::default()).unwrap();
        assert!(manager.reveal(&p.keys[0]).is_err());
    }
}

#[test]
fn managed_limits_are_scoped_to_active_tools_and_verified_preview_files() {
    for realm in [Xingmang, Legacy] {
        let session = login(realm);
        let permit = session.installation().unwrap();
        let root = tempfile::tempdir().unwrap();
        let scope = Scope {
            account: permit.account(),
            generation: 42,
        };
        let link = permit.link(
            root.path(),
            Request::installed(Tool::Codex, scope, 1),
            Line::Direct,
            &AtomicBool::new(false),
        );
        assert!(link.outcome.report.linked());
        let m = session.keys().unwrap();
        let query = Query::default();
        let page = m.list_for_tools(&query, root.path(), 42).unwrap();
        assert_eq!(
            page.keys
                .iter()
                .filter(|k| k.in_use_by == Some(Tool::Codex))
                .count(),
            1
        );
        let other = m.list_for_tools(&query, root.path(), 43).unwrap();
        assert!(other.keys.iter().all(|k| k.in_use_by.is_none()));
        let preview = m.tool_limits(None, 42).unwrap();
        assert_eq!(preview.len(), 3);
        assert!(
            preview
                .iter()
                .all(|l| l.key().is_some_and(|k| k.in_use_by.is_none()))
        );
        let limits = m.tool_limits(Some(root.path()), 42).unwrap();
        assert_eq!(limits.len(), 3);
        let codex = limits.iter().find(|l| l.tool() == Tool::Codex).unwrap();
        assert_eq!(codex.key().unwrap().id(), 101);
        m.set_tool_limit(Some(root.path()), 42, codex, Limit::Dollars("2.25".into()))
            .unwrap();
        let page = m.list(&query).unwrap();
        let changed = page.keys.iter().find(|k| k.id() == 101).unwrap();
        assert_eq!(
            changed.remaining.unwrap().checked_exact_microusd(),
            Some(2_250_000)
        );
        assert_eq!(changed.name, codex.key().unwrap().name);
        assert_eq!(changed.group, codex.group);
        let empty = ToolLimit {
            tool: Tool::Codex,
            key: None,
            group: String::new(),
        };
        assert_eq!(
            m.set_tool_limit(Some(root.path()), 42, &empty, Limit::Unlimited),
            Err(Problem::NoToolKey)
        );
    }
}
