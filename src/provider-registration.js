export function restoreProviderRegistration(pi, { id, previousProvider, previousConfig }) {
  if (previousProvider) pi.registerProvider(previousProvider);
  else if (previousConfig !== undefined) pi.registerProvider(id, previousConfig);
  else pi.unregisterProvider(id);
}

export function restoreProviderRegistrations(pi, activated) {
  for (const registration of [...activated].reverse()) restoreProviderRegistration(pi, registration);
}
