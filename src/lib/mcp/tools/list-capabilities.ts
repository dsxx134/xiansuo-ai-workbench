import { defineTool } from '@lovable.dev/mcp-js';
import { z } from 'zod';
import {
  CAPABILITY_DOMAINS,
  CAPABILITY_SAFETIES,
  resolveAvailableCapabilities,
  suggestFallbackCapabilities,
  type CapabilityDomain,
  type CapabilitySafety,
  type ResolvedCapability,
} from '@/lib/atomic-capabilities';
import { BLOCKER_TIERS } from '@/lib/goal-loop-contract';
import { withCaller } from '../run';

export interface CapabilitiesManifestInput {
  hasMcp?: boolean | undefined;
  hasLocalBridge?: boolean | undefined;
  connectedConnectors?: readonly string[] | undefined;
  domain?: CapabilityDomain | undefined;
  safety?: CapabilitySafety | undefined;
  failedCapability?: string | undefined;
}

export interface CapabilitiesManifest {
  capabilities: ResolvedCapability[];
  suggested_fallbacks: ResolvedCapability[];
  protocol: {
    referencePathOnly: true;
    blockerTiers: typeof BLOCKER_TIERS;
  };
}

export function buildCapabilitiesManifest(input: CapabilitiesManifestInput = {}): CapabilitiesManifest {
  const baseEnv = {
    hasMcp: input.hasMcp ?? true,
    hasLocalBridge: input.hasLocalBridge ?? false,
    connectedConnectors: input.connectedConnectors ?? [],
  };

  // Resolve full capability graph first so cross-domain fallbacks (e.g. connector -> kb.search_full) stay intact.
  const allResolved = resolveAvailableCapabilities(baseEnv);
  const capabilities =
    input.domain || input.safety
      ? resolveAvailableCapabilities({
          ...baseEnv,
          ...(input.domain ? { domain: input.domain } : {}),
          ...(input.safety ? { safety: input.safety } : {}),
        })
      : allResolved;

  const failedHint = (input.failedCapability ?? '').trim();
  const suggested_fallbacks = failedHint ? suggestFallbackCapabilities(failedHint, allResolved) : [];

  return {
    capabilities,
    suggested_fallbacks,
    protocol: {
      referencePathOnly: true,
      blockerTiers: BLOCKER_TIERS,
    },
  };
}

export default defineTool({
  name: 'list_capabilities',
  title: 'List atomic workbench capabilities and fallback chains',
  description:
    'Discover available atomic read-only and draft capabilities across kb, media, connector, quality, and workbench domains, including safety levels, entry points, and prioritized fallback chains when a primary path fails. Read-only: never executes actions or returns credentials.',
  inputSchema: {
    domain: z
      .enum(CAPABILITY_DOMAINS)
      .optional()
      .describe('Optional domain filter: kb, media, connector, quality, or workbench.'),
    safety: z
      .enum(CAPABILITY_SAFETIES)
      .optional()
      .describe('Optional safety level filter: read, draft, or risky.'),
    failed_capability: z
      .string()
      .max(120)
      .optional()
      .describe(
        'Optional failed capability id or keyword hint (e.g. "connector.feishu_read", "feishu", "screenshot") to get prioritized available fallback capabilities.',
      ),
  },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  handler: (input, ctx) =>
    withCaller(ctx, 'list_capabilities', async (caller, api) => {
      const { hasLocalBridge, connectedConnectors } = await api.agentProbeCapabilityEnv(caller);
      return buildCapabilitiesManifest({
        hasMcp: true,
        hasLocalBridge,
        connectedConnectors,
        ...(input.domain ? { domain: input.domain } : {}),
        ...(input.safety ? { safety: input.safety } : {}),
        ...(input.failed_capability ? { failedCapability: input.failed_capability } : {}),
      });
    }),
});
