/**
 * Restores labels in chat-completions responses, both JSON and streamed.
 * Mappings live only as long as the request.
 */

import { deanonymize } from "@prompt-anonymizer/core";
import { StreamingRestorer } from "./restore-stream.js";

type Json = Record<string, unknown>;
type Mapping = Record<string, string>;

const TEXT_FIELDS = ["content", "refusal", "reasoning", "reasoning_content"] as const;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function restoreStrings(value: unknown, mapping: Mapping): unknown {
  if (typeof value === "string") return deanonymize(value, mapping);
  if (Array.isArray(value)) return value.map((item) => restoreStrings(item, mapping));
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, restoreStrings(item, mapping)]),
  );
}

/**
 * Restore labels in a JSON-encoded arguments string. Values are replaced in
 * the parsed tree so quotes or newlines in an original cannot break the JSON,
 * and labels the model wrote as `\uXXXX` escapes are recognised.
 */
export function restoreArguments(args: string, mapping: Mapping): string {
  if (Object.keys(mapping).length === 0) return args;
  let parsed: unknown;
  try {
    parsed = JSON.parse(args);
  } catch {
    return deanonymize(args, mapping);
  }
  const before = JSON.stringify(parsed);
  const after = JSON.stringify(restoreStrings(parsed, mapping));
  // Keep the model's own formatting when there was nothing to restore.
  return before === after ? args : after;
}

function restoreFunctionCall(call: unknown, mapping: Mapping): unknown {
  if (!isObject(call) || typeof call.arguments !== "string") return call;
  return { ...call, arguments: restoreArguments(call.arguments, mapping) };
}

function restoreMessage(message: Json, mapping: Mapping): Json {
  const next: Json = { ...message };
  for (const field of TEXT_FIELDS) {
    const value = next[field];
    if (typeof value === "string") {
      next[field] = deanonymize(value, mapping);
    } else if (Array.isArray(value)) {
      next[field] = value.map((part: unknown) =>
        isObject(part) && typeof part.text === "string"
          ? { ...part, text: deanonymize(part.text, mapping) }
          : part,
      );
    }
  }
  if (Array.isArray(next.tool_calls)) {
    next.tool_calls = next.tool_calls.map((call: unknown) => {
      if (!isObject(call)) return call;
      const out: Json = { ...call };
      if ("function" in out) out.function = restoreFunctionCall(out.function, mapping);
      if (isObject(out.custom) && typeof out.custom.input === "string") {
        out.custom = { ...out.custom, input: deanonymize(out.custom.input, mapping) };
      }
      return out;
    });
  }
  if ("function_call" in next) next.function_call = restoreFunctionCall(next.function_call, mapping);
  return next;
}

/** Restore a non-streamed chat completion. */
export function restoreCompletion(data: unknown, mapping: Mapping): unknown {
  if (!isObject(data) || !Array.isArray(data.choices)) return data;
  return {
    ...data,
    choices: data.choices.map((choice: unknown) =>
      isObject(choice) && isObject(choice.message)
        ? { ...choice, message: restoreMessage(choice.message, mapping) }
        : choice,
    ),
  };
}

interface ChoiceState {
  text: Map<string, StreamingRestorer>;
  /** Buffered tool-call text, keyed by tool index. */
  tools: Map<number, { kind: "function" | "custom"; text: string }>;
  functionCall: string;
}

/**
 * Rewrites a chat-completions SSE stream. Text is restored incrementally per
 * choice. Tool-call arguments are held back and sent restored, in one delta,
 * once the choice finishes: only complete JSON can be restored safely.
 */
export class CompletionStreamRestorer {
  private buffer = "";
  private readonly choices = new Map<number, ChoiceState>();
  private lastChunk: Json = {};
  private readonly active: boolean;

  constructor(private readonly mapping: Mapping) {
    this.active = Object.keys(mapping).length > 0;
  }

