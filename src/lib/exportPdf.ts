import type { CellHookData } from 'jspdf-autotable';
import type { RepricedRow, RepricedTable } from './types';
import { fallbackSentence, fmt, fmtHrs, lineText, periodText, priceSourceLines, repricingSentence, returnLines, type ExportMeta } from './exportShared';
import { changeValue, changeWhere, type UserChange } from './exportChanges';

/** A money cell: "$1,234", "-$1,234", blank for none. */
const money = (n: number | null | undefined) => { const t = fmt(n); return t === '' ? '' : t.startsWith('-') ? `-$${t.slice(1)}` : `$${t}`; };
/** The light tint under an edited figure, matching the screen's edited style in print. */
const EDIT_FILL: [number, number, number] = [232, 239, 255];
const KIND_WORDS: Record<UserChange['kind'], string> = {
  cost: 'Cost', income: 'Income', factor: 'Adjustment factor', price: 'Price', quantity: 'Quantity', 'return value': 'Return value',
  'labor hours': 'Labor hours', 'machine hours': 'Machine hours', wage: 'Wage', 'interest rate': 'Interest rate', 'capital recovery rate': 'Capital recovery rate', acres: 'Acres',
};

type AutoTable = (typeof import('jspdf-autotable'))['default'];
type Doc = InstanceType<(typeof import('jspdf'))['jsPDF']>;
type RGB = [number, number, number];
const finalY = (doc: Doc) => (doc as unknown as { lastAutoTable: { finalY: number } }).lastAutoTable.finalY;

// ---------------------------------------------------------------------------
// Footnotes: table cells hold short labels and figures; the long text (source lines, notes, method
// sentences) is numbered and printed under the table, with a raised number on the row it belongs to.
// ---------------------------------------------------------------------------

/** Numbered notes for one PDF. A text keeps the number it was first given, so a note shared by several rows is printed once. */
export class Footnotes {
  private numbers = new Map<string, number>();
  private unprinted: { n: number; text: string }[] = [];
  /** The note's number, new or already given; null when there is no text. */
  mark(text: string | null | undefined): number | null {
    const t = text?.replace(/\s+/g, ' ').trim();
    if (!t) return null;
    // A note whose whole text is already part of a numbered note is that note.
    const known = this.numbers.get(t) ?? [...this.numbers].find(([text]) => text.includes(t))?.[1];
    if (known) return known;
    const n = this.numbers.size + 1;
    this.numbers.set(t, n);
    this.unprinted.push({ n, text: t });
    return n;
  }
  /** The notes numbered since the last call, to print under the table that first used them. */
  take(): { n: number; text: string }[] { const out = this.unprinted; this.unprinted = []; return out; }
}

/** The marker joins the last word with a no-break space, so the number never wraps away from its word. */
const MARK = ' ';
const MARK_AT_END = / (\d+(?:,\d+)*)$/;
/** A cell's text with note numbers on its first line (a label's second line is a figure, such as "2,200 Lb at $1.60"). */
export function withMarks(text: string, nums: (number | null)[]): string {
  const n = [...new Set(nums.filter((x): x is number => x != null))].sort((a, b) => a - b);
  if (!n.length) return text;
  const [first, ...rest] = text.split('\n');
  return [`${first}${MARK}${n.join(',')}`, ...rest].join('\n');
}
/** autoTable hooks that print the numbers withMarks added as superscripts. The plain number is measured with the cell, so
 *  the column leaves room for it and nothing is clipped; it is then drawn smaller and raised after the line's last word. */
