# Reference cases

rightmodeler validates a swap on recorded model calls: the prompts your app sent and the outputs you accepted. If your app does not record prompts and outputs, for example because telemetry runs with `recordInputs` and `recordOutputs` off, write reference cases instead: a file of inputs, the prompts your app builds from them, and the outputs you accepted for them. rightmodeler reads the file like any other trace file, replays each case on cheaper or newer candidate models, and has a judge grade every answer against the output you accepted.

A verdict on reference cases measures agreement with the outputs in that file, so it is only as good as the inputs you chose and the outputs you accepted.

## Write the cases

1. Give every model call a string-literal telemetry functionId: `telemetry: { functionId: "summarize" }` on AI SDK 7, `experimental_telemetry: { isEnabled: true, functionId: "summarize" }` before it. The scanner records it on the call site, and each case names the call site it belongs to by that functionId. A variable or a helper is not read.
2. Choose test inputs you may use, run your own prompt builders on them, call the model the app uses today, and keep only the outputs you accept. The judge grades every candidate against these outputs, so an output you would not accept sets the wrong bar.
3. Write one line per case in the `openai-jsonl` shape that the OpenAI log reader reads, as described in [The case file](#the-case-file).
4. Write enough cases (see [How many cases](#how-many-cases)).
5. Run rightmodeler on the file:

   ```sh
   npx rightmodeler init --traces cases.jsonl --base-url https://provider.example/v1 --repo .
   ```

## The case file

Each line is one JSON object:

| Field                         | Value                                                                                                               |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `name`                        | The call site's functionId. It names the family the case belongs to.                                                |
| `case_id`                     | A string that names the run. Lines that share a `case_id` are read as the steps of one run, in file order.          |
| `model`                       | The catalog id of the model the call used, as your provider's model list names it.                                  |
| `messages`                    | The messages as sent: the system message, then the user message. A system message becomes the case's system prompt. |
| `response.choices[0].message` | The output you accepted, as `{ "role": "assistant", "content": "..." }`.                                            |
| `usage.prompt_tokens`         | The input tokens the provider reported for the call.                                                                |
| `usage.completion_tokens`     | The output tokens the provider reported for the call.                                                               |

Token usage is required. The replay plan, the spend estimate and the current model's cost per case come from it, and rightmodeler never estimates it. A file without it is read through the `corpus` stage, and the run stops at `shortlist` with `active_corpus_usage_unavailable`.

One line, wrapped here for reading:

```json
{
  "name": "summarize",
  "case_id": "summarize-001",
  "model": "acme/large-1",
  "messages": [
    { "role": "system", "content": "Summarize the article in two sentences." },
    {
      "role": "user",
      "content": "Article 1: the library extended its weekend hours after visits rose 18 percent."
    }
  ],
  "response": {
    "choices": [
      {
        "index": 0,
        "message": {
          "role": "assistant",
          "content": "The library extended its weekend hours. Visits rose 18 percent this spring."
        },
        "finish_reason": "stop"
      }
    ]
  },
  "usage": { "prompt_tokens": 31, "completion_tokens": 14 }
}
```

In the file, each case is a single line.

## How many cases

The cases are split in two by a fixed hash: about half of all cases are held out, and candidates are screened on the rest. Each line counts as its own case, so a repeated input adds no new evidence: give every case its own input.

A candidate is recommended only when the statistical lower bound of its agreement on the held-out cases reaches the quality floor, adjusted for the number of candidates tried. At the default quality floor of 0.85, the table gives the smallest number of held-out cases that can clear it, and only when every one of them passes:

| Candidates tried | Held-out cases |
| ---------------- | -------------- |
| 1                | 22             |
| 3                | 33             |
| 6                | 40             |

The default shortlist tries up to 3 candidates. Because about half of the cases are held out, write at least twice the number in the table for each family, and more for a family where you expect a candidate to miss now and then: each failed held-out case raises the number needed.

## Tool and JSON cases

A case for a call that offers tools or asks for structured output carries what the request sent, in the shape of the OpenAI chat completions request, beside the fields above:

| Field             | Value                                                                                                                                                                                                                                 |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tools`           | The tool definitions the call offered: `{ "type": "function", "function": { "name", "description", "parameters" } }`, where `parameters` is the tool's JSON Schema. When one definition has no schema, the line gets no tools at all. |
| `tool_choice`     | The tool choice the call set: `"auto"`, `"none"`, `"required"` or `{ "type": "function", "function": { "name": "..." } }`. It is read only on a line with `tools`.                                                                    |
| `response_format` | The response format the call asked for: `{ "type": "json_schema", "json_schema": { "name", "schema", "strict" } }` or `{ "type": "json_object" }`.                                                                                    |

The accepted output of a tool case is the assistant message as the provider returned it: its `tool_calls`, and a `content` that is null or holds the text that came with them. The accepted output of a JSON case is the JSON object as the message's text. Set `usage.prompt_tokens` to what the provider reported for the request with its tool definitions, which the provider counts as input.

A tool case, wrapped here for reading:

```json
{
  "name": "triage-ticket",
  "case_id": "triage-001",
  "model": "acme/large-1",
  "messages": [
    {
      "role": "system",
      "content": "Send the ticket to the right support queue."
    },
    {
      "role": "user",
      "content": "I was charged twice for my March invoice."
    }
  ],
  "tools": [
    {
      "type": "function",
      "function": {
        "name": "routeTicket",
        "description": "Send the ticket to a support queue.",
        "parameters": {
          "type": "object",
          "properties": {
            "queue": {
              "type": "string",
              "enum": ["billing", "shipping", "account", "other"]
            }
          },
          "required": ["queue"],
          "additionalProperties": false
        }
      }
    }
  ],
  "tool_choice": "required",
  "response": {
    "choices": [
      {
        "index": 0,
        "message": {
          "role": "assistant",
          "content": null,
          "tool_calls": [
            {
              "id": "call_1",
              "type": "function",
              "function": {
                "name": "routeTicket",
                "arguments": "{\"queue\":\"billing\"}"
              }
            }
          ]
        },
        "finish_reason": "tool_calls"
      }
    ]
  },
  "usage": {
    "prompt_tokens": 129,
    "completion_tokens": 28
  }
}
```

A JSON case:

```json
{
  "name": "extract-invoice",
  "case_id": "extract-invoice-001",
  "model": "acme/large-1",
  "messages": [
    {
      "role": "system",
      "content": "Read the vendor, total and currency from this invoice."
    },
    {
      "role": "user",
      "content": "Invoice from Northwind Supplies, total 412.50 EUR."
    }
  ],
  "response_format": {
    "type": "json_schema",
    "json_schema": {
      "name": "invoice",
      "strict": true,
      "schema": {
        "type": "object",
        "properties": {
          "vendor": {
            "type": "string"
          },
          "total": {
            "type": "number"
          },
          "currency": {
            "type": "string"
          }
        },
        "required": ["vendor", "total", "currency"],
        "additionalProperties": false
      }
    }
  },
  "response": {
    "choices": [
      {
        "index": 0,
        "message": {
          "role": "assistant",
          "content": "{\"vendor\":\"Northwind Supplies\",\"total\":412.5,\"currency\":\"EUR\"}"
        },
        "finish_reason": "stop"
      }
    ]
  },
  "usage": {
    "prompt_tokens": 124,
    "completion_tokens": 15
  }
}
```

The steps of one conversation share one `case_id`, in file order. The first step's output calls a tool. The next step's `messages` hold the same conversation, then that assistant message with its `tool_calls`, then one `{ "role": "tool", "tool_call_id": "...", "content": "..." }` message per result, and its output is what the model answered next. Each line is still its own case for the counts above. Held-out cases that share a run are resampled together when the lower bound is computed, while the table assumes one case per run, so write more lines than the table asks for when your runs hold several steps. Group the steps this way when the conversation ends in a text answer: sandbox confirmation (`rightmodeler docs modeb`) compares the last text answer of each run, and a run whose last output holds no text leaves the family without confirmation (`confirmation_recorded_content_missing`). A family whose cases hold the model's own earlier tool calls needs that confirmation.

AI SDK telemetry records no schema for `generateText` with `output: Output.object(...)`, so the traces of such a call site cannot be replayed: write its cases with `response_format`.

## What replay runs

Replay sends each case on its own: its messages, with the tools, tool choice and response format the line carries. No tool is run. A text case is judged on its text. A tool or JSON case first has its answer checked: a call to a tool the line did not offer, tool call arguments that do not parse or break the tool's schema, or JSON that breaks the response schema fails without a judge call. Every other answer goes to the judge. A case from a call site that offers tools, sets a tool choice or asks for structured output must carry `tools`, `tool_choice` or `response_format` to match: a case without what its call site needs is left out of the family's replay sample with a `family_cases_left_out` warning that names what was missing, and a family whose cases are all left out this way abstains with `bound_call_sites_not_replayable` before any spend.

When a call does not name its model in the code, for example because it reads it from a lookup table, rightmodeler takes the model from the cases bound to that call site, when they all name the same one.

A string literal passed to your own helper is read as the model id: with `model: modelFor("router")`, the scanner reads `router` as the call's model. A family whose call sites all pass such a key then gets the warning `shortlist_current_model_absent` (`Family router: Current model is absent from the provider catalog: router`) and abstains with `provider_catalog_drift`. Pass the key through a constant or a variable instead, as in `model: modelFor(LAYER.router)`.

## What the scanner does not see

- A model call inside a template-literal interpolation (`${...}`).
- A call through an aliased import, such as `import { generateText as gen } from "ai"`.
- A function in your app that makes the SDK call for many tasks is one call site. A functionId it receives as a parameter is not read, so its tasks cannot be told apart.
- Files under these directory names: `.git`, `.next`, `.nuxt`, `.rightmodeler`, `.svelte-kit`, `.tox`, `.turbo`, `.venv`, `__pycache__`, `build`, `coverage`, `dist`, `graphify-out`, `node_modules`, `out`, `site-packages`, `target`, `vendor`, `venv`.

Two AI SDK calls with the same shape in one function, with no distinct literal functionId, are scanned as one call site, and the scan warns with `call_sites_collapsed`, naming the file and lines. Give each call its own literal functionId, and they become separate call sites.
