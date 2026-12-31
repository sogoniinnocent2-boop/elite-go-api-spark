/**
 * Registration welcome emails (transactional, not marketing) with branded PDF guides.
 * Sent once per account (idempotency key per role + uid) and never blocks registration.
 */
import PDFDocument from 'pdfkit';
import { renderBrandedEmailHtml } from '../documents/emailLayout';
import { pdfLogoPath } from '../documents/brandConfig';
import { stampFooters } from '../documents/pdfBranding';
import { admin, db } from '../config/firebase';
import {
  BRAND,
  approvedCompanyStampPath,
  approvedFounderSignaturePath,
  founderSignatureLines,
  supportEmail,
  supportPhone,
} from './brandAssets';
import {
  EmailAttachment,
  EmailMessage,
  EmailProvider,
  emailDeliveryLogFor,
  sendEmailWithRetry,
} from './emailService';

export type WelcomeAudience = 'PASSENGER' | 'DRIVER' | 'TAXI_DRIVER' | 'FLEET_OWNER';

export const PASSENGER_GUIDE_VERSION = 'Passenger Guide v1.0 · December 2026';
export const DRIVER_DISC_GUIDE_VERSION = 'Driver Operating Disc Guide v1.0 · December 2026';
export const TAXI_DRIVER_GUIDE_VERSION = 'Individual Taxi Onboarding v1.0 · December 2026';
export const FLEET_OWNER_GUIDE_VERSION = 'Fleet Owner Onboarding v1.0 · December 2026';

const GREEN = '#16C995';
const INK = '#0D1712';
const MUTED = '#5B6B62';

export function welcomeSubject(audience: WelcomeAudience): string {
  switch (audience) {
    case 'PASSENGER':
      return 'Welcome to Elite Go | Your Journey Starts Here';
    case 'TAXI_DRIVER':
      return 'Welcome to Elite Taxi | Individual Operator Application Received';
    case 'FLEET_OWNER':
      return 'Welcome to Elite Taxi | Fleet Application Received';
    case 'DRIVER':
    default:
      return 'Welcome to the Elite Go Driver Community';
  }
}

function greetingName(name: string | null | undefined, audience: WelcomeAudience): string {
  const first = String(name || '').trim().split(/\s+/)[0];
  if (first) return first;
  if (audience === 'PASSENGER') return 'Passenger';
  if (audience === 'FLEET_OWNER') return 'Fleet Owner';
  if (audience === 'TAXI_DRIVER') return 'Taxi Operator';
  return 'Driver';
}

/** Approved founder signature (identical for every audience). */
function signatureLines(): string[] {
  return founderSignatureLines();
}

function supportLine(): string {
  const phone = supportPhone();
  return phone ? `Support: ${supportEmail()} · ${phone}` : `Support: ${supportEmail()}`;
}

export function passengerWelcomeText(name?: string | null): string {
  return [
    `Dear ${greetingName(name, 'PASSENGER')},`,
    '',
    'Welcome to Elite Go!',
    '',
    `I am ${BRAND.founderName}, Founder of ${BRAND.company}, the company behind Elite Go.`,
    '',
    'Thank you for registering your account and becoming part of our growing community.',
    '',
    'At Elite Go, we believe every journey deserves comfort, safety, convenience, and excellence.',
    '',
    'Our mission is to make transportation more accessible, reliable, and professional while creating meaningful opportunities for drivers and transport operators.',
    '',
    'With your Elite Go account, you can:',
    '- Request rides conveniently.',
    '- Track your driver in real time.',
    '- Choose from available transportation services.',
    '- Schedule trips.',
    '- Share rides.',
    '- Access courier services where available.',
    '- View your trip history.',
    '- Rate and review your driver.',
    '- Receive important trip notifications.',
    '',
    'Your safety and satisfaction remain our priorities.',
    '',
    'We encourage you to:',
    '- Keep your profile information accurate.',
    '- Confirm your pickup location before requesting a trip.',
    "- Verify your driver's identity and vehicle details.",
    '- Never share your trip PIN with anyone except your assigned driver.',
    '- Use the in-app safety features whenever necessary.',
    '',
    'Attached to this email is your official Elite Go Passenger Guide in PDF format.',
    '',
    'The guide contains instructions on using the application, requesting trips, tracking drivers, payments, safety features, cancellations, and customer support.',
    '',
    'We look forward to serving you.',
    '',
    'Welcome to Elite Go.',
    '',
    BRAND.passengerTagline,
    '',
    ...signatureLines(),
    '',
    supportLine(),
  ].join('\n');
}

