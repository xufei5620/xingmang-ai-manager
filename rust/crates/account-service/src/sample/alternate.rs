//! A second, isolated preview login for the account switcher. Its transport
//! accepts no arbitrary account, login payload or first-account credential.
use super::*;
use crate::{Bearer, Client, Session, recovery::Operation, reports::ReportKind};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use xingmang_route_policy::Line;

pub(crate) const ID: u64 = 72;
const NAME: &str = "山谷工作室";
const EMAIL: &str = "preview2@example.test";
const PASSWORD: &str = "sample-only";

struct Alternate(Realm);

impl Client {
    /// A synthetic login on this package's preferred line. Never falls
    /// back to a real connection or reuses the first sample's exchange.
    pub fn sample_alternate(realm: Realm) -> Self {
        Self {
            route: Route {
                realm,
                line: Line::preferred(realm),
            },
            wire: Arc::new(Alternate(realm)),
        }
    }
}

impl Session {
    /// Retire work issued before the switch while keeping only this preview
    /// login's own account state. Never renew an expired login or grant an
    /// online session a new lifetime.
    pub fn renew_sample_watch(&mut self) -> Result<(), Failure> {
        if self.owner.wire.online()
            || !self.owner.wire.chat_example()
            || !self.owner.wire.practice_keys()
        {
            return Err(Failure::Restricted);
        }
        let auth = self.auth.as_deref().ok_or(Failure::SessionLost)?;
        if self.active.is_none()
            || self.expired()
            || auth.account != self.profile.account
            || auth.account.realm() != self.owner.realm()
            || !matches!(auth.account.user_id(), 71 | ID)
        {
            return Err(Failure::SessionLost);
        }
        self.clear_sample_devices();
        self.active = Some(Arc::new(()));
        self.provisioning.4.invalidate();
        Ok(())
    }
}

fn marker(realm: Realm) -> &'static str {
    match realm {
        Realm::Xingmang => "local-secondary-xm",
        Realm::Legacy => "local-secondary-old",
    }
}

pub(crate) fn profile(realm: Realm) -> Value {
    match realm {
        Realm::Xingmang => json!({
            "id":ID, "username":NAME, "display_name":NAME, "email":EMAIL,
            "quota":3_625_000,"used_quota":0,"request_count":0
        }),
        Realm::Legacy => json!({
            "id":ID,"username":NAME,"email":EMAIL,"status":"active","balance":18.75
        }),
    }
}

fn envelope(realm: Realm, data: Value) -> String {
    match realm {
        Realm::Xingmang => json!({"success":true,"data":data}),
        Realm::Legacy => json!({"code":0,"data":data}),
    }
    .to_string()
}

fn login(realm: Realm, body: &[u8]) -> Result<String, Failure> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Form<'a> {
        username: Option<&'a str>,
        email: Option<&'a str>,
        password: &'a str,
    }
    let form = serde_json::from_slice::<Form<'_>>(body).map_err(|_| Failure::Credentials)?;
    let expected = match realm {
        Realm::Xingmang => (Some(EMAIL), None),
        Realm::Legacy => (None, Some(EMAIL)),
    };
    if (form.username, form.email) != expected || form.password != PASSWORD {
        return Err(Failure::Credentials);
    }
    let mut data = json!({"access_token":marker(realm),"user":profile(realm)});
    if realm == Realm::Legacy {
        data["token_type"] = json!("Bearer");
    }
    Ok(envelope(realm, data))
}

// This account has a wallet but no past requests, plan or usage logs.
fn report(realm: Realm, kind: ReportKind) -> Result<String, Failure> {
    kind.path(realm)?;
    let data = match (realm, kind) {
        (_, ReportKind::Logs(query, false)) => json!({
            "page":query.page(),"page_size":query.page_size(),"total":0,"items":[]
        }),
        (Realm::Xingmang, ReportKind::Logs(_, true)) => {
            json!({"quota":0,"total_requests":0,"total_tokens":0})
        }
        (Realm::Legacy, ReportKind::Logs(_, true) | ReportKind::Total) => {
            json!({"total_actual_cost":0,"total_requests":0,"total_tokens":0})
        }
        (Realm::Xingmang, ReportKind::Subscriptions) => {
            json!({"billing_preference":"wallet_only","subscriptions":[]})
        }
        (Realm::Xingmang, ReportKind::Segment(_))
        | (Realm::Legacy, ReportKind::Subscriptions)
        | (_, ReportKind::Plans) => json!([]),
        _ => return Err(Failure::WrongRealm),
    };
    Ok(envelope(realm, data))
}

impl Alternate {
    fn owns(&self, auth: &Bearer) -> bool {
        auth.account.realm() == self.0
            && auth.account.user_id() == ID
            && auth.token.as_str() == marker(self.0)
    }
}

impl Exchange for Alternate {
    fn practice_keys(&self) -> bool {
        true
    }
    fn chat_example(&self) -> bool {
        true
    }

    fn send(&self, route: Route, call: Call<'_>) -> Result<Response, Failure> {
        if route.realm != self.0 {
            return Err(Failure::WrongRealm);
        }
        call.validate(route)?;
        let realm = route.realm;
        let body = match call {
            Call::Login(body) => login(realm, &body)?,
            Call::User(auth) if self.owns(auth) => envelope(realm, profile(realm)),
            Call::Logout(auth) if self.owns(auth) => envelope(realm, Value::Null),
            Call::Status => envelope(realm, json!({"quota_per_unit":500000})),
            Call::Report(auth, kind) if self.owns(auth) => report(realm, kind)?,
            Call::Pricing(auth) if self.owns(auth) => crate::pricing::sample(auth.account)?,
            Call::Tool(auth, op) if self.owns(auth) => tool_reply_for(realm, ID, op)?,
            Call::Generation(auth, query) if self.owns(auth) => {
                crate::generation_tasks::sample(query)?
            }
            Call::Keys(auth, op) if self.owns(auth) => crate::keys::sample(auth, op)?,
            Call::Topup(auth, op) if self.owns(auth) => crate::topup::sample(auth, op)?,
            Call::Plans(auth, op) if self.owns(auth) => crate::plans::sample(auth, op)?,
            Call::Orders(auth, op) if self.owns(auth) => crate::orders::sample(auth, op)?,
            Call::Invite(auth, op) if self.owns(auth) => crate::invite::sample(auth, op)?,
            Call::Notices(auth, op) if self.owns(auth) => crate::announcements::sample(auth, op)?,
            Call::Personal(auth, op) if self.owns(auth) => crate::personal::sample(auth, op)?,
            Call::Models(site, key) if site == realm => sample_models_for(realm, ID, key)?,
            Call::Recovery(Operation::Proof(auth, _)) if self.owns(auth) => envelope(
                realm,
                json!({"method":"password","scope":"account.password.change","proof_token":"secondary-proof"}),
            ),
            Call::Recovery(Operation::Change(auth, _, "secondary-proof")) if self.owns(auth) => {
                envelope(realm, json!({"access_token":marker(realm)}))
            }
            _ => return Err(Failure::Offline),
        };
        Ok(Response {
            status: 200,
            body: Body::new(body.into_bytes()),
        })
    }
}
