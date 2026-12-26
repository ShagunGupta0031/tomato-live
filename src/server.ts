import { config } from './config';
import { app } from './app';
import { migrate } from './db';
import { startWorker } from './worker/dispatch';

async function main() {
  await migrate(); // creates tables if they do not exist
  startWorker();
  app.listen(config.port, () => console.log(`Server running on http://localhost:${config.port}`));
}

main().catch((e) => { console.error(e); process.exit(1); });
