/**
 * Settings: who the mechanic is, what they charge, and the backup escape hatch.
 *
 * Deliberately out of the invoicing flow. These values are set once when a mechanic is onboarded
 * and then rarely touched, so on the old page they occupied the two cards at the very top — above
 * the work. Moving them here is most of what made the main screen readable.
 */

import { computed } from '../../vendor/vue.esm-browser.prod.js';
import * as store from '../store.js';
import { normPhone } from '../core.js';

export default {
  setup() {
    const state = store.state;
    const profile = computed(() => store.profile());

    /**
     * The number `sms-inbound` matches an incoming text against, shown back in the exact form it
     * is stored in. A mechanic texting from a number that is not this one gets "we don't
     * recognise this number", and the reason is invisible unless it is spelled out here.
     */
    const smsMatch = computed(() => normPhone(profile.value.textFrom || profile.value.phone));

    async function onRestore(event) {
      const file = event.target.files[0];
      if (file) await store.restoreBackup(file);
      event.target.value = '';
    }

    /**
     * Removing a mechanic also removes every invoice for them, including sent ones. That is not
     * recoverable from the cloud, so it asks first — the one place in the app that does.
     */
    function confirmRemove() {
      const p = profile.value;
      const count = state.invoices.filter((i) => i.profileId === p.id).length;
      const warning = count
        ? `Remove ${p.businessName} and permanently delete ${count} invoice${count > 1 ? 's' : ''}?`
        : `Remove ${p.businessName}?`;
      if (window.confirm(warning)) store.deleteProfile(p.id);
    }

    return {
      state, profile, smsMatch, onRestore, confirmRemove,
      touch: store.touchProfile,
      selectProfile: store.selectProfile,
      addProfile: store.addProfile,
      downloadBackup: store.downloadBackup,
      downloadAllCsv: store.downloadAllCsv,
      signOut: store.signOut,
      syncNow: store.syncNow,
      back: () => { state.view = 'jobs'; },
    };
  },

  template: `
    <div class="stack">
      <div class="card">
        <div class="card-head">
          <h2>Mechanic</h2>
          <button class="btn link" @click="back">← Jobs</button>
        </div>

        <div class="row wrap">
          <button v-for="p in state.profiles" :key="p.id"
                  class="btn pick" :class="{ on: p.id === state.currentId }"
                  @click="selectProfile(p.id)">
            {{ p.businessName }}
          </button>
          <button class="btn" @click="addProfile">+ Add mechanic</button>
        </div>
      </div>

      <div class="card">
        <h2>Business details</h2>
        <label>Business name <input v-model="profile.businessName" @input="touch"></label>
        <div class="grid-2">
          <label>Owner name <input v-model="profile.ownerName" @input="touch"></label>
          <label>Email <input v-model="profile.email" type="email" @input="touch"></label>
          <label>Business phone <input v-model="profile.phone" inputmode="tel" @input="touch"></label>
          <label>Cell they text from <span class="opt">if different</span>
            <input v-model="profile.textFrom" inputmode="tel" @input="touch">
          </label>
        </div>
        <label>Address <input v-model="profile.address" @input="touch"></label>

        <p class="note" :class="smsMatch ? '' : 'warn'">
          <template v-if="smsMatch">
            Texts from <b>{{ smsMatch }}</b> will be matched to this mechanic.
          </template>
          <template v-else>
            No phone number set — texts from this mechanic will not be recognised.
          </template>
        </p>
      </div>

      <div class="card">
        <h2>Rates</h2>
        <div class="grid-2">
          <label>Labor rate <span class="opt">per hour</span>
            <input v-model="profile.laborRate" inputmode="decimal" @input="touch">
          </label>
          <label>Drive rate <span class="opt">per hour</span>
            <input v-model="profile.driveRate" inputmode="decimal" @input="touch">
          </label>
          <label>Road-call fee
            <input v-model="profile.roadCallFee" inputmode="decimal" @input="touch">
          </label>
          <label>Shop supplies <span class="opt">per job, 0 for none</span>
            <input v-model="profile.shopSupplies" inputmode="decimal" @input="touch">
          </label>
          <label>Parts markup <span class="opt">% this mechanic adds to their cost</span>
            <input v-model="profile.partsMarkup" inputmode="decimal" @input="touch">
          </label>
          <label>Sales tax on parts <span class="opt">%</span>
            <input v-model="profile.partsTax" inputmode="decimal" @input="touch">
          </label>
          <label>Payment terms <input v-model="profile.terms" @input="touch"></label>
          <label>Next invoice number
            <input v-model="profile.nextNumber" inputmode="numeric" @input="touch">
          </label>
        </div>
        <label>How to pay <span class="opt">printed on every invoice</span>
          <textarea v-model="profile.payInstructions" rows="2" @input="touch"
                    placeholder="Zelle to 555-0100, or check to Smith Diesel LLC."></textarea>
        </label>
      </div>

      <div class="card">
        <h2>Account</h2>
        <p class="note">
          <template v-if="state.signedIn">
            Signed in<template v-if="state.email"> as <b>{{ state.email }}</b></template>.
            Invoices sync to the cloud and are shared with the team.
          </template>
          <template v-else>Not signed in. Invoices save in this browser only.</template>
        </p>
        <div class="row wrap">
          <button v-if="state.signedIn" class="btn" @click="syncNow">Sync now</button>
          <button v-if="state.signedIn" class="btn" @click="signOut">Sign out</button>
        </div>
      </div>

      <div class="card">
        <h2>Backup</h2>
        <p class="note">A backup is the only copy if this browser's storage is cleared.</p>
        <div class="row wrap">
          <button class="btn" @click="downloadBackup">Download backup</button>
          <label class="btn file">
            Restore backup
            <input type="file" accept="application/json" @change="onRestore">
          </label>
          <button class="btn" @click="downloadAllCsv">All invoices as CSV</button>
        </div>
      </div>

      <div class="card danger">
        <h2>Remove this mechanic</h2>
        <p class="note">Deletes {{ profile.businessName }} and every invoice for them.</p>
        <button class="btn warn-btn" @click="confirmRemove">
          Remove {{ profile.businessName }}
        </button>
      </div>
    </div>
  `,
};
