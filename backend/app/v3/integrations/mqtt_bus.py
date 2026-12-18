"""MQTT transport abstraction (`InMemoryMqttBus` + `PahoMqttBus`) for VDA 5050 v2."""

from __future__ import annotations

import logging
import os
import threading
import uuid
from collections import defaultdict, deque
from collections.abc import Callable
from typing import Any, Protocol
from urllib.parse import urlparse

import paho.mqtt.client as mqtt
from paho.mqtt.enums import CallbackAPIVersion

from app.contracts.base import FrozenModel
from app.storage.canonical_json import canonical_bytes, parse_json

logger = logging.getLogger(__name__)

MqttHandler = Callable[[str, dict[str, Any]], None]
LWT_TOPIC = "uagv/v2/qoima/controller/connection"


class MqttBus(Protocol):
    """Protocol implemented by in-process and external MQTT VDA 5050 transports."""

    def subscribe(self, topic: str, handler: MqttHandler) -> None: ...

    def publish(self, topic: str, payload: dict[str, Any], *, qos: int = 1) -> None: ...

    def history(self, topic_prefix: str = "") -> list[tuple[str, dict[str, Any]]]: ...

    def close(self) -> None: ...

    @property
    def is_connected(self) -> bool: ...

    @property
    def transport_name(self) -> str: ...


class MqttBrokerConfig(FrozenModel):
    """Validated connection parameters parsed from `QOIMA_MQTT_*` environment variables."""

    host: str
    port: int
    use_tls: bool = False
    username: str | None = None
    password: str | None = None
    tls_ca_cert: str | None = None
    client_id: str = "qoima-controller"
    keepalive_s: int = 30

    @classmethod
    def from_url(
        cls,
        url: str,
        *,
        username: str | None = None,
        password: str | None = None,
        tls_ca_cert: str | None = None,
        client_id: str | None = None,
        keepalive_s: int = 30,
    ) -> MqttBrokerConfig:
        parsed = urlparse(url.strip())
        if parsed.scheme not in {"mqtt", "mqtts"}:
            raise ValueError(
                f"Unsupported MQTT URL scheme {parsed.scheme!r}; expected 'mqtt://' or 'mqtts://'"
            )
        if not parsed.hostname:
            raise ValueError(f"MQTT URL is missing hostname: {url!r}")
        use_tls = parsed.scheme == "mqtts"
        port = parsed.port if parsed.port is not None else (8883 if use_tls else 1883)
        resolved_user = username if username is not None else parsed.username
        resolved_pass = password if password is not None else parsed.password
        resolved_client = client_id or f"qoima-ctrl-{uuid.uuid4().hex[:8]}"
        return cls(
            host=parsed.hostname,
            port=port,
            use_tls=use_tls,
            username=resolved_user or None,
            password=resolved_pass or None,
            tls_ca_cert=tls_ca_cert or None,
            client_id=resolved_client,
            keepalive_s=max(5, keepalive_s),
        )


class InMemoryMqttBus:
    """Thread-safe in-process MQTT topic bus with bounded deque history."""

    def __init__(self, *, max_history: int = 1000) -> None:
        self._lock = threading.Lock()
        self._subs: dict[str, list[MqttHandler]] = defaultdict(list)
        self._history: deque[tuple[str, dict[str, Any]]] = deque(maxlen=max(1, max_history))

    @property
    def is_connected(self) -> bool:
        return True

    @property
    def transport_name(self) -> str:
        return "in_memory"

    def subscribe(self, topic: str, handler: MqttHandler) -> None:
        with self._lock:
            self._subs[topic].append(handler)

    def publish(self, topic: str, payload: dict[str, Any], *, qos: int = 1) -> None:
        _ = qos
        with self._lock:
            self._history.append((topic, dict(payload)))
            handlers = list(self._subs.get(topic, ()))
        for handler in handlers:
            handler(topic, dict(payload))

    def history(self, topic_prefix: str = "") -> list[tuple[str, dict[str, Any]]]:
        with self._lock:
            return [(t, p) for t, p in self._history if t.startswith(topic_prefix)]

    def close(self) -> None:
        return None


def _default_client_factory(client_id: str) -> Any:
    return mqtt.Client(CallbackAPIVersion.VERSION2, client_id=client_id)


def _configure_paho_client(client: Any, config: MqttBrokerConfig) -> None:
    if config.username is not None:
        client.username_pw_set(config.username, config.password)
    if config.use_tls or config.tls_ca_cert:
        client.tls_set(ca_certs=config.tls_ca_cert)
    lwt_payload = canonical_bytes({"state": "offline", "client_id": config.client_id})
    client.will_set(LWT_TOPIC, payload=lwt_payload, qos=1, retain=True)


