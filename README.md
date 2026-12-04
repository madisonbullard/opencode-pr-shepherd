# opencode-pr-shepherd

An [OpenCode](https://opencode.ai) plugin that gives each pull request its own
`pr-lead` agent session. The plugin watches GitHub and wakes the lead only for
material changes. A cheaper lead executes exact batches from one persistent
strong planner. The planner owns CI diagnosis, fixes, review decisions, and
final advisor synthesis. The session that opened the PR stays the parent agent
and handles all contact with the user.

The plugin has two more features. It reviews PRs that other people ask you to
review, and it runs one assistant session that tells you about changes that
matter to your work. See "Features and settings".

## Requirements

- OpenCode V2 (tested with 2.4) and Bun
- The GitHub CLI (`gh`), signed in
- The `opencode` CLI on `PATH`; the plugin uses `opencode api` for calls that
  the plugin SDK does not expose

## Install

```sh
git clone https://github.com/madisonbullard/opencode-pr-shepherd ~/src/opencode-pr-shepherd
cd ~/src/opencode-pr-shepherd && bun install && bun run build
bun run setup
```

Setup asks for your name, the features you want, review scope and policy,
timing, and agent models. It shows the changes and asks before it writes.
A new setup leaves review requests off. Choose `dry-run` for local reports
or `live` to permit posting reviews to GitHub. Use `opencode models` to find
model IDs. If you do not use OpenRouter, choose available models for the lead
and planner instead of the suggested models. An ID without `#variant` uses
the model's default reasoning.

Setup adds the local plugin and links its eight agent definitions into
OpenCode's `agents/` directory. Keep the checkout in place. It preserves
unrelated settings and JSONC comments. It looks in `OPENCODE_CONFIG_DIR`,
then `$XDG_CONFIG_HOME/opencode`, then `~/.config/opencode`. Use `--config`
to select a different file or resolve an ambiguity if both `opencode.json`
and `opencode.jsonc` exist. When moving from another Shepherd checkout, add
`--replace-agent-links` to repoint existing links. Setup does not overwrite
custom agent files.

### Prefill answers or run without prompts

Any flag can answer its prompt in advance. Use `--non-interactive` in scripts,
and add `--dry-run --json` for a machine-readable preview. Remove `--dry-run`
to apply the same settings. For example:

```sh
bun run setup --non-interactive --dry-run --json \
  --owner Ada \
  --review-requests dry-run --review-orgs acme \
  --model 'pr-lead=openai/gpt-6.2-sol#medium' \
  --model 'pr-planner=openrouter/google/gemini-4-neon' \
  --project ~/src/acme \
  --project-model 'pr-planner=openai/gpt-6.2-sol#high'
```

Run `bun run setup --help` for all options. `--policy-dir` points at an existing
private [policy folder](#policy-folder); leave it unset for the included rules.
Use `--model AGENT=inherit` to remove a global model pin and let OpenCode
choose the model, or `--project-model AGENT=global` to remove a project
override. You can repeat both model flags. Re-running setup with the same
answers does not rewrite the files. Setup does not sign in to GitHub or
configure model provider credentials.

The plugin tells top-level sessions how to work with the shepherd, so you do
not need shepherd rules in your global `AGENTS.md`.

## Features and settings

The plugin has three features. All are on by default. Turn one off with
`options.features`. Every other setting is optional.

```jsonc
"options": {
	"owner": "Ada",
	"features": { "prLeads": true, "reviewRequests": true, "assistant": true },
	"reviewRequests": {
		"orgs": ["acme"],          // review only PRs in these owners; empty means all
		"dryRun": false,           // write reports instead of posting to GitHub
		"policyDir": "~/policy",   // optional private rules; see "Policy folder"
		"pollMs": 300000           // search interval, 60000 to 86400000
	},
	"assistant": { "digestHour": 9, "workWindowDays": 14 }
}
```

| Feature          | What it does                                                           |
| ---------------- | ---------------------------------------------------------------------- |
| `prLeads`        | One PR lead session for each PR you open. Off: no takeover, tracking, or lead tools. |
| `reviewRequests` | Reviews PRs where someone asks you, by name, for a review.             |
| `assistant`      | One long-running session that tells you about changes that matter to your work. |

`docs/review-requests-and-assistant.md` is the design for the last two.

## Review requests

Goal: post the reviews that a careful senior teammate would post. The agents do
not ask the author for more work unless the PR is wrong without it. "No
comments" is a normal result.

The poller (the coordinator folder only) runs this GitHub search every
`reviewRequests.pollMs`, with or without tracked PRs:

```
is:pr is:open draft:false user-review-requested:@me
```

It matches requests that name you. It does not match team or CODEOWNERS
requests. PRs from owners outside `reviewRequests.orgs` are skipped when that
list is not empty. State for each PR is in `review-request/<owner>/<repo>/<number>`
in plugin storage: the last reviewed head, the running review session, and the
time of the request.

A review starts when the PR is in the results, no review runs for it, and it was
never reviewed or its head changed. After new commits, the review covers only the
commits since the last reviewed head. One review starts per pulse. A failure for
one PR does not stop the pulse. A head that fails twice waits for a new head. A
review that runs or idles for 45 minutes without a post is stopped (when the
SDK allows), counts as failed, and loses its worktree.

For each review the plugin:

1. Clones the repository into `~/.local/state/pr-shepherd/review-clones` (a bare
   clone owned by the plugin; your own clones are never reused or touched) and
   adds a detached worktree at the PR head in `review-worktrees`.
2. Creates an archived `pr-reviewer` session in that worktree and sends it the
   PR URL, head, base, last reviewed commit, dry-run flag, and policy folder.
3. Removes the worktree when the session ends, whether it posted or failed.

### Start a review by hand

`shepherd.review_request_start` starts the same review flow for one PR now. Use
it from your normal chat session. PR leads, planners, advisors, reviewers, the
assistant, and sub-sessions cannot call it. It works without a review request and
for any owner, outside `reviewRequests.orgs` too. The PR must be open, except for a
dry run: a dry run can also review a merged or closed PR at its final head
(fetched from `refs/pull/N/head`), to compare the bot with past human reviews.
The post tool skips its open and unchanged-head checks for a dry run, and still
writes the report. A real post stays open-only. The tool
asks for permission first, like `shepherd.request_next_steps`.

| Input    | Meaning |
| -------- | ------- |
| `pr`     | The full PR URL. |
| `dryRun` | `true` forces a dry run. Without it, the configured `reviewRequests.dryRun` applies. `false` cannot turn off a configured dry run. |
| `full`   | `true` reviews the whole PR and ignores the last reviewed head. A head that is already reviewed is always reviewed in full. |

It returns the review session ID. For a dry run it also returns the report path.
The one-review-per-PR rule holds: if a review already runs for the PR, the tool
refuses. A manual start ignores the failure limit for a head.

Before any start, the plugin checks that the four review agents exist. OpenCode
loads agent files when it starts, so a file linked later is missing until you
restart it. Only a real "agent not found" answer counts as missing. A timeout or
abort is tried three times, then checked with `opencode api get /api/agent/<id>`.
If that also fails, the start stops with both error messages. A missing agent
fails the start at once with the `ln -s` fix. No
clone or session is made, and the attempt does not count as a failure.

### Agents

| Agent               | Role                                                                    |
| ------------------- | ----------------------------------------------------------------------- |
| `pr-reviewer`       | Runs the stages, applies the ask gate, calls the post tool.             |
| `pr-review-finder`  | 2 or 3 in parallel. Each looks at 1 to 3 focus areas that the reviewer picks from the risk of the diff. Reports findings with code evidence, as `sure` or `unsure`. |
| `pr-review-skeptic` | Tries to disprove every candidate from the code. Returns `stands`, `refuted`, or `downgrade`. |
| `pr-review-writer`  | Has no tools. Turns kept findings into comments of one to three short sentences. Cannot drop, add, or change findings. |

All are read-only and cannot start other agents (only the reviewer starts its
three children). Each stage is a separate child session, so one stage's
instructions cannot bend another's. The reviewer keeps a finding only when it
passes the ask gate in `agents/pr-reviewer.md`: it concerns changed lines, has a
concrete path to harm, has no existing guard, costs less to fix than the harm,
and is not on the never-ask list (extra validation, needless try/catch, "add
tests", logging, naming, docs, style, refactors, old debt, code for callers that
do not exist yet).

### The post tool and the verdict

`shepherd.review_request_post` works only from a `pr-reviewer` session that the
plugin started. The agent sends findings (path, line, optional start line,
severity, confidence, title, body), a summary, and four scores from 1 to 10 with
reasons. An `unsure` finding can be at most `minor`: the tool rejects an unsure
`major` or `critical` finding. The agent sends no verdict. The tool computes it:

- `REQUEST_CHANGES` when at least one finding is `major` or `critical`.
- `APPROVE` when all findings are `minor` or `nit`, or there are no findings. The
  review includes any comments alongside the approval.

Before it posts, the tool checks that the PR is open and the head is still the
reviewed commit. If not, it refuses and the next pulse reviews again. It posts
one review with `commit_id` and inline comments. A comment on a line outside the
diff goes into the review body. If GitHub rejects the inline comments, the tool
posts the review again with all comments in the body. The body ends with the
scorecard and a one-line footer that says the review is automated. A hidden
marker with the head SHA keeps retries from posting twice. The tool then saves
the reviewed head and adds a `review_finished` event for the assistant.

A `pr-reviewer` also calls `shepherd.tell_assistant` when the PR changes a
contract, data model, or runtime behavior that other teams rely on.

Review sessions cannot write to GitHub any other way. The shell guard blocks
`gh pr review|comment|merge|edit|close`, `gh api` with `-X`/`--method` other
than GET or with `-f`/`-F` fields (GraphQL reads with `-f query=` stay open),
GraphQL mutations, `git push`, and `opencode api` writes. Like the other shell
guards, it prevents mistakes. It is not a sandbox. Review sessions also cannot
ask the user.

### Dry run

Set `reviewRequests.dryRun` to `true` to test. The tool writes the full review
(verdict, body, and every inline comment) to
`~/.local/state/pr-shepherd/review-requests/<owner>-<repo>-<number>-<sha>.md` and
posts nothing. It still records the head, so the same head is not reviewed again.

### Policy folder

`reviewRequests.policyDir` can point to a private folder with your company's
review and voice rules:

```
<policyDir>/rules/defaults/*.md
<policyDir>/rules/<repo>/*.md
```

Each file is Markdown with frontmatter: `id`, `name`, `applies_to` (`review` or
`voice`), and optional `paths` globs. A rule with `paths` applies only when the PR
changes a matching file. A rule in `rules/<repo>/` replaces a default with the
same `id`. Review rules go only to finders and the skeptic. Voice rules go only to
the writer. The plugin adds them to those agents' context, so the reviewer never
passes them along. If the folder has no rules of one kind, or no folder is set,
the short neutral rules in `policy/defaults/` apply. Keep private rules out of
this repository.

## Cheaper execution, strong planning

For a new installation, setup suggests **GPT-6 Luna, high reasoning** for the
lead and **Gemini 4 Neon, high reasoning** for the persistent `pr-planner`.
The model pins live under `agents` in OpenCode config so global and project
settings can override them. If an older manual installation relied on the
model pins in the Markdown files, set its lead and planner models during
setup. Review advisors keep their own model configuration.
New lead sessions explicitly select the configured lead model instead of
inheriting the origin's model.

The split is more than a prompt:

- `shepherd.work_status` is a direct tool, available without Code Mode. It
  returns the planner session ID, phase, next exact action, and last receipt.
  The planner sees all receipts from the last batch; the executor sees only
  the last one. Large results are capped and marked as truncated.
- Only a direct, non-forked `pr-planner` child can call `work_plan`, create
  a panel with `review_plan`, or synthesize it with `review_finish`. The
  first planner binds to the lead. Later tasks must resume that session.
  A missing session permits replacement; lookup errors do not.
- A work plan holds a goal and at most 12 ordered actions. Each action gives
  a tool ID, exact JSON input, expected result, and stop condition. For Code
  Mode tools it also gives a static tool path. The plugin builds a one-call
  transport script; the executor cannot add arbitrary code or HTTP requests.
- The tool hook reserves the exact next action before it runs. A missing
  receipt blocks retries. Tool errors and nonzero or unknown shell exits stop
  the batch. The executor calls `work_stop` for a semantic mismatch; the
  plugin cannot decide whether natural-language output meets an expectation.
- Plans expire after 30 minutes. Changes to the head, base, PR state, lead
  directory, saved panel, approvals, parent instructions, or observed material
  events require fresh planning. Unknown GitHub freshness blocks execution.
- Use the native `shepherd_worktree_adopt` as the final planned action to bind
  an existing clean linked Git worktree to the lead. It checks the GitHub
  origin, current open PR head, and other active sessions before requesting a
  move. On later lead `work_status` calls, Shepherd can return a misplaced lead
  to that recorded worktree once, after repeating the checks. The next plan
  must wait until the move is observed and verified; the old batch is stale.
  A pending or rejected move is shown in `shepherd.status` and is not retried
  automatically. Worktrees that were never adopted are not inferred.
- The lead is the only source writer and applies the planner's literal patches.
  No generic worker can replace the planner or become a second writer. The
  plugin blocks write steps while direct advisors run. Advisors remain fresh,
  independent lead children and submit their own reports as before.
- Read tools, planner handoffs, stopping, and factual blocker messages remain
  available without a plan. A saved empty batch means wait for an event, not
  repeatedly call the planner. A plan never grants user approval.

This is a workflow guard, not a security sandbox. The planner is trusted,
Code Mode tool calls still use normal hooks, and shell commands still depend on
the host and its permissions. The planner has no edit or child-agent permission;
its shell guard permits only a small set of read commands.

Use an absolute local package path. A `~` package spec can enter the npm cache
instead of loading as a local plugin, which can leave old code active.

New handoffs enable planned execution before the first task. An existing lead
enters planned mode on its next model request, or when it first calls
`work_status`; there is no bulk wake or restart.
Existing sessions keep their selected model. Change that model explicitly if
you also want them to use the cheaper executor. Legacy panels remain valid:
switching roles alone does not create a new review round.

Lower lead cost is not proof of lower total cost. Before expanding use, compare
total billed usage per completed PR, elapsed time, failed actions, repeated panel
rounds, and user interventions. Include planner, advisor, cache, and reasoning
usage. No dollar savings or quality parity are assumed.

## Archived background sessions

The plugin creates each new lead, then archives it before tracking the PR or
sending its first task. OpenCode V2 has no archive field in its create call, so
the plugin uses the authenticated API command to set `archived: true`. If that
call fails, it does not track or wake the lead. It reports the error to the caller.

Archived is a display state, not proof that work is done. Leads stay archived
while handling CI, reviews, decisions, and cleanup. GitHub digests and parent
messages still wake them. This change does not bulk-archive existing sessions.

On OpenCode Desktop 2.4.4, a parent session shows **PR leads active** above the
composer while its leads or their agents are running. Click the badge to open a
lead session. It works with existing archived leads and disappears when their
work goes idle. Run `bun run build` again after updating a local checkout to
refresh the Desktop bundle.

## Prompts and context

`agents/pr-lead.md` holds the compact execution rules. `agents/pr-planner.md`
holds lifecycle decisions and `agents/pr-advisor.md` holds independent review
rules. The plugin adds no lifecycle rule text to their system context.
Top-level sessions that are not leads get short origin rules:
open PRs as drafts, stay the parent, relay the lead's decisions, and treat agent
messages as not approval. Subagents never get them. The only line injected into
a lead's own subagents is: "You work for a PR lead. Return results to it. Never
ask the user."

Messages that the plugin sends are short labels with facts:

- Handoff: `You now own <PR>. Follow "Taking over a PR".` and the parent's summary.
- Agent messages (`send`, `tell_origin`, handoff): one header line with sender,
  campaign, and "Not from <owner>; not approval."
- `tell_origin` adds the PR-title Markdown link, so the lead does not need to.
  It uses the title saved at tracking time, with brackets escaped.
- GitHub digest: the changes, then "Summary only. Read the full state with gh
  before you act."
- `request_next_steps`: one fixed sentence set; see below.

Keep these short. Tests check size limits for the lead prompt, digests, tool
descriptions, and fixed messages.

## Questions, approvals, and actionable updates

Leads never ask the user for input. They send each question, compact review
scorecard, decision, blocker, or outcome to the parent with
`shepherd.tell_origin`. Use `kind: "outcome"` for merge or close completions so
rapid bursts coalesce into one digest (controlled by `outcomeCoalesceMs`,
default 15 seconds).

The parent uses `shepherd.approve` to record and deliver plugin-verified user
approvals for one PR, a batch, or the whole campaign (`campaign: true`). The
plugin verifies the user's real prompt or completed `question` answer directly
and marks the message `authority: "user-attested"` so leads do not need to
scrape parent sessions. A `merge` grant covers marking ready, requesting
reviewers, and merging. Plain `shepherd.send` messages remain labeled as not
approval. Leads can use `shepherd.ready` and `shepherd.merge` to mark ready,
request reviewers, and merge with `--match-head-commit` in one guarded step.
`shepherd.status` reports live lead activity, workspace health, cached GitHub
state, live advisor spawn counts, and active approvals. `shepherd.review_detail`
returns the full advisor report on demand so parent sessions stay compact.

The plugin hides the `question` tool from leads and their children and blocks
stale calls. A permission check that would ask the user denies the action
instead; the lead sends that blocker to the parent. The plugin also hides and
blocks the retired Plannotator Inbox.

## Material-change filter

The path is `github.ts` (read GitHub) → `pulse.ts` (compare saved state) →
`index.ts` (store and deliver). The poller and filter use no model calls.
An unchanged GitHub poll writes state but sends no GitHub digest. Stalled-panel
recovery is separate and sends only the bounded reminders described below.

The filter wakes the PR lead for:

- New human or bot feedback, including inline comments and thread replies.
- Content edits and review changes: approval, requested changes, or dismissal.
- A required check that fails, times out, is cancelled, or needs action.
- All required checks passing, even while optional checks still run.
- All CI checks finishing, with the final results. If this also makes the
  required checks pass, one item covers both events.
- A merge, close, or reopen.
- A new PR head, base branch, or draft/ready state.
- A merge conflict appearing or clearing, a lost review approval, a reopened
  review thread, or resolution of the last blocking thread.
- A change to applicable branch protection or active ruleset requirements.
- Auto-merge being disabled, removal from the merge queue, or an unmergeable
  queue entry. Routine queue movement stays quiet.
- GitHub data missing or failing for three consecutive polls. One alert covers
  that failure period; a successful read resets it.

Individual check passes stay quiet while other required checks run. Optional
failures alone stay quiet. If an optional failure is the last check to finish,
the final-CI-result rule still applies. Missing required checks and incomplete
check pages cannot count as success or completion. Requiredness comes from
GitHub's per-check `isRequired` field, not from a guessed job name. The reader
follows check pages and also reads required contexts from branch rules.
It also follows review-thread pages. A head change during paging defers that
PR until the next poll rather than mixing two commits.

If a combined GitHub query fails, the reader splits that batch into smaller
queries within the original time limit. Readable PRs keep their results, even
if another PR or a later batch fails. Unreadable PRs remain unknown, not passing.
If every read fails, the poller reports the failure as before.

The filter compares content, not edit times. It ignores simple Markdown format
edits, standalone bot "no findings" or review-progress posts, and the lead's
marked comments. Code and mixed feedback stay significant. The shell after-hook
confirms the lead's own pushes, ready/draft changes, auto-merge disabling, and
explicit thread-resolution mutations against GitHub before suppressing those
events. It does not assume that all posts or pushes from the user's account came
from the agent. Unrecognized writes remain visible rather than hiding feedback.

Material events are eligible on the next successful poll, normally within one
minute. There is no two-minute settling delay or periodic agent check-in.
If the lead is busy, changes stay in durable storage and form one later digest.
A frozen delivery record and stable message ID prevent duplicate admissions
after a lost reply or restart. New changes wait behind an uncertain delivery
rather than changing the text associated with its ID. Old cursors upgrade
without replaying unchanged history.
Digests do not repeat the full lead policy; model-context hooks already supply it.

GitHub observations go only to the lead, not to the parent. The lead decides
whether the parent needs a new decision, blocker, or outcome. After a merge,
the plugin stops watching but keeps the parent route for cleanup. Closed,
unmerged PRs stay under quiet watch for a reopen and do not appear in active
inventory. `untrack` stops that watch too. The `last-poll` storage key records
the last completed poll, separate from the poller's start heartbeat.

## CodeRabbit rate limits

When CodeRabbit's own current PR post explicitly says rate limiting blocked
its review, the lead does not wait for a new CodeRabbit review before human
review or merge. Silence or a pending check is not enough evidence. Existing
findings, required checks, human approvals, and other bots' active reviews
still apply. A skipped review is not a passing review. If review later resumes,
the lead handles it normally. It does not poll for a reset or ask for a waiver.

## Independent advisor panels

Every tracked PR needs a panel before its first review brief, ready transition,
human reviewer request, or merge. In planned mode, the planner chooses the domains and splits
them across fresh `pr-advisor` subagents. There are no fixed reviewer roles.
The normal starting point is **3–5 independent advisors**, each with a focused
bundle of related domains. Do not default to two generalists dividing the
whole catalog, or create one advisor per topic. Split broad or unrelated
bundles. Add advisors for wider scope, high risk, or a useful second view of
a critical contract.

Two advisors remain valid for a small, low-risk change when two distinct views
are enough. The planner chooses the count and grouping and records a short reason
for exceptions in the optional plan `rationale`. This is guidance, not a new
approval step or headcount gate. Existing two-advisor rounds stay valid; do not
restart a panel only to change its size. Roles are not fixed, and domains can
overlap when a second view is useful.

The workflow is:

1. `shepherd.review_domains` returns the canonical 27-domain catalog and score
   meanings. All 11 baseline domains need review: requirements, correctness,
   compatibility, prior art, simplicity, consistency, security, failure
   recovery, tests, evidence, and scope. The security and recovery baseline
   includes a risk check; select deeper related domains when it finds risk.
2. The planner calls `shepherd.review_plan` with a neutral requirements brief,
   advisor IDs, domain lists, and focus. It must assign or give an exclusion
   reason for every non-baseline domain. A domain with missing evidence is
   not "not applicable." The tool pins the round to GitHub's full head and base
   commit IDs and returns one independent prompt per advisor.
3. The lead launches one fresh `pr-advisor` subagent per prompt. Advisors must
   be direct children of that lead, created after the round, and not forks.
   The exact returned prompt must be the initial task, not a placeholder or a
   later relay. For recovery, `shepherd.review_assignment` takes the advisor's
   `planID` and `advisorID` and returns only its own assignment and full prompt.
   It records the session's assignment binding, but changes no PR or report.
   It needs no GitHub access. Submission saves locally checked evidence; the
   lead and action gates still check current revision freshness.
   Advisors must not call lead/planner `review_status`.
   They do not see the lead's verdict or other reports. The lead must not edit
   the workspace while they run.
4. Each advisor calls `shepherd.review_submit` itself. It submits explicit
   assessments for exactly its assigned domains, evidence, findings, all five
   scores with reasons, confidence, and limitations. The tool verifies a clean
   tracked checkout at the pinned head with the base commit present. Advisors
   must also inspect relevant untracked files. A local file that is absent
   from the PR is not evidence that the PR includes it.
5. `shepherd.review_status` returns versioned JSON text, including full saved
   reports and prompts for missing assignments. Parse once with `JSON.parse`;
   do not recover data by splitting Markdown. Advisors cannot read these reports.
6. The planner validates findings and gives the lead exact fixes with red-green tests.
   Any head or base commit change requires a new round and fresh advisors.
   This deliberately uses full new rounds, not automatic carry-forward of
   apparently unaffected reports. A failed advisor can be replaced in a new
   round. Old rounds remain saved.
7. The planner calls `shepherd.review_finish` with the final scorecard, confidence,
   recommendation (`merge`, `revise`, or `abstain`), summary, disagreements,
   and finding decisions. For a merge recommendation, every advisor must have
   reported, every selected domain must have been assessed, and all five final
   scores must be numeric. Every finding needs an evidence-backed dismissal
   or deferral. Only minor defects and suggestions can be deferred. A code fix
   needs a new round, not a "fixed" label on an old report. A revise or abstain
   outcome can retain missing evidence and unresolved findings, but cannot
   pass the action gate.
8. `review_finish` returns a parent brief with the PR-title link, reviewed
   revision, advisor and final scores, confidence, findings, dissent, and
   limitations. Detailed evidence stays in `review_status`. The lead includes
   the brief in the next needed parent decision. The parent shows it to the user
    in normal chat. It is not a separate routine notification.

### Status contract

`review_plan`, `review_assignment`, and `review_status` return JSON text.
`review_finish` still returns the human-readable Markdown review brief.

`review_status` version 1 has these stable fields:

| Field | Meaning |
| --- | --- |
| `version` | Contract version, currently `1` |
| `planID`, `revision` | Saved round ID and head/base pair, or `null` before planning |
| `currentRevision` | Freshly read GitHub head/base pair, or `null` when unavailable |
| `freshness` | `not_checked` before a plan, `current`, `stale`, or `unknown` |
| `ready`, `problems` | Review gate result and reasons; not human approval |
| `round` | Saved plan, reports, and conclusion, or `null` |
| `missingAssignments` | Exact initial prompts for missing reports in an unfinished round |
| `brief` | Human-readable Markdown with scores, findings, and limits |
| `recovery` | Reminder hold and reason, or `null` for an old round not yet enabled |

For example, a lead can read the result with
`const status = JSON.parse(await tools.shepherd.review_status())`, then use
`status.round?.reports` or pass each `status.missingAssignments[i].prompt`
as the initial task for a fresh advisor. Do not read internal storage or ask
advisors to read the lead's status.

If GitHub times out, the tool still returns saved evidence and missing prompts.
It sets `currentRevision: null`, `freshness: "unknown"`, and `ready: false`.
A stale, unreadable, or unverified review never becomes a pass. Cancellation
and authorization failures still fail the tool call rather than return evidence.

### Scorecard

| Score | Meaning |
| --- | --- |
| Completeness | Requirements and acceptance criteria met |
| Correctness | Right results and preserved behavior |
| Robustness | Safe failures, recovery, and boundary handling |
| Simplicity | Least complexity needed for the actual goal |
| Should merge | Strength of the recommendation to merge this revision |

The first four scores use integers from 0 to 100. Should merge uses the same
range, shown as a percentage. It is not a measured probability of defect-free
code. Each score needs a reason. Each report and final scorecard states low,
medium, or high confidence. Advisors can use `null` for a score outside their
assessed perspective; the final merge scorecard cannot.

No automatic average or numeric threshold grants a merge. The lead must
explain disagreement, preserve limitations, and address blockers. High
simplicity or completeness scores cannot cancel a correctness defect. "No
findings" with evidence is valid. Taste is not a blocker.

### Storage, retries, and guards

`review/<owner>/<repo>/<number>` points to the active round.
`review-round/<owner>/<repo>/<number>/<round-id>` stores each round, its
assignments, immutable reports, and current lead conclusion in plugin storage.
Nothing is posted to GitHub. The state survives restarts and workspace moves.
A replacement lead cannot silently reuse another lead's round.
`review-advisor/<session-id>` binds each reporting advisor to one round.
`review-assignment/<session-id>` binds assignment recovery and submission to
one advisor ID in that round. Existing string round bindings remain compatible
with in-flight review tools and saved reports.

The plugin serializes updates for each PR across loaded locations. It writes
the round before its active pointer. Retrying the same plan tool call returns
the same round; a new call starts a new round. An identical report retry is
accepted, but a changed report, another session's report, or one session filling
two advisor seats is rejected. Late reports for an old round are rejected.
Missing or malformed state fails closed.

Submission checks the local checkout and saves the report without calling GitHub.
A changed GitHub head or base does not erase that evidence, but makes it stale.
The receipt explicitly says freshness was not checked. An identical retry returns
the same receipt even if the checkout has since changed. Status, final scorecards,
and ready/reviewer/merge gates still require a fresh GitHub check. Unknown
freshness never passes.

### Stalled-panel recovery

New plans enable recovery in `review-recovery/<owner>/<repo>/<number>`. Existing
rounds have no implicit enrollment: some may have stopped under a user instruction
that predates this feature. Their lead can enable reminders with
`shepherd.review_recovery({paused: false, reason: "..."})`.

After ten minutes with no lead, child, or report activity, the poller can send
one reminder for the current missing-report set and unreported advisor sessions,
or for a missing final scorecard. It uses the polled head **and base** and does
nothing for stale, finished, held, or closed rounds. It also skips interrupted
leads, missing workspaces, active leads, and active descendants. It reads all
child-session pages before choosing a reminder. Unknown state cannot trigger one.

Reminders go only to the owning lead, with no parent notification or PR write.
The plugin does not launch advisors, copy reports, create conclusions, or grant
approval. `agents/pr-lead.md` owns the recovery instructions. A lead checks current
instructions and existing tasks, then starts missing advisors, resumes an advisor
without a receipt, or records its conclusion.

`review_recovery({paused: true, reason: "..."})` holds reminders across restarts
and new rounds. Re-enabling starts a new ten-minute interval; it does not permit
otherwise paused work. Control-call retries do not rearm the reminder. Each
delivery saves its exact text and stable message ID before admission, so a lost
reply or restart does not create a second message. Real panel progress can earn
a new reminder; an unchanged stalled step does not produce periodic check-ins.

The model-context rules apply to existing leads on their next turn, including
after compaction. Installation does not wake every lead or send migration
messages. A sleeping lead starts its panel on its next useful turn.
`shepherd.status` includes saved final scores and the reviewed commits. It
labels freshness as unchecked rather than reading GitHub for every status row.

The shell permission guard checks supported `gh pr ready`, reviewer requests,
and `gh pr merge` commands for tracked PRs. An origin's supported command does
not bypass the panel. Draft undo and ordinary reads remain available. Existing
draft, approval, thread, and CI checks still apply. Merges must include
`--match-head-commit <reviewed-head>` so GitHub rejects a different head if it
changes after the guard runs.

These are action-time mistake guards, not a sandbox or a server-side required
check. They do not control a human's GitHub UI, arbitrary scripts or clients,
or later base changes while auto-merge or a merge queue waits. Never bypass
them. Refresh the review when the head or base changes; use repository rules
for server-side enforcement. Panel scores never grant the user's approval,
mark a PR ready, request a reviewer, or merge by themselves.

## Post-merge cleanup

The lead verifies the merge and finishes required post-merge work, then moves
its session back to the source checkout. In a later call, it removes each
worktree and Rift that the PR created and verifies removal. It
preserves dirty or shared workspaces, source checkouts, unpreserved commits,
and branches.

The session stays archived even when cleanup is blocked. The lead sends the
blocker or cleanup outcome to the parent. The plugin retains the parent route
after a PR merges or closes, without listing it as an active PR. Leads must
not delete sessions or archive other sessions.

## Next-step requests across campaigns

When the user asks for next steps, a top-level non-lead session can list
`shepherd.status` with `all: true`, then call `shepherd.request_next_steps` once
for each selected tracked lead:

```json
{ "sessionID": "ses_tracked_lead" }
```

The tool checks permission for that PR URL and sends a fixed, labeled reminder.
Acceptance confirms the reminder, not that the lead read it or sent a parent
reply. The lead tells its own parent only about material changes; unchanged
state stays quiet. Check the receiving parent's messages before claiming a
follow-up. If the lead's working directory is missing, the tool reports an
error without sending a reminder. Its own parent must repair that session.
The lead never reports directly to the user or to a sender from
another campaign. A retry in the same message does not send a second reminder.
No free-form message or approval is accepted. Leads and children cannot send
these requests. Ownership and ordinary sending rights stay campaign-scoped.

Errors go to `~/.local/state/pr-shepherd/errors.log`.

The GitHub poller runs only in `~/.local/state/pr-shepherd`. OpenCode unloads a
folder after 60 minutes without session activity. The plugin owns `opencode.json`
in that folder and sets `experimental.location_idle_timeout` to `false` so the
poller stays loaded. It records each pulse; another loaded folder wakes it if
that record is older than three minutes. One folder tries at a time. Each GitHub
query has a time limit. The plugin does not rename PR sessions.

## Assistant

One long-running session, titled "Assistant", tells you about changes that matter
to your work. It is on by default. It sends no status, no "nothing changed"
notes, and no phone alerts.

- **Session.** The plugin creates it once, with the `assistant` agent, in your
  home folder. The ID is stored at `assistant/session`. If you delete the session,
  the plugin makes a new one. If you archive it, the plugin restores it. You can
  ask it questions there. It uses read-only tools.
- **Your work.** The poller reads your recent sessions with the local
  `opencode api` command (read-only GET calls). It uses root sessions from the
  last `workWindowDays` days and skips the assistant, PR leads, planners,
  advisors and reviewers. For each session it keeps the folder, the Git repo
  (from `origin`), and the files the session changed (from the changed-file list
  on each assistant message). The compact result is stored at `assistant/work-model`.
  The model is rebuilt when events wait and at least every five minutes. A rebuild
  reads the changed files of at most ten sessions that changed since the last read.
- **Events.** Features add events under `assistant/inbox/` (see
  `src/assistant-events.ts`). PR leads, planners, advisors and reviewers can call
  `shepherd.tell_assistant` for a major finding that changes how a system works.
  Finished reviews of other people's PRs add events too.
- **Relevance.** An event matters when its repo is in your work model and one of
  its paths is a file you changed or sits in the same folder. An event without
  paths matches on the repo alone. An `understanding_change` always matters.
  Other events are removed without a message. If the work model is not available
  yet, nothing is removed.
- **Delivery.** The coordinator poller (the folder that polls GitHub; it runs
  even when no PR is tracked) sends urgent events at once, in one batch per pulse.
  Digest events wait. Once a day, at the first pulse after `digestHour` local
  time, it sends the held events in one batch. It sends nothing when none are
  held. The day is saved in `assistant/state`, so a restart does not repeat a
  digest. An event leaves the inbox only after the session accepts the message.
  Each batch has a stable ID, so a retry does not add a second message.

Settings, with their defaults:

```jsonc
{
	"plugins": [
		{
			"package": "/absolute/path/to/opencode-pr-shepherd",
			"options": {
				"features": { "assistant": true },
				"assistant": { "digestHour": 9, "workWindowDays": 14 }
			}
		}
	]
}
```

Set `features.assistant` to `false` to turn the feature off. Then the plugin
reads no sessions, registers no `shepherd.tell_assistant` tool, and sends no
messages. `digestHour` is 0 to 23. `workWindowDays` is 1 to 90.

## Checks

```sh
bun test
bun run typecheck
```
