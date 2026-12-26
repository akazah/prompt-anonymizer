import { describe, expect, it } from "vitest";
import {
  CompletionStreamRestorer,
  restoreArguments,
  restoreCompletion,
} from "../src/restore-response.js";

const NAME = 'Ann "A"\nLee';
const mapping = { "<Email_1>": "a@example.com", "<人名_1>": NAME };

interface Choice {
  index: number;
  delta: {
    content?: string;
    tool_calls?: Array<{ index: number; id?: string; function: { name?: string; arguments?: string } }>;
    function_call?: { arguments?: string };
  };
  finish_reason: string | null;
}

const sse = (...choices: Array<Partial<Choice>>): string =>
  `data: ${JSON.stringify({ id: "x", model: "m", choices })}\n\n`;

/** Accumulate a stream the way client SDKs do; ignores deltas after finish. */
function collect(out: string): Record<number, { content: string; ids: string[]; args: string[]; fn: string; done: boolean }> {
  const result: ReturnType<typeof collect> = {};
  for (const block of out.split("\n\n")) {
    if (!block.startsWith("data: ") || block === "data: [DONE]") continue;
    for (const c of (JSON.parse(block.slice(6)) as { choices: Choice[] }).choices) {
      const r = (result[c.index] ??= { content: "", ids: [], args: [], fn: "", done: false });
      expect(r.done).toBe(false);
      r.content += c.delta.content ?? "";
      r.fn += c.delta.function_call?.arguments ?? "";
      for (const call of c.delta.tool_calls ?? []) {
        if (call.id !== undefined) r.ids[call.index] = call.id;
        expect(r.ids[call.index]).toBeDefined();
        r.args[call.index] = (r.args[call.index] ?? "") + (call.function.arguments ?? "");
      }
      if (c.finish_reason) r.done = true;
    }
  }
  return result;
}

function runSplit(stream: string, size: number): string {
  const restorer = new CompletionStreamRestorer(mapping);
  let out = "";
  for (let i = 0; i < stream.length; i += size) out += restorer.push(stream.slice(i, i + size));
  return out + restorer.end();
}

describe("restoreArguments", () => {
  it("keeps the JSON valid when an original contains quotes and newlines", () => {
    expect(JSON.parse(restoreArguments('{"to":"<人名_1>","n":[1]}', mapping))).toEqual({ to: NAME, n: [1] });
  });
  it("restores labels written as unicode escapes", () => {
    const args = '{"to":"\\u003c\\u4eba\\u540d_1\\u003e"}';
    expect(JSON.parse(restoreArguments(args, mapping))).toEqual({ to: NAME });
  });
  it("leaves label-free and invalid JSON intact", () => {
    expect(restoreArguments('{ "a": 1 }', mapping)).toBe('{ "a": 1 }');
    expect(restoreArguments('{"to":"<Email_1>', mapping)).toBe('{"to":"a@example.com');
  });
});

describe("restoreCompletion", () => {
  it("restores content, tool calls and function calls in every choice", () => {
    const fn = { name: "f", arguments: '{"to":"<Email_1>"}' };
    const out = restoreCompletion(
      {
        choices: [
          { message: { content: "hi <Email_1>" } },
          { message: { content: null, tool_calls: [{ id: "c", function: fn }], function_call: fn } },
        ],
      },
      mapping,
    );
    const restored = { name: "f", arguments: '{"to":"a@example.com"}' };
    expect(out).toEqual({
      choices: [
        { message: { content: "hi a@example.com" } },
        { message: { content: null, tool_calls: [{ id: "c", function: restored }], function_call: restored } },
      ],
    });
  });
});

describe("CompletionStreamRestorer", () => {
  it("restores interleaved choices and parallel tool calls for every split", () => {
    const stream =
      sse({ index: 0, delta: { content: "to <Ema" } }, { index: 1, delta: { content: "cc <人" } }) +
      ": keep-alive\n\n" +
      sse({ index: 1, delta: { content: "名_1>" } }) +
      sse({ index: 0, delta: { content: "il_1>" } }) +
      sse({ index: 0, delta: { tool_calls: [{ index: 0, id: "a", function: { name: "f", arguments: "" } }] } }) +
      sse({ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"to":"<人名' } }] } }) +
      sse({ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '_1>"}' } }] } }) +
      sse({ index: 0, delta: { tool_calls: [{ index: 1, id: "b", function: { name: "f", arguments: '{"to":"<Email_1>"}' } }] } }) +
      sse({ index: 0, delta: {}, finish_reason: "tool_calls" }) +
      sse({ index: 1, delta: {}, finish_reason: "stop" }) +
      "data: [DONE]\n\n";
    for (const input of [stream, stream.replaceAll("\n\n", "\r\n\r\n")]) {
      for (const size of [1, 7, 50, input.length]) {
        const out = runSplit(input, size);
        const got = collect(out);
        expect(got[0]!.content).toBe("to a@example.com");
        expect(got[1]!.content).toBe(`cc ${NAME}`);
        expect(got[0]!.args.map((a) => JSON.parse(a) as unknown)).toEqual([{ to: NAME }, { to: "a@example.com" }]);
        expect(out).toContain(": keep-alive");
        expect(out.endsWith("data: [DONE]\n\n")).toBe(true);
      }
    }
  });

  it("handles a tool call sent whole in the finish chunk", () => {
    const got = collect(
      runSplit(
        sse({
          index: 0,
          delta: { tool_calls: [{ index: 0, id: "a", function: { name: "f", arguments: '{"to":"<Email_1>"}' } }] },
          finish_reason: "tool_calls",
        }) + "data: [DONE]\n\n",
        1000,
      ),
    );
    expect(got[0]!.args).toEqual(['{"to":"a@example.com"}']);
    expect(got[0]!.done).toBe(true);
  });

  it("releases held text when the stream ends without a finish or [DONE]", () => {
    const got = collect(
      runSplit(
        sse({ index: 0, delta: { content: "a < b <Ema" } }) +
          sse({ index: 0, delta: { function_call: { arguments: '{"to":"<Email_1>"}' } } }),
        1000,
      ),
    );
    expect(got[0]!.content).toBe("a < b <Ema");
    expect(got[0]!.fn).toBe('{"to":"a@example.com"}');
  });

  it("is a verbatim passthrough when nothing was masked", () => {
    const restorer = new CompletionStreamRestorer({});
    expect(restorer.push('data: {"x"') + restorer.push(":1}\n\n") + restorer.end()).toBe('data: {"x":1}\n\n');
  });
});
