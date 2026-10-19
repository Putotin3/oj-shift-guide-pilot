import { isAbsolute } from 'node:path';
import { loadBokunConfig } from './bokun.mjs';
import { loadVerifiedLineConfig } from './line-config.mjs';

// Fixed identifiers only: no configuration values reach fatal logs.
export function productionConfigErrors(env) {
  const errors = [];
  const port = Number(env.PORT || 4173);
  if (!Number.isInteger(port) || port < 1 || port > 65535) errors.push('invalid_port');
  if (env.GUIDEPAY_DATA_DIR && !isAbsolute(env.GUIDEPAY_DATA_DIR)) errors.push('data_directory_must_be_absolute');
  if (!['', '0', '1'].includes(env.GUIDEPAY_TRUST_PROXY || '')) errors.push('invalid_proxy_flag');
  const logBytes = Number(env.GUIDEPAY_LOG_MAX_BYTES || 1048576);
  if (!Number.isSafeInteger(logBytes) || logBytes < 1024) errors.push('invalid_log_limit');
  if (env.GUIDEPAY_TEST_FIXTURES && env.GUIDEPAY_TEST_FIXTURES !== '0') errors.push('test_fixtures_forbidden');
  if (env.GUIDEPAY_TODAY || env.GUIDEPAY_QA_PASSWORD) errors.push('test_override_forbidden');
  for (const [name, load] of [['BOKUN', loadBokunConfig], ['LINE', loadVerifiedLineConfig]]) {
    if (!['', '0', '1'].includes(env[`GUIDEPAY_${name}_ENABLED`] || '')) errors.push('invalid_integration_flag');
    const config = load(env);
    if (config.enabled && (config.transport !== 'live' || !config.configured)) errors.push('invalid_live_integration');
  }
  for(const flag of ['GUIDEPAY_LINE_RECEIVE_ENABLED','GUIDEPAY_LINE_SEND_ENABLED'])if(!['','0','1'].includes(env[flag]||''))errors.push('invalid_integration_flag');
  if (env.GUIDEPAY_BOKUN_FIXTURE_PATH || env.GUIDEPAY_LINE_MOCK_LOG || env.GUIDEPAY_LINE_MOCK_FAIL === '1') errors.push('mock_configuration_forbidden');
  return [...new Set(errors)];
}
