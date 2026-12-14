/**
 * Baseline tests for ConfigManager: provider expansion, aliases, merging,
 * API key discovery, and DEFAULT_CONFIG <-> YAML template consistency.
 */

import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yaml from 'js-yaml';
import { ConfigManager, DEFAULT_CONFIG, generateConfigFile, generateEnvFile } from '../src/config.js';
import { stripContextSuffix, withContextSuffix } from '../src/model-suffix.js';
import type { ProviderConfig } from '../src/types.js';

const tempFiles: string[] = [];

function writeTempConfig(content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccmr-test-'));
  const file = path.join(dir, 'models.yaml');
  fs.writeFileSync(file, content);
  tempFiles.push(dir);
  return file;
}

afterEach(() => {
  for (const dir of tempFiles.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('ConfigManager: provider -> model expansion', () => {
  const manager = new ConfigManager(null);
  const config = manager.getConfig();

  it('expands provider variants into <provider>-<variant> model keys', () => {
    expect(config.models['kimi-k3.1-pro']).toBeDefined();
    expect(config.models['kimi-k3.1-pro'].model_id).toBe('kimi-k3.1-pro');
    expect(config.models['seed-2.1-pro']).toBeDefined();
    expect(config.models['seed-2.1-pro'].model_id).toBe('doubao-seed-2-1-pro-260628');
  });

  it('respects explicit model_key overrides', () => {
    // qwen 3.8-max declares model_key: qwen3.8-max instead of qwen-3.8-max
    expect(config.models['qwen3.8-max']).toBeDefined();
    expect(config.models['qwen-3.8-max']).toBeUndefined();
  });

  it('creates a provider-key entry pointing at the default variant', () => {
    expect(config.models['kimi']).toBeDefined();
    expect(config.models['kimi'].model_id).toBe(config.models['kimi-k3.1-pro'].model_id);
    expect(config.models['seed'].model_id).toBe('doubao-seed-2-1-pro-260628');
  });

  it('inherits provider-level connection settings into each model', () => {
    const model = config.models['seed-2.1-pro'];
    expect(model.base_url).toBe('https://ark.cn-beijing.volces.com/api/compatible');
    expect(model.api_key_env).toBe('ARK_API_KEY');
    expect(model.auth_type).toBe('bearer');
  });
});

describe('ConfigManager: alias resolution', () => {
  const manager = new ConfigManager(null);

  it('resolves aliases to model keys', () => {
    expect(manager.resolveModelName('seed')).toBe('seed-2.1-pro');
    expect(manager.resolveModelName('doubao')).toBe('seed-2.1-pro');
    expect(manager.resolveModelName('kimi')).toBe('kimi-k3.1-pro');
  });

  it('passes through unknown names unchanged', () => {
    expect(manager.resolveModelName('no-such-model')).toBe('no-such-model');
  });

  it('getModel works through aliases', () => {
    expect(manager.getModel('doubao')?.model_id).toBe('doubao-seed-2-1-pro-260628');
  });
});

describe('Kimi K3: international variant and CN-platform provider', () => {
  const manager = new ConfigManager(null);
  const config = manager.getConfig();

  it('exposes kimi-k3 on the international provider with 1M context and output', () => {
    const model = config.models['kimi-k3'];
    expect(model).toBeDefined();
    expect(model.model_id).toBe('kimi-k3');
    expect(model.base_url).toBe('https://api.moonshot.ai/anthropic');
    expect(model.api_key_env).toBe('KIMI_API_KEY');
    expect(model.max_tokens).toBe(1048576);
    expect(model.context_window).toBe(1048576);
    expect(manager.resolveModelName('k3')).toBe('kimi-k3');
  });

  it('exposes the CN open platform as its own provider with its own key', () => {
    // platform.kimi.com (原 platform.moonshot.cn) keys do not work on the
    // international platform, so the CN endpoint is a separate provider.
    const model = config.models['kimi-cn-k3'];
    expect(model).toBeDefined();
    expect(model.model_id).toBe('kimi-k3');
    expect(model.base_url).toBe('https://api.moonshot.cn/anthropic');
    expect(model.api_key_env).toBe('KIMI_CN_API_KEY');
    expect(model.max_tokens).toBe(1048576);
    expect(model.context_window).toBe(1048576);
    expect(manager.resolveModelName('kimi-cn')).toBe('kimi-cn-k3.1-pro');
    expect(manager.resolveModelName('k3-cn')).toBe('kimi-cn-k3');
  });

  it('mirrors K3.1 Pro and K3 on the CN provider', () => {
    for (const key of ['kimi-cn-k3.1-pro', 'kimi-cn-k3']) {
      expect(config.models[key], key).toBeDefined();
      expect(config.models[key].api_key_env, key).toBe('KIMI_CN_API_KEY');
      expect(config.models[key].base_url, key).toBe('https://api.moonshot.cn/anthropic');
    }
  });
});

describe('Kimi Code: coding-plan subscription provider', () => {
  const manager = new ConfigManager(null);
  const config = manager.getConfig();

  it('exposes the coding-plan endpoint as its own provider and key', () => {
    // Keys come from the kimi.com member console and only work on
    // api.kimi.com/coding - a third platform besides moonshot.cn/.ai.
    const model = config.models['kimi-plan-k3-1m'];
    expect(model).toBeDefined();
    // Upstream Model ID is plain 'k3'; 'k3[1m]' is a Claude-Code-only env-var
    // string the API rejects with 401. 1M context is carried by context_window.
    expect(model.model_id).toBe('k3');
    expect(model.base_url).toBe('https://api.kimi.com/coding');
    expect(model.api_key_env).toBe('KIMI_CODE_API_KEY');
    expect(model.auth_type).toBe('api_key');
    expect(model.context_window).toBe(1048576);
    // k3-1m and k3 hit the same upstream model, differing only by context window
    expect(config.models['kimi-plan-k3'].model_id).toBe('k3');
    expect(config.models['kimi-plan-k3'].context_window).toBe(262144);
    expect(manager.resolveModelName('kimi-plan-k3-1m')).toBe('kimi-plan-k3-1m');
  });

  it('carries the tier-gated variants with the plan model ids', () => {
    expect(config.models['kimi-plan-k3'].model_id).toBe('k3');
    expect(config.models['kimi-plan-k3'].context_window).toBe(262144);
    expect(config.models['kimi-plan-for-coding']).toBeUndefined();
    expect(config.models['kimi-plan-for-coding-highspeed']).toBeUndefined();
  });
});

describe('Kimi K3.1 Pro: new flagship default on every Kimi provider', () => {
  const manager = new ConfigManager(null);
  const config = manager.getConfig();

  it('routes kimi-k3.1-pro on the international and CN open platforms', () => {
    // /v1/models on the open platform: id kimi-k3.1-pro, context_length
    // 1,048,576; Bailian's model page allows max_tokens up to 1,048,576.
    for (const [key, base, env] of [
      ['kimi-k3.1-pro', 'https://api.moonshot.ai/anthropic', 'KIMI_API_KEY'],
      ['kimi-cn-k3.1-pro', 'https://api.moonshot.cn/anthropic', 'KIMI_CN_API_KEY'],
    ]) {
      const model = config.models[key];
      expect(model, key).toBeDefined();
      expect(model.model_id, key).toBe('kimi-k3.1-pro');
      expect(model.base_url, key).toBe(base);
      expect(model.api_key_env, key).toBe(env);
      expect(model.max_tokens, key).toBe(1048576);
      expect(model.context_window, key).toBe(1048576);
    }
    for (const alias of ['kimi', 'moonshot', 'k3.1', 'k3.1-pro', 'kimi-k3.1']) {
      expect(manager.resolveModelName(alias), alias).toBe('kimi-k3.1-pro');
    }
    expect(manager.resolveModelName('k3.1-cn')).toBe('kimi-cn-k3.1-pro');
  });

  it('uses the plain k3.1-pro id on the Kimi Code plan', () => {
    const model = config.models['kimi-plan-k3.1-pro'];
    expect(model).toBeDefined();
    expect(model.model_id).toBe('k3.1-pro');
    expect(model.base_url).toBe('https://api.kimi.com/coding');
    expect(model.api_key_env).toBe('KIMI_CODE_API_KEY');
    expect(model.context_window).toBe(1048576);
    expect(manager.resolveModelName('kimi-plan')).toBe('kimi-plan-k3.1-pro');
  });

  it('drops the K2.6 / K2.7 Code line and its aliases everywhere', () => {
    for (const key of [
      'kimi-k2.6', 'kimi-k2.7-code', 'kimi-k2.7-code-highspeed',
      'kimi-cn-k2.6', 'kimi-cn-k2.7-code', 'kimi-cn-k2.7-code-highspeed',
    ]) {
      expect(config.models[key], key).toBeUndefined();
    }
    for (const alias of [
      'kimi-k2', 'kimi-k2.6', 'kimi-code', 'kimi-code-highspeed', 'kimi-highspeed',
      'k2.7-code', 'k2.7-highspeed', 'kimi-for-coding', 'kimi-plan-highspeed',
    ]) {
      expect(DEFAULT_CONFIG.aliases[alias], alias).toBeUndefined();
    }
  });
});

describe('Qwen 3.8 GA: pay-go restored as default, Token Plan on the GA id', () => {
  const manager = new ConfigManager(null);
  const config = manager.getConfig();

  it('restores qwen3.8-max as the pay-as-you-go default', () => {
    // The GA release dropped the -preview suffix AND opened pay-as-you-go
    // access (verified live: dashscope endpoint returns 200 with a pay-go
    // key), so the v1.11.1 removal is reverted: 3.8 is back as the pay-go
    // default and the bare aliases point at it.
    const model = config.models['qwen3.8-max'];
    expect(model).toBeDefined();
    expect(model.model_id).toBe('qwen3.8-max');
    expect(model.api_key_env).toBe('QWEN_API_KEY');
    expect(manager.resolveModelName('qwen')).toBe('qwen4-max');
    expect(manager.resolveModelName('tongyi')).toBe('qwen4-max');
    expect(manager.resolveModelName('qwen3.8')).toBe('qwen3.8-max');
    expect(manager.resolveModelName('qwen3.8-max')).toBe('qwen3.8-max');
    // Qwen3.7 Max is gone; the legacy qwen-max pin moves to the flagship
    expect(config.models['qwen3.7-max']).toBeUndefined();
    expect(manager.resolveModelName('qwen-max')).toBe('qwen4-max');
    expect(DEFAULT_CONFIG.aliases['qwen3.7']).toBeUndefined();
  });

  it('removes the qwen3.5 models and their alias', () => {
    expect(config.models['qwen3.5-plus']).toBeUndefined();
    expect(config.models['qwen3.5-flash']).toBeUndefined();
    // 'qwen3.5' alias is gone -> passes through unchanged (not a real model)
    expect(config.models[manager.resolveModelName('qwen3.5')]).toBeUndefined();
  });

  it('keeps the Token Plan provider on its dedicated endpoint with the GA id', () => {
    // sk-sp- keys from platform.qianwenai.com only work on the dedicated
    // token-plan endpoint (they 403 on the pay-as-you-go dashscope one).
    // The subscription model now uses the GA id too (the old -preview id
    // still answers upstream but is deprecated).
    const model = config.models['qwen-plan-3.8-max'];
    expect(model).toBeDefined();
    expect(model.model_id).toBe('qwen3.8-max');
    expect(model.base_url).toBe(
      'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic'
    );
    expect(model.api_key_env).toBe('QWEN_PLAN_API_KEY');
    expect(model.auth_type).toBe('api_key');
    expect(manager.resolveModelName('qwen-plan-3.8')).toBe('qwen-plan-3.8-max');
    expect(config.models['qwen-plan-3.7-max']).toBeUndefined();
    expect(DEFAULT_CONFIG.aliases['qwen-plan-3.7']).toBeUndefined();
  });
});

describe('GLM: Coding-Plan-only provider (no domestic pay-go Anthropic channel)', () => {
  const manager = new ConfigManager(null);
  const config = manager.getConfig();

  it('exposes the bigmodel Anthropic endpoint as the glm-plan provider', () => {
    // open.bigmodel.cn/api/anthropic is gated by the GLM Coding Plan
    // subscription: pay-go keys/token packages get 429 [1309] and the
    // coding-plan FAQ states resource packages are unusable there. Zhipu has
    // no pay-as-you-go Anthropic endpoint (only OpenAI /api/paas/v4), so the
    // provider carries the -plan name and its own key env, like
    // kimi-plan/qwen-plan.
    const model = config.models['glm-plan-5.3'];
    expect(model).toBeDefined();
    expect(model.model_id).toBe('glm-5.3');
    expect(model.base_url).toBe('https://open.bigmodel.cn/api/anthropic');
    expect(model.api_key_env).toBe('GLM_PLAN_API_KEY');
    expect(model.auth_type).toBe('api_key');
    expect(manager.resolveModelName('glm-plan-5.3')).toBe('glm-plan-5.3');
  });

  it('keeps every legacy glm alias working against the renamed provider', () => {
    // The rename must not break /model glm for existing users.
    expect(config.models['glm-5.2']).toBeUndefined();
    expect(manager.resolveModelName('glm')).toBe('glm-plan-5.4');
    expect(manager.resolveModelName('zhipu')).toBe('glm-plan-5.4');
    expect(manager.resolveModelName('chatglm')).toBe('glm-plan-5.4');
    expect(manager.resolveModelName('glm-5.3')).toBe('glm-plan-5.3');
  });

  it('removes GLM-5.1 everywhere (vendor retired it; 5.2 is the only GLM)', () => {
    // Zhipu retired GLM-5.1: coding-plan calls to it are auto-switched to
    // GLM-5.2 upstream, so carrying the variant only misleads. Removed from
    // both the domestic plan provider and the Z.ai global provider, along
    // with the glm-5 / glm-5.1 aliases (they pass through unresolved).
    expect(config.models['glm-plan-5.1']).toBeUndefined();
    expect(config.models['glm-global-5.1']).toBeUndefined();
    expect(config.models[manager.resolveModelName('glm-5.1')]).toBeUndefined();
    expect(config.models[manager.resolveModelName('glm-5')]).toBeUndefined();
  });

  it('drops GLM-5.2 on both plan endpoints', () => {
    expect(config.models['glm-plan-5.2']).toBeUndefined();
    expect(config.models['glm-global-5.2']).toBeUndefined();
    for (const alias of ['glm-5.2', 'glm-plan-5.2', 'glm-global-5.2']) {
      expect(DEFAULT_CONFIG.aliases[alias], alias).toBeUndefined();
    }
  });
});

describe('GLM-5.3: new flagship default on both plan endpoints', () => {
  const manager = new ConfigManager(null);
  const config = manager.getConfig();

  it('adds glm-5.3 as the default Coding Plan variant', () => {
    // docs.bigmodel.cn/cn/guide/models/text/glm-5.3: model id glm-5.3,
    // 1M context, 128K max output, Anthropic endpoint unchanged
    // (open.bigmodel.cn/api/anthropic); Coding Plan carries 5.3 for all
    // subscribers.
    const model = config.models['glm-plan-5.3'];
    expect(model).toBeDefined();
    expect(model.model_id).toBe('glm-5.3');
    expect(model.max_tokens).toBe(131072);
    expect(model.context_window).toBe(1000000);
    expect(model.base_url).toBe('https://open.bigmodel.cn/api/anthropic');
    expect(model.api_key_env).toBe('GLM_PLAN_API_KEY');
    expect(manager.resolveModelName('glm-5.3')).toBe('glm-plan-5.3');
  });

  it('adds glm-5.3 as the default Z.ai global variant', () => {
    // docs.z.ai/guides/llm/glm-5.3: same id and limits on
    // api.z.ai/api/anthropic.
    const model = config.models['glm-global-5.3'];
    expect(model).toBeDefined();
    expect(model.model_id).toBe('glm-5.3');
    expect(model.max_tokens).toBe(131072);
    expect(model.context_window).toBe(1000000);
    expect(manager.resolveModelName('glm-global-5.3')).toBe('glm-global-5.3');
    expect(manager.resolveModelName('zai')).toBe('glm-global-5.4');
    expect(manager.resolveModelName('z-ai')).toBe('glm-global-5.4');
  });
});

describe('Step 5 GA: StepFun flagship default on both Step endpoints', () => {
  const manager = new ConfigManager(null);
  const config = manager.getConfig();

  it('routes step-5 as the default pay-as-you-go variant', () => {
    // platform.stepfun.com/docs/zh/guides/models/step-5: id step-5, 1M
    // context, 64K max output (/v1/models: max_output_tokens 64000).
    // Verified live: /v1/messages with model step-5 answers 200.
    const model = config.models['step-5'];
    expect(model).toBeDefined();
    expect(model.model_id).toBe('step-5');
    expect(model.max_tokens).toBe(64000);
    expect(model.context_window).toBe(1048576);
    expect(model.base_url).toBe('https://api.stepfun.com');
    expect(model.api_key_env).toBe('STEP_API_KEY');
    for (const alias of ['step', 'stepfun', 'step5', 'step-5']) {
      expect(manager.resolveModelName(alias), alias).toBe('step-5');
    }
  });

  it('routes step-5 on the Step Plan subscription endpoint', () => {
    // The Step Plan overview lists Step 5 as its latest flagship.
    const model = config.models['step-plan-5'];
    expect(model).toBeDefined();
    expect(model.model_id).toBe('step-5');
    expect(model.max_tokens).toBe(64000);
    expect(model.base_url).toBe('https://api.stepfun.com/step_plan');
    expect(model.api_key_env).toBe('STEP_PLAN_API_KEY');
    for (const alias of ['step-plan', 'stepplan', 'step-plan-5']) {
      expect(manager.resolveModelName(alias), alias).toBe('step-plan-5');
    }
  });

  it('drops Step 5 Preview on both endpoints', () => {
    expect(config.models['step-5-preview']).toBeUndefined();
    expect(config.models['step-plan-5-preview']).toBeUndefined();
    for (const alias of ['step-5-preview', 'step-plan-5-preview']) {
      expect(DEFAULT_CONFIG.aliases[alias], alias).toBeUndefined();
    }
  });

  it('retires the Step 3.7 Flash model keys on both endpoints', () => {
    // Step 5 is the only StepFun model ccmr ships; the Flash keys
    // and their aliases go with it, so `ccmr models` stops listing a model
    // the router no longer intends to route.
    expect(config.models['step-3.7-flash']).toBeUndefined();
    expect(config.models['step-plan-3.7-flash']).toBeUndefined();
    for (const alias of ['step-3.7', 'step-3.7-flash', 'step-plan-3.7', 'step-plan-3.7-flash']) {
      expect(DEFAULT_CONFIG.aliases[alias], `${alias} should be gone`).toBeUndefined();
    }
  });

  it('does not alias the retired Flash names onto Step 5', () => {
    // A compat alias here would be a silent 5x price change per token
    // (pay-as-you-go Flash $0.2/$1.15 vs Step 5 Preview $1.00/$2.70), and
    // pre-1.21 user configs still carry `step -> step-3.7-flash`, so a
    // reverse alias would also close an alias cycle (see the DeepSeek V4
    // Flash retirement).
    expect(manager.resolveModelName('step-3.7-flash')).toBe('step-3.7-flash');
    expect(manager.getModel('step-3.7-flash')).toBeUndefined();
  });

  it('still loads a pre-1.21 user config that pins the retired Flash keys', () => {
    // User files merge over DEFAULT_CONFIG, so an older generated config
    // keeps its own step provider block and aliases and must stay loadable.
    const file = writeTempConfig(`
providers:
  step:
    display_name: StepFun
    provider: stepfun
    base_url: https://api.stepfun.com
    api_key_env: STEP_API_KEY
    auth_header: Authorization
    auth_type: bearer
    default_variant: 3.7-flash
    variants:
      3.7-flash:
        display_name: "Step 3.7 Flash"
        model_id: step-3.7-flash
        max_tokens: 393216
        context_window: 262144
aliases:
  step: step-3.7-flash
  step-3.7-flash: step-3.7-flash
`);
    const legacy = new ConfigManager(file);
    expect(legacy.resolveModelName('step')).toBe('step-3.7-flash');
    expect(legacy.getModel('step-3.7-flash')?.model_id).toBe('step-3.7-flash');
  });

  it('advertises the 1M window to Claude Code', () => {
    expect(withContextSuffix('step-5', config.models['step-5'].context_window)).toBe('step-5[1m]');
    expect(manager.resolveModelName('step-5[1m]')).toBe('step-5');
    expect(manager.resolveModelName('step[1m]')).toBe('step-5');
  });
});

describe('1M context suffix: Claude Code interop', () => {
  const manager = new ConfigManager(null);

  it('resolves a [1m]-suffixed model name to the underlying model', () => {
    // Claude Code turns on its 1M window only when the model name carries
    // the [1m] suffix, and strips it before calling the API. Anything that
    // does not strip it (curl, other clients, a stale session) must still
    // route, so the gateway accepts the suffixed form.
    expect(manager.resolveModelName('deepseek-flash[1m]')).toBe('deepseek-flash');
    expect(manager.getModel('deepseek-flash[1m]')?.model_id).toBe('deepseek-flash');
  });

  it('strips the suffix before alias resolution, not after', () => {
    expect(manager.resolveModelName('ds-4.1[1m]')).toBe('deepseek-flash');
    expect(manager.resolveModelName('glm[1m]')).toBe('glm-plan-5.4');
  });

  it('adds the suffix only at or above a 1M window', () => {
    // Vendors report 1M as either 1000000 or 1048576; both must qualify,
    // and anything smaller must not (a false [1m] would overrun the window).
    expect(withContextSuffix('m', 1_000_000)).toBe('m[1m]');
    expect(withContextSuffix('m', 1_048_576)).toBe('m[1m]');
    expect(withContextSuffix('m', 999_999)).toBe('m');
    expect(withContextSuffix('m', 262_144)).toBe('m');
    expect(withContextSuffix('m', undefined)).toBe('m');
    // Idempotent: launching an already-suffixed name must not double it.
    expect(withContextSuffix('m[1m]', 1_048_576)).toBe('m[1m]');
    expect(stripContextSuffix(withContextSuffix('m', 1_048_576))).toBe('m');
  });

  it('leaves names that merely contain 1m alone', () => {
    // kimi-plan-k3-1m is a real model key ending in -1m; only the bracketed
    // suffix is a Claude Code marker.
    expect(manager.resolveModelName('kimi-plan-k3-1m')).toBe('kimi-plan-k3-1m');
  });
});

describe('DeepSeek V4.1 Flash GA: deepseek-flash replaces the whole V4 Flash line', () => {
  const manager = new ConfigManager(null);
  const config = manager.getConfig();

  it('exposes deepseek-flash with the GA model name', () => {
    // Launch post 2026-09-10 ("将模型名称更改为 deepseek-flash 即可调用") +
    // api-docs.deepseek.com/quick_start/pricing: 1M context, 384K max
    // output, natively multimodal. Verified live: text 200 in 0.62s, and a
    // base64 image block is genuinely read (blue test PNG -> "Blue",
    // input_tokens 227).
    const model = config.models['deepseek-flash'];
    expect(model).toBeDefined();
    expect(model.model_id).toBe('deepseek-flash');
    expect(model.max_tokens).toBe(393216);
    expect(model.context_window).toBe(1048576);
    expect(model.base_url).toBe('https://api.deepseek.com/anthropic');
    expect(model.api_key_env).toBe('DEEPSEEK_API_KEY');
  });

  it('retires the V4 Flash, Vision Exp and dated beta model keys', () => {
    // The vendor took V4 Flash and V4 Flash Vision Exp offline; all three
    // retired ids now echo back model "deepseek-flash" upstream, so keeping
    // them as separate model keys would advertise models that no longer
    // exist.
    expect(config.models['deepseek-v4-flash']).toBeUndefined();
    expect(config.models['deepseek-v4-flash-vision-exp']).toBeUndefined();
    expect(config.models['deepseek-v4.1-flash-exp']).toBeUndefined();
  });

  it('keeps the surviving short names pointing at deepseek-flash', () => {
    for (const alias of [
      'deepseek-flash',
      'deepseek-chat',
      'deepseek-vision',
      'ds-vision',
      'deepseek-4.1-flash',
      'deepseek-v4.1-flash',
      'ds-4.1',
    ]) {
      expect(manager.resolveModelName(alias)).toBe('deepseek-flash');
    }
  });

  it('does not alias the retired ids back to deepseek-flash (cycle guard)', () => {
    // Configs generated before 1.18 contain the opposite alias
    // (deepseek-flash -> deepseek-v4-flash) and user configs merge over
    // DEFAULT_CONFIG, so adding the reverse mapping here would create an
    // alias cycle and break every command on upgrade. Observed live.
    expect(DEFAULT_CONFIG.aliases['deepseek-v4-flash']).toBeUndefined();
    expect(DEFAULT_CONFIG.aliases['deepseek-v4-flash-vision-exp']).toBeUndefined();
  });

  it('still loads when merged over a pre-1.18 user config', () => {
    const file = writeTempConfig(`default_model: deepseek-v4-pro
providers:
  deepseek:
    display_name: DeepSeek
    provider: deepseek
    base_url: https://api.deepseek.com/anthropic
    api_key_env: DEEPSEEK_API_KEY
    auth_header: x-api-key
    auth_type: api_key
    default_variant: v4-pro
    variants:
      v4-pro:
        display_name: "DeepSeek V4 Pro"
        model_id: deepseek-v4-pro
        max_tokens: 393216
        context_window: 1048576
      v4-flash:
        display_name: "DeepSeek V4 Flash"
        model_id: deepseek-v4-flash
        max_tokens: 393216
        context_window: 1048576
aliases:
  deepseek-flash: deepseek-v4-flash
  deepseek-chat: deepseek-v4-flash
`);
    const legacy = new ConfigManager(file);
    expect(legacy.resolveModelName('deepseek-flash')).toBe('deepseek-v4-flash');
    expect(legacy.getConfig().models['deepseek-flash']).toBeDefined();
  });

  it('leaves V4 Pro and the bare deepseek alias in place', () => {
    // Launch post: from 2026-09-14 12:00 CST deepseek-v4-pro is routed to
    // V4.1 Flash and billed at its price until V4.1 Pro ships. The id still
    // answers as v4-pro today (verified live), so the entry stays.
    expect(config.models['deepseek-v4-pro'].model_id).toBe('deepseek-v4-pro');
    expect(manager.resolveModelName('deepseek')).toBe('deepseek-v4-pro');
  });

  it('makes deepseek-flash the shipped default model', () => {
    // V4 Pro would otherwise stay the default past 2026-09-14 12:00 CST,
    // when the vendor starts routing it to V4.1 Flash anyway -- that would
    // show "DeepSeek V4 Pro" while actually running V4.1 Flash.
    expect(config.default_model).toBe('deepseek-flash');
    expect(config.models[config.default_model]).toBeDefined();
  });
});

describe('GLM-5.3-Flash: multimodal flash tier on both plan endpoints', () => {
  const manager = new ConfigManager(null);
  const config = manager.getConfig();

  it('adds glm-5.3-flash to the Coding Plan provider without moving the default', () => {
    // docs.bigmodel.cn/cn/guide/models/vlm/glm-5.3-flash: model code
    // glm-5.3-flash, 1M context, 128K max output, text params identical to
    // GLM-5.3; docs.bigmodel.cn/cn/coding-plan/tool/claude configures it on
    // open.bigmodel.cn/api/anthropic (same key/endpoint as glm-5.3).
    const model = config.models['glm-plan-5.3-flash'];
    expect(model).toBeDefined();
    expect(model.model_id).toBe('glm-5.3-flash');
    expect(model.max_tokens).toBe(131072);
    expect(model.context_window).toBe(1000000);
    expect(model.base_url).toBe('https://open.bigmodel.cn/api/anthropic');
    expect(model.api_key_env).toBe('GLM_PLAN_API_KEY');
    expect(manager.resolveModelName('glm-flash')).toBe('glm-plan-5.3-flash');
    expect(manager.resolveModelName('glm-5.3-flash')).toBe('glm-plan-5.3-flash');
    expect(manager.resolveModelName('glm-plan-flash')).toBe('glm-plan-5.3-flash');
    expect(manager.resolveModelName('glm')).toBe('glm-plan-5.4');
  });

  it('adds glm-5.3-flash to the Z.ai global provider without moving the default', () => {
    // docs.z.ai/guides/vlm/glm-5.3-flash + docs.z.ai/devpack/tool/claude:
    // same id and limits on api.z.ai/api/anthropic.
    const model = config.models['glm-global-5.3-flash'];
    expect(model).toBeDefined();
    expect(model.model_id).toBe('glm-5.3-flash');
    expect(model.max_tokens).toBe(131072);
    expect(model.context_window).toBe(1000000);
    expect(model.base_url).toBe('https://api.z.ai/api/anthropic');
    expect(model.api_key_env).toBe('GLM_GLOBAL_API_KEY');
    expect(manager.resolveModelName('glm-global-flash')).toBe('glm-global-5.3-flash');
    expect(manager.resolveModelName('zai-flash')).toBe('glm-global-5.3-flash');
    expect(manager.resolveModelName('glm-global')).toBe('glm-global-5.4');
  });
});

describe('Qwen3.8 Flash: multimodal flash tier on pay-go and Token Plan', () => {
  const manager = new ConfigManager(null);
  const config = manager.getConfig();

  it('adds qwen3.8-flash to the pay-as-you-go provider without moving the default', () => {
    // help.aliyun.com/zh/model-studio/qwen3-8-flash: id qwen3.8-flash,
    // context 1,000,000, max output 131,072; listed as supported by the
    // Bailian Anthropic-compatible Messages API (anthropic-api-messages).
    const model = config.models['qwen3.8-flash'];
    expect(model).toBeDefined();
    expect(model.model_id).toBe('qwen3.8-flash');
    expect(model.max_tokens).toBe(131072);
    expect(model.context_window).toBe(1000000);
    expect(model.base_url).toBe('https://dashscope.aliyuncs.com/apps/anthropic');
    expect(model.api_key_env).toBe('QWEN_API_KEY');
    expect(manager.resolveModelName('qwen-flash')).toBe('qwen3.8-flash');
    expect(manager.resolveModelName('qwen3.8-flash')).toBe('qwen3.8-flash');
    expect(manager.resolveModelName('qwen')).toBe('qwen4-max');
  });

  it('adds qwen3.8-flash to the Token Plan provider without moving the default', () => {
    // platform.qianwenai.com latest-model doc: Token Plan credits cover
    // Qwen3.8-Flash on the same subscription endpoint.
    const model = config.models['qwen-plan-3.8-flash'];
    expect(model).toBeDefined();
    expect(model.model_id).toBe('qwen3.8-flash');
    expect(model.max_tokens).toBe(131072);
    expect(model.context_window).toBe(1000000);
    expect(model.base_url).toBe('https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic');
    expect(model.api_key_env).toBe('QWEN_PLAN_API_KEY');
    expect(manager.resolveModelName('qwen-plan-flash')).toBe('qwen-plan-3.8-flash');
    expect(manager.resolveModelName('qwen-plan-3.8-flash')).toBe('qwen-plan-3.8-flash');
    expect(manager.resolveModelName('qwen-plan')).toBe('qwen-plan-4-max');
  });

  it('does not expose qwen3.8-flash-next (open weights only, no hosted Anthropic endpoint)', () => {
    // Bailian returns 404 for a qwen3.8-flash-next model page, the Qwen AI
    // platform / QwenCloud / OpenRouter catalogs do not list it, and the HF
    // model card names qwen3.8-flash as the production API built on it.
    expect(config.models['qwen3.8-flash-next']).toBeUndefined();
    expect(manager.resolveModelName('qwen3.8-flash-next')).toBe('qwen3.8-flash-next');
  });
});

describe('MiniMax-M3.1-Flash: flash tier on both CN and Global providers', () => {
  const manager = new ConfigManager(null);
  const config = manager.getConfig();

  it('adds m3.1-flash to the CN provider without moving the default', () => {
    // platform.minimax.cn/docs/api-reference/text-anthropic-api: id
    // MiniMax-M3.1-Flash, 1,000,000 context. Max output is undocumented; the
    // CN upstream rejects max_tokens > 524288 ("does not support max tokens
    // > 524288 (2013)", probed 2026-10-19).
    const model = config.models['minimax-m3.1-flash'];
    expect(model).toBeDefined();
    expect(model.model_id).toBe('MiniMax-M3.1-Flash');
    expect(model.max_tokens).toBe(524288);
    expect(model.context_window).toBe(1000000);
    expect(model.base_url).toBe('https://api.minimaxi.com/anthropic');
    expect(model.api_key_env).toBe('MINIMAX_API_KEY');
    expect(manager.resolveModelName('minimax-m3.1')).toBe('minimax-m3.1-flash');
    expect(manager.resolveModelName('minimax-m3.1-flash')).toBe('minimax-m3.1-flash');
    expect(manager.resolveModelName('minimax')).toBe('minimax-m3');
  });

  it('adds m3.1-flash to the Global provider with its own key', () => {
    // platform.minimax.io/docs/api-reference/text-anthropic-api: same id and
    // context on api.minimax.io/anthropic.
    const model = config.models['minimax-global-m3.1-flash'];
    expect(model).toBeDefined();
    expect(model.model_id).toBe('MiniMax-M3.1-Flash');
    expect(model.max_tokens).toBe(524288);
    expect(model.context_window).toBe(1000000);
    expect(model.base_url).toBe('https://api.minimax.io/anthropic');
    expect(model.api_key_env).toBe('MINIMAX_GLOBAL_API_KEY');
    expect(manager.resolveModelName('minimax-global-m3.1-flash')).toBe('minimax-global-m3.1-flash');
    expect(manager.resolveModelName('minimax-global')).toBe('minimax-global-m3');
  });
});

describe('DeepSeek-Flash: Token Plan small-model slot on MiniMax CN and Global', () => {
  const manager = new ConfigManager(null);
  const config = manager.getConfig();

  it('adds deepseek-flash to the CN provider and points flash aliases at it', () => {
    const model = config.models['minimax-deepseek-flash'];
    expect(model).toBeDefined();
    expect(model.model_id).toBe('DeepSeek-Flash');
    expect(model.max_tokens).toBe(393216);
    expect(model.context_window).toBe(1000000);
    expect(model.base_url).toBe('https://api.minimaxi.com/anthropic');
    expect(model.api_key_env).toBe('MINIMAX_API_KEY');
    expect(manager.resolveModelName('minimax-flash')).toBe('minimax-deepseek-flash');
    expect(manager.resolveModelName('mm-flash')).toBe('minimax-deepseek-flash');
    expect(manager.resolveModelName('minimax-ds-flash')).toBe('minimax-deepseek-flash');
    expect(manager.resolveModelName('minimax-m3.1-flash')).toBe('minimax-m3.1-flash');
  });

  it('adds deepseek-flash to the Global provider', () => {
    const model = config.models['minimax-global-deepseek-flash'];
    expect(model).toBeDefined();
    expect(model.model_id).toBe('DeepSeek-Flash');
    expect(model.max_tokens).toBe(393216);
    expect(model.context_window).toBe(1000000);
    expect(model.base_url).toBe('https://api.minimax.io/anthropic');
    expect(model.api_key_env).toBe('MINIMAX_GLOBAL_API_KEY');
    expect(manager.resolveModelName('minimax-global-flash')).toBe('minimax-global-deepseek-flash');
    expect(manager.resolveModelName('minimax-io-flash')).toBe('minimax-global-deepseek-flash');
    expect(manager.resolveModelName('minimax-global-m3.1-flash')).toBe('minimax-global-m3.1-flash');
  });
});

describe('LongCat-2.5: Meituan LongCat API platform', () => {
  const manager = new ConfigManager(null);
  const config = manager.getConfig();

  it('routes longcat-2.5 to the Anthropic endpoint with its own key', () => {
    // longcat.chat/platform/docs: Anthropic endpoint
    // https://api.longcat.chat/anthropic, Bearer auth. GET /openai/v1/models
    // (probed 2026-11-05) lists LongCat-2.5 with context_window 1048576 and
    // max_output_tokens 262144.
    const model = config.models['longcat-2.5'];
    expect(model).toBeDefined();
    expect(model.model_id).toBe('LongCat-2.5');
    expect(model.max_tokens).toBe(262144);
    expect(model.context_window).toBe(1048576);
    expect(model.base_url).toBe('https://api.longcat.chat/anthropic');
    expect(model.api_key_env).toBe('LONGCAT_API_KEY');
    expect(model.auth_header).toBe('Authorization');
    expect(model.auth_type).toBe('bearer');
    expect(manager.resolveModelName('longcat')).toBe('longcat-2.5');
    expect(manager.resolveModelName('meituan')).toBe('longcat-2.5');
  });
});

describe('Qwen4-Max: new flagship default on pay-go and Token Plan', () => {
  const manager = new ConfigManager(null);
  const config = manager.getConfig();

  it('routes qwen4-max to the pay-as-you-go endpoint as the qwen default', () => {
    // help.aliyun.com/zh/model-studio/claude-code: 1M context; 131,072 max
    // output without thinking, 262,144 thinking + answer combined.
    const model = config.models['qwen4-max'];
    expect(model).toBeDefined();
    expect(model.model_id).toBe('qwen4-max');
    expect(model.max_tokens).toBe(262144);
    expect(model.context_window).toBe(1000000);
    expect(model.base_url).toBe('https://dashscope.aliyuncs.com/apps/anthropic');
    expect(model.api_key_env).toBe('QWEN_API_KEY');
    expect(manager.resolveModelName('qwen')).toBe('qwen4-max');
    expect(manager.resolveModelName('qwen4')).toBe('qwen4-max');
    expect(manager.resolveModelName('tongyi')).toBe('qwen4-max');
    // qwen-max follows the flagship now that Qwen3.7 Max is gone
    expect(manager.resolveModelName('qwen-max')).toBe('qwen4-max');
  });

  it('adds qwen4-max to the Token Plan provider as its default', () => {
    const model = config.models['qwen-plan-4-max'];
    expect(model).toBeDefined();
    expect(model.model_id).toBe('qwen4-max');
    expect(model.base_url).toBe(
      'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic'
    );
    expect(model.api_key_env).toBe('QWEN_PLAN_API_KEY');
    expect(manager.resolveModelName('qwen-plan')).toBe('qwen-plan-4-max');
    expect(manager.resolveModelName('qwen-plan-max')).toBe('qwen-plan-4-max');
    expect(manager.resolveModelName('qwen-plan-4')).toBe('qwen-plan-4-max');
  });
});

describe('GLM-5.4: new flagship default on both plan endpoints', () => {
  const manager = new ConfigManager(null);
  const config = manager.getConfig();

  it('adds glm-5.4 as the Coding Plan default', () => {
    // Upstream enforces max_tokens in [1, 131072] (error 1210, probed
    // 2026-11-29); 1M context per the GLM-5.4 launch notes.
    const model = config.models['glm-plan-5.4'];
    expect(model).toBeDefined();
    expect(model.model_id).toBe('glm-5.4');
    expect(model.max_tokens).toBe(131072);
    expect(model.context_window).toBe(1000000);
    expect(model.base_url).toBe('https://open.bigmodel.cn/api/anthropic');
    expect(model.api_key_env).toBe('GLM_PLAN_API_KEY');
    for (const alias of ['glm', 'glm-5.4', 'zhipu', 'chatglm', 'glm-plan']) {
      expect(manager.resolveModelName(alias)).toBe('glm-plan-5.4');
    }
    expect(manager.resolveModelName('glm-5.3')).toBe('glm-plan-5.3');
  });

  it('adds glm-5.4 as the Z.ai global default', () => {
    const model = config.models['glm-global-5.4'];
    expect(model).toBeDefined();
    expect(model.model_id).toBe('glm-5.4');
    expect(model.base_url).toBe('https://api.z.ai/api/anthropic');
    expect(model.api_key_env).toBe('GLM_GLOBAL_API_KEY');
    for (const alias of ['glm-global', 'zai', 'z-ai']) {
      expect(manager.resolveModelName(alias)).toBe('glm-global-5.4');
    }
  });
});

describe('MiniMax-M4: pre-release flagship on both MiniMax providers', () => {
  const manager = new ConfigManager(null);
  const config = manager.getConfig();

  it('routes MiniMax-M4 on the CN and global endpoints', () => {
    // Anthropic API docs (platform.minimax.cn / platform.minimax.io) list
    // MiniMax-M4 with a 1,000,000 context; upstream rejects max_tokens above
    // 262144 (error 2013).
    for (const [key, base, env] of [
      ['minimax-m4', 'https://api.minimaxi.com/anthropic', 'MINIMAX_API_KEY'],
      ['minimax-global-m4', 'https://api.minimax.io/anthropic', 'MINIMAX_GLOBAL_API_KEY'],
    ]) {
      const model = config.models[key];
      expect(model, key).toBeDefined();
      expect(model.model_id, key).toBe('MiniMax-M4');
      expect(model.max_tokens, key).toBe(262144);
      expect(model.context_window, key).toBe(1000000);
      expect(model.base_url, key).toBe(base);
      expect(model.api_key_env, key).toBe(env);
    }
    for (const alias of ['m4', 'mm-m4', 'minimax-m4']) {
      expect(manager.resolveModelName(alias), alias).toBe('minimax-m4');
    }
    expect(manager.resolveModelName('minimax-io-m4')).toBe('minimax-global-m4');
  });

  it('keeps M3 as the MiniMax default while M4 is pre-release', () => {
    expect(manager.resolveModelName('minimax')).toBe('minimax-m3');
    expect(manager.resolveModelName('minimax-global')).toBe('minimax-global-m3');
  });
});

describe('ConfigManager: user config merging', () => {
  it('fails closed when an explicit config path does not exist', () => {
    expect(() => new ConfigManager('/definitely-missing/ccmr-models.yaml')).toThrow(
      'Config file not found'
    );
  });

  it('user file overrides default_model and adds providers', () => {
    const file = writeTempConfig(`
default_model: my-model-v1
providers:
  myprov:
    display_name: My Provider
    provider: custom
    base_url: https://api.example.com/anthropic
    api_key_env: MY_KEY
    default_variant: v1
    variants:
      v1:
        model_key: my-model-v1
        display_name: "My Model V1"
        model_id: my-model-001
        max_tokens: 4096
        context_window: 128000
`);
    const manager = new ConfigManager(file);
    const config = manager.getConfig();

    expect(config.default_model).toBe('my-model-v1');
    expect(config.models['my-model-v1'].model_id).toBe('my-model-001');
    // Defaults are preserved alongside user additions
    expect(config.models['kimi-k3.1-pro']).toBeDefined();
  });

  it('user file can override a single variant field without losing siblings', () => {
    const file = writeTempConfig(`
providers:
  kimi:
    provider: moonshot
    base_url: https://api.moonshot.ai/anthropic
    api_key_env: KIMI_API_KEY
    variants:
      k3.1-pro:
        display_name: "Kimi K3.1 Pro (patched)"
        model_id: kimi-k3.1-pro-patched
`);
    const manager = new ConfigManager(file);
    const config = manager.getConfig();

    expect(config.models['kimi-k3.1-pro'].model_id).toBe('kimi-k3.1-pro-patched');
    // Sibling variants from defaults survive the merge
    expect(config.models['kimi-k3']).toBeDefined();
  });

  it('rejects invalid gateway values before the server starts', () => {
    const file = writeTempConfig('gateway:\n  port: 70000\n');
    expect(() => new ConfigManager(file)).toThrow('gateway.port');
  });

  it('supports chained aliases and rejects alias cycles', () => {
    const chained = writeTempConfig('aliases:\n  fast: kimi\n');
    expect(new ConfigManager(chained).resolveModelName('fast')).toBe('kimi-k3.1-pro');

    const cyclic = writeTempConfig('aliases:\n  cycle-a: cycle-b\n  cycle-b: cycle-a\n');
    expect(() => new ConfigManager(cyclic)).toThrow('Alias cycle');
  });
});

describe('ConfigManager: API key discovery', () => {
  afterEach(() => {
    delete process.env.KIMI_API_KEY;
  });

  it('marks models available when their env var is set', () => {
    process.env.KIMI_API_KEY = 'test-key-123';
    const manager = new ConfigManager(null);
    expect(manager.getApiKey('kimi-k3.1-pro')).toBe('test-key-123');
    expect(manager.getApiKey('moonshot')).toBe('test-key-123'); // via alias
  });

  it('returns undefined when the env var is missing', () => {
    // An explicit empty parent value must win over any project .env value.
    process.env.KIMI_API_KEY = '';
    const manager = new ConfigManager(null);
    expect(manager.getApiKey('kimi-k3.1-pro')).toBeUndefined();
  });
});

describe('ConfigManager: aggregate key honesty (C1 regression lock)', () => {
  // An explicit empty string in the parent env wins over any .env file
  // value, so blanking every provider var simulates "no key configured"
  // even on machines that carry real keys in the repo .env.
  const providerKeyEnvs = (): string[] => {
    const manager = new ConfigManager(null);
    return [...new Set(Object.values(manager.getConfig().models).map((m) => m.api_key_env))];
  };

  let saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const name of providerKeyEnvs()) {
      saved[name] = process.env[name];
      process.env[name] = '';
    }
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    saved = {};
  });

  it('reports every model as unavailable when no key is configured anywhere', () => {
    const models = new ConfigManager(null).listModels();
    expect(Object.keys(models).length).toBeGreaterThan(10);
    for (const info of Object.values(models)) {
      expect(info.available).toBe(false);
    }
  });

  it('flips availability for exactly one provider when only its key is set', () => {
    process.env.DEEPSEEK_API_KEY = 'unit-test-fake-key'; // never leaves the process
    const models = new ConfigManager(null).listModels();
    const ready = Object.entries(models)
      .filter(([, info]) => info.available)
      .map(([name]) => name)
      .sort();
    expect(ready).toEqual(['deepseek-flash', 'deepseek-v4-pro']);
  });
});

