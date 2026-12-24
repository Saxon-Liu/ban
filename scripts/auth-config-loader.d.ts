export type AuthConfigSource = 'process.env' | '.env.local' | '.env' | null

export interface LoadedAuthConfig {
  defaultPassword: string
  resetCode: string
  sources: {
    defaultPassword: AuthConfigSource
    resetCode: AuthConfigSource
  }
  envLocalPath: string
  envLocalExists: boolean
}

export interface AuthConfigValidationResult {
  valid: boolean
  missing: string[]
  errors: string[]
}

export const ENV_LOCAL_FILENAME: string
export const DEFAULT_PASSWORD_KEY: string
export const RESET_CODE_KEY: string
export const MIN_SECRET_LENGTH: number

export function parseEnvContent(content: string): Record<string, string>
export function formatEnvValue(value: string): string
export function loadAuthConfig(projectRoot: string): LoadedAuthConfig
export function validateSecretValue(label: string, value: string): string | null
export function validateAuthConfig(config: Pick<LoadedAuthConfig, 'defaultPassword' | 'resetCode'>): AuthConfigValidationResult
export function hashAuthSecret(secret: string): string
export function writeEnvLocalConfig(projectRoot: string, updates: Record<string, string>): string