export function driverWelcomeText(name?: string | null): string {
  return [
    `Dear ${greetingName(name, 'DRIVER')},`,
    '',
    'Welcome to Elite Go!',
    '',
    `I am ${BRAND.founderName}, Founder of ${BRAND.company}.`,
    '',
    'Thank you for registering as a driver with Elite Go.',
    '',
    'You are joining a platform designed to create opportunities for professional drivers while providing passengers with safe, comfortable, and reliable transportation.',
    '',
    'At Elite Go, we believe our drivers are the foundation of our success.',
    '',
    'We are committed to promoting:',
    '- Fair earning opportunities.',
    '- Professional conduct.',
    '- Passenger safety.',
    '- Transparent trip information.',
    '- Respectful treatment.',
    '- Reliable support.',
    '- A premium transport experience.',
    '',
    'Your next steps:',
    '1. Complete your driver profile.',
    '2. Upload your required documents.',
    "3. Upload your driver's licence.",
    '4. Upload your professional driving permit where applicable.',
    '5. Upload your vehicle registration and required vehicle documents.',
    '6. Upload clear vehicle photographs.',
    '7. Upload your driver selfie.',
    '8. Complete identity verification.',
    '9. Wait for document approval.',
    '10. Activate your account after approval.',
    '',
    'Please remember that registering does not automatically authorize you to transport passengers.',
    '',
    'Your account must satisfy the relevant verification requirements.',
    '',
    'Attached is your Elite Go Driver Operating Disc Guide.',
    '',
    'The guide explains how to print, cut, display, and use the Elite Go operating disc. Your official, numbered disc is issued in the app after your account is approved.',
    '',
    BRAND.driverTagline,
    '',
    ...signatureLines(),
    '',
    supportLine(),
  ].join('\n');
}

export function taxiDriverWelcomeText(name?: string | null): string {
  return [
    `Dear ${greetingName(name, 'TAXI_DRIVER')},`,
    '',
    'Welcome to Elite Taxi (Individual Operator).',
    '',
    `I am ${BRAND.founderName}, Founder of ${BRAND.company}.`,
    '',
    'Thank you for submitting your Individual Taxi Driver application.',
    '',
    'Your application has been recorded for review. Registration is not approval.',
    '',
    'Approved commercial membership for an independent taxi operator is R380 per month once payment and verification gates are satisfied. Membership is not activated merely by submitting this form.',
    '',
    'Your next steps:',
    '1. Keep your licence, PrDP and operating permit documents current.',
    '2. Complete Taxi Scan / Fresh Taxi inspection when requested.',
    '3. Await document and membership review.',
    '4. Do not carry Elite Taxi passengers until your account is authorised.',
    '',
    'Shared or unverified phone numbers do not grant ownership of another person\'s identity.',
    '',
    ...signatureLines(),
    '',
    supportLine(),
  ].join('\n');
}

export function fleetOwnerWelcomeText(name?: string | null): string {
  return [
    `Dear ${greetingName(name, 'FLEET_OWNER')},`,
    '',
    'Welcome to Elite Taxi (Fleet).',
    '',
    `I am ${BRAND.founderName}, Founder of ${BRAND.company}.`,
    '',
    'Thank you for submitting your Fleet Owner application.',
    '',
    'Your fleet application has been recorded for review. It does not approve vehicles or drivers.',
    '',
    'Approved commercial membership is R210 per vehicle per month once vehicles are registered and payment gates are satisfied. An empty fleet is not charged for vehicles that do not exist.',
    '',
    'After verification you will:',
    '1. Register each taxi under the fleet.',
    '2. Complete Taxi Scan for each vehicle.',
    '3. Invite drivers with their own Elite Taxi sign-in.',
    '',
    'A fleet owner is not automatically an authorised driver.',
    '',
    ...signatureLines(),
    '',
    supportLine(),
  ].join('\n');
}

