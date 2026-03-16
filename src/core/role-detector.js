/**
 * Role Detector
 * Parses Amp CLI model format: "role/model_name" → { role, model }
 * Examples:
 *   "oracle/gpt-5.4"       → { role: "oracle", model: "gpt-5.4", key: "oracle/gpt-5.4" }
 *   "smart/claude-opus-4-6" → { role: "smart", model: "claude-opus-4-6", key: "smart/claude-opus-4-6" }
 *   "gpt-5.4"              → inferred from amp-modes.json when unique, else role=null
 */

const config = require('../config');

const KNOWN_ROLES = [
  'smart', 'rush', 'deep', 'oracle', 'librarian',
  'search', 'review', 'handoff', 'lookat', 'painter', 'titling',
];

/**
 * Infer role from plain model string using amp-modes keys.
 * If exactly one key ends with /<model>, use that role.
 * If multiple keys match, prefer KNOWN_ROLES order.
 * @param {string} model
 * @returns {{ role: string, key: string }|null}
 */
function inferRoleFromModel(model) {
  const matches = Object.keys(config.models || {}).filter(k => k.endsWith(`/${model}`));
  if (matches.length === 0) return null;

  const pick = matches.sort((a, b) => {
    const roleA = a.split('/')[0];
    const roleB = b.split('/')[0];
    return KNOWN_ROLES.indexOf(roleA) - KNOWN_ROLES.indexOf(roleB);
  })[0];

  const role = pick.split('/')[0];
  if (!KNOWN_ROLES.includes(role)) return null;
  return { role, key: pick };
}

/**
 * Parse a model string from Amp CLI into role + model components.
 * @param {string} modelStr - The model string (e.g., "oracle/gpt-5.4")
 * @returns {{ role: string|null, model: string, key: string|null, raw: string }}
 */
function detectRole(modelStr) {
  if (!modelStr || typeof modelStr !== 'string') {
    return { role: null, model: modelStr || '', key: null, raw: modelStr || '' };
  }

  const trimmed = modelStr.trim();
  const slashIndex = trimmed.indexOf('/');

  if (slashIndex > 0) {
    const possibleRole = trimmed.substring(0, slashIndex).toLowerCase();
    const model = trimmed.substring(slashIndex + 1);

    if (KNOWN_ROLES.includes(possibleRole)) {
      return {
        role: possibleRole,
        model,
        key: `${possibleRole}/${model}`,
        raw: trimmed,
      };
    }
  }

  // No role prefix — try infer from configured mode keys
  const inferred = inferRoleFromModel(trimmed);
  if (inferred) {
    return {
      role: inferred.role,
      model: trimmed,
      key: inferred.key,
      raw: trimmed,
    };
  }

  // No role prefix and no unique mapping — return model as-is
  return { role: null, model: trimmed, key: null, raw: trimmed };
}

module.exports = { detectRole, KNOWN_ROLES };
