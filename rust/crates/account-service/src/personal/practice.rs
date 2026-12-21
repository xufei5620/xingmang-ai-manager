//! Fixture mutations are local to one session, including repeated logins on
//! the same client. No password or original response is kept here.
use super::operation::{Action, Operation};
use crate::sample::{ALTERNATE_ID, alternate_profile};
use crate::{Bearer, Failure, Profile, Realm, now};
use serde_json::{Value, json};
use std::sync::Mutex;

const CURRENT: &str = "a0000000-0000-4000-8000-000000000001";
const TABLET: &str = "a0000000-0000-4000-8000-000000000002";
const LAPTOP: &str = "a0000000-0000-4000-8000-000000000003";
const SECOND_CURRENT: &str = "b0000000-0000-4000-8000-000000000001";
const SECOND_PHONE: &str = "b0000000-0000-4000-8000-000000000002";

impl crate::Session {
    pub(crate) fn clear_sample_devices(&mut self) {
        self.forget_devices();
    }
}

// Keep demo-only rows off the stack of each Login and its UI messages.
#[derive(Default)]
pub(super) struct Practice(Box<Mutex<Rows>>);
#[derive(Default)]
struct Rows {
    owner: Option<crate::AccountId>,
    display: Option<String>,
    others: Option<Vec<&'static str>>,
}

impl Practice {
    pub(super) fn apply(&self, profile: &mut Profile, display: &mut Option<String>) {
        if let Ok(state) = self.0.lock()
            && state.owner == Some(profile.account)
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
            state.others = Some(Vec::new());
        }
    }
}

pub(crate) fn sample(auth: &Bearer, op: Operation<'_>) -> Result<String, Failure> {
    if !matches!(auth.account.user_id(), 71 | ALTERNATE_ID) {
        return Err(Failure::Offline);
    }
    let realm = auth.account.realm();
    op.path(realm, auth.account)?;
    let mut rows = op.practice.0.lock().map_err(|_| Failure::Busy)?;
    if *rows.owner.get_or_insert(auth.account) != auth.account {
        return Err(Failure::Stale);
    }
    let second = auth.account.user_id() == ALTERNATE_ID;
    let others = rows.others.get_or_insert_with(|| {
        if second {
            vec![SECOND_PHONE]
        } else {
            vec![TABLET, LAPTOP]
        }
    });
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
            if realm == Realm::Legacy && second {
                let mut user = alternate_profile(realm);
                user["username"] = json!(name);
                user
            } else if realm == Realm::Legacy {
                json!({"id":71,"username":name,"email":"preview@example.test","status":"active","balance":12.5})
            } else {
                Value::Null
            }
        }
        Action::LegacyPassword(_) => Value::Null,
        Action::List => {
            let current = if second { SECOND_CURRENT } else { CURRENT };
            let mut list = vec![
                json!({"sid":current,"user_agent":"Windows xingmang-ai-manager/0.1.0","current":true}),
            ];
            for &id in others.iter() {
                let (agent, address, elapsed) = if id == SECOND_PHONE {
                    (
                        "Mozilla/5.0 (Linux; Android 14) Chrome/125",
                        "203.0.113.27",
                        1200,
                    )
                } else if id == TABLET {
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
            let index = others.iter().position(|s| *s == id).ok_or(Failure::Stale)?;
            others.remove(index);
            json!({"revoked_sid":id, "current":false})
        }
        Action::Others => {
            let count = others.len();
            others.clear();
            json!({"revoked_count":count})
        }
    };
    Ok(match realm {
        Realm::Xingmang => json!({"success":true,"data":data}),
        Realm::Legacy => json!({"code":0,"data":data}),
    }
    .to_string())
}
