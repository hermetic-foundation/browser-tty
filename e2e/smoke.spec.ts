import { expect, test } from "@playwright/test";

test("serves the browser application from the production build", async ({
  page,
}) => {
  const response = await page.goto("/");

  expect(response?.ok()).toBe(true);
  await expect(page).toHaveTitle("browser-tty");
  await expect(page.getByRole("heading", { name: "browser-tty" })).toBeVisible();
  await expect(page.getByText("Terminal engine initializing…")).toBeVisible();
});
