import { findOpenSSL } from '../fixtures/openssl.mjs';

const { path, version } = findOpenSSL();
console.log(`TLS fixtures use ${version} (${path})`);
