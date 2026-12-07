# Review requests and the assistant

Two features join the PR lead feature. All three are on by default. Turn one off
with `options.features` (see `src/settings.ts`).

| Feature          | What it does                                                          |
| ---------------- | --------------------------------------------------------------------- |
| `prLeads`        | The existing shepherd: one PR lead session for each PR you open.      |
| `reviewRequests` | Reviews PRs where someone asks the owner, by name, for a review.     |
| `assistant`      | One long-running session that tells the owner about changes that matter to their work. |

Features talk to the assistant only through `src/assistant-events.ts`. A producer
appends an `AssistantEvent`. The assistant feature reads, delivers and removes it.

## Review requests

### Goal

Post reviews that a careful senior teammate would post. The main rule: do not ask
the author for more work unless the PR is wrong without it. "No comments" is a
normal, common result.

### Trigger

- The poller (coordinator instance only) runs a GitHub search every
  `reviewRequests.pollMs`: `is:pr is:open draft:false user-review-requested:@me`.
  This matches only requests that name the owner, not team or CODEOWNERS requests.
- Skip owners not in `reviewRequests.orgs` (when the list is not empty).
- State per PR in plugin storage under `review-request/<key>`: last reviewed head
  SHA, the session ID of a running review, and the time of the request.
- Start a review when the PR is in the search results and no review is running and
  (it was never reviewed, or the head changed since the last review). A re-request
  after new commits reviews only the commits since the last reviewed head.
- Start at most one review per pulse. Others wait for the next pulse.
- A search or session failure for one PR must not stop the pulse.

### Review session

Each review is a new archived session with the `pr-reviewer` agent, in a new
detached Git worktree at the PR head (read-only work). The prompt gives the PR URL,
head SHA, base SHA, the last reviewed SHA (or none), and the policy folder path.

The `pr-reviewer` runs these stages. Each stage is a separate child session so one
stage's instructions cannot bend another's.

1. **Find.** 2 or 3 independent `pr-review-finder` children. The reviewer gives each
   1 to 3 focus areas chosen from the risk of this diff (for example data integrity
   for a migration, concurrency for a worker). There is no required list of areas.
   Finders report only findings with code evidence: file and line they read, what
   goes wrong, and to whom. Each finding is `sure` (the code shows the problem and
   its effect) or `unsure` (it depends on something the finder cannot see). Any
   concern a finder mentions must be a finding or a dismissed concern with a reason.
2. **Refute.** One `pr-review-skeptic` child gets every candidate and tries to
   disprove each from the code: existing guards, types, callers, framework
   defaults, the PR description. It returns `stands`, `refuted` or `downgrade`
   for each, with evidence.
3. **Ask gate.** The reviewer keeps a finding only when all are true:
   - It is about lines this PR changed (or a break those lines cause elsewhere).
   - There is a concrete path to a wrong result, data loss, a security hole, a
     broken contract, or the PR not doing what it says. "Could", "might" or
     "in the future" is not a path.
   - No existing guard already covers it.
   - The fix costs less than the harm.
   - It is not one of these: more validation of input that is already checked,
     try/catch or null checks on paths that cannot fail, "add tests", "add
     logging or metrics", naming, docs, style, refactors, old debt the PR did not
     touch, or callers that do not exist yet.
   Merge findings with the same root cause. Drop findings that a person or another
   bot already raised in an open thread on this PR.
4. **Write.** One `pr-review-writer` child with no tools gets the kept findings
   (possibly empty), the verdict direction, and the voice rules. It writes the
   short review summary and each inline comment in natural teammate voice. Sure
   findings are stated, unsure findings are asked as real questions. It cannot
   drop, add, or change findings or severity.
5. **Post.** The reviewer calls `shepherd.review_request_post`.

### Verdict rules (enforced by `shepherd.review_request_post`, not by the prompt)

- `REQUEST_CHANGES` only when at least one kept finding is `sure` with severity
  `major` or `critical`.
- `COMMENT` when every kept finding is either `unsure` or below `major`.
- `APPROVE` when no finding is kept.
- Before posting, the tool checks the PR head is still the reviewed SHA and the
  PR is still open. Otherwise it refuses, and the next pulse reviews again.
- The GitHub review body ends with a short `_AI-assisted review_` footer. The
  1-to-10 scorecard is kept in local dry-run reports only.
- In `dryRun` mode the tool writes the full review (body, comments, verdict) to
  `~/.local/state/pr-shepherd/review-requests/<owner>-<repo>-<number>-<sha>.md`
  and posts nothing.
- The tool records the reviewed head in storage and appends an assistant event
  (`kind: review_finished`, urgency `digest`, with changed paths).
- The `pr-reviewer` agent may not write to GitHub any other way.

### Policy folder

When `reviewRequests.policyDir` is set, it holds Markdown rules with frontmatter
`id`, `name`, `applies_to` (`review` or `voice`) and optional `paths` globs, in
`rules/defaults/` and `rules/<repo>/`. Review rules go only to finders and the
skeptic. Voice rules go only to the writer. The repo ships short neutral defaults
for when the folder is missing.

## Assistant

### Goal

Keep the owner's picture of the platform correct. Message the owner only when a
change would alter how they think a system works, or touches code they worked on
recently. Never send status or no-change messages.

### Session

One long-running, unarchived session titled "Assistant", with the `assistant`
agent, in the owner's home folder. Its ID is stored at `assistant/session`. If it
is gone, create a new one. All messages to the owner appear there.

### Inputs

- Assistant events from the inbox (`assistant/inbox/`).
- A work model rebuilt each pulse from recent OpenCode sessions (last
  `assistant.workWindowDays` days): session titles, folders, Git repos, and the
  files they changed. Store a compact summary at `assistant/work-model`.
- PR leads, planners and reviewers can call `shepherd.tell_assistant` to report a
  major finding that changes how a system works. The tool appends an event.

### Delivery

- On each pulse, take new inbox events. Mark each relevant when its repo and paths
  overlap the work model, or when its kind is `understanding_change`.
- Urgent relevant events go to the assistant session at once, in one batch.
  The assistant decides what to tell the owner and says it in a few plain sentences.
- A finished GitHub review always produces a notice, in this format: a bold title
  `**<VERDICT> · <N> findings · <PR link>**`, a `Session: ses_...` line with the
  session ID only (no `opencode://` link), then short bullets for findings or
  notes the owner needs. Skip anything the owner can read in the PR. Add a
  `Recommended:` bullet only when there is a follow-up worth naming.
- Each other item the assistant passes along ends with `Recommended: <action>`.
  Doing nothing is valid: write `Recommended: none, the lead owns this` when a PR
  lead or another session is already handling it. Name a next step only when it
  may fall between sessions and nobody may pick it up (a rollout order, a
  follow-up PR, a dependent repo needing the same fix, a blocked consumer needing
  a rebase), and say who should take it. If unsure whether an owner exists, say so.
- Digest events wait. Once a day at `assistant.digestHour` local time, send the
  held events to the assistant session in one batch. Send nothing when nothing is held.
- Remove an event from the inbox only after the delivery succeeds.

### Decisions

The assistant reports a needed decision as news. It asks the owner with the
`question` tool only when all three hold: only the owner can decide it, no PR
lead or other session is already working on it, and work is blocked until the
owner answers. When an item says a lead is handling, fixing, holding or pausing
for scope, the assistant assumes that lead owns it and says the item is waiting
on a decision.
