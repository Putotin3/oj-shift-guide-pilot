import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';

function inside(parent, child) {
  const path = relative(parent, child);
  return path !== '' && path !== '..' && !path.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(path);
}

export function assertTestFixturePolicy(env, dataDir, projectDir) {
  if (env.GUIDEPAY_TEST_FIXTURES !== '1') return;
  const target = realpathSync(dataDir);
  const project = realpathSync(projectDir);
  if (env.NODE_ENV === 'production' || !(env.NODE_ENV === 'test' || env.NODE_TEST_CONTEXT)
      || !env.GUIDEPAY_DATA_DIR || !inside(realpathSync(tmpdir()), target)
      || target === project || inside(project, target)
      || resolve(target) === resolve(tmpdir())) {
    throw new Error('test_fixtures_require_isolated_temporary_test_directory');
  }
}
