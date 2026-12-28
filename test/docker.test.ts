// Services with real Docker and Postgres. No model calls, and the agent is the fake one, as a local
// process. Slow, and downloads postgres:18, so only on request: npm run test:docker
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.ts";
import { runState } from "../src/control.ts";
import { executeRun, prepareRun, runGraders, type IO } from "../src/run.ts";
import { dockerServices, LABEL, runServices, copyServices } from "../src/services.ts";
import { localHost, TEST_PROFILES } from "./local-host.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const skip = process.env.EVALH_DOCKER_TESTS ? false : "needs Docker: npm run test:docker";
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();
/** What exists of the services with these ids' prefix. */
const left = (id: string) => [docker("ps", "-a", "--filter", `label=${LABEL}`, "--format", "{{.Names}}"), docker("network", "ls", "--filter", `label=${LABEL}`, "--format", "{{.Name}}")].join("\n").split("\n").filter((name) => name.startsWith(id));
const psql = (network: string, url: string, sql: string) => docker("run", "--rm", "--network", network, "postgres:18", "psql", url, "-Atc", sql);

function home(command = "true") {
  const home = mkdtempSync(join(tmpdir(), "evalh-docker-"));
  cpSync(join(HERE, "..", "..", "test", "services"), join(home, "services"), { recursive: true });
  mkdirSync(join(home, "evaluations", "pg"), { recursive: true });
  writeFileSync(join(home, "evaluations", "pg", "prompt.md"), "Fill the database.");
  writeFileSync(join(home, "evaluations", "pg", "evaluation.json"), JSON.stringify({ agent: "fake", prompt: "prompt.md", guide: false, services: ["postgres"], graders: [{ name: "rows", command }] }));
  return loadConfig(home, () => {});
}

test("a run with Postgres: written by the agent, graded live, removed, graded again twice", { skip, timeout: 300000 }, async () => {
  // Counts the rows, then adds one: grading again must not see what an earlier grading again added.
  const inside = (sql: string) => `docker run --rm --network "$SERVICES_NETWORK" --env-file "$SERVICES_ENV" postgres:18 sh -c 'psql "$DATABASE_URL" -Atc "${sql}"'`;
  const hostSide = `node -e 'const u = new URL(process.env.DATABASE_URL); require("net").connect(u.port, u.hostname, function () { console.log("reached from the host"); this.end(); })'`;
  const config = home(`${hostSide} && ${inside("select count(*) from t")} && ${inside("insert into t values (9)")}`);
  const dir = await prepareRun(config, { evaluation: "pg", grade: true, profiles: TEST_PROFILES });
  const host = localHost();
  let network = "";
  const start = host.start;
  host.start = (profile, image, name, place) => {
    network = place.network!;
    psql(network, place.env.DATABASE_URL, "create table t (n int); insert into t values (1), (2)");
    return start(profile, image, name, place);
  };
  const said: string[] = [];
  const io: IO = { say: (text) => said.push(text), ask: async () => "done" };
  await executeRun(config, dir, io, { host, profiles: TEST_PROFILES });
  const output = () => readFileSync(join(dir, "grades", "rows", "output.txt"), "utf8");
  assert.equal(runState(dir)!.graders?.rows, 0, said.join("\n"));
  assert.equal(output(), "reached from the host\n2\nINSERT 0 1\n");
  assert.ok(!said.some((line) => line.startsWith("Note: service")), said.join("\n"));
  assert.deepEqual(left(network), []);

  for (let again = 0; again < 2; again++) {
    await runGraders(config, dir, io);
    assert.equal(output(), "reached from the host\n3\nINSERT 0 1\n");
  }
  assert.deepEqual(left(network.replace(/-\d+$/, "")), []);
});

test("grading again right after a run waits for Postgres to stop, then finds everything it wrote", { skip, timeout: 120000 }, async () => {
  const config = home(`docker run --rm --network "$SERVICES_NETWORK" --env-file "$SERVICES_ENV" postgres:18 sh -c 'psql "$DATABASE_URL" -Atc "select count(*) from t"'`);
  const dir = await prepareRun(config, { evaluation: "pg", grade: false, profiles: TEST_PROFILES });
  const host = localHost();
  const start = host.start;
  host.start = (profile, image, name, place) => {
    psql(place.network!, place.env.DATABASE_URL, "create table t as select generate_series(1, 200000) n");
    return start(profile, image, name, place);
  };
  const said: string[] = [];
  const io: IO = { say: (text) => said.push(text), ask: async () => "done" };
  const run = executeRun(config, dir, io, { host, profiles: TEST_PROFILES });
  while (runState(dir)!.state !== "shutting down") await new Promise((done) => setTimeout(done, 5));
  await runGraders(config, dir, io);
  await run;
  assert.ok(said.some((line) => line.includes("finish shutting down")), said.join("\n"));
  assert.equal(readFileSync(join(dir, "grades", "rows", "output.txt"), "utf8"), "200000\n");
  assert.equal(runState(dir)!.state, "done");
});

