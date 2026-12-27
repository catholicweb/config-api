/** "Things to fix" section of the monthly email, from a misas-check.js result. */
import { esc } from './registration.js';

const EDITOR_URL = 'https://editor.parroquia.app';
const WEEKDAYS = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
const dayName = (date) => `${WEEKDAYS[new Date(date).getUTCDay()]} ${Number(date.slice(8))}`;
const times = (t) => t.join(', ') || 'sin misa';

/** Ready-written correction, opened in the reader's own mail app. MISAS_EMAIL may be empty. */
export function correctionMailto(to, place, siteUrl) {
  const subject = `Corrección de horario: ${place.name}`;
  const body = [
    'Buenos días:',
    '',
    `El horario de ${place.name}${place.address ? `, ${place.address}` : ''}${place.misasUri ? ` (ref. ${place.misasUri})` : ''}, no está actualizado.`,
    '',
    ...place.diffs.map((d) => `${dayName(d.date)}: aparece ${times(d.misas)}; lo correcto es ${times(d.web)}`),
    '',
    `Más información: ${siteUrl}`,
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
  const intro = `Horarios de misa comparados con misas.org (semana del ${misas.from} al ${misas.to}).`;
  const html = [`<p style="margin:28px 0 6px;color:#1a1a1a;font-size:17px;font-weight:bold;">Cosas por arreglar</p>`, `<p style="margin:0 0 10px;font-size:13px;color:#888;">${esc(intro)}</p>`];
  const lines = ['', 'Cosas por arreglar', intro];
  for (const p of wrong) {
    const rows = p.diffs.map((d) => `${dayName(d.date)}: en tu web ${times(d.web)}; en misas.org ${times(d.misas)}`);
    const mailto = correctionMailto(email, p, siteUrl);
    html.push(
      `<p style="margin:14px 0 4px;font-size:14px;font-weight:bold;color:#333;">${esc(p.name)}</p>`,
      `<p style="margin:0 0 6px;font-size:13px;color:#444;line-height:1.6;">${rows.map(esc).join('<br>')}</p>`,
      `<p style="margin:0;font-size:13px;"><a href="${EDITOR_URL}" style="color:#0066cc;">Mi web está mal: corregirla</a> · <a href="${esc(mailto)}" style="color:#0066cc;">misas.org está mal: avisarles</a></p>`,
    );
    lines.push('', p.name, ...rows.map((r) => `  - ${r}`), `  Editar mi web: ${EDITOR_URL}`);
  }
  if (unmatched.length) {
    const text = `No hemos podido identificar en misas.org: ${unmatched.join(', ')}.`;
    html.push(`<p style="margin:14px 0 0;font-size:13px;color:#888;">${esc(text)}</p>`);
    lines.push('', text);
  }
  return { html: html.join('\n'), lines };
}
