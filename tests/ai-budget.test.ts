import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { handler } from "../server/http";

const input = { problem: "3x+4=19", words: "", text: "3x=23" };
const sample = {
  ...input,
  text: undefined,
  image: "data:image/png;base64,AAAA",
  sampleId: "s2",
};
const transcript = {
  lines: [{ expression: "3x=23", unreadable: false, confidence: 0.9 }],
  hints: [],
};
const providerResponse = (content = JSON.stringify(transcript)) =>
  new Response(JSON.stringify({ choices: [{ message: { content } }] }));
const send = vi.fn(async () => providerResponse());

async function post(body: unknown = input) {
  const req = Object.assign(new IncomingMessage(new Socket()), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
  const res = new ServerResponse(req);
  const end = vi.spyOn(res, "end");
  await handler(req, res);
  return { res, body: JSON.parse(String(end.mock.calls[0]?.[0])) };
}

beforeEach(() => {
  vi.stubEnv("AI_PROVIDER", "openai");
  vi.stubEnv("AI_API_KEY", "x");
  vi.stubEnv("AI_MODEL", "test");
  vi.stubEnv("AI_BASE_URL", "https://example.test/v1");
  vi.stubEnv("RATE_LIMIT_SECRET", "x".repeat(32));
  vi.stubEnv("RATE_LIMIT_MAX", "8");
  vi.stubEnv("IP_RATE_MAX", "60");
  send.mockReset().mockImplementation(async () => providerResponse());
  vi.stubGlobal("fetch", send);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("同時に受けた要求もインスタンスの AI 呼び出し枠を共有し、次の10分枠で再開する", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(601_000);
  const responses = await Promise.all(Array.from({ length: 41 }, () => post()));
  expect(responses.filter(({ res }) => res.statusCode === 200)).toHaveLength(40);
  const [limited] = responses.filter(({ res }) => res.statusCode === 429);
  expect(limited?.res.getHeader("Retry-After")).toBe(599);
  expect(send).toHaveBeenCalledTimes(40);

  clock.mockReturnValue(1_200_000);
  expect((await post()).res.statusCode).toBe(200);
  expect(send).toHaveBeenCalledTimes(41);
});

it("AI の再試行も残り枠の範囲で行い、無料の見本は枠を使わない", async () => {
  vi.spyOn(Date, "now").mockReturnValue(1_801_000);
  vi.stubEnv("AI_PROVIDER", "mock");
  expect((await post(sample)).body).toMatchObject({
    mode: "mock",
    calls: 0,
    manual: false,
  });
  expect(send).not.toHaveBeenCalled();

  vi.stubEnv("AI_PROVIDER", "openai");
  expect((await post({})).res.statusCode).toBe(400);
  send.mockResolvedValueOnce(providerResponse(""));
  expect((await post()).body).toMatchObject({ calls: 2, manual: false });
  for (let i = 0; i < 37; i++) {
    expect((await post()).res.statusCode).toBe(200);
  }
  expect(send).toHaveBeenCalledTimes(39);

  send.mockResolvedValueOnce(providerResponse(""));
  expect((await post(sample)).res.statusCode).toBe(429);
  expect(send).toHaveBeenCalledTimes(40);

  vi.stubEnv("AI_PROVIDER", "mock");
  expect((await post(sample)).body).toMatchObject({
    mode: "mock",
    calls: 0,
    manual: false,
  });
  expect(send).toHaveBeenCalledTimes(40);
});
