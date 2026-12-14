# Exit codes

rightmodeler reserves exit codes `0` through `3` for machine-readable outcomes. Runtime and command-line failures use `10` or greater. Running `rightmodeler` with no command prints the help and exits `2` (`missing_command`): it needs input.

## Pipeline commands

- `0`: the command completed and no recommendation is being reported. Planning and partial `--through` runs also return `0` when successful. A complete run whose only validated swaps cost more than the recorded model returns `0` too: those families show `recommend (report only)`, the result sets `reportOnlyExists` to true and `recommendationExists` to false, and `apply` does not open a pull request for them.
- `1`: a complete `init` or `report` found an actionable recommendation.
- `2`: the run needs input at a resumable boundary, such as missing traces, a cancelled trace prompt, provider configuration, required confirmation configuration, or a plan's usage limit (rerun after it resets).
- `3`: the cost budget was reached at a resumable boundary.
- `10` or greater: command-line or runtime failure.

## Apply

- `0`: changes were applied, or a dry run was clean.
- `1`: the change was refused by a machine gate, including `candidate_costs_more` for a report-only result, and `previously_rejected` or `previously_rolled_back` for a swap set that an earlier pull request proposed on the same traces (see [GitHub](github.md)).
- `2`: no completed run in the store (for example `stage_not_completed`); the JSON error on standard error names the remedy.
- `10` or greater: runtime failure.

See [GitHub](github.md) for tokens, reviewers and refusal codes.

## Rollback

- `0`: the rollback pull request was opened, or already exists.
- `1`: the rollback was refused by a machine gate.
- `10` or greater: runtime failure.

## Drift

- `0`: the drift check completed.
- `2`: `--traces` is missing.
- `10` or greater: runtime failure.

## Watch

- `0`: no action was required.
- `1`: review or continuous-integration actions were taken.
- `2`: another watcher holds the lock, or the store has no completed run. A held lock prints a result with `"status":"lock_held"` on standard output; a missing run prints an error such as `stage_not_completed` on standard error and nothing on standard output.
- `10` or greater: runtime failure.

Use `--output json` for one result object or `--output jsonl` for stage events followed by the result. Errors use the selected machine-readable mode on standard error. See [Commands](commands.md) for command-specific options.

## Error codes

