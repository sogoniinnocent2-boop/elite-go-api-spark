import {
  DOCUMENT_EMAIL_TEMPLATES,
  DOCUMENT_TEMPLATE_IDS,
  TEMPLATE_VARIABLES,
  TemplateRenderError,
  htmlFromPlainText,
  renderEmail,
  renderTemplateText,
  resolveTemplate,
  validateTemplateSource,
  type EmailTemplate,
} from '../src/services/emailTemplates';

const SAMPLE_VALUES = {
  'Driver Name': 'Sipho',
  'Document Name': 'Driver’s licence',
  'Expiry Date': '2027-01-31',
  'Days Remaining': '7',
};

describe('Email templates: variables and safety', () => {
  it('accepts approved variables only', () => {
    expect(validateTemplateSource('Hello [Driver Name], your [Document Name] expires.').ok).toBe(true);
    const bad = validateTemplateSource('Hello [Customer Secret]');
    expect(bad.ok).toBe(false);
  });

  it('blocks script, handlers and template-injection syntax', () => {
    expect(validateTemplateSource('<script>alert(1)</script>').ok).toBe(false);
    expect(validateTemplateSource('<img src=x onerror=alert(1)>').ok).toBe(false);
    expect(validateTemplateSource('{{ process.env }}').ok).toBe(false);
    expect(validateTemplateSource('${secret}').ok).toBe(false);
  });

  it('every built-in document template only uses approved variables', () => {
    for (const template of Object.values(DOCUMENT_EMAIL_TEMPLATES)) {
      expect(validateTemplateSource(template.subject).ok).toBe(true);
      expect(validateTemplateSource(template.body).ok).toBe(true);
    }
    expect(TEMPLATE_VARIABLES).toContain('Mr I.M. Sogoni');
  });
});

describe('Email templates: rendering', () => {
  it('substitutes values', () => {
    expect(renderTemplateText('Hi [Driver Name]', { 'Driver Name': 'Sipho' })).toBe('Hi Sipho');
  });

  it('throws a typed error listing every missing value', () => {
    let caught: unknown;
    try {
      renderTemplateText('[Driver Name] [Expiry Date]', {});
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(TemplateRenderError);
    expect((caught as TemplateRenderError).unresolved).toEqual(['Driver Name', 'Expiry Date']);
  });

  it('renders the M30 company signature and never a full legal name', () => {
    const template = DOCUMENT_EMAIL_TEMPLATES.URGENT;
    const rendered = renderEmail(template, SAMPLE_VALUES);
    expect(rendered.textBody).toContain('Elite Go');
    expect(rendered.textBody).toContain('The Elite Crew (Pty) Ltd');
    expect(rendered.textBody).toContain('Official Elite Go communication.');
    expect(rendered.textBody).not.toContain('Mthuthuzeli');
    expect(rendered.textBody).not.toContain('[');
  });

  it('keeps the approved M30 company signature block once, in order', () => {
    const rendered = renderEmail(DOCUMENT_EMAIL_TEMPLATES.EARLY, SAMPLE_VALUES);
    const lines = rendered.textBody.split('\n');
    const signatureStart = lines.indexOf('Elite Go');
    // Prefer the signature product line after Kind regards, not the subject/header mention.
    const regards = lines.indexOf('Kind regards,');
    expect(regards).toBeGreaterThan(-1);
    const block = lines.slice(regards).filter((line) => line.trim() !== '').slice(0, 5);
    expect(block).toEqual([
      'Kind regards,',
      'Elite Go',
      'The Elite Crew (Pty) Ltd',
      'The Elite Crew',
      'Official Elite Go communication.',
    ]);
    expect(signatureStart).toBeGreaterThan(-1);
    expect(rendered.textBody).toContain('Support: support@elitego.co.za');
  });

  it('escapes HTML in the html body', () => {
    const html = htmlFromPlainText('<script>alert(1)</script> & more', 'Test');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('&amp; more');
  });

  it('renders every built-in document template end to end with valid ids', () => {
    for (const [level, template] of Object.entries(DOCUMENT_EMAIL_TEMPLATES)) {
      const rendered = renderEmail(template, SAMPLE_VALUES);
      expect(rendered.templateId).toBe(DOCUMENT_TEMPLATE_IDS[level as keyof typeof DOCUMENT_TEMPLATE_IDS]);
      expect(rendered.templateVersion).toBe(1);
      expect(rendered.subject.length).toBeGreaterThan(0);
      expect(rendered.htmlBody).toContain('<html');
      expect(rendered.htmlBody).not.toMatch(/<script/i);
    }
  });
});

describe('Email templates: overrides', () => {
  const builtIn: EmailTemplate = DOCUMENT_EMAIL_TEMPLATES.EARLY;

  it('uses the built-in when no override exists', () => {
    expect(resolveTemplate(builtIn, null)).toEqual(builtIn);
  });

  it('accepts a newer, active, safe override', () => {
    const resolved = resolveTemplate(builtIn, {
      version: 2,
      active: true,
      subject: 'Heads up: [Document Name]',
      body: 'Hello [Driver Name].',
    });
    expect(resolved.version).toBe(2);
    expect(resolved.subject).toBe('Heads up: [Document Name]');
  });

  it('ignores an older or equal version', () => {
    expect(resolveTemplate(builtIn, { version: 1, active: true, subject: 'x', body: 'y' })).toEqual(builtIn);
  });

  it('ignores an inactive override', () => {
    expect(resolveTemplate(builtIn, { version: 5, active: false, subject: 'x', body: 'y' })).toEqual(builtIn);
  });

  it('ignores an override that contains unsafe markup or unknown variables', () => {
    expect(resolveTemplate(builtIn, { version: 3, active: true, subject: 'x', body: '<script>1</script>' })).toEqual(builtIn);
    expect(resolveTemplate(builtIn, { version: 3, active: true, subject: 'x', body: '[Unknown Field]' })).toEqual(builtIn);
  });
});
