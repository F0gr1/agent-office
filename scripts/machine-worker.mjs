import { workerReply } from '../lib/machine-worker.mjs';

const controller = new AbortController();
for (const event of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(event, () => controller.abort());
try {
  let body = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    body += chunk;
    if (body.length > 750000) throw Error();
  }
  const reply = await workerReply(JSON.parse(body), controller.signal);
  process.stdout.write(JSON.stringify(reply) + '\n');
} catch {
  process.exitCode = 1;
}
