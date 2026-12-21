use super::*;
use serde_json::{Value, json};
use xingmang_cli_config::{
    Destination,
    post_install::{Choice, Credential, Model},
};

const MODEL: &str = "claude-opus-5-5";
const ORIGINAL: &str = "sk-sample-xm-local-100";
const UPDATED: &str = "sk-sample-xm-local-100-172";

// A second independent, synthetic directory on the same site. Its account
// number, login and tool material are all distinct from the first fixture.
struct Second;
impl Exchange for Second {
    fn send(&self, route: Route, call: Call<'_>) -> Result<Response, AccountFailure> {
        let profile = || json!({"id":72,"username":"Second","quota":1500000,"used_quota":0,"request_count":0});
        let data = match call {
            Call::Login(_) => json!({"access_token":"example-other-login","user":profile()}),
            Call::User(auth) if auth.account.user_id() == 72 => profile(),
            Call::Tool(auth, op) if auth.account.user_id() == 72 => {
                let reply = crate::sample::tool_reply(route.realm, op)?;
                let mut value: Value = serde_json::from_str(&reply).unwrap();
                let mut data = value["data"].take();
                if let Some(rows) = data.get_mut("items").and_then(Value::as_array_mut) {
                    for r in rows {
                        r["user_id"] = json!(72);
                        if r["id"] == 100 {
                            r["key"] = json!("****0172");
                        }
                    }
                } else if data.get("user_id").is_some() {
                    data["user_id"] = json!(72);
                    data["key"] = json!("sample-xm-local-100-172");
                }
                data
            }
            Call::Models(_, key) if key == UPDATED => json!([MODEL]),
            Call::Logout(_) => Value::Null,
            _ => return Err(AccountFailure::Offline),
        };
        let bytes = json!({"success":true,"data":data}).to_string().into_bytes();
        Ok(Response {
            status: 200,
            body: crate::transport::Body::new(bytes),
        })
    }
}

fn second() -> Session {
    let mut client = Client::sample(Realm::Xingmang);
    client.wire = Arc::new(Second);
    let Login::Verified(session) = client.login("second", "practice-only", true).unwrap() else {
        panic!("second synthetic account")
    };
    session
}

fn client_unchanged(base: &Path, key: &str) -> bool {
    xingmang_cli_config::prepare(
        base,
        Tool::ClaudeDesktop,
        Realm::Xingmang,
        Line::Primary,
        key,
        Some(MODEL),
    )
    .unwrap()
    .unchanged()
}

fn prior(base: &Path, links: &ClientLinks, manual: bool) -> Selection {
    let session = login(Realm::Xingmang);
    let initial = Preview::new(&session, 1, &[Tool::Claude]);
    seed(&session, base, Tool::Claude, initial.initial);
    let client: Destination = Tool::ClaudeDesktop.into();
    xingmang_cli_config::prepare(
        base,
        client,
        Realm::Xingmang,
        Line::Primary,
        ORIGINAL,
        Some(MODEL),
    )
    .unwrap()
    .apply()
    .unwrap();
    let permit = session.installation().unwrap();
    let stop = AtomicBool::new(false);
    let host = permit
        .switch_host(base, initial.initial, &initial, &stop)
        .unwrap()
        .with_clients(links)
        .unwrap();
    let choice = Choice {
        scope: initial.initial,
        credential: Credential::Configured(Tool::Claude),
        model: Some(Model::CurrentClaude),
    };
    host.client_saved(client, Some(choice), MODEL).unwrap();
    assert_eq!(links.status(client).unwrap(), Some(ClientStatus::Linked));
    if manual {
        host.client_saved(client, None, MODEL).unwrap();
        assert_eq!(links.status(client).unwrap(), None);
    }
    let selection = Selection::inspect(&host).unwrap();
    assert!(session.sign_out());
    selection
}

#[test]
fn an_open_client_waits_and_only_its_verified_loan_follows_when_closed() {
    for manual in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        let links = ClientLinks::new(base).unwrap();
        let selection = prior(base, &links, manual);
        let session = second();
        let state = Preview::new(&session, 2, &[Tool::Claude]);
        state.client_open.store(true, Ordering::Release);
        let permit = session.installation().unwrap();
        let stop = AtomicBool::new(false);
        let host = permit
            .switch_host(base, state.initial, &state, &stop)
            .unwrap()
            .with_clients(&links)
            .unwrap();
        let report = selection.finish(state.initial, &host);
        assert_eq!(report.items.len(), 1);
        assert!(report.items[0].configured(), "{report:?}");
        assert!(client_unchanged(base, ORIGINAL));
        let client = Tool::ClaudeDesktop.into();
        if manual {
            assert_eq!(links.status(client).unwrap(), None);
            assert!(host.resume_client(client).is_err());
            continue;
        }
        assert_eq!(links.status(client).unwrap(), Some(ClientStatus::Deferred));
        assert_eq!(host.resume_client(client), Ok(ClientStatus::Deferred));
        state.client_open.store(false, Ordering::Release);
        assert_eq!(host.resume_client(client), Ok(ClientStatus::Linked));
        assert!(client_unchanged(base, UPDATED));
        assert_eq!(host.resume_client(client), Ok(ClientStatus::Linked));
    }
}

#[test]
fn a_deferred_follow_cannot_run_after_logout_or_against_another_root() {
    let dir = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let base = dir.path();
    let links = ClientLinks::new(base).unwrap();
    let selection = prior(base, &links, false);
    let session = second();
    let state = Preview::new(&session, 2, &[Tool::Claude]);
    state.client_open.store(true, Ordering::Release);
    let permit = session.installation().unwrap();
    let stop = AtomicBool::new(false);
    assert!(
        permit
            .switch_host(other.path(), state.initial, &state, &stop)
            .unwrap()
            .with_clients(&links)
            .is_err()
    );
    let host = permit
        .switch_host(base, state.initial, &state, &stop)
        .unwrap()
        .with_clients(&links)
        .unwrap();
    let report = selection.finish(state.initial, &host);
    assert!(report.items[0].configured());
    assert!(session.sign_out());
    state.client_open.store(false, Ordering::Release);
    assert_eq!(
        host.resume_client(Tool::ClaudeDesktop.into()),
        Err(Failure::AccountChanged)
    );
    assert!(client_unchanged(base, ORIGINAL));
}
