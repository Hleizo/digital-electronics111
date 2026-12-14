import { MAX_TIME_WINDOW_SECONDS } from '../../config/defaults'
import { useBioScope } from '../../context/BioScopeContext'

const MIN_TIME_WINDOW_SECONDS = 0.1
const MIN_VERTICAL_ZOOM = 0.25
const MAX_VERTICAL_ZOOM = 16

export function ZoomControls({ timeWindow }: { timeWindow: number }) {
  const { zoomWindow, setZoomWindow, verticalZoom, setVerticalZoom } = useBioScope()
  return <div className="scope-zoom" role="group" aria-label="Graph zoom">
    <div className="scope-zoom-axis">
      <span>Time</span>
      <button type="button" aria-label="Zoom out on time axis" title="Show more time" disabled={timeWindow >= MAX_TIME_WINDOW_SECONDS} onClick={() => setZoomWindow(Math.min(MAX_TIME_WINDOW_SECONDS, timeWindow * 2))}>−</button>
      <button type="button" aria-label="Zoom in on time axis" title="Spread out the waveform" disabled={timeWindow <= MIN_TIME_WINDOW_SECONDS} onClick={() => setZoomWindow(Math.max(MIN_TIME_WINDOW_SECONDS, timeWindow / 2))}>+</button>
    </div>
    <div className="scope-zoom-axis">
      <span>Height</span>
      <button type="button" aria-label="Zoom out vertically" title="Make the waveform shorter" disabled={verticalZoom <= MIN_VERTICAL_ZOOM} onClick={() => setVerticalZoom(factor => Math.max(MIN_VERTICAL_ZOOM, factor / 2))}>−</button>
      <button type="button" aria-label="Zoom in vertically" title="Make the waveform taller" disabled={verticalZoom >= MAX_VERTICAL_ZOOM} onClick={() => setVerticalZoom(factor => Math.min(MAX_VERTICAL_ZOOM, factor * 2))}>+</button>
    </div>
    <button type="button" disabled={zoomWindow === null && verticalZoom === 1} onClick={() => { setZoomWindow(null); setVerticalZoom(1) }}>Reset zoom</button>
  </div>
}
