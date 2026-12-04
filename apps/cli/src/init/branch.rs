//! `relayrunner benchmark` on a workflow that doesn't go through a relay on the default branch: the
//! workflow is routed on a branch of its own, so nothing changes on the default branch. In a
//! temporary worktree at the remote default branch's head, the workflow's jobs are routed as `init`
//! routes them, and a push to `relayrunner/benchmark-*` is added to its triggers. GitHub reads a
//! push's triggers from the pushed commit, so pushing the branch runs the routed workflow, and the
//! evaluation adopts that run (apps/api/src/reports/evaluations.ts). The commit is made before the
//! evaluation starts and pushed after, so the run's first relay job finds the evaluation.

use super::diff;
use super::repo;
use super::workflows::{self, Verdict, WorkflowFile};
use std::path::{Path, PathBuf};
use std::process::Command;
use yaml_rust2::{Yaml, YamlLoader};

/// The branches a benchmark pushes, which the added trigger names.
pub const BRANCH_PATTERN: &str = "relayrunner/benchmark-*";

/// The routed workflow, committed in a temporary worktree and ready to push. The worktree goes
/// away when this is dropped.
pub struct Prepared {
    root: PathBuf,
    worktree: PathBuf,
    /// `relayrunner/benchmark-<provider>`.
    pub branch: String,
    /// The commit to push, whose push run is the evaluation's run 1.
    pub sha: String,
    /// The remote's default branch, which stays as it is.
    pub base: String,
    /// The change in a sentence or two, to read before the diff.
    pub summary: String,
    /// The change, as a unified diff.
    pub diff: String,
    /// What to know before pushing: jobs that stay where they run, other workflows the push runs.
    pub notes: Vec<String>,
}

/// The pushed branch: a benchmark's, to delete once the evaluation is over, or one to merge.
pub struct Pushed {
    root: PathBuf,
    pub branch: String,
    /// The default branch it was made from.
    pub base: String,
}

fn git(dir: &Path, args: &[&str]) -> Result<String, String> {
    let output = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .map_err(|e| format!("Couldn't run git: {e}"))?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr);
        Err(stderr
            .lines()
            .map(|l| l.trim_start_matches("remote: ").trim())
            .filter(|l| !l.is_empty())
            .collect::<Vec<_>>()
            .join("\n"))
    }
}

/// The remote's default branch, from `origin`'s HEAD.
fn default_branch(root: &Path) -> Result<String, String> {
    let out = git(root, &["ls-remote", "--symref", "origin", "HEAD"])
        .map_err(|e| format!("Couldn't reach origin: {e}"))?;
    out.lines()
        .find_map(|l| {
            l.strip_prefix("ref: refs/heads/")?
                .split_whitespace()
                .next()
        })
        .map(str::to_string)
        .ok_or_else(|| "Couldn't tell origin's default branch.".to_string())
}

/// Routes `workflow_path` on a branch for `provider`, and commits it in a temporary worktree.
/// `cwd` must be in a checkout of `repo`.
pub fn prepare(
    cwd: &Path,
    repo_name: &str,
    workflow_path: &str,
    provider: &str,
    provider_name: &str,
) -> Result<Prepared, String> {
    prepare_with(
        cwd,
        repo_name,
        workflow_path,
        Purpose::Benchmark,
        &format!("relayrunner/benchmark-{provider}"),
        &format!("ci: try {provider_name} with relayrunner benchmark"),
    )
}

/// Routes `workflow_path` on `relayrunner/route-<file>` to merge, as `init` routes it and with its
/// triggers as they are: after a benchmark on a workflow that didn't go through a relay, so the
/// Router's order reaches its jobs once the pull request merges.
pub fn prepare_route(cwd: &Path, repo_name: &str, workflow_path: &str) -> Result<Prepared, String> {
    let file = workflows::short_file(workflow_path);
    let stem = file.trim_end_matches(".yml").trim_end_matches(".yaml");
    prepare_with(
        cwd,
        repo_name,
        workflow_path,
        Purpose::Route,
        &format!("relayrunner/route-{stem}"),
        &format!("ci: route {file} through RelayRunner"),
    )
}

