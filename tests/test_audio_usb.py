import io
import json
import unittest
import wave
import zlib

from scripts import audio_usb as usb


def wav(seconds=1):
    out = io.BytesIO()
    with wave.open(out, 'wb') as audio:
        audio.setnchannels(1)
        audio.setsampwidth(2)
        audio.setframerate(16000)
        audio.writeframes(b'\x01\x00' * (16000 * seconds))
    return out.getvalue()


class FakeUsb:
    def __init__(self, data, corrupt_once=False, replace_at=None):
        self.data, self.lines, self.commands = data, [], []
        self.corrupt_once, self.replace_at = corrupt_once, replace_at

    def write(self, command):
        self.commands.append(command)
        self.lines.append('BLE unrelated log')
        if command == 'WG_AUDIO_STATUS':
            self.lines.append('WG_AUDIO_STATUS ' + json.dumps({
                'id': 1, 'bytes': len(self.data), 'rate': 16000, 'maxMs': 20000, 'micOff': True}))
            return
        _, record, offset = command.split()
        offset = int(offset)
        if self.replace_at is not None and offset >= self.replace_at:
            self.lines.append('WG_AUDIO_ERROR unavailable_or_changed')
            return
        data = self.data[offset:offset+512]
        checksum = zlib.crc32(data)
        if self.corrupt_once:
            checksum ^= 1
            self.corrupt_once = False
        self.lines.append(f'WG_AUDIO_DATA {record} {offset} {checksum:08x} {data.hex()}')

    def line(self, _):
        if not self.lines:
            raise TimeoutError()
        return self.lines.pop(0)


class AudioUsbTests(unittest.TestCase):
    def test_twenty_seconds_round_trip_without_backend_or_start_commands(self):
        data = wav(20)
        link = FakeUsb(data)
        self.assertEqual(usb.download(link, usb.status(link)), data)
        self.assertEqual(usb.describe(data)['seconds'], 20)
        self.assertTrue(all(c.startswith(('WG_AUDIO_STATUS', 'WG_AUDIO_READ ')) for c in link.commands))

    def test_corrupt_chunk_retried_and_logs_ignored(self):
        data = wav()
        link = FakeUsb(data, corrupt_once=True)
        self.assertEqual(usb.download(link, usb.status(link)), data)
        self.assertEqual(link.commands.count('WG_AUDIO_READ 1 0'), 2)

    def test_replaced_recording_aborts_instead_of_mixing_audio(self):
        link = FakeUsb(wav(), replace_at=512)
        with self.assertRaises(RuntimeError):
            usb.download(link, usb.status(link))

    def test_rejects_overlong_empty_and_bad_wav(self):
        with self.assertRaises(ValueError):
            usb.status(FakeUsb(wav(21)))
        with self.assertRaises(ValueError):
            usb.download(FakeUsb(b''), {'id': 0, 'bytes': 0})
        link = FakeUsb(b'X' * 1024)
        with self.assertRaises(wave.Error):
            usb.download(link, usb.status(link))


if __name__ == '__main__':
    unittest.main()