/** Plain-text body rendered in the shared branded layout; every line is escaped. */
export function welcomeHtml(text: string, audience: WelcomeAudience): string {
  const heading =
    audience === 'PASSENGER'
      ? 'Your journey starts here'
      : audience === 'TAXI_DRIVER'
        ? 'Individual taxi application received'
        : audience === 'FLEET_OWNER'
          ? 'Fleet application received'
          : 'Welcome to the driver community';
  return renderBrandedEmailHtml({ heading, bodyText: text, category: 'TRANSACTIONAL', preheader: 'Welcome to Elite Go' });
}

type Doc = InstanceType<typeof PDFDocument>;

function renderPdf(draw: (doc: Doc) => void, guideRef = 'EG-GUIDE'): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', bufferPages: true, margins: { top: 50, left: 50, right: 50, bottom: 80 }, info: { Title: 'Elite Go guide', Author: BRAND.company, Creator: 'Elite Go' }, lang: 'en-ZA' });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    draw(doc);
    stampFooters(doc, { reference: guideRef, version: 1, issuedAtMs: Date.now(), confidentiality: 'Elite Go guide. For information only; it is not a contract or a government document.' });
    doc.end();
  });
}

function header(doc: Doc, title: string, version: string) {
  doc.rect(0, 0, 595, 96).fill(INK);
  const logo = pdfLogoPath();
  if (logo) {
    try {
      doc.image(logo, 50, 18, { width: 60, height: 60 });
    } catch {
      /* unreadable logo: text header only */
    }
  }
  const x = logo ? 122 : 50;
  doc.fillColor(GREEN).font('Helvetica-Bold').fontSize(22).text('ELITE GO', x, 26);
  doc.fillColor('#A7B8AE').font('Helvetica').fontSize(9).text(BRAND.company.toUpperCase(), x, 52);
  doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(12).text(title, x, 66);
  doc.fillColor(MUTED).font('Helvetica').fontSize(8).text(version, 50, 104, { align: 'right', width: 495 });
  doc.y = 124;
}

function section(doc: Doc, title: string, lines: string[]) {
  if (doc.y > 700) doc.addPage();
  doc.moveDown(0.4);
  doc.fillColor(GREEN).font('Helvetica-Bold').fontSize(12).text(title, 50);
  doc.moveDown(0.25);
  doc.fillColor(INK).font('Helvetica').fontSize(9.5);
  for (const line of lines) {
    doc.text(line.startsWith('- ') ? `•  ${line.slice(2)}` : line, 58, doc.y, { width: 480, lineGap: 1 });
  }
}

function signOff(doc: Doc, tagline: string) {
  if (doc.y > 662) doc.addPage();
  doc.moveDown(0.8);
  const top = doc.y;
  const signature = approvedFounderSignaturePath();
  if (signature) {
    try {
      doc.image(signature, 50, top, { height: 42 });
      doc.y = top + 46;
    } catch {
      doc.y = top;
    }
  }
  doc.fillColor(INK).font('Helvetica-Bold').fontSize(10).text(BRAND.founderName, 50);
  doc.font('Helvetica').fontSize(9).fillColor(MUTED).text(`${BRAND.founderTitle} — ${BRAND.company}`, 50);
  doc.fillColor(GREEN).font('Helvetica-Bold').fontSize(9).text(tagline, 50);
  const stamp = approvedCompanyStampPath();
  if (stamp) {
    try {
      doc.image(stamp, 430, top, { width: 110 });
      doc.fillColor(MUTED).font('Helvetica').fontSize(6.5).text('Elite Go company stamp. Not a government or regulatory approval.', 405, top + 114, { width: 140, align: 'right' });
    } catch {
      /* unreadable stamp file: omit rather than imitate */
    }
  }
  doc.moveDown(0.8);
  doc.fillColor(MUTED).font('Helvetica').fontSize(8).text(`${BRAND.shortMark} · ${supportLine()}`, 50);
}

