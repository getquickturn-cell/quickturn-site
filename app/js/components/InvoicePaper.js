/**
 * The printable invoice.
 *
 * Hidden on screen and revealed only by the print stylesheet, so "Print / PDF" produces a clean
 * invoice rather than a screenshot of the editor. It mirrors `render-invoice.js` — same fields,
 * same order, same money — because the texted image and the printed page must not disagree about
 * what the customer owes.
 */

import { computed } from '../../vendor/vue.esm-browser.prod.js';
import * as store from '../store.js';
import { calc, money, num, termsOf } from '../core.js';

export default {
  setup() {
    const state = store.state;
    // The document bills as the invoice's own mechanic, same rule as the review screen it
    // sits inside. Settings is the only place that follows the header picker instead.
    const profile = computed(() => store.draftProfile());
    const invoice = computed(() => store.currentInvoice());
    const totals = computed(() => calc(profile.value, state.draft));

    const usDate = (d) => {
      const bits = String(d || '').split('-');
      return bits.length === 3 ? `${+bits[1]}/${+bits[2]}/${bits[0]}` : String(d || '');
    };

    const vehicle = computed(() => [
      state.draft.unit && 'Unit ' + state.draft.unit,
      state.draft.vehicle,
      state.draft.vin && 'VIN ' + state.draft.vin,
      state.draft.mileage && num(state.draft.mileage).toLocaleString('en-US') + ' mi',
    ].filter(Boolean).join('  ·  '));

    return { state, profile, invoice, totals, money, num, termsOf, usDate, vehicle };
  },

  template: `
    <div class="paper">
      <header class="paper-head">
        <div>
          <h1>{{ profile.businessName }}</h1>
          <p v-for="line in [profile.ownerName, profile.phone, profile.email, profile.address].filter(Boolean)"
             :key="line">{{ line }}</p>
        </div>
        <div class="paper-id">
          <p class="paper-label">INVOICE</p>
          <p class="paper-num">#{{ invoice.number }}</p>
          <p>{{ usDate(state.draft.date) }}</p>
          <p>{{ termsOf(profile, state.draft) }}</p>
          <p v-if="state.draft.po">PO {{ state.draft.po }}</p>
        </div>
      </header>

      <section>
        <p class="paper-label">BILL TO</p>
        <p class="paper-strong">{{ state.draft.billTo || '—' }}</p>
        <p v-if="state.draft.billContact">{{ state.draft.billContact }}</p>
        <p v-if="state.draft.billAddress">{{ state.draft.billAddress }}</p>
        <p v-if="vehicle" class="paper-vehicle">{{ vehicle }}</p>
      </section>

      <section v-if="state.draft.work">
        <p class="paper-label">WORK PERFORMED</p>
        <p>{{ state.draft.work }}</p>
      </section>

      <table class="paper-lines">
        <thead>
          <tr><th>Description</th><th>Qty</th><th>Rate</th><th>Amount</th></tr>
        </thead>
        <tbody>
          <tr v-for="(line, i) in totals.lines" :key="i">
            <td>{{ line.desc }}</td>
            <td>{{ line.qty }}{{ line.unit ? ' ' + line.unit : '' }}</td>
            <td>{{ line.rate ? money(line.rate) : '' }}</td>
            <td>{{ money(line.amount) }}{{ line.taxable ? ' *' : '' }}</td>
          </tr>
        </tbody>
        <tfoot>
          <tr><td colspan="3">Subtotal</td><td>{{ money(totals.subtotal) }}</td></tr>
          <tr v-if="totals.tax">
            <td colspan="3">Sales tax ({{ num(profile.partsTax) }}% on parts)</td>
            <td>{{ money(totals.tax) }}</td>
          </tr>
          <tr class="paper-total"><td colspan="3">TOTAL DUE</td><td>{{ money(totals.total) }}</td></tr>
        </tfoot>
      </table>

      <p v-if="totals.lines.some((l) => l.taxable)" class="paper-fine">* taxable</p>

      <section v-if="profile.payInstructions">
        <p class="paper-label">PAYMENT</p>
        <p>{{ profile.payInstructions }}</p>
      </section>

      <section v-if="state.draft.note">
        <p class="paper-label">NOTES</p>
        <p>{{ state.draft.note }}</p>
      </section>
    </div>
  `,
};
