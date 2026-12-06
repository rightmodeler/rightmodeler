# Design brief: comparing a replayed tool step

Status: research brief, written 2026-12-05. It informed how rightmodeler 0.8.0 compares the next
move of a replayed tool or JSON step with the recorded one. Section 4 says what was built.

The question: replay gives a candidate the recorded conversation up to one step (earlier tool calls
and tool results included), the recorded tool definitions, tool choice and response format, and
runs no tool. When does the candidate's next move (text, tool calls or a JSON object) agree with the
recorded one?

Most quotes came through summarizing fetch tools, so treat them as near-verbatim. "Unverified"
means the primary text was not opened.

## 1. How eval systems compare tool calls and structured outputs

| System                     | Tool name                                     | Arguments                                                        | Order of parallel calls     | Schema validity           | LLM judge                          | A different but reasonable tool          |
| -------------------------- | --------------------------------------------- | ---------------------------------------------------------------- | --------------------------- | ------------------------- | ---------------------------------- | ---------------------------------------- |
| BFCL AST checker           | exact                                         | required present, no extras, value in a hand-written answer list | ignored, count must match   | through the function doc  | none                               | fails                                    |
| BFCL v3 multi-turn         | n/a                                           | n/a                                                              | n/a                         | n/a                       | none                               | passes if the end state matches          |
| LangSmith agentevals       | exact                                         | exact, subset, superset or ignored, per tool                     | ignored within a message    | no                        | separate trajectory judge          | fails in match modes                     |
| OpenAI graders             | your own string or Python check               | your own check, or a model grader                                | your code                   | only with response_format | model grader                       | your choice                              |
| Braintrust autoevals       | none built in                                 | JSONDiff: string distance and numeric difference per field       | lists by index              | ValidJSON with a schema   | other scorers                      | n/a                                      |
| promptfoo                  | tool-call-f1: names only                      | is-valid-openai-tools-call: ajv against the schema, no reference | ignored by tool-call-f1     | yes (ajv)                 | llm-rubric (not opened)            | n/a                                      |
| DeepEval ToolCorrectness   | exact                                         | optional, partial credit                                         | optional                    | no                        | only with available_tools          | fails the deterministic step             |
| Ragas ToolCallAccuracy     | exact                                         | `str()` then exact match by default                              | strict by default           | no                        | none by default                    | scores 0                                 |
| Arize Phoenix tool judges  | judged                                        | judged against the schema and the conversation                   | n/a                         | judged                    | yes, with no reference             | the selection judge decides              |
| MLflow ToolCallCorrectness | judged by default, exact optional             | judged by default                                                | ignored by default          | no                        | default                            | the judge decides                        |
| Vertex AI tool metrics     | tool_name_match                               | key match, key-value match (strict string flag)                  | separate trajectory metrics | tool_call_valid           | separate rubric metric             | unverified                               |
| tau-bench, tau2-bench      | none (an action check exists, off by default) | none                                                             | none                        | none                      | natural-language assertions (tau2) | passes if the end database state matches |

No built-in tool-call scorer was found in Inspect AI; it can run a single model step without
resolving tool calls (`generate(tool_calls="none")`), and scoring is custom code.

## 2. What the sources agree and disagree on

- **Call ids.** No source compares them. Every reference-based checker matches names and parsed
  arguments.
- **Order of parallel calls.** Ignored by BFCL, agentevals within a message, DeepEval and MLflow by
  default. Ragas is strict by default.
- **Schema validity is a separate check, never agreement.** promptfoo (ajv), DeepEval
  JsonCorrectness, autoevals ValidJSON and Vertex tool_call_valid all check it apart from any
  comparison with a reference.
- **Same meaning, different form** ("NYC" against "New York, NY"). BFCL handles it with hand-written
  answer lists; MLflow, Phoenix and DeepEval ArgumentCorrectness use a judge; agentevals, Ragas and
  OpenAI's legacy JsonMatch fail it. rightmodeler has one recorded answer per case, not a list of
  acceptable ones, so the answer-list approach is not available.
- **A different tool.** Every reference-based checker fails it (BFCL, agentevals, Ragas, DeepEval's
  first step). The systems that tolerate it grade the end state (tau-bench, BFCL v3), which a
  single replayed step cannot reach. Anthropic's guidance on agent evals calls exact tool-call
  checks "too rigid and results in overly brittle tests" and advises grading "what the agent
  produced, not the path it took".
- **Text beside a call.** agentevals ignores the content; under an automatic tool choice some
  models comment before a call, and under a forced choice they do not (Anthropic tool definitions).
- **Forced tool choice.** Some providers refuse a forced choice on some models with a 400 error
  (Anthropic tool definitions). OpenAI documents `auto`, `required`, a forced function and `none`.

## 3. What the research suggested