export function generatePassengerGuidePdf(): Promise<Buffer> {
  return renderPdf((doc) => {
    header(doc, 'Passenger Guide', PASSENGER_GUIDE_VERSION);
    section(doc, 'Getting started', [
      'Sign in with the email and password you registered with. Keep your profile name and phone number accurate so your driver can find you.',
      'Allow location access so the map can show where you are. You can still type an address if you prefer not to share location.',
    ]);
    section(doc, 'Requesting a trip', [
      '- Tap "Where to?" and choose your destination by searching, picking a saved place or tapping the map.',
      '- Check the pickup pin. Move it to the exact spot where you are waiting before you request.',
      '- Choose a ride option. The fare shown is calculated by Elite Go before you confirm.',
      '- Tap request once. The app shows when Elite Go is finding a driver.',
    ]);
    section(doc, 'Tracking your driver', [
      "When a driver accepts you will see their name, photo, rating, vehicle and registration. The map shows the driver's live position and the estimated arrival time.",
      'If the driver location is delayed, the app says so instead of guessing.',
    ]);
    section(doc, 'Your pickup PIN', [
      'Your 4-digit pickup PIN appears once your driver has arrived. Check the vehicle and registration first, then give the PIN only to that driver. The trip starts only after the correct PIN is entered.',
      'Never share your PIN with anyone else, and never send it in chat before you are at the vehicle.',
    ]);
    section(doc, 'Waiting time', [
      'After your driver has arrived, a short free waiting period applies. If you need longer, waiting time may be charged at the rate shown in the app during the trip.',
    ]);
    section(doc, 'Payments', [
      'Cash is always available. Other payment methods appear in the app only where they are active. Elite Go never asks for your card details by email, chat or phone.',
      'Your receipt and fare breakdown are in Activity after each trip.',
    ]);
    section(doc, 'Cancellations', [
      'You can cancel from the trip screen. Any cancellation terms that apply are shown in the app before you confirm the cancellation.',
    ]);
    section(doc, 'Safety', [
      '- Confirm the driver, vehicle and registration match the app before getting in.',
      '- Share your live trip with someone you trust from the trip screen.',
      '- Use the Safety Centre for emergency help and to report an incident.',
      '- Wear your seatbelt and sit where you feel safe.',
    ]);
    section(doc, 'Customer support', [
      `Open Profile → Help & Support in the app, or contact ${supportEmail()}${supportPhone() ? ` / ${supportPhone()}` : ''}. Include your trip reference (for example EG-1A2B3C4D) so we can help faster.`,
    ]);
    signOff(doc, BRAND.passengerTagline);
  }, 'EG-GUIDE-PASSENGER-V1.0');
}

/** Specimen disc: printable artwork with no disc number. The numbered disc is issued after approval. */
function specimenDisc(doc: Doc, cx: number, cy: number) {
  const r = 128; // ~90 mm diameter at 72 pt/in
  doc.save();
  doc.lineWidth(1).strokeColor('#9AA5A0').dash(5, { space: 4 }).circle(cx, cy, r + 10).stroke().undash();
  doc.circle(cx, cy, r).fill(INK);
  doc.lineWidth(6).strokeColor(GREEN).circle(cx, cy, r - 6).stroke();
  doc.lineWidth(1).strokeColor('#D6B56D').circle(cx, cy, r - 16).stroke();
  doc.fillColor(GREEN).font('Helvetica-Bold').fontSize(26).text('ELITE GO', cx - r, cy - 62, { width: r * 2, align: 'center' });
  doc.fillColor('#A7B8AE').font('Helvetica').fontSize(8).text(BRAND.company.toUpperCase(), cx - r, cy - 32, { width: r * 2, align: 'center' });
  doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(11).text('REGISTERED DRIVER', cx - r, cy - 12, { width: r * 2, align: 'center' });
  doc.fillColor('#D6B56D').font('Helvetica-Bold').fontSize(14).text('SPECIMEN', cx - r, cy + 10, { width: r * 2, align: 'center' });
  doc.fillColor('#A7B8AE').font('Helvetica').fontSize(7).text('Not valid for operation', cx - r, cy + 30, { width: r * 2, align: 'center' });
  doc.fillColor('#A7B8AE').font('Helvetica').fontSize(7).text('Disc no. · driver · vehicle · expiry', cx - r, cy + 46, { width: r * 2, align: 'center' });
  doc.fillColor(GREEN).font('Helvetica-Bold').fontSize(8).text(BRAND.shortMark, cx - r, cy + 70, { width: r * 2, align: 'center' });
  doc.restore();
  doc.fillColor(MUTED).font('Helvetica').fontSize(8).text('✂  Cut along the dashed line', cx - r, cy + r + 16, { width: r * 2, align: 'center' });
}

