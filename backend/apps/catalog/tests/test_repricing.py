"""WO-40: bulk repricing — what the preview shows is exactly what is written."""

from __future__ import annotations

import threading
import uuid
from decimal import Decimal
from typing import Any

import pytest
from django.db import connection

from apps.accounts.tests.test_auth import csrf_client, login
from apps.audit.models import AuditEvent
from apps.catalog.models import Category, Item, ItemPrice, PriceList
from apps.catalog.selectors import current_price
from apps.catalog.services.items import CatalogError, ensure_default_price_lists, set_price
from apps.catalog.services.repricing import Rule, apply, preview, round_price
from apps.catalog.tests.test_catalog_api import owner
from apps.tenancy.context import org_context
from tests.factories import World
from tests.selling import stocked
from tests.stock import boxed_item, supplier

URL = "/api/v1/catalog/repricing/"


def price_of(item: Item, unit: str = "box") -> Decimal | None:
    version = current_price(item.units.get(code=unit), ensure_default_price_lists())
    return version.price if version else None


def percent(value: str, **kw: Any) -> Rule:
    return Rule("percent", Decimal(value), kw.pop("rounding", 10), **kw)


def run(rule: Rule, world: World, excluded: list[uuid.UUID] | None = None) -> dict[str, Any]:
    return apply(
        rule,
        digest=preview(rule).digest,
        excluded=excluded or [],
        idempotency_key=str(uuid.uuid4()),
        user=world.owner,
    )


@pytest.mark.parametrize(
    ("value", "step", "expected"),
    [("1234", 10, "1230"), ("1235", 10, "1240"), ("1260", 100, "1300"), ("40", 100, "40")],
)
def test_rounding(value: str, step: int, expected: str) -> None:
    assert round_price(Decimal(value), step) == Decimal(expected)


def test_percent_moves_every_unit_with_its_own_price(world: World) -> None:
    with org_context(world.org.id):
        item = stocked(world, price="12500")
        set_price(item.units.get(code="tab"), Decimal("900"))
        unpriced = boxed_item(code="NEW")
        shown = preview(percent("30"))
        assert [(r.unit.code, r.old_price, r.new_price) for r in shown.rows] == [
            ("box", Decimal("12500"), Decimal("16250")),
            ("tab", Decimal("900"), Decimal("1170")),
        ]
        assert shown.skipped == 1
        assert run(percent("30"), world) == {"items": 1, "prices": 2}
        assert price_of(item) == Decimal("16250")
        assert price_of(item, "tab") == Decimal("1170")
        assert price_of(unpriced) is None
        # The old versions stay, and the change is in the audit log.
        assert ItemPrice.objects.filter(unit__item=item).count() == 4
        event = AuditEvent.objects.get(action="reprice")
        assert event.data["percent"] == "30"
        assert event.data["prices"] == 2


def test_markup_starts_from_the_newest_cost(world: World) -> None:
    with org_context(world.org.id):
        item = stocked(world, price="9000")  # bought at 9800: sold at a loss
        fresh = stocked(world, code="PAN", price="20000", batch="P-1")
        rule = Rule("markup", Decimal(20), 10)
        assert {r.item.code: r.new_price for r in preview(rule).rows} == {
            "AUG": Decimal("11760"),
            "PAN": Decimal("11760"),
        }
        raise_only = Rule("markup", Decimal(20), 10, only_increase=True)
        shown = preview(raise_only)
        assert [r.item.code for r in shown.rows] == ["AUG"]
        assert shown.unchanged == 1
        run(raise_only, world)
        assert price_of(item) == Decimal("11760")
        assert price_of(fresh) == Decimal("20000")


def test_a_cut_below_cost_is_flagged(world: World) -> None:
    with org_context(world.org.id):
        stocked(world, price="12500")
        assert [r.below_cost for r in preview(percent("-10")).rows] == [False]
        assert [r.below_cost for r in preview(percent("-50")).rows] == [True]


