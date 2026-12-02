import importlib.util
import pathlib
import subprocess
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).parent

def load(name):
    spec = importlib.util.spec_from_file_location(name, str(ROOT / (name + '-prime-daemon-launch.py')))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module

class ManagedLauncherTests(unittest.TestCase):
    def test_missing_peer_never_invokes_interactive_polkit(self):
        for name in ['maria', 'devvm']:
            module = load(name)
            peer = module.Peer(1234, True)
            results = [subprocess.CompletedProcess([], 0, 'inactive\n', ''), subprocess.CompletedProcess([], 0, '', '')] if name == 'devvm' else [subprocess.CompletedProcess([], 0, '', '')]
            with self.subTest(host=name), mock.patch.object(module, 'require_uid'), mock.patch.object(module, 'probe', side_effect=[None, peer]), mock.patch.object(module.subprocess, 'run', side_effect=results) as run:
                (module.ensure if name == 'devvm' else module.ensure_running)()
                mutations = [call[0][0] for call in run.call_args_list if 'start' in call[0][0]]
                self.assertEqual(len(mutations), 1)
                command = mutations[0]
                self.assertEqual(command[:3], ['/usr/bin/sudo', '-n', '/usr/bin/systemctl'])
                self.assertIn('--no-ask-password', command)
                self.assertEqual(command[-1], name + '-prime-daemon.service')

    def test_ready_peer_never_mutates_service(self):
        for name in ['maria', 'devvm']:
            module = load(name)
            with self.subTest(host=name), mock.patch.object(module, 'require_uid'), mock.patch.object(module, 'probe', return_value=module.Peer(1234, True)), mock.patch.object(module.subprocess, 'run') as run:
                (module.ensure if name == 'devvm' else module.ensure_running)()
                run.assert_not_called()

    def test_permission_failure_is_terminal_without_interactive_fallback(self):
        module = load('maria')
        with mock.patch.object(module, 'require_uid'), mock.patch.object(module, 'probe', return_value=None), mock.patch.object(module.subprocess, 'run', return_value=subprocess.CompletedProcess([], 1, '', 'permission denied')) as run:
            with self.assertRaises(module.LaunchError):
                module.ensure_running()
            self.assertEqual(run.call_count, 1)
            self.assertEqual(run.call_args[0][0][0:2], ['/usr/bin/sudo', '-n'])

if __name__ == '__main__':
    unittest.main()