export function generateDriverDiscGuidePdf(): Promise<Buffer> {
  return renderPdf((doc) => {
    header(doc, 'Driver Operating Disc Guide', DRIVER_DISC_GUIDE_VERSION);
    section(doc, 'About your operating disc', [
      'The Elite Go operating disc identifies your approved vehicle to passengers. Your official disc carries your disc number, name, vehicle registration and expiry, and is issued in the app (Account → Operating disc) only after your documents and vehicle are approved.',
      'The disc below is a specimen so you can see the layout and practise printing. It is not valid for operation.',
      'The disc is an Elite Go identification aid. It is not a licence or operating permit and does not replace any legal requirement that applies to you or your vehicle.',
    ]);
    specimenDisc(doc, 297, doc.y + 160);
    doc.y += 330;
    section(doc, 'Printing', [
      '- Download the official disc PDF from the app once approved.',
      '- Print on A4 at 100% / "Actual size" (do not use "Fit to page"), in colour.',
      '- Use thick paper or card (200 gsm or heavier) so the disc stays flat.',
      '- Check the printed circle measures about 90 mm across.',
    ]);
    section(doc, 'Cutting', [
      '- Cut slowly along the dashed outer line with sharp scissors or a craft knife on a cutting mat.',
      '- Keep the coloured ring intact; do not trim into the text.',
      '- Optional: laminate or place in a clear disc holder to protect it from sun and moisture.',
    ]);
    section(doc, 'Displaying the disc in your vehicle', [
      "- Display it where passengers can see it from outside, for example the lower passenger-side corner of the windscreen, without blocking the driver's view.",
      '- Follow any applicable traffic and vehicle-display rules where you operate.',
      '- Only display a current disc for the vehicle it was issued to. Remove it if your account or vehicle is suspended, or when the disc expires.',
      '- Passengers can check your disc in the app; a disc alone is never proof of approval.',
    ]);
    section(doc, 'Driver conduct', [
      '- Be courteous, punctual and professional with every passenger.',
      '- Start a trip only after verifying the passenger\'s pickup PIN.',
      '- Follow the route and pricing shown in the app; never ask for extra cash outside the app.',
      '- Keep your vehicle clean, roadworthy and as described in your profile.',
    ]);
    section(doc, 'Safety requirements', [
      '- Obey all road laws and speed limits; never use your phone by hand while driving.',
      '- Never drive while tired or impaired. Rest when the app tells you to.',
      '- Do not let anyone else drive under your account.',
      '- Report any incident through the Safety Centre straight away.',
    ]);
    signOff(doc, BRAND.driverTagline);
  }, 'EG-GUIDE-DRIVER-DISC-V1.0');
}

export interface WelcomeRecipient {
  uid: string;
  email: string | null;
  name: string | null;
}

export function welcomeIdempotencyKey(audience: WelcomeAudience, uid: string): string {
  return `WELCOME-${audience}-${uid}`;
}

