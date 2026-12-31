/**
 * Admin: each rep's calls per day, outcomes, leads left, and commission.
 *
 * Commission is $50 per mechanic who has made their first payment. Nothing in billing reports a
 * first payment yet, so an admin marks it here against the lead the rep set up; the count and
 * the money owed come from those marks.
 */

import { computed, onMounted, reactive } from '../../../app/vendor/vue.esm-browser.prod.js';
import * as store from '../store.js';
import { localYmd, shortDate } from '../core.js';

export default {
  setup() {
    const s = reactive({ days: 14, loading: true, error: '', data: null, paidOn: {}, busy: '' });

    async function load() {
      s.loading = true;
      const r = await store.admin('stats', { days: s.days });
      s.loading = false;
      if (!r.ok) { s.error = r.error; return; }
      s.error = '';
      s.data = r.data;
    }
    onMounted(load);

    const setDays = (d) => { s.days = d; load(); };

    /** Bar heights for the per-day chart, scaled to the rep's best day. */
    const bars = (perDay) => {
      const entries = Object.entries(perDay || {});
      const max = Math.max(1, ...entries.map(([, n]) => n));
      return entries.map(([day, n]) => ({ day, n, h: Math.round((n / max) * 100) }));
    };

    const outcomeList = (o) => Object.entries(o || {}).filter(([, n]) => n > 0);

    async function markPaid(lead) {
      const on = s.paidOn[lead.pageId] || localYmd();
      s.busy = lead.pageId;
      const r = await store.admin('conversion', { pageId: lead.pageId, firstPaidOn: on });
      s.busy = '';
      if (!r.ok) { store.toast(r.error); return; }
      load();
    }
    async function unmark(lead) {
      s.busy = lead.pageId;
      const r = await store.admin('conversion', { pageId: lead.pageId, firstPaidOn: null });
      s.busy = '';
      if (!r.ok) { store.toast(r.error); return; }
      load();
    }
    async function paidOut(lead, yes) {
      s.busy = lead.pageId;
      const r = await store.admin('conversion', { pageId: lead.pageId, paidOutOn: yes ? localYmd() : null });
      s.busy = '';
      if (!r.ok) { store.toast(r.error); return; }
      load();
    }

    const when = (iso) => {
      const d = new Date(iso);
      return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) + ' '
        + d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    };

    return {
      s, setDays, bars, outcomeList, markPaid, unmark, paidOut, shortDate, when,
      reps: computed(() => (s.data ? s.data.reps : [])),
      today: localYmd(),
    };
  },

  template: `
    <div class="stack">
      <div class="card">
        <div class="card-head">
          <h2>Rep stats</h2>
          <div class="tabs">
            <button v-for="d in [7, 14, 30]" :key="d" class="tab-btn" :class="{ on: s.days === d }" @click="setDays(d)">{{ d }} days</button>
          </div>
        </div>
        <p v-if="s.loading && !s.data" class="hint">Loading…</p>
        <p v-if="s.error" class="note warn">{{ s.error }}</p>
        <p v-if="s.data" class="hint">{{ shortDate(s.data.from) }} to {{ shortDate(s.data.to) }}. Leads left are from each rep's last refresh.</p>
      </div>

      <div v-for="r in reps" :key="r.name" class="card">
        <div class="card-head">
          <h2>{{ r.name }} <span v-if="!r.active" class="tag warn">off</span><span v-if="r.role === 'admin'" class="tag">admin</span></h2>
          <span class="money">\${{ r.commissionOwed }} owed</span>
        </div>

        <div class="kpis">
          <div><b>{{ r.callsTotal }}</b><span>calls</span></div>
          <div><b>{{ r.leadsLeft }}</b><span>new leads left</span></div>
          <div><b>{{ r.followUpsDue }}</b><span>follow-ups due</span></div>
          <div><b>{{ r.paying }}</b><span>paying mechanics</span></div>
        </div>

        <p class="hint">Leads left as of {{ r.syncedAt ? when(r.syncedAt) : 'never (they have not opened the dialer yet)' }}.</p>

        <div class="days" :aria-label="'Calls per day for ' + r.name">
          <div v-for="b in bars(r.perDay)" :key="b.day" class="day" :title="shortDate(b.day) + ': ' + b.n + ' calls'">
            <span class="day-n">{{ b.n || '' }}</span>
            <i :style="{ height: b.h + '%' }"></i>
            <span class="day-label">{{ shortDate(b.day).replace(/^\\w+ /, '') }}</span>
          </div>
        </div>

        <ul v-if="outcomeList(r.outcomes).length" class="chips">
          <li v-for="[k, n] in outcomeList(r.outcomes)" :key="k">{{ k }} <b>{{ n }}</b></li>
        </ul>
        <p v-else class="hint">No calls in this window.</p>

        <template v-if="r.settingUp.length">
          <p class="note sub-head">Set up by {{ r.name }}</p>
          <div v-for="l in r.settingUp" :key="l.pageId" class="conv-row">
            <div class="conv-name">
              <b>{{ l.business || 'Lead' }}</b>
              <span class="hint">set up {{ shortDate(l.on) }}<template v-if="l.firstPaidOn"> · first paid {{ shortDate(l.firstPaidOn) }}</template><template v-if="l.paidOutOn"> · rep paid {{ shortDate(l.paidOutOn) }}</template></span>
            </div>
            <div class="conv-actions">
              <template v-if="!l.firstPaidOn">
                <input type="date" v-model="s.paidOn[l.pageId]" :max="today" aria-label="First payment date">
                <button class="btn" :disabled="s.busy === l.pageId" @click="markPaid(l)">Mark first payment</button>
              </template>
              <template v-else>
                <button v-if="!l.paidOutOn" class="btn green" :disabled="s.busy === l.pageId" @click="paidOut(l, true)">Rep paid $50</button>
                <button v-else class="btn" :disabled="s.busy === l.pageId" @click="paidOut(l, false)">Undo rep paid</button>
                <button class="btn link" :disabled="s.busy === l.pageId" @click="unmark(l)">Not paying</button>
              </template>
            </div>
          </div>
        </template>
      </div>

      <div v-if="s.data && s.data.recent.length" class="card">
        <h2>Latest calls</h2>
        <div v-for="(c, i) in s.data.recent" :key="i" class="call-row">
          <span class="hint">{{ when(c.called_at) }} · {{ c.rep_name }}</span>
          <span><b>{{ c.business || 'Lead' }}</b> → {{ c.outcome }}<template v-if="c.follow_up"> · follow up {{ shortDate(c.follow_up) }}</template></span>
          <span v-if="c.notes" class="hint call-note">{{ c.notes }}</span>
        </div>
      </div>
    </div>
  `,
};
