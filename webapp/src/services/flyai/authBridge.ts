/** 认证态桥接：打破 client.ts 与 auth.ts 的循环引用。 */

type AuthBridge = {
  getToken: () => string | null
  onSessionExpired: () => void
}

let bridge: AuthBridge = {
  getToken: () => null,
  onSessionExpired: () => undefined,
}

export const registerAuthBridge = (next: AuthBridge): void => {
  bridge = next
}

export const getAuthToken = (): string | null => bridge.getToken()

export const notifySessionExpired = (): void => {
  bridge.onSessionExpired()
}
