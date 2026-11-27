/**
 * Connector-level safety gates for automatic customer calls, outbound SMS,
 * and GHL review/tip lifecycle sync.
 *
 * Newly introduced connectors (AAA, US Tow Dispatch) default safely OFF for
 * automatic customer actions until enabled per adopter in Admin -> AI Agent ->
 * Connected adopters. Established sources (Towbook) keep their existing
 * defaults unchanged.
 */

export function automaticOutboundVoiceAllowedForSource(
  source: string,
  integrationEnabled: boolean,
  aaaPlatformEnabled = process.env.AAA_AUTOMATIC_OUTBOUND_VOICE_ENABLED,
  ustdPlatformEnabled = process.env.USTD_AUTOMATIC_OUTBOUND_VOICE_ENABLED,
): boolean {
  if (!integrationEnabled) return false;
  if (source === 'aaa_salesforce') {
    return aaaPlatformEnabled?.trim().toLowerCase() === 'true';
  }
  if (source === 'us_tow_dispatch') {
    return ustdPlatformEnabled?.trim().toLowerCase() !== 'false';
  }
  return true;
}

export function defaultAutomaticOutboundVoiceForSource(source: string): boolean {
  return source !== 'aaa_salesforce' && source !== 'us_tow_dispatch';
}

export function automaticSmsAllowedForSource(
  source: string,
  integrationEnabled: boolean,
  ustdSmsPlatformEnabled = process.env.USTD_AUTOMATIC_SMS_ENABLED,
): boolean {
  if (!integrationEnabled) return false;
  if (source === 'us_tow_dispatch') {
    return ustdSmsPlatformEnabled?.trim().toLowerCase() !== 'false';
  }
  return true;
}

export function defaultAutomaticSmsForSource(source: string): boolean {
  // Keep every existing connector's live SMS behavior untouched; only the new
  // US Tow Dispatch adopter defaults OFF until opted in per adopter.
  return source !== 'us_tow_dispatch';
}

export function ghlBridgeAllowedForSource(
  source: string,
  integrationEnabled: boolean,
  ustdGhlPlatformEnabled = process.env.USTD_GHL_BRIDGE_ENABLED,
): boolean {
  if (!integrationEnabled) return false;
  if (source === 'us_tow_dispatch') {
    return ustdGhlPlatformEnabled?.trim().toLowerCase() !== 'false';
  }
  return true;
}

export function defaultGhlBridgeForSource(source: string): boolean {
  return source !== 'us_tow_dispatch';
}

export function integrationSoftwareTypeForSource(source: string): string | null {
  const norm = source.trim().toLowerCase();
  if (norm === 'towbook') return 'TOWBOOK';
  if (norm === 'aaa_salesforce' || norm === 'aaa_portal' || norm === 'aaa') return 'AAA_PORTAL';
  if (norm === 'us_tow_dispatch' || norm === 'ustd') return 'US_TOW_DISPATCH';
  return null;
}

export function sourceForIntegrationSoftwareType(softwareType: string): string {
  switch (softwareType.trim().toUpperCase()) {
    case 'TOWBOOK':
      return 'towbook';
    case 'AAA_PORTAL':
      return 'aaa_salesforce';
    case 'US_TOW_DISPATCH':
      return 'us_tow_dispatch';
    default:
      return softwareType.trim().toLowerCase();
  }
}
