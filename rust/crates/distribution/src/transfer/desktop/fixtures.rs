//! A scripted HTTP peer and in-process ticket broker. No sockets, real accounts,
//! process launches, trusted roots or issuer credentials are used here.
use super::stream::{Body, Http, Range};
use super::*;
use crate::desktop_sources::{Plan, Release};
use crate::{BucketAccess, Tool, buckets::ORIGIN, tickets};
use reqwest::header::HeaderMap;
use serde_json::json;
use std::cell::RefCell;
use std::collections::VecDeque;
use std::sync::{Mutex, atomic::Ordering};

const MIB: usize = 1024 * 1024;
const SIZE: usize = 10 * MIB;
const DATE: &str = "Tue, 02 Jan 2024 00:00:00 GMT";
const MSIX: &str = "application/vnd.ms-appx";
const KEY: &str = "chatgpt/windows-x64/1.2.3.4/ChatGPT-x64.msix";

struct Response {
    status: u16,
    headers: HeaderMap,
    chunks: VecDeque<Result<Vec<u8>>>,
}
impl Response {
    fn status(code: u16) -> Self {
        Self {
            status: code,
            headers: HeaderMap::new(),
            chunks: VecDeque::new(),
        }
    }
    fn header(mut self, key: &'static str, value: &str) -> Self {
        self.headers.append(key, value.parse().unwrap());
        self
    }
    fn bytes(mut self, bytes: Vec<u8>) -> Self {
        self.chunks.push_back(Ok(bytes));
        self
    }
    fn index(data: serde_json::Value) -> Self {
        Self::status(200)
            .header("date", DATE)
            .bytes(serde_json::to_vec(&data).unwrap())
    }
    fn full() -> Self {
        Self::status(200)
            .header("content-length", &SIZE.to_string())
            .header("content-type", MSIX)
            .header("etag", "\"strong\"")
    }
    fn tail(offset: usize) -> Self {
        Self::status(206)
            .header(
                "content-range",
                &format!("bytes {offset}-{}/{SIZE}", SIZE - 1),
            )
            .header("content-length", &(SIZE - offset).to_string())
            .header("etag", "\"strong\"")
    }
}
impl Body for Response {
    fn status(&self) -> u16 {
        self.status
    }
    fn headers(&self) -> &HeaderMap {
        &self.headers
    }
    async fn next(&mut self) -> Result<Option<impl AsRef<[u8]>>> {
        self.chunks.pop_front().transpose()
    }
}
type RecordedRequest = (String, bool, Option<(u64, Option<String>)>);

#[derive(Default)]
struct Peer {
    responses: RefCell<VecDeque<Response>>,
    // Only record the unsigned URL, never a ticket query.
    requests: RefCell<Vec<RecordedRequest>>,
}
impl Peer {
    fn new(input: impl IntoIterator<Item = Response>) -> Self {
        Self {
            responses: RefCell::new(input.into_iter().collect()),
            ..Self::default()
        }
    }
}
impl Http for Peer {
    type Reply = Response;
    async fn send(
        &self,
        url: &str,
        _: Duration,
        _: &'static str,
        range: Range<'_>,
    ) -> Result<Response> {
        let plain = url.split('?').next().unwrap();
        self.requests.borrow_mut().push((
            plain.to_owned(),
            plain.len() != url.len(),
            range.map(|(n, v)| (n, v.map(str::to_owned))),
        ));
        Ok(self
            .responses
            .borrow_mut()
            .pop_front()
            .expect("unexpected GET"))
    }
    async fn wait(&self, _: Duration) {}
}

