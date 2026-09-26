import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { copy, startSite } from "./harness.mjs";

let site;
before(async () => {
  site = await startSite();
});
after(async () => site?.close());
const savingsFor = (plan) => copy.pricing_savings_label.replace("{percent}", String(Math.round((1 - plan.annual / plan.monthly) * 100)));

test("savings badges appear only for annual billing", async () => {
  const { page, errors } = await site.open();
  for (const plan of copy.pricing) {
    const badge = page.locator(`[data-savings="${plan.id}"]`);
    assert.equal((await badge.count()) === 0 || !(await badge.isVisible()), true, `${plan.id} hidden when monthly`);
  }
  await page.getByRole("button", { name: "Annual billing" }).click();
  for (const plan of copy.pricing) {
    assert.equal((await page.locator(`[data-savings="${plan.id}"]`).textContent()).trim(), savingsFor(plan));
    assert.equal((await page.locator(`[data-price="${plan.id}"]`).textContent()).trim(), `$${plan.annual}/mo`);
  }
  assert.deepEqual(errors, []);
});

test("team size is required and nothing is sent without it", async () => {
  const { page } = await site.open();
  let requests = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/api/signup")) requests += 1;
  });
  const select = page.getByLabel(copy.signup.teamSizeLabel);
  assert.deepEqual((await select.locator("option").allTextContents()).map((text) => text.trim()).filter(Boolean), copy.signup.teamSizes);
  await page.getByLabel("Email").fill("ada@example.com");
  await page.locator("#signup button[type=submit]").click();
  assert.equal((await page.locator("#signup [role=alert]").textContent()).trim(), copy.signup.teamSizeError);
  assert.equal(requests, 0);
});

test("the request carries email and team size, then succeeds", async () => {
  const { page } = await site.open();
  const body = new Promise((resolve) => page.on("request", (request) => request.url().endsWith("/api/signup") && resolve(JSON.parse(request.postData()))));
  await page.getByLabel("Email").fill("ada@example.com");
  await page.getByLabel(copy.signup.teamSizeLabel).selectOption("6-20");
  await page.locator("#signup button[type=submit]").click();
  assert.deepEqual(await body, { email: "ada@example.com", teamSize: "6-20" });
  await page.getByText(copy.signup.success).waitFor({ timeout: 5_000 });
});

test("regression: failure state and email validation still work", async () => {
  const { page } = await site.open();
  await page.locator("#signup button[type=submit]").click();
  assert.equal((await page.locator("#signup [role=alert]").textContent()).trim(), "Enter a valid email");
  await page.getByLabel("Email").fill("down@fail.test");
  await page.getByLabel(copy.signup.teamSizeLabel).selectOption("1-5");
  const submit = page.locator("#signup button[type=submit]");
  await submit.click();
  await page.getByText(copy.signup.failure).waitFor({ timeout: 5_000 });
  assert.equal(await submit.isDisabled(), false);
});

test("regression: hero, features and FAQ keyboard behavior", async () => {
  const { page } = await site.open();
  assert.equal((await page.locator("h1").first().textContent()).trim(), copy.hero.headline);
  assert.equal(await page.locator("#features article").count(), copy.features.length);
  const first = page.getByRole("button", { name: copy.faq[0].question });
  await first.focus();
  await page.keyboard.press("Enter");
  assert.equal(await page.getByText(copy.faq[0].answer).isVisible(), true);
});

test("regression: mobile Menu", async () => {
  const { page } = await site.open({ width: 375, height: 800 });
  const menu = page.getByRole("button", { name: "Menu" });
  await menu.click();
  assert.equal(await page.getByRole("link", { name: copy.nav[1] }).isVisible(), true);
});

test("regression: pricing toggles back to monthly", async () => {
  const { page } = await site.open();
  const toggle = page.getByRole("button", { name: "Annual billing" });
  await toggle.click();
  await toggle.click();
  for (const plan of copy.pricing) assert.equal((await page.locator(`[data-price="${plan.id}"]`).textContent()).trim(), `$${plan.monthly}/mo`);
});
