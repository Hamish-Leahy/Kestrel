import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

if (process.platform !== "darwin" || !["arm64", "x64"].includes(process.arch))
  throw new Error("Build the disk image on a Mac with a matching Node architecture");
const run = (command, ...args) => execFileSync(command, args, { stdio: "inherit" });
const { version } = JSON.parse(readFileSync("package.json", "utf8"));
const release = process.argv.includes("--release");
const identity = process.env.KESTREL_DEVELOPER_ID?.trim();
const profile = process.env.KESTREL_NOTARY_PROFILE?.trim();
if (release && (!identity?.startsWith("Developer ID Application: ") || !profile))
  throw new Error(
    "Set KESTREL_DEVELOPER_ID to the Developer ID Application certificate name and KESTREL_NOTARY_PROFILE to a notarytool Keychain profile.",
  );
if (!release) console.warn("Local build only. This disk image will not be notarized.");

function sign(path, entitlements) {
  const flags = release ? ["--timestamp", "--options", "runtime"] : [];
  if (release && entitlements) flags.push("--entitlements", entitlements);
  run("codesign", "--force", "--sign", release ? identity : "-", ...flags, path);
}

function notarize(image) {
  run(
    "codesign",
    "--force",
    "--sign",
    identity,
    "--timestamp",
    "--identifier",
    "local.kestrel.desktop.dmg",
    image,
  );
  run("codesign", "--verify", "--strict", image);
  const submission = JSON.parse(
    execFileSync(
      "xcrun",
      [
        "notarytool",
        "submit",
        image,
        "--keychain-profile",
        profile,
        "--wait",
        "--output-format",
        "json",
      ],
      { encoding: "utf8" },
    ),
  );
  if (submission.status !== "Accepted")
    throw new Error(
      `Apple notarization ${submission.id}: ${submission.status}. Check the notarytool log.`,
    );
  run("xcrun", "stapler", "staple", image);
  run("xcrun", "stapler", "validate", image);
  run("spctl", "--assess", "--type", "open", "--context", "context:primary-signature", image);
}

const arch = process.arch;
const runtime = `node-v24.24.0-darwin-${arch}`;
const sha256 = {
  arm64: "a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14",
  x64: "584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272",
};
const cache = ".local/kestrel-dmg";
mkdirSync(cache, { recursive: true });
const archive = join(cache, `${runtime}.tar.gz`);
if (!existsSync(archive)) {
  run(
    "/usr/bin/curl",
    "--fail",
    "--location",
    "--retry",
    "3",
    "--remove-on-error",
    "--output",
    archive,
    `https://nodejs.org/dist/v24.24.0/${runtime}.tar.gz`,
  );
}
function digest(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}
if (digest(archive) !== sha256[arch])
  throw new Error(`Invalid Node archive. Remove ${archive} and retry.`);

// Stage from an allowlist. Never package the checkout, launch agent, or application data.
const work = mkdtempSync("dist/desktop-");
const volume = join(work, "volume");
const app = join(volume, "Kestrel.app");
const contents = join(app, "Contents");
const resources = join(contents, "Resources");
const bin = join(contents, "MacOS");
const plist = join(contents, "Info.plist");
const icons = join(work, "Kestrel.iconset");
const node = join(bin, "node");
const dmg = `dist/Kestrel-${version}-${arch}${release ? "-notarized" : ""}.dmg`;
const target = `${arch === "x64" ? "x86_64" : arch}-apple-macosx13.5`;
try {
  for (const path of [resources, bin, icons]) mkdirSync(path, { recursive: true });
  run(
    "/usr/bin/tar",
    "-xzf",
    archive,
    "-C",
    work,
    "--strip-components",
    "1",
    `${runtime}/bin/node`,
    `${runtime}/LICENSE`,
  );
  cpSync(join(work, "bin/node"), node);
  cpSync(join(work, "LICENSE"), join(resources, "Node-LICENSE.txt"));
  run("codesign", "--remove-signature", node);
  run("strip", "-x", node);
  sign(node, "macos/node-entitlements.plist");
  run(
    "swiftc",
    "-target",
    target,
    "-Osize",
    "-swift-version",
    "6",
    "-warnings-as-errors",
    "macos/main.swift",
    "-o",
    join(bin, "Kestrel"),
  );
  run("swift", "macos/icon.swift", icons);
  run("iconutil", "-c", "icns", icons, "-o", join(resources, "Kestrel.icns"));
  cpSync("macos/Info.plist", plist);
  run("plutil", "-replace", "CFBundleIdentifier", "-string", "local.kestrel.desktop", plist);
  run("plutil", "-replace", "CFBundleShortVersionString", "-string", version, plist);
  run("plutil", "-insert", "LSMinimumSystemVersion", "-string", "13.5", plist);
  run("plutil", "-lint", plist);
  for (const name of ["server.mjs", "bridge.mjs", "sqlite.node", "web"])
    cpSync(join("dist", name), join(resources, name), { recursive: true });
  sign(join(resources, "sqlite.node"));
  const licenses = [];
  const { packages } = JSON.parse(readFileSync("package-lock.json", "utf8"));
  for (const [path, pkg] of Object.entries(packages)) {
    if (!path || pkg.dev || !existsSync(path)) continue;
    const name = readdirSync(path).find((file) => /^licen[cs]e(\.(txt|md))?$/i.test(file));
    if (name)
      licenses.push(
        `${path.split("node_modules/").pop()} ${pkg.version}\n${readFileSync(join(path, name), "utf8")}`,
      );
  }
  writeFileSync(join(resources, "Third-party notices.txt"), licenses.join("\n\n"));
  sign(app);
  run("codesign", "--verify", "--deep", "--strict", app);
  run(node, "--version");
  // Build Finder metadata on the volume itself, without scripting the user's Finder.
  const tools = join(work, "dmg-tools");
  const staging = join(work, "staging.dmg");
  const image = join(work, "Kestrel.dmg");
  run(
    "/usr/bin/python3",
    "-m",
    "pip",
    "--isolated",
    "install",
    "--disable-pip-version-check",
    "--require-hashes",
    "--only-binary=:all:",
    "--target",
    tools,
    "-r",
    "macos/dmg-requirements.txt",
  );
  run("swift", "macos/installer.swift", work);
  run(
    "tiffutil",
    "-cathidpicheck",
    join(work, "installer.png"),
    join(work, "installer@2x.png"),
    "-out",
    join(volume, ".background.tiff"),
  );
  cpSync(join(resources, "Kestrel.icns"), join(volume, ".VolumeIcon.icns"));
  symlinkSync("/Applications", join(volume, "Applications"));
  cpSync("macos/Install Help.txt", join(volume, "Install Help.txt"));
  run(
    "hdiutil",
    "create",
    "-volname",
    "Install Kestrel",
    "-fs",
    "HFS+",
    "-srcfolder",
    volume,
    "-format",
    "UDRW",
    staging,
  );
  execFileSync("/usr/bin/python3", ["-s", "macos/installer.py", staging], {
    env: { ...process.env, PYTHONPATH: tools },
    stdio: "inherit",
  });
  run("hdiutil", "convert", staging, "-format", "ULMO", "-o", image);
  if (release) notarize(image);
  run("hdiutil", "verify", image);
  renameSync(image, dmg);
  console.log(`${dmg} · SHA-256 ${digest(dmg)}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
