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
        <img class="brand-mark" src="../media/quickturn-mark-56.png" alt="" width="28" height="28">
        QuickTurn
        <span v-if="waiting" class="count">{{ waiting }}</span>
      </button>

      <div class="top-right">
        <span v-if="state.cloudStatus" class="cloud">{{ state.cloudStatus }}</span>
        <button class="btn link" @click="openSettings">{{ profile.businessName }} · Settings</button>
      </div>
    </header>

    <main class="page" :class="{ 'page-center': needsSignIn }">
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
