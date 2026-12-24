import { getLocale } from "next-intl/server";
import { redirect } from "next/navigation";

import { RepricingScreen } from "@/features/catalog/RepricingScreen";
import { serverGet } from "@/lib/api/server";
import type { Schemas } from "@/lib/api/types";
import { requireMe } from "@/lib/session";

export default async function RepricingPage() {
  const me = await requireMe();
  if (!me.permissions.includes("inventory.manage")) redirect("/inventory");
  const [options, categories, suppliers] = await Promise.all([
    serverGet<Schemas["RepricingOptions"]>("/catalog/repricing/"),
    serverGet<Schemas["Category"][]>("/catalog/categories/"),
    serverGet<Schemas["Supplier"][]>("/suppliers/"),
  ]);
  if (!options) redirect("/inventory");
  return (
    <RepricingScreen
      ar={(await getLocale()) === "ar"}
      options={options}
      categories={categories ?? []}
      suppliers={suppliers ?? []}
    />
  );
}
