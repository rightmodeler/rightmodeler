// Writes lookup-table-app.jsonl and lookup-table-app-tools.jsonl, the reference cases for
// ../lookup-table-app, and prints how the corpus split divides them. It refuses to change
// the first file. Run from the repository root after building the harness:
//   node harness/fixtures/reference-cases/generate.mjs
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { minimumTrialsForFloor } from "../../packages/kernel/dist/index.js";
import {
  buildCorpus,
  openAiJsonlAdapter,
} from "../../packages/rightmodeler/dist/data/index.js";
import { stubArguments } from "../stub-provider/server.mjs";

const MODEL = "acme/large-1";
// The stub catalog lists two models cheaper than acme/large-1 (acme/small-1, acme/lite-1).
const CANDIDATES = 2;
const MARGIN = 5;
const TEXT_CASES = 84;
// The corpus seed the pipeline uses (CORPUS_SEED in packages/rightmodeler/src/pipeline.ts).
const CORPUS_SEED = 42;

const routes = [
  ["I was charged twice for my March invoice.", "billing"],
  ["My parcel has not moved since Tuesday.", "shipping"],
  ["I cannot reset my password from the login page.", "account"],
  ["Do you have a store in Lisbon?", "other"],
  ["Please update the card on file for my plan.", "billing"],
  ["The courier left my package at the wrong address.", "shipping"],
  ["How do I change the email on my profile?", "account"],
  ["What are your opening hours on holidays?", "other"],
];

const documents = [
  [
    "The city library extended its weekend hours after visits rose by a fifth over the spring.",
    "The city library opened longer on weekends because spring visits rose by a fifth.",
    "library, weekend hours, visits",
  ],
  [
    "A regional bakery moved to electric ovens and cut its gas use to zero within a year.",
    "A regional bakery switched to electric ovens and stopped using gas within a year.",
    "bakery, electric ovens, gas",
  ],
  [
    "The school board approved a later start time so students get more sleep before class.",
    "The school board moved the start time later to give students more sleep.",
    "school board, start time, sleep",
  ],
  [
    "A ferry operator added two evening crossings after commuters asked for later returns.",
    "A ferry operator added two evening crossings at commuters' request.",
    "ferry, evening crossings, commuters",
  ],
  [
    "The museum lent forty paintings to a touring show and will reopen the wing in June.",
    "The museum lent forty paintings to a touring show and reopens the wing in June.",
    "museum, paintings, touring show",
  ],
  [
    "Volunteers planted three hundred trees along the river path over two weekends.",
    "Volunteers planted three hundred riverside trees over two weekends.",
    "volunteers, trees, river path",
  ],
];

const agentQuestions = [
  ["Where is order ORD-104?", "Order ORD-104 shipped on Monday."],
  [
    "Can I return a jacket after 20 days?",
    "Yes, returns are open for 30 days.",
  ],
  ["Is order ORD-215 delayed?", "Order ORD-215 is on time."],
  ["Do you ship to Norway?", "Yes, we ship to Norway."],
];

const invoices = [
  [
    "Northwind Supplies, total 412.50 EUR",
    '{"vendor":"Northwind Supplies","total":412.5,"currency":"EUR"}',
  ],
  [
    "Contoso Paper, total 89.00 USD",
    '{"vendor":"Contoso Paper","total":89,"currency":"USD"}',
  ],
  [
    "Fabrikam Tools, total 1250.00 GBP",
    '{"vendor":"Fabrikam Tools","total":1250,"currency":"GBP"}',
  ],
  [
    "Tailspin Freight, total 64.20 EUR",
    '{"vendor":"Tailspin Freight","total":64.2,"currency":"EUR"}',
  ],
];

function tokens(text) {
  return Math.max(1, Math.ceil(text.length / 4));
}

function line(name, index, system, user, output) {
  const messages = [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
  return {
    name,
    case_id: `${name}-${String(index + 1).padStart(3, "0")}`,
    model: MODEL,
    messages,
    response: {
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: output },
          finish_reason: "stop",
        },
      ],
    },
    usage: {
      prompt_tokens: tokens(system) + tokens(user) + 8,
      completion_tokens: tokens(output),
    },
  };
}

