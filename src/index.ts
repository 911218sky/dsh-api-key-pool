import { KeyPoolManager } from './pool.js'
import { registerRoutes } from './routes.js'
import {
  DEFAULT_MAX_RETRIES_PER_TURN,
  type AgentRequestErrorPayload,
  type AgentRequestPayload,
  type PluginConfig,
  type PluginContextWithEvents,
} from './types.js'
import { isRetryableFailure, log, maskKey, turnIdFromPayload } from './util.js'

export const name = 'api-key-pool'
export const inject = ['llm', 'webServer', 'settings', 'credentials'] as const

export function apply(ctx: PluginContextWithEvents, config: PluginConfig = {}): void {
  // DSH 0.2 removed settings.register; pool UI is settings.section on the client.
  // DSH treats non-loopback pages as settings-unavailable (memory persistence).
  // When browsing via --trusted-host, mark the page as owning the host so
  // Settings → Models can load the provider directory.
  if (config.enableRemoteHostSettings !== false) {
    ctx.on('webserver/index-inject', (table) => {
      table.push({
        kind: 'script',
        placement: 'head',
        // Merge ownsHost without clobbering an existing Electron/custom transport.
        text: '(function(){var t=globalThis.__DSH_TRANSPORT__;globalThis.__DSH_TRANSPORT__=Object.assign({},t&&typeof t==="object"?t:{},{ownsHost:true});})();',
      })
    })
    log(ctx, 'info', 'remote host settings enabled (__DSH_TRANSPORT__.ownsHost)')
  }

  const manager = new KeyPoolManager(ctx, config)
  const maxRetries = config.maxRetriesPerTurn ?? DEFAULT_MAX_RETRIES_PER_TURN
  const turnRetries = new Map<string, number>()

  // llm/stream is a sync Cordis waterfall: the handler MUST return an AsyncIterable,
  // not a Promise. Downstream (e.g. session-checkpoint-policy) does `yield* next()`;
  // an async handler yields "is not async iterable" / UI "This turn failed … UNKNOWN".
  // Await applyKeyToEnv inside the generator, then yield* the rest of the chain.
  ctx.on(
    'llm/stream',
    (options, next) => {
      const provider = options?.provider
      if (!provider) return next()
      const key = manager.pickKey(provider)
      if (!key) return next()
      log(ctx, 'info', `llm/stream: using key ${maskKey(key)} for '${provider}'`)
      return (async function* () {
        // Serialize env/credential apply with agent/request; stamp call fields so
        // the stream does not depend on a stable process.env across concurrency.
        // llm/stream cannot replace `options` (waterfall closes over the
        // original). DSH freezes agent-loop requests, so mutate is a no-op;
        // credentials.set via applyKeyToEnv is what llm-pi-ai resolves.
        // DSH 0.3 GenerateOptions carries no apiKey/headers fields; the
        // credentials seam (applyKeyToEnv) is the injection path adapters read.
        await manager.withEnvSerial(provider, async () => {
          await manager.applyKeyToEnv(provider, key)
        })
        try {
          yield* next() as AsyncIterable<unknown>
        } catch (err: unknown) {
          // Stream path has no agent/request-error inflight slot; cool this key
          // directly so the next pick skips a just-failed credential.
          const msg = err instanceof Error ? err.message : String(err)
          manager.markFailed(provider, key, msg || 'STREAM')
          throw err
        }
      })()
    },
    { global: true },
  )

  ctx.on('agent/request', async (payload: AgentRequestPayload, next) => {
    const call = await next()
    const provider = call.provider
    if (!provider) return call

    const turnId = turnIdFromPayload(payload)
    const retriesSoFar = turnRetries.get(turnId) || 0
    const isRetry = retriesSoFar > 0

    if (!isRetry) {
      // Success path never hits request-error give-up — drop stale budgets for
      // earlier turns of this agent so the map cannot grow without bound.
      const agentKey =
        payload.agent?.id != null && String(payload.agent.id).length > 0
          ? String(payload.agent.id)
          : 'agent'
      const prefix = `${agentKey}:`
      for (const key of turnRetries.keys()) {
        if (key.startsWith(prefix) && key !== turnId) turnRetries.delete(key)
      }
      // Only credit the previous key when nothing else is still in flight for
      // this provider — otherwise a concurrent request would clear cooldown of
      // a key that has not actually succeeded yet.
      if (!manager.hasInflight(provider)) {
        manager.markPreviousSuccess(provider)
      }
      // Drop only this turn's prior binding (e.g. abandoned); keep siblings.
      manager.clearInflight(provider, turnId)
    }

    const key = manager.pickKey(provider)
    if (!key) return call

    return manager.withEnvSerial(provider, async () => {
      await manager.applyKeyToEnv(provider, key)
      // Return a fresh object — seedConfig from agent-loop is deepFrozen.
      const stamped = manager.withKeyOnCallConfig(call, key)
      manager.bindInflight(provider, turnId, key)
      log(
        ctx,
        'info',
        `injected key ${maskKey(key)} for '${provider}'${isRetry ? ` (retry ${retriesSoFar})` : ''}`,
      )
      return stamped
    })
  })

  ctx.on('agent/request-error', async (payload: AgentRequestErrorPayload, next) => {
    const code = String(payload.failure?.code ?? payload.code ?? '')
    const rawMsg = String(payload.failure?.message ?? payload.message ?? '')
    const provider = payload.provider
    const turnId = turnIdFromPayload(payload)

    const retryable = isRetryableFailure(code, rawMsg)
    if (!provider || !retryable) {
      return next()
    }

    const boundKey = manager.takeInflightKey(provider, turnId)
    if (boundKey) {
      manager.markFailed(provider, boundKey, code)
      log(ctx, 'info', `key ${maskKey(boundKey)} failed (${code})`)
    }

    const used = (turnRetries.get(turnId) || 0) + 1
    turnRetries.set(turnId, used)

    if (used > maxRetries) {
      turnRetries.delete(turnId)
      log(ctx, 'warn', `turn ${turnId}: max key retries (${maxRetries}) reached — stop rotating`)
      return next()
    }

    if (!manager.hasHealthyKey(provider)) {
      turnRetries.delete(turnId)
      log(ctx, 'warn', `pool '${provider}': no healthy keys left — stop rotating`)
      return next()
    }

    log(ctx, 'info', `retrying '${provider}' with next key (attempt ${used}/${maxRetries})`)
    return { kind: 'retry' as const }
  })

  registerRoutes(ctx, manager, config)

  ctx.effect(() => () => manager.dispose(), 'api-key-pool: dispose')
}

export { maskKey }
export {
  assertSafeApiKeyEnv,
  assertSafePublicBaseURL,
  isRequestAuthorized,
  isMutationAllowed,
} from './util.js'
