/**
 * Worker hook (package.json "outputai.hookFiles"). Inert unless QUAKE_MOCK_E2E=1.
 *
 * In mock mode it fails closed, in this order, before the worker accepts any task:
 *   1. refuses to start unless the mock environment is isolated (see mockEnvironmentProblems);
 *   2. removes provider credentials from this process and points ANTHROPIC_BASE_URL at a closed local port, so even a
 *      bypass of the registry could not reach Anthropic;
 *   3. replaces the `anthropic` provider with the scripted MockLanguageModelV4 (cost reported as $0);
 *   4. replaces every other built-in provider with one that throws, so no prompt can reach a paid service.
 * Outside mock mode it only refuses a "mock*" catalog, so a real worker can never serve the mock queue.
 */
import { registerProvider } from '@outputai/core/llm';
import { videoDir } from '../shared/run_cli.js';
import { isMockE2E, markMockLlmInstalled, mockEnvironmentProblems, MOCK_E2E_ENV } from '../shared/mock_e2e.js';
import { createMockProvider } from '../e2e/mock_model.js';

/** Built-in provider names of @outputai/core 0.18.1 other than anthropic. */
export const OTHER_PROVIDERS = [ 'openai', 'azure', 'amazon-bedrock', 'google-vertex', 'perplexity' ] as const;
export const CLOSED_BASE_URL = 'http://127.0.0.1:9/mock-e2e-closed';
const SECRET_VARS = [ 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'AZURE_API_KEY', 'PERPLEXITY_API_KEY', 'ELEVENLABS_API_KEY' ];

export async function installMockLlm( env: NodeJS.ProcessEnv = process.env, root = videoDir() ): Promise<boolean> {
  const problems = mockEnvironmentProblems( env, root );
  if ( problems.length ) {
    throw new Error( `Mock E2E guard: refusing to start this worker.\n  - ${problems.join( '\n  - ' )}` );
  }
  if ( !isMockE2E( env ) ) {
    return false;
  }
  for ( const name of SECRET_VARS ) {
    delete env[name];
  }
  env.ANTHROPIC_BASE_URL = CLOSED_BASE_URL;

  registerProvider( 'anthropic', await createMockProvider(), { extractStepCost: () => 0 } );
  for ( const name of OTHER_PROVIDERS ) {
    registerProvider( name, ( model: string ) => {
      throw new Error( `${MOCK_E2E_ENV}=1: provider "${name}" (model ${model}) is disabled; only the scripted mock answers.` );
    } );
  }
  markMockLlmInstalled();
  console.log( `[mock-e2e] mock LLM installed: anthropic -> scripted MockLanguageModelV4; ${OTHER_PROVIDERS.join( ', ' )} disabled; credentials removed.` );
  return true;
}

await installMockLlm();
