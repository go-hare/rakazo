import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const daemonDir = path.join(root, "daemon");
const output = path.join(root, "apps/desktop/build/daemon");

const hostOS = process.platform === "win32" ? "windows" : process.platform;
const hostArch = process.arch === "arm64" ? "arm64" : "x64";

const targets = process.argv.includes("--all")
  ? ["darwin-arm64", "darwin-x64", "linux-x64", "windows-x64"]
  : process.argv.includes("--mac-universal")
    ? ["darwin-arm64", "darwin-x64"]
    : [`${hostOS}-${hostArch}`];

const goArchOf = (arch) => (arch === "x64" ? "amd64" : arch);

mkdirSync(output, { recursive: true });
for (const target of targets) {
  const [goos, arch] = target.split("-");
  const outFile = path.join(output, `rakazo-daemon-${target}${goos === "windows" ? ".exe" : ""}`);
  const result = spawnSync(
    "go",
    ["build", "-trimpath", "-ldflags=-s -w", "-o", outFile, "./cmd/rakazo-daemon"],
    {
      cwd: daemonDir,
      stdio: "inherit",
      env: {
        ...process.env,
        CGO_ENABLED: "0",
        GOOS: goos,
        GOARCH: goArchOf(arch),
      },
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
