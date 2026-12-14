// Use the host's runner and cleanup registry, not a source checkout's separate SDK.
const { ExtensionRunner } = require('@earendil-works/pi-coding-agent');
const { registerSessionResourceCleanup } = require('@earendil-works/pi-ai');
const providerProxy = require('./extension.js').default;

module.exports = pi => providerProxy(pi, ExtensionRunner, registerSessionResourceCleanup);
