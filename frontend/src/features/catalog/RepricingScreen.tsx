"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { type FormEvent, useState } from "react";

import { PageHeader } from "@/components/shell/PageHeader";
import { Badge } from "@/components/ui/Badge";
import { Button, buttonClasses } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/Dialog";
import { Field, Select, TextInput } from "@/components/ui/Field";
import { Panel } from "@/components/ui/Panel";
import { StatTile } from "@/components/ui/StatTile";
import {
  type Column,
  NumberCell,
  TableEmpty,
  TableHead,
  TableRow,
  TextCell,
} from "@/components/ui/Table";
import { useToast } from "@/components/ui/Toast";
import { apiSend } from "@/lib/api/browser";
import type { Schemas } from "@/lib/api/types";
import { cn } from "@/lib/cn";
import { amount } from "@/lib/format";

import { pick } from "./labels";

type Preview = Schemas["RepricingPreview"];
type Rule = Schemas["RepricingRule"];
type Mode = "percent" | "markup";

const DASH = "—";
const SHOWN = 300;

type Props = {
  ar: boolean;
  options: Schemas["RepricingOptions"];
  categories: Schemas["Category"][];
  suppliers: Schemas["Supplier"][];
};

/** Bulk repricing: choose a rule, review every new price, then approve once. */
export function RepricingScreen({ ar, options, categories, suppliers }: Props) {
  const t = useTranslations("repricing");
  const toast = useToast();
  const [mode, setMode] = useState<Mode>("percent");
  const [rule, setRule] = useState<Rule | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(new Set());
  const [shown, setShown] = useState(SHOWN);
  const [busy, setBusy] = useState<"preview" | "apply" | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One key per approval: a resend after a lost reply must not raise the prices twice.
  const [key, setKey] = useState("");

  /** The table always belongs to the rule on screen: changing the rule hides it. */
  function reset() {
    setPreview(null);
    setError(null);
  }

  async function show(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const next: Rule = {
      mode,
      percent: String(f.get("percent")),
      rounding: Number(f.get("rounding")) as Rule["rounding"],
      only_increase: f.get("only_increase") === "on",
      category: String(f.get("category")),
      supplier_id: String(f.get("supplier_id")) || null,
    };
    setBusy("preview");
    setError(null);
    const res = await apiSend<Preview>("POST", "/catalog/repricing/preview/", next);
    setBusy(null);
    if (!res.ok) {
      setPreview(null);
      setError(`✕ ${t(res.status === 400 ? "errors.invalid" : "errors.failed")}`);
      return;
    }
    setRule(next);
    // Losses first: they are what the reviewer must not miss.
    const rows = [...res.data.rows].sort((a, b) => Number(b.below_cost) - Number(a.below_cost));
    setPreview({ ...res.data, rows });
    setExcluded(new Set());
    setShown(SHOWN);
    setKey(crypto.randomUUID());
  }

  function toggle(itemId: string) {
    setExcluded((prev) => {
      const next = new Set(prev);
      if (!next.delete(itemId)) next.add(itemId);
      return next;
    });
    setKey(crypto.randomUUID());
  }

  async function apply() {
    if (!preview || !rule) return;
    setBusy("apply");
    const res = await apiSend<Schemas["RepricingResult"]>(
      "POST",
      "/catalog/repricing/",
      { ...rule, digest: preview.digest, excluded: [...excluded] },
      { idempotencyKey: key },
    );
    setBusy(null);
    setConfirm(false);
    if (!res.ok) {
      const stale = res.error?.detail === "prices_changed";
      if (stale) setPreview(null);
      setError(`✕ ${t(stale ? "errors.prices_changed" : "errors.failed")}`);
      return;
    }
    toast.push("success", t("applied", { items: res.data.items, prices: res.data.prices }));
    setPreview(null);
  }

  const rows = preview?.rows ?? [];
  const chosen = rows.filter((r) => !excluded.has(r.item_id));
  const items = new Set(chosen.map((r) => r.item_id)).size;
  const losing = chosen.filter((r) => r.below_cost).length;
  const columns: Column[] = [
    { header: t("colInclude"), width: "60px" },
    { header: t("colItem"), width: "minmax(0,1.6fr)" },
    { header: t("colUnit"), width: "90px" },
    { header: t("colCost"), width: "100px", numeric: true },
    { header: t("colOld"), width: "100px", numeric: true },
    { header: t("colNew"), width: "100px", numeric: true },
    { header: t("colNotes"), width: "130px" },
  ];

  return (
    <>
      <PageHeader
        title={t("title")}
        actions={
          <Link
            href="/inventory"
            className={cn(buttonClasses({ variant: "outline" }), "no-underline")}
          >
            {t("back")}
          </Link>
        }
      />
      {/* One wrapper: the shell's column would otherwise squash the cards to fit the screen. */}
      <div className="grid grid-cols-[minmax(0,1fr)] gap-[16px]">
        <Panel title={t("rule")}>
          <form onSubmit={show} onChange={reset} className="grid gap-[12px] p-[16px]">
            <div className="grid grid-cols-3 gap-[12px] max-[900px]:grid-cols-2 max-[600px]:grid-cols-1">
              <Field className="content-start" label={t("mode")}>
                {({ id }) => (
                  <Select
                    id={id}
                    name="mode"
                    value={mode}
                    onChange={(e) => setMode(e.target.value as Mode)}
                  >
                    <option value="percent">{t("modePercent")}</option>
                    <option value="markup">{t("modeMarkup")}</option>
                  </Select>
                )}
              </Field>
              <Field
                className="content-start"
                label={t("percent")}
                help={t(mode === "percent" ? "percentHelp" : "markupHelp")}
              >
                {({ id, describedBy }) => (
                  <TextInput
                    key={mode}
                    id={id}
                    aria-describedby={describedBy}
                    name="percent"
                    type="number"
                    dir="ltr"
                    className="num"
                    min={-90}
                    max={500}
                    step="0.01"
                    defaultValue={mode === "markup" ? options.markup_pct : ""}
                    required
                  />
                )}
              </Field>
              <Field className="content-start" label={t("rounding")}>
                {({ id }) => (
                  <Select id={id} name="rounding" defaultValue={options.rounding}>
                    {options.roundings.map((step) => (
                      <option key={step} value={step}>
                        {step === 1 ? t("roundOne") : t("roundTo", { step })}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
              <Field className="content-start" label={t("category")}>
                {({ id }) => (
                  <Select id={id} name="category" defaultValue="">
                    <option value="">{t("allCategories")}</option>
                    {categories.map((c) => (
                      <option key={c.id} value={c.code}>
                        {pick(ar, c)}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
              <Field className="content-start" label={t("supplier")}>
                {({ id }) => (
                  <Select id={id} name="supplier_id" defaultValue="">
                    <option value="">{t("allSuppliers")}</option>
                    {suppliers.map((s) => (
                      <option key={s.id} value={s.id}>
                        {pick(ar, s)}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
              <label className="flex min-h-[44px] cursor-pointer items-center gap-[8px] text-body">
                <input
                  type="checkbox"
                  name="only_increase"
                  defaultChecked
                  className="size-[20px]"
                />
                {t("onlyIncrease")}
              </label>
            </div>
            <div>
              <Button type="submit" size="lg" disabled={busy !== null}>
                {busy === "preview" ? t("previewing") : t("preview")}
              </Button>
            </div>
            {error && (
              <div role="alert" className="text-label font-medium text-danger-text">
                {error}
              </div>
            )}
          </form>
        </Panel>
        {preview && (
          <>
            <div className="grid grid-cols-4 gap-[16px] max-[900px]:grid-cols-2">
              <StatTile label={t("willChange")} value={amount(items)} />
              <StatTile label={t("belowCost")} value={amount(losing)} />
              <StatTile label={t("unchanged")} value={amount(preview.unchanged)} />
              <StatTile
                label={t("skipped")}
                value={amount(preview.skipped)}
                note={t("skippedNote")}
              />
            </div>
            <Panel
              title={t("review")}
              note={
                <Button disabled={items === 0 || busy !== null} onClick={() => setConfirm(true)}>
                  {t("apply")}
                </Button>
              }
            >
              <div role="table" aria-label={t("review")}>
                <TableHead columns={columns} />
                {rows.slice(0, shown).map((r) => (
                  <TableRow
                    key={r.unit_id}
                    columns={columns}
                    className={excluded.has(r.item_id) ? "text-text-muted" : undefined}
                  >
                    <span role="cell">
                      <label className="grid size-[44px] cursor-pointer place-items-center">
                        <input
                          type="checkbox"
                          aria-label={t("include", { item: pick(ar, r) })}
                          checked={!excluded.has(r.item_id)}
                          disabled={busy !== null}
                          onChange={() => toggle(r.item_id)}
                          className="size-[20px]"
                        />
                      </label>
                    </span>
                    <TextCell>{pick(ar, r)}</TextCell>
                    <TextCell>{ar ? r.unit_ar : r.unit_en}</TextCell>
                    <NumberCell>{amount(r.cost) || DASH}</NumberCell>
                    <NumberCell>{amount(r.old_price) || DASH}</NumberCell>
                    <NumberCell>
                      <b className="font-semibold">{amount(r.new_price)}</b>
                    </NumberCell>
                    <span role="cell" className="justify-self-start">
                      {r.below_cost && (
                        <Badge tone="warn" dense>
                          {t("belowCost")}
                        </Badge>
                      )}
                    </span>
                  </TableRow>
                ))}
                {rows.length === 0 && <TableEmpty>{t("nothing")}</TableEmpty>}
              </div>
              {rows.length > shown && (
                <div className="p-[12px] text-center">
                  <Button variant="quiet" onClick={() => setShown((n) => n + SHOWN)}>
                    {t("more", { count: rows.length - shown })}
                  </Button>
                </div>
              )}
            </Panel>
          </>
        )}
      </div>
      <ConfirmDialog
        open={confirm}
        title={t("confirmTitle")}
        body={t("confirmBody")}
        impact={[
          { label: t("willChange"), value: amount(items) },
          { label: t("prices"), value: amount(chosen.length) },
          { label: t("belowCost"), value: amount(losing) },
        ]}
        cancelLabel={t("back")}
        confirmLabel={t("apply")}
        busyLabel={t("applying")}
        busy={busy === "apply"}
        onCancel={() => setConfirm(false)}
        onConfirm={() => void apply()}
      />
    </>
  );
}
