use super::*;
use xingmang_account_core::{Realm, video::Price};
use xingmang_storage::story::{Settings, ShotImage};

mod execution;
mod recovery;
mod storage;

const MODEL: &str = "grok-imagine-video-1.5";
const GROUP: &str = "视频分组";
const PROJECT: &str = "00000000-0000-4000-8000-000000000001";

fn owner() -> AccountId {
    AccountId::new(Realm::Xingmang, 1).unwrap()
}

fn fixture(size: usize) -> (Queue, Project) {
    let mut project = Project::new(Settings {
        video_group: GROUP.into(),
        video_model: MODEL.into(),
        seconds_per_shot: 5,
        ..Default::default()
    });
    for i in 1..=size {
        let mut shot = Shot::new(format!("s{i}"));
        shot.prompt = format!("风景 {i}");
        project.shots.push(shot);
    }
    (Queue::new(owner(), PROJECT), project)
}

fn reopen(project: &Project) -> Project {
    serde_json::from_value(serde_json::to_value(project).unwrap()).unwrap()
}

fn asset(letter: char) -> Asset {
    Asset {
        id: letter.to_string().repeat(43),
        task_id: "task".to_owned(),
        width: Some(720),
        height: Some(1280),
        duration_seconds: Some(5.0),
        relay_request_id: None,
    }
}

fn confirm(queue: &mut Queue, project: &mut Project) {
    let plan = queue.plan(project, Selection::Remaining, &[]).unwrap();
    queue.confirm(project, plan).unwrap();
}

fn save(queue: &mut Queue, project: &mut Project, id: &str) -> Ticket {
    let Some(Work::Save(ticket)) = queue.next(project, || id.into()) else {
        panic!("expected a project save")
    };
    ticket
}

fn send(queue: &mut Queue, project: &mut Project, id: &str) -> (Ticket, Box<Request>) {
    let pending = save(queue, project, id);
    let Some(Work::Send(ticket, request)) = queue.saved(project, &pending, true) else {
        panic!("expected a paid job after a durable save")
    };
    assert_eq!(ticket.request_id(), request.request_id);
    assert!(queue.saved(project, &pending, true).is_none());
    (ticket, request)
}

fn resume(queue: &mut Queue, project: &mut Project) -> Ticket {
    let Some(Work::Resume(ticket)) = queue.next(project, || panic!("unexpected new request"))
    else {
        panic!("expected only a lookup")
    };
    ticket
}

#[test]
fn validates_every_selected_shot_before_any_mutation() {
    let (mut queue, mut p) = fixture(5);
    p.shots[0].clip = Some(Clip::new("a".repeat(43)));
    p.shots[0].borrowed = true;
    p.shots[0].prompt.clear();
    p.shots[4].prompt = " \u{000b}\u{feff}".into();
    let before = p.clone();
    for selection in [Selection::All, Selection::Remaining] {
        let error = queue.plan(&p, selection, &[]).err().unwrap();
        assert_eq!(error, "第 5 个镜头尚未填写画面描述");
    }
    assert!(queue.plan(&p, Selection::One("s1"), &[]).is_err());
    assert!(p == before);
    assert!(queue.next(&mut p, || panic!()).is_none());
    p.shots[4].prompt = "🌟".repeat(751);
    assert!(
        queue
            .plan(&p, Selection::All, &[])
            .err()
            .unwrap()
            .contains("1500")
    );
    p.shots[4].prompt = "晚霞".into();
    p.shots[1].drawing = Some("drawing".into());
    let plan = queue.plan(&p, Selection::All, &[]).unwrap();
    assert_eq!(plan.count(), 3);
    p.shots[4].prompt.clear();
    assert!(queue.confirm(&mut p, plan).is_err());
    assert!(!queue.busy());
}

