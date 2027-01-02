const { withAppBuildGradle } = require('expo/config-plugins')

// The release keystore comes from the environment at build time, so it never
// enters android/ or the repository. Without BRIDGE_ANDROID_KEYSTORE the
// release signing config stays empty and Gradle refuses to sign a release;
// debug builds are unaffected.
const RELEASE_CONFIG = `
        release {
            def keystore = System.getenv('BRIDGE_ANDROID_KEYSTORE')
            if (keystore) {
                storeFile file(keystore)
                storeType 'pkcs12'
                storePassword System.getenv('BRIDGE_ANDROID_KEYSTORE_PASSWORD')
                keyAlias System.getenv('BRIDGE_ANDROID_KEY_ALIAS')
                keyPassword System.getenv('BRIDGE_ANDROID_KEY_PASSWORD')
            }
        }`

const DEBUG_CONFIG = /(signingConfigs \{\n\s*debug \{[^}]*\})/
const RELEASE_TYPE = /(buildTypes \{[\s\S]*?\n\s*release \{[\s\S]*?)signingConfig signingConfigs\.debug/

function addReleaseSigning(gradle) {
  if (gradle.includes("System.getenv('BRIDGE_ANDROID_KEYSTORE')")) return gradle
  if (!DEBUG_CONFIG.test(gradle)) {
    throw new Error('with-release-signing: app/build.gradle has no debug signing config to follow')
  }
  if (!RELEASE_TYPE.test(gradle)) {
    throw new Error('with-release-signing: the release build type is not signed with the debug config')
  }
  return gradle
    .replace(DEBUG_CONFIG, `$1${RELEASE_CONFIG}`)
    .replace(RELEASE_TYPE, '$1signingConfig signingConfigs.release')
}

function withReleaseSigning(config) {
  return withAppBuildGradle(config, (gradleConfig) => {
    if (gradleConfig.modResults.language !== 'groovy') {
      throw new Error('with-release-signing: expected a Groovy app/build.gradle')
    }
    gradleConfig.modResults.contents = addReleaseSigning(gradleConfig.modResults.contents)
    return gradleConfig
  })
}

module.exports = withReleaseSigning
module.exports.addReleaseSigning = addReleaseSigning
