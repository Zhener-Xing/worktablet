"""只通过 USB 查询/导出板上最近一段录音；不启动录音，不连接后端。"""
import argparse
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import select
import struct
import termios
import tempfile
import time
import tty
import wave
import zlib

MAX_WAV_BYTES = 640044


class UsbLines:
    def __init__(self, port):
        self.fd = os.open(port, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
        try:
            fcntl.flock(self.fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            tty.setraw(self.fd, termios.TCSANOW)
            attributes = termios.tcgetattr(self.fd)
            attributes[2] = (attributes[2] | termios.CLOCAL | termios.CREAD) & ~termios.HUPCL
            attributes[4] = attributes[5] = termios.B115200
            termios.tcsetattr(self.fd, termios.TCSANOW, attributes)
            termios.tcflush(self.fd, termios.TCIFLUSH)
            self.buffer = bytearray()
        except BaseException:
            os.close(self.fd)
            raise

    def write(self, command):
        data = memoryview((command + '\n').encode('ascii'))
        while data:
            if not select.select([], [self.fd], [], 2)[1]:
                raise TimeoutError('USB 写入超时')
            data = data[os.write(self.fd, data):]

    def line(self, timeout):
        end = time.monotonic() + timeout
        while True:
            if b'\n' in self.buffer:
                value, _, rest = self.buffer.partition(b'\n')
                self.buffer = bytearray(rest)
                return value.decode('ascii', errors='replace').strip()
            remaining = end - time.monotonic()
            if remaining <= 0 or not select.select([self.fd], [], [], remaining)[0]:
                raise TimeoutError('板子尚未响应；请等录音/拍照结束后重试')
            data = os.read(self.fd, 4096)
            if not data:
                raise ConnectionError('USB 已断开')
            self.buffer.extend(data)
            if len(self.buffer) > 16384:
                self.buffer.clear()

    def close(self):
        os.close(self.fd)


def status(link):
    for _ in range(3):
        link.write('WG_AUDIO_STATUS')
        deadline = time.monotonic() + 2
        try:
            while time.monotonic() < deadline:
                line = link.line(max(.01, deadline-time.monotonic()))
                if not line.startswith('WG_AUDIO_STATUS '):
                    continue
                value = json.loads(line[len('WG_AUDIO_STATUS '):])
                if (type(value.get('bytes')) is not int or not 0 <= value['bytes'] <= MAX_WAV_BYTES or
                        type(value.get('id')) is not int or not 0 <= value['id'] <= 0xffffffff or
                        value.get('rate') != 16000 or value.get('maxMs') != 20000):
                    raise ValueError('录音状态无效')
                return value
        except (TimeoutError, json.JSONDecodeError):
            continue
    raise TimeoutError('未读到录音状态；请确认新版已启动、录音/拍照已结束')


def read_chunk(link, record_id, offset, count):
    for _ in range(3):
        link.write(f'WG_AUDIO_READ {record_id} {offset}')
        deadline = time.monotonic() + 2
        try:
            while time.monotonic() < deadline:
                line = link.line(max(.01, deadline-time.monotonic()))
                if line.startswith('WG_AUDIO_ERROR '):
                    raise RuntimeError('录音已被替换或已丢失；没有保存不完整文件')
                if not line.startswith('WG_AUDIO_DATA '):
                    continue
                try:
                    _, current_id, position, checksum, content = line.split()
                    if int(current_id) != record_id or int(position) != offset:
                        continue
                    data = bytes.fromhex(content)
                    if len(data) == count and zlib.crc32(data) == int(checksum, 16):
                        return data
                except ValueError:
                    pass
                break  # Damaged/mixed serial log: retry this exact chunk.
        except TimeoutError:
            continue
    raise RuntimeError(f'USB 数据校验失败，位置 {offset}；没有保存不完整文件')


def download(link, snapshot):
    size = snapshot['bytes']
    if size <= 44 or size > MAX_WAV_BYTES or not snapshot['id']:
        raise ValueError('板子里还没有录音；请先按住 D0 满半秒后说话，松手停止')
    data = bytearray()
    while len(data) < size:
        data.extend(read_chunk(link, snapshot['id'], len(data), min(512, size-len(data))))
    result = bytes(data)
    with wave.open(io.BytesIO(result), 'rb') as audio:
        if (audio.getnchannels(), audio.getsampwidth(), audio.getframerate()) != (1, 2, 16000):
            raise ValueError('WAV 格式不匹配')
        if not 0 < audio.getnframes() <= 320000 or audio.getnframes()*2+44 != size:
            raise ValueError('WAV 时长或长度不匹配')
        if len(audio.readframes(audio.getnframes())) != size-44:
            raise ValueError('WAV 数据不完整')
    return result


def describe(data):
    samples = struct.unpack('<' + 'h' * ((len(data)-44)//2), data[44:])
    return {'bytes': len(data), 'seconds': len(samples)/16000, 'sampleRate': 16000,
            'channels': 1, 'bits': 16, 'peak': max(abs(x) for x in samples),
            'rms': round((sum(x*x for x in samples)/len(samples))**.5, 2),
            'clippedSamples': sum(x in (-32768, 32767) for x in samples),
            'sha256': hashlib.sha256(data).hexdigest()}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('status', 'save'))
    parser.add_argument('--port', default='/dev/cu.usbmodem1101')
    parser.add_argument('--output', help='WAV 保存路径；默认 received/audio/日期时间.wav')
    args = parser.parse_args()
    link = UsbLines(args.port)
    try:
        snapshot = status(link)
        if args.action == 'status':
            print(json.dumps(snapshot, ensure_ascii=False))
            return
        data = download(link, snapshot)
        output = Path(args.output) if args.output else Path(__file__).resolve().parents[1] / 'received/audio' / (
            time.strftime('%Y%m%d-%H%M%S') + f'-{snapshot["id"]}.wav')
        output.parent.mkdir(parents=True, exist_ok=True)
        # Complete validation precedes creation; never overwrite an existing clip.
        with tempfile.NamedTemporaryFile(dir=output.parent, prefix='.audio-', suffix='.partial') as file:
            file.write(data)
            file.flush()
            os.link(file.name, output)  # Atomic publication, fails if the destination exists.
        print(json.dumps({'output': str(output.resolve()), 'id': snapshot['id'], **describe(data)}, ensure_ascii=False))
    finally:
        link.close()


if __name__ == '__main__':
    main()
