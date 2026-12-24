import { invokeApp } from '@/api'

export interface AuthState {
  initialized: boolean
  hasCustomPassword: boolean
  hasDefaultPassword?: boolean
}

export async function getAuthState(): Promise<AuthState> {
  return invokeApp<AuthState>('auth.getState')
}

export async function createInitialPassword(password: string): Promise<boolean> {
  const result = await invokeApp<{ success: boolean }>('auth.createPassword', password)
  return result.success
}

export async function clearAuthSession(): Promise<void> {
  await invokeApp('auth.logout')
}

export async function loginWithSecret(secret: string): Promise<boolean> {
  const result = await invokeApp<{ success: boolean }>('auth.login', secret)
  return result.success
}

export async function isAuthSessionValid(): Promise<boolean> {
  return invokeApp<boolean>('auth.isSessionValid')
}

export async function refreshAuthSessionExpiry(): Promise<boolean> {
  return invokeApp<boolean>('auth.refreshSession')
}

export async function invalidateAuthSessions(): Promise<number> {
  return invokeApp<number>('auth.invalidateSessions')
}
