// electron-builder afterPack hook: flip Electron's fuses in the packaged app, before it is signed.
//
// A fuse is a switch compiled into the Electron binary. With these set, the installed app can't
// be turned into a general-purpose Node.js (ELECTRON_RUN_AS_NODE, NODE_OPTIONS, --inspect) by
// another program on the Mac, which would otherwise run with this app's identity and keychain
// access; and it only loads its own code, from an app.asar whose hash is checked.
const path = require("node:path");
const { flipFuses, FuseVersion, FuseV1Options } = require("@electron/fuses");

/** The fuses this app ships with. scripts/verify-signed.cjs checks a built app against the same list. */
const FUSES = {
  [FuseV1Options.RunAsNode]: false,
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
  [FuseV1Options.EnableNodeCliInspectArguments]: false,
  [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
  [FuseV1Options.OnlyLoadAppFromAsar]: true,
  // Left on: the window is loaded from a file:// page inside the asar. Turning this off needs the
  // page moved to a custom protocol first, and a packaged build to check it against.
  [FuseV1Options.GrantFileProtocolExtraPrivileges]: true,
};

exports.FUSES = FUSES;
exports.FuseV1Options = FuseV1Options;

exports.default = async function afterPack(context) {
  const name = context.packager.appInfo.productFilename;
  if (context.electronPlatformName === "win32") {
    // Windows: the fuses live in the .exe. Set here, before any signing, which signs the result.
    const exe = path.join(context.appOutDir, `${name}.exe`);
    await flipFuses(exe, { version: FuseVersion.V1, strictlyRequireAllFuses: false, ...FUSES });
    console.log(`fuses set in ${exe}`);
    return;
  }
  if (context.electronPlatformName !== "darwin") return;
  const app = path.join(context.appOutDir, `${name}.app`);
  // Flipping a fuse changes the Electron Framework binary, which breaks the ad-hoc signature the
  // linker gave it; Apple Silicon then kills the app at launch ("Code Signature Invalid"). A signed
  // build is signed again right after this hook. An unsigned one (package:mac:unsigned, identity
  // null) is not, so its ad-hoc signature is redone here.
  const unsigned = context.packager.platformSpecificBuildOptions?.identity === null;
  await flipFuses(app, { version: FuseVersion.V1, strictlyRequireAllFuses: false, resetAdHocDarwinSignature: unsigned, ...FUSES });
  console.log(`fuses set in ${app}${unsigned ? " (ad-hoc signature redone: unsigned build)" : ""}`);
};
