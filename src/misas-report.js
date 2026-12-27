/** "Things to fix" section of the monthly email, from a misas-check.js result. */
import { esc } from './registration.js';

const EDITOR_URL = 'https://editor.parroquia.app';
const WEEKDAYS = ['domingos', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábados'];
const join = (a) => (a.length > 1 ? `${a.slice(0, -1).join(', ')} y ${a.at(-1)}` : a[0]);

/** "19:00@1,3" (see web-template's misasCheck.js) -> "19:00 (1ª y 3ª semana del mes)". */
function slotText(slot) {
  const [time, weeks] = slot.split('@');
  if (!weeks) return time;
  const names = weeks.split(',').map(Number).map((w) => (w === -1 ? 'última' : w < 0 ? `${-w}ª desde el final` : `${w}ª`));
  return `${time} (${join(names)} semana del mes)`;
}

const times = (t) => t.map(slotText).join(', ') || 'sin misa';
const ORDER = [1, 2, 3, 4, 5, 6, 0]; // Monday first

/** "Lunes a viernes", "Martes y jueves": the comparison is of weekly patterns, not of dates. */
function dayLabel(weekdays) {
  const at = weekdays.map((d) => ORDER.indexOf(d)).sort((a, b) => a - b);
  const names = at.map((i) => WEEKDAYS[ORDER[i]]);
  const run = at.length > 2 && at.every((v, i) => !i || v === at[i - 1] + 1);
  const text = run ? `${names[0]} a ${names.at(-1)}` : join(names);
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Days with the same difference go together. */
function groupDiffs(diffs) {
  const groups = new Map();
  for (const d of diffs) {
    const key = `${d.web.join(';')}|${d.misas.join(';')}`;
    const g = groups.get(key) || { days: [], web: times(d.web), misas: times(d.misas) };
    g.days.push(new Date(d.date).getUTCDay());
    groups.set(key, g);
  }
  const first = (g) => Math.min(...g.days.map((d) => ORDER.indexOf(d)));
  return [...groups.values()].sort((a, b) => first(a) - first(b)).map((g) => ({ ...g, label: dayLabel(g.days) }));
}

const button = (href, label) => `<a href="${esc(href)}" style="display:inline-block;margin:0 8px 8px 0;padding:8px 14px;border:1px solid #0066cc;border-radius:6px;color:#0066cc;font-size:13px;text-decoration:none;">${label}</a>`;

/** Ready-written correction, opened in the reader's own mail app. MISAS_EMAIL may be empty. */
export function correctionMailto(to, place, siteUrl) {
  const what = place.kind === 'adoration' ? 'adoración' : 'misas';
  const subject = `Corrección de horario de ${what}: ${place.name}`;
  const body = [
    'Buenos días:',
    '',
    `El horario semanal de ${what} de ${place.name} no está actualizado.`,
    ...(place.misasUri ? [`https://misas.org/p/${encodeURIComponent(place.misasUri)}`] : []),
    '',
    ...groupDiffs(place.diffs).map((g) => `${g.label}: aparece ${g.misas}; lo correcto es ${g.web}`),
    '',
    `Más información: ${siteUrl}${place.page || ''}`,
    '',
    'Un saludo,',
  ].join('\r\n');
  return `mailto:${to || ''}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

/** @returns {{html:string, lines:string[]}} both empty when there is nothing to say. */
export function misasSection(misas, { email, siteUrl }) {
  const wrong = (misas?.places || []).filter((p) => p.diffs.length);
  const unmatched = misas?.unmatched || [];
  if (!wrong.length && !unmatched.length) return { html: '', lines: [] };
  const intro = 'Horario semanal habitual de misas y adoración, comparado con misas.org.';
  const html = [`<p style="margin:28px 0 6px;color:#1a1a1a;font-size:17px;font-weight:bold;">Cosas por arreglar</p>`, `<p style="margin:0 0 10px;font-size:13px;color:#888;">${esc(intro)}</p>`];
  const lines = ['', 'Cosas por arreglar', intro];
  for (const p of wrong) {
    const rows = groupDiffs(p.diffs).map((g) => `${g.label}: en tu web ${g.web}; en misas.org ${g.misas}`);
    if (p.notes?.length) rows.push(`misas.org anota: ${p.notes.join('. ')}`);
    const mailto = correctionMailto(email, p, siteUrl);
    const title = p.kind === 'adoration' ? `${p.name} (adoración)` : p.name;
    html.push(
      `<p style="margin:14px 0 4px;font-size:14px;font-weight:bold;color:#333;">${esc(title)}</p>`,
      `<p style="margin:0 0 6px;font-size:13px;color:#444;line-height:1.6;">${rows.map(esc).join('<br>')}</p>`,
      `<p style="margin:0;">${button(EDITOR_URL, 'Corregir mi calendario')}${button(mailto, 'Avisar a misas.org')}</p>`,
    );
    lines.push('', title, ...rows.map((r) => `  - ${r}`), `  Corregir mi calendario: ${EDITOR_URL}`, `  Avisar a misas.org: ${email || 'horarios@misas.org'}`);
  }
  if (unmatched.length) {
    const text = `No hemos podido identificar en misas.org: ${unmatched.join(', ')}.`;
    html.push(`<p style="margin:14px 0 0;font-size:13px;color:#888;">${esc(text)}</p>`);
    lines.push('', text);
  }
  return { html: html.join('\n'), lines };
}
