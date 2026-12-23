import { expect, test } from "@playwright/test";

import { signIn } from "../support/auth";
import { importItems, receive } from "../support/pricing";

test.describe("fast pricing (WO-40)", () => {
  test.beforeEach(async ({ page }) => {
    await signIn(page, "admin");
  });

  test("reprice a category: preview, leave one item out, approve once, history kept", async ({
    page,
  }) => {
    const n = Date.now() % 1000000;
    await importItems(page, [
      { code: `RPA-${n}`, name: `Alpha ${n}`, price: "1000", category: `rp${n}` },
      { code: `RPB-${n}`, name: `Beta ${n}`, price: "2000", category: `rp${n}` },
    ]);
    await page.goto("/inventory");
    await page.getByRole("link", { name: "تعديل الأسعار" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("تعديل الأسعار");
    await page.getByLabel("النسبة %").fill("15");
    await page.getByLabel("الفئة").selectOption({ label: `rp${n}` });
    await page.getByRole("button", { name: "معاينة الأسعار" }).click();

    const table = page.getByRole("table", { name: "مراجعة الأسعار" });
    await expect(table.getByRole("row", { name: new RegExp(`Alpha ${n}`) })).toContainText("1,150");
    await expect(table.getByRole("row", { name: new RegExp(`Beta ${n}`) })).toContainText("2,300");
    await page.getByRole("checkbox", { name: `تعديل سعر Beta ${n}` }).uncheck();

    await page.getByRole("button", { name: "اعتماد الأسعار" }).click();
    const confirm = page.getByRole("dialog", { name: "اعتماد الأسعار الجديدة" });
    await confirm.getByRole("button", { name: "اعتماد الأسعار" }).dblclick();
    await expect(
      page.getByRole("status").filter({ hasText: "تغيّرت أسعار 1 صنف (1 سعر)" }),
    ).toBeVisible();

    await page.goto("/inventory");
    await page.getByRole("searchbox", { name: "بحث في الأصناف" }).fill(`RPB-${n}`);
    await expect(page.getByRole("row", { name: new RegExp(`Beta ${n}`) })).toContainText("2,000");
    await page.getByRole("searchbox", { name: "بحث في الأصناف" }).fill(`RPA-${n}`);
    await page.getByRole("row", { name: new RegExp(`Alpha ${n}`) }).click();
    const drawer = page.getByRole("dialog");
    await drawer.getByRole("tab", { name: "الأسعار" }).click();
    // Both of today's prices are in the history, newest first.
    await expect(drawer.getByRole("tabpanel")).toContainText(/1,150[\s\S]*1,150[\s\S]*1,000/);
  });

  test("a receipt warns below cost, then sets the suggested price", async ({ page }) => {
    const code = `RCP-${Date.now() % 1000000}`;
    await importItems(page, [{ code, name: code, price: "500", category: code.toLowerCase() }]);
    const id = await receive(page, code, "600");
    await page.goto(`/purchases/${id}`);
    const row = page.getByRole("table", { name: "أسعار البيع" }).getByRole("row", {
      name: new RegExp(code),
    });
    await expect(row).toContainText("تحت التكلفة");
    await expect(row).toContainText("720"); // 600 + 20%
    await expect(row.getByRole("spinbutton")).toHaveCount(0); // a draft sets no price

    await page.getByRole("button", { name: "اعتماد الاستلام" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "اعتماد الاستلام" }).click();
    await expect(row.getByRole("spinbutton")).toHaveValue("720");
    await row.getByRole("spinbutton").fill("750");
    await page.getByRole("button", { name: "اعتماد الأسعار" }).click();
    await expect(page.getByRole("status").filter({ hasText: "تغيّر 1 سعر" })).toBeVisible();
    await expect(row).toContainText("مناسب");
    await expect(row).toContainText("750");
  });
});