enum Grant {
    Signed,
    Expired,
    WrongKey,
    Public,
    Refuse,
    Error,
}
struct Broker {
    grants: Mutex<VecDeque<Grant>>,
    calls: Mutex<Vec<bool>>,
}
impl Broker {
    fn new(input: impl IntoIterator<Item = Grant>) -> Self {
        Self {
            grants: Mutex::new(input.into_iter().collect()),
            calls: Mutex::new(vec![]),
        }
    }
    fn client(&self) -> DesktopBucket<'_> {
        static ACTIVE: AtomicBool = AtomicBool::new(false);
        DesktopBucket {
            target: Target::new(Tool::CodexDesktop, "windows", "x64").unwrap(),
            broker: self,
            cancel: &ACTIVE,
            authorized: &|| {
                assert!(tokio::runtime::Handle::try_current().is_err());
                true
            },
        }
    }
}
impl BucketAccess for Broker {
    fn issue(&self, key: &str, renew: bool, _: &AtomicBool) -> Result<tickets::Reply> {
        assert!(tokio::runtime::Handle::try_current().is_err());
        self.calls.lock().unwrap().push(renew);
        let grant = self
            .grants
            .lock()
            .unwrap()
            .pop_front()
            .expect("unexpected ticket");
        let mut now = jiff::Timestamp::now().as_millisecond();
        let key = match grant {
            Grant::Refuse => return Ok(tickets::Reply::Rejected(tickets::Denial::BalanceEmpty)),
            Grant::Public => return Ok(tickets::Reply::Unavailable("broker-only detail")),
            Grant::Error => return Err("broker-only detail"),
            Grant::Expired => {
                now = 0;
                key
            }
            Grant::WrongKey => "chatgpt/windows-arm64/1.2.3.4/ChatGPT-arm64.msix",
            Grant::Signed => key,
        };
        let body = serde_json::to_vec(&json!({
            "expiresAt":"2024-01-01T01:00:00Z",
            "urls": {(key):format!("{ORIGIN}/{key}?q-sign-algorithm=mock&q-signature=not-a-ticket")}
        }))
        .unwrap();
        Ok(tickets::parse(200, key, &body, 1_704_067_200_000, now))
    }
}

fn codex(stale: bool) -> Response {
    static HASH: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    let digest = HASH.get_or_init(|| hex(&Sha256::digest(vec![7; SIZE])));
    let checked = if stale {
        "2023-12-31T23:59:59Z"
    } else {
        "2024-01-01T00:00:00Z"
    };
    Response::index(json!({
        "schemaVersion":1,"product":"chatgpt",
        "windows":{"packageIdentity":"OpenAI.Codex","buildVersion":"1.2.3.4"},
        "platforms":{"windows-x64":{
            "platform":"windows","architecture":"x64","format":"msix","packageVersion":"1.2.3.4",
            "checkedAt":checked,
            "artifact":{"key":KEY,"url":format!("{ORIGIN}/{KEY}"),"bytes":SIZE,
                "sha256":digest,"contentType":MSIX,"verification":"windows-authenticode"}
        }}
    }))
}
fn get(
    client: &DesktopBucket<'_>,
    plan: &Plan,
    root: &Path,
    http: &Peer,
    installed: Option<&str>,
) -> Checked<DesktopArchive> {
    client.download_with(plan, installed, root, &mut |_, _| {}, http, || {
        panic!("unexpected manufacturer GET")
    })
}
fn error(result: Checked<DesktopArchive>) -> DesktopBucketError {
    match result {
        Err(e) => e,
        Ok(_) => panic!("invalid package accepted"),
    }
}

#[test]
fn retry_limits_do_not_restart_from_zero_or_fall_back_after_a_signed_denial() {
    let root = tempfile::tempdir().unwrap();
    let broker = Broker::new([Grant::Signed, Grant::Signed, Grant::Signed]);
    let client = broker.client();
    let peer = Peer::new([
        codex(false),
        Response::status(403),
        Response::status(403),
        Response::status(403),
    ]);
    let issue = error(get(
        &client,
        &client.target.plan(true, false),
        root.path(),
        &peer,
        None,
    ));
    assert_eq!(issue.failure, Failure::Unavailable);
    assert_eq!(*broker.calls.lock().unwrap(), [false, true, true]);
    assert!(
        peer.requests
            .borrow()
            .iter()
            .skip(1)
            .all(|(_, signed, _)| *signed)
    );
    let broker = Broker::new([Grant::Signed]);
    let client = broker.client();
    let peer = Peer::new([codex(false), Response::full()]);
    assert!(
        get(
            &client,
            &client.target.plan(true, false),
            root.path(),
            &peer,
            None
        )
        .is_err()
    );
    assert_eq!(peer.requests.borrow().len(), 2);
    assert_eq!(root.path().read_dir().unwrap().count(), 0);
}

