// The services' guard: node guard.js <id> [<folder>]. evalh starts one beside each set of services
// and holds its stdin open. When evalh is gone, however it ended, stdin closes and the guard removes
// the services (and the agent's container on their network), then the folder. See services.ts.
import { rmSync } from "node:fs";
import { removeById } from "./services.ts";

const [id, folder] = process.argv.slice(2);
process.stdin.resume();
process.stdin.on("close", async () => {
  // More than once: a docker command evalh had running may still finish creating something.
  for (let round = 0; round < 4; round++) {
    if (round) await new Promise((done) => setTimeout(done, 5000));
    await removeById(id).catch(() => {});
  }
  if (folder) rmSync(folder, { recursive: true, force: true });
});
