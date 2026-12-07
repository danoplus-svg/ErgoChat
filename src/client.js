const { ConverseStreamCommand } = require('@aws-sdk/client-bedrock-runtime');
const { BedrockClient } = require('./providers/bedrock');
const { OpenAICompatClient } = require('./providers/openai');
const { ClaudeClient } = require('./providers/anthropic');

// provider "bedrock": API key (if saved) -> named AWS profile -> default AWS credential chain.
// provider "claude": Anthropic Messages API using an Anthropic API key.
// provider "local":  any OpenAI-compatible server (LM Studio, Unsloth Studio, llama.cpp, Ollama...).
function makeClient(settings, apiKey, localKey, claudeKey) {
  if (settings.provider === 'claude') {
    return new ClaudeClient({
      apiKey: claudeKey,
      baseUrl: settings.claudeBaseUrl,
      thinking: settings.claudeThinking,
      thinkingBudget: settings.claudeThinkingBudget,
    });
  }
  if (settings.provider === 'local') return new OpenAICompatClient({ baseUrl: settings.localChatUrl, apiKey: localKey });
  const cfg = { region: settings.region || 'us-east-1' };
  if (apiKey) {
    cfg.token = { token: apiKey };
    cfg.authSchemePreference = ['httpBearerAuth'];
  } else {
    if (settings.profile) {
      const { fromIni } = require('@aws-sdk/credential-providers');
      cfg.credentials = fromIni({ profile: settings.profile });
    }
  }
  // BedrockClient wraps BedrockRuntimeClient and converts attachments at the request boundary.
  return new BedrockClient(cfg);
}

module.exports = { makeClient, ConverseStreamCommand, ClaudeClient };
