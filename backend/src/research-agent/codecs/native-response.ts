import type { LanguageModelV4GenerateResult } from '@ai-sdk/provider';
import { invalidResponse, providerFail } from '../provider-model.js';

export function nativeObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) providerFail('invalid_provider_output');
  return value as Record<string, unknown>;
}

export function tokenCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 1_000_000_000) {
    invalidResponse('usage_invalid');
  }
  return value;
}

export function matchUsage(usage: LanguageModelV4GenerateResult['usage'], input: number, output: number) {
  const inputTokens = tokenCount(input), outputTokens = tokenCount(output);
  if (usage.inputTokens.total !== inputTokens || usage.outputTokens.total !== outputTokens) invalidResponse('usage_invalid');
  return { inputTokens, outputTokens };
}
