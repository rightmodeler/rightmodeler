---
name: rightmodeler
license: MIT
metadata:
  version: "0.8.1"
description: >-
  Validate swaps to cheaper or newer models on recorded traces before they reach
  production. Drive the installed rightmodeler TypeScript CLI through its resumable
  pipeline, interpret its machine protocol, present per-family verdicts, and open a
  draft pull request that changes only model identifiers when a swap clears every
  release gate and does not cost more than the recorded model.
  Use when the user wants to validate or test a swap to a cheaper or newer model
  before production, check whether a cheaper or newer model matches the outputs they
  accepted, cut model spend, right-size models per task, benchmark cheaper or newer
  model substitutions, or analyze an agentic pipeline for cost optimization.
---

# rightmodeler TypeScript CLI runbook

**Current path:** use the installed TypeScript CLI, published on npm as
`rightmodeler` (workspace package `@rightmodeler/cli`) with bin `rightmodeler`.
The legacy Python engine has been retired; the CLI is the only engine.

The CLI is resumable. It stores checkpoints and reports under `.rightmodeler/` in
the target repository unless `--store` overrides that location. Re-run the same
command after satisfying a named input or budget boundary. Do not delete the store
to restart.

The installed CLI ships its own documentation; section 3 shows how to read it.

## 0. Reference files

- `reference/harnesses/index.md`: read before preparing a Mode B run. It routes by framework
  shape to one file per pipeline: where the model id is bound, whether correlation headers are
  forwarded, whether a base-URL override is honoured and which variable carries it, how to mock
  side-effecting tools, the entry point, and how to detect downstream coupling.
- `reference/evidence.md`: read before presenting the result in section 8. It defines the
  evidence ladder, the minimums, every abstention reason, every evidence exclusion reason, the
  release gate ids, and judge selection.

## 1. Establish scope and goal

Ask only for inputs that are not already known:

- The repository root.
- The trace file path. Interactive `init` and `estimate` can discover supported
  local, Claude Code, and Codex files, but agent and other non-interactive runs
  should keep passing `--traces` explicitly, so each run reads the trace the user approved.
- The goal and stopping stage. Use `report` for a complete recommendation run.
- How to call models. By default, an API route: the OpenAI-compatible provider base URL and
  the name of the environment variable that already contains its API key. A plan route runs
  candidates or the judge through the user's own `claude` or `codex` CLI, signed in on this
  machine (section 5); use one only after the user agrees, as below.
- On an API route, the maximum allowed replay spend in US dollars, if the operator wants a
  cap. Never ask for, suggest, or set a cap when a plan route is used, unless the user asks
  for one.
- Model, provider, quality, or ownership constraints that affect the run.
- Models the user wants tried, if any. By default rightmodeler tries only models that cost
  less than the recorded one and were released in the last 90 days. Name models with
  `--candidate`, add newer models at any price with `--include-newer`, or move the window with
  `--released-since` or `--released-until`, only when the user asks. A candidate that costs
  more than the recorded model is report only: rightmodeler replays, judges and reports it, and
  never opens a pull request for it. Say so before the run when the user asks for one.

Never ask for, read, echo, or store an API key or login token, and never open `~/.claude`,
the Keychain, or `~/.codex/auth.json`. The user sets the named environment variable in their
own shell. Never inline a key's value, and never put a key in a base URL or a header.

Before choosing a plan route, name the route for each role, tell the user what a plan route
means, and get their yes:

