const fs = require('fs');
const xml = fs.readFileSync(process.argv[2], 'utf8');
const needle = (process.argv[3] || 'online').toLowerCase();
const re = /<(?:node)[^>]*?(?:content-desc|text)="([^"]*)"[^>]*?bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"[^>]*\/?>/g;
let m;
const hits = [];
while ((m = re.exec(xml))) {
  const label = m[1];
  if (label.toLowerCase().includes(needle)) {
    const x1 = +m[2],
      y1 = +m[3],
      x2 = +m[4],
      y2 = +m[5];
    hits.push({ label, x: Math.floor((x1 + x2) / 2), y: Math.floor((y1 + y2) / 2), bounds: [x1, y1, x2, y2] });
  }
}
// also reverse attribute order
const re2 =
  /<(?:node)[^>]*?bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"[^>]*?(?:content-desc|text)="([^"]*)"[^>]*\/?>/g;
while ((m = re2.exec(xml))) {
  const label = m[5];
  if (label.toLowerCase().includes(needle)) {
    const x1 = +m[1],
      y1 = +m[2],
      x2 = +m[3],
      y2 = +m[4];
    hits.push({ label, x: Math.floor((x1 + x2) / 2), y: Math.floor((y1 + y2) / 2), bounds: [x1, y1, x2, y2] });
  }
}
console.log(JSON.stringify(hits.slice(0, 20), null, 2));