#[test]
fn weak_etag_requires_a_valid_last_modified_or_an_independent_hash() {
    let root = tempfile::tempdir().unwrap();
    let target = Target::new(Tool::ClaudeDesktop, "windows", "x64").unwrap();
    let base = || {
        Response::status(200)
            .header("content-length", &SIZE.to_string())
            .header("etag", "W/\"weak\"")
            .header("content-type", MSIX)
            .bytes(vec![7; 2])
    };
    for usable in [false, true] {
        let peer = if usable {
            Peer::new([
                base().header("last-modified", DATE),
                Response::status(206)
                    .header("last-modified", DATE)
                    .header("content-range", &format!("bytes 2-{}/{SIZE}", SIZE - 1))
                    .bytes(vec![7; SIZE - 2]),
            ])
        } else {
            Peer::new([base()])
        };
        let result = Package {
            target,
            endpoint: Endpoint::Official(target.official(None, None).unwrap()),
            version: None,
            sha256: None,
            sha512: None,
        }
        .stage(&peer, root.path(), &AtomicBool::new(false), &mut |_, _| {});
        if usable {
            result.unwrap().close().unwrap();
            assert_eq!(
                peer.requests.borrow()[1].2,
                Some((2, Some(DATE.to_owned())))
            );
        } else {
            assert!(result.is_err());
            assert_eq!(peer.requests.borrow().len(), 1);
        }
        assert_eq!(root.path().read_dir().unwrap().count(), 0);
    }
}

#[test]
fn platform_format_is_fixed_by_the_target_and_route_not_the_download_url() {
    for arch in ["arm64", "x64"] {
        for tool in [
            Tool::CodexDesktop,
            Tool::ClaudeDesktop,
            Tool::AntigravityDesktop,
        ] {
            let mac = Target::new(tool, "macos", arch).unwrap();
            let windows = Target::new(tool, "windows", arch).unwrap();
            for source in [Source::Bucket, Source::Official, Source::StaleBucket] {
                let mac_file = if tool == Tool::ClaudeDesktop && source != Source::Official {
                    "package.pkg"
                } else {
                    "package.zip"
                };
                assert_eq!(
                    destination(mac, source),
                    ("xm-mac-", mac_file, 6 * 1024 * 1024 * 1024)
                );
                let windows_file = if tool == Tool::AntigravityDesktop {
                    "setup.exe"
                } else {
                    "package.msix"
                };
                assert_eq!(
                    destination(windows, source),
                    ("xm-desktop-", windows_file, 0)
                );
            }
        }
    }
}

#[test]
fn inspection_only_reads_the_bounded_index_using_its_server_date() {
    let broker = Broker::new([]);
    let client = broker.client();
    let peer = Peer::new([codex(false), codex(true)]);
    let current = client.inspect_with(&peer).unwrap();
    assert_eq!(current.artifact.version, "1.2.3.4");
    assert!(!current.stale);
    assert!(client.inspect_with(&peer).unwrap().stale);
    assert!(
        peer.requests
            .borrow()
            .iter()
            .all(
                |(url, signed, range)| *url == client.target.bucket_index().url
                    && !*signed
                    && range.is_none()
            )
    );
    for reply in [
        Response::status(302).header("location", "https://example.invalid"),
        Response::status(206),
        codex(false).header("content-encoding", "gzip"),
        codex(false).header("content-length", "12"),
        codex(false).header("content-length", "262145"),
        codex(false).bytes(vec![b' '; 262145]),
        codex(false).header("location", "https://example.invalid"),
    ] {
        assert!(client.inspect_with(&Peer::new([reply])).is_err());
    }
}

#[test]
fn preconditions_stop_before_index_and_ticket_even_when_stale_is_requested() {
    let root = tempfile::tempdir().unwrap();
    let broker = Broker::new([]);
    let mut client = broker.client();
    let peer = Peer::default();
    let target = client.target;
    for plan in [
        target.plan(false, true),
        target.plan(false, false),
        Target::new(Tool::CodexDesktop, "windows", "arm64")
            .unwrap()
            .plan(true, false),
    ] {
        assert_eq!(
            error(get(&client, &plan, root.path(), &peer, None)).failure,
            Failure::Unavailable
        );
    }
    let mut plan = target.plan(true, false);
    plan.failed(Failure::StaleIndex);
    plan.failed(Failure::Unavailable);
    assert_eq!(plan.current(), Some(Source::StaleBucket));
    client.authorized = &|| false;
    assert!(client.inspect_with(&peer).is_err());
    assert_eq!(
        error(get(&client, &plan, root.path(), &peer, None)).failure,
        Failure::Unavailable
    );
    let stop = AtomicBool::new(true);
    client.cancel = &stop;
    assert_eq!(
        error(get(&client, &plan, root.path(), &peer, None)).failure,
        Failure::Cancelled
    );
    assert!(peer.requests.borrow().is_empty());
    assert_eq!(root.path().read_dir().unwrap().count(), 0);
}

