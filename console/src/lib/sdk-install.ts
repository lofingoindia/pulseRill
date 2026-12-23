// `npm pack ./sdk` names the archive after the package: @pulserill/sdk at
// version X becomes pulserill-sdk-X.tgz (as scripts/package-release.sh does).
export const installationFor = (version: string) =>
  `# Build the SDK from this checkout (it isn't published to npm).\n# From the repository root:\nnpm ci --ignore-scripts\nnpm run build:sdk\nnpm pack ./sdk\n# In your application, install the archive it wrote:\nnpm install /path/to/pulserill-sdk-${version}.tgz`;
