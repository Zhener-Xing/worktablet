import plistlib
import tempfile
import unittest
from pathlib import Path
from subprocess import CompletedProcess
from unittest.mock import patch

from scripts import background_service as service


class ReceiverServiceTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.path = root / 'local.worktablet.receiver.plist'
        self.config = service.definition(root, '/usr/local/bin/node', root / 'logs')

    def test_only_receiver_is_started(self):
        self.assertEqual(self.config['Label'], 'local.worktablet.receiver')
        self.assertEqual(self.config['ProgramArguments'], [
            '/usr/local/bin/node', str(self.path.parent / 'src/worktablet/receive_ble.ts')])

    @patch.object(service.time, 'sleep')
    @patch.object(service.subprocess, 'run')
    def test_upgrade_waits_for_old_job(self, run, sleep):
        old = dict(self.config, ProgramArguments=self.config['ProgramArguments'] + ['--no-panel'])
        self.path.write_bytes(plistlib.dumps(old))
        run.side_effect = [CompletedProcess([], code) for code in (0, 0, 0, 113, 5, 0)]
        service.install('gui/501', self.path, self.config)
        self.assertEqual([c.args[0][1] for c in run.call_args_list],
                         ['print', 'bootout', 'print', 'print', 'bootstrap', 'bootstrap'])
        self.assertEqual(sleep.call_count, 2)
        self.assertEqual(plistlib.loads(self.path.read_bytes()), self.config)

    @patch.object(service.subprocess, 'run')
    def test_existing_receiver_uses_kickstart(self, run):
        self.path.write_bytes(plistlib.dumps(self.config))
        run.return_value = CompletedProcess([], 0)
        service.install('gui/501', self.path, self.config)
        run.assert_called_with(['launchctl', 'kickstart', '-k', 'gui/501/local.worktablet.receiver'], check=True)
