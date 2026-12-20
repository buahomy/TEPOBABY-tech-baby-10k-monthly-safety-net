import { expect, test } from "@playwright/test";

// People for a role: track who you DM'd about a saved job and where each conversation stands.
// Runs as a guest (the recruiter demo saves a few jobs), so everything is kept in this browser.

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => localStorage.clear());
  await page.goto("/");
  await page.getByRole("button", { name: /30-second demo/i }).click();
  await expect(page.locator(".posting-row").first()).toBeVisible();
  await page.getByRole("navigation", { name: "Main" }).getByRole("button", { name: "Profile" }).click();
});

test("add a person to a saved job, update their status, and keep it after reload", async ({ page }) => {
  const peopleBtn = page.locator(".people-btn").first();
  await expect(peopleBtn).toHaveText(/People$/);
  await peopleBtn.click();

  const panel = page.getByRole("dialog", { name: /^People for / });
  await expect(panel).toBeVisible();
  // With nobody yet, the form opens straight away.
  await panel.getByLabel("Name *").fill("Jordan Lee");
  await panel.getByLabel("Who they are").fill("Recruiter");
  await panel.getByLabel("LinkedIn or other link").fill("linkedin.com/in/jordan-lee");
  await panel.getByRole("radio", { name: "DM sent" }).click();
  await panel.getByLabel("Notes").fill("Sent a note on Monday");
  await panel.getByRole("button", { name: "Add person" }).click();

  const link = panel.getByRole("link", { name: /Jordan Lee/ });
  await expect(link).toHaveAttribute("href", "https://linkedin.com/in/jordan-lee");
  await panel.getByLabel("Status for Jordan Lee").selectOption("chat_scheduled");
  await expect(panel.locator(".rp-counts")).toContainText("Coffee chat set · 1");

  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(peopleBtn).toContainText("People · 1");
  await expect(peopleBtn).toContainText("☕ 1");

  await page.reload();
  await page.getByRole("navigation", { name: "Main" }).getByRole("button", { name: "Profile" }).click();
  await expect(page.locator(".people-btn").first()).toContainText("People · 1");
  await page.locator(".people-btn").first().click();
  await expect(page.getByLabel("Status for Jordan Lee")).toHaveValue("chat_scheduled");
  await expect(page.getByText("Sent a note on Monday")).toBeVisible();
});

test("name is required and a person can be removed", async ({ page }) => {
  await page.locator(".people-btn").first().click();
  const panel = page.getByRole("dialog", { name: /^People for / });
  await panel.getByRole("button", { name: "Add person" }).click();
  await expect(panel.getByText("Add a name.")).toBeVisible();
  await panel.getByLabel("Name *").fill("Sam Park");
  await panel.getByRole("button", { name: "Add person" }).click();
  await panel.getByRole("button", { name: "Remove" }).click();
  await expect(panel.getByText(/No one yet/)).toBeVisible();
});

test("Connect tab opens the same people list for the picked job", async ({ page }) => {
  await page.getByRole("navigation", { name: "Main" }).getByRole("button", { name: "Connect" }).click();
  await page.locator(".cx-job").first().click();
  await page.locator(".cx-people .people-btn").click();
  await expect(page.getByRole("dialog", { name: /^People for / })).toBeVisible();
});
