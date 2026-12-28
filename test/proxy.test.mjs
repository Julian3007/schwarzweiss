import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clientAddress } from '../server/proxy.mjs';

const req = (remote, headers = {}) => ({ socket: { remoteAddress: remote }, headers });

test('headers from an untrusted caller are ignored', () => {
  assert.equal(clientAddress(req('203.0.113.5', { 'x-forwarded-for': '1.2.3.4' }), ['172.18.0.0/16']), '203.0.113.5');
});

test('a trusted proxy passes on the client address', () => {
  assert.equal(clientAddress(req('::ffff:172.18.0.3', { 'x-forwarded-for': '9.9.9.9, 1.2.3.4' }), ['172.18.0.0/16']), '1.2.3.4');
  assert.equal(clientAddress(req('172.18.0.3', { 'x-real-ip': '5.6.7.8' }), ['172.18.0.0/16']), '5.6.7.8');
});
