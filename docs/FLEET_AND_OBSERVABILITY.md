# Fleet computer use

The Agent Harness is the hub: it owns the node list, asks which computer a run
should use, routes MCP calls to that node, and records the node ID in the run.
The Trussium runtime continues to handle model routing. **This computer** remains
the default. An offline node is rejected; a run is never silently moved.

## Connect a sandbox node

Use a private network or an authenticated overlay such as a VPN/tailnet. Do not
expose the sandbox port to the public internet. For a packaged worker, use its
installer: it creates protected per-node credentials and starts the background
service. For source deployments, create a different long random token for each
node and configure it on that node:

```bash
export NODE_TOKEN="$(python -c 'import secrets; print(secrets.token_urlsafe(32))')"
export SANDBOX_NODE_ID="gpu-worker-1"
export MCP_SANDBOX_TOKEN="$NODE_TOKEN"
export SANDBOX_NODE_TOKEN="$NODE_TOKEN"
export SANDBOX_NODE_TAGS="gpu,linux"
export SANDBOX_NODE_POLICY="ask-first"
export WORKSPACE_ROOT="/path/to/approved/workspace"
# Optional: advertise this node using mDNS/DNS-SD on the local network.
export SANDBOX_DISCOVERY_ENABLED=true
export SANDBOX_DISCOVERY_HOSTNAME="gpu-worker-1" # defaults to the system hostname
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
provide those capabilities. Fleet nodes include the read-only
`get_workspace_info` tool by default; it returns the configured workspace path
without starting a shell and supports `pwd` requests. Fleet nodes default to a
restricted set; desktop tools require explicit configuration and
`SANDBOX_DESKTOP_ENABLED=true` before the UI reports Desktop as available.

Fleet Settings shows the Sandbox-reported **Allowed tools** for each connected
node. The list comes from that node's authenticated health response and reflects
its `SANDBOX_ALLOWED_TOOLS` configuration; `all` is shown explicitly as broad
access. If an older Sandbox does not report the field, the UI says so. The live
permission list is unavailable while the node is offline, and offline nodes
cannot be selected for runs.

For automatic local discovery, open **Settings → Fleet**. The Harness scans for
Trussium Sandbox mDNS/DNS-SD advertisements on the local link and refreshes the
results every 30 seconds while the page is open. It does not scan IP ranges,
require an IP address to be entered or shared, or require internet access. Use
**Scan again** to request an immediate refresh. The displayed hostname is the
configured node hostname; the DNS-SD endpoint hostname may include a stable
node-ID suffix so duplicate friendly names can resolve without changing node
identity. Discovery records are untrusted hints, not authorization.

For a discovered HTTPS node, choose **Pair securely** and enter the short-lived
code displayed locally by running `trussium-mcp-sandbox-manage pair-code` on the
worker. Secure pairing requires a system-trusted TLS certificate whose SAN
matches the unique discovered endpoint hostname. The Harness claims the code,
checks the returned node ID and hostname with the issued bearer token, and saves
credentials only after that verification succeeds. Codes expire after five
minutes and can be claimed once. The node is not selected for a run
automatically. An offline registration with the same node ID can be paired
again from its discovered entry using **Reconnect**.

If secure pairing is unavailable, use **Add a computer** to enter the node
credentials manually. This fallback still requires authenticated `/node/info`
identity verification. Plain HTTP is not a secure pairing transport and needs
an explicit trusted-LAN acknowledgement. Duplicate friendly hostnames are
distinguished by stable node ID; the UI also shows the unique mDNS endpoint
hostname used to reach the device. See [ADR 0001](adr/0001-lan-mdns-node-discovery.md)
for the discovery and trust decision.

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

For native app control on a remote worker, enable the Sandbox `desktop` feature
and explicitly allow the required `desktop_*`, `app_list_windows`, and
`app_focus` tools. Prompts can name an application (for example, “open
Calculator on worker-1”); the Harness does not need an executable path for each
app. `app_focus` focuses or launches by display name, then screenshot and input
tools operate on that worker's active desktop session. Browser capability is a
separate browser session and does not control an existing desktop browser
window. On macOS, the Sandbox process also needs Screen Recording and
Accessibility permissions. See the Sandbox [Fleet setup guide](https://github.com/trussiumhq/trussium-mcp-sandbox/blob/main/docs/FLEET_SETUP.md) for node configuration.

The composer reports the selected target's live Browser, Desktop, and Files
capabilities. If a request clearly needs a capability that target does not
advertise, the Harness returns an explicit unsupported message with the current
capabilities and next steps before asking the model to act. This is an
availability hint from the selected Sandbox; a capability can still fail at
runtime if its underlying browser or desktop session stops working. Failed
actions are reported as failures and are never described as completed.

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

LAN discovery is enabled by default in Harness **Settings → Fleet**. The page
scans immediately and refreshes every 30 seconds while open; **Scan again**
requests an immediate additional scan. Each result replaces the previous untrusted hint list, so nodes whose
advertisements disappear are removed on the next refresh. Discovery uses
mDNS/DNS-SD on the local link, not subnet scans. A discovered node is never
trusted or connected automatically. Secure pairing codes are available for
HTTPS nodes with system-trusted certificates; manual credential entry remains
the fallback. NAT traversal and cloud relay are not supported.

An internet gateway is not needed when both computers share a Wi-Fi access point
that passes local traffic. Allow UDP 5353 for mDNS and the configured Sandbox
TCP port between nodes. Client isolation or multicast filtering can prevent
discovery, and mDNS normally does not cross routers or VLANs. If discovery fails,
check network settings or use manual endpoint entry.

### Test with a second computer on the same Wi-Fi

Use the Harness computer as the hub and run the Sandbox on the second computer.
Keep the Harness UI on its default loopback address (`127.0.0.1:8787`); the
browser can stay on the hub, so the Harness UI does not need to be exposed to the
LAN. The Sandbox listener must accept LAN connections. Configure a unique
`SANDBOX_NODE_ID`, `MCP_SANDBOX_TOKEN` (or `SANDBOX_NODE_TOKEN`),
`SANDBOX_FLEET_APPROVAL_SECRET`, and `WORKSPACE_ROOT` on the second computer,
then start it listening on `0.0.0.0` at its chosen `PORT` (default `8080`). For
the Rust Sandbox, a stable `SANDBOX_NODE_ID` and node bearer token enable
advertising automatically; `SANDBOX_MDNS_ENABLED=false` disables it. Use a
workspace containing only disposable test files. Keep credentials unique per
Sandbox node and enter that node's own values
when connecting it in Fleet.

Allow inbound UDP 5353 (mDNS) and the configured Sandbox TCP port only on the
trusted/private Wi-Fi interface in both computers' firewalls. On macOS, allow
the Sandbox process or executable when the system firewall prompts; on Windows,
create private-network inbound rules for UDP 5353 and the Sandbox TCP port; on
Linux, allow those ports in the host firewall. The Rust Sandbox includes its
mDNS advertiser, so a separate Avahi service is not required for advertising;
the OS still needs to resolve `.local` names for endpoint connections. Firewall
interfaces differ by OS and distribution, so scope rules to the private LAN
rather than a public network. Both devices must be on the same link and the
access point must permit peer-to-peer multicast and client traffic.

In Harness **Settings → Fleet**, enable discovery, wait for its initial scan or
request one manually, verify the friendly hostname and stable node ID, then
explicitly connect using that node's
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

The Rust Sandbox advertises automatically when `SANDBOX_NODE_ID` and a node
bearer token are configured. The two-node CI test attempts real mDNS discovery first.
When the runner cannot receive multicast records, it uses service-record
fixtures to continue validating explicit authentication, approval, and
node-bound dispatch against two live Sandbox HTTP processes. This default CI
mode does not prove multicast discovery. On a LAN-capable machine, run the test
with `TRUSSIUM_REQUIRE_LIVE_MDNS=1` to fail instead of using fixtures when live
advertisements are missing. This flag alone does not require the operating
system to resolve `.local` names; the test uses a loopback resolver shim for
endpoint requests. Add `TRUSSIUM_REQUIRE_NATIVE_MDNS=1` to also require native
OS resolution of advertised `.local` names and disable the loopback resolver
shim. Native mode also implies strict live-mDNS mode, so service-record fixture
fallback is disabled. The strict same-host test validates live advertisements,
node authentication, and selected-node dispatch on that machine; it does not
replace physical-device testing. A real Wi-Fi test with the internet gateway
disconnected is still required before claiming that environment is validated.
See the Sandbox
[fleet setup guide](https://docs.trussiumhq.com/sandbox/FLEET_SETUP/)
for host firewall and listening requirements.

Use HTTPS for node credentials and tool traffic where possible. The Sandbox
accepts TLS when configured with both `SANDBOX_TLS_CERTFILE` and
`SANDBOX_TLS_KEYFILE` (or on an installed worker via `manage-worker.sh set-tls` /
`manage-worker.ps1 set-tls`); the certificate and its issuing CA must be trusted by the
Harness host and the certificate name must match the DNS-SD endpoint hostname
shown in the discovered endpoint. The Sandbox advertises HTTPS when TLS is
configured. Otherwise discovered endpoints use HTTP: the bearer token and tool
requests are plaintext and may be observed by devices on the Wi-Fi. A spoofed advertisement can capture the
bearer token before the Harness has verified the node identity. The UI requires
an explicit acknowledgement before it sends credentials to a discovered HTTP
endpoint. Prefer trusted HTTPS; use HTTP only on a trusted private LAN. mDNS
does not authenticate or encrypt service records.

For a worker or Kubernetes service using a private certificate authority, set
`TRUSSIUM_WORKER_CA_BUNDLE` on the Harness process to the path of a PEM CA
bundle, for example:

```sh
TRUSSIUM_WORKER_CA_BUNDLE=/etc/trussium/certs/worker-ca.pem
```

The Harness adds these CA certificates to its normal public trust roots. It
continues to validate the certificate chain and hostname; do not disable
verification. The setting is used for worker pairing, health/identity checks,
MCP calls, remote update requests, and secure browser streams. Mount the bundle
read-only from a Kubernetes Secret or another trusted configuration source and
make it readable by the Harness process. The worker certificate must include
the exact DNS name used in its endpoint (for Kubernetes, typically the full
Service name such as `trussium-mcp-sandbox.trussium-system.svc.cluster.local`).
This option only configures trust for HTTPS; it does not convert an HTTP worker
endpoint to HTTPS or provision a certificate.
Discovery requires no internet gateway, cloud account, or DNS server.
Container bridge networking and Kubernetes pod networks can also block mDNS;
automatic discovery in those environments is not verified. Manual endpoints
remain available in all cases.

## Fleet and observability status

### Signed worker updates

For one explicitly selected worker, use **Install latest signed update** in
Fleet or run `trussium fleet update NODE_ID --confirm`. Check
`trussium fleet update-status NODE_ID` first to see the worker version, target,
state, and whether its supervised updater is available. The Harness requires a
saved per-node approval secret and verified HTTPS, then fetches the matching
manifest and artifact from the latest Sandbox GitHub release and relays them
to that worker. The worker verifies the signed manifest and artifact before
activation. It restarts, verifies its node identity/version, and rolls back if
the health check fails. A single-node restart interrupts that worker briefly.
Workers without the update API/helper or without a matching signed release
asset are not updated; the Harness does not switch to another node. This flow
is implemented, but installed-package update and rollback validation remains a
release gate.

The default update policy is **Manual**. In Fleet, an owner can opt an
individual worker into **Automatic** updates or set a **Maintenance window**
with an IANA timezone and local start/end times. The Harness scheduler checks
opted-in online workers once per minute. A maintenance window is start-inclusive
and end-exclusive; a window whose end is earlier than its start spans midnight.
Policy and attempt state persist with the local fleet registry. Workers marked
offline are skipped; a worker that becomes unreachable during a dispatch is
recorded as failed. Failed or up-to-date attempts are checked again after six
hours. A queued attempt is
reconciled against authenticated worker status before another update can start.
If the Harness restarts during dispatch, an authenticated response showing no
active worker update lets it mark an attempt stale after five minutes and retry
after the normal six-hour backoff. A live worker update remains pending and is
never duplicated.
Changing the policy clears the previous attempt state.

Automatic updates still use the same explicit worker identity, verified HTTPS,
signed release manifest, platform match, and worker-side artifact verification
as the manual flow. Offline workers are skipped, and unreachable update attempts
are shown as failures in Fleet with a six-hour retry interval. The worker can defer activation while an MCP action
is active. Its service restart briefly interrupts that worker. A restart or
health-check failure must be confirmed against the installed package on each
supported host before rollback reliability is claimed. The CLI update command
remains an explicit manual operation. The local Harness API exposes
`GET /api/nodes/{node_id}/updates/policy` and
`PUT /api/nodes/{node_id}/updates/policy`. The PUT body accepts
`{"mode":"manual"}`, `{"mode":"automatic"}`, or
`{"mode":"maintenance_window","timezone":"America/Los_Angeles","start":"01:00","end":"05:00"}`.
Automatic modes are rejected unless the registered endpoint uses HTTPS with a
system-trusted certificate (or a configured trusted CA bundle). The Fleet API
is same-origin protected and should only be called by the local Harness UI.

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

## Physical LAN Discovery & Reachability Checks

- **Embedded Zeroconf**: the Rust `trussium-mcp-sandbox` advertises using its embedded mDNS implementation, so a separate Linux advertiser such as Avahi is not required. The operating system still needs to resolve the advertised `.local` endpoint for connections.
- **Direct Health Check**: Before debugging multicast mDNS, verify direct host/firewall reachability from the Hub to the remote node:
  ```bash
  curl -sf http://<node-ip>:8080/health/live
  ```
- **Manual Fallback & HTTP Warning**: If multicast is blocked across VLANs or Wi-Fi client isolation, enter the node URL manually in **Settings → Fleet**. Never pass a bearer token over unencrypted HTTP outside a trusted LAN/Tailscale tunnel.
- **Validation Scope**: CI validates multi-node discovery on a single runner; cross-device Wi-Fi LAN discovery and gateway-disconnected operation require testing with a real second physical device.
