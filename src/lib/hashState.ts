// The controls live in the URL hash so a loan officer can paste one link into a credit memo. A link reopens exactly what
// its sender saw: the table shown and every edit, so the Your changes panel and the downloads match.

export interface HashState {
  crop: string | null;
  study: string | null;
  target: string | null;     // 'YYYY-MM'
  rate: number | null;       // yearly operating rate as a fraction; null means the study's own
  crRate: number | null;     // yearly capital recovery rate for the establishment charge as a fraction; null means the study's own
  acres: number;
  /** 'production' when the mature production table is shown, so a shared link opens on the table its sender saw. Absent,
   *  the study's establishment table opens when it has one, as links made before this did. */
  table?: 'production';
  /** Lender edits to gross returns, keyed like the engine's overrides: 'ret-0:price', 'ret-0:quantity', 'ret-0:total', 'gross:total'.
   *  In the URL each is one parameter, e.g. 'ret-0.price=1.75'. They belong to the study and clear when the study changes. */
  returns: Record<string, number>;
  // Labor edits ride along the same way: 'op-3:laborHours' is 'op-3.laborHours=1.5', 'wage:machine' is 'wage.machine=31.5'.
  /** Typed dollar figures, keyed '<row>:<column>' like the engine's overrides ('op-3:labor', 'income:y2'). In the URL
   *  'c.op-3.labor=1234'. Present only when there is one; they belong to the study and the table shown. */
  costs?: Record<string, number>;
  /** Typed adjustment factors, keyed like the costs. In the URL 'f.op-3.labor=1.1'. */
  factors?: Record<string, number>;
  /** The establishment sale price, for a study whose price is not stored as a return line's ('ret-<i>:price'). */
  sale?: number;
}

export const DEFAULT_HASH: HashState = { crop: null, study: null, target: null, rate: null, crRate: null, acres: 1, returns: {} };

// Machine time edits too: 'op-3:machineHours' is 'op-3.machineHours=0.8'.
const RETURN_PARAM = /^(ret-\d+|gross)\.(price|quantity|total)$|^(op-\d+)\.(laborHours|machineHours)$|^(wage)\.(machine|general)$/;
/** A typed cost or factor: 'c.' or 'f.', a row id ('op-3', 'oh-0', 'interest', 'income'), a column key ('labor', 'y2'). */
const EDIT_PARAM = /^([cf])\.([a-z]+(?:-[a-z0-9]+)*)\.([A-Za-z]+\d*)$/;

const byKey = ([a]: [string, number], [b]: [string, number]) => a.localeCompare(b, 'en', { numeric: true });

export function parseHash(hash: string): HashState {
  const q = new URLSearchParams(hash.replace(/^#/, ''));
  const rate = q.get('rate');
  const crRate = q.get('crrate');
  const pctOf = (v: string | null) => v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) / 100 : null;
  const acres = Number(q.get('acres'));
  const returns: Record<string, number> = {};
  const costs: Record<string, number> = {};
  const factors: Record<string, number> = {};
  for (const [k, v] of q) {
    if (v === '' || !Number.isFinite(Number(v))) continue;
    const m = k.match(RETURN_PARAM);
    if (m) { returns[k.replace('.', ':')] = Number(v); continue; }
    const e = k.match(EDIT_PARAM);
    if (e && (e[1] === 'c' || Number(v) >= 0)) (e[1] === 'c' ? costs : factors)[`${e[2]}:${e[3]}`] = Number(v);
  }
  const sale = q.get('sale');
  return {
    crop: q.get('crop'),
    study: q.get('study'),
    target: /^\d{4}-\d{2}$/.test(q.get('target') ?? '') ? q.get('target') : null,
    rate: pctOf(rate),
    crRate: pctOf(crRate),
    acres: Number.isFinite(acres) && acres > 0 ? acres : 1,
    ...(q.get('table') === 'production' ? { table: 'production' as const } : {}),
    returns,
    ...(Object.keys(costs).length ? { costs } : {}),
    ...(Object.keys(factors).length ? { factors } : {}),
    ...(sale !== null && sale !== '' && Number.isFinite(Number(sale)) && Number(sale) >= 0 ? { sale: Number(sale) } : {}),
  };
}

export function serializeHash(s: HashState): string {
  const q = new URLSearchParams();
  if (s.crop) q.set('crop', s.crop);
  if (s.study) q.set('study', s.study);
  if (s.target) q.set('target', s.target);
  if (s.rate !== null) q.set('rate', String(Math.round(s.rate * 10000) / 100));
  if (s.crRate !== null) q.set('crrate', String(Math.round(s.crRate * 10000) / 100));
  if (s.acres !== 1) q.set('acres', String(s.acres));
  if (s.table === 'production') q.set('table', 'production');
  for (const [k, v] of Object.entries(s.returns ?? {}).sort(byKey)) {
    const param = k.replace(':', '.');
    if (RETURN_PARAM.test(param) && Number.isFinite(v)) q.set(param, String(v));
  }
  if (s.sale != null && Number.isFinite(s.sale)) q.set('sale', String(s.sale));
  for (const [prefix, edits] of [['c', s.costs], ['f', s.factors]] as const) {
    for (const [k, v] of Object.entries(edits ?? {}).sort(byKey)) {
      const param = `${prefix}.${k.replace(':', '.')}`;
      if (EDIT_PARAM.test(param) && Number.isFinite(v)) q.set(param, String(v));
    }
  }
  const out = q.toString();
  return out ? `#${out}` : '';
}
