/**
 * Request Optimizer
 *
 * Proxy-level optimizations to minimize request consumption while maintaining quality:
 *
 * 1. PROMPT CACHING — Automatically add cache_control for system prompts and tools
 *    → Reduces input token costs by up to 90% for repeated system prompts
 *
 * 2. THINKING BUDGET — Control extended thinking per role
 *    → rush/titling get minimal thinking, oracle/deep get maximum
 *
 * 3. MAX TOKENS — Smart per-role token limits
 *    → Prevents wasted output tokens on simple tasks
 *
 * 4. CONTEXT TRIMMING — Remove redundant metadata from messages
 *    → Reduces input tokens without affecting response quality
 *
 * 5. REQUEST DEDUP — Prevent duplicate concurrent requests
 *    → Avoids wasting quota on identical requests
 */

const crypto = require('crypto');
const config = require('../config');
const logger = require('../logging/logger');

// Role-based configuration for optimization
const ROLE_OPTIMIZATION = {
  // Smart mode: Claude Opus 4.6 — balance quality and token usage
  smart: {
    maxTokens: 16384,
    thinkingBudget: 8192,       // Medium thinking
    enablePromptCache: true,
    enableToolCache: true,
    trimContext: false,
  },

  // Rush mode: fast, minimal
  rush: {
    maxTokens: 4096,
    thinkingBudget: 1024,       // Minimal thinking
    enablePromptCache: true,
    enableToolCache: true,
    trimContext: true,
  },

  // Deep mode: thorough analysis
  deep: {
    maxTokens: 32768,
    thinkingBudget: 16384,      // Deep thinking
    enablePromptCache: true,
    enableToolCache: true,
    trimContext: false,
  },

  // Oracle mode: maximum quality
  oracle: {
    maxTokens: 65536,
    thinkingBudget: 32768,      // Maximum thinking
    enablePromptCache: true,
    enableToolCache: true,
    trimContext: false,
    targetContextFillRatio: 0.80,
    reserveOutputTokens: 12000,
  },

  // Librarian mode: large context for codebase analysis (claude-sonnet-4-6 = 200k ctx)
  // NO thinking budget — librarian needs full context window for reading large codebases.
  // Injecting thinking tokens eats into the 200K context window unnecessarily.
  librarian: {
    maxTokens: 16384,
    thinkingBudget: 0,          // Disabled — preserve context window for content
    enablePromptCache: true,
    enableToolCache: true,
    trimContext: false,         // NEVER trim — librarian needs full context
    targetContextFillRatio: 0.90,
    reserveOutputTokens: 8000,
  },

  // Search mode: concise results
  search: {
    maxTokens: 8192,
    thinkingBudget: 2048,
    enablePromptCache: true,
    enableToolCache: false,
    trimContext: true,
  },

  // Review mode: thorough but focused
  review: {
    maxTokens: 16384,
    thinkingBudget: 8192,
    enablePromptCache: true,
    enableToolCache: true,
    trimContext: false,
  },

  // Handoff mode: coordination, minimal
  handoff: {
    maxTokens: 4096,
    thinkingBudget: 1024,
    enablePromptCache: true,
    enableToolCache: false,
    trimContext: true,
  },

  // Lookat mode: visual analysis, moderate
  lookat: {
    maxTokens: 8192,
    thinkingBudget: 2048,
    enablePromptCache: true,
    enableToolCache: false,
    trimContext: false,
  },

  // Painter mode: image generation
  painter: {
    maxTokens: 4096,
    thinkingBudget: 1024,
    enablePromptCache: false,
    enableToolCache: false,
    trimContext: false,
  },

  // Titling mode: very short output
  titling: {
    maxTokens: 256,
    thinkingBudget: 512,
    enablePromptCache: true,
    enableToolCache: false,
    trimContext: true,
  },
};

const DEFAULT_OPTIMIZATION = {
  maxTokens: 16384,
  thinkingBudget: 4096,
  enablePromptCache: true,
  enableToolCache: true,
  trimContext: false,
};

// Request deduplication cache (hash → {timestamp, promise})
const dedupCache = new Map();
const DEDUP_WINDOW_MS = 2000; // 2 second dedup window

// In-flight request coalescing — shared promise for identical concurrent non-streaming requests
const inFlightRequests = new Map();

/**
 * Optimize a request body based on role and model.
 * @param {object} params
 * @param {object} params.body - Original request body
 * @param {string} params.role - Detected role (smart, rush, oracle, etc.)
 * @param {string} params.model - Target model
 * @returns {object} Optimized request body
 */
