# SDN Controller with Dynamic Firewall, Dijkstra Routing and Link-Failure Recovery

**EE-347 Computer Networks, NUST Balochistan Campus. Group 5.**

| Member | CMS ID |
|---|---|
| Muhammad Basim Kashif | 576158 |
| Dawood Ahmed Khan | 560402 |
| Abu Bakar | 573535 |

## Overview

This project builds a complete Software-Defined Network (SDN) in software. One **Ryu** controller
(Python, OpenFlow 1.3) controls **4 Open vSwitch switches** and **16 hosts** emulated in **Mininet**.
The switches are connected with redundant links (s1-s2, s2-s3, s3-s4, s4-s1, s1-s3), so there is more
than one path between most hosts. All forwarding decisions are made centrally by the controller; no flow
rules are added by hand. A web dashboard draws the network and lets you control it from the browser.

## Features

- **MAC learning and proxy ARP**: the controller learns which switch and port each host is on, and answers ARP itself, so the looped topology causes no broadcast storm.
- **Topology discovery**: switches and links are found automatically with LLDP (`--observe-links`).
- **Dijkstra shortest path**: routes are computed with networkx and installed as flow rules on every switch along the path.
- **Dynamic firewall**: block a whole host or a host pair at run time, and unblock it again (drop rules, priority 100).
- **Link-failure detection and automatic rerouting**: when a link goes down, old paths are deleted and traffic moves to the next shortest path. Paths return when the link comes back.
- **Monitoring and statistics**: switches, flows, packets forwarded and dropped, blocked hosts and an event log, refreshed every 3 seconds.
- **REST API** on port 8080 and a **web dashboard** with a Packet Tracer style topology view, path highlighting, firewall controls and a built-in Mininet console.
- **Wireshark analysis** of Packet-In, Flow-Mod, Packet-Out, Port-Status and flow-stats messages.

## Folder structure

```
sdn/
├── Architecture Diagram/   architecture.png / .svg: the SDN architecture diagram
├── controller/
│   ├── sdn_controller.py   Ryu app: MAC learning, Dijkstra, rerouting, stats, REST API, serves dashboard
│   └── firewall.py         firewall rule store: block a host or a host pair
├── dashboard/
│   ├── index.html          page layout of the web dashboard
│   ├── style.css           light, high-contrast theme (for the projector)
│   └── app.js              draws the topology, polls the REST API, sends commands
├── screenshots/            test results T1-T10
├── topology/
│   └── topo.py             Mininet network: 4 switches, 16 hosts, 5 links + console bridge
├── Wireshark Capture/      openflow.pcapng and Wireshark screenshots SS1-SS6
├── .gitignore              tells Git to skip __pycache__/ folders
└── README.md               this file
```

### How the parts connect

```
topology/topo.py  (Mininet: s1-s4 with failMode=secure, h1-h16, console bridge on 127.0.0.1:8081)
        │  OpenFlow 1.3 on 127.0.0.1:6653
        ▼
controller/sdn_controller.py + firewall.py  (Ryu: installs all flow rules, REST API + dashboard on :8080)
        │  HTTP
        ▼
dashboard/  (browser at http://localhost:8080/ : reads the API, sends firewall and Mininet commands)
```

## Requirements

- Ubuntu Linux (tested on Ubuntu with a dual boot, not a VM)
- Mininet, Open vSwitch and Wireshark: `sudo apt install mininet openvswitch-switch wireshark`
- Ryu 4.34 in a conda environment named `ryu` with Python 3.9 (Ryu does not install on newer Python):

```bash
conda create -n ryu python=3.9 -y
conda activate ryu
pip install setuptools==58.0.4 pbr eventlet==0.30.2 networkx
pip install --no-build-isolation ryu
```

## How to run

Open two terminals in the `sdn/` folder.

**Terminal 1: start the controller** (it must be started from inside `controller/`)

```bash
conda activate ryu
cd controller && ryu-manager --observe-links sdn_controller.py
```

**Terminal 2: start the Mininet network**

```bash
sudo python3 topology/topo.py
```

(`sudo python3 topology/topo.py --noloop` starts it without the two redundant links.)

**Open the dashboard** in a browser: <http://localhost:8080/>

### Things to try

| Goal | Mininet CLI or dashboard console | REST API |
|---|---|---|
| Test all hosts | `pingall` (expect 0% dropped) | |
| Shortest path | pick two hosts in the dashboard | `curl localhost:8080/path/h1/h16` |
| Block a host | dashboard firewall panel | `curl -X POST localhost:8080/firewall/block_host/h5` |
| Block a pair | dashboard firewall panel | `curl -X POST localhost:8080/firewall/block_pair/h2/h9` |
| Unblock | dashboard firewall panel | `.../firewall/unblock_host/h5`, `.../firewall/unblock_pair/h2/h9` |
| Link failure | `link s1 s3 down`, then `link s1 s3 up` | |
| Statistics | dashboard cards | `curl localhost:8080/stats`, `/topology`, `/events`, `/firewall/rules` |

### Stop and clean up

Type `exit` in Mininet, press Ctrl+C in the controller terminal, then run:

```bash
sudo mn -c
```

Note: `sudo mn -c` also stops `ryu-manager`, so start the controller again before the next run.
