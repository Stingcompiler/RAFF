import { expect, type Page } from "@playwright/test";

type NewItem = { code: string; name: string; price: string; category: string };

async function headers(page: Page) {
  const cookies = await page.context().cookies();
  return { "x-csrftoken": cookies.find((c) => c.name === "csrftoken")?.value ?? "" };
}

/** Items of a category of their own, so repricing them never touches the shared demo items. */
export async function importItems(page: Page, items: NewItem[]) {
  const csv = [
    "code,name_ar,name_en,generic_name,strength,dosage_form,category,classification," +
      "base_unit_ar,base_unit_en,sale_unit_ar,sale_unit_en,sale_unit_factor,barcode,price,reorder_level",
    ...items.map(
      (i) => `${i.code},${i.name},${i.name},,,,${i.category},otc,قرص,Tablet,,,,,${i.price},0`,
    ),
  ].join("\n");
  const preview = await page.request.post("/api/v1/catalog/imports/", {
    headers: await headers(page),
    multipart: { file: { name: "items.csv", mimeType: "text/csv", buffer: Buffer.from(csv) } },
  });
  expect(preview.ok(), await preview.text()).toBe(true);
  const { id } = await preview.json();
  const applied = await page.request.post(`/api/v1/catalog/imports/${id}/apply/`, {
    headers: await headers(page),
  });
  expect((await applied.json()).summary.created).toBe(items.length);
}

/** Save a receipt of one item (a draft unless `post`); returns its id. */
export async function receive(page: Page, code: string, cost: string, post = false) {
  const found = await page.request.get(`/api/v1/catalog/items/?q=${code}`);
  const item = (await found.json()).results[0];
  const suppliers = await (await page.request.get("/api/v1/suppliers/")).json();
  const saved = await page.request.post("/api/v1/purchasing/receipts/", {
    headers: await headers(page),
    data: {
      supplier_id: suppliers[0].id,
      supplier_invoice_no: `E2E-${code}`,
      invoice_date: "2026-10-22",
      lines: [
        {
          item_id: item.id,
          unit_id: item.sale_unit.id,
          quantity: 10,
          unit_cost: cost,
          batch_no: `B-${code}`,
          expiry_date: "2029-01-31",
        },
      ],
    },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  const { id } = await saved.json();
  if (post) {
    const posted = await page.request.post(`/api/v1/purchasing/receipts/${id}/post/`, {
      headers: { ...(await headers(page)), "idempotency-key": `e2e-${code}` },
    });
    expect(posted.ok(), await posted.text()).toBe(true);
  }
  return id as string;
}
