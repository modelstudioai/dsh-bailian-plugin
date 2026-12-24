import { useSyncExternalStore, type ComponentType, type ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ConvViewProps, MessageImagesOwnerProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { UseTrajectory } from '@deepseek-ai/dsh-client-ui-trajectory/client'
import type {
  HostObservable, PropsLocale, PropsRenderFactories, SnapshotSelectorHook, StoredEntry,
} from '@deepseek-ai/dsh-client-ui-slots'
import { orderCloudTrajectory } from './trajectory.ts'

type ViewProps = ConvViewProps & PropsLocale<'trajectory'> & PropsRenderFactories & {
  useDuration: SnapshotSelectorHook<boolean>
}
type NativeProps = ViewProps & {
  renderSlot: (key: 'conversation.trajectory.images', owner: MessageImagesOwnerProps) => ReactNode
}
type NativeInjection = { hooks: { duration: HostObservable<boolean> } }

// Shadow only the view registration and pass a projected snapshot to the
// installed DSH component. Rendering, selection and request inspection stay
// with the native view. The original slot still supplies the image renderer.
export function mountOrderedTrajectoryView(ctx: Context) {
  ctx.slots.inject('conversation.view', () => {
    // The released header reads every entry, including shadowed registrations.
    // The stock label remains the one tab that opens this slot.
    const style = document.createElement('style')
    style.textContent = '[data-conversation-tabs] > [role="tab"]:has(span:empty) { display: none }'
    document.head.append(style)
    let native: StoredEntry | undefined
    let dispose: (() => void) | undefined
    const reconcile = () => {
      const entry = ctx.slots.entries('conversation.view').find(option =>
        option.options.id === 'trajectory' && (option.options.priority ?? 0) === 0)
      if (entry === native) return
      native = entry
      dispose?.()
      dispose = undefined
      if (!entry?.inject) return
      const NativeView = entry.component as ComponentType<NativeProps>
      const inject = entry.inject as unknown as (id: SessionId) => NativeInjection
      dispose = ctx.slots.register({
        name: 'conversation.view', id: 'trajectory', priority: -1,
        order: entry.options.order, label: '', locale: 'trajectory',
        inject: (sessionId: SessionId) => ({ ...inject(sessionId), trajectorySession: sessionId }),
      }, function OrderedTrajectory(props: ViewProps & { trajectorySession: SessionId }) {
        const images = useSyncExternalStore(
          listener => ctx.slots.subscribe('conversation.trajectory.images', listener),
          () => ctx.slots.entriesOfSlot('conversation.trajectory.images')[0],
        )
        const useTrajectory: UseTrajectory = (select, equal) =>
          props.useTrajectory(snapshot => select(orderCloudTrajectory(snapshot)), equal)
        return <NativeView {...props} useTrajectory={useTrajectory} renderSlot={(_key, owner) => {
          if (!images) return null
          const Images = images.component as ComponentType<MessageImagesOwnerProps & PropsRenderFactories>
          return <Images {...images.inject?.(props.trajectorySession as never)} {...owner} renderFactorySlot={props.renderFactorySlot} />
        }} />
      })
    }
    const unsubscribe = ctx.slots.subscribe('conversation.view', reconcile)
    reconcile()
    return () => {
      style.remove()
      unsubscribe()
      dispose?.()
    }
  })
}
