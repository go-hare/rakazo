import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const source = new URL("../../infra/compose/", import.meta.url);

test("cloud deployment builds and starts the production Compose services", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "deploy-cloud-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const composeDir = path.join(root, "infra", "compose");
  const bin = path.join(root, "bin");
  mkdirSync(composeDir, { recursive: true });
  mkdirSync(bin);
  for (const name of ["deploy-cloud.sh", "docker-compose.prod.yml", ".env.cloud.example"]) {
    copyFileSync(new URL(name, source), path.join(composeDir, name));
  }

  const compose = readFileSync(path.join(composeDir, "docker-compose.prod.yml"), "utf8");
  const servicesBlock = compose.match(
    /^services:\r?\n([\s\S]*?)(?=^[A-Za-z][\w-]*:|$(?![\s\S]))/m,
  )?.[1];
  assert.ok(servicesBlock, "Production Compose must define a services block.");
  const services = [...servicesBlock.matchAll(/^ {2}([\w-]+):/gm)].map((match) => match[1]);
  assert.ok(services.length > 0, "Production Compose must define services.");

  writeFileSync(
    path.join(bin, "docker"),
    `#!/usr/bin/env bash
set -euo pipefail
[[ "$1" == compose ]] || exit 2
shift
if [[ "$1" == version ]]; then exit 0; fi
while [[ "$1" == --env-file || "$1" == -f ]]; do shift 2; done
action="$1"
shift
case "$action" in build|up) ;; *) exit 2 ;; esac
printf '%s\\n' "$action $*" >> "$COMMAND_LOG"
for service in "$@"; do
  [[ "$service" == -* ]] && continue
  case " $COMPOSE_SERVICES " in
    *" $service "*) ;;
    *) printf 'no such service: %s\\n' "$service" >&2; exit 1 ;;
  esac
done
`,
    { mode: 0o755 },
  );
  writeFileSync(
    path.join(bin, "openssl"),
    `#!/usr/bin/env bash
set -euo pipefail
[[ "$1" == rand && "$2" == -hex ]] || exit 2
printf '%0*d\\n' "$(( $3 * 2 ))" 0
`,
    { mode: 0o755 },
  );

  const commandLog = path.join(root, "commands.log");
  const result = spawnSync("bash", [path.join(composeDir, "deploy-cloud.sh"), "app.example.test"], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      RAKAZO_CLOUD_ENV_FILE: path.join(root, ".env.cloud"),
      COMPOSE_SERVICES: services.join(" "),
      COMMAND_LOG: commandLog,
    },
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stdout + result.stderr);

  const commands = readFileSync(commandLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => line.split(" ").filter((arg) => !arg.startsWith("-")));
  assert.deepEqual(commands, [
    ["build", "api", "web"],
    ["up", "postgres", "migrate", "api", "web", "caddy"],
  ]);
});
