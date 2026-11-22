import os
import unittest
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, HTTPServer
from threading import Thread
from unittest.mock import patch

import httpx

from portal_connection import check_connection, portal_driver


@contextmanager
def recording_endpoint(status):
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def respond(self):
            requests.append((self.command, self.path, self.headers.get("Authorization")))
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"fixture":true}')

        do_GET = do_POST = do_CONNECT = respond

        def log_message(self, *args):
            pass

    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02})
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", requests
        finally:
            server.shutdown()
            thread.join()


class PortalProxyTests(unittest.IsolatedAsyncioTestCase):
    async def test_only_portal_driver_bypasses_the_proxy(self):
        with recording_endpoint(200) as (phone, device_requests), recording_endpoint(503) as (proxy, proxy_requests):
            proxy_env = {
                "HTTP_PROXY": proxy, "HTTPS_PROXY": proxy, "NO_PROXY": "",
                "MOBILERUN_DEVICE_TOKEN": "test-device-token",
            }
            with patch.dict(os.environ, proxy_env, clear=True):
                await check_connection({"device": phone})
                self.assertEqual(device_requests, [("GET", "/version", "Bearer test-device-token")])
                driver = portal_driver(phone, "test-device-token", timeout=2)
                await driver.connect()
                # Exercise the same authenticated client after the handshake as well.
                try:
                    self.assertEqual(await driver.get_ui_tree(), {"fixture": True})
                finally:
                    await driver.transport.aclose()

                # An ordinary HTTP client must still proxy even the very same host.
                # The simulated proxy rejects HTTPS tunnels before making any onward connection.
                async with httpx.AsyncClient(timeout=2) as normal:
                    response = await normal.get(phone + "/control")
                    self.assertEqual(response.status_code, 503)
                    with self.assertRaises(httpx.ProxyError):
                        await normal.get("https://anthropic.invalid/v1/models")

        self.assertEqual(device_requests.count(("GET", "/version", "Bearer test-device-token")), 2)
        self.assertTrue(all(auth == "Bearer test-device-token" for _, _, auth in device_requests))
        self.assertEqual(device_requests[-1], ("GET", "/state_full", "Bearer test-device-token"))
        self.assertEqual(proxy_requests, [
            ("GET", phone + "/control", None),
            ("CONNECT", "anthropic.invalid:443", None),
        ])
