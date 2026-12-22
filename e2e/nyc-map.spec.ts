import { expect, test } from "@playwright/test";

// Home → NYC startup map: startups with an office in Manhattan or Brooklyn as logo pins; a card with
// office, careers email, phone, stage and entry-level roles; "Track outreach" opens People for it.
// Runs as a guest, so outreach is kept in this browser.

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => localStorage.clear());
  await page.goto("/");
  await page.getByRole("button", { name: /30-second demo/i }).click();
  await expect(page.locator(".posting-row").first()).toBeVisible();
});

test("open the map, see a startup's details, and track outreach to it", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await page.getByRole("button", { name: /Open the NYC startup map/ }).click();
  const map = page.getByTestId("nyc-map");
  await expect(map).toBeVisible();
  await expect(page.locator(".nm-stats")).toContainText("on the map");

  // The list under the map flies to a startup and opens its card.
  const first = page.locator(".nm-list .nm-row").first();
  const name = (await first.locator(".nm-row-name").innerText()).split("\n")[0].trim();
  await first.click();
  const card = page.getByRole("dialog", { name });
  await expect(card).toBeVisible();
  for (const label of ["Office", "Careers email", "Phone", "Careers"]) await expect(card.getByText(label, { exact: true })).toBeVisible();
  await expect(card).toContainText(/YC |Backed by/);
  await expect(card).toContainText("Entry-level & new grad");

  // Logo pins render once the map has loaded.
  await expect(page.locator(".nm-pin").first()).toBeAttached({ timeout: 15000 });

  await card.getByRole("button", { name: "👥 Track outreach" }).click();
  const panel = page.getByRole("dialog", { name: /^People for / });
  await expect(panel).toBeVisible();
  await panel.getByLabel("Name *").fill("Sam Rivera");
  await panel.getByLabel("Who they are").fill("Founder");
  await panel.getByRole("button", { name: "Add person" }).click();
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();

  await expect(page.locator(".nm-stats .is-good")).toContainText("1/");
  await expect(card.getByRole("button", { name: "👥 People · 1" })).toBeVisible();

  // It's on My Jobs too, with the person.
  await page.getByRole("navigation", { name: "Main" }).getByRole("button", { name: "Profile" }).click();
  await expect(page.getByText("New grad outreach").first()).toBeVisible();
  expect(errors).toEqual([]);
});

test("filters narrow the list", async ({ page }) => {
  await page.getByRole("button", { name: /Open the NYC startup map/ }).click();
  await expect(page.locator(".nm-list .nm-row").first()).toBeVisible();
  const all = await page.locator(".nm-stats b").first().innerText();

  await page.getByRole("group", { name: "Borough" }).getByRole("button", { name: "Brooklyn" }).click();
  await expect(page.locator(".nm-row-detail").first()).toContainText("Brooklyn");

  await page.getByRole("group", { name: "Borough" }).getByRole("button", { name: "Both" }).click();
  await page.getByRole("group", { name: "Show" }).getByRole("button", { name: /Entry-level roles open/ }).click();
  await expect(page.locator(".nm-list .nm-row").first().locator(".nm-tag--roles")).toBeVisible();

  await page.getByRole("group", { name: "Show" }).getByRole("button", { name: "All", exact: true }).click();
  await page.getByLabel("Search startups").fill("zzzz-no-such-startup");
  await expect(page.getByText("No startups match")).toBeVisible();
  expect(Number(all)).toBeGreaterThan(50);
});
