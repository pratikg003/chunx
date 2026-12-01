import type { GetStaticProps } from 'next'
import * as chunkStore from '@/lib/chunkStore'

// Test harness for e2e/chunk-store.spec.ts: exposes the chunk store module as
// window.__chunkStore so Playwright can drive the OPFS store in a real
// browser. Not served in production builds, except the e2e one.

export const getStaticProps: GetStaticProps = async () =>
  process.env.NODE_ENV !== 'production' || process.env.NEXT_PUBLIC_E2E_HOOKS === '1'
    ? { props: {} }
    : { notFound: true }

declare global {
  interface Window {
    __chunkStore?: typeof chunkStore
  }
}

if (typeof window !== 'undefined') window.__chunkStore = chunkStore

export default function ChunkStoreHarness() {
  return <p className="p-8 font-mono">chunk store harness</p>
}
