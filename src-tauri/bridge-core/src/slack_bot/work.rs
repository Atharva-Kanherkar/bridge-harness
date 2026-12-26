//! Plans and their jobs: the message with its buttons, the owner's click, and
//! the job that a click starts. A click counts for the exact plan it is on.

use super::answers::{insist, whole, Call};
use super::event::{Choice, Press};
use super::links::{self, Plan, PlanKind};
use super::answers::{Newest, Pace};
use super::turn::{self, Agent, End, Words};
use super::web::SlackError;
use super::{chats, format, store};
use crate::auto::host_delivery::{default_base_branch, git_stdout};
use crate::git::git_command;
use crate::github_surface::{PullRequestCreate, PullRequestCreateFailure};
use crate::runtime::BridgeCore;
use crate::BridgeError;
use serde_json::json;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

const JOB_LIMIT: Duration = Duration::from_secs(60 * 60);
const SECTION_CHARS: usize = 2900;
const PR_TITLE_CHARS: usize = 70;

/// The plan's message: its text, a line about where it stands, and the buttons
/// that still do something.
fn blocks(plan: &Plan, place: &str, state: &str, choices: &[Choice]) -> String {
    let section = |text: String| json!({ "type": "section", "text": { "type": "mrkdwn", "text": text } });
    let mut blocks = vec![section(format!("*{}*", format::escape(&plan.title)))];
    // The whole plan is shown, because the whole plan is what a click approves.
    blocks.extend(format::parts(&plan.body, SECTION_CHARS).into_iter().map(section));
    blocks.push(json!({ "type": "context", "elements": [{ "type": "mrkdwn", "text": format!("{place}\n{state}") }] }));
    if !choices.is_empty() {
        let buttons: Vec<_> = choices
            .iter()
            .map(|choice| {
                let label = match choice {
                    Choice::Approve => "Approve",
                    Choice::Change => "Change",
                    Choice::Stop => "Stop",
                };
                let mut button = json!({ "type": "button", "action_id": choice.action(), "value": plan.id, "text": { "type": "plain_text", "text": label } });
                if *choice == Choice::Approve {
                    button["style"] = json!("primary");
                }
                button
            })
            .collect();
        blocks.push(json!({ "type": "actions", "elements": buttons }));
    }
    json!(blocks).to_string()
}

fn place(core: &BridgeCore, plan: &Plan) -> String {
    let name = core.try_db().ok().and_then(|db| match plan.kind {
        PlanKind::Job => links::projects(&db).ok()?.into_iter().find(|project| project.id == plan.target).map(|project| project.name),
        PlanKind::Message => db.query_row("SELECT title FROM sessions WHERE id=?1", [&plan.target], |row| row.get::<_, Option<String>>(0)).ok().flatten(),
    });
    let name = format::escape(name.as_deref().unwrap_or("unknown"));
    match plan.kind {
        PlanKind::Job => format!("Project: *{name}*. The work happens in a new worktree and ends in a draft pull request."),
        PlanKind::Message => format!("This is sent as a message to the Bridge chat *{name}*."),
    }
}

/// Show the plan the turn offered, when there is one.
pub(super) fn post_offer(core: &Arc<BridgeCore>, call: &Call<'_>, session_id: &str) -> Result<(), SlackError> {
    let Some(plan) = core.try_db().and_then(|db| links::unposted_plan(&db, session_id)).map_err(whole)? else { return Ok(()) };
    let state = format!("Waiting for <@{}> to approve.", call.owner());
    let shown = blocks(&plan, &place(core, &plan), &state, &[Choice::Approve, Choice::Change, Choice::Stop]);
    let notice = format!("Plan: {}", format::escape(&plan.title));
    let thread = Some(plan.thread.as_str()).filter(|thread| !thread.is_empty());
    let ts = insist(core, || call.web.post_blocks(call.token, &plan.channel, thread, &notice, &shown))?;
    core.try_db().and_then(|db| links::plan_posted(&db, &plan.id, &ts)).map_err(whole)
}

