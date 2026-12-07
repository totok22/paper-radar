// The installed downloader also serves interactive agents. In the unattended
// console every publisher verification wall must return control to the user.
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const verificationModule = pathToFileURL(join(dirname(process.argv[1]), 'lib/anti-bot.mjs')).href;
registerHooks({
  load(url, context, nextLoad) {
    if (url !== verificationModule) return nextLoad(url, context);
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export async function handleVerification() { return { attempted: false, passed: false }; }',
    };
  },
});