function markHooks(doc: Doc) {
  type Mark = { line: number; text: string; w: number };
  const SUP = 0.68;
  return {
    // autoTable has applied the cell's font when this runs.
    willDrawCell(d: CellHookData) {
      const s = d.cell.styles, gap = (s.fontSize / doc.internal.scaleFactor) * 0.12;
      const marks: Mark[] = [];
      d.cell.text = d.cell.text.map((line, i) => {
        const m = MARK_AT_END.exec(line);
        if (!m) return line;
        doc.setFontSize(s.fontSize * SUP);
        const w = doc.getTextWidth(m[1]) + gap;
        doc.setFontSize(s.fontSize);
        marks.push({ line: i, text: m[1], w });
        const bare = line.slice(0, m.index);
        // Right-aligned text is placed by its width, so trailing spaces as wide as the number move it left to make room.
        return s.halign === 'right' ? bare + ' '.repeat(Math.ceil(w / doc.getTextWidth(' '))) : bare;
      });
      if (marks.length) (d.cell as unknown as { marks?: Mark[] }).marks = marks;
    },
    didDrawCell(d: CellHookData) {
      const marks = (d.cell as unknown as { marks?: Mark[] }).marks;
      if (!marks) return;
      const s = d.cell.styles, fs = s.fontSize / doc.internal.scaleFactor;
      const lh = fs * doc.getLineHeightFactor(), n = d.cell.text.length, pos = d.cell.getTextPos();
      // The first baseline, as autoTable sets it (its text sits 2 - 1.15 font sizes below the top).
      const top = pos.y + fs * (2 - 1.15) - (s.valign === 'middle' ? (n / 2) * lh : s.valign === 'bottom' ? n * lh : 0);
      for (const m of marks) {
        const x = s.halign === 'right' ? pos.x - m.w + fs * 0.12 : pos.x + doc.getTextWidth(d.cell.text[m.line] ?? '') + fs * 0.12;
        doc.setFontSize(s.fontSize * SUP);
        doc.text(m.text, x, top + m.line * lh - fs * 0.36);
        doc.setFontSize(s.fontSize);
      }
    },
  };
}

/** Prints notes as a numbered list: a raised number, then the text with a hanging indent. A note's first lines stay
 *  together; a long note may run on to the next page. Returns the y below the list. */
function printNotes(doc: Doc, notes: { n: number; text: string }[], y: number, o: { x: number; width: number; top: number; bottom: number; font: 'helvetica' | 'times'; size: number; color: RGB }): number {
  if (!notes.length) return y;
  const lh = o.size * 1.25, indent = o.size * 1.8;
  doc.setFont(o.font, 'normal'); doc.setTextColor(...o.color);
  y += o.size * 2;
  // A short rule sets the notes apart from the table above.
  if (y + 2 * lh > o.bottom) { doc.addPage(); y = o.top + o.size; }
  doc.setDrawColor(...o.color); doc.setLineWidth(0.4); doc.line(o.x, y - o.size * 1.15, o.x + 72, y - o.size * 1.15);
  for (const { n, text } of notes) {
    doc.setFontSize(o.size);
    const lines = doc.splitTextToSize(text, o.width - indent) as string[];
    if (y + Math.min(lines.length, 3) * lh > o.bottom) { doc.addPage(); y = o.top + o.size; }
    doc.setFontSize(o.size * 0.72); doc.text(String(n), o.x, y - o.size * 0.3);
    doc.setFontSize(o.size);
    for (const line of lines) {
      if (y > o.bottom) { doc.addPage(); y = o.top + o.size; }
      doc.text(line, o.x + indent, y); y += lh;
    }
    y += o.size * 0.3;
  }
  return y;
}

const clean = (s: string) => s.replace(/[“”]/g, '"').replace(/[’]/g, "'").replace(/[–—]/g, '-');

/** Splits the table's notes: a note about one row (it opens with that row's label, or names a return line) is footnoted on
 *  the row; the rest stay in the notes section. A note that only repeats the row's source line shares its footnote. */
