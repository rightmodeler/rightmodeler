# GitHub

Three commands talk to GitHub. `apply` opens a draft pull request that changes model identifiers only and carries an evidence table. `watch` reconciles one of those pull requests per run. `rollback` opens a draft pull request that restores a merged swap. The CLI never merges a pull request: a person reviews and merges.

## Tokens

Pass the name of the environment variable that holds the token with `--github-token-env`, never the token itself.

| Token                                                                    | What works                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub App installation token (recommended)                              | `apply` and `watch` fully.                                                                                                                                                                                                                                                                                |
| Classic personal access token, or `gh auth token`, with the `repo` scope | `apply` and `watch` fully.                                                                                                                                                                                                                                                                                |
| Fine-grained personal access token                                       | `apply` fully. `watch` works but cannot read check runs, so each pass prints the `github_checks_unavailable` warning and uses commit statuses only.                                                                                                                                                       |
| GitHub Actions `GITHUB_TOKEN`                                            | `apply` and `watch` when the job grants `contents: write`, `pull-requests: write` and `statuses: read` (add `checks: read` for check runs) and the repository allows GitHub Actions to create pull requests. CI on the pull requests it opens waits for approval, which an App installation token avoids. |

Give a GitHub App these repository permissions: Contents read and write, Pull requests read and write, Checks read, Commit statuses read, and Metadata read. Pull requests it opens are authored by `<app-slug>[bot]`.

Give a fine-grained personal access token access to the repository with Contents read and write, Pull requests read and write, Commit statuses read, and Metadata read. GitHub offers no check-run permission for these tokens.

Commenting on a pull request needs only Pull requests write, so neither token needs the Issues permission.

For a ready workflow that uses `GITHUB_TOKEN`, see [GitHub Actions](github-actions.md).

## API host

`--github-base-url` defaults to `https://api.github.com`. For GitHub Enterprise Server, pass its API URL, such as `https://github.example.com/api/v3`. Enterprise Server 3.21 or newer is needed, because the CLI sends REST API version `2026-03-10` and older servers answer every call with HTTP 400.

`--github-repo` defaults to the name of the directory given to `--repo` on `apply`, `watch` and `rollback`. Pass it when the directory name differs from the repository name on GitHub.

## Apply

`apply` needs:

- a completed `init` run whose report recommends at least one swap that does not cost more than the recorded model;
- local `HEAD` on a branch and equal to the evidence revision, and that branch on GitHub at the same revision (the branch becomes the pull request base);
- no uncommitted change to any file the swap touches.

`--dry-run` runs every check and reads GitHub but writes nothing. Its result lists the branch, title, body, files and reviewers it would use. The reviewer list is shown before the pull request author is removed, because the author is known only once the pull request exists.

Reviewers:

- Owners of each swapped file come from the first of `.github/CODEOWNERS`, `CODEOWNERS` and `docs/CODEOWNERS` that exists, and the last matching rule wins.
- A file with no matching rule falls back to its three most recent `git blame` authors, matched to GitHub users by commit email. Blame needs full history, so fetch with depth 0 in CI.
- At most five users and five teams are requested, and never the pull request author.
- If GitHub rejects the batch with HTTP 422, each reviewer is requested alone and the rejected ones are dropped.
- Team reviewers need a repository owned by an organization, and every reviewer needs access to the repository.
- GitHub does not request code owners on draft pull requests by itself, so every review request on the draft comes from `apply`.

