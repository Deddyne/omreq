// Count new TCP connections the server sees during c=N load, per engine.
import { dependency, startServer, wreqDir } from './local.mjs';

const api = await import(new URL('../../packages/omreq/dist/index.mjs', import.meta.url).href);
const wreq = await import(dependency('wreq-js', wreqDir()).url);
const server = await startServer();
const { info } = server;
const conns = async () => (await server.stats()).connections;
try {
  const conc = Number(process.argv[2] ?? 20);
  const om = api.createClient();
  const wq = await wreq.createSession();
  const engines = {
    omreq: async (u) => {
      const r = await om.get(u);
      await r.bytes();
      await r.dispose();
    },
    'wreq-js': async (u) => {
      await (await wq.fetch(u)).arrayBuffer();
    },
  };
  for (const [name, fn] of Object.entries(engines)) {
    const c0 = await conns();

    let n = 0;
    let err = null;
    const end = Date.now() + 2000;
    await Promise.all(
      Array.from({ length: conc }, async () => {
        while (Date.now() < end && !err) {
          try {
            await fn(`${info.plain}/small`);
            n++;
          } catch (e) {
            err = `${e.code}: ${e.message}`;
          }
        }
      }),
    );
    const c1 = await conns();
    console.log(
      JSON.stringify({
        engine: name,
        concurrency: conc,
        requests: n,
        newConnections: c1 - c0,
        connectionsPer1kRequests: Math.round(((c1 - c0) / n) * 1000),

        firstError: err,
      }),
    );
  }
  await om.close();
  await wq.close();
} finally {
  await server.close();
}
