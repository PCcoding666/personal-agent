import unittest
from unittest.mock import AsyncMock, patch

import mobile_transport as link
import run
from mobile_trace import DeviceConnectionError


class MobileTransportTests(unittest.IsolatedAsyncioTestCase):
    usb = 'PHONE123'
    network = '100.64.0.123:5555'
    portal = 'http://100.64.0.123:8080'

    def request(self, **extra):
        return {'device': self.portal, 'usbSerial': self.usb, 'adbSerial': self.network, **extra}

    async def test_usb_wins_without_touching_network_and_unplug_changes_next_run(self):
        req = self.request()
        with patch.object(link, '_adb', AsyncMock(side_effect=[self.usb, '', self.usb, self.usb])) as adb:
            self.assertEqual(await run.choose_transport(req, True), (self.usb, True))
            self.assertEqual(adb.await_count, 1)
            self.assertEqual(adb.await_args.args, ('-s', self.usb, 'shell', 'getprop', 'ro.serialno'))
            self.assertEqual(await run.choose_transport(req, True), (self.network, True))
            self.assertEqual(req['_transport'], 'network_adb')
            self.assertEqual(await run.choose_transport(req, True), (self.usb, True))
            self.assertEqual(req['device'], self.portal)
            self.assertEqual(req['adbSerial'], self.network)

    async def test_disconnect_redials_the_named_phone_before_using_the_portal(self):
        for last, expected in [(self.usb, (self.network, True)), ('', (self.portal, False))]:
            with patch.object(link, '_adb', AsyncMock(side_effect=['', '', '', '', last])) as adb:
                req = self.request()
                self.assertEqual(await run.choose_transport(req, True), expected)
                self.assertEqual([c.args[0] for c in adb.await_args_list], ['-s','-s','disconnect','connect','-s'])
                self.assertTrue(all(c.args[1] == self.network for c in adb.await_args_list[1:]))
                self.assertEqual(req['_transport'], 'network_adb' if last else 'portal')

    async def test_wrong_device_is_not_used_even_after_redial(self):
        for seq in [['OTHER'], ['', 'OTHER'], ['', '', '', '', 'OTHER']]:
            with patch.object(link, '_adb', AsyncMock(side_effect=seq)):
                with self.assertRaisesRegex(DeviceConnectionError, '序列号'):
                    await run.choose_transport(self.request(), True)

    async def test_missing_and_explicit_targets_do_not_choose_arbitrary_devices(self):
        with patch.object(link, '_adb', AsyncMock(return_value='')) as adb:
            self.assertEqual(await run.choose_transport(self.request(device='PINNED'), True), ('PINNED', True))
            self.assertEqual(await run.choose_transport(self.request(usbSerial=None), True), (self.portal, True))
            self.assertEqual(await run.choose_transport(self.request(_portalOnly=True), False), (self.portal, False))
            adb.assert_not_awaited()
            self.assertEqual(await run.choose_transport(self.request(), False), (self.portal, False))
            self.assertEqual(await run.choose_transport(self.request(adbSerial=None), True), (self.portal, False))
            self.assertTrue(all(c.args[1] == self.usb for c in adb.await_args_list))
            for req in [self.request(usbSerial='-d'), self.request(adbSerial='-s'), self.request(adbSerial='x:65536')]:
                with self.assertRaises(ValueError):
                    await run.choose_transport(req, True)

    async def test_status_is_passive_and_checks_portal_authentication(self):
        with patch.object(link, '_adb', AsyncMock(return_value='')) as adb, \
                patch('portal_connection.check_connection', AsyncMock()) as check:
            self.assertEqual(await link.inspect_link(self.usb, self.network, self.portal, 'token-path'), 'portal')
            check.assert_awaited_once_with({'device': self.portal, 'tokenFile': 'token-path'})
            check.side_effect = PermissionError()
            self.assertEqual(await link.inspect_link(self.usb, self.network, self.portal, 'token-path'), 'offline')
            self.assertEqual(await link.inspect_link(self.usb, self.network, '', ''), 'no_adb')
            self.assertTrue(all(c.args[0] == '-s' for c in adb.await_args_list))

    async def test_queued_action_must_not_repeat_if_wire_drops(self):
        for mode, scenario in [('commit_action','generic_mobile'), ('take_ticket','meituan_queue'), ('preview','generic_mobile')]:
            req = self.request(mode=mode, scenario=scenario, _hiddenDisplay=True)
            with patch.object(run, 'execute', AsyncMock(side_effect=run.DeviceLinkLost())) as execute:
                with self.assertRaises(run.DeviceLinkLost):
                    await run.run_with_fallback(req, None)
                execute.assert_awaited_once()
