// Where the optional Kynes map is, asked of Docker (issue #1870). The page it serves runs with the Console's origin, so what
// answers must be the container of the exact image the operator pinned and nothing else. A port on this host's loopback cannot
// tell: when the container is down any local program can take the port. So no port is published, and the Console (which uses the
// host's network) goes to the container's own address on its own Docker network, and only while Docker says that the container
// runs and was made from that digest. Anything else, Docker not answering included, is no map.
import { execFile } from "node:child_process";
import { isIPv4 } from "node:net";

export const KYNES_CONTAINER = "dune-kynes-map"; // container_name and network name in docker-compose.kynes-map.yml
const KYNES_PORT = 3102; // the image's own
// Never .Config.Env: it is not needed, and it is where a container's secrets would be.
const FORMAT = '{"running":{{json .State.Running}},"image":{{json .Config.Image}},"networks":{{json .NetworkSettings.Networks}}}';

const FORGET_MS = 1000;

const execDocker = (file, args) => new Promise((resolve, reject) => {
  execFile(file, args, { timeout: 5000, maxBuffer: 256 * 1024 }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
});

export function createKynesMapLocator({
  image = process.env.DUNE_KYNES_IMAGE,
  sha256 = process.env.DUNE_KYNES_IMAGE_SHA256,
  run = execDocker,
  ttlMs = 10_000,
  now = Date.now
} = {}) {
  const wanted = image && /^[0-9a-f]{64}$/.test(sha256 || "") ? `${image}@sha256:${sha256}` : "";
  let asked = null; // { at, answer, open }: one question for all requests of the next ttlMs
  let forgotten = null; // when the last answer was dropped

  async function ask() {
    try {
      const found = JSON.parse(await run("docker", ["inspect", "--type", "container", "--format", FORMAT, KYNES_CONTAINER]));
      const host = found.networks?.[KYNES_CONTAINER]?.IPAddress;
      return found.running === true && found.image === wanted && isIPv4(host) ? { host, port: KYNES_PORT } : null;
    } catch {
      return null;
    }
  }

  return {
    async locate() {
      if (!wanted) return null;
      const time = now();
      if (!asked || time - asked.at >= ttlMs || time < asked.at) {
        const question = { at: time, answer: ask(), open: true };
        question.answer.then(() => { question.open = false; });
        asked = question;
      }
      return asked.answer;
    },
    // After a connection that failed: the container may have been made again, at another address. Many can fail at once, so a
    // question still open is kept, and an answer is dropped once a second at most.
    forget() {
      const time = now();
      if (!asked || asked.open || (forgotten !== null && time >= forgotten && time - forgotten < FORGET_MS)) return;
      forgotten = time;
      asked = null;
    }
  };
}
