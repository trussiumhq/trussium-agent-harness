# Fleet computer use UI concepts

This page documents the **design references only**. The accompanying images—[Fleet Settings](fleet-settings-concept.png), [Fleet computer use](fleet-computer-use-concept.png), and [LAN discovery](fleet-mdns-discovery-concept.png)—are conceptual mockups. They do not prove that depicted controls or states are available; use the canonical Fleet guide for shipped behavior.

For shipped behavior, setup steps, security boundaries, and the current validation contract, use the canonical [Fleet computer use guide](../FLEET_AND_OBSERVABILITY.md). Update that guide when implementation changes; keep this page focused on design intent.

## Design intent

- The Harness is the fleet hub. It stores explicitly connected Sandbox nodes, presents their connection state and advertised capabilities, and dispatches a run to the selected node. Model/provider routing remains the Trussium Runtime's responsibility.
- A run can target the local computer or a specific registered node. The selected node is associated with run actions. If a remote node is offline or unavailable, the request fails against that target; it must not silently fall back to another node.
- Fleet Settings automatically searches the local link with mDNS/DNS-SD and refreshes while the page is open; no IP address needs to be entered or shared. Each Sandbox must still be installed and configured separately with a stable `SANDBOX_NODE_ID`, node token, and approval secret. A discovered record remains an untrusted hint until the user selects it and explicitly pairs or registers it. Secure pairing is available for a discovered HTTPS endpoint with a system-trusted certificate whose SAN matches the endpoint; the worker displays a short-lived one-time code locally. Manual credentials remain a fallback. The images on this page are conceptual and do not show the current pairing-code flow. Subnet scans, NAT traversal, and cloud relay are not supported.
- The hub stores the per-node MCP bearer token and fleet approval secret in `~/.trussium/fleet_nodes.json` with restrictive file permissions (directory `0700`, file `0600` where supported). These values are not encrypted at rest. Protect the hub account and disk. Disconnecting removes this hub's stored credentials; rotate both Sandbox credentials to revoke any copied credentials.
- Health and tool calls to the Sandbox require that node's token. Treat the health/liveness and metrics endpoints as operational endpoints and restrict network access to them.
- Remote side-effecting tools require Harness approval and a matching Sandbox approval secret. Configure a unique `SANDBOX_FLEET_APPROVAL_SECRET` per node, at least 32 bytes, in both the Sandbox and Fleet Settings. The Sandbox verifies a short-lived, single-use signed permit bound to the node, run ID, tool, and exact arguments. If the secret is missing or mismatched, remote mutations are disabled; remote requests never fall back to local execution. Approval UI identifies the selected node and action. Sandbox tool allowlists constrain advertised/executable tools.
- Browser, Desktop, and Files panels are node-bound and depend on the selected node's advertised capabilities and services. An unavailable capability must be shown unavailable, not as a live view. Files access is scoped to the Sandbox workspace for its file tools; this does not confine arbitrary shell commands. `WORKSPACE_ROOT` is not an OS-level sandbox.
- Current integration coverage exercises multiple separately configured Sandbox processes, including unavailable-node behavior. It does not prove operation across independent physical devices or arbitrary networks.

## Network and security boundary

Use fleet connections only on a trusted private network or VPN. mDNS/DNS-SD is local-link discovery, works without internet, and may be blocked by Wi-Fi client isolation or multicast filtering; it normally does not cross routers or VLANs. Open UDP 5353 and the configured Sandbox TCP port only between trusted devices. Discovery records never contain credentials and do not authenticate the sender. HTTPS protects bearer credentials and tool traffic when a trusted certificate matches the advertised hostname. Plain HTTP sends them unencrypted and is suitable only for a trusted private LAN. The Harness UI binds to loopback by default. If exposing the hub or a Sandbox beyond loopback, put it behind authenticated HTTPS access control and apply network restrictions/firewall rules. Origin checks are a browser CSRF defense, not user authentication. Do not expose node tokens in logs, screenshots, URLs, or support bundles.

The worker's bearer token and approval secret are generated and stored on that worker during setup. Secure pairing transfers them to the Harness only after a one-time code claim over verified HTTPS and authenticated identity validation; the user does not need to copy them into Fleet Settings. Manual registration remains available. Rotate both credentials on the worker to revoke copied credentials; disconnect alone removes only this hub's saved copy.

## Not yet provided

- Harness-driven worker update download, policy controls, progress, authenticated version confirmation, and offline LAN relay.
- NAT traversal or remote relay.
- Cross-router/VLAN automatic discovery.
- Hardware-backed or encrypted-at-rest node credential storage.
- OS-level workspace confinement for shell execution.
- A guarantee of real-time desktop streaming on every node; Desktop depends on the configured capture/control backend.
- A connected distributed tracing pipeline or complete fleet dashboard. Available health and tool metrics are limited to the endpoints and instrumentation documented in `docs/FLEET_AND_OBSERVABILITY.md`.

## Validate the UI against the references

Check Fleet Settings with registered, offline, and partially configured nodes. Confirm identity, capabilities, last-seen/connection state, permissions, test-connection feedback, and mobile card wrapping. In a run, confirm the target is explicit, approvals name the exact node/action, unavailable controls are disabled or clearly explained, and history attributes outcomes to the run and node. Never imply that a screenshot is live when it is stale or captured.
