import unittest
from unittest.mock import patch

import mac_power


class MacPowerTests(unittest.TestCase):
    def test_run_holds_the_mac_awake_until_it_exits(self):
        with patch.object(mac_power.shutil, 'which', return_value='/usr/bin/caffeinate'), \
                patch.object(mac_power.subprocess, 'Popen') as popen:
            mac_power.hold_awake(123)
        self.assertEqual(popen.call_args.args[0], ['/usr/bin/caffeinate', '-i', '-s', '-w', '123'])
        with patch.object(mac_power.shutil, 'which', return_value=None):
            self.assertIsNone(mac_power.hold_awake(123))

    def test_wake_time_parses_sysctl_output(self):
        self.assertEqual(mac_power.parse_wake_time('{ sec = 1795405022, usec = 712014 } Mon Nov 23 11:37:02 2026'), 1795405022)
        self.assertIsNone(mac_power.parse_wake_time(''))

    def test_failed_run_names_a_sleep_that_happened_during_it(self):
        with patch.object(mac_power, 'last_wake', return_value=1000):
            failed = mac_power.note_sleep({'status': 'error', 'summary': '和手机的网络调试连接中断了。'}, 900)
            self.assertTrue(failed['summary'].startswith('Mac 在任务进行中睡眠了'))
            self.assertTrue(failed['macSlept'])
            self.assertNotIn('macSlept', mac_power.note_sleep({'status': 'preview_ready', 'summary': 'ok'}, 900))
            self.assertNotIn('macSlept', mac_power.note_sleep({'status': 'error', 'summary': 'x'}, 1100))
        with patch.object(mac_power, 'last_wake', return_value=None):
            self.assertNotIn('macSlept', mac_power.note_sleep({'status': 'error', 'summary': 'x'}, 900))


if __name__ == '__main__':
    unittest.main()
