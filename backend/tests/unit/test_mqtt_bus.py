"""Unit and `@pytest.mark.mqtt` tests for the VDA 5050 MQTT broker transport."""

from __future__ import annotations

import os
import threading
import time
from pathlib import Path
from typing import Any

import paho.mqtt.client as mqtt
import pytest

from app.storage.canonical_json import canonical_bytes, parse_json
from app.v3.control_commands import ControlCommandStore
from app.v3.emergency import trigger_global_emergency_stop
from app.v3.integrations.amr_emulator import EmulatedAmrRobot
from app.v3.integrations.mqtt_bus import (
    LWT_TOPIC,
    InMemoryMqttBus,
    MqttBrokerConfig,
    MqttBus,
    PahoMqttBus,
    open_mqtt_bus_from_env,
)
from app.v3.integrations.vda5050 import Vda5050FleetAdapter, vda_topic


class _FakePublishInfo:
    def __init__(self, rc: int = mqtt.MQTT_ERR_SUCCESS) -> None:
        self.rc = rc


class _FakeMessage:
    def __init__(self, topic: str, payload: bytes) -> None:
        self.topic = topic
        self.payload = payload


class _FakePahoClient:
    def __init__(self, client_id: str) -> None:
        self.client_id = client_id
        self.on_connect: Any = None
        self.on_disconnect: Any = None
        self.on_message: Any = None
        self.username: tuple[str, str | None] | None = None
        self.tls_ca: str | None = None
        self.lwt: tuple[str, bytes, int, bool] | None = None
        self.subscriptions: list[tuple[str, int]] = []
        self.published: list[tuple[str, bytes, int]] = []
        self.started = False
        self.stopped = False
        self.disconnected = False
        self.fail_topic_substr: str | None = None

    def username_pw_set(self, username: str, password: str | None = None) -> None:
        self.username = (username, password)

    def tls_set(self, *, ca_certs: str | None = None) -> None:
        self.tls_ca = ca_certs

    def will_set(self, topic: str, *, payload: bytes, qos: int, retain: bool) -> None:
        self.lwt = (topic, payload, qos, retain)

    def connect(self, _host: str, _port: int, _keepalive: int) -> None:
        if self.on_connect is not None:
            self.on_connect(self, None, None, 0)

    def loop_start(self) -> None:
        self.started = True

    def loop_stop(self) -> None:
        self.stopped = True

    def disconnect(self) -> None:
        self.disconnected = True
        if self.on_disconnect is not None:
            self.on_disconnect(self, None, None, 0)

    def subscribe(self, topic: str, *, qos: int = 1) -> None:
        self.subscriptions.append((topic, qos))

    def publish(self, topic: str, payload: bytes, *, qos: int = 1) -> _FakePublishInfo:
        if self.fail_topic_substr and self.fail_topic_substr in topic:
            return _FakePublishInfo(rc=mqtt.MQTT_ERR_NO_CONN)
        self.published.append((topic, payload, qos))
        return _FakePublishInfo(rc=mqtt.MQTT_ERR_SUCCESS)


def test_mqtt_config_url_parsing_and_validation() -> None:
    plain = MqttBrokerConfig.from_url("mqtt://broker.local")
    assert (plain.host, plain.port, plain.use_tls) == ("broker.local", 1883, False)

    secure = MqttBrokerConfig.from_url(
        "mqtts://user:pw@secure.local:8884", tls_ca_cert="/etc/ssl/ca.pem", client_id="ctrl-1"
    )
    assert (secure.host, secure.port, secure.use_tls) == ("secure.local", 8884, True)
    assert (secure.username, secure.password) == ("user", "pw")
    assert secure.tls_ca_cert == "/etc/ssl/ca.pem"
    assert secure.client_id == "ctrl-1"

    with pytest.raises(ValueError, match="Unsupported MQTT URL scheme"):
        MqttBrokerConfig.from_url("http://broker.local:1883")

    with pytest.raises(ValueError, match="missing hostname"):
        MqttBrokerConfig.from_url("mqtt://:1883")