const range = (count) => Array.from({ length: count }, (_, index) => index);

const records = [
  ...range(TEXT_CASES).map((index) => {
    const [message, route] = routes[index % routes.length];
    return line(
      "router",
      index,
      "Route the message to billing, shipping, account or other. Answer with the route only.",
      `Message ${index + 1}: ${message}`,
      route,
    );
  }),
  ...range(TEXT_CASES).map((index) => {
    const [doc, summary] = documents[index % documents.length];
    return line(
      "enrich-summary",
      index,
      "Summarize the document in one sentence.",
      `Document ${index + 1}: ${doc}`,
      summary,
    );
  }),
  ...range(TEXT_CASES).map((index) => {
    const [doc, , keywords] = documents[index % documents.length];
    return line(
      "enrich-keywords",
      index,
      "List three keywords for the document, separated by commas.",
      `Document ${index + 1}: ${doc}`,
      keywords,
    );
  }),
  ...agentQuestions.map(([question, answer], index) =>
    line(
      "chat-agent",
      index,
      "You are the support agent. Use the tools to look up orders.",
      question,
      answer,
    ),
  ),
  ...invoices.map(([invoice, fields], index) =>
    line(
      "extract-invoice",
      index,
      "Read the vendor, total and currency from this invoice.",
      `Invoice ${index + 1}: ${invoice}`,
      fields,
    ),
  ),
];

// The tool and JSON cases live in a second file, so the first stays byte for byte as it
// was and its corpus split does not move. The tests that replay these cases give both
// cheaper stub models tool and response format support.
const objectSchema = (properties) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const fn = (name, description, properties) => ({
  type: "function",
  function: { name, description, parameters: objectSchema(properties) },
});
// The tools of src/lib/tools.ts, in the order the app offers them.
const agentTools = [
  fn("lookupOrder", "Look up the status of an order by its number.", {
    orderId: { type: "string" },
  }),
  fn("refundOrder", "Start a refund for an order.", {
    orderId: { type: "string" },
    reason: { type: "string" },
  }),
  fn("searchHelp", "Search the help center.", { query: { type: "string" } }),
];
const triageTools = [
  fn("routeTicket", "Send the ticket to a support queue.", {
    queue: {
      type: "string",
      enum: ["billing", "shipping", "account", "other"],
    },
  }),
];
const invoiceFormat = {
  type: "json_schema",
  json_schema: {
    name: "invoice",
    strict: true,
    schema: objectSchema({
      vendor: { type: "string" },
      total: { type: "number" },
      currency: { type: "string" },
    }),
  },
};
const TOOL_CASES = 84;
const AGENT_SYSTEM =
  "You are the support agent. Use the tools to look up orders.";

function toolLine(name, index, messages, message, extras) {
  const answered = message.tool_calls ?? message.content;
  return {
    name,
    case_id: `${name}-${String(101 + index)}`,
    model: MODEL,
    messages,
    ...extras,
    response: {
      choices: [
        {
          index: 0,
          message: { role: "assistant", ...message },
          finish_reason:
            message.tool_calls === undefined ? "stop" : "tool_calls",
        },
      ],
    },
    usage: {
      prompt_tokens:
        tokens(JSON.stringify(messages)) + tokens(JSON.stringify(extras)) + 8,
      completion_tokens: tokens(
        typeof answered === "string" ? answered : JSON.stringify(answered),
      ),
    },
  };
}

// The recorded call is the one the stub's "same" move makes from the same text.
const toolCall = (index, tool, text) => ({
  id: `call_${String(101 + index)}`,
  type: "function",
  function: {
    name: tool.function.name,
    arguments: JSON.stringify(stubArguments(tool.function.parameters, text)),
  },
});