export async function buildWelcomeMessage(
  audience: WelcomeAudience,
  recipient: WelcomeRecipient
): Promise<EmailMessage | null> {
  const to = String(recipient.email || '').trim();
  if (!to || !to.includes('@')) return null;
  const text =
    audience === 'PASSENGER'
      ? passengerWelcomeText(recipient.name)
      : audience === 'TAXI_DRIVER'
        ? taxiDriverWelcomeText(recipient.name)
        : audience === 'FLEET_OWNER'
          ? fleetOwnerWelcomeText(recipient.name)
          : driverWelcomeText(recipient.name);
  const attachment: EmailAttachment =
    audience === 'PASSENGER'
      ? { filename: 'Elite-Go-Passenger-Guide.pdf', contentType: 'application/pdf', content: await generatePassengerGuidePdf() }
      : audience === 'TAXI_DRIVER' || audience === 'FLEET_OWNER'
        ? {
            filename:
              audience === 'TAXI_DRIVER' ? 'Elite-Go-Individual-Taxi-Onboarding.pdf' : 'Elite-Go-Fleet-Owner-Onboarding.pdf',
            contentType: 'application/pdf',
            content: await generateTaxiAudienceGuidePdf(audience),
          }
        : { filename: 'Elite-Go-Driver-Operating-Disc-Guide.pdf', contentType: 'application/pdf', content: await generateDriverDiscGuidePdf() };
  return {
    to,
    subject: welcomeSubject(audience),
    textBody: text,
    htmlBody: welcomeHtml(text, audience),
    attachments: [attachment],
    idempotencyKey: welcomeIdempotencyKey(audience, recipient.uid),
    metadata: { category: 'TRANSACTIONAL_WELCOME', audience, uid: recipient.uid },
  };
}

export function generateTaxiAudienceGuidePdf(audience: 'TAXI_DRIVER' | 'FLEET_OWNER'): Promise<Buffer> {
  const isFleet = audience === 'FLEET_OWNER';
  return renderPdf((doc) => {
    header(
      doc,
      isFleet ? 'Fleet Owner Onboarding' : 'Individual Taxi Onboarding',
      isFleet ? FLEET_OWNER_GUIDE_VERSION : TAXI_DRIVER_GUIDE_VERSION
    );
    section(doc, 'What your submission means', [
      'Submitting an application records your details for review. It is not approval to operate.',
      isFleet
        ? 'Fleet membership is priced at R210 per vehicle per month once vehicles exist and payment gates are satisfied.'
        : 'Independent taxi membership is priced at R380 per month once payment and verification gates are satisfied.',
    ]);
    section(doc, 'Next steps', [
      isFleet
        ? 'Register vehicles, complete Taxi Scan per vehicle, then invite drivers with their own sign-in.'
        : 'Keep licence, PrDP and permit documents ready. Complete Taxi Scan when requested. Wait for review.',
      'Do not invent vehicles or mark membership paid without a real payment recording path.',
    ]);
    signOff(doc, isFleet ? 'Built for fleet excellence.' : 'Built for professional taxi operators.');
  }, isFleet ? 'EG-GUIDE-FLEET-V1.0' : 'EG-GUIDE-TAXI-V1.0');
}

async function resolveRecipient(uid: string): Promise<WelcomeRecipient> {
  let email: string | null = null;
  let name: string | null = null;
  try {
    const user = await admin.auth().getUser(uid);
    email = user.email ?? null;
    name = user.displayName ?? null;
  } catch {
    /* fall back to profile */
  }
  const profile = (await db.collection('users').doc(uid).get()).data() ?? {};
  email = email || (typeof profile.email === 'string' ? profile.email : null);
  name =
    (typeof profile.fullName === 'string' && profile.fullName) ||
    (typeof profile.firstName === 'string' && profile.firstName) ||
    (typeof profile.displayName === 'string' && profile.displayName) ||
    name;
  return { uid, email, name };
}

/** Best-effort: failures are logged and recorded by the email service, never thrown to registration. */
export async function sendWelcomeEmail(
  uid: string,
  audience: WelcomeAudience,
  provider?: EmailProvider
): Promise<'SKIPPED_NO_EMAIL' | string> {
  const prior = await emailDeliveryLogFor(welcomeIdempotencyKey(audience, uid));
  if (prior && prior.status !== 'FAILED') return prior.status;
  const message = await buildWelcomeMessage(audience, await resolveRecipient(uid));
  if (!message) return 'SKIPPED_NO_EMAIL';
  const log = await sendEmailWithRetry(message, provider);
  return log.status;
}

export function welcomeOnIdentityEnabled(): boolean {
  return (process.env.WELCOME_EMAIL_ON_IDENTITY || 'true').toLowerCase() !== 'false';
}

