const { AndroidConfig, withAndroidManifest } = require('expo/config-plugins');

const legacyWritePermission = 'android.permission.WRITE_EXTERNAL_STORAGE';

module.exports = function withGalleryStoragePermissions(config) {
  return withAndroidManifest(config, (config) => {
    const manifest = config.modResults.manifest;
    const permissions = manifest['uses-permission'] ?? [];
    for (const permission of permissions) {
      if (permission.$['android:name'] === legacyWritePermission) {
        permission.$['android:maxSdkVersion'] = '28';
      }
    }
    const application = AndroidConfig.Manifest.getMainApplicationOrThrow(config.modResults);
    delete application.$['android:requestLegacyExternalStorage'];
    return config;
  });
};
