const fs = require('node:fs');
const path = require('node:path');

const pincodes = new Set(fs.readFileSync(path.join(__dirname, 'indiaPostPincodes.txt'), 'utf8').trim().split('\n'));

module.exports = { isListedPincode: (pincode) => pincodes.has(String(pincode)) };
