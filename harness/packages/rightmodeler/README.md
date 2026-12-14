# rightmodeler CLI

Cheaper or newer model swaps for production AI, validated on your own traces and opened as draft PRs.

rightmodeler takes the work out of the loop, not the judgment. It is a validation framework
for model swaps: it reads the model calls your app already recorded, replays the recorded
steps on candidate models from your provider's live catalog (by default up to three cheaper
ones released in the last 90 days; models you name with `--candidate` at any price, or newer
models at any price with `--include-newer`; a candidate that costs more than the current
model is report only), and has a judge, or your own evaluator, grade every answer against the
output you accepted (an answer identical to the accepted one counts as equivalent with no judge call). By default the judge comes from a different vendor; a judge on your login,
or one you name, may share a vendor with a model it grades, is never one of the two compared,
and those results are labelled. Replay sends each recorded step on its own: the
conversation up to that step, with the tool definitions and the response schema the trace
recorded. The candidate's next move (text, tool calls or a JSON object) is graded against the
one you accepted, and no tool is run. Cases with non-text parts, and cases whose trace does not
record the tool definitions or the schema the call needs, are left out of the replay sample, and
the run says how many. It abstains when the evidence is thin. A swap
that clears every release gate and does not cost more becomes a draft pull request that changes only model identifiers, with
the evidence attached, for a person to review and merge. `watch` follows the pull request
through review and CI, and `rollback` opens a pull request that restores the exact
pre-swap files.

It runs offline beside your app, on your machine or in CI, never in your app's request path,
with no rightmodeler server and no telemetry.

Documentation and guides: [rightmodeler.com](https://www.rightmodeler.com)

Start with [the packaged getting-started guide](docs/getting-started.md).

Published on npm as `rightmodeler`; inside this repository the workspace package is named
`@rightmodeler/cli` so it cannot collide with the repository root package.
