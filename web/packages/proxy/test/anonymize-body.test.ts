import { describe, expect, it } from "vitest";
import { Anonymizer } from "@prompt-anonymizer/core";
import { anonymizeChatBody } from "../src/anonymize-body.js";
import { RequestAnonymizer } from "../src/anonymize-request.js";
import { restoreCompletion } from "../src/restore-response.js";

const engine = new Anonymizer();
const run = async (body: Record<string, unknown>) => {
  const mask = new RequestAnonymizer(engine, "en");
  return { out: await anonymizeChatBody(body, mask, engine), mask };
};

describe("anonymizeChatBody", () => {
  it("masks every free-text field and leaves the protocol fields alone", async () => {
    const image = { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } };
    const body = {
      model: "gpt-x",
      temperature: 0,
      messages: [
        { role: "user", name: "n@example.com", content: [{ type: "text", text: "t@example.com" }, image] },
        {
          role: "assistant",
          content: [{ type: "refusal", refusal: "r@example.com" }],
          reasoning_content: "c@example.com",
          tool_calls: [{ id: "c1", type: "custom", custom: { name: "x", input: "i@example.com" } }],
        },
        { role: "tool", name: "send", tool_call_id: "c1", content: "o@example.com" },
      ],
      prediction: { type: "content", content: "p@example.com" },
      user: "u@example.com",
      safety_identifier: "s@example.com",
      metadata: { owner: "m@example.com" },
      tools: [
        {
          type: "function",
          function: {
            name: "send",
            description: "ask d@example.com",
            parameters: {
              type: "object",
              required: ["description"],
              properties: {
                // A property that happens to share a schema keyword's name.
                description: { type: "string", enum: ["e@example.com"], description: "like x@example.com" },
              },
            },
          },
        },
      ],
      response_format: { type: "json_schema", json_schema: { name: "s", description: "f@example.com" } },
    };
    const snapshot = structuredClone(body);
    const { out } = await run(body);

    expect(JSON.stringify(out)).not.toContain("@example.com");
    expect(body).toEqual(snapshot);
    const sent = out as unknown as typeof body;
    expect(sent.model).toBe("gpt-x");
    expect(sent.messages[0]!.name).toMatch(/^Email_\d+$/);
    expect((sent.messages[0]!.content as unknown[])[1]).toEqual(image);
    expect(sent.messages[2]!.name).toBe("send");
    expect(sent.messages[2]!.tool_call_id).toBe("c1");
    const fn = sent.tools[0]!.function;
    expect(fn.name).toBe("send");
    expect(fn.parameters.type).toBe("object");
    expect(fn.parameters.required).toEqual(["description"]);
    expect(fn.parameters.properties.description.type).toBe("string");
    expect(sent.response_format.json_schema.name).toBe("s");
  });

  it("round-trips tool-call arguments", async () => {
    const args = JSON.stringify({ to: ["a@example.com"], body: 'say "hi" to b@example.com' });
    const message = { role: "assistant", content: null, tool_calls: [{ id: "1", function: { name: "f", arguments: args } }] };
    const { out, mask } = await run({ messages: [message] });
    expect(JSON.stringify(out)).not.toContain("@example.com");
    const reply = { choices: [{ message: (out.messages as unknown[])[0] }] };
    expect(restoreCompletion(reply, mask.mapping)).toEqual({ choices: [{ message }] });
  });

  it("uses the pattern engine for tool definitions only", async () => {
    const seen: string[] = [];
    const main = {
      anonymize: (text: string, options: { language: "en" }) => {
        seen.push(text);
        return engine.anonymize(text, options);
      },
    };
    const mask = new RequestAnonymizer(main as unknown as typeof engine, "en");
    await anonymizeChatBody(
      { messages: [{ role: "user", content: "hello" }], tools: [{ function: { description: "tool" } }] },
      mask,
      engine,
    );
    expect(seen).toEqual(["hello"]);
  });
});