describe('DEFAULT_CONFIG <-> generateConfigFile() template consistency', () => {
  const parsed = yaml.load(generateConfigFile()) as {
    default_model: string;
    providers: Record<string, ProviderConfig>;
    aliases: Record<string, string>;
  };

  it('default_model matches', () => {
    expect(parsed.default_model).toBe(DEFAULT_CONFIG.default_model);
  });

  it('provider sets are identical', () => {
    expect(Object.keys(parsed.providers).sort()).toEqual(
      Object.keys(DEFAULT_CONFIG.providers ?? {}).sort()
    );
  });

  it('every provider matches on connection settings and variants', () => {
    for (const [key, defProvider] of Object.entries(DEFAULT_CONFIG.providers ?? {})) {
      const tplProvider = parsed.providers[key];
      expect(tplProvider, `provider ${key} missing from template`).toBeDefined();
      expect(tplProvider.base_url, `${key}.base_url`).toBe(defProvider.base_url);
      expect(tplProvider.api_key_env, `${key}.api_key_env`).toBe(defProvider.api_key_env);
      expect(tplProvider.default_variant, `${key}.default_variant`).toBe(
        defProvider.default_variant
      );

      expect(
        Object.keys(tplProvider.variants).sort(),
        `${key} variant set`
      ).toEqual(Object.keys(defProvider.variants).sort());

      for (const [vKey, defVariant] of Object.entries(defProvider.variants)) {
        const tplVariant = tplProvider.variants[vKey];
        expect(tplVariant.model_id, `${key}.${vKey}.model_id`).toBe(defVariant.model_id);
        expect(tplVariant.model_key, `${key}.${vKey}.model_key`).toBe(defVariant.model_key);
        expect(tplVariant.max_tokens, `${key}.${vKey}.max_tokens`).toBe(defVariant.max_tokens);
        expect(tplVariant.context_window, `${key}.${vKey}.context_window`).toBe(
          defVariant.context_window
        );
      }
    }
  });

  it('alias tables are identical', () => {
    expect(parsed.aliases).toEqual(DEFAULT_CONFIG.aliases);
  });
});