function notesByRow(table: RepricedTable): { byRow: Map<string, string[]>; rest: string[] } {
  const byRow = new Map<string, string[]>(), rest: string[] = [];
  const rows = table.rows.filter(r => r.kind !== 'heading' && r.kind !== 'blank' && r.label.trim());
  const labelOf = (r: RepricedRow) => clean(r.displayLabel ?? r.label).replace(/\s+/g, ' ').trim();
  for (const note of table.notes ?? []) {
    const flat = clean(note).replace(/\s+/g, ' ').trim(), lower = flat.toLowerCase();
    const named = /^Gross returns, "(.+?)":/.exec(flat)?.[1];
    const row = named != null
      ? rows.find(r => r.returnLine && labelOf(r) === named)
      : rows.filter(r => { const l = labelOf(r).toLowerCase(); return lower.startsWith(l) && /^[:,( ]/.test(flat.slice(l.length)); })
        .sort((a, b) => labelOf(b).length - labelOf(a).length)[0];
    if (!row) { rest.push(note); continue; }
    const body = flat.slice(labelOf(row).length).replace(/^:\s*/, '');
    const text = row.sourceNote && body === row.sourceNote.replace(/\s+/g, ' ').trim() ? row.sourceNote : note;
    byRow.set(row.id, [...(byRow.get(row.id) ?? []), text]);
  }
  return { byRow, rest };
}

/** The "Your changes" section: every lender edit with the figure before and after. Returns the y below it. */
function changesTable(doc: Doc, autoTable: AutoTable, changes: UserChange[], y: number, o: { margin: number; H: number; bottom: number; font: 'helvetica' | 'times'; size: number; ink: RGB; grey: RGB }): number {
  if (!changes.length) return y;
  if (y > o.H - 110) { doc.addPage(); y = o.margin + 10; }
  doc.setFont(o.font, 'bold'); doc.setFontSize(o.size + 1.5); doc.setTextColor(...o.ink);
  doc.text(`Your changes (${changes.length})`, o.margin, y); y += 4;
  autoTable(doc, {
    startY: y, margin: { left: o.margin, right: o.margin, bottom: o.bottom }, theme: 'plain', showHead: 'everyPage', rowPageBreak: 'avoid',
    head: [['Where', 'What', 'Before', 'Yours']],
    body: changes.map(c => [changeWhere(c), KIND_WORDS[c.kind], c.from == null ? `not in ${c.fromLabel.toLowerCase()}` : `${changeValue(c.from, c.unit)} (${c.fromLabel.toLowerCase()})`, { content: `${changeValue(c.to, c.unit)} *`, styles: { fontStyle: 'bold', fillColor: EDIT_FILL } }]),
    styles: { font: o.font, fontSize: o.size, cellPadding: { top: 1.6, bottom: 1.6, left: 3, right: 3 }, textColor: o.ink, overflow: 'linebreak' },
    headStyles: { fontStyle: 'normal', textColor: o.grey, lineWidth: { bottom: 0.5 }, lineColor: o.ink },
    columnStyles: { 2: { halign: 'right', cellWidth: 110 }, 3: { halign: 'right', cellWidth: 90 }, 1: { cellWidth: 110 } },
    didParseCell: (d) => { if (d.section === 'head' && d.column.index >= 2) d.cell.styles.halign = 'right'; },
  });
  return finalY(doc) + 14;
}

/**
 * The study's table on a landscape letter page, laid out the way UC prints it: a title block,
 * the study's own columns, section headings, subtotal and total rows. Source lines and notes are
 * numbered footnotes under the table, so the cells hold only labels and figures.
 */
export async function buildPdf(table: RepricedTable, meta: ExportMeta, options: { includeDetails?: boolean } = {}): Promise<Uint8Array> {
  if (table.layout === 'establishment') return buildEstablishmentPdf(table, meta, options);
  const { jsPDF } = await import('jspdf');
  const { default: autoTable } = await import('jspdf-autotable');
  const doc = new jsPDF({ orientation: 'landscape', unit: 'pt', format: 'letter' });
  const W = doc.internal.pageSize.getWidth();
  const H = doc.internal.pageSize.getHeight();
  const margin = 36;
  const bottom = 52; // clear of the two footer lines
  const ink: RGB = [20, 22, 25];
  const grey: RGB = [91, 100, 112];
  const details = !!options.includeDetails;
  const fn = new Footnotes();
  const { byRow, rest } = notesByRow(table);
  const notesUnder = (y: number) => printNotes(doc, fn.take(), y, { x: margin, width: W - 2 * margin, top: margin, bottom: H - bottom, font: 'helvetica', size: 7, color: grey });

  // Title block, centered like the study page. A long title wraps instead of running off the page.
  doc.setFont('helvetica', 'normal'); doc.setFontSize(8); doc.setTextColor(...grey);
  doc.text('Cost study repricer', W / 2, margin, { align: 'center' });
  doc.setFont('helvetica', 'bold'); doc.setFontSize(11); doc.setTextColor(...ink);
  const titleLines = doc.splitTextToSize(table.title.toUpperCase(), W - 2 * margin) as string[];
  doc.text(titleLines, W / 2, margin + 14, { align: 'center' });
  let y = margin + 14 + (titleLines.length - 1) * 13;
  doc.setFont('helvetica', 'normal'); doc.setFontSize(9);
  const sub = [meta.study?.region, meta.study?.year ? String(meta.study.year) : null].filter(Boolean).join(' - ');
  doc.text(sub, W / 2, y + 13, { align: 'center' });
  doc.setFontSize(8); doc.setTextColor(...grey);
  doc.text(`Repriced to ${periodText(table.targetPeriod)} from prices as of ${periodText(table.referencePeriod)}`, W / 2, y + 25, { align: 'center' });
  y += 36;

  const timeCol = table.columns.find(c => c.key === 'timeHrs');
  const columns = table.columns.filter(c => c.key !== 'timeHrs');
  const head = [['Operation', 'Time\n(Hrs/A)', ...columns.map(c => c.label.replace(' & ', ' &\n').replace('/ ', '/\n'))]];
  const body: (string | { content: string; styles?: Record<string, unknown> })[][] = [];
  const rowMeta: { kind: string }[] = [];
  const INDENT = 12;
  for (const r of table.rows) {
    rowMeta.push({ kind: r.kind });
    if (r.kind === 'heading') { body.push([{ content: r.label, styles: { fontStyle: 'bold' } }, ...Array(head[0].length - 1).fill('')]); continue; }
    if (r.kind === 'blank') { body.push(Array(head[0].length).fill('')); continue; }
    const caps = r.kind === 'subtotal' || r.kind === 'total' || r.kind === 'net' || (r.kind === 'returns' && !r.returnLine);
    // The source line is a footnote; the full notes about the row join it when the PDF carries the calculation notes.
    const marks = [fn.mark(r.sourceNote), ...(details ? (byRow.get(r.id) ?? []).map(t => fn.mark(t)) : [])];
    const line = r.returnLine ? `\n${lineText(r.returnLine.quantity.current, r.returnLine.unit, r.returnLine.price.current)}` : '';
    const label = withMarks(caps ? r.label.toUpperCase() : `${r.label}${line}`, marks);
    const edited = columns.map(c => !!r.cells[c.key]?.overridden);
    const cells = columns.map((c, i) => money(r.cells[c.key]?.repriced) + (edited[i] ? ' *' : ''));
    const hrs = r.machine?.current ?? (timeCol ? (r.cells.timeHrs?.original ?? r.timeHrs) : r.timeHrs);
    const hrsEdited = !!r.machine?.edited;
    body.push([label, fmtHrs(hrs) + (hrsEdited ? ' *' : ''), ...cells].map((v, i) => {
      const isEdited = i === 0 ? false : i === 1 ? hrsEdited : edited[i - 2];
      // Operations sit indented under their heading; the indent is padding, so a wrapped label keeps it on every line.
      const indent = i === 0 && !caps ? { cellPadding: { top: 1.6, bottom: 1.6, left: 3 + INDENT, right: 3 } } : {};
      return { content: v, styles: { fontStyle: (caps && i === 0) || isEdited ? 'bold' : 'normal', ...(isEdited ? { fillColor: EDIT_FILL } : {}), ...indent } };
    }));
  }
  const marks = markHooks(doc);
  autoTable(doc, {
    startY: y, margin: { left: margin, right: margin, bottom }, head, body, theme: 'plain', showHead: 'everyPage', rowPageBreak: 'avoid',
    styles: { font: 'helvetica', fontSize: 7.5, cellPadding: { top: 1.6, bottom: 1.6, left: 3, right: 3 }, textColor: ink, lineColor: [200, 205, 210], lineWidth: 0, overflow: 'linebreak' },
    headStyles: { fontStyle: 'normal', textColor: grey, halign: 'right', valign: 'bottom', lineWidth: { bottom: 0.5 }, lineColor: ink },
    columnStyles: Object.fromEntries(head[0].map((_, i) => [i, { halign: i === 0 ? 'left' : 'right', cellWidth: i === 0 ? 250 : 'auto' }])),
    didParseCell: (d) => {
      if (d.section === 'head' && d.column.index === 0) d.cell.styles.halign = 'left';
      if (d.section !== 'body') return;
      const k = rowMeta[d.row.index]?.kind;
      if (k === 'subtotal' || k === 'total' || k === 'net') d.cell.styles.lineWidth = { top: 0.4, bottom: 0, left: 0, right: 0 };
      if (k === 'total' || k === 'net') d.cell.styles.fontStyle = 'bold';
      if (d.column.index === 0) d.cell.styles.halign = 'left';
      const text = String(d.cell.raw && typeof d.cell.raw === 'object' && 'content' in d.cell.raw ? (d.cell.raw as { content: string }).content : d.cell.raw ?? '');
      if (d.column.index > 0 && text.startsWith('-')) d.cell.styles.textColor = [178, 34, 34];
    },
    willDrawCell: marks.willDrawCell, didDrawCell: marks.didDrawCell,
  });
  y = notesUnder(finalY(doc)) + 14;
  y = changesTable(doc, autoTable, meta.changes ?? [], y, { margin, H, bottom, font: 'helvetica', size: 7.5, ink, grey });
  const para = (text: string, size = 7.5, color: RGB = grey, style: 'normal' | 'bold' = 'normal') => {
    doc.setFontSize(size); doc.setTextColor(...color); doc.setFont('helvetica', style);
    const lines = doc.splitTextToSize(text, W - margin * 2) as string[];
    const lh = size + 2;
    if (y + Math.min(lines.length, 3) * lh > H - bottom) { doc.addPage(); y = margin; }
    for (const line of lines) {
      if (y > H - bottom) { doc.addPage(); y = margin; }
      doc.text(line, margin, y); y += lh;
    }
    y += 4;
  };
  const lines = returnLines(table);
  if (lines.length) {
    if (y > H - 120) { doc.addPage(); y = margin; }
    doc.setFont('helvetica', 'bold'); doc.setFontSize(8.5); doc.setTextColor(...ink);
    doc.text('Return lines (not indexed)', margin, y); y += 4;
    const usdaMethod = 'USDA California: the study price times USDA\'s California price ratio, latest marketing year over the study year.';
    const n = (v: number | null, digits = 0) => v == null ? '' : v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: Math.max(digits, 4) });
    autoTable(doc, {
      startY: y, margin: { left: margin, right: margin, bottom }, theme: 'plain', showHead: 'everyPage', rowPageBreak: 'avoid',
      head: [['Line', 'Unit', 'Quantity (study)', 'Quantity (now)', 'Price (study)', 'Price (now)', 'Value (study)', 'Value (now)', 'Source']],
      body: lines.map(l => [withMarks(l.label, [fn.mark(l.note)]), l.unit, n(l.quantity[0]), n(l.quantity[1]) + (l.edited && l.quantity[0] !== l.quantity[1] ? ' *' : ''), (l.price[0] == null ? '' : '$') + n(l.price[0], 2), (l.price[1] == null ? '' : '$') + n(l.price[1], 2) + (l.edited && l.price[0] !== l.price[1] ? ' *' : ''), money(l.value[0]), money(l.value[1]) + (l.edited ? ' *' : ''),
        withMarks(`${l.what}${l.page != null ? `, page ${l.page}` : ''}`, [l.what.startsWith('USDA') ? fn.mark(usdaMethod) : null])]),
      styles: { font: 'helvetica', fontSize: 7.5, cellPadding: { top: 1.6, bottom: 1.6, left: 3, right: 3 }, textColor: ink, overflow: 'linebreak' },
      headStyles: { fontStyle: 'normal', textColor: grey, lineWidth: { bottom: 0.5 }, lineColor: ink },
      columnStyles: { 0: { cellWidth: 170 }, 2: { halign: 'right' }, 3: { halign: 'right' }, 4: { halign: 'right' }, 5: { halign: 'right' }, 6: { halign: 'right' }, 7: { halign: 'right' }, 8: { cellWidth: 150 } },
      didParseCell: (d) => { if (d.section === 'head' && d.column.index >= 2 && d.column.index <= 7) d.cell.styles.halign = 'right'; },
      willDrawCell: marks.willDrawCell, didDrawCell: marks.didDrawCell,
    });
    y = notesUnder(finalY(doc)) + 14;
  }
  if (table.establishmentNote) para(table.establishmentNote, 8, ink);
  if (details) {
    if (y > H - 120) { doc.addPage(); y = margin; }
    para('Calculation notes and sources', 9, ink, 'bold');
    para(repricingSentence(table, meta) + ' * marks your change.');
    para(fallbackSentence(table));
    for (const note of rest) para(note);
    if (meta.study) para(`Source study: UC Davis, ${meta.study.title}, ${meta.study.region}, ${meta.study.year}. ${meta.study.url}`);
    for (const s of meta.series) para(`${s.name}: ${s.source} (${s.unit}), latest ${periodText(s.lastPeriod)}. ${s.url}`);
    for (const p of priceSourceLines(table)) para(`${p.text} ${p.url}`);
    if (meta.mappingNotes.length) {
      para('How each line was repriced', 8, ink, 'bold');
      for (const m of meta.mappingNotes) para(`${m.label}: ${m.series}. ${m.note}`);
    }
  }
  const pages = doc.getNumberOfPages();
  for (let p = 1; p <= pages; p++) {
    doc.setPage(p); doc.setFont('helvetica', 'normal'); doc.setFontSize(7); doc.setTextColor(...grey);
    if (meta.sourcesUrl) doc.textWithLink('Sources and calculations', margin, H - 32, { url: meta.sourcesUrl });
    doc.text('Cost study repricer, all money in USD per acre. * Your change, listed under Your changes', margin, H - 18);
    doc.text(`Page ${p} of ${pages}`, W - margin, H - 18, { align: 'right' });
  }
  return new Uint8Array(doc.output('arraybuffer'));
}