const toolRecords = [
  // Even cases are the first step of the loop, answered with a tool call; odd cases are
  // the second step, whose conversation holds that call and its result.
  ...range(TOOL_CASES).map((index) => {
    const orderId = `ORD-${401 + index}`;
    // The reason lets a refundOrder call fit its schema too, for a test that has a
    // candidate call another offered tool.
    const question = `Where is my order? (orderId: ${orderId}, reason: late)`;
    const messages = [
      { role: "system", content: AGENT_SYSTEM },
      { role: "user", content: question },
    ];
    const call = toolCall(index, agentTools[0], question);
    const extras = { tools: agentTools, tool_choice: "auto" };
    return index % 2 === 0
      ? toolLine(
          "chat-agent",
          index,
          messages,
          {
            content: null,
            tool_calls: [call],
          },
          extras,
        )
      : toolLine(
          "chat-agent",
          index,
          [
            ...messages,
            { role: "assistant", content: null, tool_calls: [call] },
            {
              role: "tool",
              tool_call_id: call.id,
              content: JSON.stringify({ orderId, status: "shipped" }),
            },
          ],
          { content: `Order ${orderId} has shipped.` },
          extras,
        );
  }),
  ...range(TOOL_CASES).map((index) => {
    const [message, route] = routes[index % routes.length];
    const ticket = `Ticket ${index + 1}: ${message} (queue: ${route})`;
    return toolLine(
      "triage-ticket",
      index,
      [
        {
          role: "system",
          content: "Send the ticket to the right support queue.",
        },
        { role: "user", content: ticket },
      ],
      { content: null, tool_calls: [toolCall(index, triageTools[0], ticket)] },
      { tools: triageTools, tool_choice: "required" },
    );
  }),
  ...range(TOOL_CASES).map((index) => {
    const currency = ["EUR", "USD", "GBP"][index % 3];
    const invoice = `Invoice ${index + 1}: vendor: Vendor ${index + 1} Supplies, total: ${100 + index * 3.5}, currency: ${currency}`;
    return toolLine(
      "extract-invoice",
      index,
      [
        {
          role: "system",
          content: "Read the vendor, total and currency from this invoice.",
        },
        { role: "user", content: invoice },
      ],
      {
        content: JSON.stringify(
          stubArguments(invoiceFormat.json_schema.schema, invoice),
        ),
      },
      { response_format: invoiceFormat },
    );
  }),
];

const jsonl = (lines) =>
  `${lines.map((record) => JSON.stringify(record)).join("\n")}\n`;
const textPath = fileURLToPath(
  new URL("./lookup-table-app.jsonl", import.meta.url),
);
if (existsSync(textPath) && readFileSync(textPath, "utf8") !== jsonl(records)) {
  throw new Error(
    "lookup-table-app.jsonl would change; its cases and corpus split are pinned.",
  );
}
writeFileSync(textPath, jsonl(records));
writeFileSync(
  fileURLToPath(new URL("./lookup-table-app-tools.jsonl", import.meta.url)),
  jsonl(toolRecords),
);

// Prints the split of each file alone, then of both files read together as the tests read
// them: a trace directory is read in name order, which puts the tools file first, and the
// split depends on that order.
const required = minimumTrialsForFloor(0.85, CANDIDATES) + MARGIN;
function checkSplit(lines, families, toolCasesOnly) {
  const corpus = buildCorpus(openAiJsonlAdapter.adapt(lines), {
    seed: CORPUS_SEED,
  });
  const toolCaseIds = new Set(toolRecords.map(({ case_id }) => case_id));
  for (const family of new Set(lines.map(({ name }) => name))) {
    const cases = corpus.cases.filter(
      ({ content }) =>
        content.family === family &&
        (!toolCasesOnly ||
          !families.has(family) ||
          toolCaseIds.has(content.trajectoryId)),
    );
    const heldOut = cases.filter(({ split }) => split === "holdout").length;
    console.log(`${family}: ${cases.length} cases, ${heldOut} held out`);
    if (families.has(family) && heldOut < required) {
      throw new Error(
        `${family} has ${heldOut} held-out cases; it needs at least ${required}.`,
      );
    }
  }
}
console.log("lookup-table-app.jsonl:");
checkSplit(
  records,
  new Set(["router", "enrich-summary", "enrich-keywords"]),
  false,
);
console.log("lookup-table-app.jsonl with lookup-table-app-tools.jsonl:");
checkSplit(
  [...toolRecords, ...records],
  new Set(["chat-agent", "triage-ticket", "extract-invoice"]),
  true,
);
