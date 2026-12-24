"""Manage the macOS background receiver for the Zhixu desktop workbench."""
import argparse
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import time

ROOT = Path(__file__).resolve().parents[1]
LABEL = 'local.worktablet.receiver'


def definition(root, node, logs):
    python = str(root / '.venv/bin/python')
    return {
        'Label': LABEL, 'ProgramArguments': [node, str(root / 'src/worktablet/receive_ble.ts')],
        'WorkingDirectory': str(root),
        'RunAtLoad': True, 'KeepAlive': True, 'ThrottleInterval': 15,
        'LimitLoadToSessionType': 'Aqua', 'ProcessType': 'Background',
        'EnvironmentVariables': {'PATH': '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin',
                                 'WORKTABLET_PYTHON': python},
        'StandardOutPath': str(logs / f'{LABEL}.log'),
        'StandardErrorPath': str(logs / f'{LABEL}.error.log'),
    }


def install(domain, path, config):
    service = f"{domain}/{config['Label']}"
    running = subprocess.run(['launchctl', 'print', service], capture_output=True)
    if running.returncode == 0:
        if path.exists() and plistlib.loads(path.read_bytes()) == config:
            subprocess.run(['launchctl', 'kickstart', '-k', service], check=True)
            return
        subprocess.run(['launchctl', 'bootout', service], check=True)
        # launchd can acknowledge bootout while Node is still closing BLE/Wi-Fi.
        for _ in range(40):
            if subprocess.run(['launchctl', 'print', service], capture_output=True).returncode != 0:
                break
            time.sleep(.5)
        else:
            raise RuntimeError(f'{service} is still shutting down. Original configuration retained.')
    path.write_bytes(plistlib.dumps(config))
    path.chmod(0o600)
    for attempt in range(10):
        result = subprocess.run(['launchctl', 'bootstrap', domain, str(path)], capture_output=True)
        if result.returncode == 0:
            return
        if attempt == 9:
            raise RuntimeError(result.stderr.decode().strip())
        time.sleep(.5)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--app',type=Path,help='Installed worktablet.app with bundled runtimes')
    parser.add_argument('action', choices=['install', 'remove', 'status'])
    args = parser.parse_args()
    domain = f'gui/{os.getuid()}'
    agents = Path.home() / 'Library/LaunchAgents'
    service = f'{domain}/{LABEL}'
    path = agents / f'{LABEL}.plist'
    if args.action == 'status':
        subprocess.run(['launchctl', 'print', service])
        return
    if args.action == 'remove':
        subprocess.run(['launchctl', 'bootout', service], capture_output=True)
        path.unlink(missing_ok=True)
        return
    logs = Path.home() / 'Library/Logs/worktablet'
    if args.app:
        contents = args.app.resolve(strict=True) / 'Contents'
        root = contents / 'Resources/receiver'
        node = contents / 'MacOS/node'
        if not all(f.is_file() for f in [node, root/'python/bin/python', root/'src/worktablet/receive_ble.ts']):
            parser.error('Missing bundled receiver or runtimes.')
        config = definition(root, str(node), logs)
        config['WorkingDirectory'] = str(Path.home()/'Library/Application Support/worktablet')
        Path(config['WorkingDirectory']).mkdir(mode=0o700,parents=True,exist_ok=True)
        config['EnvironmentVariables'] = {'PATH':'/usr/bin:/bin:/usr/sbin:/sbin'}
    else:
        node = shutil.which('node')
        if not node or not (ROOT / '.venv/bin/python').exists():
            parser.error('Node and the project Python environment must be installed first.')
        config = definition(ROOT,node,logs)
    logs.mkdir(parents=True, exist_ok=True)
    agents.mkdir(parents=True, exist_ok=True)
    install(domain, path, config)
    print('worktablet receiver installed for the current user.')


if __name__ == '__main__':
    main()