  /** Feed decoded upstream text; returns the SSE text to send on. */
  push(text: string): string {
    if (!this.active) return text;
    this.buffer += text;
    let out = "";
    let match = /\r?\n\r?\n/.exec(this.buffer);
    while (match !== null) {
      const block = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);
      out += this.block(block);
      match = /\r?\n\r?\n/.exec(this.buffer);
    }
    return out;
  }

  /** Emit everything still held back; call once when the upstream ends. */
  end(): string {
    const rest = this.buffer;
    this.buffer = "";
    return (rest.trim() === "" ? "" : this.block(rest)) + this.flushAll();
  }

  private block(block: string): string {
    const lines = block.split(/\r?\n/);
    const data = lines.filter((line) => line.startsWith("data:"));
    if (data.length === 0) return `${block}\n\n`;
    const payload = data.map((line) => line.slice(5).replace(/^ /, "")).join("\n");
    if (payload.trim() === "[DONE]") return `${this.flushAll()}data: [DONE]\n\n`;

    let chunk: unknown;
    try {
      chunk = JSON.parse(payload);
    } catch {
      return `${block}\n\n`;
    }
    if (!isObject(chunk) || !Array.isArray(chunk.choices)) return `${block}\n\n`;
    this.lastChunk = chunk;

    let held = "";
    const choices = chunk.choices.map((choice: unknown) => {
      if (!isObject(choice)) return choice;
      const index = typeof choice.index === "number" ? choice.index : 0;
      const state = this.state(index);
      const next: Json = { ...choice };
      if (isObject(choice.delta)) next.delta = this.delta(choice.delta, state);
      if (choice.finish_reason !== null && choice.finish_reason !== undefined) {
        // Nothing may follow the finish chunk, so release what is held back:
        // text joins this chunk's delta; tool calls go out before the finish
        // but after this delta, which may itself introduce the call.
        const delta: Json = isObject(next.delta) ? { ...next.delta } : {};
        for (const [field, tail] of this.textTails(state)) {
          delta[field] = (typeof delta[field] === "string" ? delta[field] : "") + tail;
        }
        next.delta = delta;
        const tools = this.emit(index, this.toolTails(state));
        if (tools !== "") {
          held += this.emit(index, delta) + tools;
          next.delta = {};
        }
      }
      return next;
    });
    const other = lines.filter((line) => !line.startsWith("data:"));
    const prefix = other.length > 0 ? `${other.join("\n")}\n` : "";
    return `${held}${prefix}data: ${JSON.stringify({ ...chunk, choices })}\n\n`;
  }

  private delta(delta: Json, state: ChoiceState): Json {
    const next: Json = { ...delta };
    for (const field of TEXT_FIELDS) {
      const value = next[field];
      if (typeof value !== "string" || value === "") continue;
      let restorer = state.text.get(field);
      if (restorer === undefined) {
        restorer = new StreamingRestorer(this.mapping);
        state.text.set(field, restorer);
      }
      next[field] = restorer.push(value);
    }
    if (Array.isArray(next.tool_calls)) {
      next.tool_calls = next.tool_calls.map((call: unknown, position: number) => {
        if (!isObject(call)) return call;
        const index = typeof call.index === "number" ? call.index : position;
        const out: Json = { ...call };
        for (const [kind, field] of [["function", "arguments"], ["custom", "input"]] as const) {
          const body = out[kind];
          if (!isObject(body) || typeof body[field] !== "string") continue;
          const tool = state.tools.get(index) ?? { kind, text: "" };
          tool.text += body[field];
          state.tools.set(index, tool);
          out[kind] = { ...body, [field]: "" };
        }
        return out;
      });
    }
    if (isObject(next.function_call) && typeof next.function_call.arguments === "string") {
      state.functionCall += next.function_call.arguments;
      next.function_call = { ...next.function_call, arguments: "" };
    }
    return next;
  }

  private textTails(state: ChoiceState): Array<[string, string]> {
    const tails: Array<[string, string]> = [];
    for (const [field, restorer] of state.text) {
      const tail = restorer.flush();
      if (tail !== "") tails.push([field, tail]);
    }
    return tails;
  }

  private toolTails(state: ChoiceState): Json {
    const delta: Json = {};
    const calls = [...state.tools]
      .filter(([, tool]) => tool.text !== "")
      .map(([index, { kind, text }]) =>
        kind === "function"
          ? { index, function: { arguments: restoreArguments(text, this.mapping) } }
          : { index, custom: { input: deanonymize(text, this.mapping) } },
      );
    state.tools.clear();
    if (calls.length > 0) delta.tool_calls = calls;
    if (state.functionCall !== "") {
      delta.function_call = { arguments: restoreArguments(state.functionCall, this.mapping) };
      state.functionCall = "";
    }
    return delta;
  }

  private flushAll(): string {
    let out = "";
    for (const [index, state] of this.choices) {
      out += this.emit(index, {
        ...Object.fromEntries(this.textTails(state)),
        ...this.toolTails(state),
      });
    }
    return out;
  }

  /** One synthetic chunk carrying `delta`, or nothing when it is empty. */
  private emit(index: number, delta: Json): string {
    if (Object.keys(delta).length === 0) return "";
    const { usage: _usage, ...meta } = this.lastChunk;
    const chunk = { ...meta, choices: [{ index, delta, finish_reason: null }] };
    return `data: ${JSON.stringify(chunk)}\n\n`;
  }

  private state(index: number): ChoiceState {
    let state = this.choices.get(index);
    if (state === undefined) {
      state = { text: new Map(), tools: new Map(), functionCall: "" };
      this.choices.set(index, state);
    }
    return state;
  }
}
