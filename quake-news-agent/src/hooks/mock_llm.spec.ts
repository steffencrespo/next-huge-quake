/**
 * The worker hook through Output's real LLM stack: real prompt file, real @outputai/core/llm generateText, real
 * registerProvider override. Runs in its own test file because provider registration is process-global.
 */
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { generateText, aiSdk, getProviderNames } from '@outputai/core/llm';
import { EvaluationBooleanResult } from '@outputai/core';
import { mockLlmInstalled } from '../shared/mock_e2e.js';
import { describeFacts } from '../workflows/quake_news/facts.js';
import { normalizeUsgsResponse } from '../workflows/quake_news/normalize.js';
import { newsDraftSchema, type QuakeFacts } from '../workflows/quake_news/types.js';
import { GOOD_DRAFT, WRONG_MAGNITUDE_DRAFT, usgsFixtureFor } from '../e2e/fixtures.js';
import { CLOSED_BASE_URL, installMockLlm } from './mock_llm.js';

const promptDir = fileURLToPath( new URL( '../workflows/quake_news/prompts', import.meta.url ) );
const facts = ( id: string ) => normalizeUsgsResponse( usgsFixtureFor( id ) ) as QuakeFacts;
const isolated = () => ( {
  QUAKE_MOCK_E2E: '1', OUTPUT_CATALOG_ID: 'mock_e2e', USGS_QUERY_URL: 'http://127.0.0.1:1/query', QUAKE_VIDEO_OUT_DIR: '/tmp/nhq-mock-e2e-test/out', NHQ_REPO_DIR: '/tmp/nhq-mock-e2e-test/repo',
  ANTHROPIC_API_KEY: 'not-a-real-key', OPENAI_API_KEY: 'not-a-real-key', ELEVENLABS_API_KEY: 'not-a-real-key'
} as NodeJS.ProcessEnv );

describe( 'mock LLM hook', () => {
  it( 'outside mock mode does nothing (the module import in this test registered nothing)', async () => {
    expect( await installMockLlm( {}, '/repo/video' ) ).toBe( false );
    expect( mockLlmInstalled() ).toBe( false );
  } );

  it( 'refuses to start a worker in a non-isolated mock environment, before registering anything', async () => {
    await expect( installMockLlm( { ...isolated(), OUTPUT_CATALOG_ID: 'main' }, '/repo/video' ) ).rejects.toThrow( /refusing to start/ );
    await expect( installMockLlm( { OUTPUT_CATALOG_ID: 'mock_e2e' }, '/repo/video' ) ).rejects.toThrow( /reserved for mock/ );
    expect( mockLlmInstalled() ).toBe( false );
  } );

  it( 'installs: credentials removed, Anthropic base URL closed, every provider replaced', async () => {
    const env = isolated();
    expect( await installMockLlm( env, '/repo/video' ) ).toBe( true );
    expect( env.ANTHROPIC_API_KEY ).toBeUndefined();
    expect( env.OPENAI_API_KEY ).toBeUndefined();
    expect( env.ELEVENLABS_API_KEY ).toBeUndefined();
    expect( env.ANTHROPIC_BASE_URL ).toBe( CLOSED_BASE_URL );
    expect( mockLlmInstalled() ).toBe( true );
    expect( getProviderNames() ).toEqual( expect.arrayContaining( [ 'anthropic', 'openai', 'azure', 'amazon-bedrock', 'google-vertex', 'perplexity' ] ) );
  } );

  it( 'the real news_draft@v2 prompt (provider: anthropic) is answered by the script, first draft and revision', async () => {
    const first = await generateText( {
      prompt: 'news_draft@v2', promptDir, variables: { ...describeFacts( facts( 'mocke2erevise' ) ), feedback: [] },
      output: aiSdk.Output.object( { schema: newsDraftSchema } )
    } );
    expect( first.output ).toEqual( WRONG_MAGNITUDE_DRAFT );
    const revision = await generateText( {
      prompt: 'news_draft@v2', promptDir, variables: { ...describeFacts( facts( 'mocke2erevise' ) ), feedback: [ 'Factual contradiction: magnitude' ] },
      output: aiSdk.Output.object( { schema: newsDraftSchema } )
    } );
    expect( revision.output ).toEqual( GOOD_DRAFT );
  } );

  it( 'the real draft_review@v2 prompt is answered by the script', async () => {
    const { output } = await generateText( {
      prompt: 'draft_review@v2', promptDir, variables: { ...describeFacts( facts( 'mocke2epass' ) ), ...GOOD_DRAFT },
      output: aiSdk.Output.object( { schema: EvaluationBooleanResult.schema } )
    } );
    expect( output ).toMatchObject( { value: true } );
  } );

  it( 'an unscripted event fails instead of reaching any provider', async () => {
    await expect( generateText( {
      prompt: 'news_draft@v2', promptDir, variables: { ...describeFacts( normalizeUsgsResponse( usgsFixtureFor( 'us6000m0xl' ) ) as QuakeFacts ), feedback: [] },
      output: aiSdk.Output.object( { schema: newsDraftSchema } )
    } ) ).rejects.toThrow( /no scripted scenario/ );
  } );
} );
