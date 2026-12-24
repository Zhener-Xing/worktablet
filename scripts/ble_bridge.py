"""只负责 BLE 连接和转交小包；照片拼接、保存仍由 TypeScript 完成。"""
import argparse
import asyncio
import json
import sys
import fcntl
import time
import uuid
from pathlib import Path

SERVICE_UUID = "19b10000-e8f2-537e-4f6c-d104768a1214"
PHOTO_UUID = "19b10005-e8f2-537e-4f6c-d104768a1214"
WIFI_CONFIG_UUID = "19b10007-e8f2-537e-4f6c-d104768a1214"
WIFI_STATUS_UUID = "19b10008-e8f2-537e-4f6c-d104768a1214"


def emit(kind, **fields):
    # stdout 专门用于逐行 JSON，不能混入普通调试文本。
    print(json.dumps({"type": kind, **fields}, ensure_ascii=False), flush=True)


def config_packets(payload):
    if not isinstance(payload, bytes) or not 2 <= len(payload) <= 160:
        raise ValueError('Invalid Wi-Fi configuration size')
    yield bytes([1, len(payload) & 255, len(payload) >> 8])
    for sequence, offset in enumerate(range(0, len(payload), 18)):
        yield bytes([2, sequence]) + payload[offset:offset + 18]
    yield b'\x03'


async def wifi_session(client, path, peer, refresh_photo_subscription=None, photo_busy=lambda: False):
    """Use the same BLE owner; protected writes trigger macOS pairing as needed."""
    if not path:
        return
    if not client.services.get_characteristic(WIFI_CONFIG_UUID):
        emit('wifi', state='unsupported', peerSession=peer['session'])
        return
    sent, failed, previous_status = None, None, None
    refreshed = False
    stream_ready = False
    while client.is_connected:
        marker = None
        try:
            if photo_busy():
                await asyncio.sleep(.25)
                continue
            value = json.loads(Path(path).read_text())
            # A previous bridge/process may have left a private session file.
            # Wait for the host to publish credentials for this exact BLE link.
            if value.get('peer') != peer:
                await asyncio.sleep(.25)
                continue
            marker = (value['revision'], value['payload'])
            if marker == failed:
                await asyncio.sleep(2)
                continue
            if marker != sent:
                emit('wifi', state='provisioning', peerSession=peer['session'])
                payload = bytes.fromhex(value['payload'])
                for packet in config_packets(payload):
                    await client.write_gatt_char(WIFI_CONFIG_UUID, packet, response=True)
                # Pairing/bond restoration can overwrite a CCCD subscribed before
                # encryption. Re-establish photo notifications after protected writes.
                if refresh_photo_subscription and not refreshed:
                    await refresh_photo_subscription()
                    refreshed = True
                sent = marker
            raw = bytes(await client.read_gatt_char(WIFI_STATUS_UUID))
            if raw != previous_status:
                status = json.loads(raw.decode('utf-8'))
                if not stream_ready and status.get('voiceStream') == 1:
                    await client.write_gatt_char(WIFI_CONFIG_UUID, b'\x05\x01', response=True)
                    stream_ready = True
                emit('wifi', peerSession=peer['session'],
                     voiceStream=stream_ready,
                     **{key: status[key] for key in ('state', 'firmware', 'ip', 'aps', 'targetAps', 'audioState', 'audioBytes', 'psk64') if key in status})
                previous_status = raw
        except asyncio.CancelledError:
            raise
        except Exception:
            # Do not log exception payloads: BLE writes/file contents contain secrets.
            emit('wifi', state='pairing_failed', peerSession=peer['session'])
            # Retry only on an explicit new config/retry or on a new connection.
            failed = marker
            await asyncio.sleep(5)
        await asyncio.sleep(2)


async def confirm_voice(client, path, packet):
    """Only ACK a continuous utterance committed by the local receiver."""
    identifier = packet[2:18]
    pcm_bytes = int.from_bytes(packet[18:22], 'little')
    record = Path(path).parent / '.workbench-audio' / (identifier.hex() + '.json')
    for _ in range(40):
        if not client.is_connected:
            return
        try:
            entry = json.loads(record.read_text())
        except (OSError, ValueError):
            entry = {}
        if (entry.get('id') == identifier.hex() and entry.get('state') == 'saved'
                and entry.get('streamed') is True and entry.get('ms') == pcm_bytes / 32):
            try:
                await client.write_gatt_char(WIFI_CONFIG_UUID, b'\x04' + identifier, response=True)
            except Exception:
                pass  # The board will retry the original WAV via Wi-Fi.
            return
        await asyncio.sleep(.015)


async def run(device_id, wifi_path=None):
    state = {"client": None, "disconnected": None}

    async def heartbeat():
        while True:
            client = state['client']
            connected = client is not None and client.is_connected
            emit('heartbeat', connected=bool(connected))
            if client is not None and not connected:
                state['disconnected'].set()
            await asyncio.sleep(1)

    pulse = asyncio.create_task(heartbeat())
    try:
        return await run_connections(device_id, state, wifi_path)
    finally:
        pulse.cancel()
        await asyncio.gather(pulse, return_exceptions=True)


