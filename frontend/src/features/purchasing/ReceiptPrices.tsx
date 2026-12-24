"use client";

import { useLocale, useTranslations } from "next-intl";
import { type FormEvent, useEffect, useState } from "react";

import { Badge, type Tone } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { TextInput } from "@/components/ui/Field";
import { Panel } from "@/components/ui/Panel";
import { type Column, NumberCell, TableHead, TableRow, TextCell } from "@/components/ui/Table";
import { useToast } from "@/components/ui/Toast";
import { apiGet, apiSend } from "@/lib/api/browser";
import type { Schemas } from "@/lib/api/types";
import { amount } from "@/lib/format";

import type { Receipt } from "./types";

type Row = Schemas["ReceiptPrice"];

const DASH = "—";
const TONE: Record<Row["status"], Tone> = {
  ok: "success",
  below_target: "info",
  below_cost: "warn",
  no_price: "neutral",
};

/**
 * Selling prices against what the goods cost. A draft shows the comparison; once the receipt is
 * approved, whoever may edit prices sets them here, starting from the suggestions.
 */
export function ReceiptPrices({
  receipt,
  canSetPrices,
}: {
  receipt: Receipt;
  canSetPrices: boolean;
}) {
  const t = useTranslations("purchases.pricing");
  const ar = useLocale() === "ar";
  const toast = useToast();
  const [rows, setRows] = useState<Row[]>([]);
  const [prices, setPrices] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(0);
  const [key, setKey] = useState(() => crypto.randomUUID());
  const editable = canSetPrices && receipt.status === "posted";

  useEffect(() => {
    let live = true;
    void apiGet<Row[]>(`/purchasing/receipts/${receipt.id}/prices/`).then((res) => {
      if (!live || !res.ok) return;
      setRows(res.data);
      setPrices(
        Object.fromEntries(
          res.data
            .filter((r) => r.status !== "ok")
            .map((r) => [r.unit_id, String(Number(r.suggested_price))]),
        ),
      );
    });
    return () => {
      live = false;
    };
  }, [receipt, version]);

  const changes = Object.entries(prices).filter(([, price]) => price !== "");

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    const res = await apiSend<Schemas["ReceiptPricesResult"]>(
      "POST",
      `/purchasing/receipts/${receipt.id}/prices/`,
      { prices: changes.map(([unit_id, price]) => ({ unit_id, price })) },
      { idempotencyKey: key },
    );
    setBusy(false);
    if (!res.ok) {
      toast.push("danger", t("failed"));
      return;
    }
    toast.push("success", t("saved", { count: res.data.prices }));
    setKey(crypto.randomUUID());
    setVersion((v) => v + 1);
  }

  if (rows.length === 0) return null;
  const columns: Column[] = [
    { header: t("colItem"), width: "minmax(0,1.6fr)" },
    { header: t("colUnit"), width: "90px" },
    { header: t("colCost"), width: "100px", numeric: true },
    { header: t("colPrice"), width: "100px", numeric: true },
    { header: t("colSuggested"), width: "100px", numeric: true },
    { header: t("colStatus"), width: "150px" },
    ...(editable ? [{ header: t("colNew"), width: "140px" }] : []),
  ];

  return (
    <form onSubmit={save}>
      <Panel
        title={t("title")}
        note={
          editable ? (
            <Button type="submit" disabled={busy || changes.length === 0}>
              {busy ? t("saving") : t("save")}
            </Button>
          ) : (
            receipt.status !== "posted" && t("draftNote")
          )
        }
      >
        <div role="table" aria-label={t("title")}>
          <TableHead columns={columns} />
          {rows.map((r) => {
            const name = ar ? r.name_ar : r.name_en;
            const unit = ar ? r.unit_ar : r.unit_en;
            return (
              <TableRow key={r.unit_id} columns={columns}>
                <TextCell>{name}</TextCell>
                <TextCell>{unit}</TextCell>
                <NumberCell>{amount(r.cost)}</NumberCell>
                <NumberCell>{amount(r.price) || DASH}</NumberCell>
                <NumberCell>{amount(r.suggested_price)}</NumberCell>
                <span role="cell" className="justify-self-start">
                  <Badge tone={TONE[r.status]} dense>
                    {t(`status.${r.status}`)}
                  </Badge>
                </span>
                {editable && (
                  <span role="cell" className="py-[4px]">
                    <TextInput
                      aria-label={t("newFor", { item: name, unit })}
                      type="number"
                      dir="ltr"
                      min="0.01"
                      step="0.01"
                      placeholder={amount(r.price)}
                      value={prices[r.unit_id] ?? ""}
                      disabled={busy}
                      onChange={(e) => {
                        setPrices((all) => ({ ...all, [r.unit_id]: e.target.value }));
                        setKey(crypto.randomUUID());
                      }}
                      className="box-border w-full num"
                    />
                  </span>
                )}
              </TableRow>
            );
          })}
        </div>
        {editable && (
          <p className="m-0 px-(--d-pad) py-[12px] text-caption text-text-muted">{t("help")}</p>
        )}
      </Panel>
    </form>
  );
}
