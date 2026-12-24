"""Build the local, permission-aware current-Wi-Fi importer (no credential reads)."""
import plistlib
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / 'dist' / 'worktablet WiFi Import.app'
contents = APP / 'Contents'
(contents / 'MacOS').mkdir(parents=True, exist_ok=True)
info = {
    'CFBundleIdentifier': 'local.worktablet.wifi-import',
    'CFBundleName': 'worktablet WiFi Import',
    'CFBundleDisplayName': 'worktablet Wi-Fi 配网',
    'CFBundleExecutable': 'worktabletWiFiImport',
    'CFBundlePackageType': 'APPL',
    'CFBundleVersion': '1',
    'CFBundleShortVersionString': '1.0',
    'LSMinimumSystemVersion': '13.0',
    'LSUIElement': True,
    'NSLocationUsageDescription': '仅用于读取 Mac 当前连接的 Wi-Fi 名称，以便眼镜连接同一网络；不会采集或保存地理位置。',
    'NSLocationWhenInUseUsageDescription': '仅用于读取 Mac 当前连接的 Wi-Fi 名称，以便眼镜连接同一网络；不会采集或保存地理位置。',
    'NSAppTransportSecurity': {'NSAllowsLocalNetworking': True},
}
with (contents / 'Info.plist').open('wb') as stream:
    plistlib.dump(info, stream)
subprocess.run(['xcrun', 'swiftc', '-swift-version', '5', '-O',
                '-module-cache-path', str(ROOT / 'build' / 'wifi-import-module-cache'),
                str(ROOT / 'native/wifi_import/main.swift'), '-o',
                str(contents / 'MacOS/worktabletWiFiImport'),
                '-framework', 'AppKit', '-framework', 'CoreLocation',
                '-framework', 'CoreWLAN', '-framework', 'Security'], check=True)
subprocess.run(['codesign', '--force', '--sign', '-', '--timestamp=none', str(APP)], check=True)
subprocess.run(['codesign', '--verify', '--deep', '--strict', str(APP)], check=True)
print(f'已构建：{APP}')
