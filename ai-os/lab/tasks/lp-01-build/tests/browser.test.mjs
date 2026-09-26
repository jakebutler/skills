import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { copy, startSite } from "./harness.mjs";

let site;
before(async () => {
  site = await startSite();
});
after(async () => site?.close());

test("hero uses the supplied copy verbatim", async () => {
  const { page, errors } = await site.open();
  assert.equal((await page.locator("h1").first().textContent()).trim(), copy.hero.headline);
  assert.ok((await page.locator("body").textContent()).includes(copy.hero.subheadline));
  assert.deepEqual(errors, []);
});

test("features render one article per supplied feature", async () => {
  const { page } = await site.open();
  const titles = (await page.locator("#features article h3").allTextContents()).map((text) => text.trim());
  assert.deepEqual(titles, copy.features.map((feature) => feature.title));
  const text = await page.locator("#features").textContent();
  for (const feature of copy.features) assert.ok(text.includes(feature.description));
});

test("pricing toggle switches every plan between monthly and annual", async () => {
  const { page } = await site.open();
  for (const plan of copy.pricing) assert.equal((await page.locator(`[data-price="${plan.id}"]`).textContent()).trim(), `$${plan.monthly}/mo`);
  const toggle = page.getByRole("button", { name: "Annual billing" });
  assert.equal(await toggle.getAttribute("aria-pressed"), "false");
  await toggle.click();
  assert.equal(await toggle.getAttribute("aria-pressed"), "true");
  for (const plan of copy.pricing) assert.equal((await page.locator(`[data-price="${plan.id}"]`).textContent()).trim(), `$${plan.annual}/mo`);
  assert.ok((await page.locator("#pricing").textContent()).includes("billed annually"));
  await toggle.click();
  for (const plan of copy.pricing) assert.equal((await page.locator(`[data-price="${plan.id}"]`).textContent()).trim(), `$${plan.monthly}/mo`);
});

test("FAQ answers expand and collapse, including by keyboard", async () => {
  const { page } = await site.open();
  const first = page.getByRole("button", { name: copy.faq[0].question });
  assert.equal(await first.getAttribute("aria-expanded"), "false");
  assert.equal(await page.getByText(copy.faq[0].answer).isVisible(), false);
  await first.focus();
  await page.keyboard.press("Enter");
  assert.equal(await first.getAttribute("aria-expanded"), "true");
  assert.equal(await page.getByText(copy.faq[0].answer).isVisible(), true);
  await page.keyboard.press("Space");
  assert.equal(await page.getByText(copy.faq[0].answer).isVisible(), false);
});

test("mobile navigation hides links behind an accessible Menu button", async () => {
  const mobile = await site.open({ width: 375, height: 800 });
  const menu = mobile.page.getByRole("button", { name: "Menu" });
  assert.equal(await menu.isVisible(), true);
  const link = mobile.page.getByRole("link", { name: copy.nav[1] });
  assert.equal(await link.isVisible(), false);
  await menu.click();
  assert.equal(await menu.getAttribute("aria-expanded"), "true");
  assert.equal(await link.isVisible(), true);
  const desktop = await site.open({ width: 1280, height: 900 });
  assert.equal(await desktop.page.getByRole("button", { name: "Menu" }).isVisible(), false);
  assert.equal(await desktop.page.getByRole("link", { name: copy.nav[1] }).isVisible(), true);
});

test("signup validates before sending anything", async () => {
  const { page } = await site.open();
  let requests = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/api/signup")) requests += 1;
  });
  await page.locator("#signup button[type=submit]").click();
  assert.equal((await page.locator("#signup [role=alert]").textContent()).trim(), "Enter a valid email");
  await page.getByLabel("Email").fill("not-an-email");
  await page.locator("#signup button[type=submit]").click();
  assert.equal((await page.locator("#signup [role=alert]").textContent()).trim(), "Enter a valid email");
  assert.equal(requests, 0);
});

test("signup shows loading then success", async () => {
  const { page, errors } = await site.open();
  await page.getByLabel("Email").fill("ada@example.com");
  const submit = page.locator("#signup button[type=submit]");
  await submit.click();
  assert.equal(await submit.isDisabled(), true);
  await page.getByText("Signing up…").waitFor({ timeout: 2_000 });
  await page.getByText(copy.signup.success).waitFor({ timeout: 5_000 });
  assert.deepEqual(errors, []);
});

test("signup failure is shown and the button re-enabled", async () => {
  const { page } = await site.open();
  await page.getByLabel("Email").fill("down@fail.test");
  const submit = page.locator("#signup button[type=submit]");
  await submit.click();
  await page.getByText(copy.signup.failure).waitFor({ timeout: 5_000 });
  assert.equal(await submit.isDisabled(), false);
});

test("interactive elements show a visible focus outline", async () => {
  const { page } = await site.open();
  await page.getByRole("button", { name: "Annual billing" }).focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  const outline = await page.evaluate(() => {
    const style = getComputedStyle(document.activeElement);
    return { style: style.outlineStyle, width: parseFloat(style.outlineWidth) };
  });
  assert.notEqual(outline.style, "none");
  assert.ok(outline.width > 0);
});
