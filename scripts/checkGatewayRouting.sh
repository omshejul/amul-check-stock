#!/bin/sh
# Run on the gateway host before changing images. No production data or network.
set -eu
docker run --rm -i --network none --entrypoint node "${1:?provide an Evolution API image}" --input-type=module <<'JS'
import { LIDMappingStore } from './node_modules/baileys/lib/Signal/lid-mapping.js';
import assert from 'node:assert/strict';
const store = new LIDMappingStore({ get: async () => ({ '10000000000': '20000000000' }) },
  { trace() {}, debug() {}, warn() {} });
const devices = ['10000000000@s.whatsapp.net', '10000000000:17@s.whatsapp.net', '10000000000:99@hosted'];
const routes = await store.getLIDsForPNs(devices);
const expected = ['20000000000@lid', '20000000000:17@lid', '20000000000:99@hosted.lid'];
for (const [index, lid] of expected.entries()) {
  assert.ok(routes.some(row => row.pn === devices[index] && row.lid === lid), 'Missing route for ' + devices[index]);
}
console.log('Primary, linked and hosted device routing passed.');
JS
