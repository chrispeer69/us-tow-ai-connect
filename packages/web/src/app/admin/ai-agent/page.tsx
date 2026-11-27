'use client';
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { api } from '@/lib/utils';

type Policy = 'AI_HANDLES' | 'TRANSFER' | 'NOT_OFFERED';
type OutboundCallMode = 'AUTO' | 'MANUAL_ONLY' | 'OFF';
type Service = {
  enabled: boolean;
  classes: Record<string, Policy>;
};

type IntegrationVoiceConfig = {
  softwareType: string;
  sessionStatus: string;
  automaticOutboundVoiceEnabled: boolean;
  automaticSmsEnabled: boolean;
  ghlBridgeEnabled: boolean;
  platformAllowed: boolean;
  smsPlatformAllowed: boolean;
  ghlPlatformAllowed: boolean;
};

const INTEGRATION_LABELS: Record<string, string> = {
  TOWBOOK: 'Towbook',
  AAA_PORTAL: 'AAA Portal',
  US_TOW_DISPATCH: 'US Tow Dispatch',
  TOWLOGS: 'TowLogs',
  OMADI: 'Omadi',
};

const SERVICES = [
  'Towing',
  'Jump Start',
  'Tire Change',
  'Fuel Delivery',
  'Lockout Service',
  'Winch Out & Recovery',
];

const SERVICE_HELP: Record<string, string> = {
  Towing: 'Standard tow confirmations and repair-shop flip opportunities.',
  'Jump Start': 'Battery or no-start support calls when enabled.',
  'Tire Change': 'Flat tire and spare or tire-change support calls.',
  'Fuel Delivery': 'Out-of-fuel support calls.',
  'Lockout Service': 'Locked-out customer support calls.',
  'Winch Out & Recovery': 'Recovery calls with photo-readiness guidance.',
};

interface AgentConfig {
  greetingMessage: string;
  defaultEtaMins: number;
  impoundEnabled: boolean;
  outboundCallMode?: OutboundCallMode;
  testModeEnabled?: boolean;
  testOverrideNumber?: string | null;
  serviceToggles: Record<string, Service>;
  integrations?: IntegrationVoiceConfig[];
}