- `active_corpus_usage_unavailable` (exit `2`): publish a corpus version built from traces that include token usage, then rerun. In reference cases, set `usage.prompt_tokens` and `usage.completion_tokens` on every line.
- `ambiguous_trace_format` (exit `2`): pass a trace file that unambiguously matches one supported format.
- `budget_cap_refusal` (exit `3`): the run reached the cost boundary; raise `--max-cost-usd` to the cap named in the remedy and rerun. When an interrupted run of the same inputs already spent part of the cap, the message says how much.
- `coverage_gate_failed` (exit `2`): add matcher coverage for the listed AI dependency surfaces, or pass `--matchers <file>` with declarative matchers that close them.
- `empty_traces_directory` (exit `2`): point `--traces` at a directory containing `.json`, `.jsonl` or `.jsonl.zst` trace files, or at a single trace file.
- `git_repository_has_no_commits` (exit `2`): create the first commit, then rerun the command.
- `invalid_catalog_reference` (exit `2`): pass `--catalog-reference` an http(s) URL or a readable file that returns an OpenAI-compatible `/models` document, or remove it, then rerun.
- `invalid_matchers_file` (exit `2`): fix the listed matcher definitions in the `--matchers` file and rerun.
- `invalid_modeb_config` (exit `2`): fix the named field in the `--modeb-config` file and rerun.
- `invalid_option` (exit `2`): correct the option and rerun; use `rightmodeler <command> --help` for accepted values.
- `invalid_policy_file` (exit `2`): fix the named field in the `--policy` file and rerun; `qualityFloor` must be greater than 0.8 and less than 1, `shortlistTop` a positive integer, `allowModels` and `denyModels` arrays of model ids, `reasoningOutputTokens` a positive integer.
- `invalid_pricing_file` (exit `2`): fix `--pricing-file` to map each model id to non-negative `input` and `output` USD per token and, optionally, a positive integer `maxOutputTokens`, then rerun.
- `judge_family_unknown` (exit `2`): the catalog's model ids name no vendor, so the built-in judge could share a vendor with the candidate or the recorded model; use a gateway whose ids carry their vendor (`vendor/model`), or grade with `--evaluator`.
- `missing_command` (exit `2`): `rightmodeler` ran with no command; it prints the help (as this code's `message` with `--output json` or `jsonl`). Pass a command, for example `rightmodeler init`.
- `missing_provider_configuration` (exit `2`): pass `--base-url <url>` and, if needed, `--api-key-env <environment-variable-name>` naming a populated variable. The same code stops a run without those flags when the shortlist was planned again after the last replay, for example after a new commit, new traces or another `--candidate`; commands that do not take them, such as `aggregate`, stop too: run `init` with them to replay the new shortlist.
- `missing_traces_path` (exit `2`): pass `--traces <path>` pointing to an existing trace file or directory. If your app does not record prompts and outputs, write reference cases instead (`rightmodeler docs reference-cases`).
- `mixed_trace_formats` (exit `2`): split the directory so every file uses the same trace format, or pass one file with `--traces`.
- `modeb_cloud_unavailable` (exit `2`): install the optional sandbox SDK and set its credentials, or set `"backend": "docker"` in the `--modeb-config` file, then rerun.
- `named_candidates_ineligible` (exit `2`): none of the models named with `--candidate` can be tried at any call site, and the message gives each one's reason; name models that support what each call site needs, or remove `--candidate` to use the automatic shortlist.
- `no_usable_judge` (exit `2`): every ranked judge was retired in this run, for rate limits, three failed calls, or answering as another model; replay stopped before more candidate calls and wrote no checkpoint. Rerun the same command (completed replay and judge calls are kept, and a judge is retired for one run only); or name another judge with `--judge-model`, or judge on another route (`--judge-route`, `--judge`).
- `no_neutral_judge` (exit `2`): a judge the ranking picks must come from a vendor other than both the candidate's and the recorded model's, and the catalog has none for the family the message names; or, under `--no-same-vendor-judge`, no candidate is left to judge. Name the judge with `--judge-model`, judge through a login with `--judge codex` or `--judge claude-code` (either one also grades its own vendor), list or price a model from a third vendor (a multi-vendor gateway, `--catalog-reference` or `--pricing-file`), or grade with `--evaluator`; under the switch, the remedy also names leaving it out.
- `no_priced_candidates` (exit `2`): point `--base-url` at a catalog that publishes per-token pricing, pass `--catalog-reference <url>`, expose priced LiteLLM `GET /model/info`, or pass `--pricing-file <path>`, then rerun.
- `no_recent_candidates` (exit `2`): no model cheaper than a recorded model (with `--include-newer`, no model cheaper than it or released after it) was released inside the release window; pass an earlier `--released-since` (a date such as `2026-01-01`, or a number of days such as `365d`), name the models to try with `--candidate <id>`, or, if the catalog's release dates are placeholders, pass `--catalog-reference <url>` with a model list that publishes real ones. When the catalog gives every model the window left out no release date, an earlier `--released-since` cannot help: name the models with `--candidate <id>`, or pass `--catalog-reference <url>` with a model list that publishes release dates.
- `no_replayable_call_sites` (exit `2`): every matched call site needs tools or a response schema, and no recorded case carries the tool definitions or the response schema it needs; run `init` again with `--traces <file>` so the traces' tool definitions and response schemas are read, add reference cases with `tools` or `response_format`, or point `--repo` at a service whose calls need no tools or response schema, then rerun.
- `not_git_repository` (exit `2`): run the command again from a Git repository with at least one commit. The same code reports a `git` that is not installed or not on `PATH`, and a repository Git refuses because another account owns its folder; the message says which, and the remedy names the fix, such as the `git config --global --add safe.directory` command Git printed.
- `plan_cli_unavailable` (exit `2`): the CLI a plan route runs is missing, older than the verified version, or changed an output shape, or `CI` is set; install or update it (`claude update`, or `npm install -g @openai/codex@latest` for `codex`), unset `CI` on your own machine, or use an API route with `--base-url`.
- `plan_login_required` (exit `2`): sign the CLI in to your plan (`claude auth login`, or `codex login` with ChatGPT) and remove any API key setting it would use, or use an API route with `--base-url`; finished calls are kept.
- `plan_usage_limit` (exit `2`): a plan you are signed in to reached its usage limit; rerun the same command after the reset time in the message, and completed replay and judge calls are kept and not repeated; or choose a route that does not use this plan with `--route` or `--judge-route`.
- `release_dates_unavailable` (exit `2`): the provider catalog gives its priced models fewer than two distinct release dates, so `--released-since`, `--released-until` and `--include-newer` cannot be applied; pass `--catalog-reference <url>` with a model list that publishes release dates, name the models to try with `--candidate <id>`, or remove those options.
- `stage_not_completed` (exit `2`): run `rightmodeler init --through <stage>` first, then rerun the command.
- `unknown_candidate` (exit `2`): a `--candidate` is not in the provider catalog, or matches more than one catalog model; pass each `--candidate` as the provider's `/models` list spells it (`vendor/model`), then rerun.
- `unusable_trace_input` (exit `2`): the selected discovered trace could not be adapted; rerun and choose a different trace file.
- `usage_error` (exit `10`): the command line is invalid; `message` carries the parser text.

## Candidate selection warnings

These arrive as `warning` events before any model call and do not change the exit code.

- `release_window_skipped`: the catalog's priced models carry fewer than two distinct release dates, so the default release window is not applied and candidates are ranked by price.
- `shortlist_no_recent_candidates`: the release window left a family no cheaper model (with `--include-newer`, no cheaper or newer model) at any of its call sites; the message counts the models it left out and how many of them have no release date.
- `shortlist_no_cheaper_candidates`: no model in the catalog costs less than a family's recorded model, so nothing is replayed for that family and it abstains; pass `--include-newer` to try newer models at any price, or name models with `--candidate <id>`.
- `family_holdout_below_minimum`: a family has fewer held-out cases than the quality floor needs; the message counts them and the cases needed, nothing is replayed for that family, and it abstains with `holdout_below_floor_minimum`. Add traced cases for it.
- `shortlist_kept_with_results`: a model the family already has results for was released before the release window of a new plan and stays a candidate, its results reused; pass `--released-since` to set the window, or name the models to try with `--candidate`.
- `shortlist_newer_sibling`: the recorded model's newer, cheaper sibling from its own vendor took a family's first candidate slot ahead of cheaper models; name the models to try with `--candidate` to choose otherwise.
- `shortlist_cut_for_holdout`: a family's held-out cases could not clear the quality floor for every shortlisted model even if all of them passed, so the family keeps only as many candidates as they can carry, the first in rank order; the message names the family, its held-out cases and the models left out.
- `shortlist_candidate_left_out`: a model named with `--candidate` cannot be tried in a family, with the reason.
- `shortlist_no_capable_candidates`: a call site of a family needs tool calls or structured output and no model in the catalog other than the recorded one supports it; the message names the step, the capability and how many models the catalog lists. It is printed once per family. A swap has to work at every call site of a family, so nothing is replayed for that family, not even its other call sites, and it abstains with `no_capable_candidates`. If the catalog publishes no supported parameters, pass `--catalog-reference <url>`.
- `newer_release_date_unknown`: the catalog gives a family's recorded model no release date, so `--include-newer` adds no models there.
- `report_only_candidate`: a candidate costs more than the recorded model; printed once per candidate, naming each family where it does, with its recorded model and both list prices. It is replayed, judged and reported, and rightmodeler does not open a pull request for it.
- `same_vendor_judge`: the judge on a login, or one named with `--judge-model`, grades candidates from its own vendor or families recorded on it; the message names the vendor and what it grades. Those grades are labelled in the report, and the judge's preference is not asked of that judge. `--no-same-vendor-judge` leaves them out instead.
- `plan_model_excluded`: on a Claude login route, `claude` lists Fable models or 1M-context variants, which rightmodeler leaves out because Claude Code can bill them to usage credits without asking in non-interactive mode; the message names them. See [Model routes](model-routes.md).
- `scrub_in_expected_output`: scrubbing replaced email addresses or phone numbers in a family's accepted outputs with `[REDACTED:email]` or `[REDACTED:phone]`, so candidates are graded against the placeholder, not the value; the message counts the cases.
- `judge_vendor_family_left_out`: with `--no-same-vendor-judge`, a family recorded on the judge's vendor is left out by name and the other families run.
- `same_vendor_grades_unused`: with `--no-same-vendor-judge`, the store holds grades a judge from the same vendor gave in an earlier run; they are not used, and the message names their candidates.
- `judge_model_unused`: the replay stage was current, so the model named with `--judge-model` judged nothing in this run; it judges answers graded from now on. The id was still checked against the judge's route.
- `judge_call_failed`: a judge call failed; the message names the judge and the cause. It is printed when the first such failure happens, once for each judge and cause, and when the replay ends a second line gives how many calls failed that way, when more than one did.
- `login_judge_concurrency`: the judge runs on a login with no `--judge-concurrency`, so it runs at most 2 calls at a time, as each call starts a CLI process. `--judge-concurrency <n>` raises it. When `--max-concurrency` is above 2, the message says it sets the candidates' route only and does not apply to the login judge.
- `judge_default_model_unused`: with the judge on a login and no `--judge-model`, rightmodeler could not tell which model you have set up as that CLI's default, the route leaves that model out (the message says why), or that model is one of the two models compared somewhere; there the judge is the top of rightmodeler's ranking. Choose the judge model with `--judge-model <id>`.
- `output_limit_used_by_reasoning`: answers ended at the output limit with nothing in them, so they count as no answer and are not graded; the message names each candidate and count. Set `reasoningOutputTokens` in the `--policy` file to give a candidate the model list marks as reasoning more room, and rerun with a fresh store, because completed replay cells are reused.
- `models_listed_since_last_run`: the provider lists models since the last replay that qualify as candidates, and the message names them; only they are replayed and judged, and every earlier result is reused. `--max-cost-usd` caps that spend, and `estimate` shows it first.
- `new_candidates_not_tried`: a newly listed model qualifies as a candidate, but the judge on a Claude or Codex login cannot run (signed out, or the CLI missing); the message names the models and the fix, and the stored result is kept. Sign the CLI in, or judge on another route with `--judge` or `--judge-route`, and rerun.
- `model_list_unavailable`: `init` could not read the provider's model list, and nothing else that decides whether replay runs has changed, so the stored replay result is kept; a model listed since the last run is tried once the list can be read again.
- `scanned_model_not_in_catalog`: the model written at a call site (for example the key in `modelFor("router")`) is not in the provider catalog, and every recorded case of the family at that call site ran one model that is, so that model is used as the current model. `apply` refuses to edit such a call with `model_outside_call`.
- `unbound_family`: `estimate` found no family with a call site to replay on, so it prices nothing; it warns once for each family none of whose traced cases is tied to one call site (`unmatched_call_site_binding` or `ambiguous_call_site_binding`). When other families are bound, `familyShortlists` shows such a family with no candidate instead. The message lists the call sites the scan found with the model read at each, and the models the traces ran. Write the model id as a string in the call when the scan read a variable's name. When families were traced on one model, a call site another family shares cannot tell them apart: give each family its own call site and model id and record new traces. On an AI SDK call, a literal telemetry `functionId` equal to the family name binds the existing traces. The report's blocked families table gives such a family the next action `fix-ingestion`.
- `over_budget`: `estimate`'s worst-case figure is above `--max-cost-usd`, so the run may stop at the cap with `budget_cap_refusal` before it finishes. Name fewer or cheaper models with `--candidate`, choose a cheaper judge with `--judge-model`, leave models out with `--exclude-model`, or raise the cap. `estimate` still exits `0`.
- `long_run`: with the judge on a login (`claude-login` or `codex-login`), `estimate` projects the judging at more than 30 minutes. The figure is rough: the judge calls divided by about 12 calls a minute, the rate a login judge kept in a measured run, since the store keeps no duration for a judge call. Name fewer models with `--candidate`, leave models out with `--exclude-model`, or grade through an API route with `--judge-route api`.

## Setup warnings

These arrive as `warning` events from `init` and `estimate` run without a terminal or with `--output json` or `jsonl` (in a terminal with human output, the same news is one line on standard output), and do not change the exit code.

- `saved_model_route`: no route flag was passed, so the run uses the model route saved for this repository; the message gives it as flags. `--route`, `--base-url`, `--api-key-env` or `--header` replace it; `--judge`, `--judge-route` or `--judge-model` change only the judge, and the message then names them.
- `saved_model_route_not_used`: the run did not use the saved route, and the message gives its flags: route flags were given, which replace it, or `init` found a store whose replay was made with other options, which is resumed as it is, because the saved route would start a new paid replay. A replay made on the saved route resumes on it.