The branch is `<prefix>swap-<family>-<digest prefix>`, where the prefix is the one most common among the repository's recent branches, or `rightmodeler/` when no branch has one. The title is `perf(models): swap <families>` when the repository uses conventional commits, and `Swap <families> models` otherwise. The body is the repository's pull request template, if it has one, followed by the `## Rightmodeler evidence` table: revision, corpus version, and per family the decision, evaluators, cascade status, worst-case bound, models (when a family's call sites record different models, the From cell names each with its number of call sites), cost per case, latency, caps and case IDs. Case IDs are SHA-256 digests of the replayed cases, never prompts. With `--code-graph <path>`, a `## Code context (Graphify)` section for the swapped call sites follows the table; the owners it lists are never requested as reviewers.

A family shown as `recommend (report only)` cleared every release gate with a candidate whose list price is above the recorded model's, so `apply` leaves it out: when every recommended family is report only, it refuses with `candidate_costs_more`; otherwise the other families proceed, and the `dry_run`, `applied` and `existing` results name the ones left out in `reportOnlyFamilies`. To make such a change, edit the model identifier by hand.

`apply` edits only the model identifier at each call site, written as the candidate's id in the provider catalog. It edits a literal model, as in `model: "acme/large-1"`, and a literal passed to a call, as in `model: gateway("acme/large-1")`, `model: openai("acme/large-1")`, a provider made with `createOpenAICompatible`, a call with an options object, or a helper of yours that passes the id on. Inside a call it edits the literal only when the literal is exactly the catalog's id of the current model; otherwise it refuses with `model_id_not_catalog_form`. Known limits:

- A literal that is not inside a call and is written in another form than the catalog's id, such as `model: "large-1"` for `acme/large-1`, is replaced with the candidate's catalog id, as in earlier versions. Check that the provider accepts that form.
- A key into a lookup table of yours that is written exactly as a catalog id, as in `model: modelFor("acme/large-1")` with a table keyed by model ids, looks the same as a helper that passes the id on, so `apply` replaces the key with the candidate's id, which the table may not hold. Check the table in the draft pull request.
- A provider method, as in `openai.chat("...")` or `gateway.languageModel("...")`, and a template literal are not edited (`model_outside_call`).

Rerunning `apply` for the same swap set (the same families, recorded models and candidates) on the same traces returns the same pull request with `status: "existing"`, even after a new commit or after `main` moves, and requests reviewers again only if the first attempt left no record of them. A store written before 0.8.2 matches its earlier pull requests only on the same commit.

When `apply` opens a pull request while another draft that it opened for any of the same families is still open, for example because the recommendation moved to another model, moved back, or new traces were measured, it comments on that draft with a link to the pull request it now proposes and closes it. A pull request that a person marked ready for review stays open and gets the comment only. A merged or closed pull request is left alone, and a pull request that rightmodeler did not open is never touched. The `applied` and `existing` results list those pull requests in `supersededPullRequests` (`action` is `closed` or `commented`), and each one prints a `pull_request_superseded` warning; a dry run lists what it would do (`close` or `comment`) and writes nothing. A rerun of `apply` finishes a close that an earlier run did not. Pass `--keep-open-drafts` to leave earlier drafts open. A draft closed this way is not a rejection: if a later run recommends its swap set again, `apply` proposes it again.

## Refusal codes

A refusal exits `1` and prints a result with `status: "refused"` and one or more `reasons`, each with a `code`, a `message` and a `detail`.

Apply:

- `candidate_price_unknown`: the stored evidence does not carry the list price of a validated candidate, or of the recorded model at any call site of its family, so rightmodeler cannot show that the swap does not cost more. Run `init` again to refresh the evidence. A call site with no recorded price does not refuse on its own: the candidate is compared with the call sites that record one.
- `candidate_costs_more`: every validated candidate costs more than the recorded model at a call site that records a price, so the result is report only and no pull request is opened. `detail.families` gives each family's candidate and both list prices in USD per million tokens.
- `no_confirmed_recommendation`: no recommended family has confirmed or not-required cascade evidence. A family whose replayed steps follow the model's own earlier tool calls needs confirmation, so it shows `recommend (unconfirmed)` and is left out until `confirm` runs with `--modeb-config` (see [Mode B](modeb.md)). The message and `detail.unconfirmedFamilies` name each such family with its blocker. When other families proceed, the `dry_run`, `applied` and `existing` results name the unconfirmed ones the same way in `unconfirmedFamilies`, present only when there is one.
- `release_gate_failed`: at least one release gate is not green.
- `inconsistent_evidence`: the selected families do not share one evidence revision, corpus and gate policy.
- `previously_rejected`: an earlier pull request, named in the message and in `detail.prNumber`, proposed this swap set on the same traces and was closed without merging. Run `init` with new traces, or name another model with `--candidate`.
- `previously_rolled_back`: an earlier pull request merged this swap set and `rollback` restored the files (`detail.prNumber` and `detail.rollbackPrNumber`). Run `init` with new traces, or name another model with `--candidate`.
- `stale_evidence`: the evidence revision does not match the repository `HEAD`, or the remote base moved beyond it; re-prove before applying.
- `detached_head`: the repository has no current branch to use as the pull request base.
- `dirty_worktree`: a file the swap touches has uncommitted changes; commit or stash them before applying.
- `stale_location`: a proposed swap no longer matches its scan-time file digest or no longer has one fresh source location.
- `model_outside_call`: the call site was found, but its model is set outside the call (a lookup table, a helper or a variable), so `apply` cannot edit it; change the model identifier where it is defined. It is also the answer for a family on a call site that takes its functionId from the caller and does not write the model as a literal (one refusal for the call site), and for a call site whose written model is not in the provider catalog, where the run used the model the recorded cases ran (`scanned_model_not_in_catalog`).
- `model_id_not_catalog_form`: the call passes its model to a function, as in `model: openai("gpt-4o-mini")`, and writes it in another form than the provider catalog's id (for example `gpt-4o-mini` where the catalog lists `openai/gpt-4o-mini`). rightmodeler cannot tell which form the function accepts, so `apply` does not edit it. `detail.model` is the written model and `detail.catalogModelId` the catalog's id. Replay through the provider the call uses, so that the catalog lists the model as the code writes it, or change the model there yourself.
- `shared_call_site`: the call site takes its functionId from the caller, so it serves every traced family that reaches it through that functionId, and it writes the model itself as a literal, so a model change there applies to all of them; `apply` does not edit it. `detail.families` names the families. Change the model there yourself when every family's verdict supports it, or give each family its own call.
- `ambiguous_call_site`: the call site stands for several calls with the same shape, so the swap cannot be placed on one of them; give each call its own literal telemetry functionId, or move the calls into separate functions, and run `init` again.
- `diff_lint_failed`: the proposed diff changes something other than model identifiers.
- `formatter_blocked`: the repository's formatter changed content outside the proposed swap.
- `host_conventions_unreadable`: one or more repository instructions could not be read unambiguously.
- `invalid_repository_revision`: the evidence revision is not a 40- or 64-character lowercase hex object ID.
- `apply_branch_unowned`: the swap branch exists without a recorded apply start.
- `apply_branch_scope_mismatch`: the existing swap branch changes files outside its declared scope.
- `apply_resume_state_mismatch`: the recorded pre-apply state does not match the resumed change.
- `apply_restore_failed`: after a failed apply, a file on the swap branch could not be restored.

Rollback:

- `missing_remediation_evidence`: the pull request has no valid recorded apply evidence.
- `original_pr_not_merged`: only a merged swap pull request can be rolled back.
- `pre_apply_revision_unavailable`: the recorded pre-apply file revision is unavailable or does not match its digest.
- `post_apply_digest_mismatch`: the affected files no longer match the recorded post-apply state.
- `rollback_branch_unowned`: the rollback branch exists without a recorded rollback start or base revision.
- `rollback_branch_scope_mismatch`: the existing rollback branch changes files outside the recorded scope.
- `rollback_restore_mismatch`: the rollback did not restore the recorded pre-apply state.
- `rollback_restore_failed`: after a failed rollback, a file could not be restored to the base state.

## Watch

Each `watch` run makes one pass over one pull request under a lock kept in the store, so overlapping runs do not act twice. Run it on a schedule or from repository events. A pass:

- records a merge and ends watching;
- records a close without merge as a rejection and ends watching, after which `apply` refuses that swap with `previously_rejected`; a draft that `apply` closed because a later draft replaced it ends watching with the reason `superseded` instead;
- prints a `pull_request_superseded` warning on every pass over a pull request that a later draft replaced, naming the new pull request;
- answers each human review and comment once with the stored evidence for the families it names, else for the families in the file it comments on, else for every family in the pull request; when the latest run no longer recommends a family's swap, or recommends another model than the pull request, the reply says so in one line before that family's table, and a family with no graded cases says so instead of an empty table;
- when a reviewer requests changes, says in a comment that rightmodeler does not read review text and that the next `init` run checks the families again, replaying them only if the code, the traces or the candidates changed and otherwise reusing the stored evidence;
- when the base branch changes a swapped file, marks the families for re-proof and says so in a comment; the re-proof itself happens on the next `init` run;
- after either, posts the result of the first `init` run that finished after it once, for each family: its decision, the trials that passed, and whether it still matches the pull request;
- on a failing check run or commit status, comments once, and if a check with the same name fails again under a new run on the same head commit, closes the pull request. A cancelled check run is ignored, like a neutral or skipped one.

Exit codes:

- `0`: nothing needed doing.
- `1`: the pass took an action, listed in the result's `actions`.
- `2`: another watcher holds the lock, or the store has no completed run. With `--output json` or `jsonl`, a held lock prints a result with `"status":"lock_held"` on standard output, while a missing run prints an error with code `stage_not_completed` on standard error and nothing on standard output.
- `10` or greater: runtime failure.

When GitHub refuses to list check runs with HTTP 403, the pass still reconciles reviews, comments, commit statuses, merges and base-branch changes, and prints the `github_checks_unavailable` warning. Fine-grained personal access tokens always cause it. To include check runs, use a GitHub App installation token with Checks read or a classic token with the `repo` scope.

## Rollback

`rollback --pr <number>` opens a draft pull request that restores the pre-apply contents of the files a merged swap changed. It refuses unless the original pull request merged, and a rerun returns the same rollback pull request.

See [Exit codes](exit-codes.md) and [Commands](commands.md) for every option.
