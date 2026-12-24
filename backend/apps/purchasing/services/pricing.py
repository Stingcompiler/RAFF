"""Selling prices of what a receipt brings: compare them with its landed cost, then set them."""

from __future__ import annotations

import uuid
from dataclasses import dataclass
from decimal import Decimal
from typing import Any

from django.conf import settings
from django.db import transaction

from apps.accounts.models import User
from apps.audit.services.log import record
from apps.catalog.models import Item, ItemUnit
from apps.catalog.services.items import ensure_default_price_lists, lock_prices
from apps.catalog.services.repricing import priced_units, with_markup, write_prices
from apps.finance.money import money
from apps.purchasing.models import GoodsReceipt
from apps.purchasing.services.receiving import ReceiptError, cost_per_base
from apps.sync.services.idempotency import run_once

SCOPE = "receipt_prices"


@dataclass(frozen=True)
class ReceiptPrice:
    item: Item
    unit: ItemUnit
    cost: Decimal
    price: Decimal | None
    suggested_price: Decimal  # never below the current price
    status: str  # ok | below_target | below_cost | no_price


def receipt_prices(receipt: GoodsReceipt) -> list[ReceiptPrice]:
    """Current and suggested selling price per priced unit, against the dearest line."""
    costs: dict[uuid.UUID, Decimal] = {}
    for line in receipt.lines.select_related("unit"):
        if receipt.status == GoodsReceipt.Status.POSTED:
            cost = line.cost_per_base
        else:
            cost = cost_per_base(line, line.unit.factor, settings.RAFF_BONUS_COST_POLICY)
        costs[line.item_id] = max(cost, costs.get(line.item_id, Decimal(0)))
    items = Item.objects.filter(pk__in=costs).prefetch_related("units").order_by("name_en", "code")
    markup = Decimal(settings.RAFF_TARGET_MARKUP_PCT)
    rows = []
    for item, unit, price in priced_units(items):
        cost = money(costs[item.pk] * unit.factor)
        target = with_markup(cost, markup, settings.RAFF_PRICE_ROUNDING)
        if price is None:
            status = "no_price"
        elif price < cost:
            status = "below_cost"
        elif price < target:
            status = "below_target"
        else:
            status = "ok"
        suggested = target if price is None else max(price, target)
        rows.append(ReceiptPrice(item, unit, cost, price, suggested, status))
    return rows


@transaction.atomic
def set_receipt_prices(
    receipt: GoodsReceipt,
    prices: dict[uuid.UUID, Decimal],
    *,
    idempotency_key: str | None,
    user: User,
) -> dict[str, Any]:
    """Write the prices the user approved for units of a posted receipt. Idempotent by key."""
    if receipt.status != GoodsReceipt.Status.POSTED:
        raise ReceiptError("receipt_not_posted")
    retail = ensure_default_price_lists()
    lock_prices(retail)

    def write() -> dict[str, Any]:
        rows = {r.unit.pk: r for r in receipt_prices(receipt)}
        if not prices.keys() <= rows.keys():
            raise ReceiptError("unknown_item_or_unit")
        if any(p <= 0 for p in prices.values()):
            raise ReceiptError("invalid_price")
        changed = [
            (rows[pk].unit, money(price))
            for pk, price in prices.items()
            if rows[pk].price != money(price)
        ]
        write_prices(retail, changed, user)
        record(
            "set_prices",
            "goods_receipt",
            receipt.pk,
            actor=user,
            branch=receipt.branch,
            number=receipt.number,
            prices=len(changed),
        )
        return {"prices": len(changed)}

    return run_once(SCOPE, idempotency_key, prices_payload(receipt.pk, prices), write)


def prices_payload(receipt_id: uuid.UUID, prices: dict[uuid.UUID, Decimal]) -> dict[str, Any]:
    return {
        "receipt": str(receipt_id),
        "prices": {str(pk): str(money(p)) for pk, p in prices.items()},
    }
