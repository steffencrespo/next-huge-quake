/**
 * Editorial quality gate, with the real Run A data (2026-11-29, us6000ue3p) as regression fixtures:
 * - the judge's verdict is derived in code, so a blocking finding can never coexist with a pass;
 * - the deterministic fact check is still mandatory;
 * - the v2 prompts carry the grounding and location rules, rendered from the real facts.
 */
import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { loadPrompt } from '@outputai/core/llm';
import runA from './__fixtures__/run_a_us6000ue3p.json';
import { describeFacts } from './facts.js';
import { checkDraft, combineValidation, consolidateReview, revisionFeedback, type ReviewEvaluation } from './validation.js';
import type { NewsDraft, QuakeFacts } from './types.js';

const facts = runA.facts as unknown as QuakeFacts;
const [ draft1, draft2 ] = runA.drafts as NewsDraft[];
const [ review1, review2 ] = runA.reviews as unknown as ReviewEvaluation[];
const ALL = [ 'english', 'tone', 'grounding', 'pager', 'dyfi', 'structure', 'narration' ];
const v2 = ( value: boolean, failing: string[] = [], feedback: ReviewEvaluation['feedback'] = [] ): ReviewEvaluation => ( {
  value, confidence: 0.9, reasoning: 'r', feedback,
  dimensions: ALL.map( name => ( { name, value: !failing.includes( name ), reasoning: `${name} note` } ) )
} );

describe( 'Run A replay: the deterministic fact check is unchanged and still mandatory', () => {
  it( 'attempt 1 fails on the PAGER wording, attempt 2 passes, exactly as recorded live', () => {
    const one = checkDraft( facts, draft1 );
    expect( one.passed ).toBe( false );
    expect( one.unsupportedClaims.join() ).toMatch( /PAGER level reflects estimated fatalities OR economic losses/ );
    expect( one ).toMatchObject( { passed: runA.factChecks[0].passed, wordCounts: runA.factChecks[0].wordCounts } );
    const two = checkDraft( facts, draft2 );
    expect( two ).toMatchObject( { passed: true, wordCounts: runA.factChecks[1].wordCounts } );
  } );
  it( 'a passing review never rescues a failed fact check', () => {
    expect( combineValidation( checkDraft( facts, draft1 ), consolidateReview( v2( true ) ) ).passed ).toBe( false );
  } );
} );

describe( 'Run A replay: the false pass can no longer happen', () => {
  it( 'review 2 (value true, empty feedback, issues only in prose) is no longer a pass', () => {
    expect( review2.value ).toBe( true );
    expect( review2.feedback ).toEqual( [] );
    const r = consolidateReview( review2 );
    expect( r.passed ).toBe( false );
    expect( r.blocking ).toEqual( expect.arrayContaining( [ 'Review did not assess "grounding"', 'Review did not assess "pager"' ] ) );
  } );
  it( 'review 1 still fails, and its objection (only in reasoning) now reaches the revision', () => {
    const r = consolidateReview( review1 );
    expect( r.passed ).toBe( false );
    const feedback = revisionFeedback( combineValidation( checkDraft( facts, draft1 ), r ) );
    expect( feedback.join( '\n' ) ).toMatch( /PAGER level reflects/ );
    expect( feedback.join( '\n' ) ).toMatch( /Editor: Reasoning: .*northwest/ );
  } );
  it( 'the Kamchatka headline, judged by a v2 review that flags grounding, is blocked and the revision is told why', () => {
    expect( draft2.headline ).toMatch( /Kamchatka/ );
    const r = consolidateReview( v2( true, [ 'grounding' ], [ { issue: 'Headline names Kamchatka, which is not in the USGS location', suggestion: 'Use "near Yelizovo, Russia"', priority: 'high' } ] ) );
    expect( r.passed ).toBe( false );
    expect( r.blocking.join() ).toMatch( /grounding: grounding note.*Kamchatka/ );
    const feedback = revisionFeedback( combineValidation( checkDraft( facts, draft2 ), r ) );
    expect( feedback.join( '\n' ) ).toMatch( /Editor: Headline names Kamchatka/ );
  } );
} );

describe( 'consolidateReview: blocking vs advisory', () => {
  it( 'passes only with every blocking criterion true and no high/critical finding', () => {
    expect( consolidateReview( v2( true ) ) ).toMatchObject( { passed: true, blocking: [], advisory: [], feedback: [] } );
  } );
  it( 'any failed blocking criterion blocks, even when the judge says value=true', () => {
    for ( const name of [ 'english', 'tone', 'grounding', 'pager', 'dyfi' ] ) expect( consolidateReview( v2( true, [ name ] ) ).passed ).toBe( false );
  } );
  it( 'high/critical or unprioritised feedback blocks; low/medium is advisory only', () => {
    expect( consolidateReview( v2( true, [], [ { issue: 'x', priority: 'critical' } ] ) ).passed ).toBe( false );
    expect( consolidateReview( v2( true, [], [ { issue: 'x', priority: 'high' } ] ) ).passed ).toBe( false );
    expect( consolidateReview( v2( true, [], [ { issue: 'x' } ] ) ).passed ).toBe( false );
    const r = consolidateReview( v2( true, [ 'structure', 'narration' ], [ { issue: 'tighten the lede', suggestion: 'shorter', priority: 'low' }, { issue: 'y', priority: 'medium' } ] ) );
    expect( r ).toMatchObject( { passed: true, blocking: [], feedback: [] } );
    expect( r.advisory ).toEqual( [ 'structure: structure note', 'narration: narration note', 'tighten the lede (shorter)', 'y' ] );
  } );
  it( 'a judge that says value=false still fails (no relaxation), and missing criteria fail closed', () => {
    expect( consolidateReview( v2( false ) ).passed ).toBe( false );
    expect( consolidateReview( { value: true } ).passed ).toBe( false );
    expect( consolidateReview( { value: 'true' as unknown, dimensions: v2( true ).dimensions } ).passed ).toBe( false );
    expect( consolidateReview( { ...v2( true ), dimensions: v2( true ).dimensions!.map( d => ( { ...d, name: d.name!.toUpperCase() } ) ) } ).passed ).toBe( true );
  } );
} );

describe( 'v2 prompts, rendered with the Run A facts', () => {
  const promptDir = fileURLToPath( new URL( './prompts', import.meta.url ) );
  const text = ( name: string, variables: Record<string, unknown> ) => JSON.stringify( loadPrompt( name, variables, promptDir ) );

  it( 'news_draft@v2 forbids added place names and handles distance-style locations; the revision marker is unchanged', () => {
    const t = text( 'news_draft@v2', { ...describeFacts( facts ), feedback: [ 'fix it' ] } );
    expect( t ).toContain( '62 km NNW of Yelizovo, Russia' );
    expect( t ).toMatch( /Name only places that appear in the location above/ );
    expect( t ).toMatch( /near Yelizovo, Russia/ );
    expect( t ).toContain( 'A previous draft was rejected.' );
  } );
  it( 'draft_review@v2 asks for every criterion by name, prioritised feedback, and accepts the drafter\'s PAGER wording', () => {
    const t = text( 'draft_review@v2', { ...describeFacts( facts ), ...draft2 } );
    for ( const name of ALL ) expect( t ).toContain( `- ${name}:` );
    expect( t ).toMatch( /a correct but unstated region, province, peninsula/ );
    expect( t ).toMatch( /Saying the higher of the two sets the level is correct and supported/ );
    expect( t ).toMatch( /\\"critical\\" or \\"high\\"/ );
  } );
} );
