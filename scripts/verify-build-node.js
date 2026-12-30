'use strict';
// Only the packaging toolchain requires Node 22; the packaged app keeps its
// bundled Electron runtime and the source launcher does not load build tools.
const major = Number(process.versions.node.split('.')[0]);
if (major < 22) {
  console.error('OBS Live Helper installer builds require Node.js 22 or newer (patched tar toolchain).');
  process.exitCode = 1;
}
