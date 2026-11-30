/**
 * Scripted LLM for the mock E2E run, built on the AI SDK's official MockLanguageModelV4 (ai/test).
 *
 * Stateless and deterministic: the answer depends only on the request, so Temporal retries and worker restarts see the
 * same reply. Routing:
 *   - the requested JSON schema tells the two prompts apart (news draft: headline/narration; review: value/confidence);
 *   - a draft request is matched to its scenario by the synthetic event ID in the USGS event page URL of the prompt, and
 *     to its attempt by the revision marker that news_draft@v1 and @v2 print only when feedback is present;
 *   - a review request is matched by the draft headline it quotes.
 * Anything unrecognised throws: the mock never improvises and never falls back to a real provider.
 */
import { appendFileSync } from 'node:fs';
import type { MockLanguageModelV4 } from 'ai/test';
import { MALFORMED, REVIEWS, SCENARIOS, SCENARIO_PREFIX } from './fixtures.js';
import { FIXTURE_FILE, GOOD_DRAFT as JOURNAL_GOOD, INVENTED_NUMBER_DRAFT as JOURNAL_FIRST } from '../workflows/journal_update/__fixtures__/drafts.js';

/** journal_entry@v1 prints this only when a previous draft failed verification. */
export const JOURNAL_REVISION_MARKER = 'A previous draft failed verification.';

type DoGenerate = InstanceType<typeof MockLanguageModelV4>['doGenerate'];
export type LanguageModelV4CallOptions = Parameters<DoGenerate>[0];
export type LanguageModelV4GenerateResult = Awaited<ReturnType<DoGenerate>>;

export const REVISION_MARKER = 'A previous draft was rejected.';
export class MockLlmError extends Error {}

/** All text in the request: system string plus every text part of every message. */
export function promptText( prompt: LanguageModelV4CallOptions['prompt'] ): string {
  return prompt.map( message => typeof message.content === 'string' ?
    message.content :
    message.content.map( part => ( part as { type: string; text?: string } ).type === 'text' ? ( part as { text: string } ).text : '' ).join( '\n' )
  ).join( '\n' );
}

const schemaKeys = ( options: LanguageModelV4CallOptions ): string[] => {
  const format = options.responseFormat;
  if ( format?.type !== 'json' || !format.schema || typeof format.schema !== 'object' ) {
    throw new MockLlmError( 'Mock LLM: request has no JSON response schema; only structured-output prompts are scripted.' );
  }
  return Object.keys( ( format.schema as { properties?: Record<string, unknown> } ).properties ?? {} );
};

/** Optional JSONL record of every scripted call (QUAKE_MOCK_E2E_CALL_LOG), the runner's evidence of each LLM request. */
export const CALL_LOG_ENV = 'QUAKE_MOCK_E2E_CALL_LOG';
export type MockCall = { kind: 'draft'; eventId: string; attempt: number } | { kind: 'review'; headline: string } | { kind: 'journal'; attempt: number };
const record = ( call: MockCall ) => {
  const file = process.env[CALL_LOG_ENV];
  if ( file ) appendFileSync( file, `${JSON.stringify( { ...call, at: new Date().toISOString() } )}\n` );
};

/** The reply text for one request (JSON, or deliberately broken JSON for the malformed scenario). */
export function mockReplyText( options: LanguageModelV4CallOptions ): string {
  const keys = schemaKeys( options );
  const text = promptText( options.prompt );

  if ( keys.includes( 'headline' ) && keys.includes( 'narration' ) ) {
    const eventId = new RegExp( String.raw`eventpage/(${SCENARIO_PREFIX}[a-z0-9]+)` ).exec( text )?.[1];
    const scenario = SCENARIOS.find( s => s.eventId === eventId );
    if ( !scenario ) throw new MockLlmError( `Mock LLM: no scripted scenario for this draft request (event ${eventId ?? 'not found in prompt'}).` );
    const attempt = text.includes( REVISION_MARKER ) ? 2 : 1;
    record( { kind: 'draft', eventId: scenario.eventId, attempt } );
    const reply = scenario.drafts[attempt - 1];
    return reply === MALFORMED ? '{"headline": "truncated' : JSON.stringify( reply );
  }

  if ( keys.includes( 'value' ) && keys.includes( 'confidence' ) ) {
    const headline = /^Headline: (.*)$/m.exec( text )?.[1]?.trim();
    const review = headline ? REVIEWS[headline] : undefined;
    if ( !review ) throw new MockLlmError( `Mock LLM: no scripted review for headline ${JSON.stringify( headline ?? null )}.` );
    record( { kind: 'review', headline: headline! } );
    return JSON.stringify( review );
  }

  // journal_entry@v1, only for the synthetic fixture: attempt 1 has an invented number (blocked), the revision is grounded.
  if ( keys.includes( 'duplicateOf' ) && keys.includes( 'evidence' ) ) {
    if ( !text.includes( `<file path="${FIXTURE_FILE}">` ) ) throw new MockLlmError( 'Mock LLM: journal requests are scripted only for the mock journal fixture evidence.' );
    const attempt = text.includes( JOURNAL_REVISION_MARKER ) ? 2 : 1;
    record( { kind: 'journal', attempt } );
    return JSON.stringify( attempt === 1 ? JOURNAL_FIRST : JOURNAL_GOOD );
  }

  throw new MockLlmError( `Mock LLM: unrecognised response schema (${keys.join( ', ' ) || 'no properties'}).` );
}

const ZERO_USAGE: LanguageModelV4GenerateResult['usage'] = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, text: 0, reasoning: 0 }
};

export async function mockGenerate( options: LanguageModelV4CallOptions ): Promise<LanguageModelV4GenerateResult> {
  return {
    content: [ { type: 'text', text: mockReplyText( options ) } ],
    finishReason: { unified: 'stop', raw: 'mock' },
    usage: ZERO_USAGE,
    warnings: [],
    providerMetadata: { mock: { scripted: true } }
  };
}

/** Factory for registerProvider: `modelId` comes from the prompt front matter and is only echoed. */
export async function createMockProvider(): Promise<( modelId: string ) => unknown> {
  const { MockLanguageModelV4 } = await import( 'ai/test' );
  return ( modelId: string ) => new MockLanguageModelV4( { provider: 'mock-anthropic', modelId, doGenerate: mockGenerate } );
}