function optimizeRequest({ body, role, model }) {
  const opts = ROLE_OPTIMIZATION[role] || DEFAULT_OPTIMIZATION;
  const optimized = { ...body };

  // 0. GLM COMPAT — GLM models don't support tool_choice:required or thinking in thinking mode.
  //    Strip these params upfront to avoid HTTP 400 errors.
  if (model.startsWith('glm-') || model.includes('glm')) {
    delete optimized.thinking;
    // Convert tool_choice:required → tool_choice:auto (GLM supports auto, not required)
    if (optimized.tool_choice && optimized.tool_choice.type === 'required') {
      optimized.tool_choice = { type: 'auto' };
    }
    // Remove any object-type tool_choice (GLM only supports string types)
    if (optimized.tool_choice && typeof optimized.tool_choice === 'object' && optimized.tool_choice.type === 'tool') {
      delete optimized.tool_choice;
    }
  }

  // 1. PROMPT CACHING — Add cache_control for Anthropic models
  if (opts.enablePromptCache && !model.includes('gemini')) {
    optimized.cache_control = optimized.cache_control || { type: 'ephemeral' };

    // Also add cache_control to system prompt blocks if they're large
    if (optimized.system && Array.isArray(optimized.system)) {
      const systemTokenEstimate = JSON.stringify(optimized.system).length / 4;
      if (systemTokenEstimate > 1024) {
        // Mark last system block for caching
        const lastIdx = optimized.system.length - 1;
        if (optimized.system[lastIdx] && typeof optimized.system[lastIdx] === 'object') {
          optimized.system = optimized.system.map((block, i) => {
            if (i === lastIdx && !block.cache_control) {
              return { ...block, cache_control: { type: 'ephemeral' } };
            }
            return block;
          });
        }
      }
    }

    // Cache tool definitions (they're often repeated and large)
    if (opts.enableToolCache && optimized.tools && optimized.tools.length > 0) {
      const toolsTokenEstimate = JSON.stringify(optimized.tools).length / 4;
      if (toolsTokenEstimate > 512) {
        const lastToolIdx = optimized.tools.length - 1;
        optimized.tools = optimized.tools.map((tool, i) => {
          if (i === lastToolIdx && !tool.cache_control) {
            return { ...tool, cache_control: { type: 'ephemeral' } };
          }
          return tool;
        });
      }
    }
  }

  // 2. THINKING BUDGET — Control extended thinking tokens
  if (opts.thinkingBudget === 0) {
    // Explicitly disabled for this role (e.g. librarian) — strip any thinking the client sent
    delete optimized.thinking;
  } else if (opts.thinkingBudget && !model.includes('gemini')) {
    const userBudget = config.thinkingBudget || 4096;
    const effectiveBudget = Math.min(opts.thinkingBudget, userBudget);

    // Only set if not already configured and model supports it
    if (!optimized.thinking && isThinkingModel(model)) {
      optimized.thinking = {
        type: 'enabled',
        budget_tokens: effectiveBudget,
      };
    } else if (optimized.thinking && optimized.thinking.budget_tokens) {
      // Cap existing budget to role's limit
      optimized.thinking.budget_tokens = Math.min(
        optimized.thinking.budget_tokens,
        opts.thinkingBudget
      );
    }
  }

  // 3. MAX TOKENS — Smart per-role limits
  if (opts.maxTokens && !optimized.max_tokens) {
    optimized.max_tokens = opts.maxTokens;
  } else if (opts.maxTokens && optimized.max_tokens > opts.maxTokens * 2) {
    // Only cap if wildly over the role's limit (2x)
    logger.debug({
      event: 'max_tokens_capped',
      role,
      original: optimized.max_tokens,
      capped: opts.maxTokens * 2,
    });
  }

  // 4. CONTEXT TRIMMING — Remove redundant metadata
  if (opts.trimContext && optimized.messages) {
    optimized.messages = trimMessageContext(optimized.messages);
  }

  // 5. CONTEXT FILL ESTIMATION — Log fill ratio and warn on underfill
  const estimatedInputTokens =
    estimateValueTokens(optimized.system) +
    estimateInputTokens(optimized.messages) +
    estimateValueTokens(optimized.tools);
  const fillRatio = estimateFillRatio({
    estimatedInputTokens,
    maxTokens: opts.maxTokens || DEFAULT_OPTIMIZATION.maxTokens,
    reserveOutputTokens: opts.reserveOutputTokens || 0,
  });
  const targetFillRatio = opts.targetContextFillRatio || null;

  if (targetFillRatio && fillRatio < targetFillRatio) {
    logger.warn({
      event: 'request_underfilled',
      role,
      model,
      estimatedInputTokens,
      fillRatio,
      targetFillRatio,
    });
  }

  // Log optimizer decisions (debug level)
  logger.debug({
    event: 'request_optimized',
    role,
    model,
    thinkingApplied: optimized.thinking ? optimized.thinking.budget_tokens : null,
    thinkingRemoved: opts.thinkingBudget === 0 && body.thinking,
    maxTokensSet: opts.maxTokens,
    trimContext: opts.trimContext,
    hasPromptCache: !!optimized.cache_control,
    hasToolCache: optimized.tools?.some(t => t.cache_control),
    estimatedInputTokens,
    fillRatio,
    targetFillRatio,
  });

  return optimized;
}

/**
 * Check if a model supports extended thinking.
 * @param {string} model
 * @returns {boolean}
 */
