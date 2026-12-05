import type { OrcaAdapter } from '../../core/types.ts'
import { OrcaCliAdapter } from './orca.ts'
import { FakeOrcaAdapter } from './fake-orca.ts'

export function createOrcaAdapter(options: { cli?: string; fake?: boolean } = {}): OrcaAdapter {
  if (options.fake || process.env.ORCA_BOARD_FAKE === '1') {
    return new FakeOrcaAdapter({
      repos: [
        {
          id: 'fake-repo',
          path: process.cwd(),
          displayName: 'sandbox',
          kind: 'git'
        }
      ]
    })
  }
  return new OrcaCliAdapter({ cli: options.cli })
}
