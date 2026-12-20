//! A single paid POST on the login's route. Keep the actual send/read future
//! pinned across timer wakes. Dropping it on stop releases the socket instead
//! of leaving a detached blocking request running until the total timeout.
use super::Flow;
use crate::{
    Call, Failure,
    chat_stream::{ResponseHead, TOTAL_TIMEOUT},
    transport::{Body, Route},
};
use reqwest::{
    Client, Url,
    header::{ACCEPT, AUTHORIZATION, CACHE_CONTROL, CONTENT_TYPE, HeaderValue},
};
use std::{
    future::Future,
    io::ErrorKind,
    time::{Duration, Instant},
};
use tokio::time::timeout;
use zeroize::Zeroizing;

const PATH: &str = "/v1/chat/completions";
const POLL: Duration = Duration::from_millis(25);

fn destination(route: Route) -> Result<Url, Failure> {
    let url =
        Url::parse(&format!("https://{}{PATH}", route.host())).map_err(|_| Failure::Network)?;
    if url.scheme() != "https"
        || url.host_str() != Some(route.host())
        || url.port().is_some()
        || url.path() != PATH
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(Failure::Network);
    }
    Ok(url)
}

async fn wait<F: Future>(flow: &mut Flow<'_>, future: F) -> Option<F::Output> {
    let mut future = std::pin::pin!(future);
    while flow.poll() {
        let until = flow
            .stream
            .next_deadline()?
            .saturating_duration_since(Instant::now());
        if let Ok(value) = timeout(until.min(POLL), future.as_mut()).await {
            return flow.poll().then_some(value);
        }
    }
    None
}

pub(crate) fn execute(
    route: Route,
    key: &str,
    mut body: Body,
    flow: &mut Flow<'_>,
) -> Result<(), Failure> {
    let chat = flow.attempt.chat;
    if route.realm != chat.account().realm() || route.line != chat.permit.line() {
        return Err(Failure::WrongRealm);
    }
    Call::Models(route.realm, key).validate(route)?;
    if tokio::runtime::Handle::try_current().is_ok() {
        return Err(Failure::Busy);
    }
    let url = destination(route)?;
    let secret = Zeroizing::new(format!("Bearer {key}"));
    let mut auth = HeaderValue::from_bytes(secret.as_bytes()).map_err(|_| Failure::Restricted)?;
    auth.set_sensitive(true);
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|_| Failure::Network)?;
    let result = runtime.block_on(async {
        let client = Client::builder()
            .https_only(true)
            .no_proxy()
            .referer(false)
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .timeout(TOTAL_TIMEOUT)
            .build()
            .map_err(|_| Failure::Network)?;
        let request = client
            .post(url.clone())
            .header(ACCEPT, "text/event-stream")
            .header(CONTENT_TYPE, "application/json")
            .header(CACHE_CONTROL, "no-store")
            .header(AUTHORIZATION, auth)
            .body(std::mem::take(&mut *body));

        let Some(result) = wait(flow, request.send()).await else {
            return Ok(());
        };
        let mut response = result.map_err(|_| Failure::Network)?;
        if response.url() != &url || response.status().is_redirection() {
            return Err(Failure::Network);
        }
        let header = |name: &'static str| {
            response
                .headers()
                .get(name)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
        };
        let mut head = ResponseHead::new(response.status().as_u16(), header("content-type"));
        head.content_length = response.content_length();
        head.edge_challenge = !header("cf-mitigated").trim().is_empty()
            || (!head.content_type.to_ascii_lowercase().contains("json")
                && header("server").to_ascii_lowercase().contains("cloudflare"));
        flow.headers(head);
        while let Some(result) = wait(flow, response.chunk()).await {
            match result {
                Ok(Some(bytes)) => flow.push(&bytes),
                Ok(None) => break,
                Err(error) => {
                    flow.interrupt(io_kind(&error));
                    break;
                }
            }
        }
        Ok(())
    });
    runtime.shutdown_background();
    result
}

fn io_kind(error: &(dyn std::error::Error + 'static)) -> ErrorKind {
    let mut source = Some(error);
    while let Some(current) = source {
        if let Some(error) = current.downcast_ref::<std::io::Error>() {
            return error.kind();
        }
        source = current.source();
    }
    ErrorKind::Other
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Realm;
    use xingmang_route_policy::Line;

    #[test]
    fn a_silent_reader_still_delivers_the_batch_and_releases_the_future_on_stop() {
        use crate::chat::{Attempt, Flow};
        use crate::chat_stream::{ChatStream, Event, Outcome};
        use std::sync::atomic::{AtomicBool, Ordering};

        let session = crate::chat::tests::sample(Realm::Xingmang);
        let chat = session.chat().unwrap();
        let stop = AtomicBool::new(false);
        let mut events = Vec::new();
        let mut emit = |event: Event| {
            if matches!(event, Event::Delta { .. }) {
                stop.store(true, Ordering::Release);
            }
            events.push(event);
        };
        let mut flow = Flow {
            attempt: Attempt::new(&chat, &stop),
            key_id: Some(55),
            stream: ChatStream::new(Realm::Xingmang, Instant::now()),
            emit: &mut emit,
        };
        flow.headers(ResponseHead::new(200, "text/event-stream"));
        flow.push(b"data: {\"choices\":[{\"delta\":{\"content\":\"text\"}}]}\n\n");
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        runtime.block_on(async {
            let pending = std::future::pending::<()>();
            assert!(
                timeout(Duration::from_secs(3), wait(&mut flow, pending))
                    .await
                    .unwrap()
                    .is_none()
            );
        });
        assert_eq!(flow.outcome(), Outcome::Canceled);
        assert!(matches!(
            &events[..],
            [
                Event::Delta { .. },
                Event::End {
                    outcome: Outcome::Canceled,
                    ..
                }
            ]
        ));
    }

    #[test]
    fn only_the_authenticated_site_and_selected_line_supply_the_chat_destination() {
        for (realm, line, host) in [
            (Realm::Xingmang, Line::Primary, "xm.solov.cc"),
            (Realm::Xingmang, Line::Direct, "xm-direct.solov.cc"),
            (Realm::Legacy, Line::Primary, "api.solov.cc"),
            (Realm::Legacy, Line::Direct, "api-direct.solov.cc"),
        ] {
            let url = destination(Route { realm, line }).unwrap();
            assert_eq!(url.as_str(), format!("https://{host}/v1/chat/completions"));
        }
    }
}
