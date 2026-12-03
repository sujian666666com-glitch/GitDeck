export function loginTimeoutSeconds(settings: { timeoutSeconds?: number }) {
  return settings.timeoutSeconds ?? 30;
}