- It uses the plan's usage allowance, the same limits as the user's own Claude Code or Codex
  sessions (and this agent's, when it runs on the same plan). It has no cap on calls or
  spend: the run makes as many calls as it needs, and the plan's usage limit is the only stop.
- Prompts from the traces go to Anthropic or OpenAI under the plan account's data settings.
- The CLI adds its own context to every call (for `claude`, including the signed-in account's
  email and the date; for `codex`, including the user's global instructions file) and cannot
  set temperature or an output limit, so the results measure the model inside a coding CLI.
  `rightmodeler docs model-routes` has the details.
- As the candidates' route, it replays text steps only: cases whose step offers tools or asks
  for a response format are left out (`plan_route_cases_left_out`). As the judge's route, it
  grades every kind of step and leaves no case out.

On a plan route, rightmodeler checks the sign-in itself. Never offer a plan route in CI:
rightmodeler refuses one when `CI` is set, so use an API route there. Mode B confirmation
(`--modeb-config`) needs an API route for both roles.

## 2. Detect onboarding state

Run from any directory, but always pass an absolute repository path:

```bash
REPO=/absolute/path/to/repository
if [ -d "$REPO/.rightmodeler" ]; then
  echo "Existing rightmodeler state found. Resume from checkpoints."
else
  echo "No rightmodeler state found. Start onboarding."
fi
```

An existing `.rightmodeler/` means resume, not overwrite. Before spending money,
summarize whether this is a new or resumed run and restate the agreed scope.

## 3. Locate the CLI

This runbook is for rightmodeler 0.8.1.

Prefer an already installed bin. Then prefer the dependency-local bundled bin.
Fall back to the published package through `npx`:

```bash
if command -v rightmodeler >/dev/null 2>&1; then
  RIGHTMODELER=(rightmodeler)
elif [ -x ./node_modules/.bin/rightmodeler ]; then
  RIGHTMODELER=(./node_modules/.bin/rightmodeler)
else
  RIGHTMODELER=(npx --yes rightmodeler)
fi

"${RIGHTMODELER[@]}" --version
"${RIGHTMODELER[@]}" --help
"${RIGHTMODELER[@]}" init --help
"${RIGHTMODELER[@]}" docs
# Replace <name> with a name from the list above, for example getting-started, commands,
# exit-codes, evaluators, modeb, gateways, model-routes, github, or github-actions.
"${RIGHTMODELER[@]}" docs <name>
```

Both help commands must exit 0. If either exits 10 or greater, stop and report the
installation or command-line failure. Running `rightmodeler` with no command prints the help and
exits 2 (`missing_command`), which is not a failure. There is no fallback engine.

Compare the version the CLI prints with the version this runbook is for:

- Same version: continue.
- The CLI is older: tell the user, and offer to run this version with
  `npx --yes rightmodeler@0.8.1` in place of the installed CLI. Until they agree, follow the
  installed CLI's help and shipped docs.
- The CLI is newer: this copy of the skill is out of date. When the CLI's major or minor
  version is newer, the CLI says so with a `skill_outdated` warning. Relay the warning and
  its reinstall command to the user, reinstall only when the user says yes, and continue
  with the shipped docs.

The shipped docs describe the version actually installed and take precedence over
this runbook if versions differ. If `init --help` does not list `--route`, the installed
CLI predates plan routes; use an API route. If it does not list `--candidate`, the installed
CLI predates candidate selection options; leave `CANDIDATE_ARGS` empty. If it lists
`--include-newer`, named models are tried at any price, and `--include-newer` may be passed
when the user asks for newer models; a candidate that costs more is report only. If it does not
list `--include-newer`, the installed CLI tries only models that cost less than the recorded
one, named ones included: name only such models, never pass `--include-newer`, and tell the
user that newer models that cost more need a later CLI version.

### Windows PowerShell

The examples in this runbook use bash. When your shell tool runs Windows
PowerShell instead, locate the CLI like this:

```powershell
$env:NoDefaultCurrentDirectoryInExePath = "1"
$cli = Get-Command rightmodeler.cmd -ErrorAction SilentlyContinue
if ($cli) { rightmodeler.cmd --help } else { npx.cmd --yes rightmodeler --help }
exit $LASTEXITCODE
```

Then run each command on one line with the same arguments, and keep these rules:

- Call `npx.cmd` or `rightmodeler.cmd`, not `npx` or `rightmodeler`: for the bare
  names, Windows PowerShell 5.1 runs the `.ps1` scripts npm installs, which its
  default execution policy blocks.
- Start each call with `$env:NoDefaultCurrentDirectoryInExePath = "1";` so that a
  program planted in the repository cannot run in place of the CLI.
- End each call with `; exit $LASTEXITCODE`, so the shell reports the CLI's exit
  code. Without it, `powershell -Command` turns every non-zero exit code into `1`,
  and codes `2` and `3` mean something else.
- Read the output from the tool result instead of redirecting it with `>`, which
  writes UTF-16 in Windows PowerShell 5.1.
- Set variables with `$env:NAME = "value"`, and quote paths with double quotes that
  do not end in a backslash.

## 4. Preview the plan

Previewing is read-only and needs neither traces nor provider credentials:

```bash
"${RIGHTMODELER[@]}" init --plan --output json --repo "$REPO"
```

Require exit 0. Parse stdout as one JSON object. Its `stages` array names each stage
and marks it `pending`, `stale`, or `complete`; `executedStages` must be empty.
This first look shows the store as it is, for the options it was given. A parse failure is
a runtime failure, not an empty plan. Before the run, section 5 previews the plan of the
exact command it will run; present that plan, not this one.

## 5. Run through the agreed stage

Set the agreed inputs. `THROUGH=report` runs the complete pipeline. On an API route the
API key must already exist in the environment variable named by `API_KEY_ENV`.

The spend cap is optional. Leave `MAX_COST_USD` empty to run uncapped: every case and
judge cell then runs to completion, which is the right choice when completeness and
evidence quality matter more than cost. Set a cap only when the operator wants a hard
stop; a capped run halts at the boundary with a named remedy and resumes after the cap
is raised. When a plan route is used, leave `MAX_COST_USD` empty unless the user asks for a
cap: plan routes are uncapped, and the plan's usage limit is the only stop. A cap the user
asks for there counts list-price equivalents, not a bill, and is soft, because a coding CLI
sets no output limit.

Use `--policy <path>` for release policy JSON covering the quality floor, shortlist size, and
model allow and deny lists; `--pricing-file <path>` for per-token pricing when a catalog
publishes none; `--catalog-reference <url-or-path>` for an upstream model list that fills what
a catalog lacks, which on a plan route is the price list (by default Vercel AI Gateway's
public list); `--header 'name: value'`, repeatable, for a gateway that routes on request
headers, never for a secret; `--max-concurrency <n>` for the maximum concurrent provider
requests on the candidates' route (and an API judge's), or on a plan route the maximum CLI
processes at once, not a limit on calls; `--judge-concurrency <n>` for a judge on a login,
which runs 2 calls at a time by default whatever `--max-concurrency` says;
`--matchers <path>` for a declarative matcher definitions JSON file; `--candidate <id>`,
repeatable, to replay exactly the models the user names, in each family where each one fits
every call site, at any price and whatever its release date (an installed CLI without
`--include-newer` takes only named models that cost less, as section 3 says);
`--include-newer` to also shortlist models released after the recorded model, at any price
(not with `--candidate`); `--exclude-model <id>`, repeatable, to leave a model out of every
family's shortlist without a policy file;
`--released-since <date-or-days>` (a date such as `2026-01-01`, or `365d`) and
`--released-until <date>` to move the release window from its default of the 90 days before
the shortlist is planned; and
`--modeb-config <path>` to select the container image, app spec, step map, and `backend`,
`docker` by default or `cloud` for a remote sandbox. For a Mode B run, read
`reference/harnesses/index.md` first and follow the file it routes to.

Leave `ROUTE_ARGS` empty for an API route. Set it only after the user agrees to a plan route
(section 1), and then always name both roles: a plan `--route` is refused without a
`--judge-route`. `--judge codex` is the same as `--judge-route codex-login`, and
`--judge claude-code` the same as `--judge-route claude-login`; when the user asks to judge
through their Codex or Claude Code login, either form works. Pass one of them, not both.

- Both roles on plans, with `PROVIDER_BASE_URL` empty: for traces that record an Anthropic
  model, `ROUTE_ARGS=(--route claude-login --judge-route codex-login)`; for an OpenAI model,
  `ROUTE_ARGS=(--route codex-login --judge-route claude-login)`.
- Plan candidates judged through a multi-vendor gateway, keeping `PROVIDER_BASE_URL` and
  `API_KEY_ENV`: for example `ROUTE_ARGS=(--route claude-login --judge-route api)`.
- API candidates judged through a plan, keeping `PROVIDER_BASE_URL` and `API_KEY_ENV`: for
  example `ROUTE_ARGS=(--route api --judge-route claude-login)`. A judge on a login, or one
  named with `--judge-model`, also grades candidates and recorded models of its own vendor; it
  is never one of the two models compared, and those results are labelled. When the
  `same_vendor_judge` warning appears, tell the user which results a judge from the same vendor
  graded. `--no-same-vendor-judge` leaves those candidates and families out by name instead;
  add it when the user asks for a judge from another vendor only. A direct OpenAI or Anthropic key serves one vendor and lists no prices:
  judge through the other vendor's CLI and add
  `--catalog-reference https://ai-gateway.vercel.sh/v1/models` to `ROUTE_ARGS`.

You may choose the judge model with `--judge-model <id>` (a model the judge's route lists) in
`ROUTE_ARGS`. Without it, a judge on a login is the model the user has set up as that CLI's
default, and on an API route rightmodeler ranks the judge. When you are unsure which model
should judge, ask the user.

Without a route flag (`--route`, `--base-url`, `--api-key-env` or `--header`), `init` and
`estimate` use the model route saved for this repository and say so with a `saved_model_route`
warning that gives it as flags. So before asking the user for a provider, run `estimate`
without route flags: when it prints `saved_model_route`, leave `PROVIDER_BASE_URL` empty and
`ROUTE_ARGS` empty and tell the user which route will be used. On a store whose replay was
made with other options, `init` keeps that replay instead and prints `saved_model_route_not_used`
with the flags that replay on the saved route; pass them only after the user agrees to the new replay's spend.

Leave `CANDIDATE_ARGS` empty unless the user named models to try, asked for newer models, or
asked for older or specific release dates, for example
`CANDIDATE_ARGS=(--candidate openai/gpt-6-luna)`, `CANDIDATE_ARGS=(--include-newer)` or
`CANDIDATE_ARGS=(--released-since 365d)`. `--candidate` cannot be combined with the release-date
options or with `--include-newer`; `--include-newer` works with the release-date options. Pass
the same `CANDIDATE_ARGS` on every later command for the same store: a command
without them goes back to the default shortlist.

```bash
TRACES=/absolute/path/to/traces.json
THROUGH=report
PROVIDER_BASE_URL=https://provider.example/v1
API_KEY_ENV=RIGHTMODELER_API_KEY
ROUTE_ARGS=()
CANDIDATE_ARGS=()
MAX_COST_USD=
RUN_LOG=$(mktemp)
ERROR_LOG=$(mktemp)

API_ARGS=()
if [ -n "$PROVIDER_BASE_URL" ]; then
  API_ARGS=(--base-url "$PROVIDER_BASE_URL" --api-key-env "$API_KEY_ENV")
fi

CAP_ARGS=()
if [ -n "$MAX_COST_USD" ]; then
  CAP_ARGS=(--max-cost-usd "$MAX_COST_USD")
fi
```

Preview the plan of the exact run with the same arguments. Route, candidate and API options
change which stages are stale, so a preview without them can show complete stages that the
run will replay and pay for:

```bash
"${RIGHTMODELER[@]}" init --plan \
  --through "$THROUGH" \
  --traces "$TRACES" \
  "${ROUTE_ARGS[@]}" \
  "${CANDIDATE_ARGS[@]}" \
  "${API_ARGS[@]}" \
  "${CAP_ARGS[@]}" \
  --output json \
  --repo "$REPO"
```

Read it as in section 4 and present its stage plan, then run:

```bash
if "${RIGHTMODELER[@]}" init \
  --yes \
  --through "$THROUGH" \
  --traces "$TRACES" \
  "${ROUTE_ARGS[@]}" \
  "${CANDIDATE_ARGS[@]}" \
  "${API_ARGS[@]}" \
  "${CAP_ARGS[@]}" \
  --output jsonl \
  --repo "$REPO" \
  >"$RUN_LOG" 2>"$ERROR_LOG"; then
  EXIT_CODE=0
else
  EXIT_CODE=$?
fi
```

Parse every nonblank stdout line as one JSON object. Fail loudly with the line
number if any line is invalid. Events are `stage_started`, `stage_completed`,
`stage_skipped`, `warning`, `progress`, and a final `result`. Preserve their order. During
replay, `progress` arrives at most every 30 seconds with `cells` and `judgeCalls` (each `done` and
`total`; the judge total assumes two calls per cell), `spentUsd` so far and `judgeFailures` so far;
relay it to the user on a long run. A run shorter than 30 seconds sends none. Do not infer
success from the presence of output; branch on `EXIT_CODE` first.

This copy-pasteable parser validates the stream and prints each event:

```bash
node - "$RUN_LOG" <<'NODE'
const fs = require("node:fs");
const path = process.argv[2];
const lines = fs.readFileSync(path, "utf8").split(/\r?\n/);
for (let index = 0; index < lines.length; index += 1) {
  if (lines[index].trim() === "") continue;
  try {
    console.log(JSON.stringify(JSON.parse(lines[index])));
  } catch (error) {
    throw new Error(`Invalid JSONL at line ${index + 1}: ${error.message}`);
  }
}
NODE
```

Completed stages are checkpointed. On a resumed run, `stage_skipped` is expected
for current stages. Keep the existing `.rightmodeler/` directory and re-run the
same command so stale or incomplete work resumes at the first boundary.

## 6. Interpret pipeline exit codes

Use the pipeline contract from `rightmodeler docs exit-codes`:

- `0`: success with no actionable recommendation. Successful planning and partial
  `--through` runs also return 0.
- `1`: a complete `init` or `report` found an actionable recommendation.
- `2`: the run needs input at a resumable boundary, or a plan reached its usage limit.
- `3`: the cost budget was reached at a resumable boundary.
- `10` or greater: command-line or runtime failure.

For exit 0 or 1, require a final JSONL `result` event. For exit 1, also require
`result.recommendationExists` to be true. For a complete exit-0 run, require it to
be false. Partial runs can exit 0 without a recommendation. A complete exit-0 run can still
hold validated swaps that cost more than the recorded model: `result.reportOnlyExists` is then
true. Present them as section 8 says; they are not recommendations to apply.

For exit 2 or 3, parse stderr as exactly one JSON object with `code`, `message`, and
`remedy`. Stdout may contain valid events for stages completed before the boundary.

## 7. Pause at resumable boundaries

On exit 2, name the missing input from `message`, give the exact `remedy`, and wait
for the user or repository owner to provide it. Common remedies include adding
`--traces`, adding `--base-url`, naming an API-key environment variable with
`--api-key-env`, or supplying required confirmation configuration. Never guess a
missing value. Resume with the same store after the input is available.

A `missing_traces_path` remedy can append up to the three newest discovered paths
and the number of additional candidates, followed by `Pass --traces <path>.`
Treat those paths as suggestions only. In the runbook command, continue to pass
the operator-approved trace path explicitly.

Model routes add these exit-2 codes. Report the `message` and `remedy`, then:

- `plan_usage_limit`: the plan reached its usage limit. Tell the user the reset time that
  `message` quotes, or that the vendor gave none, and stop. Rerun the same command only after
  the reset and when the user says so; completed calls are kept. Never retry in a loop, and
  never switch routes without asking.
- `plan_login_required`: the CLI is not signed in with a plan, would use an API key, or lost
  its login. Ask the user to follow the remedy from their own terminal: sign in with the
  command it names, or remove the API key setting it names. Never read or edit that setting
  yourself. Then rerun.
- `plan_cli_unavailable`: the CLI is missing, too old, or changed in a way rightmodeler
  rejects, or `CI` is set. Relay the remedy. Never unset `CI` yourself; in CI, use an API
  route.
- `judge_family_unknown`: model ids name no vendor, so the judge's vendor cannot be checked.
  Replay checks it before any model call. Relay the remedy and ask the user which fix to use.
- `no_neutral_judge`: the ranking found no judge from a vendor other than the candidates' and
  the recorded model's, for the family the message names, or no candidate is left under
  `--no-same-vendor-judge`. Replay checks it before any model call. Relay the remedy. You may
  name the judge with `--judge-model` yourself; another judge route (a plan route only after
  the user's yes), a third-vendor catalog or an evaluator need the user.
- `no_usable_judge`: every ranked judge was retired in this run (rate limited, three failed
  calls, or answering as another model), so replay stopped before more candidate calls. Relay
  the message and the remedy; completed calls are kept and a judge is retired for one run only,
  so rerunning resumes.

Candidate selection adds these exit-2 codes. Each fires before any model call. Report the
`message` and `remedy`, and ask the user before widening the window or naming models, because
either changes what replay spends on:

- `no_recent_candidates`: no model cheaper than a recorded model (with `--include-newer`, no
  model cheaper than it or released after it) was released inside the release window. Offer the
  remedy's choices: an earlier `--released-since`, models named with
  `--candidate`, or `--catalog-reference` when the catalog's dates are placeholders.
- `release_dates_unavailable`: a release-date option or `--include-newer` was passed, but the
  catalog has no usable release dates. Offer `--catalog-reference`, `--candidate`, or removing
  those options.
- `unknown_candidate`: a `--candidate` is not in the provider catalog, or matches more than one
  model. Ask the user which catalog id they meant.
- `named_candidates_ineligible`: no named model can be tried at any call site; the message gives
  each model's reason. Relay the reasons and ask which models to name instead.

On exit 3, report that the configured budget boundary stopped the run. Include the
error `message` and `remedy`, the configured `--max-cost-usd`, and the last completed
stage from stdout. Do not raise the budget without explicit user authorization.

On exit 10 or greater, report stderr and stop. Fix the command or runtime failure
before resuming. Do not reinterpret it as a recommendation or abstention.

## 8. Present the result

For exit 0 or 1, read the final result event and present one row per entry in
`familyOutcomes`. Read `reference/evidence.md` for what each abstention reason and gate id means
before summarizing. Include:

- Family identifier.
- Decision (`decisionDisplay`) and whether it is an effective recommendation.
- Selected candidate, if any.
- Evaluator pass rates, availability, and worst-case bound.
- Confirmation status and any blocker.
- Abstention reason, if present.

Also report `reportPath`. A complete run writes `.rightmodeler/project/reports/report.md`. The
JSON report is kept inside the versioned store rather than written as a plain file, so take the
machine-readable outcome from the final `result` event rather than from a path.

If a plan route ran, name the route that replayed candidates and the route that judged,
relay the report's `## Model routes` section, and say that spend on a plan route is a
list-price equivalent drawn from the plan's allowance, not a bill. Report every `warning`
event with its `code` and `message`; on a plan route these include `plan_route_key_withheld`,
`plan_usage_warning`, `codex_global_instructions`, `judge_vendor_candidates_dropped`,
`same_vendor_judge`, `judge_vendor_family_left_out`, `same_vendor_grades_unused`,
`judge_default_model_unused`, `judge_model_unused`, `login_judge_concurrency`, `judge_call_failed`,
`plan_model_excluded` (the Claude models the login route leaves out), and
`plan_route_cases_left_out`. `init` and `estimate` can add `saved_model_route` and
`saved_model_route_not_used` (section 5). Any command can add `skill_outdated` when an installed copy of
this skill is older than the CLI. Candidate selection can add `release_window_skipped`,
`shortlist_no_recent_candidates`, `shortlist_no_cheaper_candidates`,
`family_holdout_below_minimum`, `shortlist_newer_sibling`, `shortlist_kept_with_results`,
`shortlist_cut_for_holdout`, `shortlist_candidate_left_out`,
`shortlist_no_capable_candidates`, `newer_release_date_unknown`, `report_only_candidate`,
`scrub_in_expected_output` (scrubbing put a placeholder in accepted outputs, so a family whose
answer is an email address or phone number is graded against the placeholder), and
`scanned_model_not_in_catalog` (the model written in the code is not in the catalog, so the model
the recorded cases ran is used, and `apply` will not edit that call). A rerun can add
`models_listed_since_last_run`, which names the newly listed models that qualify as candidates
(only they are replayed, capped by `--max-cost-usd`); `new_candidates_not_tried`, which means the
judge's login could not be used, so those models were not tried: relay its fix; and `model_list_unavailable`: the
provider's model list could not be read, so the stored result was kept and a newly listed model
was not tried. Replay can add `output_limit_used_by_reasoning`: answers that ended at the output
limit with nothing in them count as no answer and are not graded; relay that the release policy's
`reasoningOutputTokens` gives a reasoning candidate more room. Planning can add
`unbound_family`, when no family has a call site to replay on, for each family none of whose
traced cases is tied to one call site (it names the call sites found and the model read at each); `over_budget`, when the estimate is above
`--max-cost-usd`; `long_run`, when a login judge's grading is projected past 30 minutes (a rough
figure, given as `judgeMinutes`); `family_cases_left_out` and `recorded_messages_not_replayable`, which say how many cases were left
out of the replay sample and why; `traces_read_by_earlier_version`, which means the stored traces
were read before rightmodeler kept tool definitions and response schemas: offer to run `init` again
with the same `--traces`; and `caller_key_binding` for each call site that takes its functionId
from the caller and has families replayed on it.

Replay sends each recorded step on its own: the conversation up to that step, with the tool
definitions and the response schema the trace recorded. The candidate's next move (text, tool calls
or a JSON object) is graded against the one the user accepted, and no tool is run. For a family
with such steps, relay the report's `Tool and JSON steps (held-out half)` table: per candidate, the
answers judged equivalent (including answers identical to the accepted one, which pass with no
judge call; the report's judge line counts them), judged not equivalent, invalid output (failed
without a judge call), and no answer within the limit. When the report lists a family under Blocked
families as `answers-cut-off`, say that the candidate's answers were cut off at the replay output
limit and that more cases will not help; relay its action (another candidate, or for a reasoning
candidate more room with the release policy's `reasoningOutputTokens`). Never say that replay ran the user's tools or validated the whole
agent; only sandbox confirmation runs the app. A family whose steps follow the model's own earlier
tool calls shows `recommend (unconfirmed)` until `confirm` runs with `--modeb-config`. When such a
family is replayed on a call site that takes its functionId from the caller, sandbox confirmation
cannot target it: the family stays `recommend (unconfirmed)`, and the blocker says to give each
call its own literal functionId.

A family shown as `recommend (report only)` cleared every release gate with a candidate whose
list price is above the recorded model's. Present it as validated but not applied: name the
candidate and the recorded model, both list prices and the measured cost per case from the
report's `Candidates that cost more than the recorded model` section, and say that a person
makes that change by hand. Relay the judge's preference from that section as the judge's
opinion, asked only on the cases where the candidate's answer was not judged equivalent to the
accepted output; it is not a quality measurement and not a release gate. Never call the
candidate better, improved or smarter, and never turn the preference into a percentage. An
`unanswered` count means a preference call failed or its answer was written under an older
rubric version; it is asked again the next time the replay stage runs, not on a plain rerun of
a finished store.

Treat family verdicts as the decision unit. Do not promote a single successful case
into a family recommendation. Exit 0 can still contain useful rejects and
abstentions; present them instead of saying that nothing happened.

## 9. Apply and watch a validated swap

Only proceed when the complete result has an effective recommendation. `apply`
runs the machine gates and opens a draft pull request. It does not merge. Never run `apply`
for a family shown as `recommend (report only)`: rightmodeler does not open a pull request for a
candidate that costs more. When a run mixes both, `apply` opens the pull request for the other
families and names the report-only ones in `reportOnlyFamilies`. It also leaves out a
`recommend (unconfirmed)` family and names it with its blocker in `unconfirmedFamilies`; tell
the user, and offer to confirm it with `--modeb-config` (see `docs modeb`).

`GITHUB_TOKEN_ENV` below names the environment variable that holds the GitHub token;
never pass the token itself. A GitHub App installation token or a classic token with the
`repo` scope supports `apply` and `watch` fully. A fine-grained personal access token
supports `apply`; `watch` then cannot read check runs, uses commit statuses only, and
prints a `github_checks_unavailable` warning, which is expected, not a failure. In GitHub
Actions, the job's `GITHUB_TOKEN` also works when the job grants the permissions it needs.
`"${RIGHTMODELER[@]}" docs github` lists those permissions, the other token details, and
the GitHub App permissions.

First run the machine-gated dry run:

```bash
GITHUB_OWNER=example-org
GITHUB_REPO=example-repository
GITHUB_API_URL=https://api.github.com
GITHUB_TOKEN_ENV=GITHUB_TOKEN

"${RIGHTMODELER[@]}" apply \
  --owner "$GITHUB_OWNER" \
  --github-repo "$GITHUB_REPO" \
  --github-base-url "$GITHUB_API_URL" \
  --github-token-env "$GITHUB_TOKEN_ENV" \
  --dry-run \
  --output jsonl \
  --repo "$REPO"
```

Apply exit codes are command-specific: 0 means the dry run is clean or changes were
applied, 1 means a machine gate refused the change, 2 means the store has no completed
run, and 10 or greater means a runtime failure. A refusal with `candidate_costs_more` means
every recommended family is report only; with `candidate_price_unknown`, the stored evidence
lacks a list price it needs, and the remedy is to run `init` again. Report either and stop. A
refusal with `model_id_not_catalog_form` means the call passes its model to a function, as in
`openai("gpt-4o-mini")`, in another form than the catalog's id (`openai/gpt-4o-mini`), so
rightmodeler does not edit it: relay the message, which names both forms, and stop; never edit
the call yourself to get past the gate. On
exit 2, read the JSON error on stderr,
such as `stage_not_completed`, and handle it as in section 7. If the dry run exits 0,
run the same command without `--dry-run` to open the draft pull request and request
review from the resolved owners. When an earlier draft that rightmodeler opened for the same
families is still open, `apply` closes it with a comment that links the new one (one a person
marked ready stays open with the comment) and prints a `pull_request_superseded` warning: report
it to the user. Pass `--keep-open-drafts` only when the user wants earlier drafts left open.

After the command returns the pull request number, watch one reconciliation pass:

```bash
PR_NUMBER=123
"${RIGHTMODELER[@]}" watch \
  --owner "$GITHUB_OWNER" \
  --github-repo "$GITHUB_REPO" \
  --pr "$PR_NUMBER" \
  --github-base-url "$GITHUB_API_URL" \
  --github-token-env "$GITHUB_TOKEN_ENV" \
  --output jsonl \
  --repo "$REPO"
```

Watch exits 0 when no action is needed, 1 when review or continuous-integration
actions were taken, and 10 or greater on a runtime failure. Exit 2 has two meanings.
Either another watcher holds the lock, and stdout ends with a `result` event whose
result has `"status":"lock_held"`, so try again later; or the store has no completed
run, and stderr has a JSON error such as `stage_not_completed`, so handle it as in
section 7. Report any `{"event":"warning"}` line to the user with its `code` and
`message`, and continue. Repeat watch on repository events or the project's schedule.
The resolved owners review the draft pull request and decide whether to merge. The CLI
must never merge it.

To run this loop in GitHub Actions, print the tested workflow with
`"${RIGHTMODELER[@]}" docs github-actions` and follow its Setup section.

## 10. Offer to send feedback

rightmodeler has no telemetry, so the team learns what went wrong or what is missing only
when a user chooses to say so. After a run, or when the CLI stopped on a blocker that its
`message` and `remedy` did not explain, you may offer once to send feedback to the
rightmodeler team for the user. Send it too when the user asks. With no user to ask, as in
CI, send nothing.

Before sending, show the user the exact JSON body and get their yes. Never send on your own,
and never send the same feedback twice.

The body may hold a plain-language description of what happened or what is missing, which
coding agent you are, the CLI version, the command, the exit code, and the error `code`. It
must never hold trace content, prompts, model outputs, source code, file contents, keys, or
tokens. Leave out the user's email address unless they give one for a reply.

```bash
curl -sS --max-time 30 -X POST https://www.rightmodeler.com/api/feedback/agent \
  -H 'Content-Type: application/json' \
  -w '\n%{http_code}\n' \
  --data-binary @- <<'JSON'
{
  "message": "What happened or what is missing, in plain language.",
  "agent": "claude-code",
  "version": "<cli version>",
  "context": "rightmodeler init --through report; exit 2; plan_login_required"
}
JSON
```

Only `message` is required, at most 5,000 characters. `agent` names the coding agent sending
it and `version` is what `"${RIGHTMODELER[@]}" --version` prints, each at most 100 characters;
`context` is a line or two, at most 1,000. Add `"contact": "<email>"` only when the user gave
an address for a reply. The body must be valid JSON, so write a line break inside a string
as `\n`.

The command prints the response body, then the HTTP status on its own line:

- `{"ok":true}` and `200`: the feedback was sent. Tell the user.
- Anything else is a failure. `{"error":"<reason>"}` comes with `400` when the request was
  rejected, and with `500` or `502` when the email could not be sent. A curl error and `000`
  mean the request did not complete. Tell the user once, quoting the reason, and move on.
  Never retry in a loop, and send again only when the user asks.
