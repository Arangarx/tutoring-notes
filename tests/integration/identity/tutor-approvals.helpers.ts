import { expect, type Page } from "@playwright/test";

export async function openTutorApprovals(page: Page): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await page.goto("/admin/tutor-approvals", { waitUntil: "domcontentloaded" });
    } catch {
      if (attempt === 2) throw new Error("Failed to open /admin/tutor-approvals after 3 attempts");
      await page.waitForTimeout(1_000);
      continue;
    }

    try {
      await expect(page.getByRole("heading", { name: "Tutor approvals" })).toBeVisible({
        timeout: 10_000,
      });
      return;
    } catch (error) {
      if (attempt === 2) throw error;
      await page.waitForTimeout(1_000);
    }
  }
}
