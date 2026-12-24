"""验证桥接的通知转交和断线清理；使用假 BLE 设备，不访问真实蓝牙。"""
import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from scripts import ble_bridge as bridge

PEER = {'device': 'test-device', 'session': 'current-connection'}

class BridgeTests(unittest.IsolatedAsyncioTestCase):
    async def test_voice_ack_requires_matching_committed_voice(self):
        with tempfile.TemporaryDirectory() as d:
            client = SimpleNamespace(is_connected=True, write_gatt_char=AsyncMock())
            identifier = bytes(range(16))
            packet = bytes([251,255])+identifier+(2560).to_bytes(4,'little')
            inbox = Path(d)/'.workbench-audio'
            inbox.mkdir()
            meta = inbox/(identifier.hex()+'.json')
            entry = dict(id=identifier.hex(),ms=80,streamed=True,state='recording')
            meta.write_text(json.dumps(entry))
            with patch.object(bridge.asyncio,'sleep',AsyncMock()):
                await bridge.confirm_voice(client,Path(d)/'session.json',packet)
            client.write_gatt_char.assert_not_awaited()
            entry['state']='saved'
            meta.write_text(json.dumps(entry))
            await bridge.confirm_voice(client,Path(d)/'session.json',packet)
            client.write_gatt_char.assert_awaited_once_with(bridge.WIFI_CONFIG_UUID,bytes([4])+identifier,response=True)

    async def test_wifi_defers_gatt_during_photo_and_refreshes_subscription_once(self):
        writes, reads, sleeps = [], [], []
        busy = True
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'session.json'
            path.write_text(json.dumps({'revision': 'one', 'payload': '0100', 'peer': PEER}))

            class Client:
                is_connected = True
                services = SimpleNamespace(get_characteristic=lambda _: True)

                async def write_gatt_char(self, _uuid, packet, response):
                    assert not busy
                    writes.append(packet)

                async def read_gatt_char(self, _uuid):
                    assert not busy
                    reads.append(True)
                    if len(reads) == 1:
                        path.write_text(json.dumps({'revision': 'two', 'payload': '0100', 'peer': PEER}))
                    else:
                        self.is_connected = False
                    return b'{"state":"disabled"}'

            async def sleep(seconds):
                nonlocal busy
                sleeps.append(seconds)
                busy = False

            refresh = AsyncMock()
            with patch.object(bridge, 'emit'), patch.object(bridge.asyncio, 'sleep', sleep):
                await bridge.wifi_session(Client(), path, PEER, refresh, lambda: busy)
            self.assertEqual(sleeps[0], .25)
            self.assertEqual(len(reads), 2)
            self.assertEqual(writes, list(bridge.config_packets(b'\x01\x00')) * 2)
            refresh.assert_awaited_once()

    async def test_wifi_provisions_on_same_client_with_ack_and_redacted_status(self):
        events, writes = [], []
        class Client:
            is_connected = True
            services = SimpleNamespace(get_characteristic=lambda uuid: uuid == bridge.WIFI_CONFIG_UUID)
            async def write_gatt_char(self, uuid, packet, response):
                self_uuid = uuid
                writes.append((self_uuid, packet, response))
            async def read_gatt_char(self, uuid):
                assert uuid == bridge.WIFI_STATUS_UUID
                self.is_connected = False
                return b'{"state":"ready","firmware":"test","ip":"10.0.0.2","audioState":"pending","audioBytes":640044,"psk64":true,"ignored":"secret"}'
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'session.json'
            path.write_text(json.dumps({'revision': 'one', 'payload': '0100', 'peer': PEER}))
            with patch.object(bridge, 'emit', lambda kind, **fields: events.append({'type': kind, **fields})), \
                 patch.object(bridge.asyncio, 'sleep', AsyncMock()):
                refresh = AsyncMock()
                await bridge.wifi_session(Client(), path, PEER, refresh)
                refresh.assert_awaited_once()
        self.assertEqual([item[1] for item in writes], list(bridge.config_packets(b'\x01\x00')))
        self.assertTrue(all(item[0] == bridge.WIFI_CONFIG_UUID and item[2] is True for item in writes))
        self.assertEqual(events[-1], {'type':'wifi', 'peerSession': PEER['session'],
                                     'state':'ready', 'firmware':'test', 'ip':'10.0.0.2',
                                     'audioState':'pending', 'audioBytes':640044, 'psk64':True, 'voiceStream':False})

    async def test_wifi_never_provisions_a_stale_connection_file(self):
        client = SimpleNamespace(is_connected=True,
            services=SimpleNamespace(get_characteristic=lambda _: True),
            write_gatt_char=AsyncMock())
        async def read(_):
            client.is_connected = False
            return b'{"state":"disabled"}'
        client.read_gatt_char = read
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'session.json'
            stale = {**PEER, 'session': 'previous-connection'}
            path.write_text(json.dumps({'revision': 'old', 'payload': '0101', 'peer': stale}))
            waited = False
            async def sleep(seconds):
                nonlocal waited
                if not waited:
                    self.assertEqual(seconds, .25)
                    client.write_gatt_char.assert_not_awaited()
                    path.write_text(json.dumps({'revision': 'new', 'payload': '0100', 'peer': PEER}))
                    waited = True
            with patch.object(bridge, 'emit'), patch.object(bridge.asyncio, 'sleep', sleep):
                await bridge.wifi_session(client, path, PEER)
            self.assertTrue(waited)
            self.assertEqual([call.args[1] for call in client.write_gatt_char.await_args_list],
                             list(bridge.config_packets(b'\x01\x00')))

    def test_wifi_config_chunks_fit_default_mtu_and_commit_once(self):
        payload = bytes(range(151))
        packets = list(bridge.config_packets(payload))
        self.assertEqual(packets[0], bytes([1, 151, 0]))
        self.assertEqual(packets[-1], b'\x03')
        self.assertTrue(all(len(packet) <= 20 for packet in packets))
        self.assertEqual(b''.join(packet[2:] for packet in packets[1:-1]), payload)
        self.assertEqual([packet[1] for packet in packets[1:-1]], list(range(9)))
        with self.assertRaises(ValueError):
            list(bridge.config_packets(b'x' * 161))

    async def test_notifications_forwarded_then_reset_on_disconnect(self):
        events = []
        device = SimpleNamespace(name="worktablet", address="test-device")
        advertisement = SimpleNamespace(service_uuids=[bridge.SERVICE_UUID])
        scanner = SimpleNamespace(discover=AsyncMock(return_value={
            "test-device": (device, advertisement)}))
        packets = [b"\x00\x00\xff\xd8", b"\x01\x00\xff\xd9", b"\xff\xff"]
        client_instance = None

        class Client:
            def __init__(self, target, disconnected_callback):
                nonlocal client_instance
                self.target = target
                self.disconnect = disconnected_callback
                self.closed = False
                client_instance = self

            async def __aenter__(self):
                self.is_connected = True
                return self

            async def __aexit__(self, *_):
                self.is_connected = False
                self.closed = True

            async def start_notify(self, uuid, callback):
                self.uuid = uuid
                for packet in packets:
                    callback(None, bytearray(packet))

        def emit(kind, **fields):
            events.append({"type": kind, **fields})
            if kind == "packet" and fields["data"] == "ffff":
                client_instance.disconnect(client_instance)

        fake_bleak = SimpleNamespace(BleakScanner=scanner, BleakClient=Client)
        # 一次完整连接后，跳出下一轮重连等待。
        with patch.dict("sys.modules", {"bleak": fake_bleak}), \
             patch.object(bridge, "emit", emit), \
             patch.object(bridge.asyncio, "sleep", AsyncMock(side_effect=asyncio.CancelledError)):
            with self.assertRaises(asyncio.CancelledError):
                await asyncio.wait_for(bridge.run(None), timeout=2)

        self.assertEqual([e["data"] for e in events if e["type"] == "packet"],
                         [p.hex() for p in packets])
        self.assertEqual(events[-1]["type"], "reset")
        self.assertEqual(client_instance.uuid, bridge.PHOTO_UUID)
        self.assertTrue(client_instance.closed)
        self.assertIs(client_instance.target, device)

    async def test_multiple_devices_require_explicit_selection(self):
        advertisement = SimpleNamespace(service_uuids=[bridge.SERVICE_UUID])
        devices = {name: (SimpleNamespace(name="worktablet", address=name), advertisement)
                   for name in ["first", "second"]}
        scanner = SimpleNamespace(discover=AsyncMock(return_value=devices))
        events = []
        with patch.dict("sys.modules", {"bleak": SimpleNamespace(
                BleakScanner=scanner, BleakClient=None)}), \
             patch.object(bridge, "emit", lambda kind, **fields: events.append((kind, fields))):
            self.assertEqual(await bridge.run(None), 1)
        self.assertEqual(events[-1][0], "error")
        self.assertIn("--device", events[-1][1]["message"])

    async def test_native_connection_loss_without_callback_and_fast_selected_scan(self):
        device = SimpleNamespace(name='worktablet', address='selected')
        advertisement = SimpleNamespace(service_uuids=[bridge.SERVICE_UUID])
        events = []

        async def find(predicate, **kwargs):
            self.assertFalse(predicate(SimpleNamespace(address='other'), advertisement))
            self.assertTrue(predicate(device, advertisement))
            self.assertEqual(kwargs['service_uuids'], [bridge.SERVICE_UUID])
            return device

        scanner = SimpleNamespace(find_device_by_filter=AsyncMock(side_effect=find),
                                  discover=AsyncMock(side_effect=AssertionError('full scan used')))

        class Client:
            def __init__(self, *_args, **_kwargs):
                self.is_connected = True

            async def __aenter__(self):
                return self

            async def __aexit__(self, *_):
                self.is_connected = False

            async def start_notify(self, *_):
                # CoreBluetooth can invalidate a session without delivering
                # the normal disconnected_callback after system sleep.
                self.is_connected = False

        def emit(kind, **fields):
            events.append({'type': kind, **fields})
            if kind == 'reset':
                raise asyncio.CancelledError

        with patch.dict('sys.modules', {'bleak': SimpleNamespace(
                BleakScanner=scanner, BleakClient=Client)}), patch.object(bridge, 'emit', emit):
            with self.assertRaises(asyncio.CancelledError):
                await asyncio.wait_for(bridge.run('selected'), timeout=2)
        self.assertIn({'type': 'heartbeat', 'connected': False}, events)
        self.assertEqual(events[-1]['type'], 'reset')
        scanner.discover.assert_not_called()


if __name__ == "__main__":
    unittest.main()
