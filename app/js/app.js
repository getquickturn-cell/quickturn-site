/**
 * Entry point. Deliberately the only file that touches the DOM at import time, so every other
 * module — including the root component — stays importable by the tests.
 */

import { createApp } from '../vendor/vue.esm-browser.prod.js';
import * as store from './store.js';
import AppRoot from './components/AppRoot.js';

// Load before mount, network after: the first render must already have a profile to read.
store.init();
createApp(AppRoot).mount('#app');
store.boot();
