# Native release signing

The desktop release workflow intentionally stops before publishing installers
unless signing credentials are configured in the repository. This prevents the
download page from advertising unverified binaries.

Configure these GitHub Actions secrets before creating a release tag:

| Platform | Required secrets |
| --- | --- |
| macOS | `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID` |
| Windows | `WINDOWS_CERTIFICATE`, `WINDOWS_CERTIFICATE_PASSWORD` |
| Linux checksum signature | `RELEASE_GPG_PRIVATE_KEY` |
| Tauri updater metadata | `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` |

Use a Developer ID Application certificate and Apple notarization credentials
for macOS. Use a trusted Authenticode certificate for Windows. Store values only
as encrypted GitHub Actions secrets; never commit certificates or private keys.

After secrets are configured, push a semantic version tag:

```bash
git tag vX.Y.Z
git push origin vX.Y.Z
```

The workflow builds on native macOS, Windows, and Linux runners, signs the
artifacts, generates SHA-256 checksum files, adds build provenance attestations,
and uploads the results to the GitHub release. A failed signing or verification
step leaves the release unpublished.
