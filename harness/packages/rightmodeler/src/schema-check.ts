import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";

import { canonicalJson, type JsonValue } from "@rightmodeler/core";

// Schemas come from recorded traces, so they are compiled leniently: unknown
// keywords and formats are ignored, the meta-schema is not checked (draft-07
// schemas compile too), and a schema's $id is never registered, so two tools
// that reuse one $id do not clash.
const ajv = new Ajv2020({
  strict: false,
  validateFormats: false,
  validateSchema: false,
  addUsedSchema: false,
});

const compiled = new Map<string, ValidateFunction | undefined>();

// The schema check of the validity rule for tool and JSON cases: undefined when
// the value fits, a short message when it does not, and "skip" when the schema
// does not compile. The message names the path and the rule, never the value.
export function schemaCheck(
  schema: JsonValue,
  value: JsonValue,
): string | undefined | "skip" {
  const key = canonicalJson(schema);
  if (!compiled.has(key)) {
    let validate: ValidateFunction | undefined;
    try {
      validate = ajv.compile(schema as object);
    } catch {
      validate = undefined;
    }
    compiled.set(key, validate);
  }
  const validate = compiled.get(key);
  if (validate === undefined) return "skip";
  if (validate(value)) return undefined;
  const error = validate.errors?.[0];
  return error === undefined
    ? "does not match the schema"
    : `${error.instancePath || "/"} ${error.message ?? "does not match the schema"}`;
}
