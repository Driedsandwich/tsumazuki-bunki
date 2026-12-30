import { test, expect, type Page } from "@playwright/test";

const base = new URL(process.env.APP_URL ?? "http://127.0.0.1:5173");
if (!["127.0.0.1", "localhost", "[::1]"].includes(base.hostname))
  throw new Error("Use a local app URL for the diagnosis tests.");

test.beforeEach(async ({ context }) => {
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === base.origin
      ? route.continue()
      : route.abort(),
  );
});

const submit = (page: Page) => page.locator(".new-answer .primary");
const advance = (page: Page) => page.locator(".transcript-panel .primary");
const back = (page: Page) => page.getByRole("button", { name: "← 入力へ戻る" });
const photo = (page: Page) => page.locator("#photo");
const line = (page: Page, index = 0) => page.locator("#line-" + index);
const lineLabel = (page: Page, index: number) =>
  page.locator(`label[for="line-${index}"]`);
const expression = (
  expression: string,
  confidence = 1,
  unreadable = false,
) => ({
  expression,
  confidence,
  unreadable,
});
const quote = { ruleId: "divide-sign", quote: "4で割った" };
const reading = (lines = [expression("x=5")], hints = [quote]) => ({
  mode: "live",
  calls: 1,
  manual: false,
  message: "読み取りました。",
  transcript: { lines, hints },
});

async function openLive(page: Page, response = reading()) {
  let posts = 0;
  await page.route("**/api/analyze", (route) => {
    if (route.request().method() === "GET")
      return route.fulfill({ json: { mode: "live" } });
    posts++;
    return route.fulfill({ json: response });
  });
  await page.goto(base.href);
  await expect(page.locator(".mode")).toContainText("AI で読み取り可能");
  return () => posts;
}

async function input(page: Page, problem: string, work: string, words = "") {
  await page.locator("#problem").fill(problem);
  await page.locator("#work").fill(work);
  await page.locator("#words").fill(words);
}

async function confirm(page: Page) {
  await page.getByRole("checkbox").check();
  await advance(page).click();
}

async function example(page: Page) {
  await page.locator(".demo-start").click();
}

async function photoFile(page: Page) {
  return {
    name: "answer.png",
    mimeType: "image/png",
    buffer: await page.locator(".brand").screenshot(),
  };
}

test("keeps follow-up input and practice marks when revisiting unchanged work", async ({
  page,
}) => {
  await page.goto(base.href);
  await example(page);
  await confirm(page);
  const answer = page.locator("#branch-answer");
  const edit = page.getByRole("button", { name: "途中式を直す", exact: true });
  await answer.fill("22/2");
  await page.getByText("元の画像と読み取りを見直す").click();
  await confirm(page);
  await expect(answer).toHaveValue("22/2");
  await page.getByRole("button", { name: "この答えで候補を絞る" }).click();
  await page.locator("#practice-0").fill("1");
  await page.locator(".practice button").first().click();
  await page.locator("#practice-1").fill("2");
  await edit.click();
  await confirm(page);
  await expect(page.locator(".recorded-answer .math")).toHaveAttribute(
    "aria-label",
    "x=11",
  );
  await expect(page.locator(".practice-correct")).toHaveCount(1);
  await expect(page.locator("#practice-1")).toHaveValue("2");
  await edit.click();
  await line(page, 2).fill("x=-3");
  await confirm(page);
  await expect(answer).toHaveValue("");
  await expect(page.locator(".practice")).toHaveCount(0);
});

test("prevents attaching a different photo to a spent reading", async ({
  page,
}) => {
  const posts = await openLive(page);
  await input(page, "-4x=20", "x=5", quote.quote);
  await submit(page).click();
  await back(page).click();
  await expect(photo(page)).toBeDisabled();
  await expect(page.locator("#work")).toBeEditable();
  expect(posts()).toBe(1);
});

test("keeps confidence and the verified quote through unchanged input", async ({
  page,
}) => {
  const posts = await openLive(page, reading([expression("x=5", 0.4)]));
  await input(page, "-4x=20", "x=5", quote.quote);
  await submit(page).click();
  await expect(page.locator(".warning-tag")).toContainText("40%");
  await back(page).click();
  await submit(page).click();
  await expect(page.locator(".warning-tag")).toContainText("40%");
  await confirm(page);
  await expect(page.locator("blockquote")).toContainText(quote.quote);
  expect(posts()).toBe(1);
});

test("revisits an unchanged example without making a reading request", async ({
  page,
}) => {
  const posts = await openLive(page);
  await example(page);
  await back(page).click();
  await expect(submit(page)).toHaveText("途中式を確認する →");
  await submit(page).click();
  await confirm(page);
  await expect(page.locator("#branch-answer")).toBeVisible();
  expect(posts()).toBe(0);
});

test("shows that no matching mistake was found in the answer sheet", async ({
  page,
}) => {
  await page.goto(base.href);
  await input(page, "2x=10", "x=123");
  await submit(page).click();
  await confirm(page);
  await expect(page.locator("h1")).toHaveText("特定できない");
  await expect(page.locator(".line-annotation")).toContainText(
    "特定できませんでした",
  );
});

