/**
 * Entry point for the rep dialer. The only file that touches the DOM at import time, so every
 * other module -- the root component included -- stays importable by the tests.
 */

import { createApp, watchEffect } from '../../app/vendor/vue.esm-browser.prod.js';
import * as store from './store.js';
import SalesRoot from './components/SalesRoot.js';

store.init();
createApp(SalesRoot).mount('#app');
store.boot();
store.startRefresh();

// Today's count in the tab title, for a dialer left open in a background tab.
const BASE_TITLE = document.title;
watchEffect(() => {
  document.title = store.state.me ? `(${store.callsToday()}/${store.goal()}) ${BASE_TITLE}` : BASE_TITLE;
});
