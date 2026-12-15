# PyPI publishing

The harness package is named `trussium-agent-harness`. The
`Publish Python package` GitHub Actions workflow builds and validates the wheel
and source distribution from a stable `vMAJOR.MINOR.PATCH` tag, then publishes
those artifacts with PyPI Trusted Publishing. It uses the GitHub `pypi`
environment and an OIDC token; no PyPI API token is needed in repository
secrets.

## Trusted Publisher configuration

The pending Trusted Publisher is configured for the `trussium-agent-harness`
project with these values:

- Owner: `trussiumhq`
- Repository: `trussium-agent-harness`
- Workflow: `publish-pypi.yml`
- Environment: `pypi`

Version `0.48.8` is published at
[pypi.org/project/trussium-agent-harness](https://pypi.org/project/trussium-agent-harness/).
New stable tags publish automatically. To retry an unpublished tag, use the
workflow's manual dispatch and enter the tag; PyPI rejects versions already
uploaded.

The workflow sets the package version from the tag, builds both distributions,
runs `twine check`, and only then publishes. It does not publish prerelease or
non-semantic tags.
