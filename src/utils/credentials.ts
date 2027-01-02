import { invokeApp } from '@/api'

export async function changeLoginPassword(currentPassword: string, newPassword: string): Promise<boolean> {
  const result = await invokeApp<{ success: boolean }>('auth.changePassword', currentPassword, newPassword)
  return result.success
}

export async function resetLoginPassword(resetCode: string, newPassword: string | null): Promise<boolean> {
  const result = await invokeApp<{ success: boolean }>('auth.resetPassword', resetCode, newPassword)
  return result.success
}
