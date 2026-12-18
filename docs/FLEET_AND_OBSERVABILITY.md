# Fleet computer use

The Agent Harness is the hub: it owns the node list, asks which computer a run
should use, routes MCP calls to that node, and records the node ID in the run.
The Trussium runtime continues to handle model routing. **This computer** remains
the default. An offline node is rejected; a run is never silently moved.

## Connect a sandbox node

Use a private network or an authenticated overlay such as a VPN/tailnet. Do not
expose the sandbox port to the public internet. Create a different long random
token for each node and configure it on that node:

```bash
export NODE_TOKEN="$(python -c 'import secrets; print(secrets.token_urlsafe(32))')"
export SANDBOX_NODE_ID="gpu-worker-1"
export MCP_SANDBOX_TOKEN="$NODE_TOKEN"
export SANDBOX_NODE_TOKEN="$NODE_TOKEN"
export SANDBOX_NODE_TAGS="gpu,linux"
export SANDBOX_NODE_POLICY="ask-first"
export WORKSPACE_ROOT="/path/to/approved/workspace"
# Optional: advertise this node using mDNS/DNS-SD on the local network.
export SANDBOX_MDNS_ENABLED=true
export SANDBOX_MDNS_HOSTNAME="gpu-worker-1" # defaults to the system hostname
# Optional: limit advertisement to one private LAN interface.
# export SANDBOX_DISCOVERY_INTERFACE="192.168.1.42"
# Generate a unique approval secret per node and enter the same value in Harness.
export SANDBOX_FLEET_APPROVAL_SECRET="$(python -c 'import secrets; print(secrets.token_urlsafe(48))')"
# Optional: this explicit list replaces the restricted fleet default.
export SANDBOX_ALLOWED_TOOLS="read_file,search_files,browser_navigate,browser_click,browser_click_at,browser_type_text,browser_scroll,browser_back,browser_forward,browser_screenshot"
trussium-mcp-sandbox
```

For code editing or shell execution, add `write_file`, `edit_file`, or
`run_command` to `SANDBOX_ALLOWED_TOOLS` only when that node is intended to
provide those capabilities. Fleet nodes default to a restricted set; desktop
tools require explicit configuration and `SANDBOX_DESKTOP_ENABLED=true` before
the UI reports Desktop as available.

Fleet Settings shows the Sandbox-reported **Allowed tools** for each connected
node. The list comes from that node's authenticated health response and reflects
its `SANDBOX_ALLOWED_TOOLS` configuration; `all` is shown explicitly as broad
access. If an older Sandbox does not report the field, the UI says so. The live
permission list is unavailable while the node is offline, and offline nodes
cannot be selected for runs.

