#!/usr/bin/env python3
"""4 switches, 16 hosts, redundant links between switches."""
import sys
import json
import logging
import re
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from mininet.net import Mininet
from mininet.node import RemoteController, OVSSwitch
from mininet.cli import CLI
from mininet.log import setLogLevel, lg
from mininet.util import dumpNodeConnections

# ---------- dashboard command bridge (localhost:8081) ----------
BRIDGE_ADDR = ('127.0.0.1', 8081)     # localhost only
ALLOWED_ORIGINS = {'http://localhost:8080', 'http://127.0.0.1:8080'}
ALLOWED_HOSTS = {'127.0.0.1:8081', 'localhost:8081'}    
CMD_TIMEOUT = 60                     
HOST_RE = r'h([1-9]|1[0-6])'          # h1 .. h16
SWITCH_RE = r's[1-4]'                 # s1 .. s4
HELP = """allowed commands:
  pingall                  ping between all hosts
  ping hX hY [N]           N pings from hX to hY (default 3, max 10)
  link sX sY up|down       bring a switch-to-switch link up or down
  nodes | net | links      show nodes / connections / link status
  dump-flows sX            show the OpenFlow table of switch sX
  help                     this list"""
cmd_lock = threading.Lock()           
abort = threading.Event()            


class _Capture(logging.Handler):
    """Collects Mininet's printed output (pingall, net, errors) as text."""
    def __init__(self):
        super().__init__(level=25)    
        self.parts = []

    def emit(self, record):
        self.parts.append(record.getMessage())


def bridge_pingall(net):
    lines, packets, lost = ['*** Ping: testing ping reachability'], 0, 0
    for src in net.hosts:
        row = []
        for dst in net.hosts:
            if src is dst:
                continue
            if abort.is_set():
                raise TimeoutError('pingall stopped')
            sent, received = Mininet._parsePing(src.cmd('ping -c1 -W 1 %s' % dst.IP()))
            packets += sent
            lost += sent - received
            row.append(dst.name if received else 'X')
        lines.append('%s -> %s' % (src.name, ' '.join(row)))
    if packets:
        lines.append('*** Results: %i%% dropped (%d/%d received)'
                     % (100.0 * lost / packets, packets - lost, packets))
    return '\n'.join(lines)


def parse_command(net, text):
    t = text.strip().lower().split()
    if not t:
        return None
    full = lambda pattern, word: re.fullmatch(pattern, word) is not None

    if t == ['help']:
        return lambda: HELP
    if t == ['pingall']:
        return lambda: bridge_pingall(net)
    if t == ['nodes']:
        return lambda: 'available nodes are:\n' + ' '.join(sorted(net.nameToNode))
    if t == ['net']:
        return lambda: dumpNodeConnections(net.values()) or ''
    if t == ['links']:
        return lambda: '\n'.join('%s %s' % (l, l.status()) for l in net.links)
    if len(t) in (3, 4) and t[0] == 'ping' and full(HOST_RE, t[1]) and full(HOST_RE, t[2]) and t[1] != t[2]:
        count = 3
        if len(t) == 4:
            if not t[3].isdigit() or not 1 <= int(t[3]) <= 10:
                return None
            count = int(t[3])
        src, dst = net[t[1]], net[t[2]]
        return lambda: src.cmd('ping -c %d -W 1 %s' % (count, dst.IP()))
    if len(t) == 4 and t[0] == 'link' and full(SWITCH_RE, t[1]) and full(SWITCH_RE, t[2]) \
            and t[1] != t[2] and t[3] in ('up', 'down'):
        return lambda: net.configLinkStatus(t[1], t[2], t[3]) or 'link %s-%s %s' % (t[1], t[2], t[3])
    if len(t) == 2 and t[0] == 'dump-flows' and full(SWITCH_RE, t[1]):
        return lambda: subprocess.run(['ovs-ofctl', '-O', 'OpenFlow13', 'dump-flows', t[1]],
                                      capture_output=True, text=True, timeout=15).stdout
    return None


