import { useQuery } from '@tanstack/react-query';
import { api } from './api';

export interface PublicConfig {
  config: Record<string, string | number | boolean>;
  reasons: string[];
  resolutionTypes: Array<{ id: string; label: string; hasConditions: boolean; defaultTurnaroundDays: number; description: string }>;
  arbitrationProviders: Array<{ id: string; name: string; full: string; time: string; pros: string[] }>;
  returnRejectionCategories: Array<{ id: string; label: string; short: string; evidenceRequired: boolean }>;
  declineReasons: Array<{ id: string; label: string }>;
  tier2EscalationReasons: Array<{ id: string; label: string }>;
  tier3EscalationReasons: Array<{ id: string; label: string }>;
  evidenceCategories: string[];
}

/** Domain vocabularies and tunable numbers come from the server so the UI never hard-codes them. */
export function usePublicConfig() {
  return useQuery({
    queryKey: ['public-config'],
    queryFn: () => api.platform.publicConfig<PublicConfig>(),
    staleTime: 10 * 60_000,
  });
}

export function configNumber(cfg: PublicConfig | undefined, key: string, fallback: number): number {
  const value = cfg?.config?.[key];
  return typeof value === 'number' ? value : fallback;
}