def test_paho_bus_reconnect_resubscribes_qos1_and_handles_bad_frames() -> None:
    fake_holder: list[_FakePahoClient] = []

    def _factory(cid: str) -> _FakePahoClient:
        c = _FakePahoClient(cid)
        fake_holder.append(c)
        return c

    cfg = MqttBrokerConfig.from_url("mqtts://alice:secret@broker:8883", client_id="ctrl-test")
    bus = PahoMqttBus(cfg, client_factory=_factory)
    client = fake_holder[0]
    assert client.username == ("alice", "secret")
    assert client.lwt is not None and client.lwt[0] == LWT_TOPIC

    received: list[tuple[str, dict[str, Any]]] = []
    topic = vda_topic("QoimaRobotics", "AMR-01", "state")
    bus.subscribe(topic, lambda t, p: received.append((t, p)))
    bus.connect()
    assert bus.is_connected is True
    assert bus.transport_name == "paho_mqtt"
    assert (topic, 1) in client.subscriptions

    # Simulate malformed JSON frame and non-object JSON payload: must not crash.
    client.on_message(client, None, _FakeMessage(topic, b"{not-json"))
    client.on_message(client, None, _FakeMessage(topic, b"[1,2,3]"))
    assert received == []

    # Simulate reconnect: topics are re-subscribed automatically.
    client.subscriptions.clear()
    client.on_connect(client, None, None, 0)
    assert client.subscriptions == [(topic, 1)]

    # Valid frame is parsed and delivered to handler.
    payload = {"headerId": 1, "serialNumber": "AMR-01"}
    client.on_message(client, None, _FakeMessage(topic, canonical_bytes(payload)))
    assert received == [(topic, payload)]

    bus.publish(vda_topic("QoimaRobotics", "AMR-01", "order"), {"orderId": "ord-1"}, qos=1)
    assert len(client.published) == 1
    assert client.published[0][2] == 1
    assert parse_json(client.published[0][1]) == {"orderId": "ord-1"}

    bus.close()
    bus.close()
    assert client.stopped is True
    assert client.disconnected is True


def test_paho_bus_publish_failure_isolated_during_estop(tmp_path: Path) -> None:
    fake_holder: list[_FakePahoClient] = []

    def _factory(cid: str) -> _FakePahoClient:
        c = _FakePahoClient(cid)
        c.fail_topic_substr = "AMR-FAIL"
        fake_holder.append(c)
        return c

    cfg = MqttBrokerConfig.from_url("mqtt://broker:1883", client_id="ctrl-estop")
    bus = PahoMqttBus(cfg, client_factory=_factory)
    bus.connect()
    store = ControlCommandStore(tmp_path / "control")
    adapter = Vda5050FleetAdapter(bus, control_store=store)
    adapter.register_robot("QoimaRobotics", "AMR-FAIL")
    adapter.register_robot("QoimaRobotics", "AMR-OK")

    result = trigger_global_emergency_stop(
        reason="zone_trip",
        actor="admin",
        actor_role="администратор",
        control_store=store,
        fleet_adapter=adapter,
    )
    assert result["active"] is True
    assert result["halted_robots"] == ["QoimaRobotics/AMR-OK"]
    assert result["failed_robots"] == ["QoimaRobotics/AMR-FAIL"]
    assert store.get_emergency_stop_state()["active"] is True
    bus.close()


def test_open_mqtt_bus_from_env_defaults_to_in_memory(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("QOIMA_MQTT_BROKER_URL", raising=False)
    bus = open_mqtt_bus_from_env()
    assert isinstance(bus, InMemoryMqttBus)
    assert bus.transport_name == "in_memory"
    assert bus.is_connected is True


@pytest.mark.mqtt
def test_vda5050_mqtt_round_trip_live_or_in_memory() -> None:
    broker_url = os.environ.get("QOIMA_TEST_MQTT_BROKER_URL", "").strip()
    bus: MqttBus
    if broker_url:
        paho_bus = PahoMqttBus(MqttBrokerConfig.from_url(broker_url, client_id="qoima-ci-test"))
        paho_bus.connect()
        deadline = time.monotonic() + 5.0
        while not paho_bus.is_connected and time.monotonic() < deadline:
            time.sleep(0.05)
        assert paho_bus.is_connected is True
        bus = paho_bus
    else:
        bus = InMemoryMqttBus()

    try:
        adapter = Vda5050FleetAdapter(bus)
        robot = EmulatedAmrRobot(bus, "QoimaRobotics", "AMR-RT1")
        adapter.register_robot("QoimaRobotics", "AMR-RT1")
        done = threading.Event()
        stop_topic = vda_topic("QoimaRobotics", "AMR-RT1", "instantActions")
        bus.subscribe(stop_topic, lambda _t, _p: done.set())

        halted, failed = adapter.halt_all_robots(reason="mqtt_round_trip")
        assert halted == ["QoimaRobotics/AMR-RT1"]
        assert failed == []
        assert done.wait(timeout=3.0) is True
        assert robot.step(1).paused is True
    finally:
        bus.close()