fn redraw(core: &Arc<BridgeCore>, call: &Call<'_>, plan: &Plan, state: &str, choices: &[Choice]) -> Result<(), SlackError> {
    let Some(ts) = &plan.message_ts else { return Ok(()) };
    call.web.update(call.token, &plan.channel, ts, &format::escape(&plan.title), &blocks(plan, &place(core, plan), state, choices))
}

/// A click on a plan's button.
pub(super) fn press(core: &Arc<BridgeCore>, call: &Call<'_>, press: &Press) -> Result<(), SlackError> {
    if call.ask.user != call.owner() {
        return call.whisper(&format!("Only <@{}> can approve, change or stop this plan.", call.owner()));
    }
    let plan = core.try_db().and_then(|db| links::plan_by_id(&db, &press.plan)).map_err(whole)?;
    let Some(plan) = plan.filter(|plan| plan.channel == call.ask.channel) else {
        return call.whisper("Bridge no longer has that plan. Ask again for a new one.");
    };
    let step = |from: &str, to: &str| core.try_db().and_then(|db| links::step_plan(&db, &plan.id, from, to)).map_err(whole);
    match press.choice {
        Choice::Approve if step("offered", "running")? => {
            // The click is spent: after a restart it must not start a second job.
            core.try_db().and_then(|db| store::finish(&db, &call.ask.event_id)).map_err(whole)?;
            carry_out(core, call, &plan)
        }
        Choice::Change if step("offered", "replaced")? => {
            tell_chat(core, &plan, "the owner wants this plan changed; their next message says how");
            insist(core, || redraw(core, call, &plan, "Not approved: a change was asked for.", &[]))?;
            call.say_in(&plan, if call.ask.direct {
                "What should change? Reply here, and I will write a new plan."
            } else {
                "What should change? Reply here, and I will write a new plan. If other people write in this thread, mention me."
            })
        }
        Choice::Stop if step("offered", "stopped")? => {
            tell_chat(core, &plan, "the owner declined this plan");
            insist(core, || redraw(core, call, &plan, "Stopped. Nothing was changed.", &[]))
        }
        Choice::Stop if plan.state == "running" => {
            if !stop(core, &plan) {
                return call.whisper("The job is only just starting or already ending. Press Stop again in a few seconds if it goes on.");
            }
            Ok(())
        }
        _ => call.whisper(match plan.state.as_str() {
            "running" => "This plan is already approved and running.",
            "done" => "This plan is already done.",
            "failed" => "This plan already ran and failed. Ask again for a new one.",
            "stopped" => "This plan was stopped. Ask again for a new one.",
            _ => "A newer plan replaced this one. Use the buttons on the newest plan.",
        }),
    }
}

fn agent_of(plan: &Plan) -> Option<&str> {
    match plan.kind {
        PlanKind::Job => plan.job_session.as_deref(),
        PlanKind::Message => Some(&plan.target),
    }
}

/// Stop a running plan's agent. False when it is not at work.
pub(super) fn stop(core: &BridgeCore, plan: &Plan) -> bool {
    agent_of(plan).is_some_and(|session| turn::stop(core, session))
}

fn tell_chat(core: &BridgeCore, plan: &Plan, outcome: &str) {
    if let Err(error) = core.try_db().and_then(|db| links::set_outcome(&db, &plan.id, outcome)) {
        eprintln!("[bridge] the Slack bot could not keep what a plan came to: {error}");
    }
}

/// How a job ended, for the plan's message, the thread and the chat.
struct Finish {
    state: &'static str,
    line: String,
    message: String,
}

fn failed(line: impl Into<String>) -> Finish {
    let line = line.into();
    Finish { state: "failed", message: format!("**Not done.** {line}"), line: "Not done.".into() }
}