#[test]
fn stale_is_deferred_only_when_otherwise_newer_then_the_index_is_read_again() {
    let root = tempfile::tempdir().unwrap();
    let broker = Broker::new([Grant::Public]);
    let client = broker.client();
    let mut plan = client.target.plan(true, false);
    let peer = Peer::new([
        codex(true),
        codex(true),
        codex(false),
        Response::full().bytes(vec![7; SIZE]),
    ]);
    let attempt = |plan: &Plan, old| get(&client, plan, root.path(), &peer, old);
    assert_eq!(
        error(attempt(&plan, Some("1.2.3.4"))).failure,
        Failure::NotNewer
    );
    let issue = error(attempt(&plan, Some("1.2.3.3")));
    assert_eq!(issue.failure, Failure::StaleIndex);
    assert!(broker.calls.lock().unwrap().is_empty());
    assert_eq!(plan.failed(issue.failure), Some(Source::Official));
    assert_eq!(plan.failed(Failure::Unavailable), Some(Source::StaleBucket));
    let archive = attempt(&plan, Some("1.2.3.3")).unwrap();
    assert_eq!(archive.source(), Source::StaleBucket);
    assert_eq!(archive.target(), client.target);
    assert_eq!(archive.path().file_name().unwrap(), "package.msix");
    assert_eq!(archive.version.as_deref(), Some("1.2.3.4"));
    assert!(!peer.requests.borrow()[3].1);
    archive.close().unwrap();
    assert_eq!(root.path().read_dir().unwrap().count(), 0);
}

#[test]
fn signed_retry_preserves_exact_object_range_and_cumulative_progress() {
    let root = tempfile::tempdir().unwrap();
    let broker = Broker::new([Grant::Signed, Grant::Signed, Grant::Signed]);
    let client = broker.client();
    let mut initial = Response::full().bytes(vec![7; MIB]);
    initial.chunks.push_back(Err(OFFLINE));
    let peer = Peer::new([
        codex(false),
        initial,
        Response::status(403),
        Response::tail(MIB).bytes(vec![7; SIZE - MIB]),
    ]);
    let mut ticks = vec![];
    let archive = client
        .download_with(
            &client.target.plan(true, false),
            None,
            root.path(),
            &mut |n, total| ticks.push((n, total)),
            &peer,
            || unreachable!(),
        )
        .unwrap();
    assert_eq!(
        ticks,
        [
            (0, SIZE as u64),
            (MIB as u64, SIZE as u64),
            (SIZE as u64, SIZE as u64)
        ]
    );
    assert_eq!(archive.bytes, SIZE as u64);
    assert_eq!(archive.source(), Source::Bucket);
    assert_eq!(archive.sha512(), None);
    assert_eq!(archive.path().metadata().unwrap().len(), SIZE as u64);
    assert_eq!(*broker.calls.lock().unwrap(), [false, false, true]);
    let requests = peer.requests.borrow();
    assert_eq!(requests.len(), 4);
    assert!(
        requests[1..]
            .iter()
            .all(|(url, signed, _)| *url == format!("{ORIGIN}/{KEY}") && *signed)
    );
    assert!(requests[1].2.is_none());
    for (_, _, range) in &requests[2..] {
        assert_eq!(range, &Some((MIB as u64, Some("\"strong\"".to_owned()))));
    }
    archive.close().unwrap();
}

#[test]
fn refusal_expiry_wrong_object_or_broker_failure_never_fall_back_to_public_or_echo_a_ticket() {
    let root = tempfile::tempdir().unwrap();
    for grant in [Grant::Refuse, Grant::Expired, Grant::WrongKey, Grant::Error] {
        let broker = Broker::new([grant]);
        let client = broker.client();
        let peer = Peer::new([codex(false)]);
        let failure = error(get(
            &client,
            &client.target.plan(true, false),
            root.path(),
            &peer,
            None,
        ));
        assert_eq!(failure.failure, Failure::Unavailable);
        let display = format!("{failure:?}");
        for secret in [
            "q-signature",
            "not-a-ticket",
            "broker-only detail",
            ORIGIN,
            KEY,
        ] {
            assert!(!display.contains(secret));
        }
        assert_eq!(peer.requests.borrow().len(), 1);
    }
    let broker = Broker::new([Grant::Signed, Grant::Public]);
    let client = broker.client();
    let peer = Peer::new([codex(false), Response::status(403)]);
    assert!(
        get(
            &client,
            &client.target.plan(true, false),
            root.path(),
            &peer,
            None
        )
        .is_err()
    );
    assert_eq!(*broker.calls.lock().unwrap(), [false, true]);
    assert_eq!(root.path().read_dir().unwrap().count(), 0);
}

