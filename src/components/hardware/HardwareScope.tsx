import { useEffect, useRef } from 'react'
import type { Esp32Bluetooth, HardwareSample } from '../../services/bluetooth'
import type { Accent } from '../../types'
import { subscribeFrame } from '../../utils/frameLoop'
import { GraphAxisLabel, GraphLegend } from '../GraphLegend'
import { drawGrid } from '../oscilloscope/draw'
import { ZoomControls } from '../oscilloscope/ZoomControls'
import { useBioScope } from '../../context/BioScopeContext'

export interface HardwareTrace {
  label: string
  accent: Accent
  value: (sample: HardwareSample) => number | null
  step?: boolean
}

interface Props {
  channel: string
  title: string
  subtitle: string
  unit: string
  upperLimit: number
  autoScale?: boolean
  traces: readonly HardwareTrace[]
  capture: Esp32Bluetooth['capture']
  sampleRate: number
  windowSeconds: number
  live: boolean
}

const colors: Record<Accent, string> = { green: '#448268', amber: '#b36b38', purple: '#715993', cyan: '#317a86' }

export function HardwareScope({ channel, title, subtitle, unit, upperLimit, autoScale, traces, capture, sampleRate, windowSeconds, live }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const axisRef = useRef<HTMLDivElement>(null)
  const id = `panel-${channel}`
  const { verticalZoom } = useBioScope()

  useEffect(() => {
    const canvas = canvasRef.current
    const axis = axisRef.current
    const context = canvas?.getContext('2d')
    if (!canvas || !context || !axis) return
    let width = 0, height = 0
    let last: HardwareSample | undefined

    const render = () => {
      const history = capture()
      const newest = history.at(-1)
      if (!width || !height || !newest || newest === last) return
      last = newest
      const start = newest.timeSeconds - windowSeconds
      const visible = history.filter(sample => sample.timeSeconds >= start)
      let low = 0, high = upperLimit
      let center = upperLimit / 2
      if (autoScale || verticalZoom > 1) {
        let minimum = Infinity, maximum = -Infinity
        for (const sample of visible) {
          for (const trace of traces) {
            const value = trace.value(sample)
            if (value === null) continue
            minimum = Math.min(minimum, value)
            maximum = Math.max(maximum, value)
          }
        }
        if (minimum <= maximum) {
          if (autoScale) {
            const margin = Math.max(1, (maximum - minimum) * .1)
            low = Math.max(0, Math.floor(minimum - margin))
            high = Math.min(upperLimit, Math.ceil(maximum + margin))
            center = (low + high) / 2
          } else {
            center = (minimum + maximum) / 2
          }
        }
      }
      const halfSpan = (high - low) / (2 * verticalZoom)
      low = center - halfSpan
      high = center + halfSpan
      const tick = (value: number) => unit === 'Voltage (V)' ? value.toFixed(2) : value.toFixed(halfSpan < 2 ? 2 : 0)
      Array.from(axis.children).forEach((element, index) => {
        element.textContent = tick(high - index * (high - low) / 4)
      })
      drawGrid(context, width, height)
      for (const trace of traces) {
        let previousTime: number | null = null, previousY = 0
        context.beginPath()
        context.strokeStyle = colors[trace.accent]
        context.fillStyle = colors[trace.accent]
        context.lineWidth = 1.7
        for (const sample of visible) {
          const value = trace.value(sample)
          if (value === null) {
            previousTime = null
            continue
          }
          const x = (sample.timeSeconds - start) / windowSeconds * (width - 1)
          const y = 1 + (high - value) / (high - low) * (height - 2)
          if (previousTime === null || sample.timeSeconds - previousTime > 1.5 / sampleRate) {
            context.moveTo(x, y)
            context.fillRect(Math.max(0, x - 1), y - 1, 2, 2)
          } else {
            if (trace.step) context.lineTo(x, previousY)
            context.lineTo(x, y)
          }
          previousTime = sample.timeSeconds
          previousY = y
        }
        context.stroke()
      }
    }

    const resize = () => {
      const bounds = canvas.getBoundingClientRect()
      const ratio = window.devicePixelRatio || 1
      width = bounds.width
      height = bounds.height
      canvas.width = Math.round(width * ratio)
      canvas.height = Math.round(height * ratio)
      context.setTransform(ratio, 0, 0, ratio, 0, 0)
      last = undefined
      render()
    }
    const observer = new ResizeObserver(resize)
    observer.observe(canvas)
    resize()
    const unsubscribe = live ? subscribeFrame(render) : undefined
    return () => { unsubscribe?.(); observer.disconnect() }
  }, [autoScale, capture, live, sampleRate, traces, unit, upperLimit, windowSeconds, verticalZoom])

  return <section className={`scope-panel accent-${traces[0].accent}`} aria-labelledby={id}>
    <div className="scope-heading"><div className="scope-title"><span className="channel-badge">{channel}</span><div><h3 id={id}>{title}</h3><p>{subtitle}</p></div></div></div>
    <ZoomControls timeWindow={windowSeconds} />
    <div className="scope-plot">
      <GraphAxisLabel axis="voltage">{unit}</GraphAxisLabel>
      <div className="voltage-ticks" ref={axisRef} aria-hidden="true">{[0, 1, 2, 3, 4].map(index => <span key={index} />)}</div>
      <div className="plot-canvas"><canvas ref={canvasRef} role="img" aria-label={`${title}. ${unit} over the last ${windowSeconds} seconds. Trace gaps show missing samples.`} /></div>
      <div className="time-ticks" aria-hidden="true">{[0, .2, .4, .6, .8, 1].map(fraction => <span key={fraction}>{((fraction - 1) * windowSeconds).toFixed(2)}</span>)}</div>
      <GraphAxisLabel axis="time">Time from last sample (s)</GraphAxisLabel>
    </div>
    <div className="scope-footer">{traces.map(trace => <GraphLegend key={trace.label} label={trace.label} accent={trace.accent} />)}</div>
  </section>
}
