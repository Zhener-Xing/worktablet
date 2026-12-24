"""Local-only macOS socket tests. No VPN, board or network configuration changes."""
import socket
import sys
import unittest

from scripts.bind_wifi_socket import IP_BOUND_IF, bind_interface, wifi_device


class WifiPortTest(unittest.TestCase):
    def test_find_physical_wifi_not_first_ethernet_or_tunnel(self):
        ports = ("Hardware Port: Ethernet\nDevice: en0\n\n"
                 "Hardware Port: Wi-Fi\nDevice: en4\nEthernet Address: omitted\n\n"
                 "Hardware Port: Thunderbolt Bridge\nDevice: bridge0\n")
        self.assertEqual(wifi_device(ports), "en4")
        for bad in ("", "Hardware Port: Wi-Fi\nDevice: utun7", "Hardware Port: Ethernet\nDevice: en0"):
            with self.assertRaises(ValueError):
                wifi_device(bad)

    @unittest.skipUnless(sys.platform == "darwin", "Requires Darwin IP_BOUND_IF")
    def test_accepted_socket_inherits_scope_without_affecting_other_sockets(self):
        with socket.socket() as listener, socket.socket() as unrelated:
            listener.settimeout(2)
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            bind_interface(listener, "lo0")
            index = socket.if_nametoindex("lo0")
            self.assertEqual(listener.getsockopt(socket.IPPROTO_IP, IP_BOUND_IF), index)
            with socket.create_connection(listener.getsockname(), 2) as client:
                conn, _ = listener.accept()
                with conn:
                    self.assertEqual(conn.getsockopt(socket.IPPROTO_IP, IP_BOUND_IF), index)
                    conn.sendall(b"ok")
                    self.assertEqual(client.recv(2), b"ok")
            self.assertEqual(unrelated.getsockopt(socket.IPPROTO_IP, IP_BOUND_IF), 0)