#[test]
fn quotes_matching_per_call_price_only_and_displays_total_duration() {
    let (queue, mut p) = fixture(2);
    let rate = |usd| Price {
        group: GROUP.into(),
        model: MODEL.into(),
        per_call_usd: usd,
    };
    let other_group = Price {
        group: "不同分组".into(),
        ..rate(Some(60.))
    };
    let other_model = Price {
        model: "minimax-h3-mini".into(),
        ..rate(Some(20.))
    };
    let plan = queue
        .plan(
            &p,
            Selection::All,
            &[other_group, other_model, rate(Some(0.8))],
        )
        .unwrap();
    assert_eq!(plan.estimate_usd(), Some(1.6));
    let message = plan.message();
    assert!(message.contains(MODEL) && message.contains("生成 2 段、每段 5 秒"));
    assert!(message.contains("预计约 $1.60（估算）"));
    for invalid in [
        None,
        Some(-1.),
        Some(f64::NAN),
        Some(f64::INFINITY),
        Some(f64::MAX),
    ] {
        let plan = queue.plan(&p, Selection::All, &[rate(invalid)]).unwrap();
        assert!(plan.estimate_usd().is_none());
        assert!(!plan.message().contains('$'));
    }
    p.shots[1].seconds = Some(8);
    for (amount, expected) in [
        (617., "约 $1,234.00"),
        (0.001, "不到 $0.01"),
        (0., "约 $0.00"),
        (0.0025, "约 $0.01"),
    ] {
        let message = queue
            .plan(&p, Selection::All, &[rate(Some(amount))])
            .unwrap()
            .message();
        assert!(
            message.contains("共 13 秒") && message.contains(expected),
            "{message}"
        );
    }
}

#[test]
fn freezes_all_parameters_and_releases_exactly_three_slots() {
    let (mut queue, mut p) = fixture(4);
    p.shots[3].image = ShotImage::new(&"a".repeat(43));
    p.shots[3].seconds = Some(3);
    confirm(&mut queue, &mut p);
    let one = send(&mut queue, &mut p, "r1").0;
    let two = send(&mut queue, &mut p, "r2").0;
    let three = send(&mut queue, &mut p, "r3").0;
    assert!(queue.next(&mut p, || panic!("no fourth slot")).is_none());
    assert_eq!(p.shots[3].status, ShotStatus::Queued);
    p.settings.video_model = "minimax-h3-mini".into();
    p.settings.video_group = "其他".into();
    p.settings.seconds_per_shot = 15;
    p.settings.aspect = "1:1".into();
    p.shots[3].seconds = Some(15);
    p.shots[3].prompt = "后来改动".into();
    p.shots[3].image = None;
    queue.progress(&mut p, &two, Stage::Progress(59));
    queue.progress(&mut p, &two, Stage::Delayed);
    assert_eq!(p.shots[1].progress, Some(59));
    assert!(p.shots[1].delayed);
    queue.finish(&mut p, &two, Ok(asset('b')));
    queue.progress(&mut p, &two, Stage::Saving);
    assert_eq!(p.shots[1].progress, None);
    let (four, request) = send(&mut queue, &mut p, "r4");
    assert_eq!(request.model, MODEL);
    assert_eq!(request.group, GROUP);
    assert_eq!(request.prompt, "风景 4");
    assert_eq!(request.params.seconds, 3);
    assert_eq!(request.params.width, Some(720));
    assert_eq!(request.image_asset_ids, ["a".repeat(43)]);
    for ticket in [one, three, four] {
        queue.finish(&mut p, &ticket, Ok(asset('z')));
    }
    assert!(!queue.busy());
    assert_eq!(p.shots[1].clip.as_ref().unwrap().asset_id, "b".repeat(43));
}

#[test]
fn replacement_keeps_the_old_clip_until_success_and_clears_the_old_trim() {
    let (mut queue, mut p) = fixture(1);
    p.shots[0].status = ShotStatus::Done;
    p.shots[0].clip = Some(Clip::new("o".repeat(43)));
    p.shots[0].trim_start = 0.5;
    p.shots[0].trim_end = 1.;
    p.exported = Some(Clip::new("e".repeat(43)));
    assert!(queue.plan(&p, Selection::Remaining, &[]).is_err());
    let plan = queue.plan(&p, Selection::One("s1"), &[]).unwrap();
    assert!(plan.message().contains("再次扣费"));
    assert!(plan.message().contains("原片段仍保留在作品库"));
    queue.confirm(&mut p, plan).unwrap();
    let (ticket, _) = send(&mut queue, &mut p, "r1");
    queue.finish(&mut p, &ticket, Err(Problem::PollInterrupted));
    assert!(p.exported.is_some());
    assert_eq!(p.shots[0].clip.as_ref().unwrap().asset_id, "o".repeat(43));
    assert_eq!(p.shots[0].trim_start, 0.5);
    let plan = queue.plan(&p, Selection::One("s1"), &[]).unwrap();
    queue.confirm(&mut p, plan).unwrap();
    let ticket = resume(&mut queue, &mut p);
    queue.finish(&mut p, &ticket, Ok(asset('n')));
    assert!(p.exported.is_none());
    assert_eq!(p.shots[0].clip.as_ref().unwrap().asset_id, "n".repeat(43));
    assert_eq!((p.shots[0].trim_start, p.shots[0].trim_end), (0., 0.));
    assert_eq!(p.shots[0].status, ShotStatus::Done);
}
