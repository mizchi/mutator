import type { Reporter, TestSpecification } from 'vitest/node';
import { defineConfig, mergeConfig } from 'vitest/config';
import config, { ByName } from './vitest.config.ts';

class WithoutQueueNotifications extends ByName {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    // Suppress just the queued notification while keeping Vitest's real module state and results.
    const { reporters } = this.ctx as unknown as { reporters: Reporter[] };
    for (const reporter of reporters) reporter.onTestModuleQueued = () => {};
    return super.sort(files);
  }
}

export default mergeConfig(config, defineConfig({ test: { sequence: { sequencer: WithoutQueueNotifications } } }));