test("a stop while a service starts removes it", { skip, timeout: 120000 }, async () => {
  const config = home();
  const dir = await prepareRun(config, { evaluation: "pg", grade: true, profiles: TEST_PROFILES });
  const run = executeRun(config, dir, { say: () => {}, ask: async () => null }, { host: localHost(), profiles: TEST_PROFILES });
  while (!left("evalh-pg-").some((name) => name.includes("postgres"))) await new Promise((done) => setTimeout(done, 20));
  process.kill(process.pid, "SIGTERM");
  await run;
  assert.equal(runState(dir)!.state, "stopped");
  assert.deepEqual(left("evalh-pg-"), []);
});

test("a service that writes as root: grades are kept, and what it leaves doesn't block the next run", { skip, timeout: 120000 }, async () => {
  const config = home();
  const service = {
    image: "postgres:18",
    init: true,
    // A new folder at every start, so also in a copy: root's, with a file only root can delete.
    entrypoint: ["sh", "-c", "d=/var/lib/postgresql/$$(date +%s%N); mkdir $$d; touch $$d/file /tmp/ready; exec sleep 600"],
    volumes: ["${EVALH_DATA}:/var/lib/postgresql"],
    healthcheck: { test: ["CMD", "test", "-f", "/tmp/ready"], interval: "1s" },
  };
  writeFileSync(join(config.home, "services", "postgres", "compose.yaml"), JSON.stringify({ services: { root: service }, "x-evalh": { address: "root:1", env: { ROOT_URL: "{host}:{port}" } } }));
  const said: string[] = [];
  const io: IO = { say: (text) => said.push(text), ask: async () => "done" };
  const dir = await prepareRun(config, { evaluation: "pg", grade: true, profiles: TEST_PROFILES });
  try {
    await executeRun(config, dir, io, { host: localHost(), profiles: TEST_PROFILES });
    await runGraders(config, dir, io);
    assert.equal(runState(dir)!.state, "done", said.join("\n"));
    assert.equal(runState(dir)!.graders?.rows, 0);
    assert.ok(said.some((line) => line.includes("couldn't delete")), said.join("\n"));
    // The same leftover, from an evalh process that is gone.
    const copies = join(config.home, "cache", "services");
    renameSync(join(copies, readdirSync(copies)[0]), join(copies, "evalh-gone-999999999"));
    const next = dockerServices(config);
    await next.open(`evalh-after-${process.pid}`);
    await next.close(`evalh-after-${process.pid}`, true);
  } finally {
    // Give the test's own temporary home back to you.
    docker("run", "--rm", "-v", `${config.home}:/test-home`, "postgres:18", "chown", "-R", String(process.getuid!()), "/test-home");
  }
});

test("an image volume the compose file doesn't mount is refused", { skip, timeout: 120000 }, async () => {
  const config = home();
  const file = join(config.home, "services", "postgres", "compose.yaml");
  writeFileSync(file, readFileSync(file, "utf8").replace("${EVALH_DATA}:/var/lib/postgresql", "${EVALH_DATA}:/elsewhere").replace(/^ +user:.*\n/m, ""));
  const dir = await prepareRun(config, { evaluation: "pg", grade: true, profiles: TEST_PROFILES });
  await executeRun(config, dir, { say: () => {}, ask: async () => null }, { host: localHost(), profiles: TEST_PROFILES });
  assert.match(runState(dir)!.reason!, /keeps \/var\/lib\/postgresql outside the run folder/);
  assert.deepEqual(left("evalh-pg-"), []);
});

// The process that starts the services and is then killed: this file, run with a folder.
if (process.env.EVALH_CRASH_DIR) {
  const dir = process.env.EVALH_CRASH_DIR;
  const config = loadConfig(dir, () => {});
  copyServices(config, ["postgres"], dir);
  const services = runServices(config, dir, "evalh-crash", ["postgres"], { log: () => {}, notify: () => {}, host: dockerServices(config) });
  await services.start();
  writeFileSync(join(dir, "ready"), services.network);
  setInterval(() => {}, 1000);
}

for (const by of ["evalh is killed", "evalh and its guard are killed"]) {
  test(`when ${by}, the services and the agent's container are removed`, { skip, timeout: 180000 }, async () => {
    const config = home();
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], { env: { ...process.env, EVALH_CRASH_DIR: config.home, EVALH_DOCKER_TESTS: "", NODE_TEST_CONTEXT: undefined }, stdio: "ignore" });
    while (!existsSync(join(config.home, "ready"))) await new Promise((done) => setTimeout(done, 100));
    const network = readFileSync(join(config.home, "ready"), "utf8");
    docker("run", "-d", "--name", `${network}-agent`, "--network", network, "--label", `${LABEL}=${network}`, "postgres:18", "sleep", "600");
    assert.equal(left(network).length, 3, "Postgres, the agent and the network");
    if (by.includes("guard")) execFileSync("pkill", ["-9", "-f", `guard.js ${network}`]);
    const gone = new Promise((done) => child.once("close", done));
    child.kill("SIGKILL");
    await gone;
    if (by.includes("guard")) {
      await new Promise((done) => setTimeout(done, 1000));
      assert.equal(left(network).length, 3, "nothing is left to clean up after it");
      // The next run with services does it.
      const host = dockerServices(config);
      await host.open(`evalh-next-${process.pid}`);
      await host.close(`evalh-next-${process.pid}`, true);
    } else {
      const until = Date.now() + 60000;
      while (left(network).length && Date.now() < until) await new Promise((done) => setTimeout(done, 200));
    }
    assert.deepEqual(left(network), []);
  });
}
