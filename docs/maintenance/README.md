## How to Release

To make a new release and publish it to the Marketplace, follow these steps.

1. Create a branch `publish-x.y.z`.
2. Update `package.json` and `package-lock.json` with the new version.
3. Add a section to `CHANGELOG.md` with the header `## [x.y.z]`. Keep the version
   in square brackets so the `changelog-reader` action can read the release notes.
4. Create a PR, get approval, pass CI, and merge into `main`.
5. Run the Azure DevOps release pipeline manually.
6. After Marketplace publication succeeds, run the `Create GitHub Release`
   workflow as described below.

### Build & Publish

The [Azure DevOps release pipeline](../../.pipelines/1es-pipeline.yml) builds,
signs, and publishes the extension to the Visual Studio Marketplace.

Dependencies are restored through the public npm proxy at
`https://packagefeedproxy.microsoft.io/npm/`. No feed credentials or
`AZURE_ARTIFACTS_FEED` variable are needed. Keep public npm URLs in the lockfile;
the pipeline redirects those requests through the proxy.

Maintainers configure the publishing identity in Azure DevOps. Environment-specific
setup and access instructions are maintained separately in the team's release runbook.

Marketplace publication uses managed identity authentication, not a publishing
PAT. The release pipeline must be authorized to use the publishing service
connection, and the identity must have access to the Marketplace publisher.
Signing authentication and GitHub release permissions remain separate.

The production release job installs Azure CLI if missing before authentication.
The agent needs package-repository access and installation permissions.

When starting the pipeline, set `publishVersion` to the version in `package.json`,
without a `v` prefix. Select the approved commit for the `vscode-kubernetes-tools`
repository resource, which defaults to upstream `main`, and confirm that CI has
passed for that commit.

This is what the pipeline does:

1. Install locked dependencies from the configured feed (failing if
   `package.json` or `package-lock.json` changes), lint, and compile the project.
2. Check that `publishVersion` matches `package.json`.
3. Create the VSIX file and generate its manifest.
4. Sign the manifest and save the VSIX, manifest, and signature in the
   `vscode-extension-signed` artifact. Save the locked publishing tools and Node
   runtime in a separate `vscode-publishing-tools` artifact.
5. In a separate production release job, install Azure CLI if needed, validate
   the build artifacts, and verify the publisher signature before publishing to
   the Marketplace. This job uses the saved tools and does not check out source,
   restore npm packages, or rebuild.

Once the pipeline succeeds, confirm the version is available on Marketplace.
Record the run URL and source checkout commit. The signed release files remain
available in the `vscode-extension-signed` artifact.

### Create GitHub Release

The [Create GitHub Release workflow](../../.github/workflows/main.yml) creates the
GitHub release separately. It is not started automatically by the Azure DevOps
pipeline.

After confirming Marketplace publication succeeded, start the workflow from
`main` and pass the full source commit used by the successful Azure DevOps run.
Using the GitHub CLI, replace the example values below:

```bash
SOURCE_COMMIT="full-source-commit-sha-from-the-azure-checkout"
REPOSITORY="vscode-kubernetes-tools/vscode-kubernetes-tools"

gh workflow run main.yml --repo "$REPOSITORY" --ref main \
  -f "source_commit=$SOURCE_COMMIT"
```

The workflow checks out that exact commit, not the latest source on `main`.
It creates the version tag if missing, reuses it if it already points to the
same commit, and fails rather than moving a conflicting tag. The workflow token
must be permitted to create release tags. Confirming the source commit belongs
to the successful Marketplace run remains the operator's responsibility.

This is what the workflow does:

1. Validate the source commit and read its version from `package.json`.
2. Read the matching section in `CHANGELOG.md`.
3. Create or verify the version tag at that source commit.
4. Create a published GitHub release with that version and release notes.

The workflow does not rebuild the extension or publish to Marketplace. No VSIX,
manifest, or signature needs to be attached to the GitHub release. Install the
released extension from the Visual Studio Marketplace.

The separate [Development build workflow](../../.github/workflows/build-dev.yml)
packages a VSIX on pushes to `main` and saves it as an Actions artifact named
`vsix`. This is a development build, not a GitHub release asset.

If the GitHub step fails, retry only that step using the same source commit; do
not republish to Marketplace.
