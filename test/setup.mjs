// Loaded before every test file (see the "test" script in package.json).
// Keep secrets in memory so tests never write to the developer's real Keychain / libsecret / DPAPI
// and behave the same on macOS, Linux, and Windows CI. Set SIDEKICK_TEST_REAL_KEYCHAIN=1 to exercise
// the OS credential store instead.
if (process.env.SIDEKICK_TEST_REAL_KEYCHAIN !== '1') {
  process.env.SIDEKICK_SECRET_STORE = 'memory';
}
