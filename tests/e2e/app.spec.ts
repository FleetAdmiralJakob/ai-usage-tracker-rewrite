import { expect, test } from "@playwright/test";

test("dashboard and settings load through the live monitor", async ({ page, request }) => {
  await page.goto("/");

  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
  await expect(page.getByText("Active providers")).toBeVisible();

  await page.getByRole("link", { name: "Settings", exact: true }).click();

  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();

  const response = await request.get("http://127.0.0.1:5079/api/openapi.json");
  expect(response.ok()).toBeTruthy();

  const document = await response.json();
  expect(document.openapi).toBe("3.1.0");
  expect(document.paths["/api/usage"]).toBeTruthy();
});