/** Serif type, original year columns and source-page breaks for establishment tables. Portrait, unless the year columns
 *  need more width than a portrait page leaves beside the operation names. */
async function buildEstablishmentPdf(table: RepricedTable, meta: ExportMeta, options: { includeDetails?: boolean } = {}): Promise<Uint8Array> {
  const { jsPDF } = await import('jspdf');
  const { default: autoTable } = await import('jspdf-autotable');
  const details = !!options.includeDetails;
  const fn = new Footnotes();
  const { byRow, rest } = notesByRow(table);
  const margin = 40;
  // Size the year columns to their widest figure, measured in the table's own type, and give the names the rest.
  const sizes = new jsPDF({ unit: 'pt', format: 'letter' });
  sizes.setFont('times', 'normal'); sizes.setFontSize(9);
  const figures = [...table.columns.map(c => c.label), ...(table.yieldRow?.values ?? []).map(v => fmt(v)),
    ...table.rows.flatMap(r => table.columns.map(c => money(r.cells[c.key]?.repriced) + (r.cells[c.key]?.overridden ? ' *' : '')))];
  sizes.setFont('times', 'bold');
  const yearW = Math.max(30, ...figures.map(f => sizes.getTextWidth(f))) + 7;
  sizes.setFont('times', 'normal');
  const longest = Math.max(...table.rows.map(r => sizes.getTextWidth(clean(r.displayLabel ?? r.label) + ':')), sizes.getTextWidth(clean(table.yieldRow?.label ?? ''))) + 14;
  const yearsW = yearW * table.columns.length;
  const landscape = 612 - 2 * margin - yearsW < 170;
  const doc = new jsPDF({ orientation: landscape ? 'landscape' : 'portrait', unit: 'pt', format: 'letter' });
  const W = doc.internal.pageSize.getWidth(), H = doc.internal.pageSize.getHeight();
  const width = W - 2 * margin;
  const labelW = Math.max(150, Math.min(302, longest, width - yearsW));
  const tableW = labelW + yearsW;
  const left = margin + (width - Math.min(width, tableW)) / 2;
  const bottom = 64; // clear of the two footer lines
  const groups: RepricedTable['rows'][] = [];
  for (const row of table.rows) {
    const last = groups.at(-1);
    if (!last || (row.page != null && last.at(-1)?.page != null && row.page !== last.at(-1)?.page)) groups.push([row]);
    else last.push(row);
  }
  // The title block's height, from the longer "(CONTINUED)" title, so the table starts below it on every page.
  doc.setFont('times', 'bold'); doc.setFontSize(10);
  const titleLines = (continued: boolean) => doc.splitTextToSize(clean(table.title.toUpperCase()) + (continued ? ' (CONTINUED)' : ''), width) as string[];
  const tallest = Math.max(titleLines(false).length, titleLines(true).length);
  const tableTop = 51 + tallest * 11 + 16 + 8;
  const title = (continued: boolean) => {
    doc.setFont('times', 'normal'); doc.setFontSize(9); doc.setTextColor(0, 0, 0);
    doc.text('Cost study repricer', W / 2, 38, { align: 'center' });
    doc.setFont('times', 'bold'); doc.setFontSize(10);
    const lines = titleLines(continued);
    doc.text(lines, W / 2, 51, { align: 'center' });
    doc.setFont('times', 'normal'); doc.setFontSize(10);
    doc.text(clean([meta.study?.region, meta.study?.year].filter(Boolean).join(' - ')), W / 2, 51 + lines.length * 11, { align: 'center' });
    doc.setFontSize(8);
    doc.text(`Repriced to ${periodText(table.targetPeriod)} | Reference: ${periodText(table.referencePeriod)} | USD per acre`, W / 2, 51 + tallest * 11 + 16, { align: 'center' });
  };
  const marks = markHooks(doc);
  let y = tableTop;
  groups.forEach((rows, groupIndex) => {
    if (groupIndex) doc.addPage();
    const head = [
      [{ content: 'Costs per Acre', colSpan: table.columns.length + 1, styles: { halign: 'center' as const } }],
      ['Year:', ...table.columns.map(c => c.label)],
      [clean(table.yieldRow?.label ?? 'Operation:'), ...table.columns.map((_, i) => fmt(table.yieldRow?.values[i]))],
    ];
    autoTable(doc, {
      startY: tableTop, margin: { top: tableTop, bottom, left, right: W - left - Math.min(width, tableW) }, head,
      body: rows.map(r => [
        withMarks(clean(r.displayLabel ?? r.label) + (r.kind === 'heading' ? ':' : ''), details ? (byRow.get(r.id) ?? []).map(t => fn.mark(t)) : []),
        ...table.columns.map(c => {
          const cell = r.cells[c.key];
          return { content: money(cell?.repriced) + (cell?.overridden ? ' *' : ''), styles: cell?.overridden ? { fontStyle: 'bold' as const, fillColor: EDIT_FILL } : {} };
        })]),
      theme: 'plain', showHead: 'everyPage', rowPageBreak: 'avoid',
      styles: { font: 'times', fontSize: 9, cellPadding: { top: 0.6, bottom: 0.6, left: 3, right: 3 }, textColor: [0, 0, 0], overflow: 'linebreak', halign: 'right' },
      columnStyles: { 0: { halign: 'left', cellWidth: labelW }, ...Object.fromEntries(table.columns.map((_, i) => [i + 1, { cellWidth: yearW }])) },
      headStyles: { fontStyle: 'normal', lineColor: [0, 0, 0], lineWidth: { bottom: 0.4 } },
      didParseCell(d) {
        if (d.section === 'head' && d.column.index === 0 && d.row.index > 0) d.cell.styles.halign = 'left';
        if (d.section !== 'body') return;
        const row = rows[d.row.index];
        if (['subtotal', 'total', 'returns'].includes(row.kind)) {
          d.cell.styles.lineColor = [0, 0, 0];
          d.cell.styles.lineWidth = { top: 0.35, bottom: 0.35, left: 0, right: 0 };
        }
        if (row.kind === 'returns') d.cell.styles.fontStyle = 'bold';
        if (d.column.index > 0 && (row.cells[table.columns[d.column.index - 1].key]?.repriced ?? 0) < 0) d.cell.styles.textColor = [178, 34, 34];
      },
      willDrawCell: marks.willDrawCell, didDrawCell: marks.didDrawCell,
      didDrawPage(d) { title(groupIndex > 0 || d.pageNumber > 1); },
    });
    // The notes on this page's rows, under its table.
    y = printNotes(doc, fn.take(), finalY(doc), { x: left, width: Math.min(width, tableW), top: 42, bottom: H - bottom, font: 'times', size: 8, color: [60, 60, 60] });
  });
  // Your changes, after the table: on the last table page when it fits, else on a page of its own.
  if (meta.changes?.length) changesTable(doc, autoTable, meta.changes.map(c => ({ ...c, row: clean(c.row) })), y + 18, { margin, H, bottom, font: 'times', size: 9, ink: [0, 0, 0], grey: [80, 80, 80] });
  if (details) {
    doc.addPage();
    y = 42;
    const paragraph = (text: string, bold = false) => {
      doc.setFont('times', bold ? 'bold' : 'normal'); doc.setFontSize(bold ? 11 : 9); doc.setTextColor(0, 0, 0);
      const lines = doc.splitTextToSize(clean(text), width) as string[];
      if (y + Math.min(lines.length, 3) * 11 > H - bottom) { doc.addPage(); y = 42; }
      for (const line of lines) {
        if (y > H - bottom) { doc.addPage(); y = 42; }
        doc.text(line, margin, y); y += 11;
      }
      y += 6;
    };
    paragraph('Calculation notes and sources', true);
    paragraph('Repriced worksheet. * marks your change.');
    paragraph(repricingSentence(table, meta));
    paragraph(fallbackSentence(table));
    if (table.establishmentNote) paragraph(table.establishmentNote);
    for (const note of rest) paragraph(note);
    if (meta.study) paragraph(`Source study: UC Davis, ${meta.study.title}. ${meta.study.url}`);
    for (const s of meta.series) paragraph(`${s.name}: ${s.source} (${s.unit}). ${s.url}`);
    for (const m of meta.mappingNotes) paragraph(`${m.label}: ${m.series}. ${m.note}`);
  }
  const pages = doc.getNumberOfPages();
  for (let p = 1; p <= pages; p++) {
    doc.setPage(p); doc.setFont('times', 'normal'); doc.setFontSize(8); doc.setTextColor(0, 0, 0);
    if (meta.sourcesUrl) doc.textWithLink('Sources and calculations', margin, H - 37, { url: meta.sourcesUrl });
    doc.text('Cost study repricer | USD per acre. * Your change, listed under Your changes', margin, H - 22);
    doc.text(`${p} / ${pages}`, W - margin, H - 22, { align: 'right' });
  }
  return new Uint8Array(doc.output('arraybuffer'));
}
