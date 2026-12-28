// The app's long-lived pieces, made once: the log, the Keychain store, the
// registry of Macs with their supervisors, and the query cache.

import AsyncStorage from '@react-native-async-storage/async-storage'
import * as Application from 'expo-application'
import * as Device from 'expo-device'
import { ConnectionLog } from '../diagnostics/connection-log'
import { ChatViewStore } from '../chat-list/chat-view'
import { FavoriteStore } from '../composer/controls/favorites'
import { DraftStore } from '../drafts/draft-store'
import { targetFor } from '../host-credentials/credential'
import { CredentialStore } from '../host-credentials/credential-store'
import { keychainStorage } from '../host-credentials/secure-storage'
import { deviceNameFor } from '../pairing/pair'
import { createQueryClient } from '../query/client'
import { HostConnection } from '../transport/connection/host-connection'
import { dialWebSocket } from '../transport/connection/wire'
import { HostRegistry } from '../transport/hosts/host-registry'

export const appVersion = Application.nativeApplicationVersion ?? '0.1.0'
export const appBuild = Application.nativeBuildVersion ?? '0'

/** How this app introduces itself in `protocol/handshake`. */
export const client = { name: 'bridge-phone', version: appVersion }

/** The name a Mac shows for this phone: its model, never the owner's name. */
export const deviceName = deviceNameFor(Device.modelName)

export const connectionLog = new ConnectionLog()

export const credentialStore = new CredentialStore(keychainStorage, (hostId) =>
  connectionLog.add(hostId, 'credential_unreadable')
)

export const hostRegistry = new HostRegistry(
  credentialStore,
  (credential) =>
    new HostConnection({
      target: targetFor(credential),
      dial: dialWebSocket,
      client,
      log: (event, detail) => connectionLog.add(credential.hostId, event, detail),
      onLastGoodEndpoint: (endpoint) => {
        credentialStore.setLastGoodEndpoint(credential.hostId, endpoint).catch(() => {})
      }
    })
)

export const queryClient = createQueryClient()

export const drafts = new DraftStore(AsyncStorage)

export const modelFavorites = new FavoriteStore(AsyncStorage)

export const chatViews = new ChatViewStore(AsyncStorage)
