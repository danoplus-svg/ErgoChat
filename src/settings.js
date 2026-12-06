const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  region: 'us-east-1',
  profile: 'test-project',
  apiKeyEnc: '',          // Bedrock API key, encrypted with the OS keychain (safeStorage)
  braveKeyEnc: '',        // Brave Search API key (enables web_search), encrypted the same way
  provider: 'bedrock',    // 'bedrock' (Ergo), 'claude' (Anthropic) or 'local' (OpenAI-compatible server)
  modelId: 'global.amazon.ergo-1.0',
  claudeApiKeyEnc: '',    // Anthropic API key, encrypted with the OS keychain (safeStorage)
  claudeModel: 'claude-sonnet-4-5',
  claudeBaseUrl: '',      // optional override, e.g. a proxy; default https://api.anthropic.com
  claudeThinking: false,  // extended thinking (requires maxTokens > 1024)
  claudeThinkingBudget: 4096,
  claudePriceIn: 3.0,     // USD per million input tokens
  claudePriceOut: 15.0,   // USD per million output tokens
  localChatUrl: 'http://localhost:1234/v1',
  localChatModel: '',
  localChatKeyEnc: '', // optional, encrypted
  maxTokens: 16000,
  workspace: '',
  autoApprove: false,
  extraSystem: '',
  priceIn: 1.0,           // USD per million input tokens
  priceOut: 3.0,          // USD per million output tokens
  spendCap: 0,            // USD per chat; 0 = no cap
  localModelUrl: '',      // e.g. http://localhost:1234/v1 (LM Studio) enables ask_local_model
  localModelName: '',
  mcpServers: '',         // JSON: {"mcpServers":{"name":{"command":"...","args":[...]}}}
  rules: [
    '# One rule per line:  allow|deny|ask  <tool or *>  [pattern, * is a wildcard]',
    '# deny beats ask beats allow. Allow rules never match chained shell commands.',
    '# Examples:',
    '# allow run_command npm test',
    '# deny run_command sudo *',
    '# ask write_file',
  ].join('\n'),
};

function file(dir) { return path.join(dir, 'settings.json'); }

function load(dir) {
  try { return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(file(dir), 'utf8')) }; } catch { return { ...DEFAULTS }; }
}

function save(dir, s) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file(dir), JSON.stringify(s, null, 2), { mode: 0o600 });
}

module.exports = { DEFAULTS, load, save };
