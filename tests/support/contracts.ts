import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { ValidateFunction } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { parse } from "yaml";

// The contract files of this service and the copies of other services' files (contracts/README.md), read from disk and
// never fetched: the tests of this repository run without its siblings. Only the drift check looks at a sibling folder.

export type Doc = Record<string, any>;

const CONTRACTS = new URL("../../contracts/", import.meta.url);
const textOf = (file: string): string => readFileSync(new URL(file, CONTRACTS), "utf8");

/** What the bot expects of trading's internal API: a subset of trading's own file. */
export const outgoing = parse(textOf("outgoing/trading-bot.openapi.yaml")) as Doc;
/** The copy of trading's internal OpenAPI file. */
export const tradingInternal = parse(textOf("external/trading-internal.openapi.yaml")) as Doc;
/** What the bot reads from the two streams, and the copies of the publishers' files. */
export const consumedEvents = parse(textOf("asyncapi.yaml")) as Doc;
export const marketsEvents = parse(textOf("external/markets-asyncapi.yaml")) as Doc;
export const tradingEvents = parse(textOf("external/trading-asyncapi.yaml")) as Doc;

export const EXTERNAL_COPIES = ["markets-asyncapi.yaml", "trading-asyncapi.yaml", "trading-internal.openapi.yaml"] as const;
export type CopyName = (typeof EXTERNAL_COPIES)[number];

/** Where a copy comes from, relative to this repository when the sibling repository sits beside it. */
export const COPY_SOURCES: Record<CopyName, string> = {
  "markets-asyncapi.yaml": "../markets/contracts/asyncapi.yaml",
  "trading-asyncapi.yaml": "../trading/contracts/asyncapi.yaml",
  "trading-internal.openapi.yaml": "../trading/contracts/internal.openapi.yaml",
};

export const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
export const copyBytes = (name: CopyName): Buffer => readFileSync(new URL(`external/${name}`, CONTRACTS));
export const copyHash = (name: CopyName): string => sha256(copyBytes(name));
export const readmeText = (): string => textOf("README.md");

/** The hashes a README text records, by copy name (the contracts README unless a text is given). */
export function readmeHashes(readme: string = readmeText()): Record<string, string> {
  const rows = readme.matchAll(/\|\s*`external\/([^`]+)`\s*\|[^|]*\|\s*`([0-9a-f]{64})`\s*\|/g);
  return Object.fromEntries([...rows].map((row) => [row[1] ?? "", row[2] ?? ""]));
}

/** The bytes of the file a copy was made from; null when the sibling repository is not beside this one. */
export function sourceOfCopy(name: CopyName): Buffer | null {
  const url = new URL(COPY_SOURCES[name], new URL("../../", import.meta.url));
  return existsSync(url) ? readFileSync(url) : null;
}

// ---- Validating a value against a schema of a document ----

// OpenAPI 3.1 schemas are JSON Schema 2020-12.
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats.default(ajv);
const validators = new WeakMap<Doc, Map<string, ValidateFunction>>();

function validatorFor(doc: Doc, schema: string): ValidateFunction {
  const forDoc = validators.get(doc) ?? new Map<string, ValidateFunction>();
  validators.set(doc, forDoc);
  let validate = forDoc.get(schema);
  if (validate === undefined) {
    validate = ajv.compile({ components: doc["components"], $ref: `#/components/schemas/${schema}` });
    forDoc.set(schema, validate);
  }
  return validate;
}

/** What is wrong with a value against `#/components/schemas/<schema>` of a document; empty when it is valid. */
export function schemaErrorsIn(doc: Doc, schema: string, value: unknown): string[] {
  const validate = validatorFor(doc, schema);
  if (validate(value)) return [];
  return (validate.errors ?? []).map((error) => `${error.instancePath} ${error.message ?? ""}`.trim());
}

export const offerErrors = (value: unknown): string[] => schemaErrorsIn(tradingInternal, "Offer", value);
export const botBookErrors = (value: unknown): string[] => schemaErrorsIn(tradingInternal, "BotBook", value);
export const botMarketPageErrors = (value: unknown): string[] => schemaErrorsIn(tradingInternal, "BotMarketPage", value);
export const replaceRequestErrors = (value: unknown): string[] => schemaErrorsIn(tradingInternal, "ReplaceBotOrdersRequest", value);

// ---- Reading a document ----

const METHODS = ["get", "put", "post", "patch", "delete"];

/** Every operation of an OpenAPI document with its path and method. */
export function operationsOf(doc: Doc): Array<{ method: string; path: string; operation: Doc }> {
  const paths = doc["paths"] as Record<string, Doc>;
  return Object.entries(paths).flatMap(([path, item]) =>
    METHODS.filter((method) => method in item).map((method) => ({ method, path, operation: item[method] as Doc })),
  );
}