class PahoMqttBus:
    """Thread-safe VDA 5050 MQTT broker transport backed by `paho-mqtt` v2."""

    def __init__(
        self,
        config: MqttBrokerConfig,
        *,
        max_history: int = 1000,
        client_factory: Callable[[str], Any] | None = None,
    ) -> None:
        self.config = config
        self._lock = threading.Lock()
        self._subs: dict[str, list[MqttHandler]] = defaultdict(list)
        self._history: deque[tuple[str, dict[str, Any]]] = deque(maxlen=max(1, max_history))
        self._connected = False
        self._closed = False
        factory = client_factory or _default_client_factory
        self._client = factory(config.client_id)
        _configure_paho_client(self._client, config)
        self._client.on_connect = self._on_connect
        self._client.on_disconnect = self._on_disconnect
        self._client.on_message = self._on_message

    @property
    def is_connected(self) -> bool:
        with self._lock:
            return self._connected

    @property
    def transport_name(self) -> str:
        return "paho_mqtt"

    def connect(self) -> None:
        self._client.connect(self.config.host, self.config.port, self.config.keepalive_s)
        self._client.loop_start()

    def _on_connect(
        self,
        client: Any,
        _userdata: Any,
        _flags: Any,
        reason_code: Any,
        _properties: Any = None,
    ) -> None:
        with self._lock:
            self._connected = True
            topics = list(self._subs.keys())
        logger.info(
            "Connected to MQTT broker %s:%d (%s)", self.config.host, self.config.port, reason_code
        )
        for topic in topics:
            client.subscribe(topic, qos=1)

    def _on_disconnect(
        self,
        _client: Any,
        _userdata: Any,
        _disconnect_flags: Any = None,
        reason_code: Any = None,
        _properties: Any = None,
    ) -> None:
        with self._lock:
            self._connected = False
        logger.warning("Disconnected from MQTT broker (%s)", reason_code)

    def _on_message(self, _client: Any, _userdata: Any, msg: Any) -> None:
        topic = str(msg.topic)
        try:
            decoded = parse_json(bytes(msg.payload))
        except Exception:
            logger.exception("Ignoring malformed JSON MQTT frame on topic %s", topic)
            return
        if not isinstance(decoded, dict):
            logger.warning("Ignoring non-object MQTT payload on topic %s", topic)
            return
        with self._lock:
            handlers = list(self._subs.get(topic, ()))
        for handler in handlers:
            try:
                handler(topic, dict(decoded))
            except Exception:
                logger.exception("MQTT handler failed for topic %s", topic)

    def subscribe(self, topic: str, handler: MqttHandler) -> None:
        with self._lock:
            already = topic in self._subs
            self._subs[topic].append(handler)
            should_sub = self._connected and not already
        if should_sub:
            self._client.subscribe(topic, qos=1)

    def publish(self, topic: str, payload: dict[str, Any], *, qos: int = 1) -> None:
        encoded = canonical_bytes(payload)
        with self._lock:
            self._history.append((topic, dict(payload)))
        info = self._client.publish(topic, encoded, qos=qos)
        if getattr(info, "rc", mqtt.MQTT_ERR_SUCCESS) != mqtt.MQTT_ERR_SUCCESS:
            raise RuntimeError(f"MQTT publish failed for {topic} (rc={info.rc})")

    def history(self, topic_prefix: str = "") -> list[tuple[str, dict[str, Any]]]:
        with self._lock:
            return [(t, p) for t, p in self._history if t.startswith(topic_prefix)]

    def close(self) -> None:
        with self._lock:
            if self._closed:
                return
            self._closed = True
            self._connected = False
        try:
            self._client.loop_stop()
        finally:
            self._client.disconnect()


def open_mqtt_bus_from_env() -> MqttBus:
    """Return `PahoMqttBus` when `QOIMA_MQTT_BROKER_URL` is set, else `InMemoryMqttBus`."""
    broker_url = os.environ.get("QOIMA_MQTT_BROKER_URL", "").strip()
    if not broker_url:
        return InMemoryMqttBus()
    config = MqttBrokerConfig.from_url(
        broker_url,
        username=os.environ.get("QOIMA_MQTT_USERNAME", "").strip() or None,
        password=os.environ.get("QOIMA_MQTT_PASSWORD", "").strip() or None,
        tls_ca_cert=os.environ.get("QOIMA_MQTT_TLS_CA_CERT", "").strip() or None,
        client_id=os.environ.get("QOIMA_MQTT_CLIENT_ID", "").strip() or None,
    )
    bus = PahoMqttBus(config)
    bus.connect()
    return bus


__all__ = [
    "LWT_TOPIC",
    "InMemoryMqttBus",
    "MqttBrokerConfig",
    "MqttBus",
    "MqttHandler",
    "PahoMqttBus",
    "open_mqtt_bus_from_env",
]