fn carry_out(core: &Arc<BridgeCore>, call: &Call<'_>, plan: &Plan) -> Result<(), SlackError> {
    let finish = match plan.kind {
        PlanKind::Job => job(core, call, plan),
        PlanKind::Message => message(core, call, plan),
    }
    .unwrap_or_else(|error| failed(format!("Bridge could not run it: {error}")));
    core.try_db().and_then(|db| links::step_plan(&db, &plan.id, "running", finish.state)).map_err(whole)?;
    tell_chat(core, plan, &crate::history_tools::scrub(&finish.message));
    insist(core, || redraw(core, call, plan, &finish.line, &[]))?;
    call.say_in(plan, &finish.message)
}

fn progress<'a>(core: &'a Arc<BridgeCore>, call: &'a Call<'_>, plan: &'a Plan) -> Newest<impl FnMut(&Words) + 'a> {
    Newest::new(Pace::default(), move |words: &Words| {
        redraw(core, call, plan, &format!("Approved. {}…", format::escape(&words.plain)), &[Choice::Stop]).ok();
    })
}

fn message(core: &Arc<BridgeCore>, call: &Call<'_>, plan: &Plan) -> Result<Finish, BridgeError> {
    redraw(core, call, plan, "Approved. Sent to the chat. Waiting for its answer…", &[Choice::Stop]).ok();
    let end = turn::run(core, &plan.target, plan.body.clone(), Agent::Chat, JOB_LIMIT, None, &mut progress(core, call, plan))?;
    Ok(match end {
        End::Answered(said) => Finish { state: "done", line: "Done. The chat answered.".into(), message: said },
        End::Failed(said) => failed(said.unwrap_or_else(|| "The chat's agent stopped before it answered. Open the chat in Bridge to see why.".into())),
        End::Stopped => stopped("The chat was stopped. Work it had already done stays."),
        End::TimedOut => Finish {
            state: "done",
            line: "Sent. The chat still works on it.".into(),
            message: "The chat still works on this after an hour. Ask me later what it came to, or open it in Bridge.".into(),
        },
    })
}

fn stopped(message: impl Into<String>) -> Finish {
    Finish { state: "stopped", line: "Stopped.".into(), message: message.into() }
}

fn job(core: &Arc<BridgeCore>, call: &Call<'_>, plan: &Plan) -> Result<Finish, BridgeError> {
    redraw(core, call, plan, "Approved. Making a new worktree…", &[]).ok();
    let session = chats::open_job(core, plan)?;
    let folder = folder_of(core, &session)?;
    let link = std::fs::read(folder.join(".git"))?;
    redraw(core, call, plan, "Approved. Starting…", &[Choice::Stop]).ok();
    let task = format!("Approved plan: {}\n\n{}\n\n{JOB_RULES}", plan.title, plan.body);
    let end = turn::run(core, &session, task, Agent::Own, JOB_LIMIT, None, &mut progress(core, call, plan));
    // The job's chat takes no more turns, so its process has nothing to wait for.
    if core.adapters.lock().unwrap_or_else(std::sync::PoisonError::into_inner).contains_key(&session) {
        turn::halt(core, &session);
    }
    // The link names the repository whose settings Git follows.
    if std::fs::read(folder.join(".git")).ok().as_ref() != Some(&link) {
        return Ok(failed(format!("The job changed the worktree's link to its repository, so nothing was pushed. Its files are in {}.", folder.display())));
    }
    let kept = format!("What it did so far is in the worktree {} on branch {}.", folder.display(), branch_of(&folder));
    Ok(match end? {
        End::Answered(report) => {
            redraw(core, call, plan, "Approved. Opening the draft pull request…", &[]).ok();
            deliver(core, plan, &session, &folder, &report)
        }
        End::Failed(said) => failed(format!("{} {kept}", said.unwrap_or_else(|| "The agent stopped before it finished.".into()))),
        End::Stopped => stopped(format!("Stopped. Nothing was pushed. {kept}")),
        End::TimedOut => failed(format!("The job reached its limit of one hour. Nothing was pushed. {kept}")),
    })
}

