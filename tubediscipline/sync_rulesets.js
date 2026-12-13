const browserAPI = globalThis.browser || globalThis.chrome;

// Chrome runs this file as the service worker and cannot list several background
// scripts, so it pulls in the preset/budget engine itself. (Firefox loads engine.js and
// background.js through "background.scripts" in the manifest, where importScripts doesn't exist.)
if (typeof importScripts === 'function') {
  importScripts('defaults.js', 'engine.js', 'security.js', 'icon_meter.js', 'background.js');
}

async function syncRulesets() {
  // currently we only have the redirectToSubscriptions ruleset
  const redirectToSubscriptions = (await browserAPI.storage.local.get("redirectToSubscriptions"))["redirectToSubscriptions"];

  // set the redirect_to_subscriptions ruleset
  browserAPI.declarativeNetRequest.updateEnabledRulesets(
    redirectToSubscriptions ?
    {enableRulesetIds: ["redirectToSubscriptions"]} :
    {disableRulesetIds: ["redirectToSubscriptions"]}
  );
}

browserAPI.runtime.onInstalled.addListener(syncRulesets);
browserAPI.runtime.onStartup.addListener(syncRulesets);
// usage/state keys are written every few seconds, only react when the setting itself changed
browserAPI.storage.local.onChanged.addListener((changes) => {
  if ("redirectToSubscriptions" in changes) syncRulesets();
});
