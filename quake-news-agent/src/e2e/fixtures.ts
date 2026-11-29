/**
 * Deterministic fixtures for the mock E2E run. Every scenario reuses the real USGS payload of the 2024 Noto Peninsula
 * earthquake (us6000m0xl), re-labelled with a synthetic event ID, so the deterministic fact check runs against real
 * data while no artifact can collide with a real event. Synthetic IDs start with "mocke2e" and use only [a-z0-9].
 */
import { readFileSync } from 'node:fs';
import type { NewsDraft } from '../workflows/quake_news/types.js';

export const SCENARIO_PREFIX = 'mocke2e';

/** Raw USGS GeoJSON Feature for us6000m0xl (committed test fixture). */
const notoFeature = (): Record<string, any> => JSON.parse( readFileSync(
  new URL( '../../src/workflows/quake_news/__fixtures__/event_us6000m0xl.json', import.meta.url ), 'utf8'
) );

/** The Noto USGS response re-labelled as `eventId`: same physics, a new identity and event page URL. */
export function usgsFixtureFor( eventId: string ): Record<string, any> {
  const feature = notoFeature();
  feature.id = eventId;
  feature.properties.code = eventId;
  feature.properties.ids = `,${eventId},`;
  feature.properties.url = `https://earthquake.usgs.gov/earthquakes/eventpage/${eventId}`;
  delete feature.properties.detail;
  return feature;
}

/** Passes the fact check for the Noto facts (same text as validation.spec.ts goodDraft). */
export const GOOD_DRAFT: NewsDraft = {
  headline: 'Magnitude 7.5 earthquake strikes Noto Peninsula, Japan',
  dek: 'The U.S. Geological Survey reports a powerful quake near the coast of central Japan on New Year\'s Day.',
  article: [
    'A magnitude 7.5 earthquake struck the Noto Peninsula in Japan on Monday, January 1, 2024, at 07:10 UTC, ' +
      'according to the U.S. Geological Survey.',
    'The USGS located the quake at a depth of 10 kilometers (6.2 miles), near 37.49 degrees north and 137.27 degrees east. ' +
      'The agency has reviewed the event data.',
    'USGS issued a red PAGER alert for the earthquake, a model estimate of potential fatalities or economic losses. ' +
      'The agency also lists tsunami information for the event. In total, 422 reports were submitted through the USGS ' +
      '"Did You Feel It?" system, and further details are available on the USGS event page.'
  ].join( '\n\n' ),
  narration: 'A powerful magnitude 7.5 earthquake struck Japan\'s Noto Peninsula on January 1, 2024. ' +
    'The U.S. Geological Survey says the quake hit at a shallow depth of about 10 kilometers. ' +
    'USGS issued a red alert, its model estimate of potential fatalities or economic losses. ' +
    'Tsunami information is listed for the event.'
};

const withMagnitude = ( headline: string, magnitude: string ): NewsDraft => ( {
  headline,
  dek: GOOD_DRAFT.dek,
  article: GOOD_DRAFT.article.replace( 'magnitude 7.5', `magnitude ${magnitude}` ),
  narration: GOOD_DRAFT.narration.replace( 'magnitude 7.5', `magnitude ${magnitude}` )
} );

/** Contradicts the USGS magnitude: the deterministic fact check rejects it. */
export const WRONG_MAGNITUDE_DRAFT = withMagnitude( 'Magnitude 7.3 earthquake strikes Noto Peninsula, Japan', '7.3' );
export const WRONG_MAGNITUDE_DRAFT_2 = withMagnitude( 'Magnitude 7.3 quake shakes Noto Peninsula, Japan', '7.3' );
/** Factually fine, but the scripted editor review rejects it. */
export const REVIEW_REJECTED_DRAFT: NewsDraft = { ...GOOD_DRAFT, headline: 'Magnitude 7.5 quake hits Noto Peninsula, Japan' };

/** Draft response that is not JSON: structured output parsing must fail (and Temporal retries must not help). */
export const MALFORMED = '__malformed__';
export type DraftReply = NewsDraft | typeof MALFORMED;

export interface Scenario {
  eventId: string;
  description: string;
  /** Draft for attempt 1 and attempt 2 (the revision). */
  drafts: [ DraftReply, DraftReply ];
  /** Whether the runner seeds a cached narration for the validated text. */
  seedNarration: boolean;
  expect: {
    status: 'ready_for_approval' | 'failed' | 'rejected' | 'no_candidate' | 'workflow_failed';
    failedStage?: string;
    reason?: RegExp;
    error?: RegExp;
    /** Scripted LLM calls this run must make: draft requests per attempt number, and review requests. */
    llmCalls: { drafts: number[]; reviews: number };
  };
}

const id = ( suffix: string ) => `${SCENARIO_PREFIX}${suffix}`;

