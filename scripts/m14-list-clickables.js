const fs = require('fs');
const xml = fs.readFileSync(process.argv[2], 'utf8');
const parts = xml.split('<node ');
const hits = [];
for (const p of parts) {
  if (!p.includes('clickable="true"')) continue;
  const t = (p.match(/text="([^"]*)"/) || [])[1];
  const d = (p.match(/content-desc="([^"]*)"/) || [])[1];
  const b = p.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
  if (!b) continue;
  hits.push({
    t: t || null,
    d: d || null,
    x: (+b[1] + +b[3]) >> 1,
    y: (+b[2] + +b[4]) >> 1,
  });
}
console.log(JSON.stringify(hits.slice(0, 100), null, 2));
