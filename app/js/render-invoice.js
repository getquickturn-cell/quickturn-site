/**
 * Draw a finished invoice onto a canvas and return it as base64 PNG.
 *
 * Why draw it by hand instead of screenshotting the DOM: the Edge Function texts this image as an
 * MMS attachment, and A2P registration forbids links — so this image *is* the invoice the
 * mechanic's customer sees. It has to be legible on a phone, identical every time, and produced
 * without a CDN library, because `main` deploys as a raw file copy with no build step.
 *
 * Laid out in a single top-to-bottom pass: every draw call advances `y`, so there is no second
 * measuring pass to drift out of sync with the first.
 */

import { calc, money, num } from './core.js';

const W = 1000;              // Readable on a phone at full width, small enough to stay well
const PAD = 56;              // under the Edge Function's 1.4MB base64 ceiling.
const INK = '#111827';
const MUTED = '#6b7280';
const LINE = '#d1d5db';
const ACCENT = '#0f172a';

const font = (size, weight = 400) =>
  `${weight} ${size}px ui-sans-serif, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif`;

/** Split text into lines that fit `maxWidth`, breaking on words and hard-breaking long tokens. */
function wrap(ctx, text, maxWidth) {
  const out = [];
  for (const paragraph of String(text || '').split(/\n+/)) {
    let line = '';
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const candidate = line ? line + ' ' + word : word;
      if (ctx.measureText(candidate).width <= maxWidth) { line = candidate; continue; }
      if (line) out.push(line);
      // A single token wider than the column (a VIN, a long part number) is cut to fit.
      if (ctx.measureText(word).width > maxWidth) {
        let chunk = '';
        for (const ch of word) {
          if (ctx.measureText(chunk + ch).width > maxWidth) { out.push(chunk); chunk = ch; }
          else chunk += ch;
        }
        line = chunk;
      } else line = word;
    }
    if (line) out.push(line);
  }
  return out.length ? out : [''];
}

const usDate = (d) => {
  const bits = String(d || '').split('-');
  return bits.length === 3 ? `${+bits[1]}/${+bits[2]}/${bits[0]}` : String(d || '');
};

/**
 * Measure first, then draw. The canvas has to be sized before anything is painted, and the height
 * depends on how much the work description and the line items wrap — so this walks the same
 * layout twice against an offscreen context, once to total the height and once to paint.
 */
export function renderInvoicePng(profile, invoice) {
  const job = invoice.job;
  const totals = calc(profile, job);

  // Pass 1: height.
  const probe = document.createElement('canvas').getContext('2d');
  const height = layout(probe, profile, invoice, totals, false);

  // Pass 2: paint.
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, height);
  layout(ctx, profile, invoice, totals, true);

  return canvas.toDataURL('image/png').split(',')[1];
}

/**
 * The layout itself. `paint` false means measure only — every helper checks it before drawing, so
 * the two passes cannot diverge.
 */