def test_filters_and_exclusions(world: World) -> None:
    with org_context(world.org.id):
        bought = stocked(world, price="1000")
        other = boxed_item(code="OTH")
        other.category = Category.objects.create(code="skin", name_ar="بشرة", name_en="Skin")
        other.save()
        set_price(other.units.get(code="box"), Decimal("1000"))
        by_supplier = preview(percent("10", supplier_id=supplier().pk))
        assert [r.item.pk for r in by_supplier.rows] == [bought.pk]
        assert [r.item.pk for r in preview(percent("10", category="skin")).rows] == [other.pk]
        run(percent("10"), world, excluded=[other.pk])
        assert price_of(bought) == Decimal("1100")
        assert price_of(other) == Decimal("1000")
        with pytest.raises(CatalogError, match="nothing_to_change"):
            run(percent("10"), world, excluded=[bought.pk, other.pk])


def test_apply_refuses_a_stale_preview_and_replays_a_resend(world: World) -> None:
    with org_context(world.org.id):
        item = stocked(world, price="1000")
    client, csrf = owner(world)
    rule: dict[str, Any] = {"mode": "percent", "percent": "10", "rounding": 10}
    shown = client.post(f"{URL}preview/", rule, format="json", **csrf).json()
    assert shown["rows"][0]["new_price"] == "1100.0000"
    with org_context(world.org.id):
        set_price(item.units.get(code="box"), Decimal("2000"))
    body = {**rule, "digest": shown["digest"]}
    key: dict[str, Any] = {"HTTP_IDEMPOTENCY_KEY": "reprice-1"}
    stale = client.post(URL, body, format="json", **csrf, **key)
    assert (stale.status_code, stale.json()["detail"]) == (409, "prices_changed")

    shown = client.post(f"{URL}preview/", rule, format="json", **csrf).json()
    body["digest"] = shown["digest"]
    first = client.post(URL, body, format="json", **csrf, **key)
    again = client.post(URL, body, format="json", **csrf, **key)
    assert first.status_code == again.status_code == 200, first.json()
    assert first.json() == again.json() == {"items": 1, "prices": 1}
    other = client.post(URL, {**body, "percent": "20"}, format="json", **csrf, **key)
    assert other.status_code == 409
    with org_context(world.org.id):
        assert price_of(item) == Decimal("2200")  # raised once, not twice


def test_permissions_and_validation(world: World) -> None:
    client = csrf_client()
    login(client, "salma")
    csrf: dict[str, Any] = {"HTTP_X_CSRFTOKEN": client.cookies["csrftoken"].value}
    rule: dict[str, Any] = {"mode": "percent", "percent": "10", "rounding": 10}
    assert client.post(f"{URL}preview/", rule, format="json", **csrf).status_code == 403
    client, csrf = owner(world)
    assert client.get(URL).json() == {
        "markup_pct": 20,
        "rounding": 10,
        "roundings": [1, 5, 10, 50, 100],
    }
    for bad in ({"rounding": 7}, {"percent": "-95"}, {"percent": "501"}, {"mode": "x"}):
        r = client.post(f"{URL}preview/", {**rule, **bad}, format="json", **csrf)
        assert r.status_code == 400
    missing_key = client.post(URL, {**rule, "digest": "x"}, format="json", **csrf)
    assert missing_key.json()["detail"] == "idempotency_key_required"


@pytest.mark.django_db(transaction=True)
def test_two_managers_repricing_at_once_raise_once(world: World) -> None:
    with org_context(world.org.id):
        item = stocked(world, price="1000")
        digest = preview(percent("10")).digest
    results: list[str] = []
    barrier = threading.Barrier(2)

    def attempt() -> None:
        try:
            with org_context(world.org.id):
                barrier.wait()
                apply(
                    percent("10"),
                    digest=digest,
                    excluded=[],
                    idempotency_key=str(uuid.uuid4()),
                    user=world.owner,
                )
                results.append("ok")
        except CatalogError as exc:
            results.append(exc.code)
        finally:
            connection.close()

    threads = [threading.Thread(target=attempt) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert sorted(results) == ["ok", "prices_changed"]
    with org_context(world.org.id):
        assert price_of(item) == Decimal("1100")
        assert PriceList.objects.filter(is_default=True).count() == 1
