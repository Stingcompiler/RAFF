"""Bulk retail repricing: compute every new price, show it, then write it as new versions.

A price change covers every unit that carries its own price (the box and the strip), so the
units of one item never drift apart. Nothing is edited: each change is a new `ItemPrice`.
"""

from __future__ import annotations

import uuid
from collections.abc import Iterable
from dataclasses import dataclass
from decimal import ROUND_HALF_UP, Decimal
from typing import Any

from django.db import transaction

from apps.accounts.models import User
from apps.audit.services.log import record
from apps.catalog.models import Item, ItemPrice, ItemUnit, PriceList
from apps.catalog.services.items import CatalogError, ensure_default_price_lists, lock_prices
from apps.finance.money import money
from apps.inventory.selectors import latest_costs
from apps.purchasing.models import GoodsReceipt, GoodsReceiptLine
from apps.sync.services.idempotency import payload_hash, run_once
from apps.tenancy import clock

SCOPE = "reprice"
ROUNDINGS = (1, 5, 10, 50, 100)
PERCENT = "percent"  # change the current price by a percentage
MARKUP = "markup"  # newest cost + a percentage of it


@dataclass(frozen=True)
class Rule:
    mode: str
    percent: Decimal
    rounding: int
    only_increase: bool = False
    category: str = ""
    supplier_id: uuid.UUID | None = None

    def payload(self) -> dict[str, Any]:
        return {
            "mode": self.mode,
            "percent": f"{self.percent.normalize():f}",
            "rounding": self.rounding,
            "only_increase": self.only_increase,
            "category": self.category,
            "supplier_id": str(self.supplier_id) if self.supplier_id else None,
        }


@dataclass(frozen=True)
class PriceRow:
    item: Item
    unit: ItemUnit
    cost: Decimal | None
    old_price: Decimal | None
    new_price: Decimal

    @property
    def below_cost(self) -> bool:
        return self.cost is not None and self.new_price < self.cost


@dataclass(frozen=True)
class Preview:
    rows: list[PriceRow]
    unchanged: int
    skipped: int  # items without the price or cost the rule starts from
    digest: str


def round_price(value: Decimal, step: int) -> Decimal:
    """Nearest multiple of `step`; a price too small for the step keeps its own value."""
    rounded = (value / step).quantize(Decimal(1), rounding=ROUND_HALF_UP) * step
    return money(rounded) if rounded else money(value)


def with_markup(cost: Decimal, percent: Decimal, step: int) -> Decimal:
    return round_price(cost * (100 + percent) / 100, step)


def priced_units(items: Iterable[Item]) -> list[tuple[Item, ItemUnit, Decimal | None]]:
    """Each item's default sale unit, then its other units that have a retail price of their own.

    Units without a price of their own follow the sale unit (sales/services/pricing.py).
    `items` must have `units` prefetched.
    """
    items = list(items)
    prices = dict(
        ItemPrice.objects.filter(
            unit__item__in=[i.pk for i in items],
            price_list=ensure_default_price_lists(),
            effective_from__lte=clock.today(),
        )
        .order_by("unit_id", "-effective_from", "-created_at")
        .distinct("unit_id")
        .values_list("unit_id", "price")
    )
    out: list[tuple[Item, ItemUnit, Decimal | None]] = []
    for item in items:
        units = sorted(item.units.all(), key=lambda u: (not u.is_default_sale, -u.factor))
        out += [(item, u, prices.get(u.pk)) for u in units if u.is_default_sale or u.pk in prices]
    return out


def write_prices(price_list: PriceList, prices: list[tuple[ItemUnit, Decimal]], user: User) -> int:
    """One new version per unit, in force today. The caller holds `lock_prices`."""
    today = clock.today()
    ItemPrice.objects.bulk_create(
        [
            ItemPrice(
                price_list=price_list,
                unit=unit,
                price=money(price),
                effective_from=today,
                created_by=user,
                organization_id=price_list.organization_id,
            )
            for unit, price in prices
        ]
    )
    return len(prices)


def _items(rule: Rule) -> list[Item]:
    qs = Item.objects.filter(is_active=True).prefetch_related("units").order_by("name_en", "code")
    if rule.category:
        qs = qs.filter(category__code=rule.category)
    if rule.supplier_id:
        qs = qs.filter(
            pk__in=GoodsReceiptLine.objects.filter(
                receipt__supplier_id=rule.supplier_id,
                receipt__status=GoodsReceipt.Status.POSTED,
            ).values("item_id")
        )
    return list(qs)


def preview(rule: Rule) -> Preview:
    if rule.mode not in (PERCENT, MARKUP) or rule.rounding not in ROUNDINGS:
        raise CatalogError("invalid_rule")
    items = _items(rule)
    costs = latest_costs(i.pk for i in items)
    rows: list[PriceRow] = []
    unchanged = 0
    skipped: set[uuid.UUID] = set()
    for item, unit, old in priced_units(items):
        base = costs.get(item.pk)
        cost = money(base * unit.factor) if base is not None else None
        if rule.mode == PERCENT:
            new = round_price(old * (100 + rule.percent) / 100, rule.rounding) if old else None
        else:
            new = with_markup(cost, rule.percent, rule.rounding) if cost else None
        if new is None:
            skipped.add(item.pk)
        elif new == old or (rule.only_increase and old is not None and new < old):
            unchanged += 1
        else:
            rows.append(PriceRow(item, unit, cost, old, new))
    digest = payload_hash([[r.unit.pk, r.old_price, r.new_price] for r in rows])
    return Preview(rows, unchanged, len(skipped), digest)


@transaction.atomic
def apply(
    rule: Rule,
    *,
    digest: str,
    excluded: list[uuid.UUID],
    idempotency_key: str | None,
    user: User,
) -> dict[str, Any]:
    """Write the previewed prices, except the excluded items.

    `digest` names the preview the user approved. If a price or a cost moved since, the rows
    differ and nothing is written: the user must look again.
    """
    retail = ensure_default_price_lists()
    lock_prices(retail)

    def write() -> dict[str, Any]:
        current = preview(rule)
        if current.digest != digest:
            raise CatalogError("prices_changed")
        left_out = set(excluded)
        rows = [r for r in current.rows if r.item.pk not in left_out]
        if not rows:
            raise CatalogError("nothing_to_change")
        changed = write_prices(retail, [(r.unit, r.new_price) for r in rows], user)
        items = len({r.item.pk for r in rows})
        record(
            "reprice",
            "price_list",
            retail.pk,
            actor=user,
            **rule.payload(),
            items=items,
            prices=changed,
        )
        return {"items": items, "prices": changed}

    return run_once(SCOPE, idempotency_key, apply_payload(rule, digest, excluded), write)


def apply_payload(rule: Rule, digest: str, excluded: list[uuid.UUID]) -> dict[str, Any]:
    return {
        **rule.payload(),
        "digest": digest,
        "excluded": sorted(str(pk) for pk in excluded),
    }
