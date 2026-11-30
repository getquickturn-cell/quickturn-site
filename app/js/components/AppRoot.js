/**
 * The root component: the header, and whichever screen is open.
 *
 * Lives here rather than in app.js so the tests can import it. app.js mounts on import, which
 * needs a real DOM, so anything defined there is untestable — and a stray reference in this
 * component's setup() is a white screen for whoever opens the app.
 */

import { computed } from '../../vendor/vue.esm-browser.prod.js';
import * as store from '../store.js';

import JobsView from './JobsView.js';
import ReviewView from './ReviewView.js';
import SettingsView from './SettingsView.js';
import SignIn from './SignIn.js';

/** Sentinel for the picker's last entry, which adds a mechanic rather than selecting one. */
const ADD_MECHANIC = '__add__';

export default {
  components: { JobsView, ReviewView, SettingsView, SignIn },

  setup() {
    const state = store.state;

    /**
     * Signed out of a configured project, sign-in is the whole app — no queue, no invoice list,
     * and no header controls either.
     *
     * Settings used to stay reachable, on the reasoning that rates and the local backup do not
     * need an account. That was wrong in a way that costs more than the convenience: renaming a
     * profile while signed out makes it count as real local data, and the next sign-in uploads
     * it to the shared cloud as a new mechanic. A signed-out mechanic picker is meaningless on
     * top of that — there is no account for "invoicing as" to mean anything against.
     *
     * With no project configured at all the app is a local invoice builder and everything stays
     * available, because there is no cloud to pollute and nothing to sign in to.
     */
    const signedOut = computed(() => state.configured && !state.signedIn);

    /** Archived mechanics stay out of the picker; Settings is where they come back from. */
    const pickable = computed(() => store.activeProfiles());

    /**
     * What the app is in the middle of, if anything.
     *
     * Drafting and sending both take seconds and both act on the state underneath them, so
     * nothing else may happen while they run. Disabling the one button that started it was not
     * enough: you could still switch mechanic, archive the very texts being drafted, or start a
     * second draft from another tab, and the result would land on whatever was loaded by then.
     */
    const busyLabel = computed(() => {
      if (state.busy === 'draft') return 'QuickTurn AI is reading the texts and drafting the invoice…';
      if (state.busy === 'send') return 'Texting the invoice…';
      return '';
    });

    const view = computed(() => {
      if (signedOut.value) return 'SignIn';
      if (state.view === 'settings') return 'SettingsView';
      return state.view === 'review' ? 'ReviewView' : 'JobsView';
    });

    return {
      state, view, signedOut, pickable, busyLabel, addValue: ADD_MECHANIC,
      // Switching mechanic is one of the most frequent actions during the pilot — the team checks
      // invoices across five of them — so it belongs in the header, not buried in Settings.
      // Adding one rides along in the same menu: it is the same question, "which mechanic".
      pickProfile: (event) => {
        const chosen = event.target.value;
        // Reset the select first, or it keeps showing "Add a mechanic" while a real profile is
        // loading underneath it.
        event.target.value = state.currentId;
        if (chosen === ADD_MECHANIC) store.addProfile();
        else store.selectProfile(chosen);
      },
      openSettings: () => { state.view = 'settings'; },
      goJobs: () => { state.view = 'jobs'; },
    };
  },

  template: `
    <header class="top">
      <button class="brand" @click="goJobs">
        <img class="brand-mark" src="../media/quickturn-mark-56.png" alt="" width="34" height="34">
        QuickTurn
      </button>

      <div v-if="!signedOut" class="top-right">
        <!-- Only ever a problem: success says nothing. -->
        <span v-if="state.cloudStatus" class="cloud" role="status">{{ state.cloudStatus }}</span>

        <!-- Who the next invoice bills as. A native select so the phone shows its own picker
             rather than a hand-built menu that has to be taught to close. -->
        <label class="who">
          <span class="sr-only">Invoicing as</span>
          <select :value="state.currentId" @change="pickProfile">
            <option v-for="p in pickable" :key="p.id" :value="p.id">{{ p.businessName }}</option>
            <option disabled>──────────</option>
            <option :value="addValue">+ Add a mechanic</option>
          </select>
        </label>

        <!-- Marked current when the queue is open, so the header says which screen you are on
             as well as offering the way back to it. -->
        <button class="tab" :class="{ on: state.view === 'jobs' }"
                :aria-current="state.view === 'jobs' ? 'page' : null" @click="goJobs">
          Jobs
        </button>

        <button class="icon-btn" @click="openSettings" aria-label="Settings" title="Settings">
          <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor"
               stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="3"></circle>
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
          </svg>
        </button>
      </div>
    </header>

    <main class="page" :class="{ 'page-center': signedOut }">
      <component :is="view" />
    </main>

    <!-- Blocks the whole app, header included, until the work finishes. -->
    <div v-if="busyLabel" class="working" role="alert" aria-busy="true">
      <div class="working-box">
        <span class="spinner big" aria-hidden="true"></span>
        <p>{{ busyLabel }}</p>
      </div>
    </div>

    <div class="toast" :class="{ on: state.toast }">{{ state.toast }}</div>
  `,
};
