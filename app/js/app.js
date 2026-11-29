/**
 * Root component and mount.
 *
 * One screen at a time, chosen by `state.view`. The header is the only thing on every screen:
 * which mechanic is loaded, whether the cloud is keeping up, and the way into Settings.
 */

import { computed, createApp } from '../vendor/vue.esm-browser.prod.js';
import * as store from './store.js';

import InvoicePaper from './components/InvoicePaper.js';
import JobsView from './components/JobsView.js';
import ReviewView from './components/ReviewView.js';
import SettingsView from './components/SettingsView.js';
import SignIn from './components/SignIn.js';

const App = {
  components: { InvoicePaper, JobsView, ReviewView, SettingsView, SignIn },

  setup() {
    const state = store.state;
    const profile = computed(() => store.profile());

    const view = computed(() => {
      if (state.view === 'settings') return 'SettingsView';
      return state.view === 'review' ? 'ReviewView' : 'JobsView';
    });

    /**
     * The sign-in card sits above whichever screen is open rather than replacing it. Settings has
     * to stay reachable while signed out — that is where a mechanic's rates and the local backup
     * live, and neither needs an account — and an unsigned user can still write an invoice.
     */
    const needsSignIn = computed(() =>
      state.configured && !state.signedIn && state.view !== 'settings');

    const waiting = computed(() => state.inbox.length);

    return {
      state, profile, view, waiting, needsSignIn,
      openSettings: () => { state.view = 'settings'; },
      goJobs: () => { state.view = 'jobs'; },
    };
  },

  template: `
    <header class="top">
      <button class="brand" @click="goJobs">
        QuickTurn
        <span v-if="waiting" class="count">{{ waiting }}</span>
      </button>

      <div class="top-right">
        <span v-if="state.cloudStatus" class="cloud">{{ state.cloudStatus }}</span>
        <button class="btn link" @click="openSettings">{{ profile.businessName }} · Settings</button>
      </div>
    </header>

    <main class="page">
      <SignIn v-if="needsSignIn" />
      <component :is="view" />
    </main>

    <InvoicePaper />

    <div class="toast" :class="{ on: state.toast }">{{ state.toast }}</div>
  `,
};

// Load before mount, network after: the first render must already have a profile to read.
store.init();
createApp(App).mount('#app');
store.boot();
