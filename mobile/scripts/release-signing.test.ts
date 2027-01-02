import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const { addReleaseSigning } = require('../plugins/with-release-signing.js') as {
  addReleaseSigning: (gradle: string) => string
}

// The part of Expo's app/build.gradle template that the plugin changes.
const TEMPLATE = `android {
    signingConfigs {
        debug {
            storeFile file('debug.keystore')
            storePassword 'android'
            keyAlias 'androiddebugkey'
            keyPassword 'android'
        }
    }
    buildTypes {
        debug {
            signingConfig signingConfigs.debug
        }
        release {
            // Caution! In production, you need to generate your own keystore file.
            signingConfig signingConfigs.debug
            minifyEnabled enableMinifyInReleaseBuilds
        }
    }
}
`

describe('the release signing plugin', () => {
  it('signs a release with the keystore named by the environment', () => {
    const gradle = addReleaseSigning(TEMPLATE)
    const release = gradle.slice(gradle.indexOf('buildTypes {'))
    expect(release).toContain(`debug {
            signingConfig signingConfigs.debug
        }`)
    expect(release).toMatch(/release \{[^}]*signingConfig signingConfigs\.release/)
    expect(release).not.toMatch(/release \{[^}]*signingConfig signingConfigs\.debug/)
    const configs = gradle.slice(gradle.indexOf('signingConfigs {'), gradle.indexOf('buildTypes {'))
    expect(configs).toContain("storeFile file('debug.keystore')")
    for (const name of ['KEYSTORE', 'KEYSTORE_PASSWORD', 'KEY_ALIAS', 'KEY_PASSWORD']) {
      expect(configs).toContain(`System.getenv('BRIDGE_ANDROID_${name}')`)
    }
    expect(configs).toContain("storeType 'pkcs12'")
  })

  it('changes nothing the second time', () => {
    const once = addReleaseSigning(TEMPLATE)
    expect(addReleaseSigning(once)).toBe(once)
  })

  it('stops the prebuild when the template no longer has the expected shape', () => {
    expect(() => addReleaseSigning(TEMPLATE.replace('signingConfig signingConfigs.debug\n            minify', 'minify'))).toThrow(
      /release build type/
    )
    expect(() => addReleaseSigning(TEMPLATE.replace('debug {\n            storeFile', 'other {\n            storeFile'))).toThrow(
      /debug signing config/
    )
  })
})