function layout(ctx, p, invoice, totals, paint) {
  const job = invoice.job;
  const right = W - PAD;
  const colWidth = W - PAD * 2;
  let y = PAD;

  const text = (str, x, size, weight, color, align = 'left') => {
    ctx.font = font(size, weight);
    if (paint) {
      ctx.fillStyle = color;
      ctx.textAlign = align;
      ctx.fillText(str, x, y);
    }
  };

  const block = (str, x, size, weight, color, maxWidth, lineHeight) => {
    ctx.font = font(size, weight);
    const lines = wrap(ctx, str, maxWidth);
    for (const line of lines) {
      if (paint) {
        ctx.fillStyle = color;
        ctx.textAlign = 'left';
        ctx.fillText(line, x, y);
      }
      y += lineHeight;
    }
  };

  const rule = (color = LINE) => {
    if (paint) {
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(PAD, y + 0.5);
      ctx.lineTo(right, y + 0.5);
      ctx.stroke();
    }
    y += 1;
  };

  // --- Header: business on the left, invoice identity on the right --------------------
  const headerTop = y;
  y += 34;
  text(p.businessName || 'Mobile diesel service', PAD, 34, 700, ACCENT);
  y += 26;
  for (const line of [p.ownerName, p.phone, p.email, p.address].filter(Boolean)) {
    text(line, PAD, 15, 400, MUTED);
    y += 21;
  }
  const leftBottom = y;

  // The right column starts level with the business name and is laid out independently.
  y = headerTop + 30;
  text('INVOICE', right, 22, 700, MUTED, 'right');
  y += 34;
  text('#' + invoice.number, right, 30, 700, ACCENT, 'right');
  y += 26;
  text(usDate(job.date), right, 15, 400, MUTED, 'right');
  y += 21;
  text(p.terms || 'Due on receipt', right, 15, 400, MUTED, 'right');
  y += 21;
  if (job.po) { text('PO ' + job.po, right, 15, 400, MUTED, 'right'); y += 21; }

  y = Math.max(leftBottom, y) + 16;
  rule(ACCENT);
  y += 34;

  // --- Bill to -----------------------------------------------------------------------
  text('BILL TO', PAD, 12, 700, MUTED);
  y += 24;
  text(job.billTo || '—', PAD, 19, 700, INK);
  y += 24;
  for (const line of [job.billContact, job.billAddress].filter(Boolean)) {
    block(line, PAD, 15, 400, MUTED, colWidth * 0.55, 21);
  }

  // --- Vehicle ----------------------------------------------------------------------
  const vehicle = [
    job.unit && 'Unit ' + job.unit,
    job.vehicle,
    job.vin && 'VIN ' + job.vin,
    job.mileage && num(job.mileage).toLocaleString('en-US') + ' mi',
  ].filter(Boolean).join('  ·  ');
  if (vehicle) {
    y += 10;
    block(vehicle, PAD, 15, 400, INK, colWidth, 21);
  }

  // --- Work performed ----------------------------------------------------------------
  if (String(job.work || '').trim()) {
    y += 20;
    text('WORK PERFORMED', PAD, 12, 700, MUTED);
    y += 24;
    block(job.work, PAD, 16, 400, INK, colWidth, 24);
  }

  // --- Line items --------------------------------------------------------------------
  y += 28;
  const xQty = PAD + 470;
  const xRate = PAD + 640;
  const xAmount = right;

  text('DESCRIPTION', PAD, 12, 700, MUTED);
  text('QTY', xQty, 12, 700, MUTED, 'right');
  text('RATE', xRate, 12, 700, MUTED, 'right');
  text('AMOUNT', xAmount, 12, 700, MUTED, 'right');
  y += 14;
  rule();
  y += 26;

  for (const l of totals.lines) {
    const descWidth = xQty - PAD - 90;
    ctx.font = font(16, 400);
    const lines = wrap(ctx, l.desc, descWidth);

    // The numeric columns sit on the first line of a wrapped description.
    text(lines[0], PAD, 16, 400, INK);
    const qty = l.unit ? `${l.qty} ${l.unit}` : String(l.qty);
    text(qty, xQty, 16, 400, MUTED, 'right');
    text(l.rate ? money(l.rate) : '', xRate, 16, 400, MUTED, 'right');
    text(money(l.amount) + (l.taxable ? ' *' : ''), xAmount, 16, 500, INK, 'right');
    y += 24;

    for (const extra of lines.slice(1)) { text(extra, PAD, 16, 400, INK); y += 24; }
    y += 6;
  }

  if (!totals.lines.length) {
    text('No charges on this invoice yet.', PAD, 16, 400, MUTED);
    y += 30;
  }

  // --- Totals ------------------------------------------------------------------------
  y += 4;
  rule();
  y += 30;

  const totalRow = (label, value, size, weight, color) => {
    text(label, xRate, size, weight, color, 'right');
    text(value, xAmount, size, weight, color, 'right');
  };

  totalRow('Subtotal', money(totals.subtotal), 16, 400, MUTED);
  y += 26;
  if (totals.tax) {
    totalRow(`Sales tax (${num(p.partsTax)}% on parts)`, money(totals.tax), 16, 400, MUTED);
    y += 26;
  }
  y += 6;
  totalRow('TOTAL DUE', money(totals.total), 24, 700, ACCENT);
  y += 20;
  rule(ACCENT);
  y += 34;

  if (totals.lines.some((l) => l.taxable)) {
    text('* taxable', PAD, 13, 400, MUTED);
    y += 24;
  }

  // --- Payment and notes --------------------------------------------------------------
  if (String(p.payInstructions || '').trim()) {
    text('PAYMENT', PAD, 12, 700, MUTED);
    y += 22;
    block(p.payInstructions, PAD, 15, 400, INK, colWidth, 22);
    y += 10;
  }
  if (String(job.note || '').trim()) {
    text('NOTES', PAD, 12, 700, MUTED);
    y += 22;
    block(job.note, PAD, 15, 400, MUTED, colWidth, 22);
  }

  return Math.ceil(y + PAD);
}
