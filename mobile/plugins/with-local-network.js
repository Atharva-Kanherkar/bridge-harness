// The phone dials the Mac at `ws://` on the LAN; every frame on it is sealed
// end to end, so the link needs no TLS. Android refuses cleartext sockets
// from API 28 unless the manifest allows them.
const { withAndroidManifest } = require('expo/config-plugins')

module.exports = function withLocalNetwork(config) {
  return withAndroidManifest(config, (next) => {
    const application = next.modResults.manifest.application?.[0]
    if (!application) throw new Error('AndroidManifest.xml has no <application> to allow the LAN link on.')
    application.$['android:usesCleartextTraffic'] = 'true'
    return next
  })
}
