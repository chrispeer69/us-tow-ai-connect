import { describe, expect, it } from 'vitest';
import {
  automaticOutboundVoiceAllowedForSource,
  automaticSmsAllowedForSource,
  defaultAutomaticOutboundVoiceForSource,
  defaultAutomaticSmsForSource,
  defaultGhlBridgeForSource,
  ghlBridgeAllowedForSource,
  integrationSoftwareTypeForSource,
  sourceForIntegrationSoftwareType,
} from './outbound-source-policy';

describe('outbound-source-policy', () => {
  it('defaults US Tow Dispatch to OFF for voice, SMS, and GHL bridge while keeping Towbook ON', () => {
    expect(defaultAutomaticOutboundVoiceForSource('us_tow_dispatch')).toBe(false);
    expect(defaultAutomaticSmsForSource('us_tow_dispatch')).toBe(false);
    expect(defaultGhlBridgeForSource('us_tow_dispatch')).toBe(false);

    expect(defaultAutomaticOutboundVoiceForSource('towbook')).toBe(true);
    expect(defaultAutomaticSmsForSource('towbook')).toBe(true);
    expect(defaultGhlBridgeForSource('towbook')).toBe(true);
  });

  it('honors per-adopter switches and USTD platform kill-switches', () => {
    expect(automaticOutboundVoiceAllowedForSource('us_tow_dispatch', false, undefined, undefined)).toBe(false);
    expect(automaticOutboundVoiceAllowedForSource('us_tow_dispatch', true, undefined, undefined)).toBe(true);
    expect(automaticOutboundVoiceAllowedForSource('us_tow_dispatch', true, undefined, 'false')).toBe(false);

    expect(automaticSmsAllowedForSource('us_tow_dispatch', false, undefined)).toBe(false);
    expect(automaticSmsAllowedForSource('us_tow_dispatch', true, undefined)).toBe(true);
    expect(automaticSmsAllowedForSource('us_tow_dispatch', true, 'false')).toBe(false);

    expect(ghlBridgeAllowedForSource('us_tow_dispatch', false, undefined)).toBe(false);
    expect(ghlBridgeAllowedForSource('us_tow_dispatch', true, undefined)).toBe(true);
    expect(ghlBridgeAllowedForSource('us_tow_dispatch', true, 'false')).toBe(false);
  });

  it('maps between source and softwareType cleanly', () => {
    expect(integrationSoftwareTypeForSource('us_tow_dispatch')).toBe('US_TOW_DISPATCH');
    expect(sourceForIntegrationSoftwareType('US_TOW_DISPATCH')).toBe('us_tow_dispatch');
    expect(integrationSoftwareTypeForSource('towbook')).toBe('TOWBOOK');
    expect(sourceForIntegrationSoftwareType('TOWBOOK')).toBe('towbook');
  });
});
