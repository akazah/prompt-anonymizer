/**
 * Masks the free-text fields of a chat-completions request body.
 *
 * Protocol fields (model, roles, ids, tool names, schema keywords, …) are left
 * alone: masking them would break the request. Images, audio and files are
 * forwarded as is.
 */

import type { AnonymizeEngine, RequestAnonymizer } from "./anonymize-request.js";

type Json = Record<string, unknown>;

/** Top-level identifiers that callers often fill with an email or user name. */
const IDENTIFIER_FIELDS = ["user", "safety_identifier", "prompt_cache_key"];
/** Free-text message fields besides `content`. */
const MESSAGE_TEXT_FIELDS = ["refusal", "reasoning", "reasoning_content"];
/** Schema keywords holding prose / example values rather than structure. */
const SCHEMA_TEXT_KEYS = new Set(["description", "title"]);
const SCHEMA_VALUE_KEYS = new Set(["enum", "const", "default", "example", "examples"]);
/** Schema keywords whose children are user-named sub-schemas. */
const SCHEMA_MAP_KEYS = new Set(["properties", "patternProperties", "$defs", "definitions"]);

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Apply `fn` to every string value of a JSON tree (keys are left as is). */
async function mapStrings(
  value: unknown,
  fn: (text: string) => string | Promise<string>,
): Promise<unknown> {
  if (typeof value === "string") return fn(value);
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    for (const item of value) items.push(await mapStrings(item, fn));
    return items;
  }
  if (!isObject(value)) return value;
  const entries: Array<[string, unknown]> = [];
  for (const [key, item] of Object.entries(value)) entries.push([key, await mapStrings(item, fn)]);
  return Object.fromEntries(entries);
}

/** Mask `arguments` of a `{ name, arguments }` function call (a JSON string). */
async function anonymizeFunctionCall(call: unknown, mask: RequestAnonymizer): Promise<unknown> {
  if (!isObject(call) || call.arguments === undefined) return call;
  const args = call.arguments;
  const fn = (text: string): Promise<string> => mask.anonymize(text);
  if (typeof args !== "string") return { ...call, arguments: await mapStrings(args, fn) };
  let parsed: unknown;
  try {
    parsed = JSON.parse(args);
  } catch {
    // Not valid JSON (model output is not guaranteed to be): mask as text.
    return { ...call, arguments: await mask.anonymize(args) };
  }
  return { ...call, arguments: JSON.stringify(await mapStrings(parsed, fn)) };
}

async function anonymizeToolCall(call: unknown, mask: RequestAnonymizer): Promise<unknown> {
  if (!isObject(call)) return call;
  const next: Json = { ...call };
  if ("function" in next) next.function = await anonymizeFunctionCall(next.function, mask);
  if (isObject(next.custom) && typeof next.custom.input === "string") {
    next.custom = { ...next.custom, input: await mask.anonymize(next.custom.input) };
  }
  return next;
}

/** Mask a string or an array of `{ type, text }` / `{ type, refusal }` parts. */
async function anonymizeContent(content: unknown, mask: RequestAnonymizer): Promise<unknown> {
  if (typeof content === "string") return mask.anonymize(content);
  if (!Array.isArray(content)) return content;
  const parts: unknown[] = [];
  for (const part of content as unknown[]) {
    if (!isObject(part)) {
      parts.push(typeof part === "string" ? await mask.anonymize(part) : part);
      continue;
    }
    const next = { ...part };
    for (const key of ["text", "refusal"]) {
      if (typeof next[key] === "string") next[key] = await mask.anonymize(next[key]);
    }
    parts.push(next);
  }
  return parts;
}

async function anonymizeMessage(message: unknown, mask: RequestAnonymizer): Promise<unknown> {
  if (!isObject(message)) return message;
  const next: Json = { ...message };
  if ("content" in next) next.content = await anonymizeContent(next.content, mask);
  for (const key of MESSAGE_TEXT_FIELDS) {
    if (typeof next[key] === "string") next[key] = await mask.anonymize(next[key]);
  }
  // On tool messages `name` is the function name; elsewhere it names a person.
  // The API rejects `<` and `>` there, so the label loses its brackets.
  if (typeof next.name === "string" && next.role !== "tool" && next.role !== "function") {
    const masked = await mask.anonymize(next.name);
    if (masked !== next.name) next.name = masked.replace(/[<>]/g, "");
  }
  if (Array.isArray(next.tool_calls)) {
    const calls: unknown[] = [];
    for (const call of next.tool_calls as unknown[]) calls.push(await anonymizeToolCall(call, mask));
    next.tool_calls = calls;
  }
  if (next.function_call !== undefined) {
    next.function_call = await anonymizeFunctionCall(next.function_call, mask);
  }
  return next;
}

/** Mask prose and example values of a tool definition / JSON schema. */
async function anonymizeSchema(
  node: unknown,
  fn: (text: string) => Promise<string>,
): Promise<unknown> {
  if (Array.isArray(node)) {
    const items: unknown[] = [];
    for (const item of node) items.push(await anonymizeSchema(item, fn));
    return items;
  }
  if (!isObject(node)) return node;
  const entries: Array<[string, unknown]> = [];
  for (const [key, value] of Object.entries(node)) {
    let next: unknown;
    if (SCHEMA_TEXT_KEYS.has(key) && typeof value === "string") {
      next = await fn(value);
    } else if (SCHEMA_VALUE_KEYS.has(key)) {
      next = await mapStrings(value, fn);
    } else if (SCHEMA_MAP_KEYS.has(key) && isObject(value)) {
      const children: Array<[string, unknown]> = [];
      for (const [name, child] of Object.entries(value)) {
        children.push([name, await anonymizeSchema(child, fn)]);
      }
      next = Object.fromEntries(children);
    } else {
      next = await anonymizeSchema(value, fn);
    }
    entries.push([key, next]);
  }
  return Object.fromEntries(entries);
}

/**
 * Mask a chat-completions body. `patternEngine` (no NER) handles tool
 * definitions and response schemas: they are developer-written, can be large,
 * and are resent on every request.
 */
export async function anonymizeChatBody(
  body: Json,
  mask: RequestAnonymizer,
  patternEngine: AnonymizeEngine,
): Promise<Json> {
  const next: Json = { ...body };

  if (Array.isArray(next.messages)) {
    const messages: unknown[] = [];
    for (const message of next.messages as unknown[]) {
      messages.push(await anonymizeMessage(message, mask));
    }
    next.messages = messages;
  }
  if (isObject(next.prediction)) {
    next.prediction = {
      ...next.prediction,
      content: await anonymizeContent(next.prediction.content, mask),
    };
  }
  for (const key of IDENTIFIER_FIELDS) {
    if (typeof next[key] === "string") next[key] = await mask.anonymize(next[key]);
  }
  if (next.metadata !== undefined) {
    next.metadata = await mapStrings(next.metadata, (text) => mask.anonymize(text));
  }
  for (const key of ["tools", "functions", "response_format"]) {
    if (next[key] !== undefined) {
      next[key] = await anonymizeSchema(next[key], (text) => mask.anonymize(text, patternEngine));
    }
  }
  return next;
}