test("preserves typed lines when a reading returns different equations", async ({
  page,
}) => {
  const posts = await openLive(
    page,
    reading([expression("-4x=20", 0.4), expression("x=-5")]),
  );
  const work = "-4x=20\n-4x=20\nx=5";
  await input(page, "-4x=20", work, quote.quote);
  await submit(page).click();
  await back(page).click();
  await expect(page.locator("#work")).toHaveValue(work);
  await submit(page).click();
  await expect(page.locator(".warning-tag")).toContainText("40%");
  await expect(page.locator(".transcript-panel")).toContainText(
    "手入力と異なる",
  );
  await confirm(page);
  await expect(page.locator(".conclusion")).toContainText("マイナスを落とす");
  expect(posts()).toBe(1);
});

test("preserves pasted text and stops at the limits in input and review", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto(base.href);
  await input(page, "x=12", "x=12");
  const longEquation = "x=" + "0".repeat(237) + "12";
  async function paste(
    selector: string,
    value: string,
    limit: number,
    review = false,
  ) {
    await page.evaluate((text) => navigator.clipboard.writeText(text), value);
    const field = page.locator(selector);
    await field.selectText();
    await page.keyboard.press("ControlOrMeta+v");
    await expect(field).toHaveValue(value);
    if (review) await page.getByRole("checkbox").check();
    await expect(page.getByRole("alert")).toContainText(String(limit));
    await expect(review ? advance(page) : submit(page)).toBeDisabled();
  }
  for (const [selector, value, limit, original] of [
    ["#problem", longEquation, 240, "x=12"],
    ["#work", " ".repeat(4997) + "x=12", 5000, "x=12"],
    ["#words", "あ".repeat(1000) + "。", 1000, ""],
  ] as const) {
    await paste(selector, value, limit);
    await page.locator(selector).fill(original);
  }
  await submit(page).click();
  await page.getByText("問題の式を修正").click();
  for (const selector of ["#review-problem", "#line-0"]) {
    await paste(selector, longEquation, 240, true);
    await page.locator(selector).fill("x=12");
  }
  await confirm(page);
  await expect(page.locator("h1")).toHaveText("途中式の答えは変わっていません");
});

test("displays the subtraction sign between x and the fraction", async ({
  page,
}) => {
  await page.goto(base.href);
  await input(page, "x-1/2=3", "x=5/2");
  await submit(page).click();
  await confirm(page);
  const problem = page.locator(".sheet-problem .math");
  await expect(problem).toContainText("x−");
  await expect(problem.locator(".fraction span")).toHaveText(["1", "2"]);
});

test("returns to typing when a replacement photo is removed during preparation", async ({
  page,
}) => {
  await page.goto(base.href);
  const file = await photoFile(page);
  await photo(page).setInputFiles(file);
  const remove = page.getByRole("button", { name: "写真を外して手入力する" });
  await expect(remove).toBeVisible();
  await page.evaluate(() => {
    window.createImageBitmap = () =>
      new Promise((_, reject) => {
        window.addEventListener(
          "resume-decode",
          () => reject(new Error("画像を開けませんでした。")),
          { once: true },
        );
      });
  });
  await photo(page).setInputFiles(file);
  await expect(page.getByRole("status")).toContainText("準備");
  await remove.click();
  await page.evaluate(() => window.dispatchEvent(new Event("resume-decode")));
  await expect(page.locator("#work")).toBeEditable();
  await expect(page.getByRole("status")).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("only reuses confidence for the same problem and photo, with edited lines marked manual", async ({
  page,
}) => {
  const posts = await openLive(
    page,
    reading([expression("-4x=20", 0.6), expression("x=?", 0.27, true)]),
  );
  await input(page, "-4x=20", "", quote.quote);
  await photo(page).setInputFiles(await photoFile(page));
  await expect(page.locator(".answer-image")).toBeVisible();
  await submit(page).click();
  await expect(lineLabel(page, 1)).toContainText("27%");
  await line(page, 1).fill("x=5");
  await back(page).click();
  await submit(page).click();
  await expect(lineLabel(page, 0)).toContainText("60%");
  await expect(lineLabel(page, 1)).toContainText("手入力");
  await back(page).click();
  await page.locator("#problem").fill("-6x=30");
  await submit(page).click();
  await expect(page.locator(".warning-tag")).toHaveCount(0);
  await expect(page.locator(".transcript-panel")).toContainText(
    "手入力の途中式",
  );
  expect(posts()).toBe(1);
});

test("treats full-width and half-width versions of the same equation as matching", async ({
  page,
}) => {
  const posts = await openLive(page, reading([expression("x=4", 0.95)], []));
  await input(page, "０．５ｘ＋１＝３", "ｘ ＝ ４", "係数で割りました。");
  await submit(page).click();
  await expect(line(page)).toHaveValue("ｘ ＝ ４");
  await expect(page.locator(".transcript-panel")).toContainText(
    "読み取りました。",
  );
  await expect(lineLabel(page, 0)).toContainText("95%");
  await confirm(page);
  await expect(page.locator("h1")).toHaveText("途中式の答えは変わっていません");
  expect(posts()).toBe(1);
});