fn folder_of(core: &BridgeCore, session: &str) -> Result<PathBuf, BridgeError> {
    let path: String = core.try_db()?.query_row("SELECT cwd FROM sessions WHERE id=?1", [session], |row| row.get(0))?;
    Ok(path.into())
}

fn branch_of(folder: &Path) -> String {
    git_stdout(folder, &["rev-parse", "--abbrev-ref", "HEAD"]).unwrap_or_default()
}

/// Git without the project's hooks. They can run files that the job changed,
/// and this Git is outside the job's sandbox.
fn git_without_hooks(folder: &Path, args: &[&str]) -> Command {
    let mut command = git_command(folder);
    command.args(["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"]).args(args).env("GIT_TERMINAL_PROMPT", "0").stdin(Stdio::null());
    command
}

/// Run Git and give its own words when it refuses.
fn git(folder: &Path, args: &[&str]) -> Result<String, String> {
    let output = git_without_hooks(folder, args).output().map_err(|error| error.to_string())?;
    if output.status.success() {
        return Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned());
    }
    let said = String::from_utf8_lossy(&output.stderr);
    let lines: Vec<&str> = said.lines().filter(|line| !line.trim().is_empty()).collect();
    Err(lines[lines.len().saturating_sub(8)..].join("\n"))
}

/// Said again next to the plan, where the model weighs it most.
const JOB_RULES: &str = "How to work: read AGENTS.md and CLAUDE.md in this folder first when they exist, and run every check they name. Bridge commits, pushes and opens the draft pull request after you finish, so skip those steps and do not mention them. End with the report. It is posted as it stands in Slack and in the pull request, for people who did not watch you work: line 1 is the pull request title alone, with no label and nothing before it; line 2 is empty; then what changed, the checks and what is open. Name the title nowhere else, and leave out the Git state of the files, because all of it is committed by then.";

