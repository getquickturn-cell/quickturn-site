/**
 * Entry point. Deliberately the only file that touches the DOM at import time, so every other
 * module — including the root component — stays importable by the tests.
 */

import { createApp, watchEffect } from '../vendor/vue.esm-browser.prod.js';
import * as store from './store.js';
import AppRoot from './components/AppRoot.js';

// Load before mount, network after: the first render must already have a profile to read.
store.init();
createApp(AppRoot).mount('#app');
store.boot();

// Ages the "waiting 3h" labels without anybody reloading.
store.startClock();

/**
 * Put the waiting count in the tab title.
 *
 * The queue is something people leave open in a background tab, so the one place an alert is
 * guaranteed to be seen is the tab itself. This does not solve the real problem -- nobody is
 * told anything when the app is closed -- but it costs nothing and covers the common case of
 * the app being open and not looked at.
 */
const BASE_TITLE = document.title;
watchEffect(() => {
  const { count, late } = store.waitingStats();
  document.title = count ? `${late ? '(!) ' : ''}(${count}) ${BASE_TITLE}` : BASE_TITLE;
});
