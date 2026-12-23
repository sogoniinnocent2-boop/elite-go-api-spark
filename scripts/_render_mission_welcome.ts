import fs from 'fs';
import path from 'path';
import {
  passengerWelcomeText, driverWelcomeText, welcomeHtml, welcomeSubject,
  generatePassengerGuidePdf, generateDriverDiscGuidePdf
} from './src/services/welcomeEmailService';

const ev = process.argv[2];
async function main() {
  const jobs = [
    { email: 'sogoniinnocent2@gmail.com', name: 'Onthatile Sogoni', audience: 'PASSENGER' as const, base: 'welcome_passenger_onthatile' },
    { email: 'theelitecrew911@gmail.com', name: 'Innocent Sogoni', audience: 'DRIVER' as const, base: 'welcome_driver_innocent' },
  ];
  for (const r of jobs) {
    const text = r.audience === 'PASSENGER' ? passengerWelcomeText(r.name) : driverWelcomeText(r.name);
    const html = welcomeHtml(text, r.audience);
    fs.writeFileSync(path.join(ev, r.base + '.html'), html);
    fs.writeFileSync(path.join(ev, r.base + '.txt'), text);
    const pdf = r.audience === 'PASSENGER' ? await generatePassengerGuidePdf() : await generateDriverDiscGuidePdf();
    fs.writeFileSync(path.join(ev, r.base + '_guide.pdf'), pdf);
    console.log('WROTE', r.base, welcomeSubject(r.audience), pdf.length);
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
