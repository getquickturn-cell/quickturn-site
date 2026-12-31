/**
 * The dialer: today's count, the two queues, one lead at a time, the script, and the log.
 *
 * Laid out the way Danny's page was, top to bottom, because it works and he likes it -- and
 * because on a phone that order is the call itself: who, dial, what to say, how it went.
 */

import { computed, ref } from '../../../app/vendor/vue.esm-browser.prod.js';
import * as store from '../store.js';
import { OUTCOMES, fmtPhone, history, localYmd, telHref } from '../core.js';
import ScriptPanel from './ScriptPanel.js';

export default {
  components: { ScriptPanel },

  setup() {
    const state = store.state;
    const lead = computed(() => store.current());
    const count = computed(() => store.callsToday());
    const goal = computed(() => store.goal());
    const pct = computed(() => Math.min(100, (count.value / goal.value) * 100));
    const total = computed(() => store.list().length);
    const copied = ref('');

    const place = computed(() => (lead.value ? [lead.value.city, lead.value.state].filter(Boolean).join(', ') : ''));
    const past = computed(() => (lead.value ? history(lead.value) : ''));
    const position = computed(() => {
      const l = lead.value;
      if (!l) return '';
      const bits = [`${state.idx + 1} of ${total.value}`];
      if (l.best) bits.push('best first call');
      if (l.mobile) bits.push('mobile');
      if (state.tab === 'fu' && l.status) bits.push(l.status);
      return bits.join(' · ');
    });

    const saveLabel = computed(() => {
      if (state.saving) return 'Saving…';
      return state.picked ? `Save & next  →  ${state.picked}` : 'Pick how the call went';
    });

    // Past the end of a list that still has leads in it means some were skipped, not finished.
    const skipped = computed(() => total.value > 0);
    const emptyTitle = computed(() => {
      if (skipped.value) return 'That\'s the end of the list';
      return state.tab === 'new' ? 'No more new leads' : 'No follow-ups due';
    });
    const emptyBody = computed(() => {
      if (skipped.value) return `You skipped ${total.value} lead${total.value === 1 ? '' : 's'}. Go back to call them, or reload for more.`;
      return state.tab === 'new'
        ? 'You\'ve worked through every new lead you have. Reload to check for more, or ask Danny for another batch.'
        : 'Nobody\'s due for a call back today. Work the New tab.';
    });

    /** Copy the number, falling back to selecting it where the clipboard API is refused. */
    async function copy() {
      if (!lead.value) return;
      const text = fmtPhone(lead.value.phone);
      let ok = false;
      try { await navigator.clipboard.writeText(text); ok = true; } catch {
        try {
          // Not readonly: iOS will not select text in a readonly field, so the copy silently fails.
          const t = document.createElement('textarea');
          t.value = text; t.style.position = 'fixed'; t.style.opacity = '0'; t.style.fontSize = '16px';
          document.body.appendChild(t); t.focus(); t.select(); t.setSelectionRange(0, text.length);
          ok = document.execCommand('copy'); t.remove();
        } catch { ok = false; }
      }
      copied.value = ok ? 'Copied' : 'Hold to copy';
      setTimeout(() => { copied.value = ''; }, 1500);
    }

    /** Save & next, then back up to the new lead: on a phone the rep is at the bottom of the log. */
    async function saveNext() {
      const done = await store.save();
      if (done === 'saved' && typeof window.scrollTo === 'function') window.scrollTo({ top: 0, behavior: 'smooth' });
    }

    /**
     * Reload without losing what the rep is typing: with a lead on screen it merges, so the lead,
     * the notes and the picked outcome all stay. From an empty list it starts the list over.
     */
    const reload = () => store.loadQueue({ force: true, background: !!lead.value });

    const clearFollowUp = () => { state.form.followUp = ''; state.form.followUpTime = ''; };

    return {
      state, lead, skipped, saveNext, reload, clearFollowUp,
      // The server's day (Mountain), the same one it checks a picked date against.
      today: computed(() => state.today || localYmd()),
      callLabel: computed(() => (lead.value ? `Call ${lead.value.business || 'this lead'} at ${fmtPhone(lead.value.phone)}` : '')),
      backToStart: store.backToStart, count, goal, pct, total, place, past, position, saveLabel, emptyTitle, emptyBody,
      copied, copy, outcomes: OUTCOMES, fmtPhone, telHref,
      admin: computed(() => store.isAdmin()),
      newCount: computed(() => state.queues.new.length),
      fuCount: computed(() => state.queues.fu.length),
      setTab: store.setTab,
      pick: store.pick,
      skip: store.skip,
      undo: store.undoCount,
    };
  },

  template: `
    <div>
      <div class="goal-row">
        <h1>Call queue</h1>
        <div class="goal"><b>{{ count }}</b><span>of {{ goal }} calls today</span></div>
      </div>
      <div class="bar" role="progressbar" aria-label="Calls toward today's goal" :aria-valuenow="count" aria-valuemin="0" :aria-valuemax="goal">
        <i :style="{ width: pct + '%' }"></i>
      </div>

      <div class="queue-tabs" role="group" aria-label="Which leads">
        <button class="tab-btn" :class="{ on: state.tab === 'new' }" :aria-pressed="state.tab === 'new'"
                @click="setTab('new')">New <small>{{ newCount }}</small></button>
        <button class="tab-btn" :class="{ on: state.tab === 'fu' }" :aria-pressed="state.tab === 'fu'"
                @click="setTab('fu')">Follow-ups due <small>{{ fuCount }}</small></button>
        <button class="btn link reload" :disabled="state.loading || state.saving" @click="reload">
          {{ state.loading ? 'Loading…' : 'Reload' }}
        </button>
      </div>

      <!-- A good save is confirmed up here, where the screen scrolls to. A failure stays down by
           the button, where the rep still is. -->
      <p v-if="state.msg.text && state.msg.where === 'top' && !state.saving" class="save-msg" :class="{ err: state.msg.err }" role="status" aria-live="polite">{{ state.msg.text }}</p>

      <p v-if="state.warning" class="note warn">{{ state.warning }} Showing the last copy of your leads.</p>

      <div v-if="!state.loaded" class="card state-card">
        <template v-if="state.loadError">
          <b>Can't load your leads</b>
          <p>{{ state.loadError }}</p>
          <button class="btn primary" @click="reload">Try again</button>
        </template>
        <template v-else>
          <span class="spinner big" aria-hidden="true"></span>
          <b>Loading your leads…</b>
          <p>Pulling your next mechanics from the Call Tracker.</p>
        </template>
      </div>

      <div v-else-if="!lead" class="card state-card">
        <b>{{ emptyTitle }}</b>
        <p>{{ emptyBody }}</p>
        <div class="row-2">
          <button v-if="skipped" class="btn primary" @click="backToStart">Back to skipped leads</button>
          <button class="btn" :disabled="state.loading" @click="reload">Reload</button>
        </div>
      </div>

      <article v-else class="lead">
        <p class="pos">{{ position }}</p>
        <h2 class="biz">{{ lead.business || '(no name)' }}</h2>
        <p v-if="place" class="place">{{ place }}</p>
        <p class="owner">Name of owner: <b>{{ lead.owner }}</b></p>

        <div class="callrow">
          <a class="call" :href="telHref(lead.phone)" :aria-label="callLabel">
            <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6.6 10.8a15.1 15.1 0 0 0 6.6 6.6l2.2-2.2a1 1 0 0 1 1-.25 11.4 11.4 0 0 0 3.6.57 1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.25.2 2.45.57 3.6a1 1 0 0 1-.25 1z"/></svg>
            <span>{{ fmtPhone(lead.phone) }}</span>
          </a>
          <button class="copy" aria-label="Copy phone number" @click="copy">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h8"/></svg>
            <span>{{ copied || 'Copy' }}</span>
          </button>
        </div>

        <div class="links">
          <a v-if="lead.website" :href="lead.website" target="_blank" rel="noopener noreferrer">Website</a>
          <a v-if="lead.email" :href="'mailto:' + lead.email">{{ lead.email }}</a>
          <a v-if="admin && lead.url" :href="lead.url" target="_blank" rel="noopener noreferrer">Open in Notion</a>
        </div>

        <p v-if="past" class="prev">{{ past }}</p>
      </article>

      <ScriptPanel />

      <section v-if="lead" class="log" aria-label="Log this call">
        <h3>How'd it go? Pick one, then tap Save &amp; next.</h3>
        <label class="sr-only" for="call-notes">Notes</label>
        <textarea id="call-notes" v-model="state.form.notes" :disabled="state.saving" rows="3"
                  placeholder="Quick notes (who you talked to, their pain, rates…)"></textarea>

        <div class="fu-row">
          <label for="fu-date">Follow-up date</label>
          <input id="fu-date" type="date" :min="today" v-model="state.form.followUp" :disabled="state.saving">
          <label for="fu-time">Time (Mountain)</label>
          <input id="fu-time" type="time" v-model="state.form.followUpTime" :disabled="state.saving || !state.form.followUp">
        </div>
        <p class="calnote">
          Pick a follow-up date and it goes on the QuickTurn Google Calendar too. Add a time for a 15-minute call slot, or leave it blank for an all-day reminder.
          <!-- iOS Safari's date field has no reliable way to empty it, and a date picked by
               accident makes a calendar event. -->
          <button v-if="state.form.followUp" class="btn link" :disabled="state.saving" @click="clearFollowUp">Clear date</button>
        </p>

        <div class="outcomes">
          <button v-for="o in outcomes" :key="o.key" class="outcome" :class="o.kind"
                  :aria-pressed="state.picked === o.key" :disabled="state.saving" @click="pick(o.key)">
            {{ o.key }}
          </button>
        </div>

        <button class="savenext" :disabled="!state.picked || state.saving" @click="saveNext">{{ saveLabel }}</button>
        <div class="row-2">
          <button class="btn" :disabled="state.saving" @click="skip">Skip for now</button>
          <button class="btn" :disabled="!state.canUndo" @click="undo">Undo count</button>
        </div>
      </section>

      <p v-if="state.msg.text && (state.msg.where !== 'top' || state.saving)" class="save-msg" :class="{ err: state.msg.err }" role="status" aria-live="polite">{{ state.msg.text }}</p>
    </div>
  `,
};
