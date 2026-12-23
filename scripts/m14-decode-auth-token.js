const fs = require('fs');
const s = fs.readFileSync(process.argv[2], 'utf8');
const m = s.match(/eyJfQXV0aEVtdWxhdG9yUmVmcmVzaFRva2Vu[A-Za-z0-9+/=]+/);
if (!m) {
  console.error('no refresh token');
  process.exit(1);
}
const json = Buffer.from(m[0], 'base64').toString('utf8');
const parsed = JSON.parse(json);
console.log(JSON.stringify({ localId: parsed.localId, provider: parsed.provider, projectId: parsed.projectId }));