/** The response statuses an operation documents, as numbers. */
export const documentedStatuses = (doc: Doc, path: string, method: string): number[] =>
  Object.keys(doc["paths"][path][method]["responses"] as Record<string, unknown>).map(Number);

/** Follows a local `$ref` ("#/components/...") until a node without one; a node without a `$ref` is returned as it is. */
export function deref(doc: Doc, node: Doc): Doc {
  const ref: unknown = node?.["$ref"];
  if (typeof ref !== "string") return node;
  const target = ref
    .replace(/^#\//, "")
    .split("/")
    .reduce<any>((at, key) => at?.[key], doc);
  if (target === undefined) throw new Error(`Cannot resolve ${ref}`);
  return deref(doc, target);
}

// ---- Is the bot's file a subset of trading's? ----

/** Keywords that must say the same in the bot's schema and in trading's wherever the bot's schema has them. */
const SAME_KEYWORDS = ["type", "enum", "const", "format", "minimum", "maximum", "multipleOf", "minLength", "maxLength", "minItems", "maxItems", "pattern", "additionalProperties"];

/**
 * How a schema of the bot's file departs from the same schema of trading's, for the fields the bot names: each keyword
 * it sets is equal, each of its properties exists at trading with a compatible schema, and what the bot requires is
 * required at trading as well (the bot reads nothing that trading may leave out).
 */
export function schemaDiffs(ours: Doc, ourSchema: Doc, theirs: Doc, theirSchema: Doc, where: string): string[] {
  const mine = deref(ours, ourSchema);
  const other = deref(theirs, theirSchema);
  const diffs = SAME_KEYWORDS.filter((keyword) => keyword in mine && !isDeepStrictEqual(mine[keyword], other[keyword])).map(
    (keyword) => `${where}: ${keyword} is ${JSON.stringify(mine[keyword])} for the bot and ${JSON.stringify(other[keyword])} at trading`,
  );
  const requiredThere = (other["required"] ?? []) as string[];
  for (const name of (mine["required"] ?? []) as string[]) {
    if (!requiredThere.includes(name)) diffs.push(`${where}.${name}: required by the bot, not required at trading`);
  }
  for (const [name, schema] of Object.entries((mine["properties"] ?? {}) as Record<string, Doc>)) {
    const counterpart = other["properties"]?.[name] as Doc | undefined;
    if (counterpart === undefined) diffs.push(`${where}.${name}: not in trading's schema`);
    else diffs.push(...schemaDiffs(ours, schema, theirs, counterpart, `${where}.${name}`));
  }
  if (mine["items"] !== undefined) {
    if (other["items"] === undefined) diffs.push(`${where}[]: trading's schema has no items`);
    else diffs.push(...schemaDiffs(ours, mine["items"], theirs, other["items"], `${where}[]`));
  }
  return diffs;
}

function mediaDiffs(ours: Doc, mine: Doc | undefined, theirs: Doc, other: Doc | undefined, where: string): string[] {
  const ourContent = (mine === undefined ? {} : (deref(ours, mine)["content"] ?? {})) as Record<string, Doc>;
  const theirContent = (other === undefined ? {} : (deref(theirs, other)["content"] ?? {})) as Record<string, Doc>;
  const ourTypes = Object.keys(ourContent).sort();
  const theirTypes = Object.keys(theirContent).sort();
  if (!isDeepStrictEqual(ourTypes, theirTypes)) return [`${where}: media types ${ourTypes.join(",") || "none"} for the bot, ${theirTypes.join(",") || "none"} at trading`];
  return ourTypes.flatMap((type) => schemaDiffs(ours, ourContent[type]?.["schema"] as Doc, theirs, theirContent[type]?.["schema"] as Doc, `${where} ${type}`));
}

/** How an operation of the bot's file departs from trading's: id, parameters, request body, statuses, answers. */
export function operationDiffs(ours: Doc, theirs: Doc, path: string, method: string): string[] {
  const label = `${method.toUpperCase()} ${path}`;
  const mine = ours["paths"][path]?.[method] as Doc | undefined;
  const other = theirs["paths"][path]?.[method] as Doc | undefined;
  if (mine === undefined) return [`${label}: not in the bot's contract`];
  if (other === undefined) return [`${label}: not in trading's file`];

  const diffs: string[] = [];
  if (mine["operationId"] !== other["operationId"]) diffs.push(`${label}: operationId ${String(mine["operationId"])} against ${String(other["operationId"])}`);

  const theirParameters = ((other["parameters"] ?? []) as Doc[]).map((parameter) => deref(theirs, parameter));
  for (const raw of (mine["parameters"] ?? []) as Doc[]) {
    const parameter = deref(ours, raw);
    const counterpart = theirParameters.find((candidate) => candidate["name"] === parameter["name"] && candidate["in"] === parameter["in"]);
    if (counterpart === undefined) {
      diffs.push(`${label}: parameter ${String(parameter["name"])} is not in trading's file`);
      continue;
    }
    if (Boolean(parameter["required"]) !== Boolean(counterpart["required"])) diffs.push(`${label}: parameter ${String(parameter["name"])} differs in required`);
    diffs.push(...schemaDiffs(ours, parameter["schema"], theirs, counterpart["schema"], `${label} parameter ${String(parameter["name"])}`));
  }

  if (mine["requestBody"] !== undefined) {
    if (other["requestBody"] === undefined) diffs.push(`${label}: trading's operation has no request body`);
    else {
      const ourBody = deref(ours, mine["requestBody"]);
      const theirBody = deref(theirs, other["requestBody"]);
      if (Boolean(ourBody["required"]) !== Boolean(theirBody["required"])) diffs.push(`${label}: request body differs in required`);
      diffs.push(...mediaDiffs(ours, ourBody, theirs, theirBody, `${label} request`));
    }
  }

  const ourStatuses = Object.keys(mine["responses"]).sort();
  const theirStatuses = Object.keys(other["responses"]).sort();
  if (!isDeepStrictEqual(ourStatuses, theirStatuses)) diffs.push(`${label}: statuses ${ourStatuses.join(",")} for the bot, ${theirStatuses.join(",")} at trading`);
  for (const status of ourStatuses) {
    const counterpart = other["responses"][status] as Doc | undefined;
    if (counterpart !== undefined) diffs.push(...mediaDiffs(ours, mine["responses"][status], theirs, counterpart, `${label} ${status}`));
  }
  return diffs;
}

// ---- Values built from a schema ----

const DATE_TIME_SAMPLE = "2026-12-01T10:00:00.000Z";
const uuidSample = (n: number): string => `0192a4c0-5b10-7c2e-9d41-${String(n).padStart(12, "0")}`;

/**
 * Valid values of a schema, enough to exercise a reader. The first value uses the first choice of every property;
 * each further one changes one property to another of its choices (null where allowed, both bounds of an integer, every
 * enum member, an empty and a two-item array). A last one has only the required properties. The same schema always gives
 * the same list, and the caller validates every value against the schema, so a wrong generator fails there.
 */
export function samplesOf(doc: Doc, schema: Doc): unknown[] {
  let uuids = 0;

  const choices = (node: Doc): unknown[] => {
    const target = deref(doc, node);
    if ("const" in target) return [target["const"]];
    if (Array.isArray(target["enum"])) return [...(target["enum"] as unknown[])];
    const declared = target["type"] ?? (target["properties"] === undefined ? undefined : "object");
    const types = (Array.isArray(declared) ? declared : [declared]) as string[];
    return types.flatMap((type) => ofType(target, type));
  };

  const ofType = (node: Doc, type: string): unknown[] => {
    switch (type) {
      case "null":
        return [null];
      case "integer": {
        const step = (node["multipleOf"] as number | undefined) ?? 1;
        const low = Math.ceil(((node["minimum"] as number | undefined) ?? 1) / step) * step;
        const high = Math.floor(((node["maximum"] as number | undefined) ?? Number.MAX_SAFE_INTEGER) / step) * step;
        return high > low ? [low, high] : [low];
      }
      case "string":
        if (node["format"] === "uuid") return [uuidSample(++uuids)];
        if (node["format"] === "date-time") return [DATE_TIME_SAMPLE];
        if (node["pattern"] !== undefined) throw new Error("A string with a pattern needs its own sample");
        return ["x".repeat(Math.max((node["minLength"] as number | undefined) ?? 1, 1))];
      case "array": {
        const items = choices(node["items"] as Doc);
        const lists: unknown[][] = items.map((item) => [item]);
        if (((node["minItems"] as number | undefined) ?? 0) === 0) lists.push([]);
        if (items.length > 1) lists.push([items[0], items[1]]);
        return lists;
      }
      case "object": {
        const properties = Object.entries((node["properties"] ?? {}) as Record<string, Doc>).map(([key, property]) => [key, choices(property)] as const);
        const first = Object.fromEntries(properties.map(([key, values]) => [key, values[0]]));
        const variants = properties.flatMap(([key, values]) => values.slice(1).map((value) => ({ ...first, [key]: value })));
        const required = new Set((node["required"] ?? []) as string[]);
        const onlyRequired = Object.fromEntries(Object.entries(first).filter(([key]) => required.has(key)));
        return [first, ...variants, ...(properties.some(([key]) => !required.has(key)) ? [onlyRequired] : [])];
      }
      default:
        throw new Error(`No sample for the type ${type}`);
    }
  };

  return choices(schema);
}

/** Samples of `#/components/schemas/<name>` of a document. */
export const samplesOfSchema = (doc: Doc, name: string): unknown[] => samplesOf(doc, { $ref: `#/components/schemas/${name}` });