#[test]
fn failed_or_changed_download_cleans_up_and_never_joins_an_unrelated_range() {
    let root = tempfile::tempdir().unwrap();
    for tail in [
        Response::status(200),
        Response::status(302).header("location", "https://example.invalid"),
        Response::tail(2),
        Response::tail(3).header("content-length", "12"),
        Response::tail(3).header("content-type", "text/html"),
        Response::tail(3).header("content-encoding", "gzip"),
        Response::tail(3).header("content-range", "bytes 3-9/10"),
        Response::status(206)
            .header("content-range", "bytes 3-9/10")
            .header("etag", "\"strong\""),
        Response::status(206)
            .header("content-range", &format!("bytes 3-{}/{SIZE}", SIZE - 1))
            .header("etag", "\"changed\""),
    ] {
        let broker = Broker::new([Grant::Signed, Grant::Signed]);
        let client = broker.client();
        let peer = Peer::new([codex(false), Response::full().bytes(vec![7; 3]), tail]);
        assert!(
            get(
                &client,
                &client.target.plan(true, false),
                root.path(),
                &peer,
                None
            )
            .is_err()
        );
        assert_eq!(peer.requests.borrow().len(), 3);
        assert_eq!(root.path().read_dir().unwrap().count(), 0);
    }
}

#[test]
fn rejects_wrong_mime_missing_length_redirect_corrupt_bytes_and_cancelled_progress() {
    let root = tempfile::tempdir().unwrap();
    for reply in [
        Response::status(302).header("location", "https://example.invalid"),
        Response::status(200).header("content-type", MSIX),
        Response::status(200)
            .header("content-length", &SIZE.to_string())
            .header("content-type", "text/html"),
        Response::full().bytes(vec![1; SIZE + 1]),
        Response::full().bytes(vec![1; SIZE]),
    ] {
        let broker = Broker::new([Grant::Signed]);
        let client = broker.client();
        let peer = Peer::new([codex(false), reply]);
        assert!(
            get(
                &client,
                &client.target.plan(true, false),
                root.path(),
                &peer,
                None
            )
            .is_err()
        );
        assert_eq!(root.path().read_dir().unwrap().count(), 0);
    }
    let broker = Broker::new([Grant::Signed]);
    let cancel = AtomicBool::new(false);
    let client = DesktopBucket {
        cancel: &cancel,
        ..broker.client()
    };
    let peer = Peer::new([codex(false), Response::full().bytes(vec![7; 3])]);
    let result = client.download_with(
        &client.target.plan(true, false),
        None,
        root.path(),
        &mut |n, _| {
            if n != 0 {
                cancel.store(true, Ordering::Relaxed)
            }
        },
        &peer,
        || unreachable!(),
    );
    assert_eq!(error(result).failure, Failure::Cancelled);
    assert_eq!(root.path().read_dir().unwrap().count(), 0);
}

