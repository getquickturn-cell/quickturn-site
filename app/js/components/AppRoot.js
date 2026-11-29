/**
 * The root component: the header, and whichever screen is open.
 *
 * Lives here rather than in app.js so the tests can import it. app.js mounts on import, which
 * needs a real DOM, so anything defined there is untestable — and a stray reference in this
 * component's setup() is a white screen for whoever opens the app.
 */

import { computed } from '../../vendor/vue.esm-browser.prod.js';
import * as store from '../store.js';

import InvoicePaper from './InvoicePaper.js';
import JobsView from './JobsView.js';
import ReviewView from './ReviewView.js';
import SettingsView from './SettingsView.js';
import SignIn from './SignIn.js';

export default {
  components: { InvoicePaper, JobsView, ReviewView, SettingsView, SignIn },

  setup() {
    const state = store.state;

    /**
     * Signed out, sign-in is the only thing on screen. The queue and the invoice list both need
     * an account to do anything — showing them empty just invites clicking at dead controls.
     *
     * Settings stays reachable from the header, because the rates and the local backup live
     * there and neither needs an account.
     */
    const needsSignIn = computed(() =>
      state.configured && !state.signedIn && state.view !== 'settings');

    const view = computed(() => {
      if (state.view === 'settings') return 'SettingsView';
      if (needsSignIn.value) return 'SignIn';
      return state.view === 'review' ? 'ReviewView' : 'JobsView';
    });

    return {
      state, view, needsSignIn,
      // Switching mechanic is one of the most frequent actions during the pilot — the team checks
      // invoices across five of them — so it belongs in the header, not buried in Settings.
      pickProfile: (event) => store.selectProfile(event.target.value),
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

      <div class="top-right">
        <span v-if="state.cloudStatus" class="cloud">{{ state.cloudStatus }}</span>

        <!-- Who the next invoice bills as. A native select so the phone shows its own picker
             rather than a hand-built menu that has to be taught to close. -->
        <label class="who">
          <span class="sr-only">Invoicing as</span>
          <select :value="state.currentId" @change="pickProfile">
            <option v-for="p in state.profiles" :key="p.id" :value="p.id">{{ p.businessName }}</option>
          </select>
        </label>

        <button class="icon-btn" @click="openSettings" aria-label="Settings" title="Settings">
          <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor"
               stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="3"></circle>
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
          </svg>
        </button>
      </div>
    </header>

    <main class="page" :class="{ 'page-center': needsSignIn }">
      <component :is="view" />
    </main>

    <InvoicePaper />

    <div class="toast" :class="{ on: state.toast }">{{ state.toast }}</div>
  `,
};