- A deterministic checker before any judge call, deciding in order: a request the candidate cannot
  accept; a validity gate (every called tool offered, arguments parse and fit the schema, a JSON
  answer fits the response schema); different move kinds (text against a call) as a disagreement
  with no judge; a different multiset of tool names as its own outcome; an exact pass on canonical
  arguments or objects that skips the judge.
- A judge only for the residue (same tool names, some argument values different), shown the
  conversation, the tool definitions and a computed difference, under a new rubric version and a
  new question.
- A report that counts each outcome apart and never calls a move correct or wrong: "a different
  next move", not "a wrong one".

## 4. What rightmodeler does

The owner chose a smaller rule (decisions of 2026-12-05): **the judge decides. Only invalid output
fails outright.** In 0.8.0:

1. A tool or JSON step is replayed on its own: the recorded conversation up to that step, earlier
   tool calls and tool results included, with the recorded tool definitions, tool choice and
   response format. No tool is run.
2. Invalid output fails without a judge call: a call to a tool that was not offered, tool call
   arguments that do not parse or break the tool's schema, JSON that breaks the response schema.
   The check is skipped when the recorded answer fails it too, and a schema that does not compile
   counts as fitting. This is section 2's validity check, kept apart from agreement.
3. Everything else goes to the existing judge, in both orders, with the existing judge prompt byte
   for byte. Both answers are rendered as text: one line per call, `tool call: <name> <canonical
JSON of the arguments>`, sorted so the order of parallel calls never matters, call ids left out,
   any text after the calls; a JSON answer as canonical JSON. The judge also sees the tool
   definitions offered at that step. It does not see the conversation.
4. There is no exact-match shortcut: an answer identical to the recorded one still gets the two
   judge calls. Different move kinds and different tools are not decided by a rule either; the
   judge decides them like any other difference.
5. An answer cut off at the output limit counts as no answer, against availability, and is not
   judged. The judge preference is not asked on a tool case.
6. The report shows, per candidate on the held-out half, the answers judged equivalent, judged not
   equivalent, invalid output, and no answer within the limit, with the sentence "Tool steps are
   replayed one step at a time on the recorded conversation. No tool is run."

What this leaves out of section 3, on purpose: the request a candidate cannot accept as its own
outcome, the rules for move kind and tool names, the exact pass, the new judge question and the
computed difference. Each one changes the judge request or adds a rule the judge would otherwise
decide; keeping the judge prompt unchanged keeps text steps on exactly the path they had.

## 5. Sources

- https://raw.githubusercontent.com/ShishirPatil/gorilla/main/berkeley-function-call-leaderboard/bfcl_eval/eval_checker/ast_eval/ast_checker.py
- https://gorilla.cs.berkeley.edu/blogs/8_berkeley_function_calling_leaderboard.html
- https://gorilla.cs.berkeley.edu/blogs/13_bfcl_v3_multi_turn.html
- https://raw.githubusercontent.com/langchain-ai/agentevals/main/python/agentevals/trajectory/strict.py
- https://raw.githubusercontent.com/langchain-ai/agentevals/main/python/agentevals/trajectory/utils.py
- https://raw.githubusercontent.com/langchain-ai/agentevals/main/README.md
- https://raw.githubusercontent.com/langchain-ai/openevals/main/README.md
- https://developers.openai.com/api/docs/guides/graders
- https://developers.openai.com/cookbook/examples/evaluation/use-cases/tools-evaluation
- https://developers.openai.com/cookbook/examples/evaluation/use-cases/structured-outputs-evaluation
- https://developers.openai.com/api/docs/guides/function-calling
- https://raw.githubusercontent.com/openai/evals/main/evals/elsuite/basic/json_match.py
- https://raw.githubusercontent.com/braintrustdata/autoevals/main/py/autoevals/json.py
- https://www.promptfoo.dev/docs/configuration/expected-outputs/deterministic/
- https://raw.githubusercontent.com/promptfoo/promptfoo/main/src/assertions/openai.ts
- https://deepeval.com/docs/metrics-tool-correctness
- https://deepeval.com/docs/metrics-argument-correctness
- https://deepeval.com/docs/metrics-json-correctness
- https://docs.ragas.io/en/stable/concepts/metrics/available_metrics/agents/
- https://raw.githubusercontent.com/explodinggradients/ragas/main/src/ragas/metrics/_tool_call_accuracy.py
- https://inspect.aisi.org.uk/scorers.html
- https://arize.com/docs/phoenix/evaluation/running-pre-tested-evals/tool-calling-eval (templates read as summaries only)
- https://mlflow.org/docs/latest/genai/eval-monitor/scorers/llm-judge/tool-call/correctness/
- https://docs.cloud.google.com/vertex-ai/generative-ai/docs/models/evaluation-agents
- https://raw.githubusercontent.com/sierra-research/tau-bench/main/tau_bench/envs/base.py
- https://raw.githubusercontent.com/sierra-research/tau2-bench/main/docs/evaluation.md
- https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents
- https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools
