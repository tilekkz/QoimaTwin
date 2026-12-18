"""/api/v3/warehouses: create, edit every collection, versions, fork, diff and derived views."""

from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api import create_app
from app.api.errors import attach_error_handlers
from app.warehouse_builder.api import attach_warehouse_routes
from tests.warehouse_builder.test_compile import BOX, tiny

URL = "/api/v3/warehouses"
PICKER = {"actor_id": "picker-1", "role": "picker", "home_zone": "S"}


@pytest.fixture
def client(tmp_path: Path) -> Iterator[TestClient]:
    app = FastAPI()
    attach_error_handlers(app)
    attach_warehouse_routes(app, tmp_path)
    with TestClient(app) as c:
        yield c


@pytest.fixture
def tiny_wh(client: TestClient) -> TestClient:
    r = client.post(URL, json={"warehouse_id": "w1", "spec": tiny().model_dump(mode="json")})
    assert r.status_code == 201, r.text
    return client


def test_create_app_exposes_routes(tmp_path: Path) -> None:
    with TestClient(create_app(tmp_path, auth=None)) as c:
        assert c.get(URL).json() == []


def test_create_from_template_matches_v3(client: TestClient) -> None:
    r = client.post(URL, json={"warehouse_id": "main", "template": "qoima-144x72"})
    assert r.status_code == 201, r.text
    assert r.json()["valid"] and r.json()["version"] == 1
    vol = client.get(f"{URL}/main/volume").json()
    assert vol["all"]["slots"] == 776 and vol["floor_area_m2"] == 144 * 72
    assert client.get(f"{URL}/main/slots", params={"reachable": False}).json()["total"] == 0
    assert client.get(f"{URL}/main").json()["spec"]["spec_id"] == "main"


def test_create_rejects_bad_requests(client: TestClient) -> None:
    assert client.post(URL, json={"warehouse_id": "x"}).status_code == 422
    assert (
        client.post(URL, json={"warehouse_id": "../evil", "template": "qoima-144x72"}).status_code
        == 422
    )
    assert (
        client.post(URL, json={"warehouse_id": "x", "spec": {"name": "no building"}}).status_code
        == 422
    )
    assert client.get(f"{URL}/missing").status_code == 404


def test_duplicate_create_conflicts(tiny_wh: TestClient) -> None:
    r = tiny_wh.post(URL, json={"warehouse_id": "w1", "spec": tiny().model_dump(mode="json")})
    assert r.status_code == 409


def test_staff_crud_and_versions(tiny_wh: TestClient) -> None:
    c = tiny_wh
    assert c.post(f"{URL}/w1/staff", json=PICKER).json()["version"] == 2
    assert c.post(f"{URL}/w1/staff", json=PICKER).status_code == 409
    assert [s["actor_id"] for s in c.get(f"{URL}/w1/staff", params={"role": "picker"}).json()] == [
        "picker-1"
    ]
    moved = {**PICKER, "role": "packer"}
    assert c.put(f"{URL}/w1/staff/picker-1", json=moved).json()["version"] == 3
    assert c.put(f"{URL}/w1/staff/other", json=moved).status_code == 422
    assert c.delete(f"{URL}/w1/staff/picker-1").json()["version"] == 4
    assert c.delete(f"{URL}/w1/staff/picker-1").status_code == 404
    history = c.get(f"{URL}/w1/versions").json()
    assert [h["version"] for h in history] == [1, 2, 3, 4]
    assert "spec" not in history[0]
    assert [s["role"] for s in c.get(f"{URL}/w1/staff", params={"version": 3}).json()] == ["packer"]


def test_schema_error_is_422_and_not_committed(tiny_wh: TestClient) -> None:
    r = tiny_wh.post(f"{URL}/w1/staff", json={**PICKER, "role": "astronaut"})
    assert r.status_code == 422
    assert tiny_wh.get(f"{URL}/w1").json()["meta"]["head"] == 1


