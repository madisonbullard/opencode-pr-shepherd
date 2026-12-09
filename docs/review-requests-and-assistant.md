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

Post reviews that a careful senior teammate would post. Focus on real problems,
material design costs, and questions that affect approval. No findings is a
normal result.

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

The `pr-reviewer` reviews small diffs directly. For larger diffs it delegates
focused areas to two or three `pr-review-finder` children and can have a
`pr-review-skeptic` try to refute candidate findings. It grounds its findings
in what changed, checks existing guards and viable alternatives to material
design burdens, and reads relevant comments and replies in full before relying
on them. Linked issue or project context is useful when it clarifies an
important question. The reviewer writes the short summary and inline comments,
merges findings with the same root cause, and skips concerns already raised
in open threads.

### Verdict rules

The reviewer sends its verdict to `shepherd.review_request_post`:

- `REQUEST_CHANGES` when a kept `sure` finding is `major` or `critical`.
- `COMMENT` when intent, design, or evidence is too uncertain to approve and
  there is no confirmed blocker. The review may consist of a summary alone.
- `APPROVE` when the evidence supports approval, including with nonblocking
  minor findings or nits.

The tool requires `REQUEST_CHANGES` if and only if there is a `sure` `major`
or `critical` finding. Older submissions that omit the verdict use the legacy
findings-based decision.

- Before posting, the tool checks that the PR is open and both head and base
  still match the reviewed SHAs. A new revision is reviewed in the same session.
- The GitHub review body ends with a short `_AI-assisted review_` footer. The
  1-to-10 scorecard is kept in local dry-run reports only.
- In `dryRun` mode the tool writes the full review (body, comments, verdict) to
  `~/.local/state/pr-shepherd/review-requests/<owner>-<repo>-<number>-<sha>.md`
  and posts nothing.
- The tool records the reviewed head in storage. On `REQUEST_CHANGES`, it
  notifies the assistant (`review_posted` for a live post, `review_finished` for
  a dry run).
- The `pr-reviewer` agent may not write to GitHub any other way.

### Policy folder

When `reviewRequests.policyDir` is set, it holds Markdown rules with frontmatter
`id`, `name`, `applies_to` (`review` or `voice`) and optional `paths` globs, in
`rules/defaults/` and `rules/<repo>/`. Review rules go to the reviewer, finders,
and skeptic. Voice rules go only to the reviewer. The repo ships short neutral
defaults for when the folder is missing.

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
- Digest events wait. Once a day at `assistant.digestHour` local time, send the
  held events to the assistant session in one batch. Send nothing when nothing is held.
- Remove an event from the inbox only after the delivery succeeds.