For automatic local discovery, enable **LAN discovery** in **Settings → Fleet**.
The Harness starts scanning while the Fleet section is open; use **Scan local
network** to refresh immediately after a network change. It listens briefly for
the Trussium Sandbox mDNS/DNS-SD service on the local link; it does not scan IP
ranges or require internet access. The displayed hostname is the configured node
hostname; the DNS-SD endpoint hostname may include a stable node-ID suffix so
duplicate friendly names can resolve without changing node identity. After
the initial scan, results refresh every 30 seconds while Fleet Settings remains
open and discovery stays enabled. Optionally enter
the Harness computer's private interface IP to scope discovery when it has
multiple network interfaces. Select a discovered computer, then enter its bearer
token and matching `SANDBOX_FLEET_APPROVAL_SECRET`. The Harness authenticates
`/node/info` and checks the returned node ID and hostname against the discovered
record before it saves credentials. Discovery records are untrusted hints, not
authorization. The node is not selected for a run automatically. Duplicate
friendly hostnames are distinguished by stable node ID; the UI also shows the
unique mDNS endpoint hostname used to reach the device. See [ADR 0001](https://github.com/trussiumhq/trussium-agent-harness/blob/main/docs/adr/0001-lan-mdns-node-discovery.md)
for this discovery and trust decision.

Within the broader Trussium platform, mDNS is the local-link discovery adapter
for candidate fleet nodes. It is not a remote registry, relay, or cross-network
transport. Future remote fleet sources can enter the same explicit registration
and trust flow; local discovery continues to work without Trussium Cloud or an
internet gateway.

Manual setup remains available under **Add a computer**. Enter the exact
`SANDBOX_NODE_ID`, the node's MCP URL (for example
`http://gpu-worker-1-<node-id-suffix>.local:8080/v1/mcp` when using its DNS-SD
endpoint, or a trusted manually configured address), its bearer token, and the matching
`SANDBOX_FLEET_APPROVAL_SECRET`. Use a unique approval secret for each node.
The Harness authenticates `/node/info` and verifies the node ID before it saves
the credentials. Both credentials must be at least 32 bytes for remote
mutations. Click **Connect computer**; the UI only offers a verified node as a
run target. Use **Test connection** later to recheck reachability. A failed
later health check marks the registered node offline and blocks dispatch; it
does not remove the registration.
The legacy `/api/nodes` registration endpoint remains for compatibility and
stores a node as offline; it is not a runnable target until an authenticated
health check succeeds.
The credentials are saved on the hub in
`~/.trussium/fleet_nodes.json`; the directory is restricted to mode `0700`, the
file to `0600`, and the API never returns either credential. The local file is
not encrypted, so protect the hub's OS account and disk. Disconnect the node
in the Harness and rotate both node credentials to revoke/replace access.
Sandbox bearer tokens do not expire automatically. Disconnecting only removes
the Hub's saved registration; it does not invalidate a token copied from the
Sandbox host. To revoke a copied token, rotate `MCP_SANDBOX_TOKEN` /
`SANDBOX_NODE_TOKEN` on that Sandbox and update the Hub registration. This is
separate from the signed approval permits: each permit is single-use and
short-lived (30 seconds by default, capped at 60 seconds). The
[two-node integration test](https://github.com/trussiumhq/trussium-agent-harness/blob/main/tests/integration/test_two_node_fleet.py#L537-L562)
checks that rotation rejects the old token and disconnect removes the Hub
registration.

Select a verified node in the composer’s **Run on** control. Remote side effects
always ask for approval, even when local runs use automatic approval; a
deny-side-effects setting still denies them. Approval cards name the node and
tool. The right **Computer tools** panel discovers capabilities from the
selected Sandbox and keeps each view bound to that node. Browser displays the
selected browser session. Desktop is available only when the node advertises
`desktop`; screenshot, click, scroll, and type controls are disabled otherwise.
Files offers read-only search and file reads, and the Sandbox confines both to
that node's configured `WORKSPACE_ROOT`. The panel does not expose write or
shell controls. For **This computer**, the same capabilities are discovered
from the locally configured Sandbox.

Run history includes the selected `node_id` on emitted action events and records
an `approval_decision` event with the run ID, node, tool, and approved/denied
result. Direct Desktop and Files panel actions performed during an active run
are recorded as `computer_use` events with the run, node, tool, outcome, and
failure detail where applicable. The dedicated Fleet integration workflow starts two separately
authenticated Sandbox processes, verifies an approved browser navigation and a
denied action, and checks Files isolation across workspaces, unavailable Desktop
capabilities, offline-node rejection, credential rotation, and workspace/tool
policy boundaries. This is a deterministic CI integration test;
it does not replace validation on a real private network with independently
managed computers. Each approved remote mutation receives a short-lived,
single-use signed permit bound to the node, run ID, tool, and exact arguments.
The Sandbox checks `X-Trussium-Run-ID` against the signed claim and consumes
each permit once.

The harness listens on loopback by default. If you intentionally expose the UI
on a network, put it behind authenticated HTTPS access control and set
`TRUSSIUM_HARNESS_UI_ORIGINS` to the exact trusted UI origins. Browser-origin
checks apply to both fleet management requests and the browser WebSocket. The
stream accepts same-origin clients and explicitly trusted UI origins only. If a
remote node cannot provide live frames, screenshot polling continues on that
same selected node; a failed or offline target is not redirected to the hub's
local sandbox. These checks mitigate cross-site requests; they are not a
substitute for network-level authentication.

LAN discovery is optional. When discovery is enabled, the Fleet settings panel
refreshes mDNS/DNS-SD records immediately on entry and every 30 seconds while
the panel remains open; the user can also request a scan manually. Background
refresh stops when the panel is closed or discovery is disabled. Discovery uses
the local link, not subnet scans. Records are untrusted hints: a discovered
node is never connected or selected automatically, and the Harness verifies its
node ID and hostname with the node credentials before saving the connection.
Pairing codes, NAT traversal, and cloud relay are not supported.

An internet gateway is not needed when both computers share a Wi-Fi access point
that passes local traffic. For an offline test, keep the Wi-Fi access point or
router powered on and disconnect only its WAN/upstream internet link; turning
off the access point itself removes the LAN the devices need to share. Allow UDP
5353 for mDNS and the configured Sandbox TCP port between nodes. Client
isolation or multicast filtering can prevent discovery, and mDNS normally does
not cross routers or VLANs. If discovery fails, check network settings or use
manual endpoint entry.

On macOS 15 and later, Bonjour access is subject to Local Network privacy.
Apple automatically allows command-line tools launched from Terminal.app or
SSH, so the Harness Python server may not appear in **System Settings → Privacy
& Security → Local Network** when started that way. Apple does not list every
third-party terminal as exempt; when launched from iTerm2 or another launcher,
macOS may attribute the request to the terminal, interpreter, or packaged app
it identifies as responsible. Check the matching entry if one appears. A
missing entry does not prove that LAN access is allowed, and an error such as
`Operation not permitted` or `No route to host` can also come from a denied
local-network request, the selected interface, firewall rules, or blocked
multicast. The Tauri desktop package is only a UI wrapper and does not bundle
or run the Harness server. Apple documents these rules in [TN3179: Understanding
local network privacy](https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy).

### Test with a second computer on the same Wi-Fi

Use the Harness computer as the hub and run the Sandbox on the second computer.
Keep the Harness UI on its default loopback address (`127.0.0.1:8787`); the
browser can stay on the hub, so the Harness UI does not need to be exposed to the
LAN. The Sandbox listener must accept LAN connections. Configure a unique
`SANDBOX_NODE_ID`, `MCP_SANDBOX_TOKEN` (or `SANDBOX_NODE_TOKEN`),
`SANDBOX_FLEET_APPROVAL_SECRET`, and `WORKSPACE_ROOT` on the second computer,
then start it with `HOST=0.0.0.0`, its chosen `PORT` (default `8080`), and
`SANDBOX_MDNS_ENABLED=true`. Use a workspace containing only disposable test
files. Keep credentials unique per Sandbox node and enter that node's own values
when connecting it in Fleet.

The supported implementation for this test is the Sandbox Python service. It
requires Python 3.12 or newer; Python 3.10 is not supported. On the second
computer, install a supported Python and Git, clone the Sandbox repository,
create and activate a virtual environment, upgrade pip, then install the
checkout normally with `python -m pip install .` (an editable install is not
needed to run a node). For macOS, use the `python3.13` interpreter installed
from python.org; on Linux, use the supported interpreter command for that host:

```bash
git clone https://github.com/trussiumhq/trussium-mcp-sandbox.git
cd trussium-mcp-sandbox
python3.13 -m venv .venv
source .venv/bin/activate
python -m pip install --upgrade pip
python -m pip install .
```

On Linux, replace `python3.13` with the installed Python 3.12+ command if it has
a different name.

On Windows PowerShell, use `py -3.12 -m venv .venv`, activate with
`.venv\Scripts\Activate.ps1`, upgrade pip, and run `python -m pip install .`.
Then set the Sandbox environment variables described in the [Sandbox Fleet
setup guide](https://github.com/trussiumhq/trussium-mcp-sandbox/blob/main/docs/FLEET_SETUP.md#configure-a-node)
and start it with `trussium-mcp-sandbox`. The optional Rust implementation is
not required for this acceptance test; it remains a preview until its behavior
and network interoperability are validated.

Run the install command from the cloned `trussium-mcp-sandbox` repository root,
where `pyproject.toml` is present. If pip says that `setup.py` or `setup.cfg`
is missing, verify the current directory and that pip was upgraded; this project
uses `pyproject.toml` and does not need either legacy setup file. Official
Python 3.13 macOS installers support macOS 10.13 and later, so they can be used
on macOS 11; see [Python's macOS installation guide](https://docs.python.org/3.13/using/mac.html).

Allow inbound UDP 5353 (mDNS) and the configured Sandbox TCP port only on the
trusted/private Wi-Fi interface in both computers' firewalls. On macOS, allow
the Python/Sandbox listener when the system firewall prompts; on Windows, create
private-network inbound rules for UDP 5353 and the Sandbox TCP port; on Linux,
allow those ports in the host firewall. The Sandbox uses an embedded Zeroconf
advertiser, so a separate system mDNS daemon is not required for advertising.
Firewall interfaces differ by OS and distribution, so verify the rule is
scoped to the private LAN rather than a public network.

Discovery and hostname resolution are separate steps. The Harness gets the
endpoint hostname from DNS-SD, then its HTTP client uses the host operating
system's resolver for that `.local` name. The embedded Sandbox advertiser does
not install or configure a resolver on the Harness computer. Check that the
Harness host can resolve the discovered endpoint hostname before connecting. On
Linux, enable an mDNS-capable resolver such as systemd-resolved or Avahi/NSS;
some minimal distributions do not resolve `.local` names by default. On macOS,
Bonjour name resolution is built in but local-network privacy permission still
applies. On Windows, check that local multicast and name resolution are allowed
by the active network profile and firewall. If the OS resolver cannot resolve
the name, use a reachable IP address as a manual endpoint or configure the OS
resolver; do not assume the discovery record itself makes `.local` resolution
available.

Both devices must be on the same link and the access point must permit
peer-to-peer multicast and client traffic. From the Harness computer, first
open
`http://<sandbox-hostname-or-ip>:8080/health/live` (replace `8080` if you chose
another port). If this health URL is unreachable, fix the listener address or
TCP firewall rule before debugging mDNS. If it is reachable but discovery finds
no node, check UDP 5353, multicast filtering, and Wi-Fi client isolation; manual
endpoint entry remains available.

In Harness **Settings → Fleet**, enable discovery, wait for the automatic scan
or use **Scan local network** for an immediate refresh, verify the friendly
hostname and stable node ID, then explicitly connect using that node's
credentials. For an HTTP advertisement, acknowledge the plaintext-transport
warning only on a trusted private network: the bearer token and tool traffic are
not encrypted. Prefer HTTPS with a trusted certificate whose SAN includes the
unique DNS-SD endpoint hostname. Select the verified node as the run target and
send a harmless approved test action; confirm the node ID in run history. Stop
the Sandbox and verify the target goes offline and dispatch fails closed rather
than switching nodes. When finished, disconnect it and rotate the Sandbox
credentials if they were used on a shared or untrusted network.

This checklist describes the expected manual LAN validation. The automated
two-process CI test does not prove discovery across physical devices, specific
Wi-Fi access points, or an internet-gateway-disconnected network. Record those
results separately for each tested OS/network combination.

The Sandbox must advertise the service with `SANDBOX_MDNS_ENABLED=true`; its
advertising is opt-in. The two-node CI test attempts real mDNS discovery first.
When the runner cannot receive multicast records, it uses service-record
fixtures to continue validating explicit authentication, approval, and
node-bound dispatch against two live Sandbox HTTP processes. This does not
verify multicast discovery itself. The workflow summary labels whether live
mDNS or fixture fallback was used. On a host where multicast and `.local`
resolution should work, run the same integration test with
`TRUSSIUM_REQUIRE_LIVE_MDNS=1` to fail instead of falling back and to skip the
loopback DNS shim; the `workflow_dispatch` workflow offers the same strict mode
for a self-hosted Linux runner registered with the `multicast` label. The
workflow routes strict runs to that runner; ordinary pull-request and manual
runs use GitHub-hosted Ubuntu. The GitHub-hosted Ubuntu runner used for this
work did not deliver the two advertisements in strict mode. Its normal
fixture-backed pass therefore proves authentication and dispatch, not mDNS over
Wi-Fi. A real second-device Wi-Fi test, including one with the internet gateway
disconnected, is still required before claiming those environments are validated.

When running the test from a multi-repository local checkout, set
`TRUSSIUM_SANDBOX_PYTHON` to the Python interpreter in the Sandbox checkout so
the test launches that source instead of an older Sandbox wheel installed in
the Harness environment. For example, from the Harness repository, replace the
interface address with the computer's active Wi-Fi IPv4 address:

```bash
TRUSSIUM_SANDBOX_PYTHON=../trussium-mcp-sandbox/.venv/bin/python \
TRUSSIUM_REQUIRE_LIVE_MDNS=1 \
TRUSSIUM_HARNESS_DISCOVERY_INTERFACE=192.168.1.42 \
SANDBOX_DISCOVERY_INTERFACE=192.168.1.42 \
.venv/bin/pytest -q tests/integration/test_two_node_fleet.py
```

This is still a same-host integration test; it does not replace testing with a
second physical device or with the internet gateway disconnected.
See the Sandbox
[fleet setup guide](https://docs.trussiumhq.com/task-guides/mcp-sandbox/fleet-setup/)
for host firewall and listening requirements.

Use HTTPS for node credentials and tool traffic where possible. The Sandbox
accepts TLS when configured with both `SANDBOX_TLS_CERTFILE` and
`SANDBOX_TLS_KEYFILE`; the certificate and its issuing CA must be trusted by the
Harness host and the certificate name must match the DNS-SD endpoint hostname
shown in the discovered endpoint. The Sandbox advertises HTTPS when TLS is
configured. Otherwise discovered endpoints use HTTP: the bearer token and tool
requests are plaintext and may be observed by devices on the Wi-Fi. A spoofed advertisement can capture the
bearer token before the Harness has verified the node identity. The UI requires
an explicit acknowledgement before it sends credentials to a discovered HTTP
endpoint. Prefer trusted HTTPS; use HTTP only on a trusted private LAN. mDNS
does not authenticate or encrypt service records.
Discovery requires no internet gateway, cloud account, or DNS server.
Container bridge networking and Kubernetes pod networks can also block mDNS;
automatic discovery in those environments is not verified. Manual endpoints
remain available in all cases.

## Fleet and observability status

The Harness exposes Prometheus text metrics at `/metrics`:

| Metric | Meaning |
| --- | --- |
| `trussium_harness_fleet_nodes_total` | Number of registered nodes. |
| `trussium_harness_fleet_node_online{node_id}` | `1` only after the latest authenticated `/node/info` probe succeeded; `0` otherwise. Persisted online state is not trusted after a Harness restart. |
| `trussium_harness_fleet_node_last_seen_timestamp_seconds{node_id}` | Unix timestamp of the most recent successful authenticated health probe. `0` means the node has never been seen. |
| `trussium_harness_fleet_node_probe_duration_seconds{node_id}` | Histogram of authenticated health-probe durations, including failed probes. |
| `trussium_harness_computer_tool_calls_total{node_id,tool,outcome}` | Count of direct Browser, Desktop, and Files panel tool actions. `node_id="local"` denotes This computer. `outcome` is `success` or `failure`. |
| `trussium_harness_computer_tool_duration_seconds{node_id,tool,outcome}` | Histogram of those direct panel tool action durations. |

Labels contain only the configured node ID, a fixed tool name, and a bounded
outcome. Metrics never include node credentials, MCP URLs, prompts, file paths,
browser URLs, or raw error messages. Histogram buckets are fixed in the
application. Probe observations and counters are process-local and reset when
the Harness restarts; `last_seen` reflects successful probes during the current
process. These metrics cover direct computer-panel actions, not every model
tool or provider request.

This release does not claim a connected fleet trace backend or centralized
dashboards. The optional compose stack below supplies local Prometheus, Tempo,
and Grafana services; its presence does not mean the Harness exports traces to
Tempo or ships preconfigured fleet dashboards.

## 2. Self-Hosted Observability (Prometheus + Tempo + Grafana)
Start the lightweight observability stack on your hub machine:

```bash
cp .env.example .env
# Edit .env and replace the placeholder with a unique long random password.
chmod 600 .env
docker compose -f docker-compose.observability.yml up -d
```

- Published ports bind to `127.0.0.1`; this compose file is for local use and is not a remotely exposed observability service.
- **Prometheus**: `http://localhost:9090`. Its scrape targets are configured in `observability/prometheus.yml`; verify they match services reachable from the Prometheus container before relying on collected metrics.
- **Tempo**: query endpoint `http://localhost:3200` with OTLP listeners on `:4317` and `:4318`. Harness traces are not currently exported to Tempo, so it remains empty unless another instrumented service sends traces.
- **Grafana**: `http://localhost:3000`, sign in as `admin` using the password set in `.env`.
- Do not commit `.env`. The checked-in `.env.example` contains only a placeholder.
