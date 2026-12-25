"""SDN controller: topology discovery, proxy ARP, Dijkstra, firewall + REST API."""
import json
import networkx as nx
from webob import Response
from ryu.base import app_manager
from ryu.app.wsgi import ControllerBase, WSGIApplication, route
from ryu.controller import ofp_event
from ryu.controller.handler import CONFIG_DISPATCHER, MAIN_DISPATCHER, set_ev_cls
from ryu.ofproto import ofproto_v1_3
from ryu.lib.packet import packet, ethernet, ether_types, arp
from ryu.topology import event
from ryu.topology.api import get_switch, get_link
import os
import time
from ryu.lib import hub 
from firewall import Firewall, hname, mac_of

APP = 'sdn_app'
DASHBOARD_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'dashboard')
DASHBOARD_FILES = {'index.html': 'text/html', 'style.css': 'text/css',
                   'app.js': 'application/javascript'}
PATH_COOKIE = 0x10


class SDNController(app_manager.RyuApp):
    OFP_VERSIONS = [ofproto_v1_3.OFP_VERSION]
    _CONTEXTS = {'wsgi': WSGIApplication}

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.net = nx.DiGraph()
        self.datapaths = {}
        self.switch_ports = {}
        self.hosts = {}          # mac -> (dpid, port)
        self.arp_table = {}      # ip -> mac
        self.fw = Firewall(self)
        self.stats = {}
        self.event_log = []
        self.known_links = set()
        hub.spawn(self._monitor)
        kwargs['wsgi'].register(RestAPI, {APP: self})

    # ---------- switch setup ----------
    @set_ev_cls(ofp_event.EventOFPSwitchFeatures, CONFIG_DISPATCHER)
    def switch_features_handler(self, ev):
        dp = ev.msg.datapath
        parser, ofp = dp.ofproto_parser, dp.ofproto
        self.datapaths[dp.id] = dp
        actions = [parser.OFPActionOutput(ofp.OFPP_CONTROLLER, ofp.OFPCML_NO_BUFFER)]
        self.add_flow(dp, 0, parser.OFPMatch(), actions)
        self.logger.info("Switch s%s connected", dp.id)

    def add_flow(self, dp, priority, match, actions, idle_timeout=0, cookie=0):
        parser, ofp = dp.ofproto_parser, dp.ofproto
        inst = [parser.OFPInstructionActions(ofp.OFPIT_APPLY_ACTIONS, actions)]
        dp.send_msg(parser.OFPFlowMod(datapath=dp, priority=priority, match=match,
                                      instructions=inst, idle_timeout=idle_timeout,
                                      cookie=cookie))

    def send_packet(self, dp, port, data):
        parser, ofp = dp.ofproto_parser, dp.ofproto
        dp.send_msg(parser.OFPPacketOut(datapath=dp, buffer_id=ofp.OFP_NO_BUFFER,
                                        in_port=ofp.OFPP_CONTROLLER,
                                        actions=[parser.OFPActionOutput(port)], data=data))

    # ---------- topology discovery ----------
    @set_ev_cls([event.EventSwitchEnter, event.EventSwitchLeave,
                 event.EventLinkAdd, event.EventLinkDelete])
    def topology_changed(self, ev):
        self.net.clear()
        for sw in get_switch(self, None):
            self.net.add_node(sw.dp.id)
            self.switch_ports[sw.dp.id] = {p.port_no for p in sw.ports}
        for link in get_link(self, None):
            self.net.add_edge(link.src.dpid, link.dst.dpid,
                              port=link.src.port_no, weight=1)
            self.known_links.add(tuple(sorted((link.src.dpid, link.dst.dpid))))
        self.logger.info("Topology: %d switches, %d links",
                         self.net.number_of_nodes(), self.net.number_of_edges() // 2)
        if isinstance(ev, (event.EventLinkDelete, event.EventLinkAdd)):
            self.clear_paths(ev)

    def clear_paths(self, ev):
        l = ev.link
        kind = 'DOWN' if isinstance(ev, event.EventLinkDelete) else 'UP'
        self.logger.info('*** Link s%s <-> s%s %s: rerouting', l.src.dpid, l.dst.dpid, kind)
        if l.src.dpid < l.dst.dpid:
            self.log_event('Link s%s-s%s %s, traffic rerouted' % (l.src.dpid, l.dst.dpid, kind))
        for dp in self.datapaths.values():
            parser, ofp = dp.ofproto_parser, dp.ofproto
            dp.send_msg(parser.OFPFlowMod(
                datapath=dp, command=ofp.OFPFC_DELETE, table_id=ofp.OFPTT_ALL,
                cookie=PATH_COOKIE, cookie_mask=0xffffffffffffffff,
                out_port=ofp.OFPP_ANY, out_group=ofp.OFPG_ANY,
                match=parser.OFPMatch()))

    def link_ports(self, dpid):
        return {d['port'] for _, _, d in self.net.out_edges(dpid, data=True)}

    def edge_ports(self, dpid):
        return self.switch_ports.get(dpid, set()) - self.link_ports(dpid)

    def flood_to_hosts(self, data, origin, src):
        # skip ports of hosts the firewall isolates from src (blocked host or pair)
        skip = {loc for mac, loc in self.hosts.items() if self.fw.is_blocked(src, mac)}
        for dpid, dp in self.datapaths.items():
            for port in self.edge_ports(dpid):
                if (dpid, port) != origin and (dpid, port) not in skip:
                    self.send_packet(dp, port, data)

    # ---------- routing ----------
    def install_path(self, src, dst, start_dpid):
        dst_dpid, dst_port = self.hosts[dst]
        try:
            path = nx.shortest_path(self.net, start_dpid, dst_dpid, weight='weight')
        except nx.NetworkXNoPath:
            self.logger.info("No path %s -> %s", hname(src), hname(dst))
            return None
        first_out = None
        for i, sw in enumerate(path):
            out = self.net[sw][path[i + 1]]['port'] if i < len(path) - 1 else dst_port
            dp = self.datapaths[sw]
            match = dp.ofproto_parser.OFPMatch(eth_src=src, eth_dst=dst)
            self.add_flow(dp, 10, match, [dp.ofproto_parser.OFPActionOutput(out)],
                          idle_timeout=30, cookie=PATH_COOKIE)
            if i == 0:
                first_out = out
        self.logger.info("Path %s -> %s: %s", hname(src), hname(dst),
                         ' -> '.join('s%d' % s for s in path))
        return first_out

    # ---------- monitoring ----------
    def log_event(self, text):
        self.event_log.append({'time': time.strftime('%H:%M:%S'), 'text': text})
        self.event_log = self.event_log[-50:]

    def _monitor(self):
        while True:
            for dp in list(self.datapaths.values()):
                parser, ofp = dp.ofproto_parser, dp.ofproto
                dp.send_msg(parser.OFPFlowStatsRequest(dp))
                dp.send_msg(parser.OFPPortStatsRequest(dp, 0, ofp.OFPP_ANY))
            hub.sleep(3)

    @set_ev_cls(ofp_event.EventOFPFlowStatsReply, MAIN_DISPATCHER)
    def flow_stats_reply(self, ev):
        body = ev.msg.body
        st = self.stats.setdefault(ev.msg.datapath.id, {})
        st['flows'] = len(body)
        st['path_flows'] = sum(1 for f in body if f.priority == 10)
        st['fw_rules'] = sum(1 for f in body if f.priority == 100)
        st['pkts_forwarded'] = sum(f.packet_count for f in body if f.priority == 10)
        st['pkts_dropped'] = sum(f.packet_count for f in body if f.priority == 100)

    @set_ev_cls(ofp_event.EventOFPPortStatsReply, MAIN_DISPATCHER)
    def port_stats_reply(self, ev):
        st = self.stats.setdefault(ev.msg.datapath.id, {})
        ports = [p for p in ev.msg.body if p.port_no < 0xff00]
        st['rx_packets'] = sum(p.rx_packets for p in ports)
        st['tx_packets'] = sum(p.tx_packets for p in ports)
        st['rx_bytes'] = sum(p.rx_bytes for p in ports)
        st['tx_bytes'] = sum(p.tx_bytes for p in ports)

    def topology_json(self):
        up = {tuple(sorted((a, b))) for a, b in self.net.edges()}
        ip_of = {mac: ip for ip, mac in self.arp_table.items()}
        return {
            'switches': ['s%d' % d for d in sorted(self.datapaths)],
            'links': [{'a': 's%d' % a, 'b': 's%d' % b, 'up': (a, b) in up}
                      for a, b in sorted(self.known_links)],
            'hosts': [{'name': hname(m), 'mac': m, 'ip': ip_of.get(m, ''),
                       'switch': 's%d' % d, 'port': p,
                       'blocked': hname(m) in self.fw.blocked_hosts}
                      for m, (d, p) in sorted(self.hosts.items())],
        }

    def stats_json(self):
        sw = {'s%d' % d: v for d, v in sorted(self.stats.items())}
        keys = ['flows', 'pkts_forwarded', 'pkts_dropped', 'rx_packets', 'tx_packets']
        totals = {k: sum(v.get(k, 0) for v in sw.values()) for k in keys}
        totals['pkts_dropped'] += self.fw.dropped
        totals.update(switches=len(self.datapaths), hosts=len(self.hosts),
                      links_up=self.net.number_of_edges() // 2)
        return {'totals': totals, 'switches': sw, 'firewall': self.fw.to_dict()}

    # ---------- packet-in ----------
    @set_ev_cls(ofp_event.EventOFPPacketIn, MAIN_DISPATCHER)
    def packet_in_handler(self, ev):
        msg = ev.msg
        dp = msg.datapath
        in_port = msg.match['in_port']
        pkt = packet.Packet(msg.data)
        eth = pkt.get_protocols(ethernet.ethernet)[0]

        if eth.ethertype in (ether_types.ETH_TYPE_LLDP, ether_types.ETH_TYPE_IPV6):
            return
        if self.net.number_of_edges() == 0:
            return
        src, dst = eth.src, eth.dst
        from_host = in_port in self.edge_ports(dp.id)

        if from_host and src not in self.hosts:
            self.hosts[src] = (dp.id, in_port)
            self.logger.info("Learned %s at s%s port %s", hname(src), dp.id, in_port)
            self.log_event('Host %s discovered on s%s' % (hname(src), dp.id))

        # Firewall check
        if self.fw.is_blocked(src, dst):
            self.fw.dropped += 1
            return

        a = pkt.get_protocol(arp.arp)
        if a:
            if from_host:
                self.arp_table[a.src_ip] = src
            if a.opcode == arp.ARP_REQUEST and a.dst_ip in self.arp_table:
                tmac = self.arp_table[a.dst_ip]
                reply = packet.Packet()
                reply.add_protocol(ethernet.ethernet(ethertype=ether_types.ETH_TYPE_ARP,
                                                     dst=src, src=tmac))
                reply.add_protocol(arp.arp(opcode=arp.ARP_REPLY, src_mac=tmac,
                                           src_ip=a.dst_ip, dst_mac=src, dst_ip=a.src_ip))
                reply.serialize()
                self.send_packet(dp, in_port, reply.data)
            elif a.opcode == arp.ARP_REQUEST:
                self.flood_to_hosts(msg.data, (dp.id, in_port), src)
            elif dst in self.hosts:
                h_dpid, h_port = self.hosts[dst]
                self.send_packet(self.datapaths[h_dpid], h_port, msg.data)
            return

        if dst in self.hosts:
            out = self.install_path(src, dst, dp.id)
            if out is not None:
                self.send_packet(dp, out, msg.data)
        elif from_host:
            # unknown destination: deliver to host ports only (loop-safe)
            self.flood_to_hosts(msg.data, (dp.id, in_port), src)


class RestAPI(ControllerBase):
    def __init__(self, req, link, data, **config):
        super().__init__(req, link, data, **config)
        self.app = data[APP]

    def _ok(self, body, status=200):
        r = Response(content_type='application/json', charset='utf-8',
                     text=json.dumps(body), status=status)
        r.headers['Access-Control-Allow-Origin'] = '*'
        return r

    def _do(self, fn, *args):
        try:
            fn(*args)
        except ValueError as e:
            return self._ok({'error': str(e)}, 400)
        self.app.logger.info("Firewall updated: %s", self.app.fw.to_dict())
        self.app.log_event('Firewall: %s %s' % (fn.__name__, ' '.join(args)))
        return self._ok(self.app.fw.to_dict())

    @route('fw', '/firewall/rules', methods=['GET'])
    def rules(self, req, **kw):
        return self._ok(self.app.fw.to_dict())

    @route('fw', '/firewall/block_host/{h}', methods=['POST'])
    def block_host(self, req, h, **kw):
        return self._do(self.app.fw.block_host, h)

    @route('fw', '/firewall/unblock_host/{h}', methods=['POST'])
    def unblock_host(self, req, h, **kw):
        return self._do(self.app.fw.unblock_host, h)

    @route('fw', '/firewall/block_pair/{a}/{b}', methods=['POST'])
    def block_pair(self, req, a, b, **kw):
        return self._do(self.app.fw.block_pair, a, b)

    @route('fw', '/firewall/unblock_pair/{a}/{b}', methods=['POST'])
    def unblock_pair(self, req, a, b, **kw):
        return self._do(self.app.fw.unblock_pair, a, b)

    @route('mon', '/stats', methods=['GET'])
    def stats(self, req, **kw):
        return self._ok(self.app.stats_json())

    @route('mon', '/topology', methods=['GET'])
    def topology(self, req, **kw):
        return self._ok(self.app.topology_json())

    @route('mon', '/events', methods=['GET'])
    def events(self, req, **kw):
        return self._ok(self.app.event_log[::-1])

    # ---------- dashboard support (added for the web UI) ----------
    @route('mon', '/path/{a}/{b}', methods=['GET'])
    def path(self, req, a, b, **kw):
        """Shortest (Dijkstra) path between two hosts, e.g. h1 -> s1 -> s3 -> h9."""
        try:
            ma, mb = mac_of(a), mac_of(b)
        except ValueError as e:
            return self._ok({'error': str(e)}, 400)
        for h, m in ((a, ma), (b, mb)):
            if m not in self.app.hosts:
                return self._ok({'error': '%s not discovered yet' % h})
        src_dpid, dst_dpid = self.app.hosts[ma][0], self.app.hosts[mb][0]
        try:
            sw = nx.shortest_path(self.app.net, src_dpid, dst_dpid, weight='weight')
        except (nx.NetworkXNoPath, nx.NodeNotFound):
            return self._ok({'error': 'no path between %s and %s' % (a, b)})
        return self._ok({'path': [a] + ['s%d' % d for d in sw] + [b]})

    @route('web', '/', methods=['GET'])
    def dashboard(self, req, **kw):
        return self._file('index.html')

    @route('web', '/dashboard/{name}', methods=['GET'])
    def dashboard_asset(self, req, name, **kw):
        return self._file(name)

    def _file(self, name):
        if name not in DASHBOARD_FILES:      # only serve our own 3 files
            return Response(status=404)
        with open(os.path.join(DASHBOARD_DIR, name), 'rb') as f:
            return Response(body=f.read(), content_type=DASHBOARD_FILES[name],
                            charset='utf-8')