export default function AiAgentPage() {
  // Preserve legacy API fields while the UI focuses on active outbound controls.
  const [greeting, setGreeting] = useState('');
  const [defaultEta, setDefaultEta] = useState(45);
  const [impoundEnabled, setImpoundEnabled] = useState(false);
  const [outboundCallMode, setOutboundCallMode] = useState<OutboundCallMode>('AUTO');
  const [testModeEnabled, setTestModeEnabled] = useState(false);
  const [testOverrideNumber, setTestOverrideNumber] = useState('');
  const [serviceToggles, setServiceToggles] = useState<Record<string, Service>>({});
  const [integrations, setIntegrations] = useState<IntegrationVoiceConfig[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [hasChanges, setHasChanges] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedMessage, setSavedMessage] = useState<string | null>(null);

  useEffect(() => {
    void fetchConfig();
  }, []);

  async function fetchConfig() {
    setLoading(true);
    try {
      const data = await api<AgentConfig>('/v1/admin/agent-config');
      setGreeting(data.greetingMessage ?? '');
      setDefaultEta(data.defaultEtaMins ?? 45);
      setImpoundEnabled(Boolean(data.impoundEnabled));
      setOutboundCallMode(data.outboundCallMode ?? 'AUTO');
      setTestModeEnabled(data.testModeEnabled === true);
      setTestOverrideNumber(data.testOverrideNumber ?? '');
      setServiceToggles(normalizeToggles(data.serviceToggles ?? {}));
      setIntegrations(data.integrations ?? []);
      setHasChanges(false);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }

  function mutate<T>(setter: (v: T) => void, value: T) {
    setter(value);
    setHasChanges(true);
    setSavedMessage(null);
  }

  async function save() {
    setSaving(true);
    setError(null);
    try {
      await api('/v1/admin/agent-config', {
        method: 'PUT',
        json: {
          greetingMessage: greeting,
          defaultEtaMins: defaultEta,
          impoundEnabled,
          outboundCallMode,
          testModeEnabled,
          testOverrideNumber: testOverrideNumber.trim() || null,
          integrationOutboundCalls: Object.fromEntries(
            integrations.map((integration) => [
              integration.softwareType,
              integration.automaticOutboundVoiceEnabled,
            ]),
          ),
          integrationSms: Object.fromEntries(
            integrations.map((integration) => [
              integration.softwareType,
              integration.automaticSmsEnabled,
            ]),
          ),
          integrationGhlBridge: Object.fromEntries(
            integrations.map((integration) => [
              integration.softwareType,
              integration.ghlBridgeEnabled,
            ]),
          ),
          serviceToggles,
        },
      });
      setHasChanges(false);
      setSavedMessage('Saved');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-6 max-w-4xl">
      <div className="flex items-center justify-between">
        <header>
          <h1 className="text-3xl font-bold">AI Agent Configuration</h1>
          <p className="text-zinc-400 mt-1">
            Control outbound AI calls and which service types the AI can handle.
          </p>
        </header>
        <div className="flex items-center gap-3">
          {hasChanges && (
            <span className="text-xs text-amber-400">Unsaved changes</span>
          )}
          {savedMessage && !hasChanges && (
            <span className="text-xs text-emerald-400">{savedMessage}</span>
          )}
          <Button onClick={save} disabled={!hasChanges || saving}>
            {saving ? <Spinner className="mr-2" /> : null}
            Save Changes
          </Button>
        </div>
      </div>

      {error && <p className="text-sm text-red-400">{error}</p>}

      {loading ? (
        <div className="flex items-center gap-2 text-zinc-400">
          <Spinner /> Loading config...
        </div>
      ) : (
        <Tabs defaultValue="general" className="space-y-4">
          <TabsList>
            <TabsTrigger value="general">General</TabsTrigger>
            <TabsTrigger value="adopters">Connected adopters</TabsTrigger>
          </TabsList>

          <TabsContent value="general" className="space-y-6">
            <Card>
            <CardHeader>
              <CardTitle>Outbound AI Calls</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <Select
                value={outboundCallMode}
                onValueChange={(v) => mutate(setOutboundCallMode, v as OutboundCallMode)}
              >
                <SelectTrigger className="max-w-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="AUTO">Auto</SelectItem>
                  <SelectItem value="MANUAL_ONLY">Manual only</SelectItem>
                  <SelectItem value="OFF">Off</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-sm text-zinc-400">
                Auto allows eligible jobs to be called automatically. Manual only disables automatic
                calls but keeps the Command Center call button available. Off disables outbound AI
                calls for this account.
              </p>

              <div className="mt-5 rounded-lg border border-zinc-200 bg-white p-4 text-zinc-900 shadow-sm">
                <div className="flex items-start justify-between gap-4">
                  <div>
                    <div className="font-semibold text-zinc-900">Test mode</div>
                    <p className="mt-1 text-sm text-zinc-600">
                      Route this tenant's outbound AI calls to a test phone before calling real customers.
                    </p>
                    <p className="mt-1 text-xs text-zinc-500">
                      If this is on without a number, calls fail closed. US 10-digit numbers are saved with +1 automatically.
                    </p>
                  </div>
                  <Switch
                    checked={testModeEnabled}
                    onCheckedChange={(v) => mutate(setTestModeEnabled, v)}
                  />
                </div>

                <div className="mt-3">
                  <div className="mb-1 text-xs font-medium uppercase tracking-wide text-zinc-500">
                    Test phone number
                  </div>
                  <div className="grid gap-2 sm:grid-cols-[minmax(220px,360px)_auto]">
                    <Input
                      value={testOverrideNumber}
                      onChange={(event) => mutate(setTestOverrideNumber, event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' && hasChanges && !saving) {
                          event.preventDefault();
                          void save();
                        }
                      }}
                      placeholder="Enter test phone"
                      className="border-zinc-300 bg-white text-zinc-900 placeholder:text-zinc-400"
                    />
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => void save()}
                      disabled={!hasChanges || saving}
                      className="border-zinc-300 bg-white text-zinc-900 hover:bg-zinc-50"
                    >
                      {saving ? <Spinner className="mr-2" /> : null}
                      Save test number
                    </Button>
                  </div>
                  <p className="mt-1 text-xs text-zinc-500">
                    Press Enter or use Save test number after editing.
                  </p>
                </div>

                <div className="mt-3 flex items-start gap-2 rounded-md border border-zinc-200 bg-zinc-50 p-3 text-sm text-zinc-700">
                  <span
                    className={`mt-1 h-2 w-2 shrink-0 rounded-full ${
                      testModeEnabled ? 'bg-blue-600' : 'bg-zinc-400'
                    }`}
                  />
                  <div>
                    <span className="font-medium text-zinc-900">
                      {testModeEnabled ? 'Test mode on' : 'Test mode off'}
                    </span>
                    <span className="ml-2">
                      {testModeEnabled
                        ? testOverrideNumber.trim()
                          ? 'Calls route to this tenant test number.'
                          : 'Add a test number before placing test calls.'
                        : 'Calls route normally unless the global emergency override is enabled.'}
                    </span>
                  </div>
                </div>
              </div>
            </CardContent>
            </Card>

            <Card>
            <CardHeader>
              <CardTitle>Services AI Handles</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <p className="text-sm text-zinc-400">
                Turn service types on or off for AI customer calls. Manual calls also respect these
                switches.
              </p>
              {SERVICES.map((service) => {
                const cfg = serviceToggles[service] ?? defaultService();
                return (
                  <div
                    key={service}
                    className="rounded-md border border-zinc-800 bg-zinc-900/40 p-4"
                  >
                    <div className="flex items-center justify-between">
                      <div>
                        <div className="font-medium">{service}</div>
                        <p className="text-xs text-zinc-500 mt-1">{SERVICE_HELP[service]}</p>
                      </div>
                      <Switch
                        checked={cfg.enabled}
                        onCheckedChange={(v) =>
                          mutate(setServiceToggles, {
                            ...serviceToggles,
                            [service]: { ...cfg, enabled: v },
                          })
                        }
                      />
                    </div>
                  </div>
                );
              })}
            </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="adopters">
            <Card>
              <CardHeader>
                <CardTitle>Automation controls by adopter</CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                <p className="text-sm text-zinc-400">
                  Control automatic AI flip calls, outbound SMS, and GHL review sync independently
                  for each connected dispatch system. Jobs always continue syncing to Command Center.
                </p>

                {integrations.length === 0 ? (
                  <div className="rounded-lg border border-zinc-800 p-5 text-sm text-zinc-400">
                    No connected adopters found. Connect one from Integrations first.
                  </div>
                ) : (
                  <div className="divide-y divide-zinc-800 overflow-hidden rounded-lg border border-zinc-800">
                    {integrations.map((integration) => {
                      const voiceEnabled = integration.automaticOutboundVoiceEnabled;
                      const voicePlatformBlocked = voiceEnabled && !integration.platformAllowed;
                      const smsEnabled = integration.automaticSmsEnabled;
                      const smsPlatformBlocked = smsEnabled && !integration.smsPlatformAllowed;
                      const ghlEnabled = integration.ghlBridgeEnabled;
                      const ghlPlatformBlocked = ghlEnabled && !integration.ghlPlatformAllowed;
                      const updateItem = (patch: Partial<IntegrationVoiceConfig>) =>
                        mutate(
                          setIntegrations,
                          integrations.map((item) =>
                            item.softwareType === integration.softwareType
                              ? { ...item, ...patch }
                              : item,
                          ),
                        );
                      return (
                        <div
                          key={integration.softwareType}
                          className="space-y-4 bg-zinc-900/40 p-4"
                        >
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium">
                              {INTEGRATION_LABELS[integration.softwareType] ??
                                integration.softwareType}
                            </span>
                            <span className="rounded-full border border-zinc-700 px-2 py-0.5 text-xs text-zinc-400">
                              {integration.sessionStatus}
                            </span>
                          </div>

                          <div className="grid gap-3">
                            <div className="flex items-center justify-between gap-6">
                              <div className="min-w-0">
                                <div className="text-sm font-medium text-zinc-200">
                                  Automatic AI calls (Flip / Welcome)
                                </div>
                                <p className="text-xs text-zinc-500">
                                  {voicePlatformBlocked
                                    ? 'Enabled here, but currently held by the platform safety switch.'
                                    : voiceEnabled
                                      ? 'New eligible jobs can start automatic AI calls.'
                                      : 'Jobs sync normally, but automatic AI calls are disabled.'}
                                </p>
                              </div>
                              <div className="flex shrink-0 items-center gap-3">
                                <span className="text-xs text-zinc-400">
                                  {voiceEnabled ? 'On' : 'Off'}
                                </span>
                                <Switch
                                  checked={voiceEnabled}
                                  aria-label={`Automatic calls for ${integration.softwareType}`}
                                  onCheckedChange={(value) =>
                                    updateItem({ automaticOutboundVoiceEnabled: value })
                                  }
                                />
                              </div>
                            </div>

                            <div className="flex items-center justify-between gap-6 border-t border-zinc-800/80 pt-3">
                              <div className="min-w-0">
                                <div className="text-sm font-medium text-zinc-200">
                                  Automatic SMS
                                </div>
                                <p className="text-xs text-zinc-500">
                                  {smsPlatformBlocked
                                    ? 'Enabled here, but currently held by the platform SMS switch.'
                                    : smsEnabled
                                      ? 'Outbound flip, post-call, and tracking SMS are enabled for this adopter.'
                                      : 'All outbound SMS from US Tow AI-Connect are blocked for this adopter.'}
                                </p>
                              </div>
                              <div className="flex shrink-0 items-center gap-3">
                                <span className="text-xs text-zinc-400">
                                  {smsEnabled ? 'On' : 'Off'}
                                </span>
                                <Switch
                                  checked={smsEnabled}
                                  aria-label={`Automatic SMS for ${integration.softwareType}`}
                                  onCheckedChange={(value) =>
                                    updateItem({ automaticSmsEnabled: value })
                                  }
                                />
                              </div>
                            </div>

                            <div className="flex items-center justify-between gap-6 border-t border-zinc-800/80 pt-3">
                              <div className="min-w-0">
                                <div className="text-sm font-medium text-zinc-200">
                                  GHL review &amp; tip sync
                                </div>
                                <p className="text-xs text-zinc-500">
                                  {ghlPlatformBlocked
                                    ? 'Enabled here, but currently held by the platform GHL switch.'
                                    : ghlEnabled
                                      ? 'Syncs jobs, verified source field, Blue Collar Tips link, and lifecycle tags to GHL.'
                                      : 'Jobs from this adopter will not sync or trigger GHL review workflows.'}
                                </p>
                              </div>
                              <div className="flex shrink-0 items-center gap-3">
                                <span className="text-xs text-zinc-400">
                                  {ghlEnabled ? 'On' : 'Off'}
                                </span>
                                <Switch
                                  checked={ghlEnabled}
                                  aria-label={`GHL review sync for ${integration.softwareType}`}
                                  onCheckedChange={(value) =>
                                    updateItem({ ghlBridgeEnabled: value })
                                  }
                                />
                              </div>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                <p className="text-xs text-zinc-500">
                  Account-wide settings under General still apply. Both the account and adopter must
                  allow automatic calls.
                </p>
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      )}
    </div>
  );
}

function defaultService(): Service {
  return {
    enabled: true,
    classes: {
      'Light Duty': 'AI_HANDLES',
      'Medium Duty': 'AI_HANDLES',
      'Heavy Duty': 'AI_HANDLES',
      Motorcycle: 'AI_HANDLES',
    },
  };
}

function normalizeToggles(
  raw: Record<string, Service | Record<string, unknown> | undefined>,
): Record<string, Service> {
  const out: Record<string, Service> = {};
  for (const svc of SERVICES) {
    const candidate = (raw[svc] ?? {}) as Partial<Service> & { classes?: Record<string, string> };
    out[svc] = {
      enabled: candidate.enabled !== false,
      classes: (candidate.classes as Record<string, Policy>) ?? defaultService().classes,
    };
  }
  return out;
}
