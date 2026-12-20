//! The preview stores only synthetic account rows, in this login's memory.
//! Start from the same tool directory as the installation preview. This
//! transport cannot read files or submit requests to a configured host.
use super::{Action, Failure, Op, Operation, Realm};
use crate::{Bearer, sample::tool_reply};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};

pub(super) type Practice = Arc<Mutex<Option<PracticeRows>>>;

pub(super) struct PracticeRows {
    items: Vec<Value>,
    next: u64,
}

fn entries(realm: Realm) -> Result<Vec<Value>, Failure> {
    let seed = tool_reply(realm, Op::Page(1))?;
    let mut data: Value = serde_json::from_str(&seed).map_err(|_| Failure::Offline)?;
    let mut entries = data["data"]["items"]
        .take()
        .as_array()
        .cloned()
        .ok_or(Failure::Offline)?;
    for row in &mut entries {
        if realm == Realm::Legacy {
            row["created_at"] = json!("2026-01-02T00:00:00Z");
        } else {
            row["model_limits"] = json!("");
            row["cross_group_retry"] = json!(false);
            row["used_quota"] = json!(0);
            row["remain_quota"] = json!(0);
            row["created_time"] = json!(1767312000);
        }
    }
    // A stopped, non-tool record lets the user exercise the enable flow.
    let mut spare = entries.first().cloned().ok_or(Failure::Offline)?;
    spare["id"] = json!(104);
    spare["name"] = json!("演示项目");
    spare["key"] = json!("****0104");
    spare["status"] = if realm == Realm::Legacy {
        json!("inactive")
    } else {
        json!(2)
    };
    entries.push(spare);
    Ok(entries)
}

pub(crate) fn sample(auth: &Bearer, op: Operation) -> Result<String, Failure> {
    let realm = auth.account.realm();
    if auth.account != op.account || auth.account.user_id() != 71 {
        return Err(Failure::Stale);
    }
    if matches!(op.action, Action::Common(Op::Groups)) {
        return tool_reply(realm, Op::Groups);
    }
    let mut store = op.practice.lock().map_err(|_| Failure::Busy)?;
    if store.is_none() {
        *store = Some(PracticeRows {
            items: entries(realm)?,
            next: 105,
        });
    }
    let PracticeRows { items: rows, next } = store.as_mut().ok_or(Failure::Offline)?;
    let old = realm == Realm::Legacy;
    let data = match op.action {
        Action::List(number, size) => {
            let page = rows
                .iter()
                .skip((number - 1) * size)
                .take(size)
                .collect::<Vec<_>>();
            json!({"items":page,"page":number,"page_size":size,"total":rows.len()})
        }
        Action::Common(Op::Page(number)) => {
            let page = rows
                .iter()
                .skip((number - 1) * 100)
                .take(100)
                .collect::<Vec<_>>();
            json!({"items":page,"page":number,"page_size":100,"total":rows.len()})
        }
        Action::Revoke(id) => {
            let index = rows
                .iter()
                .position(|r| r["id"] == id)
                .ok_or(Failure::Offline)?;
            rows.remove(index);
            Value::Null
        }
        Action::Common(Op::Detail(id)) => {
            let mut row = rows
                .iter()
                .find(|r| r["id"] == id)
                .cloned()
                .ok_or(Failure::Offline)?;
            let suffix = if id < 105 {
                id.to_string()
            } else {
                let role = if old {
                    row["group_id"].as_u64()
                } else {
                    [
                        xingmang_install_core::Tool::Claude,
                        xingmang_install_core::Tool::Codex,
                        xingmang_install_core::Tool::Grok,
                        xingmang_install_core::Tool::AntigravityCli,
                    ]
                    .into_iter()
                    .position(|tool| {
                        xingmang_cli_config::groups::managed_cli_profile(tool, realm)
                            .is_some_and(|p| p.group == row["group"])
                    })
                    .map(|n| 100 + n as u64)
                }
                .ok_or(Failure::InvalidIdentifier)?;
                format!("{role}-{id}")
            };
            row["key"] = json!(format!(
                "sample-{}-local-{suffix}",
                if old { "old" } else { "xm" }
            ));
            row
        }
        Action::Read(id) => rows
            .iter()
            .find(|r| r["id"] == id)
            .cloned()
            .ok_or(Failure::Offline)?,
        Action::Common(Op::Create(_, body)) => {
            let mut row: Value =
                serde_json::from_slice(&body).map_err(|_| Failure::InvalidIdentifier)?;
            let id = *next;
            *next += 1;
            row["id"] = json!(id);
            row["user_id"] = json!(71);
            row["key"] = json!(format!("****{:04}", id % 10_000));
            if old {
                row["status"] = json!("active");
                row["quota_used"] = json!(0);
                row["expires_at"] = Value::Null;
                row["created_at"] = json!("2026-01-02T00:00:00Z");
            } else {
                row["status"] = json!(1);
                row["used_quota"] = json!(0);
                row["model_limits_enabled"] = json!(false);
                row["model_limits"] = json!("");
                row["allow_ips"] = Value::Null;
                row["cross_group_retry"] = json!(false);
                row["created_time"] = json!(crate::now() / 1000);
            }
            rows.insert(0, row.clone());
            if old { row } else { Value::Null }
        }
        Action::Update(id, body) | Action::Common(Op::EndTime(id, body)) => {
            let fields: serde_json::Map<String, Value> =
                serde_json::from_slice(&body).map_err(|_| Failure::InvalidIdentifier)?;
            let row = rows
                .iter_mut()
                .find(|r| r["id"] == id)
                .ok_or(Failure::Offline)?;
            for (key, value) in fields {
                row[&key] = if key == "expires_at" && value == "" {
                    Value::Null
                } else {
                    value
                };
            }
            row.clone()
        }
        Action::Enable(body) => {
            let change: Value =
                serde_json::from_slice(&body).map_err(|_| Failure::InvalidIdentifier)?;
            let row = rows
                .iter_mut()
                .find(|r| r["id"] == change["id"])
                .ok_or(Failure::Offline)?;
            row["status"] = json!(1);
            row.clone()
        }
        Action::Common(Op::Groups) => return Err(Failure::Offline),
    };
    Ok(if old {
        json!({"code":0,"data":data})
    } else {
        json!({"success":true,"data":data})
    }
    .to_string())
}
