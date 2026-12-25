"""Dynamic firewall: block hosts or host pairs at runtime."""

PRIORITY = 100


def hname(mac):
    return 'h%d' % int(mac.split(':')[-1], 16)


def mac_of(host):
    n = int(host.lower().lstrip('h'))
    if not 1 <= n <= 16:
        raise ValueError('host must be h1..h16')
    return '00:00:00:00:00:%02x' % n


class Firewall:
    def __init__(self, app):
        self.app = app
        self.blocked_hosts = set()
        self.blocked_pairs = set()
        self.dropped = 0

    def is_blocked(self, src_mac, dst_mac):
        s, d = hname(src_mac), None
        if not dst_mac.startswith('ff'):
            d = hname(dst_mac)
        if s in self.blocked_hosts or d in self.blocked_hosts:
            return True
        return d is not None and frozenset((s, d)) in self.blocked_pairs

    def _rule(self, add, **fields):
        for dp in self.app.datapaths.values():
            parser, ofp = dp.ofproto_parser, dp.ofproto
            match = parser.OFPMatch(**fields)
            if add:   # no actions = DROP
                mod = parser.OFPFlowMod(datapath=dp, priority=PRIORITY,
                                        match=match, instructions=[])
            else:
                mod = parser.OFPFlowMod(datapath=dp, command=ofp.OFPFC_DELETE_STRICT,
                                        priority=PRIORITY, match=match,
                                        out_port=ofp.OFPP_ANY, out_group=ofp.OFPG_ANY)
            dp.send_msg(mod)

    def block_host(self, h):
        m = mac_of(h)
        self.blocked_hosts.add(h)
        self._rule(True, eth_src=m)
        self._rule(True, eth_dst=m)

    def unblock_host(self, h):
        m = mac_of(h)
        self.blocked_hosts.discard(h)
        self._rule(False, eth_src=m)
        self._rule(False, eth_dst=m)

    def block_pair(self, a, b):
        ma, mb = mac_of(a), mac_of(b)
        self.blocked_pairs.add(frozenset((a, b)))
        self._rule(True, eth_src=ma, eth_dst=mb)
        self._rule(True, eth_src=mb, eth_dst=ma)

    def unblock_pair(self, a, b):
        ma, mb = mac_of(a), mac_of(b)
        self.blocked_pairs.discard(frozenset((a, b)))
        self._rule(False, eth_src=ma, eth_dst=mb)
        self._rule(False, eth_src=mb, eth_dst=ma)

    def to_dict(self):
        return {'blocked_hosts': sorted(self.blocked_hosts),
                'blocked_pairs': [sorted(p) for p in self.blocked_pairs],
                'dropped_at_controller': self.dropped}