describe('console_url: single source of truth for "where do I get a key" (C2)', () => {
  const manager = new ConfigManager(null);

  it('every built-in provider with a console_url carries it into its models', () => {
    const config = manager.getConfig();
    const providersWithUrl = Object.fromEntries(
      Object.entries(config.providers ?? {})
        .filter(([, p]) => p.console_url)
        .map(([key, p]) => [key, p.console_url as string])
    );
    // The map is non-trivial: most vendors have a documented console, and
    // exactly the three MiMo token-plan clusters have no public one.
    expect(Object.keys(providersWithUrl).length).toBeGreaterThanOrEqual(12);
    expect(
      Object.entries(config.providers ?? {})
        .filter(([, p]) => !p.console_url)
        .map(([key]) => key)
        .sort()
    ).toEqual(['mimo', 'mimo-token-ams', 'mimo-token-cn']);
    for (const [providerKey, url] of Object.entries(providersWithUrl)) {
      for (const [name, model] of Object.entries(config.models)) {
        if (model.provider_key === providerKey) {
          expect(model.console_url, `${name} inherits ${providerKey} console_url`).toBe(url);
        }
      }
    }
  });

  it('the YAML template mirrors DEFAULT_CONFIG console_urls', () => {
    const template = generateConfigFile();
    for (const [key, p] of Object.entries(DEFAULT_CONFIG.providers ?? {})) {
      if (p.console_url) {
        expect(template).toContain(`console_url: ${p.console_url}`);
      }
    }
  });

  it('the .env template comments stay in sync with provider console_urls', () => {
    // The .env comments are where users actually look for the URL; if one
    // drifts from console_url, the gateway error and the .env disagree.
    const envFile = generateEnvFile();
    for (const [, p] of Object.entries(DEFAULT_CONFIG.providers ?? {})) {
      if (p.console_url) {
        expect(envFile, `${p.api_key_env} comment mentions ${p.console_url}`).toContain(
          p.console_url
        );
      }
    }
  });

  it('rejects a console_url that is not an http(s) URL', () => {
    const file = writeTempConfig(`
default_model: broken-v1
providers:
  broken:
    provider: custom
    base_url: https://api.example.com
    api_key_env: BROKEN_KEY
    console_url: not-a-url
    variants:
      v1: { display_name: "B", model_id: b1, max_tokens: 16, context_window: 8192 }
`);
    expect(() => new ConfigManager(file)).toThrow('console_url');
  });

  it('the tracked .env.example covers every provider env var (review round-1 fix)', () => {
    const example = fs.readFileSync(new URL('../.env.example', import.meta.url), 'utf-8');
    for (const [, p] of Object.entries(DEFAULT_CONFIG.providers ?? {})) {
      expect(example, `${p.api_key_env} documented in .env.example`).toMatch(
        new RegExp(`^${p.api_key_env}=`, 'm')
      );
    }
  });
});