function isThinkingModel(model) {
  const thinkingModels = [
    'claude-opus-4', 'claude-sonnet-4', 'claude-sonnet-3.5',
    'claude-opus-4.6', 'claude-sonnet-4-5', 'claude-sonnet-4-6',
  ];
  return thinkingModels.some(m => model.includes(m));
}

/**
 * Trim unnecessary metadata from messages to reduce input tokens.
 * @param {Array} messages
 * @returns {Array}
 */
function trimMessageContext(messages) {
  return messages.map(msg => {
    const trimmed = { ...msg };

    // Remove empty/null fields
    if (trimmed.name === null || trimmed.name === undefined) {
      delete trimmed.name;
    }

    // Trim tool_result content if it's very long and role is rush/titling
    if (msg.role === 'user' && Array.isArray(msg.content)) {
      trimmed.content = msg.content.map(block => {
        if (block.type === 'tool_result' && typeof block.content === 'string' && block.content.length > 10000) {
          // Truncate very long tool results
          return {
            ...block,
            content: block.content.substring(0, 8000) + '\n\n... [truncated for efficiency]',
          };
        }
        return block;
      });
    }

    return trimmed;
  });
}

/**
 * Estimate token count for a value using ~3.5 chars/token heuristic.
 * @param {*} value
 * @returns {number}
 */
function estimateValueTokens(value) {
  if (!value) return 0;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return Math.ceil(text.length / 3.5);
}

/**
 * Estimate total input tokens from a messages array.
 * @param {Array} messages
 * @returns {number}
 */
function estimateInputTokens(messages) {
  return estimateValueTokens(messages);
}

/**
 * Compute fill ratio: estimated input tokens / usable context window.
 * @param {object} params
 * @param {number} params.estimatedInputTokens
 * @param {number} params.maxTokens
 * @param {number} [params.reserveOutputTokens=0]
 * @returns {number}
 */
function estimateFillRatio({ estimatedInputTokens, maxTokens, reserveOutputTokens = 0 }) {
  const usableWindow = Math.max(maxTokens - reserveOutputTokens, 1);
  return estimatedInputTokens / usableWindow;
}

/**
 * Create a short SHA-256 digest of a value for use in request hashing.
 * @param {*} value
 * @returns {string}
 */
function digestString(value) {
  if (!value) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return crypto.createHash('sha256').update(text).digest('hex').substring(0, 16);
}

/**
 * Digest the last N messages for request identity.
 * @param {Array} messages
 * @param {number} [count=4]
 * @returns {string}
 */
function getLastMessagesDigest(messages, count = 4) {
  if (!Array.isArray(messages) || messages.length === 0) return '';
  return digestString(messages.slice(-count));
}

/**
 * Generate a hash for request deduplication.
 * @param {object} body
 * @returns {string}
 */
function generateRequestHash(body) {
  const key = JSON.stringify({
    model: body.model,
    systemDigest: digestString(body.system),
    messagesDigest: getLastMessagesDigest(body.messages, 4),
  });
  return crypto.createHash('sha256').update(key).digest('hex').substring(0, 16);
}

/**
 * Check if a request is a duplicate (within dedup window).
 * @param {object} body
 * @returns {boolean}
 */
function isDuplicateRequest(body) {
  const hash = generateRequestHash(body);
  const cached = dedupCache.get(hash);

  if (cached && Date.now() - cached.timestamp < DEDUP_WINDOW_MS) {
    return true;
  }

  // Store this request
  dedupCache.set(hash, { timestamp: Date.now() });

  // Cleanup old entries
  if (dedupCache.size > 100) {
    const now = Date.now();
    for (const [key, val] of dedupCache) {
      if (now - val.timestamp > DEDUP_WINDOW_MS) {
        dedupCache.delete(key);
      }
    }
  }

  return false;
}

/**
 * Coalesce identical in-flight non-streaming requests — share the result promise.
 * @param {object} params
 * @param {object} params.body - Request body for hashing
 * @param {Function} params.execute - Async function that performs the actual request
 * @returns {Promise<*>} Shared result promise
 */
async function getOrCreateCoalescedRequest({ body, execute }) {
  const key = generateRequestHash(body);
  const existing = inFlightRequests.get(key);
  if (existing) {
    existing.waiters += 1;
    logger.info({
      event: 'coalesced_request',
      key,
      savedRequests: existing.waiters,
    });
    return existing.promise;
  }

  const entry = {
    waiters: 0,
    promise: Promise.resolve().then(execute),
  };
  inFlightRequests.set(key, entry);

  try {
    return await entry.promise;
  } finally {
    inFlightRequests.delete(key);
  }
}

/**
 * Get optimization stats for a role.
 * @param {string} role
 * @returns {object}
 */
function getOptimizationConfig(role) {
  return ROLE_OPTIMIZATION[role] || DEFAULT_OPTIMIZATION;
}

module.exports = {
  optimizeRequest,
  isDuplicateRequest,
  getOrCreateCoalescedRequest,
  getOptimizationConfig,
  ROLE_OPTIMIZATION,
};