#[test]
fn changing_accounts_after_the_broker_returns_prevents_the_first_object_get() {
    struct Switching(AtomicBool);
    impl BucketAccess for Switching {
        fn issue(&self, _: &str, _: bool, _: &AtomicBool) -> Result<tickets::Reply> {
            self.0.store(false, Ordering::Relaxed);
            Ok(tickets::Reply::Unavailable("offline"))
        }
    }
    let root = tempfile::tempdir().unwrap();
    let broker = Switching(AtomicBool::new(true));
    let active = || broker.0.load(Ordering::Relaxed);
    let client = DesktopBucket {
        broker: &broker,
        authorized: &active,
        target: Target::new(Tool::CodexDesktop, "windows", "x64").unwrap(),
        cancel: &AtomicBool::new(false),
    };
    let peer = Peer::new([codex(false)]);
    assert!(
        get(
            &client,
            &client.target.plan(true, false),
            root.path(),
            &peer,
            None
        )
        .is_err()
    );
    assert_eq!(peer.requests.borrow().len(), 1);
    assert_eq!(root.path().read_dir().unwrap().count(), 0);
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[test]
fn google_exe_requires_an_independent_matching_manufacturer_digest_before_and_after_transfer() {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    let root = tempfile::tempdir().unwrap();
    let bytes = 16 * MIB;
    let content = vec![9; bytes];
    let digest = hex(&Sha256::digest(&content));
    let large = Sha512::digest(&content);
    let key = format!(
        "xingmang/offline/antigravity-desktop/windows-x64/sha256-{digest}/Antigravity-x64.exe"
    );
    let index = || {
        Response::index(json!({
            "schemaVersion":1,"product":"antigravity-desktop","files":[{
                "platformId":"windows-x64","platform":"windows","architecture":"x64","kind":"installer",
                "format":"exe","fileName":"Antigravity-x64.exe","verification":"windows-authenticode-google",
                "version":"2.34.0","key":key,"url":format!("{ORIGIN}/{key}"),"size":bytes,
                "type":"application/octet-stream","sha256":digest
            }]
        }))
    };
    let broker = Broker::new([Grant::Signed, Grant::Signed]);
    let target = Target::new(Tool::AntigravityDesktop, "windows", "x64").unwrap();
    let client = DesktopBucket {
        target,
        ..broker.client()
    };
    let plan = target.plan(true, false);
    let release = || -> Result<Release> {
        let url = "https://storage.googleapis.com/antigravity-public/antigravity-hub/2.34.0-123456/windows-x64/Antigravity-x64.exe";
        let hash = STANDARD.encode(large);
        let body = format!(
            "version: '2.34.0'\nfiles:\n  - url: {url}\n    sha512: {hash}\n    size: {bytes}\npath: Antigravity-x64.exe\nsha512: {hash}\n"
        );
        target.parse_official(body.as_bytes(), None)
    };
    for n in 0..4 {
        let peer = Peer::new([index()]);
        let attempt = client.download_with(&plan, None, root.path(), &mut |_, _| {}, &peer, || {
            let mut manifest = release()?;
            match n {
                0 => return Err(OFFLINE),
                1 => manifest.version = "2.34.1".to_owned(),
                2 => manifest.bytes = Some(123),
                _ => manifest.sha512 = None,
            }
            Ok(manifest)
        });
        assert!(attempt.is_err());
    }
    assert!(broker.calls.lock().unwrap().is_empty());
    for mismatch in [true, false] {
        let peer = Peer::new([
            index(),
            Response::status(200)
                .header("content-type", "application/octet-stream")
                .header("content-length", &bytes.to_string())
                .bytes(content.clone()),
        ]);
        let result = client.download_with(&plan, None, root.path(), &mut |_, _| {}, &peer, || {
            let mut manifest = release()?;
            if mismatch {
                manifest.sha512 = Some("00".repeat(64));
            }
            Ok(manifest)
        });
        if mismatch {
            assert_eq!(error(result).failure, Failure::InvalidSignature);
        } else {
            let archive = result.unwrap();
            assert_eq!(archive.sha512(), Some(hex(&large).as_str()));
            assert_eq!(archive.path().file_name().unwrap(), "setup.exe");
            archive.close().unwrap();
        }
        assert_eq!(root.path().read_dir().unwrap().count(), 0);
    }
}

#[test]
fn official_retry_is_pinned_to_the_landing_file_and_never_follows_a_second_redirect() {
    let root = tempfile::tempdir().unwrap();
    let target = Target::new(Tool::ClaudeDesktop, "windows", "x64").unwrap();
    let endpoint = || Endpoint::Official(target.official(None, None).unwrap());
    let landing = "https://downloads.claude.ai/releases/claude.msix";
    let redirect = || Response::status(302).header("location", landing);
    for change in [true, false] {
        let peer = Peer::new([
            redirect(),
            Response::full().bytes(vec![7; MIB]),
            if change {
                Response::status(302)
                    .header("location", "https://downloads.claude.ai/releases/new.msix")
            } else {
                Response::tail(MIB).bytes(vec![7; SIZE - MIB])
            },
        ]);
        let result = Package {
            target,
            endpoint: endpoint(),
            version: None,
            sha256: None,
            sha512: None,
        }
        .stage(&peer, root.path(), &AtomicBool::new(false), &mut |_, _| {});
        if change {
            assert!(result.is_err())
        } else {
            let archive = result.unwrap();
            assert_eq!(archive.source(), Source::Official);
            archive.close().unwrap();
        }
        let requests = peer.requests.borrow();
        assert_eq!(requests.len(), 3);
        assert_eq!(requests[1].0, landing);
        assert_eq!(requests[2].0, landing);
        assert_eq!(
            requests[2].2,
            Some((MIB as u64, Some("\"strong\"".to_owned())))
        );
        assert_eq!(root.path().read_dir().unwrap().count(), 0);
    }
}
