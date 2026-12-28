import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

// Guards for the pinned we:Digital Baileys build. They fail fast when a re-pin
// silently loses a property production depends on.
const baileysRoot = path.dirname(require.resolve('baileys/package.json'));
const lib = (file: string) => fs.readFileSync(path.join(baileysRoot, 'lib', file), 'utf8');

test('pinned Baileys loads from CommonJS, including its Rust core and libsignal 7', () => {
  const baileys = require('baileys');
  assert.equal(typeof baileys.makeWASocket, 'function');
  assert.equal(typeof baileys.decryptMessageAddon, 'function');
  // Neither package exports its package.json, so read the hoisted copies next to baileys.
  const installed = (name: string) =>
    JSON.parse(fs.readFileSync(path.join(baileysRoot, '..', name, 'package.json'), 'utf8'));
  assert.equal(typeof require('baileys-core'), 'object');
  assert.match(installed('baileys-core').version, /^0\.\d+\./);
  assert.match(installed('libsignal').version, /^7\./);
});

test('pinned Baileys is the we:Digital fork with group sender-key repair', () => {
  const pkg = require('baileys/package.json');
  assert.match(pkg.version, /^7\.\d+\.\d+-wdgtl\.\d+$/);
  assert.match(lib('Socket/messages-send.js'), /repairGroupSenderKeyDistribution/);
});

test('pinned Baileys sends group phash and recovers only on a real mismatch', () => {
  assert.match(lib('Socket/messages-send.js'), /groupParticipantHash\(/);
  assert.match(lib('Socket/messages-recv.js'), /participantHashAckAction\(/);
});

test('pinned Baileys drops spoofed self-only protocol messages (GHSA-qvv5-jq5g-4cgg)', () => {
  assert.match(lib('Utils/process-message.js'), /dropping spoofed self-only protocolMessage/);
});

test('pinned Baileys keeps the LID mapping cache bounded and timer-free', () => {
  // Baileys 7 has no migrated-session cache in Signal/libsignal.js any more.
  const source = lib('Signal/lid-mapping.js');
  assert.match(source, /max: 10000,\s*ttlAutopurge: false/);
  assert.doesNotMatch(source, /ttlAutopurge: true/);
});

test('pinned Baileys opens shared group history and keeps message secrets for edits', () => {
  assert.match(lib('Socket/messages-recv.js'), /importGroupHistoryBundle/);
  assert.match(lib('Utils/messages.js'), /messageSecret/);
});