/// What a branch is for: a benchmark's runs, which a push trigger starts, or merging.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Purpose {
    Benchmark,
    Route,
}

fn prepare_with(
    cwd: &Path,
    repo_name: &str,
    workflow_path: &str,
    purpose: Purpose,
    branch: &str,
    message: &str,
) -> Result<Prepared, String> {
    let root = repo::find_root(cwd).ok_or_else(|| not_here(repo_name))?;
    // The URL as configured, before any `insteadOf` rewrite.
    let origin = git(&root, &["config", "--get", "remote.origin.url"]).unwrap_or_default();
    if !repo::parse_github_remote(&origin).is_some_and(|r| r.eq_ignore_ascii_case(repo_name)) {
        return Err(not_here(repo_name));
    }
    let base = default_branch(&root)?;
    git(
        &root,
        &["fetch", "--quiet", "origin", &format!("refs/heads/{base}")],
    )
    .map_err(|e| format!("Couldn't fetch {base}: {e}"))?;
    let head = git(&root, &["rev-parse", "FETCH_HEAD"])?;
    let worktree = std::env::temp_dir().join(format!("relayrunner-branch-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&worktree);
    git(
        &root,
        &[
            "worktree",
            "add",
            "--quiet",
            "--detach",
            &worktree.to_string_lossy(),
            &head,
        ],
    )
    .map_err(|e| format!("Couldn't make a worktree for the branch: {e}"))?;
    let mut prepared = Prepared {
        root,
        worktree,
        branch: branch.to_string(),
        sha: String::new(),
        base,
        summary: String::new(),
        diff: String::new(),
        notes: Vec::new(),
    };
    // On failure, dropping `prepared` removes the worktree.
    let files = repo::read_workflow_files(&prepared.worktree);
    let source = files
        .iter()
        .find(|f| f.file == workflow_path)
        .map(|f| f.source.clone())
        .ok_or_else(|| format!("{workflow_path} isn't on {}.", prepared.base))?;
    let Routed {
        source: after,
        jobs,
        trigger_added,
    } = route(&source, workflow_path, purpose == Purpose::Benchmark)?;
    if purpose == Purpose::Route && jobs.is_empty() {
        return Err(format!(
            "{} already goes through a relay on {}.",
            workflows::short_file(workflow_path),
            prepared.base
        ));
    }
    prepared.summary = match purpose {
        Purpose::Benchmark => summary(workflow_path, &jobs, trigger_added),
        Purpose::Route => relays_text(workflow_path, &jobs),
    };
    prepared.notes = notes(&files, workflow_path, &after);
    prepared.diff = diff::unified(&source, &after, workflow_path);
    std::fs::write(prepared.worktree.join(workflow_path), &after)
        .map_err(|e| format!("Couldn't write {workflow_path}: {e}"))?;
    git(&prepared.worktree, &["add", workflow_path])?;
    // The worktree has none of the repo's installed tools, so its commit hooks are skipped. The
    // commit lands on its own branch, which the repo's checks see on the pull request.
    git(
        &prepared.worktree,
        &["commit", "--quiet", "--no-verify", "-m", message],
    )
    .map_err(|e| format!("Couldn't commit the change: {e}"))?;
    prepared.sha = git(&prepared.worktree, &["rev-parse", "HEAD"])?;
    Ok(prepared)
}

fn not_here(repo_name: &str) -> String {
    format!(
        "To try it on a branch, run this in a checkout of {repo_name}. The workflow is routed on a branch of its own, and nothing changes on the default branch."
    )
}

/// The workflow with its jobs routed through the relay and a push trigger for the branch.
#[derive(Debug)]
struct Routed {
    source: String,
    /// The jobs given a relay.
    jobs: Vec<String>,
    /// False when a push to any branch already ran the workflow.
    trigger_added: bool,
}

fn route(source: &str, workflow_path: &str, trigger: bool) -> Result<Routed, String> {
    let file = WorkflowFile {
        file: workflow_path.to_string(),
        source: source.to_string(),
    };
    let (jobs, errors) = workflows::analyze(
        std::slice::from_ref(&file),
        &workflows::Options {
            vm: true,
            ..Default::default()
        },
    );
    if let Some(error) = errors.first() {
        return Err(format!(
            "{workflow_path} doesn't read as YAML: {}",
            error.message
        ));
    }
    let ready: Vec<_> = jobs
        .iter()
        .filter(|j| j.verdict == Verdict::Ready)
        .cloned()
        .collect();
    if ready.is_empty() && !jobs.iter().any(|j| j.verdict == Verdict::Routed) {
        let reasons: Vec<String> = jobs
            .iter()
            .filter_map(|j| Some(format!("{}: {}", j.job, j.reason.as_deref()?)))
            .collect();
        return Err(format!(
            "None of {}'s jobs can go through a relay. {}",
            workflows::short_file(workflow_path),
            reasons.join(". ")
        ));
    }
    let routed = workflows::route_jobs(source, &ready, false)
        .map_err(|reason| format!("Couldn't route {workflow_path}: {reason}."))?;
    let after = if trigger {
        workflows::add_push_branch(&routed, BRANCH_PATTERN).map_err(|reason| {
            format!("Couldn't add a push trigger to {workflow_path}: {reason}.")
        })?
    } else {
        routed.clone()
    };
    Ok(Routed {
        trigger_added: after != routed,
        source: after,
        jobs: ready.into_iter().map(|j| j.job).collect(),
    })
}

/// What the commit changes, in words: which jobs get a relay and what starts the workflow.
fn summary(workflow_path: &str, jobs: &[String], trigger_added: bool) -> String {
    let file = workflows::short_file(workflow_path);
    let relays = relays_text(workflow_path, jobs);
    let trigger = if trigger_added {
        format!(" It also adds a push trigger, so pushing the branch runs {file}.")
    } else {
        format!(" {file} already runs on every push, so its triggers stay as they are.")
    };
    format!("{relays}{trigger}")
}

/// Which jobs the change gives a relay, in a sentence.
fn relays_text(workflow_path: &str, jobs: &[String]) -> String {
    let file = workflows::short_file(workflow_path);
    let names = match jobs {
        [] => String::new(),
        [_, _, _, _, _, ..] => format!("{} and {} more", jobs[..3].join(", "), jobs.len() - 3),
        _ => jobs.join(", "),
    };
    match jobs.len() {
        0 => format!("{file}'s jobs already go through a relay on this branch."),
        1 => format!("The change sends {names} through a relay."),
        n => format!("The change sends {n} jobs through a relay: {names}."),
    }
}

/// What the person should know before the push: jobs left where they run, jobs that only run on
/// pull requests, and other workflows a push to the branch starts too.
fn notes(files: &[WorkflowFile], workflow_path: &str, after: &str) -> Vec<String> {
    let mut notes = Vec::new();
    let file = WorkflowFile {
        file: workflow_path.to_string(),
        source: after.to_string(),
    };
    let (jobs, _) = workflows::analyze(
        std::slice::from_ref(&file),
        &workflows::Options {
            vm: true,
            ..Default::default()
        },
    );
    for job in jobs.iter().filter(|j| j.verdict == Verdict::Skipped) {
        notes.push(format!(
            "{} stays where it runs today: {}.",
            job.job,
            job.reason
                .as_deref()
                .unwrap_or("it can't go through a relay")
        ));
    }
    for job in pull_request_only_jobs(after) {
        notes.push(format!(
            "{job} runs only on pull requests, so it's skipped on the branch and left out of the comparison."
        ));
    }
    for other in files.iter().filter(|f| f.file != workflow_path) {
        if runs_on_any_push(&other.source) {
            notes.push(format!(
                "The push also runs {}, which runs on every push.",
                workflows::short_file(&other.file)
            ));
        }
    }
    notes
}

fn workflow_doc(source: &str) -> Option<Yaml> {
    YamlLoader::load_from_str(source).ok()?.into_iter().next()
}

/// Jobs whose `if:` asks for a pull request event, which a push run skips.
fn pull_request_only_jobs(source: &str) -> Vec<String> {
    let Some(doc) = workflow_doc(source) else {
        return Vec::new();
    };
    let Some(jobs) = doc["jobs"].as_hash() else {
        return Vec::new();
    };
    jobs.iter()
        .filter(|(_, job)| {
            job["if"]
                .as_str()
                .is_some_and(|condition| condition.contains("event_name == 'pull_request'"))
        })
        .filter_map(|(id, _)| id.as_str().map(str::to_string))
        .collect()
}

/// Whether a push to any branch runs the workflow: a push trigger without branch or path filters.
fn runs_on_any_push(source: &str) -> bool {
    let Some(doc) = workflow_doc(source) else {
        return false;
    };
    match &doc["on"] {
        Yaml::String(event) => event == "push",
        Yaml::Array(events) => events.iter().any(|e| e.as_str() == Some("push")),
        Yaml::Hash(events) => match events.get(&Yaml::String("push".into())) {
            Some(Yaml::Hash(filters)) => ["branches", "branches-ignore", "tags", "paths"]
                .iter()
                .all(|key| !filters.contains_key(&Yaml::String((*key).into()))),
            Some(_) => true,
            None => false,
        },
        _ => false,
    }
}

impl Prepared {
    /// Pushes the commit to the branch, replacing an earlier benchmark's.
    pub fn push(&self) -> Result<Pushed, String> {
        git(
            &self.worktree,
            &[
                "push",
                "--quiet",
                "--force",
                "origin",
                &format!("HEAD:refs/heads/{}", self.branch),
            ],
        )
        .map_err(|e| {
            let hint = if e.contains("`workflow` scope") {
                "\nYour git sign-in for GitHub can't change workflow files. Run `gh auth refresh -s workflow`, or push over SSH, then run this again."
            } else {
                ""
            };
            format!("Couldn't push {}: {e}{hint}", self.branch)
        })?;
        Ok(Pushed {
            root: self.root.clone(),
            branch: self.branch.clone(),
            base: self.base.clone(),
        })
    }
}

impl Drop for Prepared {
    fn drop(&mut self) {
        let _ = git(
            &self.root,
            &[
                "worktree",
                "remove",
                "--force",
                &self.worktree.to_string_lossy(),
            ],
        );
        let _ = std::fs::remove_dir_all(&self.worktree);
    }
}

/// A pull request for a pushed branch: opened, or a page that opens it.
#[derive(Debug, PartialEq)]
pub enum PullRequest {
    Opened(String),
    /// GitHub's compare page with the title and description filled in, when `gh` couldn't open it.
    ToOpen(String),
}

impl Pushed {
    /// Opens a pull request for the branch into the default branch with `gh`, signed in as the
    /// person. Without `gh`, or when it can't, answers the page that opens one.
    pub fn open_pull_request(&self, repo: &str, title: &str, body: &str) -> PullRequest {
        use std::io::Write;
        use std::process::Stdio;
        let opened = Command::new("gh")
            .current_dir(&self.root)
            .args([
                "pr",
                "create",
                "--repo",
                repo,
                "--base",
                &self.base,
                "--head",
                &self.branch,
                "--title",
                title,
                "--body-file",
                "-",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()
            .and_then(|mut child| {
                child.stdin.take()?.write_all(body.as_bytes()).ok()?;
                let output = child.wait_with_output().ok()?;
                let out = String::from_utf8_lossy(&output.stdout);
                let url = out
                    .lines()
                    .rev()
                    .find(|l| l.starts_with("https://"))?
                    .trim();
                output.status.success().then(|| url.to_string())
            });
        match opened {
            Some(url) => PullRequest::Opened(url),
            None => PullRequest::ToOpen(compare_url(repo, &self.base, &self.branch, title, body)),
        }
    }

    pub fn delete(&self) -> Result<(), String> {
        git(
            &self.root,
            &["push", "--quiet", "origin", "--delete", &self.branch],
        )
        .map(|_| ())
    }
}

/// GitHub's page that opens a pull request from `branch` into `base`, filled in.
pub fn compare_url(repo: &str, base: &str, branch: &str, title: &str, body: &str) -> String {
    let encode = |v: &str| url::form_urlencoded::byte_serialize(v.as_bytes()).collect::<String>();
    format!(
        "https://github.com/{repo}/compare/{base}...{}?expand=1&title={}&body={}",
        branch,
        encode(title),
        encode(body)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const CI: &str = "name: CI\non:\n  pull_request:\n\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: make test\n  comment:\n    if: github.event_name == 'pull_request'\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n";

    #[test]
    fn routes_the_jobs_and_adds_the_branch_push() {
        let after = route(CI, ".github/workflows/ci.yml", true).unwrap().source;
        assert!(
            after.contains("branches: [\"relayrunner/benchmark-*\"]"),
            "{after}"
        );
        assert!(
            after.contains("relayrunner/actions/.github/workflows/relay.yml@"),
            "{after}"
        );
        assert!(
            after.contains("runs-on: ${{ needs.relay-test.outputs.runner }}"),
            "{after}"
        );
    }

    #[test]
    fn sums_up_the_change_before_the_diff() {
        let routed = route(CI, ".github/workflows/ci.yml", true).unwrap();
        assert_eq!(routed.jobs, ["test", "comment"]);
        assert!(routed.trigger_added);
        assert_eq!(
            summary(
                ".github/workflows/ci.yml",
                &routed.jobs,
                routed.trigger_added
            ),
            "The change sends 2 jobs through a relay: test, comment. It also adds a push trigger, so pushing the branch runs ci.yml."
        );
        let many: Vec<String> = ["a", "b", "c", "d", "e"].map(String::from).to_vec();
        assert_eq!(
            summary(".github/workflows/ci.yml", &many, false),
            "The change sends 5 jobs through a relay: a, b, c and 2 more. ci.yml already runs on every push, so its triggers stay as they are."
        );
        assert_eq!(
            summary(".github/workflows/ci.yml", &["test".into()], true),
            "The change sends test through a relay. It also adds a push trigger, so pushing the branch runs ci.yml."
        );
    }

    #[test]
    fn notes_what_the_push_skips_and_starts() {
        let after = route(CI, ".github/workflows/ci.yml", true).unwrap().source;
        let files = [
            WorkflowFile {
                file: ".github/workflows/ci.yml".into(),
                source: CI.into(),
            },
            WorkflowFile {
                file: ".github/workflows/lint.yml".into(),
                source: "on: push\njobs: {}\n".into(),
            },
            WorkflowFile {
                file: ".github/workflows/deploy.yml".into(),
                source: "on:\n  push:\n    branches: [main]\njobs: {}\n".into(),
            },
        ];
        let notes = notes(&files, ".github/workflows/ci.yml", &after);
        assert!(
            notes
                .iter()
                .any(|n| n.starts_with("comment runs only on pull requests")),
            "{notes:?}"
        );
        assert!(
            notes.contains(&"The push also runs lint.yml, which runs on every push.".to_string())
        );
        assert!(!notes.iter().any(|n| n.contains("deploy.yml")), "{notes:?}");
    }

    #[test]
    fn fills_in_the_pull_request_page() {
        assert_eq!(
            compare_url(
                "acme/web",
                "main",
                "relayrunner/route-ci",
                "ci: route",
                "a b\n"
            ),
            "https://github.com/acme/web/compare/main...relayrunner/route-ci?expand=1&title=ci%3A+route&body=a+b%0A"
        );
    }

    #[test]
    fn a_workflow_with_no_job_to_route_says_why() {
        let source = "on: pull_request\njobs:\n  test:\n    runs-on: self-hosted\n    steps:\n      - run: make\n";
        let error = route(source, ".github/workflows/ci.yml", true).unwrap_err();
        assert!(
            error.starts_with("None of ci.yml's jobs can go through a relay."),
            "{error}"
        );
    }

    fn run(dir: &Path, args: &[&str]) {
        let ok = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@example.com")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@example.com")
            .output()
            .unwrap();
        assert!(
            ok.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&ok.stderr)
        );
    }

    // The whole trip against a local remote: a worktree at the remote's head, a commit there that
    // leaves the checkout alone, the push, and the delete.
    #[test]
    fn commits_in_a_worktree_pushes_the_branch_and_deletes_it() {
        let dir = std::env::temp_dir().join(format!("rr-branch-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let remote = dir.join("remote.git");
        let checkout = dir.join("checkout");
        std::fs::create_dir_all(&dir).unwrap();
        run(
            &dir,
            &[
                "init",
                "--quiet",
                "--bare",
                "-b",
                "main",
                &remote.to_string_lossy(),
            ],
        );
        run(
            &dir,
            &["init", "--quiet", "-b", "main", &checkout.to_string_lossy()],
        );
        std::fs::create_dir_all(checkout.join(".github/workflows")).unwrap();
        std::fs::write(checkout.join(".github/workflows/ci.yml"), CI).unwrap();
        run(&checkout, &["add", "."]);
        run(&checkout, &["commit", "--quiet", "-m", "ci"]);
        // `origin` is read as acme/web, as a GitHub remote would be.
        run(
            &checkout,
            &["remote", "add", "origin", &remote.to_string_lossy()],
        );
        run(&checkout, &["push", "--quiet", "origin", "main"]);
        run(
            &checkout,
            &["config", "remote.origin.url", "git@github.com:acme/web.git"],
        );
        run(&checkout, &["config", "user.name", "t"]);
        run(&checkout, &["config", "user.email", "t@example.com"]);
        // Fetching and ls-remote go to the local remote too.
        run(
            &checkout,
            &[
                "config",
                &format!("url.{}.insteadOf", remote.to_string_lossy()),
                "git@github.com:acme/web.git",
            ],
        );

        let prepared = prepare(
            &checkout.join(".github"),
            "acme/web",
            ".github/workflows/ci.yml",
            "boat",
            "Boat",
        )
        .unwrap();
        assert_eq!(prepared.branch, "relayrunner/benchmark-boat");
        assert_eq!(prepared.base, "main");
        assert_eq!(prepared.sha.len(), 40);
        assert!(
            prepared
                .diff
                .contains("+    branches: [\"relayrunner/benchmark-*\"]")
        );
        // The checkout itself is untouched.
        assert_eq!(
            std::fs::read_to_string(checkout.join(".github/workflows/ci.yml")).unwrap(),
            CI
        );
        let worktree = prepared.worktree.clone();
        let pushed = prepared.push().unwrap();
        let on_remote = git(
            &remote,
            &["rev-parse", "refs/heads/relayrunner/benchmark-boat"],
        )
        .unwrap();
        assert_eq!(on_remote, prepared.sha);
        drop(prepared);
        assert!(!worktree.exists());
        pushed.delete().unwrap();
        assert!(
            git(
                &remote,
                &[
                    "rev-parse",
                    "--verify",
                    "--quiet",
                    "refs/heads/relayrunner/benchmark-boat"
                ]
            )
            .is_err()
        );

        // A branch to merge: the jobs routed, the triggers as they were.
        let route = prepare_route(&checkout, "acme/web", ".github/workflows/ci.yml").unwrap();
        assert_eq!(route.branch, "relayrunner/route-ci");
        assert!(
            !route.diff.contains("relayrunner/benchmark-*"),
            "{}",
            route.diff
        );
        assert!(route.diff.contains("relay.yml@"), "{}", route.diff);
        assert_eq!(
            route.summary,
            "The change sends 2 jobs through a relay: test, comment."
        );
        let pushed = route.push().unwrap();
        assert_eq!(pushed.base, "main");
        drop(route);

        // Elsewhere, it says where to run it.
        let error = prepare(&dir, "acme/web", ".github/workflows/ci.yml", "boat", "Boat")
            .err()
            .unwrap();
        assert!(error.starts_with("To try it on a branch, run this in a checkout of acme/web."));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