def test_if_match_guards_concurrent_edits(tiny_wh: TestClient) -> None:
    c = tiny_wh
    assert c.post(f"{URL}/w1/staff", json=PICKER, headers={"If-Match": "0"}).status_code == 409
    assert c.post(f"{URL}/w1/staff", json=PICKER, headers={"If-Match": "1"}).status_code == 201


def test_stock_items_and_volume(tiny_wh: TestClient) -> None:
    c = tiny_wh
    r = c.post(f"{URL}/w1/stock", json={"sku_id": "box", "slot_id": "M1:L1:B1"})
    assert r.status_code == 201 and r.json()["valid"]
    items = c.get(f"{URL}/w1/items").json()
    assert items[0]["handling_units"] == 1 and items[0]["locations"][0]["zone_id"] == "S"
    occupied = c.get(f"{URL}/w1/slots", params={"occupied": True}).json()
    assert occupied["total"] == 1 and occupied["items"][0]["slot_id"] == "M1:L1:B1"
    vol = c.get(f"{URL}/w1/volume").json()["all"]
    assert vol["slots_with_stock"] == 1 and vol["stock_volume_m3"] == pytest.approx(0.125)
    assert c.delete(f"{URL}/w1/stock/box@M1:L1:B1").status_code == 200


def test_semantic_problem_is_saved_and_reported(tiny_wh: TestClient) -> None:
    c = tiny_wh
    r = c.post(f"{URL}/w1/stock", json={"sku_id": "box", "slot_id": "nowhere"})
    assert r.status_code == 201 and not r.json()["valid"]
    v = c.get(f"{URL}/w1/validation").json()
    assert not v["valid"] and "STOCK_UNKNOWN_SLOT" in {i["code"] for i in v["issues"]}


def test_modules_zones_and_objects(tiny_wh: TestClient) -> None:
    c = tiny_wh
    module = {"module_id": "M2", "rack_type": "R", "zone_id": "S", "pos_xz": [5, 3], "yaw_rad": 0}
    assert c.post(f"{URL}/w1/modules", json=module).status_code == 201
    assert (
        c.post(
            f"{URL}/w1/equipment", json={"equipment_id": "amr-1", "kind": "amr", "home_zone": "S"}
        ).status_code
        == 201
    )
    objects = c.get(f"{URL}/w1/objects", params={"zone_id": "S"}).json()
    assert {m["module_id"] for m in objects["modules"]} == {"M1", "M2"}
    assert [e["equipment_id"] for e in objects["equipment"]] == ["amr-1"]
    assert c.get(f"{URL}/w1/volume").json()["all"]["slots"] == 8


def test_fork_and_diff(tiny_wh: TestClient) -> None:
    c = tiny_wh
    r = c.post(f"{URL}/w1/variants", json={"warehouse_id": "w1-wide"})
    assert r.status_code == 201
    assert c.get(f"{URL}/w1-wide").json()["meta"]["parent"] == {"warehouse_id": "w1", "version": 1}
    c.post(f"{URL}/w1-wide/skus", json={**BOX, "sku_id": "crate"})
    c.delete(f"{URL}/w1-wide/modules/M1")
    d = c.get(f"{URL}/w1-wide/diff", params={"base": 1}).json()
    assert d["skus"]["added"] == ["crate"] and d["modules"]["removed"] == ["M1"]
    assert c.get(f"{URL}/w1").json()["meta"]["head"] == 1  # the original is untouched
    assert {w["warehouse_id"] for w in c.get(URL).json()} == {"w1", "w1-wide"}


def test_replace_whole_spec(tiny_wh: TestClient) -> None:
    spec = tiny(name="renamed").model_dump(mode="json")
    r = tiny_wh.put(f"{URL}/w1", json={"spec": spec}, headers={"If-Match": "1"})
    assert r.status_code == 200 and r.json()["version"] == 2
    assert tiny_wh.get(f"{URL}/w1").json()["spec"]["name"] == "renamed"
