// THE ONE PLACE the app talks to an LLM.
//
//   completeJSON({ purpose, system, prompt, schema }) -> { data, backend, model, cost_usd }
//
// Backend is picked by LLM_BACKEND:
//   'claude-cli'  (default today) shells out to `claude -p` on this machine, JSON output
//                 validated against `schema` (uses his Claude Code login, no API key).
//   'anthropic'   the Claude API with ANTHROPIC_API_KEY (for later, when he has API credits).
//                 Same inputs, same output shape: swapping is one env var.
//   'fake'        tests only: LLM_FAKE_RESPONSE (JSON string) or a function set by setFake().
//
// Model: LLM_MODEL, default 'haiku' (cheap; 'sonnet' for better picks). Never Fable here.
// Every call (prompt + response + cost) is logged to the llm_calls table.
const { spawn } = require('child_process');
const os = require('os');
const db = require('./database');

const BACKEND = () => process.env.LLM_BACKEND || 'claude-cli';
const MODEL = () => process.env.LLM_MODEL || 'haiku';
const TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS || 120000);

let fakeFn = null;
function setFake(fn) { fakeFn = fn; }

function runClaudeCli({ system, prompt, schema, model }) {
  return new Promise((resolve, reject) => {
    const args = [
      '-p',
      '--model', model,
      '--output-format', 'json',
      '--json-schema', JSON.stringify(schema),
      '--system-prompt', system,
      '--tools', '',                 // no tools: pure text-in, JSON-out
      '--no-session-persistence',
      '--setting-sources', '',       // no CLAUDE.md / hooks: small, cheap, predictable
      '--strict-mcp-config',
      '--max-budget-usd', process.env.LLM_MAX_BUDGET_USD || '0.50',
    ];
    const child = spawn('claude', args, { cwd: os.tmpdir(), stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill('SIGTERM'); reject(new Error(`claude -p timed out after ${TIMEOUT_MS} ms`)); }, TIMEOUT_MS);
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', code => {
      clearTimeout(timer);
      let parsed;
      try { parsed = JSON.parse(out); } catch (e) {
        return reject(new Error(`claude -p exit ${code}, unparseable output: ${(out || err).slice(0, 300)}`));
      }
      if (parsed.is_error || !parsed.structured_output) {
        return reject(new Error(`claude -p failed (${parsed.subtype || code}): ${String(parsed.result || err).slice(0, 300)}`));
      }
      resolve({ data: parsed.structured_output, raw: parsed.result, cost_usd: parsed.total_cost_usd ?? null });
    });
    child.stdin.end(prompt);
  });
}

async function runAnthropicApi({ system, prompt, schema, model }) {
  // Ready for when he has API credits. Uses tool-forcing so the reply is schema-shaped JSON.
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error('LLM_BACKEND=anthropic but ANTHROPIC_API_KEY is not set');
  const axios = require('axios');
  // Full API model id. Default = the id `claude -p --model haiku` reported on 2026-12-11.
  // UNTESTED tonight (no key): check the id against the current model list before first use.
  const apiModel = process.env.LLM_API_MODEL || (model.startsWith('claude-') ? model : 'claude-haiku-5-5');
  const r = await axios.post('https://api.anthropic.com/v1/messages', {
    model: apiModel,
    max_tokens: 4096,
    system,
    messages: [{ role: 'user', content: prompt }],
    tools: [{ name: 'answer', description: 'Return the answer', input_schema: schema }],
    tool_choice: { type: 'tool', name: 'answer' },
  }, {
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    timeout: TIMEOUT_MS,
  });
  const block = (r.data.content || []).find(b => b.type === 'tool_use');
  if (!block) throw new Error('Anthropic API returned no tool_use block');
  return { data: block.input, raw: JSON.stringify(block.input), cost_usd: null };
}

async function completeJSON({ purpose, system, prompt, schema }) {
  const backend = BACKEND();
  const model = MODEL();
  let res;
  try {
    if (backend === 'claude-cli') res = await runClaudeCli({ system, prompt, schema, model });
    else if (backend === 'anthropic') res = await runAnthropicApi({ system, prompt, schema, model });
    else if (backend === 'fake') {
      const data = fakeFn ? fakeFn({ purpose, system, prompt, schema }) : JSON.parse(process.env.LLM_FAKE_RESPONSE || '{}');
      res = { data, raw: JSON.stringify(data), cost_usd: 0 };
    } else throw new Error(`unknown LLM_BACKEND ${backend}`);
  } catch (e) {
    db.logLlmCall({ purpose, backend, model, prompt, response: String(e.message), ok: false });
    throw e;
  }
  db.logLlmCall({ purpose, backend, model, prompt, response: res.raw, cost_usd: res.cost_usd, ok: true });
  return { data: res.data, backend, model, cost_usd: res.cost_usd };
}

module.exports = { completeJSON, setFake };
