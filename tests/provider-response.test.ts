import { createServer } from "node:http";
import { expect, it, vi } from "vitest";
import { createProvider } from "../server/providers";
import { transcribe } from "../src/core/provider";

const env = {
  AI_PROVIDER: "openai",
  AI_API_KEY: "test-placeholder",
  AI_MODEL: "test",
  AI_BASE_URL: "https://example.test/v1",
};
const input = { problem: "3x+4=19", text: "3x=23", words: "" };
const transcript = {
  lines: [{ expression: "3x=23", unreadable: false, confidence: 0.9 }],
  hints: [],
};
const envelope = (content: unknown) => ({
  choices: [{ message: { content: JSON.stringify(content) } }],
});
const limit = 256 * 1024;

function streamedResponse(chunks: Uint8Array[], init?: ResponseInit) {
  let index = 0;
  const pull = vi.fn(
    (controller: ReadableStreamDefaultController<Uint8Array>) => {
      const chunk = chunks[index++];
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    },
  );
  const cancel = vi.fn();
  const body = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
  return { response: new Response(body, init), pull, cancel };
}

it("宣言された応答サイズが上限を超えたら読み始めずに中止する", async () => {
  const bytes = Buffer.from(JSON.stringify(envelope(transcript)));
  const { response, pull, cancel } = streamedResponse([bytes], {
    headers: { "Content-Length": String(limit + 1) },
  });
  const provider = createProvider(env, async () => response);
  await expect(provider.read(input, false)).rejects.toThrow(
    "Provider response too large",
  );
  expect(pull).not.toHaveBeenCalled();
  expect(cancel).toHaveBeenCalledTimes(1);
});

it.each([
  { label: "省略", headers: undefined },
  { label: "実際より小さい値", headers: { "Content-Length": "1024" } },
])(
  "応答サイズの宣言が$labelでも実際のバイト数で読み取りを中止する",
  async ({ headers }) => {
    const bytes = Buffer.from(
      JSON.stringify({
        ...envelope(transcript),
        detail: "あ".repeat(90_000),
      }),
    );
    const { response, pull, cancel } = streamedResponse(
      [
        bytes.subarray(0, limit / 2),
        bytes.subarray(limit / 2),
        Buffer.from(" "),
      ],
      { headers },
    );
    const provider = createProvider(env, async () => response);
    await expect(provider.read(input, false)).rejects.toThrow(
      "Provider response too large",
    );
    expect(pull).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalledTimes(1);
  },
);

it.each([
  { label: "省略", headers: undefined },
  { label: "小さい値", headers: { "Content-Length": "1024" } },
  { label: "上限を超える値", headers: { "Content-Length": String(limit + 1) } },
])(
  "エラー応答はサイズの宣言が$labelでも本体を読まずに中止する",
  async ({ headers }) => {
    const { response, pull, cancel } = streamedResponse(
      [new Uint8Array(limit + 1)],
      {
        status: 500,
        headers,
      },
    );
    const send = vi.fn(async () => response);
    const result = await transcribe(input, createProvider(env, send));
    expect(result).toMatchObject({ calls: 1, manual: true });
    expect(send).toHaveBeenCalledTimes(1);
    expect(pull).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
  },
);

it("バイト上限以内の日本語を含む正常な応答を受け付ける", async () => {
  const quote = "移項すると符号が変わる。".repeat(40);
  const expected = { ...transcript, hints: [{ ruleId: "move-sign", quote }] };
  const bytes = Buffer.from(JSON.stringify(envelope(expected)));
  const split = bytes.findIndex((byte) => byte >= 0xe0) + 1;
  const { response, cancel } = streamedResponse(
    [
      bytes.subarray(0, split),
      bytes.subarray(split),
      Buffer.alloc(limit - bytes.length, 32),
    ],
    { headers: { "Content-Length": String(limit) } },
  );
  const provider = createProvider(env, async () => response);
  expect(await transcribe({ ...input, words: quote }, provider)).toMatchObject({
    calls: 1,
    manual: false,
    transcript: expected,
  });
  expect(cancel).not.toHaveBeenCalled();
});

it("提供元の転送先へ読み取り要求を送らない", async () => {
  const providerRequest = vi.fn();
  const destinationRequest = vi.fn();
  const server = createServer((req, res) => {
    if (req.url === "/v1/chat/completions") {
      providerRequest();
      res.writeHead(307, { Location: "/destination" }).end();
    } else {
      destinationRequest();
      res.end(JSON.stringify(envelope(transcript)));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  try {
    const provider = createProvider(env, (_url, init) =>
      fetch(`http://127.0.0.1:${port}/v1/chat/completions`, init),
    );
    const result = await transcribe(input, provider);
    expect(providerRequest).toHaveBeenCalledTimes(1);
    expect(destinationRequest).not.toHaveBeenCalled();
    expect(result).toMatchObject({ calls: 1, manual: true });
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