/// Commit, push and open a draft pull request. Each step that cannot be done
/// says so and says where the work is.
fn deliver(core: &Arc<BridgeCore>, plan: &Plan, session: &str, folder: &Path, report: &str) -> Finish {
    let branch = branch_of(folder);
    let place = format!("The work is in {} on branch {branch}.", folder.display());
    let stuck = |what: &str, said: &str| {
        let said = if said.is_empty() { String::new() } else { format!("\n```\n{said}\n```") };
        Finish { state: "failed", line: format!("The work is done, but {what}."), message: format!("The work is done, but {what}. {place}{said}\n\n{report}") }
    };
    if branch.is_empty() || branch == "HEAD" || crate::auto_run::is_protected_branch(&branch) {
        return stuck("the worktree is not on a branch of its own, so nothing was pushed", "");
    }
    let base = core.try_db().and_then(|db| Ok(db.query_row("SELECT base_commit FROM worktrees WHERE owner_session_id=?1", [session], |row| row.get::<_, Option<String>>(0))?));
    let Ok(Some(base)) = base else { return stuck("Bridge does not know where the worktree started, so nothing was pushed", "") };
    let title = title_of(report, &plan.title);
    let below = without_title(report, &title);
    if let Err(said) = git(folder, &["add", "--all"]) {
        return stuck("Git could not add the changes", &said);
    }
    let changed = git_without_hooks(folder, &["diff", "--cached", "--quiet"]).status().is_ok_and(|status| !status.success());
    if changed {
        if let Err(said) = git(folder, &["commit", "--message", &title]) {
            return stuck("Git refused the commit", &said);
        }
    }
    let since = format!("{base}..HEAD");
    // Every commit is pushed, so a key that a later commit removed counts too.
    let (commits, diff) = match (git(folder, &["log", "--format=%h %s", &since]), git(folder, &["log", "--format=", "--patch", "--cc", "--no-ext-diff", "--no-color", "--unified=0", &since])) {
        (Ok(commits), Ok(diff)) => (commits, diff),
        (Err(said), _) | (_, Err(said)) => return stuck("Git could not show what changed, so nothing was pushed", &said),
    };
    if commits.is_empty() {
        return Finish { state: "done", line: "Done. No files changed.".into(), message: format!("No files changed, so there is no pull request.\n\n{report}") };
    }
    let added: String = diff.lines().filter(|line| line.starts_with('+')).map(|line| format!("{line}\n")).collect();
    if crate::history_tools::scrub(&added) != added {
        return stuck("a changed line looks like a password or a key, so nothing was pushed. Check it in Bridge", "");
    }
    if git(folder, &["remote", "get-url", "origin"]).is_err() {
        return Finish { state: "done", line: format!("Done. Committed on branch {branch}."), message: format!("Committed. The project has no remote, so there is no pull request. {place}\n\n{report}") };
    }
    if let Err(said) = git(folder, &["push", "--set-upstream", "origin", &branch]) {
        return stuck("the push was refused", &said);
    }
    let repository = match core.github_surface.resolve_repository(folder) {
        Ok(repository) => repository,
        Err(error) => return stuck("Bridge could not find the project on GitHub, so there is no pull request. The branch is pushed", &error.to_string()),
    };
    let steps = commits.lines().map(|commit| format!("- `{commit}`")).collect::<Vec<_>>().join("\n");
    let body = format!("## Plan\n\n{}\n\n## Result\n\n{}\n\n## Commits\n\n{steps}\n", plan.body, crate::history_tools::scrub(below));
    let create = PullRequestCreate { head: &branch, base: &default_base_branch(folder), title: &title, body: &body, draft: true };
    match core.github_surface.create_pull_request(folder, &repository, &create) {
        Ok(Ok(printed)) => match crate::session_prs::parse_pull_request_url(&printed) {
            Some(pull) => {
                let url = format!("https://{}/{}/{}/pull/{}", pull.host, pull.owner, pull.name, pull.number);
                Finish {
                    state: "done",
                    line: format!("Done. <{url}|Draft pull request #{}>", pull.number),
                    message: format!("**Done.** [Draft pull request #{}: {}]({url})\n\n{below}", pull.number, title.replace(['[', ']'], "")),
                }
            }
            None => stuck("GitHub did not say where the pull request is. The branch is pushed", ""),
        },
        Ok(Err(PullRequestCreateFailure::TimedOut)) => stuck("GitHub did not answer in time. The branch is pushed; look on GitHub for a pull request before you open one", ""),
        Ok(Err(PullRequestCreateFailure::NoCommits(said) | PullRequestCreateFailure::AlreadyExists(said) | PullRequestCreateFailure::Refused(said))) => {
            stuck("GitHub refused the pull request. The branch is pushed", &said)
        }
        Err(error) => stuck("the pull request could not be opened. The branch is pushed", &error.to_string()),
    }
}

/// The report below a heading that already shows `title`.
fn without_title<'a>(report: &'a str, title: &str) -> &'a str {
    let report = report.trim();
    let (first, rest) = report.split_once('\n').unwrap_or((report, ""));
    if title_of(first, "") == title { rest.trim() } else { report }
}

/// The report's first line, when it reads as a title.
fn title_of(report: &str, plan: &str) -> String {
    let line = report.lines().map(|line| line.trim().trim_matches(['#', '*', '`', ' '])).find(|line| !line.is_empty()).unwrap_or_default();
    if line.is_empty() || line.chars().count() > PR_TITLE_CHARS || line.ends_with([':', '.']) {
        if plan.chars().count() <= PR_TITLE_CHARS {
            return plan.to_owned();
        }
        let cut: String = plan.chars().take(PR_TITLE_CHARS - 1).collect();
        return format!("{}…", cut.rsplit_once(' ').map_or(cut.as_str(), |(words, _)| words));
    }
    line.to_owned()
}

