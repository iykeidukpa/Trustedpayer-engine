import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ConfigRegistryEntry } from '@trustedpayer/sdk';
import { useEffect, useMemo, useState } from 'react';
import { useToast } from '../components/Toast';
import { ErrorNote, Section, Spinner } from '../components/ui';
import { api, errorMessage } from '../lib/api';

const GROUP_LABELS: Record<string, string> = {
  timers: 'Timers & SLAs',
  negotiation: 'Negotiation',
  fees: 'Fees',
  arbitration: 'Arbitration',
  files: 'Files & evidence',
  retention: 'Retention',
  integrations: 'Integrations',
};

export function ConfigPage() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['admin', 'config'],
    queryFn: () => api.admin.config(),
  });

  const [draft, setDraft] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!data?.registry) return;
    const next: Record<string, string> = {};
    for (const row of data.registry) {
      next[row.key] = stringifyValue(row.value);
    }
    setDraft(next);
  }, [data]);

  // A value the editor cannot parse is reported instead of being coerced: silently posting the raw
  // text for a `json` or numeric key would write a malformed setting to the registry.
  const { dirty, invalid } = useMemo(() => {
    const changes: Record<string, unknown> = {};
    const errors: Record<string, string> = {};
    for (const row of data?.registry ?? []) {
      const raw = draft[row.key];
      if (raw === undefined) continue;
      const parsed = parseValue(row, raw);
      if (parsed.error) {
        errors[row.key] = parsed.error;
        continue;
      }
      if (JSON.stringify(parsed.value) !== JSON.stringify(row.value)) {
        changes[row.key] = parsed.value;
      }
    }
    return { dirty: changes, invalid: errors };
  }, [data, draft]);

  const save = useMutation({
    mutationFn: () => api.admin.updateConfig(dirty),
    onSuccess: async () => {
      toast.success(`Saved ${Object.keys(dirty).length} setting(s).`);
      await queryClient.invalidateQueries({ queryKey: ['admin', 'config'] });
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const grouped = useMemo(() => {
    const map = new Map<string, ConfigRegistryEntry[]>();
    for (const row of data?.registry ?? []) {
      const list = map.get(row.group) ?? [];
      list.push(row);
      map.set(row.group, list);
    }
    return [...map.entries()];
  }, [data]);

  if (isLoading) return <Spinner label="Loading configuration…" />;
  if (error) return <ErrorNote message={errorMessage(error)} onRetry={() => void refetch()} />;

  const dirtyCount = Object.keys(dirty).length;
  const invalidCount = Object.keys(invalid).length;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold text-ink-900">Configuration</h1>
          <p className="mt-1 text-sm text-ink-500">
            Platform registry values. Changes apply on the next config cache refresh (≤15s).
          </p>
        </div>
        <button
          type="button"
          className="btn-primary"
          disabled={dirtyCount === 0 || invalidCount > 0 || save.isPending}
          onClick={() => save.mutate()}
        >
          {save.isPending
            ? 'Saving…'
            : invalidCount
              ? `Fix ${invalidCount} invalid value(s)`
              : dirtyCount
                ? `Save ${dirtyCount} change(s)`
                : 'No changes'}
        </button>
      </div>

      {grouped.map(([group, rows]) => (
        <Section key={group} title={GROUP_LABELS[group] ?? group}>
          <ul className="divide-y divide-ink-100">
            {rows.map((row) => (
              <li key={row.key} className="grid gap-3 py-4 sm:grid-cols-[minmax(0,1fr)_220px] sm:items-start">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="font-mono text-sm font-semibold text-ink-900">{row.key}</p>
                    {row.overridden && <span className="chip bg-warn-400/20 text-warn-500">Overridden</span>}
                    {!row.public && <span className="chip bg-ink-100 text-ink-500">Internal</span>}
                  </div>
                  <p className="mt-1 text-sm text-ink-600">{row.effect}</p>
                  <p className="mt-1 text-xs text-ink-400">
                    Type {row.type}
                    {row.min != null || row.max != null
                      ? ` · range ${row.min ?? '—'}–${row.max ?? '—'}`
                      : ''}
                    {' · '}default {stringifyValue(row.default)}
                  </p>
                </div>
                <div>
                  {row.type === 'bool' ? (
                    <select
                      className="input"
                      value={draft[row.key] ?? 'false'}
                      onChange={(e) => setDraft((d) => ({ ...d, [row.key]: e.target.value }))}
                    >
                      <option value="true">true</option>
                      <option value="false">false</option>
                    </select>
                  ) : (
                    <input
                      className="input font-mono text-sm"
                      value={draft[row.key] ?? ''}
                      aria-invalid={Boolean(invalid[row.key])}
                      onChange={(e) => setDraft((d) => ({ ...d, [row.key]: e.target.value }))}
                    />
                  )}
                  {invalid[row.key] && <p className="mt-1 text-xs text-alert-600">{invalid[row.key]}</p>}
                </div>
              </li>
            ))}
          </ul>
        </Section>
      ))}
    </div>
  );
}

function stringifyValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  return JSON.stringify(value);
}

interface ParsedValue {
  value: unknown;
  /** Set when `raw` is not a legal value for the row's type; the change is then not submitted. */
  error?: string;
}

function parseValue(row: ConfigRegistryEntry, raw: string): ParsedValue {
  if (row.type === 'bool') return { value: raw === 'true' };
  if (row.type === 'int' || row.type === 'float') {
    const parsed = Number(raw);
    if (raw.trim() === '' || !Number.isFinite(parsed)) {
      return { value: raw, error: `Not a ${row.type === 'int' ? 'whole ' : ''}number.` };
    }
    return { value: row.type === 'int' ? Math.round(parsed) : parsed };
  }
  if (row.type === 'json') {
    try {
      return { value: JSON.parse(raw) as unknown };
    } catch (err) {
      return { value: raw, error: `Invalid JSON: ${(err as Error).message}` };
    }
  }
  return { value: raw };
}
