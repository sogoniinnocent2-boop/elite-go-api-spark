const fs = require('fs');
const path = process.argv[2];
const s = fs.readFileSync(path, 'utf8');
const emails = [...s.matchAll(/[a-z0-9._+-]+@elitego\.test/gi)].map((x) => x[0]);
const uids = [...s.matchAll(/userId\\":\\"([A-Za-z0-9]{20,})\\"/g)].map((x) => x[1]);
const uids2 = [...s.matchAll(/"user_id":"([A-Za-z0-9]{20,})"/g)].map((x) => x[1]);
console.log(JSON.stringify({ emails: [...new Set(emails)], uids: [...new Set([...uids, ...uids2])] }, null, 2));