/** Hook after a first identity record: PASSENGER → passenger welcome, ELITE_DRIVER → driver welcome. */
export async function welcomeAfterIdentity(uid: string, purpose: unknown): Promise<string> {
  if (!welcomeOnIdentityEnabled()) return 'DISABLED';
  const p = String(purpose || '').toUpperCase();
  const audience: WelcomeAudience | null = p === 'PASSENGER' ? 'PASSENGER' : p === 'ELITE_DRIVER' ? 'DRIVER' : null;
  if (!audience) return 'SKIPPED_UNKNOWN_PURPOSE';
  try {
    return await sendWelcomeEmail(uid, audience);
  } catch (error) {
    console.error('[welcome-email] Could not send welcome email:', error instanceof Error ? error.message : error);
    return 'ERROR';
  }
}

/** Hook after an explicit taxi/fleet operator application. Never blocks registration. */
export async function welcomeAfterTaxiApplication(uid: string, accountKind: unknown): Promise<string> {
  if (!welcomeOnIdentityEnabled()) return 'DISABLED';
  const kind = String(accountKind || '').toUpperCase();
  const audience: WelcomeAudience | null =
    kind === 'FLEET_OWNER' ? 'FLEET_OWNER' : kind === 'INDEPENDENT_DRIVER' || kind === 'TAXI_DRIVER' ? 'TAXI_DRIVER' : null;
  if (!audience) return 'SKIPPED_UNKNOWN_PURPOSE';
  try {
    return await sendWelcomeEmail(uid, audience);
  } catch (error) {
    console.error('[welcome-email] Could not send taxi welcome email:', error instanceof Error ? error.message : error);
    return 'ERROR';
  }
}

export async function sendStaffInvitationEmail(
  input: {
    email: string;
    role: string;
    temporaryPassword?: string;
    permissions?: string[];
  },
  provider?: EmailProvider
): Promise<string> {
  const roleTitle =
    input.role === 'OPERATIONS_ADMIN'
      ? 'Operations Manager (Technical & Fleet)'
      : input.role === 'SUPPORT_AGENT'
        ? 'Customer Support & Service Agent'
        : input.role === 'SAFETY_OFFICER'
          ? 'Safety & Compliance Officer'
          : input.role === 'FINANCE_ADMIN'
            ? 'Financial Administrator'
            : 'Staff Member';

  const htmlBody = renderBrandedEmailHtml({
    category: 'SECURITY',
    heading: 'Elite Go Administrator Staff Invitation',
    preheader: `You have been invited as an Elite Go ${roleTitle}.`,
    bodyText: [
      `Dear Staff Member,`,
      '',
      `You have been invited to join the Elite Go Administration Portal as a **${roleTitle}**.`,
      '',
      'Your account access has been provisioned on the Elite Go Railway production platform.',
      '',
      'Account Details:',
      `- **Role:** ${roleTitle}`,
      `- **Email:** ${input.email}`,
      ...(input.temporaryPassword ? [`- **Temporary Password:** ${input.temporaryPassword}`] : []),
      '',
      'Access Instructions:',
      '1. Open the official Admin Portal: https://admin.elitego.co.za',
      '2. Sign in using your email address and temporary password.',
      '3. You will be prompted to set a new secure password upon your first sign-in.',
      '',
      'For security, do not share your administrative credentials with anyone.',
      '',
      'If you have questions regarding your staff role or permissions, contact management or support@elitego.co.za.',
    ].join('\n'),
    action: {
      label: 'Open Admin Portal',
      url: 'https://admin.elitego.co.za',
    },
  });

  const textBody = [
    `Elite Go Administrator Staff Invitation — ${roleTitle}`,
    '',
    `Email: ${input.email}`,
    `Role: ${roleTitle}`,
    input.temporaryPassword ? `Temporary Password: ${input.temporaryPassword}` : '',
    '',
    'Admin Portal: https://admin.elitego.co.za',
    'Support: support@elitego.co.za',
  ].filter(Boolean).join('\n');

  const log = await sendEmailWithRetry(
    {
      to: input.email,
      subject: `Elite Go Staff Invitation — ${roleTitle}`,
      textBody,
      htmlBody,
      idempotencyKey: `staff-invite:${input.email}:${input.role}`,
      category: 'SECURITY',
    },
    provider
  );

  return log.status;
}
