import { useReducedMotion } from "motion/react"
import { Component, lazy, Suspense, useEffect, useState, type ReactNode } from "react"

import { cn } from "@renderer/lib/utils"

const PixelReveal = lazy(async () => ({ default: (await import("img-fx")).ImageGeneration }))

export function GeneratedImageFrame({
  src,
  animate,
  children,
}: {
  src: string
  animate: boolean
  children: ReactNode
}): React.JSX.Element {
  const reducedMotion = useReducedMotion()
  const shouldReveal =
    animate &&
    !reducedMotion &&
    typeof WebGL2RenderingContext !== "undefined" &&
    typeof ResizeObserver !== "undefined"
  return (
    <div className="relative size-full min-h-0 min-w-0 overflow-hidden rounded-xl">
      {children}
      {shouldReveal ? <ImageReveal key={src} src={src} /> : null}
    </div>
  )
}

function ImageReveal({ src }: { src: string }): React.JSX.Element | null {
  const [revealing, setRevealing] = useState(false)
  const [settled, setSettled] = useState(false)
  const [images] = useState(() => [src])
  useEffect(() => {
    if (settled) return
    const timer = window.setTimeout(() => setSettled(true), 4_000)
    return () => window.clearTimeout(timer)
  }, [settled])

  if (settled) return null
  return (
    <ImageEffectBoundary>
      <div
        aria-hidden="true"
        className={cn("pointer-events-none absolute inset-0", !revealing && "opacity-0")}
      >
        <Suspense fallback={null}>
          <PixelReveal
            preset="pixels-organic"
            images={images}
            autoReveal
            revealInitialDelay={0}
            className="size-full"
            onCycle={({ phase, src: cycleSrc }) => {
              if (cycleSrc !== src) return
              if (phase === "reveal") setRevealing(true)
              if (phase === "visible") setSettled(true)
            }}
          >
            <div className="size-full" />
          </PixelReveal>
        </Suspense>
      </div>
    </ImageEffectBoundary>
  )
}

class ImageEffectBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    return this.state.failed ? null : this.props.children
  }
}
