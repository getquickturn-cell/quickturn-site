/**
 * Minimum browser surface needed to import the app's modules under Node.
 *
 * Not a DOM implementation — just enough for `cloud.js` to read a session, `store.js` to persist,
 * and the Vue browser build to load. Anything that genuinely needs layout or canvas is exercised
 * in the browser, not here. Import this before any app module.
 */

const store = new Map();

export const localStorageStub = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
  clear: () => store.clear(),
};

/** Reset between tests so one test's saved state cannot leak into the next. */
export const resetStorage = () => store.clear();

/** Seed localStorage directly, to test loading state that already exists. */
export const seedStorage = (key, value) => store.set(key, JSON.stringify(value));

const noopElement = () => ({
  style: {}, dataset: {}, classList: { add() {}, remove() {} },
  setAttribute() {}, removeAttribute() {}, appendChild() {}, remove() {}, click() {},
  addEventListener() {}, removeEventListener() {},
  getContext: () => ({
    fillRect() {}, fillText() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {},
    drawImage() {}, measureText: (t) => ({ width: String(t).length * 8 }),
  }),
  toDataURL: () => 'data:image/png;base64,',
});

globalThis.localStorage = localStorageStub;

globalThis.location = {
  hash: '', pathname: '/app/', search: '', origin: 'https://getquickturn.com',
  href: 'https://getquickturn.com/app/',
};

globalThis.history = { replaceState() {} };

globalThis.document = {
  hidden: false,
  createElement: noopElement,
  body: { appendChild() {} },
  addEventListener() {},
};

globalThis.window = globalThis;

/** No Supabase project configured by default, so tests stay offline unless they opt in. */
globalThis.QT_CONFIG = {};

globalThis.URL.createObjectURL = () => 'blob:stub';
globalThis.URL.revokeObjectURL = () => {};
