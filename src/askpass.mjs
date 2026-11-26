#!/usr/bin/env node
import { getKeychainSecret } from './shared.mjs';

const prompt = process.argv[2] || '';
const service = process.env.SIDEKICK_KEYCHAIN_SERVICE || '';
const account = process.env.SIDEKICK_KEYCHAIN_ACCOUNT || '';
const expectedHost = (process.env.SIDEKICK_ASKPASS_HOST || '').trim().toLowerCase();
const requireHostMatch = process.env.SIDEKICK_ASKPASS_REQUIRE_HOST_MATCH === '1';

// Only answer login password prompts; never answer host-key or key-passphrase prompts
if (!service || !account || !/password/i.test(prompt) || /passphrase/i.test(prompt)) {
  process.exit(1);
}

// When ProxyJump is configured, never hand the target host's password to a jump bastion
if (requireHostMatch && expectedHost && !prompt.toLowerCase().includes(expectedHost)) {
  process.exit(1);
}

const secret = getKeychainSecret(service, account);
if (secret === null) {
  process.exit(1);
}
process.stdout.write(`${secret}\n`);
