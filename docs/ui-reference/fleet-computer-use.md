# Fleet computer use: current behavior

This reference separates the current fleet preview from the broader design concepts in the accompanying images: [Fleet Settings](fleet-settings-concept.png) and [Fleet computer use](fleet-computer-use-concept.png). The images illustrate intended layout and interaction; they are not evidence that every depicted feature is implemented.

## Available in the Harness preview

- The Harness is the fleet hub. It stores manually registered Sandbox nodes, presents their connection state and advertised capabilities, and dispatches a run to the selected node. Model/provider routing remains the Trussium Runtime's responsibility.
- A run can target the local computer or a specific registered node. The selected node is associated with run actions. If a remote node is offline or unavailable, the request fails against that target; it must not silently fall back to another node.
- Fleet registration uses a node MCP URL and a per-node bearer token. Each Sandbox must be started and configured separately. There is no automatic pairing-code issuance, subnet scan, NAT traversal, or cloud relay in this preview.
- The hub stores node credentials in `~/.trussium/fleet_nodes.json` with restrictive file permissions (directory `0700`, file `0600` where supported). The token is not encrypted at rest. Protect the hub account and disk. Disconnecting removes the hub's stored credential; rotate the Sandbox token as well to revoke the old credential at the node.
- Health and tool calls to the Sandbox require that node's token. Treat the health/liveness and metrics endpoints as operational endpoints and restrict network access to them.
- Remote side-effecting tools follow the Harness approval policy. Approval UI should identify the selected node and action. Sandbox tool allowlists constrain advertised/executable tools.
- Browser, Desktop, and Files panels are node-bound and depend on the selected node's advertised capabilities and services. An unavailable capability must be shown unavailable, not as a live view. Files access is scoped to the Sandbox workspace for its file tools; this does not confine arbitrary shell commands. `WORKSPACE_ROOT` is not an OS-level sandbox.
- Current integration coverage exercises multiple separately configured Sandbox processes, including unavailable-node behavior. It does not prove operation across independent physical devices or arbitrary networks.

## Network and security boundary

Use fleet connections only on a trusted private network or VPN. The Harness UI binds to loopback by default. If exposing the hub or a Sandbox beyond loopback, put it behind authenticated HTTPS access control and apply network restrictions/firewall rules. Origin checks are a browser CSRF defense, not user authentication. Do not expose node tokens in logs, screenshots, URLs, or support bundles.

Credentials are static per-node bearer tokens in this preview. There is no automated short-lived credential issuance or pairing workflow. Rotate tokens manually on the Sandbox and update the hub registration. Do not rely on disconnect alone to revoke a credential that may have been copied elsewhere.

## Not yet provided

- Authenticated pairing-code issuance with expiry and revocation.
- Broad or scoped network discovery, NAT traversal, or remote relay.
- Hardware-backed or encrypted-at-rest node credential storage.
- OS-level workspace confinement for shell execution.
- A guarantee of real-time desktop streaming on every node; Desktop depends on the configured capture/control backend.
- A connected distributed tracing pipeline or complete fleet dashboard. Available health and tool metrics are limited to the endpoints and instrumentation documented in `docs/FLEET_AND_OBSERVABILITY.md`.

## Validate the UI against the references

Check Fleet Settings with registered, offline, and partially configured nodes. Confirm identity, capabilities, last-seen/connection state, permissions, test-connection feedback, and mobile card wrapping. In a run, confirm the target is explicit, approvals name the exact node/action, unavailable controls are disabled or clearly explained, and history attributes outcomes to the run and node. Never imply that a screenshot is live when it is stale or captured.
