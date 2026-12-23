const fs = require('fs');
const x = fs.readFileSync(process.argv[2], 'utf8');
const t = [...x.matchAll(/text="([^"]{2,100})"/g)].map((m) => m[1]);
console.log([...new Set(t)].join('\n'));
