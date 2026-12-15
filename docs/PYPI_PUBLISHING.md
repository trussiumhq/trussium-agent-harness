# PyPI publishing

The harness package is named `trussium-agent-harness`. The
`Publish Python package` GitHub Actions workflow builds and validates the wheel
and source distribution from a stable `vMAJOR.MINOR.PATCH` tag, then publishes
those artifacts with PyPI Trusted Publishing. It uses the GitHub `pypi`
environment and an OIDC token; no PyPI API token is needed in repository
secrets.

## One-time PyPI configuration

Register a Trusted Publisher for the `trussium-agent-harness` PyPI project:

- Owner: `trussiumhq`
- Repository: `trussium-agent-harness`
- Workflow: `publish-pypi.yml`
- Environment: `pypi`

The package is not installable from PyPI until this publisher is registered
and the first tagged workflow completes successfully. To publish a release,
push its stable version tag. To retry a tag after fixing publisher setup, use
the workflow's manual dispatch and enter the existing tag; PyPI will reject a
version that has already been uploaded.

The workflow sets the package version from the tag, builds both distributions,
runs `twine check`, and only then publishes. It does not publish prerelease or
non-semantic tags.