async def run_connections(device_id, state, wifi_path=None):
    try:
        from bleak import BleakClient, BleakScanner
    except ImportError:
        emit("error", message="缺少 Bleak，请先执行 .venv/bin/python -m pip install 'bleak>=3,<4'")
        return 1

    known_device_id = device_id
    while True:
        state['client'] = None
        emit("status", message="正在扫描 worktablet，请确认板子已运行新固件……")
        try:
            if known_device_id:
                # Reconnect the already selected board immediately when it
                # advertises; don't impose a six-second scan on every wake.
                found = await BleakScanner.find_device_by_filter(
                    lambda device, advertisement: device.address.lower() == known_device_id.lower()
                    and SERVICE_UUID in [uuid.lower() for uuid in advertisement.service_uuids],
                    timeout=6.0, service_uuids=[SERVICE_UUID])
                matches = [found] if found else []
            else:
                discovered = await BleakScanner.discover(
                    timeout=6.0, return_adv=True, service_uuids=[SERVICE_UUID])
                matches = [device for device, advertisement in discovered.values()
                           if SERVICE_UUID in [uuid.lower() for uuid in advertisement.service_uuids]]
            if len(matches) > 1:
                identities = ", ".join(f"{d.name}: {d.address}" for d in matches)
                emit("error", message=f"找到多块板子，请用 --device 指定：{identities}")
                return 1
            if not matches:
                emit("status", message="未找到板子，稍后重试。")
                await asyncio.sleep(2)
                continue

            disconnected = asyncio.Event()
            state['disconnected'] = disconnected
            flow = {'overflow': False, 'photo_active': False, 'last_packet': 0.0}
            packets = asyncio.Queue(maxsize=256)

            def on_packet(_characteristic, data, queue=packets, event=disconnected, session=flow):
                # 回调只交付数据；队列溢出时中止连接，避免输出缺包照片。
                if event.is_set():
                    return
                if data[:2] != b'\xfd\xff':  # live mic levels do not occupy the JPEG stream
                    session['photo_active'] = bytes(data) != b'\xff\xff' and data[:2] != b'\xfb\xff'
                    session['last_packet'] = time.monotonic()
                try:
                    queue.put_nowait(bytes(data))
                except asyncio.QueueFull:
                    session['overflow'] = True
                    event.set()

            async def forward_packets(queue=packets):
                while True:
                    packet = await queue.get()
                    emit("packet", data=packet.hex())
                    if wifi_path and len(packet) == 22 and packet[:2] == b'\xfb\xff':
                        await confirm_voice(client, wifi_path, packet)

            device = matches[0]
            known_device_id = device.address
            emit("status", message=f"正在连接 {device.name or 'worktablet'} ({device.address})")
            async with BleakClient(device, disconnected_callback=lambda _, event=disconnected: event.set()) as client:
                await client.start_notify(PHOTO_UUID, on_packet)
                state['client'] = client
                peer = {'device': device.address, 'session': str(uuid.uuid4())}
                emit('connection', connected=True, **peer)
                emit("status", message="已连接并订阅照片。现在短按板子 B 按钮拍照；Ctrl+C 停止接收。")
                forwarder = asyncio.create_task(forward_packets())
                disconnect_waiter = asyncio.create_task(disconnected.wait())
                async def refresh_photo_subscription():
                    await client.stop_notify(PHOTO_UUID)
                    await client.start_notify(PHOTO_UUID, on_packet)

                wifi_worker = asyncio.create_task(wifi_session(client, wifi_path, peer, refresh_photo_subscription,
                    lambda session=flow: session['photo_active'] and time.monotonic()-session['last_packet'] < 5))
                try:
                    done, _ = await asyncio.wait(
                        [forwarder, disconnect_waiter], return_when=asyncio.FIRST_COMPLETED)
                    if forwarder in done:
                        await forwarder  # 转发错误不能被悄悄忽略。
                finally:
                    forwarder.cancel()
                    disconnect_waiter.cancel()
                    wifi_worker.cancel()
                    await asyncio.gather(forwarder, disconnect_waiter, wifi_worker, return_exceptions=True)
            state['client'] = None
            emit("reset", message="电脑接收队列溢出，重新连接" if flow['overflow'] else "蓝牙已断开，重新连接")
        except (BrokenPipeError, ConnectionResetError):
            return 1
        except Exception as error:
            state['client'] = None
            emit("reset", message=f"蓝牙连接失败：{error}。请检查蓝牙权限和板子状态。")
        await asyncio.sleep(2)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--device", help="macOS 设备 UUID，多块 worktablet 时使用")
    parser.add_argument("--wifi-session", help="本机接收器生成的私有配网会话文件")
    args = parser.parse_args()
    # One radio owner, including when a terminal receiver is started by mistake.
    lock_dir = Path.home() / 'Library/Caches/worktablet'
    lock_dir.mkdir(parents=True, exist_ok=True)
    lock = (lock_dir / 'receiver.lock').open('a')
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        emit('error', message='worktablet 接收器已在后台运行。')
        lock.close()
        return 1
    try:
        return asyncio.run(run(args.device, args.wifi_session))
    except KeyboardInterrupt:
        return 0
    finally:
        lock.close()


if __name__ == "__main__":
    sys.exit(main())
