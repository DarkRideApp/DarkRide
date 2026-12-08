"""
mitmproxy addon for DarkRide's server-side TLS-profile proxies (the ones an
automation's `http.setTlsProfile('chrome' | 'okhttp')` routes through, see
backend/services/server-mitmproxy-pool.ts). Not loaded for device capture.

The Node side checks a script's target before it hands the request to this
proxy, but the proxy resolves the name again when it connects. A name that
answers a public address to the first lookup and a private one to the second
(DNS rebinding) would reach loopback or the local network from here.

This addon closes that gap. Before mitmproxy opens an upstream connection it
resolves the name once, refuses the connection when any answer is a private or
internal address, and otherwise points the connection at the address it
checked, so mitmproxy connects there without resolving again. Once the TCP
connection is up it puts the name back, so TLS (SNI, certificate checks),
client-certificate matching and the request's host all still see the name.

Load it before mitmproxy_bridge.py so its hooks run first.
"""
import asyncio
import ipaddress
import socket

from mitmproxy import ctx

PRIVATE_ADDRESS_ERROR = "Requests to private/internal network addresses are not allowed"

# Mirrors NOT_PUBLIC in backend/utils/validators.ts.
_NOT_PUBLIC = [ipaddress.ip_network(n) for n in (
    "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
    "172.16.0.0/12", "192.0.0.0/24", "192.168.0.0/16", "198.18.0.0/15", "224.0.0.0/4", "240.0.0.0/4",
    "::/128", "::1/128", "fc00::/7", "fe80::/10", "fec0::/10", "ff00::/8",
    "64:ff9b:1::/48", "2001:db8::/32",
)]
_NAT64 = ipaddress.ip_network("64:ff9b::/96")
_TRANSLATED = ipaddress.ip_network("::ffff:0:0:0/96")


def _embedded_ipv4(ip: ipaddress.IPv6Address):
    """The IPv4 address an IPv6 form carries, as backend/utils/validators.ts normaliseIp reads it."""
    if ip.ipv4_mapped:
        return ip.ipv4_mapped
    n = int(ip)
    ipv4_compatible = n >> 32 == 0 and (n & 0xFFFFFFFF) >> 8 != 0  # ::a.b.c.d, but not :: or ::1
    if ip in _TRANSLATED or ip in _NAT64 or ipv4_compatible:
        return ipaddress.IPv4Address(n & 0xFFFFFFFF)
    return None


def is_private_ip(address: str) -> bool:
    """True for loopback, private LAN, link-local, CGNAT, multicast, reserved and the IPv6 forms of those."""
    try:
        ip = ipaddress.ip_address(address.split("%", 1)[0])
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address):
        v4 = _embedded_ipv4(ip)
        if v4 is not None:
            ip = v4
        elif ip.sixtofour is not None and is_private_ip(str(ip.sixtofour)):
            return True
    return any(ip in net for net in _NOT_PUBLIC if net.version == ip.version)


class PrivateAddressGuard:
    def __init__(self):
        # Upstream connection -> the name it was opened for, while it points at the checked address.
        self._names = {}

    async def server_connect(self, data):
        server = data.server
        if not server.address or server.via:
            return
        host, port = server.address[0], server.address[1]
        try:
            ipaddress.ip_address(host.split("%", 1)[0])
            literal = True
        except ValueError:
            literal = False
        if literal:
            if is_private_ip(host):
                server.error = PRIVATE_ADDRESS_ERROR
            return
        try:
            infos = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
        except OSError as e:
            # Do not let mitmproxy try the name again on its own: a second lookup is what rebinding needs.
            server.error = f"cannot resolve {host}: {e}"
            return
        addresses = [info[4][0] for info in infos]
        if not addresses or any(is_private_ip(a) for a in addresses):
            ctx.log.info(f"[DarkRide] refused upstream {host}:{port}: private or internal address")
            server.error = PRIVATE_ADDRESS_ERROR
            return
        self._names[id(server)] = host
        server.address = (addresses[0], port)

    def server_connected(self, data):
        self._restore(data.server)

    def server_connect_error(self, data):
        self._restore(data.server)

    def _restore(self, server):
        host = self._names.pop(id(server), None)
        if host is not None and server.address:
            # Server refuses an address change once the connection is open, to stop an addon from
            # believing it can move a live connection. This one does not move: the socket stays on the
            # checked address, only the name the rest of mitmproxy sees is put back.
            object.__setattr__(server, "address", (host, server.address[1]))


addons = [PrivateAddressGuard()]