export const SCENARIOS: Scenario[] = [
  {
    eventId: id( 'pass' ),
    description: 'first draft passes; cached narration reused; terrain offline; rendered; ready for approval',
    drafts: [ GOOD_DRAFT, GOOD_DRAFT ],
    seedNarration: true,
    expect: { status: 'ready_for_approval', llmCalls: { drafts: [ 1 ], reviews: 1 } }
  },
  {
    eventId: id( 'revise' ),
    description: 'fact check rejects attempt 1; revision passes; no cached narration, so it stops before ElevenLabs',
    drafts: [ WRONG_MAGNITUDE_DRAFT, GOOD_DRAFT ],
    seedNarration: false,
    expect: {
      status: 'failed', failedStage: 'narration', error: /stopped before ElevenLabs/, llmCalls: { drafts: [ 1, 2 ], reviews: 2 }
    }
  },
  {
    eventId: id( 'reject' ),
    description: 'both drafts contradict USGS; rejected; no video stage runs',
    drafts: [ WRONG_MAGNITUDE_DRAFT, WRONG_MAGNITUDE_DRAFT_2 ],
    seedNarration: false,
    expect: { status: 'rejected', reason: /did not pass validation/, llmCalls: { drafts: [ 1, 2 ], reviews: 2 } }
  },
  {
    eventId: id( 'review' ),
    description: 'fact check passes but the editor review rejects both drafts; rejected',
    drafts: [ REVIEW_REJECTED_DRAFT, REVIEW_REJECTED_DRAFT ],
    seedNarration: false,
    expect: { status: 'rejected', reason: /did not pass validation/, llmCalls: { drafts: [ 1, 2 ], reviews: 2 } }
  },
  {
    eventId: id( 'malformed' ),
    description: 'the model returns invalid JSON every time; the step fails after its retries; the workflow fails',
    drafts: [ MALFORMED, MALFORMED ],
    seedNarration: false,
    // Three draft requests: the quake_news activity retry policy (maximumAttempts 3) re-runs the failing step.
    expect: { status: 'workflow_failed', error: /write_news_draft|No object generated|parse/i, llmCalls: { drafts: [ 1, 1, 1 ], reviews: 0 } }
  },
  {
    eventId: id( 'unknown' ),
    description: 'the fixture server has no such event (404); no candidate; no LLM call',
    drafts: [ GOOD_DRAFT, GOOD_DRAFT ],
    seedNarration: false,
    expect: { status: 'no_candidate', llmCalls: { drafts: [], reviews: 0 } }
  }
];

/** Events the fixture server knows. `mocke2eunknown` is deliberately missing. */
export const FIXTURE_EVENT_IDS = SCENARIOS.map( s => s.eventId ).filter( e => e !== id( 'unknown' ) );

type ReviewReply = {
  value: boolean; confidence: number; reasoning: string;
  dimensions: Array<{ name: string; value: boolean; confidence: number; reasoning: string }>;
  feedback?: Array<{ issue: string; suggestion?: string; priority?: 'low' | 'medium' | 'high' | 'critical' }>;
};
const CRITERIA = [ 'english', 'tone', 'grounding', 'pager', 'dyfi', 'structure', 'narration' ];
/** A draft_review@v2 answer: every criterion assessed; `failing` names the criteria judged false. */
const reviewReply = ( value: boolean, reasoning: string, failing: string[] = [], feedback?: ReviewReply['feedback'] ): ReviewReply => ( {
  value, confidence: value ? 0.95 : 0.85, reasoning,
  dimensions: CRITERIA.map( name => ( { name, value: !failing.includes( name ), confidence: 0.9, reasoning: failing.includes( name ) ? 'Mock: fails on purpose.' : 'Mock: ok.' } ) ),
  ...( feedback ? { feedback } : {} )
} );

/** Editor review answers (draft_review@v2 shape), keyed by draft headline (the review prompt quotes the draft, not the event ID). */
export const REVIEWS: Record<string, ReviewReply> = {
  [GOOD_DRAFT.headline]: reviewReply( true, 'Mock review: grounded, neutral, speakable.' ),
  [WRONG_MAGNITUDE_DRAFT.headline]: reviewReply( true, 'Mock review: editorially fine (the fact check decides numbers).' ),
  [WRONG_MAGNITUDE_DRAFT_2.headline]: reviewReply( true, 'Mock review: editorially fine (the fact check decides numbers).' ),
  [REVIEW_REJECTED_DRAFT.headline]: reviewReply( false, 'Mock review: rejected on purpose (ungrounded claim).', [ 'grounding' ],
    [ { issue: 'Mock ungrounded statement', suggestion: 'Remove it', priority: 'high' } ] )
};

/**
 * Soundtrack for the seeded narration: synthetic captions and length (src/e2e/synthetic_audio.ts) for the scripted
 * narration, renamed per event so the shared public/audio staging never touches a real file.
 */
export const seededSoundtrack = ( eventId: string, captions: Array<{ text: string; start: number; end: number }>, narrationDuration: number ) => ( {
  narrationFile: `audio/${eventId}-narration.mp3`,
  musicFile: 'audio/ytal-deified-the-grey-room.mp3',
  narrationStart: 1.5,
  narrationDuration,
  musicCredit: '"Deified" by The Grey Room / Density & Time.\nSource: YouTube Audio Library.',
  captions
} );
