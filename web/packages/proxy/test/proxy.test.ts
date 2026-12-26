import { createServer, type IncomingMessage, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { Anonymizer } from "@prompt-anonymizer/core";
import { startProxyServer, type ProxyServer } from "../src/server.js";

interface UpstreamCapture {
  method?: string;
  path?: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function readReq(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  return new Promise((resolve, reject) => {
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
    req.on("error", reject);
  });
}

async function startMockUpstream(
  handler: (capture: UpstreamCapture, req: IncomingMessage, res: import("node:http").ServerResponse) => void | Promise<void>,
): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const server = createServer(async (req, res) => {
      const capture: UpstreamCapture = {
        method: req.method,
        path: req.url,
        headers: req.headers,
        body: await readReq(req),
      };
      await handler(capture, req, res);
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

async function fetchJson(url: string, init?: RequestInit): Promise<{ status: number; body: unknown; text: string }> {
  const res = await fetch(url, init);
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // keep text
  }
  return { status: res.status, body, text };
}

const regexEngine = () => new Anonymizer();

let proxy: ProxyServer | undefined;
let upstream: Server | undefined;

afterEach(async () => {
  if (proxy) {
    proxy.server.closeAllConnections();
    await proxy.close();
  }
  if (upstream) {
    await new Promise<void>((resolve, reject) => upstream!.close((e) => (e ? reject(e) : resolve())));
  }
  proxy = undefined;
  upstream = undefined;
});

describe("proxy e2e", () => {
  it("anonymizes outbound chat completions and restores inbound JSON", async () => {
    const email = "secret@example.com";
    const phone = "090-1234-5678";

    const mock = await startMockUpstream((capture, _req, res) => {
      const parsed = JSON.parse(capture.body) as {
        messages: Array<{ content: string }>;
      };
      const joined = parsed.messages.map((m) => m.content).join(" ");
      expect(joined).not.toContain(email);
      expect(joined).not.toContain(phone);
      expect(joined).toMatch(/<メールアドレス_\d+>/);
      expect(joined).toMatch(/<電話番号_\d+>/);
      expect(capture.headers.authorization).toBe("Bearer test-key");

      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: `確認: ${joined}`,
              },
            },
          ],
        }),
      );
    });
    upstream = mock.server;

    proxy = await startProxyServer({
      port: 0,
      engineFactory: regexEngine,
      config: { upstreamUrl: mock.url, ner: false, language: "ja" },
    });

    const { status, body } = await fetchJson(`${proxy.url}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-key",
      },
      body: JSON.stringify({
        model: "gpt-test",
        messages: [{ role: "user", content: `連絡 ${email} / ${phone}` }],
      }),
    });

    expect(status).toBe(200);
    const content = (body as { choices: Array<{ message: { content: string } }> }).choices[0]!
      .message.content;
    expect(content).toContain(email);
    expect(content).toContain(phone);
    expect(content).not.toMatch(/<メールアドレス_\d+>/);
  });

  it("restores streaming SSE when a label spans two data events", async () => {
    const email = "alice@example.com";
    let upstreamLabel = "";

    const mock = await startMockUpstream((capture, _req, res) => {
      const parsed = JSON.parse(capture.body) as { messages: Array<{ content: string }> };
      upstreamLabel = parsed.messages[0]!.content;
      expect(upstreamLabel).not.toContain(email);

      const mid = Math.max(1, Math.floor(upstreamLabel.length / 2));
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({ id: "x", model: "m", choices: [{ index: 0, delta: { content: "Reply " } }] })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ id: "x", model: "m", choices: [{ index: 0, delta: { content: upstreamLabel.slice(0, mid) } }] })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ id: "x", model: "m", choices: [{ index: 0, delta: { content: upstreamLabel.slice(mid) } }] })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });
    upstream = mock.server;

    proxy = await startProxyServer({
      port: 0,
      engineFactory: regexEngine,
      config: { upstreamUrl: mock.url, ner: false, language: "en" },
    });

    const res = await fetch(`${proxy.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-test",
        messages: [{ role: "user", content: `Email: ${email}` }],
        stream: true,
      }),
    });

    const text = await res.text();
    expect(text).toContain("Reply ");
    expect(text).toContain(email);
    expect(text).toContain("data: [DONE]");
    expect(text).not.toContain(upstreamLabel);
  });

  it("passthroughs GET /v1/models verbatim", async () => {
    const mock = await startMockUpstream((capture, _req, res) => {
      expect(capture.method).toBe("GET");
      expect(capture.path).toBe("/v1/models");
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"data":[]}');
    });
    upstream = mock.server;

    proxy = await startProxyServer({
      port: 0,
      engineFactory: regexEngine,
      config: { upstreamUrl: mock.url, ner: false },
    });

    const { status, text } = await fetchJson(`${proxy.url}/v1/models`);
    expect(status).toBe(200);
    expect(text).toBe('{"data":[]}');

    const events = await fetchJson(`${proxy.url}/admin/api/events?limit=1`);
    const event = (events.body as { events: Array<{ path: string; entityCounts: Record<string, number> }> })
      .events[0]!;
    expect(event.path).toBe("/v1/models");
    expect(event.entityCounts).toEqual({});

    const statusRes = await fetchJson(`${proxy.url}/admin/api/status`);
    expect((statusRes.body as { requests: { passthrough: number } }).requests.passthrough).toBeGreaterThanOrEqual(1);
  });

  it("masks tool-call arguments in the message history, sharing labels with content", async () => {
    const email = "secret@example.com";
    let received = "";
    const mock = await startMockUpstream((capture, _req, res) => {
      received = capture.body;
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"choices":[{"message":{"content":"sent to <Email_1>"}}]}');
    });
    upstream = mock.server;
    proxy = await startProxyServer({
      port: 0,
      engineFactory: regexEngine,
      config: { upstreamUrl: mock.url, ner: false, language: "en" },
      log: () => {},
    });

    const fn = (args: string) => ({ name: "send", arguments: args });
    const { body } = await fetchJson(`${proxy.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "m",
        messages: [
          { role: "user", content: `mail ${email}` },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "c1", type: "function", function: fn(JSON.stringify({ to: [email], n: 1 })) },
              { id: "c2", type: "function", function: fn(`{"to": "${email}`) },
            ],
          },
          { role: "assistant", content: null, function_call: fn(JSON.stringify({ to: email })) },
        ],
      }),
    });

    expect(received).not.toContain(email);
    const sent = JSON.parse(received) as {
      messages: Array<{
        tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
        function_call?: { arguments: string };
      }>;
    };
    const calls = sent.messages[1]!.tool_calls!;
    expect(calls[0]!.id).toBe("c1");
    expect(calls[0]!.function.name).toBe("send");
    expect(JSON.parse(calls[0]!.function.arguments)).toEqual({ to: ["<Email_1>"], n: 1 });
    expect(calls[1]!.function.arguments).toContain("<Email_1>");
    expect(JSON.parse(sent.messages[2]!.function_call!.arguments)).toEqual({ to: "<Email_1>" });
    expect(
      (body as { choices: Array<{ message: { content: string } }> }).choices[0]!.message.content,
    ).toBe(`sent to ${email}`);
  });

  it.each([
    ["POST", "/v1/responses"],
    ["POST", "/v1/embeddings"],
    ["POST", "/v1/completions"],
    ["PUT", "/v1/chat/completions"],
    ["POST", "/v1/chat/completions/"],
  ])("blocks %s %s instead of forwarding an unmasked body", async (method, path) => {
    let upstreamHits = 0;
    const mock = await startMockUpstream((_capture, _req, res) => {
      upstreamHits++;
      res.end("{}");
    });
    upstream = mock.server;
    proxy = await startProxyServer({
      port: 0,
      engineFactory: regexEngine,
      config: { upstreamUrl: mock.url, ner: false },
      log: () => {},
    });

    const { status, body, text } = await fetchJson(`${proxy.url}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", input: "mail secret@example.com" }),
    });
    expect(status).toBe(403);
    expect((body as { error: string }).error).toContain("--allow-unmasked");
    expect(text).not.toContain("secret@example.com");
    expect(upstreamHits).toBe(0);

    const events = await fetchJson(`${proxy.url}/admin/api/events?limit=1`);
    expect((events.body as { events: Array<{ status: string }> }).events[0]!.status).toBe("error");
    expect(events.text).not.toContain("secret@example.com");
  });

  it("forwards bodiless non-GET requests on other routes", async () => {
    const mock = await startMockUpstream((capture, _req, res) => {
      expect(capture.method).toBe("DELETE");
      res.end("{}");
    });
    upstream = mock.server;
    proxy = await startProxyServer({
      port: 0,
      engineFactory: regexEngine,
      config: { upstreamUrl: mock.url, ner: false },
      log: () => {},
    });
    const { status } = await fetchJson(`${proxy.url}/v1/files/f1`, { method: "DELETE" });
    expect(status).toBe(200);
  });

  it("forwards other bodies verbatim only with allowUnmasked", async () => {
    const payload = JSON.stringify({ model: "m", input: "hello" });
    let received = "";
    const mock = await startMockUpstream((capture, _req, res) => {
      received = capture.body;
      res.end("{}");
    });
    upstream = mock.server;
    proxy = await startProxyServer({
      port: 0,
      engineFactory: regexEngine,
      config: { upstreamUrl: mock.url, ner: false },
      allowUnmasked: true,
      log: () => {},
    });
    const { status } = await fetchJson(`${proxy.url}/v1/embeddings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload,
    });
    expect(status).toBe(200);
    expect(received).toBe(payload);
  });

  const chat = (stream: boolean, signal?: AbortSignal): RequestInit => ({
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "m", stream, messages: [{ role: "user", content: "mail a@example.com" }] }),
    signal,
  });
  const startWith = async (url: string): Promise<ProxyServer> =>
    startProxyServer({
      port: 0,
      engineFactory: regexEngine,
      config: { upstreamUrl: url, ner: false, language: "en" },
      log: () => {},
    });

  it("keeps slow replies and long streams open past ten seconds", async () => {
    const mock = await startMockUpstream(async (capture, _req, res) => {
      const stream = (JSON.parse(capture.body) as { stream: boolean }).stream;
      if (stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('data: {"choices":[{"index":0,"delta":{"content":"start "}}]}\n\n');
      }
      await new Promise((r) => setTimeout(r, 10_500));
      if (stream) {
        res.end('data: {"choices":[{"index":0,"delta":{"content":"<Email_1>"}}]}\n\ndata: [DONE]\n\n');
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"choices":[{"message":{"content":"<Email_1>"}}]}');
      }
    });
    upstream = mock.server;
    proxy = await startWith(mock.url);
    const url = `${proxy.url}/v1/chat/completions`;
    const [json, sse] = await Promise.all([fetchJson(url, chat(false)), fetchJson(url, chat(true))]);
    expect(json.status).toBe(200);
    expect(json.text).toContain("a@example.com");
    expect(sse.text).toContain("a@example.com");
    expect(sse.text).toContain("[DONE]");
  }, 20_000);

  it("survives an upstream that drops mid-stream", async () => {
    const mock = await startMockUpstream(async (_capture, _req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"choices":[{"index":0,"delta":{"content":"start"}}]}\n\n');
      await new Promise((r) => setTimeout(r, 50));
      res.destroy();
    });
    upstream = mock.server;
    proxy = await startWith(mock.url);
    const res = await fetch(`${proxy.url}/v1/chat/completions`, chat(true));
    // The client must see a broken stream, not a clean end.
    await expect(res.text()).rejects.toThrow();
    expect((await fetchJson(`${proxy.url}/healthz`)).status).toBe(200);
  });

  it("stops the upstream request when the client disconnects", async () => {
    let upstreamClosed: () => void = () => {};
    const closed = new Promise<void>((r) => (upstreamClosed = r));
    const mock = await startMockUpstream((_capture, _req, res) => {
      res.on("close", upstreamClosed);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"choices":[{"index":0,"delta":{"content":"start"}}]}\n\n');
    });
    upstream = mock.server;
    proxy = await startWith(mock.url);
    const client = new AbortController();
    const res = await fetch(`${proxy.url}/v1/chat/completions`, chat(true, client.signal));
    await res.body!.getReader().read();
    client.abort();
    await closed;
    expect((await fetchJson(`${proxy.url}/healthz`)).status).toBe(200);
  });

  it("returns 502 when upstream is unreachable", async () => {
    proxy = await startProxyServer({
      port: 0,
      engineFactory: regexEngine,
      config: { upstreamUrl: "http://127.0.0.1:9", ner: false },
      log: () => {},
    });

    const { status, body } = await fetchJson(`${proxy.url}/v1/models`);
    expect(status).toBe(502);
    expect((body as { error: string }).error).toBeTruthy();

    const events = await fetchJson(`${proxy.url}/admin/api/events?limit=1`);
    expect((events.body as { events: Array<{ status: string }> }).events[0]!.status).toBe("upstream_error");
  });
});
