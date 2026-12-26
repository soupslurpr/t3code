"use strict";

// Keep Expo's `config.name` aligned with existing native Xcode/Gradle project names while setting
// the user-visible launcher display name on iOS and Android to the fork brand.

const { AndroidConfig, withInfoPlist, withStringsXml } = require("expo/config-plugins");

module.exports = function withAppDisplayName(config) {
  const displayName = config.extra?.appDisplayName;
  if (typeof displayName !== "string" || displayName.trim().length === 0) {
    return config;
  }

  let next = withInfoPlist(config, (cfg) => {
    cfg.modResults.CFBundleDisplayName = displayName;
    return cfg;
  });

  next = withStringsXml(next, (cfg) => {
    cfg.modResults = AndroidConfig.Strings.setStringItem(
      [{ $: { name: "app_name", translatable: "false" }, _: displayName }],
      cfg.modResults,
    );
    return cfg;
  });

  return next;
};