/// Jobs that ran when Bridge ended have no agent now. Say so once.
pub(super) fn recover(core: &Arc<BridgeCore>, bot: &super::tools::Bot) {
    let plans = core.try_db().and_then(|db| links::running_plans(&db)).unwrap_or_default();
    for plan in plans {
        let place = match plan.job_session.as_deref().and_then(|session| folder_of(core, session).ok()) {
            Some(folder) => format!("What it did so far is in {} on branch {}.", folder.display(), branch_of(&folder)),
            None => "Nothing was changed.".into(),
        };
        let said = format!("Bridge closed while this job ran, so it did not finish: {}. {place} Ask me again to start over.", plan.title);
        let moved = core.try_db().and_then(|db| {
            links::set_outcome(&db, &plan.id, &said)?;
            links::step_plan(&db, &plan.id, "running", "failed")
        });
        if !moved.unwrap_or(false) {
            continue;
        }
        if let Some(ts) = &plan.message_ts {
            let shown = blocks(&plan, &self::place(core, &plan), "Not finished: Bridge closed during the job.", &[]);
            bot.web.update(&bot.token, &plan.channel, ts, &format::escape(&plan.title), &shown).ok();
        }
        let thread = Some(plan.thread.as_str()).filter(|thread| !thread.is_empty());
        for part in format::messages(&said) {
            bot.web.post(&bot.token, &plan.channel, thread, &part).ok();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_whole_plan_is_shown_however_long_slack_makes_it() {
        let body = format!("{}\nthe last step", "Change `Vec<&str>` to `&[&str]`.\n".repeat(70));
        let plan = Plan {
            id: "p".into(),
            kind: PlanKind::Job,
            session_id: "s".into(),
            channel: "D1".into(),
            thread: String::new(),
            team: false,
            target: "p1".into(),
            title: "Change the types".into(),
            body,
            state: "offered".into(),
            message_ts: None,
            job_session: None,
        };
        let shown: Vec<serde_json::Value> = serde_json::from_str(&blocks(&plan, "Project", "Waiting", &[Choice::Approve])).unwrap();
        let sections: Vec<&str> = shown.iter().filter(|block| block["type"] == "section").filter_map(|block| block["text"]["text"].as_str()).collect();
        assert!(sections.len() > 2, "{sections:?}");
        assert!(sections.iter().all(|text| text.chars().count() <= 3000), "Slack refuses a longer section");
        assert!(sections.last().unwrap().ends_with("the last step"));
        assert_eq!(sections.iter().map(|text| text.matches("Change `Vec").count()).sum::<usize>(), 70);
    }

    #[test]
    fn the_pull_request_title_is_the_reports_first_line_or_the_plans() {
        assert_eq!(title_of("**Fix the claim limit**\n\nChanged a file.", "Plan"), "Fix the claim limit");
        assert_eq!(title_of("\n", "Raise the limit"), "Raise the limit");
        assert_eq!(title_of("Here is what I changed:\n- a", "Raise the limit"), "Raise the limit");
        assert_eq!(title_of(&"long ".repeat(40), "Raise the limit"), "Raise the limit");
        assert_eq!(title_of("Done.", "Raise the limit"), "Raise the limit");
        let cut = title_of("", "Add comment above needs_manager: a refund of exactly the limit needs no manager");
        assert_eq!(cut, "Add comment above needs_manager: a refund of exactly the limit needs…");
        assert_eq!(title_of("", &"é".repeat(90)).chars().count(), PR_TITLE_CHARS);
    }

    #[test]
    fn the_report_does_not_repeat_its_title() {
        assert_eq!(without_title("**Fix the claim limit**\n\nChanged a file.", "Fix the claim limit"), "Changed a file.");
        assert_eq!(without_title("Here is what I changed:\n- a", "Raise the limit"), "Here is what I changed:\n- a");
        assert_eq!(without_title("Fix it", "Fix it"), "");
    }
}
