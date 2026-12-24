import { invokeApp } from '@/api'

export async function verifyLoginSecret(secret: string): Promise<boolean> {
  return invokeApp<boolean>('auth.verifyPassword', secret)
}

export async function verifyResetCode(resetCode: string): Promise<boolean> {
  return invokeApp<boolean>('auth.verifyResetCode', resetCode)
}

export async function setCustomSecret(secret: string): Promise<void> {
  await invokeApp('auth.setPassword', secret)
}

export async function clearCustomSecret(): Promise<void> {
  await invokeApp('auth.clearPassword')
}
