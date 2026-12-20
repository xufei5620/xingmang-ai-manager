//! Fixture mutations are local to one session, including repeated logins on
//! the same client. No password or original response is kept here.
use super::operation::{Action, Operation};
use crate::{Bearer, Failure, Profile, Realm, now};
use serde_json::{Value, json};
use std::sync::Mutex;

const CURRENT: &str = "a0000000-0000-4000-8000-000000000001";
const TABLET: &str = "a0000000-0000-4000-8000-000000000002";
const LAPTOP: &str = "a0000000-0000-4000-8000-000000000003";

pub(super) struct Practice(Mutex<Rows>);
struct Rows {
    display: Option<String>,
    others: Vec<&'static str>,
}

impl Default for Practice {
    fn default() -> Self {
        Self(Mutex::new(Rows {
            display: None,
            others: vec![TABLET, LAPTOP],
        }))
    }
}

impl Practice {
    pub(super) fn apply(&self, profile: &mut Profile, display: &mut Option<String>) {
        if let Ok(state) = self.0.lock()
            && let Some(name) = &state.display
        {
            if profile.account.realm() == Realm::Legacy {
                profile.name.clone_from(name);
            }
            *display = Some(name.clone());
        }
    }

    pub(super) fn password_changed(&self) {
        if let Ok(mut state) = self.0.lock() {
            state.others.clear();
        }
    }
}

pub(crate) fn sample(auth: &Bearer, op: Operation<'_>) -> Result<String, Failure> {
    if auth.account.user_id() != 71 {
        return Err(Failure::Offline);
    }
    let realm = auth.account.realm();
    op.path(realm, auth.account)?;
    let mut rows = op.practice.0.lock().map_err(|_| Failure::Busy)?;
    let data = match op.action {
        Action::Name(body) => {
            let input: Value = serde_json::from_slice(&body).map_err(|_| Failure::Offline)?;
            let key = if realm == Realm::Legacy {
                "username"
            } else {
                "display_name"
            };
            let name = input[key].as_str().ok_or(Failure::Offline)?;
            rows.display = Some(name.to_owned());
            if realm == Realm::Legacy {
                json!({"id":71,"username":name,"email":"preview@example.test","status":"active","balance":12.5})
            } else {
                Value::Null
            }
        }
        Action::LegacyPassword(_) => Value::Null,
        Action::List => {
            let mut list = vec![
                json!({"sid":CURRENT,"user_agent":"Windows xingmang-ai-manager/0.1.0","current":true}),
            ];
            for id in &rows.others {
                let tablet = *id == TABLET;
                let (agent, address, elapsed) = if tablet {
                    (
                        "Mozilla/5.0 (iPad) Version/18.0 Safari/605.1",
                        "192.0.2.12",
                        3600,
                    )
                } else {
                    ("Mozilla/5.0 (Macintosh) Chrome/127", "198.51.100.2", 720)
                };
                list.push(json!({"sid":id, "current":false, "user_agent":agent,
                    "last_active_at":(now()/1000).saturating_sub(elapsed),"ip":address}));
            }
            Value::Array(list)
        }
        Action::One(id) => {
            let index = rows
                .others
                .iter()
                .position(|s| *s == id)
                .ok_or(Failure::Stale)?;
            rows.others.remove(index);
            json!({"revoked_sid":id, "current":false})
        }
        Action::Others => {
            let count = rows.others.len();
            rows.others.clear();
            json!({"revoked_count":count})
        }
    };
    Ok(match realm {
        Realm::Xingmang => json!({"success":true,"data":data}),
        Realm::Legacy => json!({"code":0,"data":data}),
    }
    .to_string())
}
