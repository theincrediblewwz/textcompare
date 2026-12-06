import { startService } from './service.mjs';
import { bonjour } from './bonjour.mjs';

try {
  const { url, server } = await startService({ discovery: bonjour() });
  console.log(`文本对比  ${url}`);
  if (server) {
    const close = () => server.close();
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
