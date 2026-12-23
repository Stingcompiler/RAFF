"""WO-40: selling prices on a receipt, and the below-cost flag at the counter."""

from __future__ import annotations

import uuid
from decimal import Decimal
from typing import Any

from rest_framework.test import APIClient

from apps.catalog.selectors import current_price
from apps.catalog.services.items import ensure_default_price_lists, set_price
from apps.catalog.tests.test_catalog_api import owner as signed_in_owner
from apps.purchasing.services.receiving import post_receipt
from apps.sales.services.pricing import below_cost, quote
from apps.tenancy.context import org_context
from tests.factories import World
from tests.selling import line, stocked
from tests.stock import boxed_item, draft


def owner(world: World) -> tuple[APIClient, dict[str, Any]]:
    """The owner, working in Khartoum (receipts belong to the session's branch)."""
    client, csrf = signed_in_owner(world)
    chosen = client.post(
        "/api/v1/auth/context/", {"branch_id": str(world.khartoum.pk)}, format="json", **csrf
    )
    assert chosen.status_code == 200, chosen.content
    return client, csrf


def test_receipt_suggests_and_sets_prices(world: World) -> None:
    with org_context(world.org.id):
        item = boxed_item(factor=14)
        box = item.units.get(code="box")
        set_price(box, Decimal("12500"))
        receipt = draft(world.khartoum, world.owner, item, quantity=10, bonus=2, unit_cost="14400")
    client, csrf = owner(world)
    url = f"/api/v1/purchasing/receipts/{receipt.pk}/prices/"
    body = {"prices": [{"unit_id": str(box.pk), "price": "15000"}]}
    key: dict[str, Any] = {"HTTP_IDEMPOTENCY_KEY": "prices-1"}

    # 10 + 2 bonus at 14,400 land at 12,000 a box; 20% on top is 14,400.
    [row] = client.get(url).json()
    assert Decimal(row["cost"]).quantize(Decimal(1)) == 12000
    assert (row["suggested_price"], row["status"]) == ("14400.0000", "below_target")
    draft_try = client.post(url, body, format="json", **csrf, **key)
    assert draft_try.json()["detail"] == "receipt_not_posted"

    with org_context(world.org.id):
        post_receipt(receipt.pk, idempotency_key=str(uuid.uuid4()), user=world.owner)
        stranger = boxed_item(code="ZZZ").units.get(code="box")
    wrong = {"prices": [{"unit_id": str(stranger.pk), "price": "1"}]}
    assert client.post(url, wrong, format="json", **csrf, **key).status_code == 400

    for _ in range(2):  # the resend adds nothing
        response = client.post(url, body, format="json", **csrf, **key)
        assert (response.status_code, response.json()) == (200, {"prices": 1})
    [row] = client.get(url).json()
    # A price above the target is never suggested down.
    assert (row["price"], row["suggested_price"], row["status"]) == (
        "15000.0000",
        "15000.0000",
        "ok",
    )
    with org_context(world.org.id):
        version = current_price(box, ensure_default_price_lists())
        assert version is not None and version.price == Decimal("15000")
        assert box.prices.count() == 2


def test_receipt_statuses(world: World) -> None:
    with org_context(world.org.id):
        item = boxed_item(factor=14)
        receipt = draft(world.khartoum, world.owner, item, unit_cost="14400")
    client, _ = owner(world)
    url = f"/api/v1/purchasing/receipts/{receipt.pk}/prices/"
    assert client.get(url).json()[0]["status"] == "no_price"
    with org_context(world.org.id):
        set_price(item.units.get(code="box"), Decimal("14000"))
    assert client.get(url).json()[0]["status"] == "below_cost"


def test_quote_flags_lines_sold_below_cost(world: World) -> None:
    with org_context(world.org.id):
        item = stocked(world, price="10000")  # bought at 9,800
        assert below_cost(quote([line(item)], can_discount=True)) == set()
        q = quote([line(item, discount_pct=Decimal(10))], can_discount=True)
        assert below_cost(q) == {1}
        # The strip/tablet price derived from the box is not a loss because of rounding.
        assert below_cost(quote([line(item, unit="tab")], can_discount=True)) == set()