def run_command(net, text):
    """Runs one whitelisted command with a lock and a timeout. Returns (ok, output)."""
    fn = parse_command(net, text)
    if fn is None:
        return False, 'command not allowed, type help'
    if not cmd_lock.acquire(blocking=False):
        return False, 'another command is still running, please wait'
    abort.clear()
    result = {}

    def work():
        cap = _Capture()
        lg.addHandler(cap)
        try:
            result['out'] = fn() or ''
        except Exception as e:            # show errors in the console
            result['err'] = str(e)
        finally:
            lg.removeHandler(cap)
            result['log'] = ''.join(cap.parts)
            cmd_lock.release()            # released only when the command really ended

    worker = threading.Thread(target=work, daemon=True)
    worker.start()
    worker.join(CMD_TIMEOUT)
    if worker.is_alive():
        abort.set()                      
        for node in net.values():         
            if getattr(node, 'waiting', False):
                node.sendInt()            
        worker.join(10)                   
        return False, 'timed out after %d s, command stopped' % CMD_TIMEOUT
    if 'err' in result:
        return False, result['log'] + 'error: ' + result['err']
    return True, (result['log'] + result['out']).rstrip() or '(no output)'


def start_bridge(net):
    """Small HTTP server so the web dashboard can send whitelisted commands."""
    class Handler(BaseHTTPRequestHandler):
        def _allowed(self):
            origin = self.headers.get('Origin')
            return self.headers.get('Host') in ALLOWED_HOSTS and (origin is None or origin in ALLOWED_ORIGINS)

        def _send(self, code, body=None):
            self.send_response(code)
            origin = self.headers.get('Origin')
            if origin in ALLOWED_ORIGINS:
                self.send_header('Access-Control-Allow-Origin', origin)
                self.send_header('Vary', 'Origin')
                self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
                self.send_header('Access-Control-Allow-Headers', 'Content-Type')
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            if body is not None:
                self.wfile.write(json.dumps(body).encode())

        def do_OPTIONS(self):             #
            self._send(204 if self._allowed() else 403)

        def do_GET(self):                 
            if not self._allowed():
                return self._send(403, {'ok': False, 'output': 'forbidden'})
            self._send(200, {'ok': True}) if self.path == '/status' else self._send(404, {'ok': False})

        def do_POST(self):
            if not self._allowed():
                return self._send(403, {'ok': False, 'output': 'forbidden'})
            if self.path != '/cmd':
                return self._send(404, {'ok': False, 'output': 'not found'})
            try:
                length = min(int(self.headers.get('Content-Length', 0)), 1000)
                text = str(json.loads(self.rfile.read(length) or b'{}').get('cmd', ''))[:200]
            except (ValueError, AttributeError):
                return self._send(400, {'ok': False, 'output': 'bad request'})
            ok, out = run_command(net, text)
            self._send(200, {'ok': ok, 'output': out})

        def log_message(self, *args):     
            pass

    server = ThreadingHTTPServer(BRIDGE_ADDR, Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    print('*** Dashboard command bridge on http://%s:%d' % BRIDGE_ADDR)
    return server, thread


def stop_bridge(server, thread):
    print('*** Stopping dashboard command bridge')
    abort.set()                           
    server.shutdown()                     
    server.server_close()
    thread.join(2)
    if not cmd_lock.acquire(timeout=15):  # wait for a running command; keep the lock
        print('*** Warning: a bridge command is still running')


def build():
    net = Mininet(controller=None, switch=OVSSwitch,
                  autoSetMacs=True)        # default Link
    net.addController('c0', controller=RemoteController,
                      ip='127.0.0.1', port=6653)

    switches = []
    for i in range(1, 5):
        switches.append(net.addSwitch(f's{i}', protocols='OpenFlow13', failMode='secure'))

    for i in range(1, 17):
        h = net.addHost(f'h{i}', ip=f'10.0.0.{i}/24')
        net.addLink(h, switches[(i - 1) // 4])

    s1, s2, s3, s4 = switches
    net.addLink(s1, s2)
    net.addLink(s2, s3)
    net.addLink(s3, s4)
    if '--noloop' not in sys.argv:
        net.addLink(s4, s1)   # redundant
        net.addLink(s1, s3)   # redundant
        print('*** Redundant links ADDED (loops present)')
    else:
        print('*** No-loop mode: redundant links skipped')

    net.start()
    bridge = start_bridge(net)   
    try:
        CLI(net)
    finally:                     
        stop_bridge(*bridge)
        net.stop()


if __name__ == '__main__':
    setLogLevel('info')
    build()
