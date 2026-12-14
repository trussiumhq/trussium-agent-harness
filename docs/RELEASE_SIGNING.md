# Native release signing

The desktop release workflow publishes production installers only after the
required signing and verification steps succeed. The macOS artifact remains a
preview until Apple Developer ID signing and notarization are configured.

Configure these GitHub Actions secrets before creating a release tag:

| Platform | Required secrets |
| --- | --- |
| macOS | `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID` |
| Windows | `SIGNPATH_API_TOKEN` |
| Linux checksum signature | `RELEASE_GPG_PRIVATE_KEY` |
| Tauri updater metadata | `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` |

Use a Developer ID Application certificate and Apple notarization credentials
for macOS. Windows production signing is configured through SignPath
Foundation. Add these repository variables for the SignPath project:
`SIGNPATH_ORGANIZATION_ID`, `SIGNPATH_PROJECT_SLUG`, and
`SIGNPATH_SIGNING_POLICY_SLUG`. Store the SignPath API token only as the
encrypted `SIGNPATH_API_TOKEN` secret. Never commit certificates or private
keys.

SignPath eligibility and enrollment are handled at
[signpath.org](https://signpath.org/). The project must be accepted and the
GitHub repository connected before a tagged release can sign Windows output.

After secrets are configured, push a semantic version tag:

```bash
git tag vX.Y.Z
git push origin vX.Y.Z
```

The tag is the source of truth for the desktop application version. The release
workflow strips the leading `v`, validates the semantic version, and writes it
to the Tauri configuration before building. Do not edit the Tauri version for a
release by hand.

The updater public key is bundled in the app and releases publish signed update
metadata through GitHub Releases. Keep the matching private key only in the
`TAURI_SIGNING_PRIVATE_KEY` GitHub secret. Never generate a replacement key
after users have installed a released version, or those installations will no
longer be able to verify future updates.

The workflow builds on native macOS, Windows, and Linux runners, signs the
artifacts, generates SHA-256 checksum files, adds build provenance attestations,
and uploads the results to the GitHub release. A failed signing or verification
step leaves the release unpublished.
